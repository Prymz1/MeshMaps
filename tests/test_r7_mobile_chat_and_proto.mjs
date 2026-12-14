import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MOBILE_ROOT = path.join(REPO_ROOT, "mobile");

const require = createRequire(path.join(MOBILE_ROOT, "package.json"));
const esbuild = require("esbuild");

async function bundleTs(entryFile, mockModules = {}) {
  const plugin = {
    name: "mm-test-mocks",
    setup(build) {
      for (const [spec] of Object.entries(mockModules)) {
        const escaped = spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        build.onResolve({ filter: new RegExp(`(^|/)${escaped}$`) }, (args) => {
          if (args.path === spec || args.path.endsWith("/" + spec.replace(/^\.\//, ""))) {
            return { path: spec, namespace: "mm-mock" };
          }
          return null;
        });
        build.onLoad({ filter: /.*/, namespace: "mm-mock" }, (args) => {
          if (args.path === spec) {
            return { contents: mockModules[spec], loader: "js" };
          }
          return null;
        });
      }
    },
  };

  const res = await esbuild.build({
    entryPoints: [entryFile],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: ["es2022"],
    write: false,
    plugins: [plugin],
  });
  return res.outputFiles[0].text;
}

function loadCjs(code, filename = "bundle.js") {
  const m = { exports: {} };
  const fn = new Function("exports", "module", "require", "__filename", "__dirname", code);
  fn(m.exports, m, require, path.join(MOBILE_ROOT, "src", filename), path.join(MOBILE_ROOT, "src"));
  return m.exports;
}

// ---------------------------------------------------------------------------
// Minimal wire-level protobuf reader/writer for black-box wire assertions
// ---------------------------------------------------------------------------
function readWireFields(bytes) {
  const fields = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  const readVarint = () => {
    let res = 0;
    let shift = 0;
    while (pos < bytes.byteLength) {
      const b = bytes[pos++];
      if (shift < 32) res |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return res >>> 0;
      shift += 7;
    }
    throw new Error("Truncated varint");
  };
  while (pos < bytes.byteLength) {
    const tag = readVarint();
    const fieldNo = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 0) {
      fields.push({ fieldNo, wireType, varint: readVarint() });
    } else if (wireType === 1) {
      pos += 8;
      fields.push({ fieldNo, wireType });
    } else if (wireType === 2) {
      const len = readVarint();
      const sub = bytes.subarray(pos, pos + len);
      pos += len;
      fields.push({ fieldNo, wireType, bytes: sub });
    } else if (wireType === 5) {
      const u32 = view.getUint32(pos, true);
      const i32 = view.getInt32(pos, true);
      const f32 = view.getFloat32(pos, true);
      pos += 4;
      fields.push({ fieldNo, wireType, u32, i32, f32 });
    } else {
      throw new Error(`Unexpected wireType ${wireType}`);
    }
  }
  return fields;
}

function encodeWireVarint(v) {
  const out = [];
  let n = v >>> 0;
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n & 0x7f);
  return out;
}

function encodeWireFieldBytes(fieldNo, sub) {
  return [...encodeWireVarint((fieldNo << 3) | 2), ...encodeWireVarint(sub.length), ...sub];
}

function encodeWireFieldVarint(fieldNo, val) {
  return [...encodeWireVarint((fieldNo << 3) | 0), ...encodeWireVarint(val >>> 0)];
}

function encodeWireFieldFixed32(fieldNo, val) {
  const u = val >>> 0;
  return [...encodeWireVarint((fieldNo << 3) | 5), u & 0xff, (u >>> 8) & 0xff, (u >>> 16) & 0xff, (u >>> 24) & 0xff];
}

function buildAdminResponseFromRadio(seqId, fromNum, toNum, adminInnerBytes) {
  const dataBytes = [
    ...encodeWireFieldVarint(1, 6), // PORTNUM.ADMIN_APP
    ...encodeWireFieldBytes(2, adminInnerBytes),
  ];
  const pktBytes = [
    ...encodeWireFieldFixed32(1, fromNum),
    ...encodeWireFieldFixed32(2, toNum),
    ...encodeWireFieldBytes(4, dataBytes),
    ...encodeWireFieldFixed32(6, 700000 + seqId),
  ];
  return Uint8Array.from([
    ...encodeWireFieldVarint(1, seqId),
    ...encodeWireFieldBytes(2, pktBytes),
  ]);
}

function extractAdminFromToRadio(toRadioBytes) {
  const trFields = readWireFields(toRadioBytes);
  const pktF = trFields.find((f) => f.fieldNo === 1 && f.wireType === 2);
  if (!pktF) return null;
  const pktFields = readWireFields(pktF.bytes);
  const dataF = pktFields.find((f) => f.fieldNo === 4 && f.wireType === 2);
  if (!dataF) return null;
  const dataFields = readWireFields(dataF.bytes);
  const portF = dataFields.find((f) => f.fieldNo === 1);
  if (!portF || portF.varint !== 6) return null; // PORTNUM.ADMIN_APP
  const payF = dataFields.find((f) => f.fieldNo === 2 && f.wireType === 2);
  if (!payF) return null;
  return readWireFields(payF.bytes);
}

function createRadioMocks() {
  const prefStore = new Map();
  const prefHistory = [];
  const bleWrites = [];
  const bleReadQueue = [];
  const bleConnectCalls = [];
  const webPushCalls = [];
  const webAckCalls = [];
  const sweepListeners = {};
  let autoSessionKeyResponder = null;

  const mockModules = {
    "@capacitor-community/bluetooth-le": `
      exports.ConnectionPriority = { CONNECTION_PRIORITY_HIGH: 1 };
      exports.numbersToDataView = (nums) => new DataView(Uint8Array.from(nums).buffer);
      exports.dataViewToNumbers = (dv) => Array.from(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
      exports.BleClient = {
        initialize: async () => {},
        connect: async (addr) => { globalThis.__mmTestHooks.bleConnectCalls.push(addr); },
        disconnect: async () => {},
        requestConnectionPriority: async () => {},
        startNotifications: async () => {},
        stopNotifications: async () => {},
        requestLEScan: async () => {},
        stopLEScan: async () => {},
        write: async (addr, svc, ch, dv) => {
          const u8 = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
          globalThis.__mmTestHooks.bleWrites.push(u8);
          if (globalThis.__mmTestHooks.onBleWrite) {
            globalThis.__mmTestHooks.onBleWrite(u8);
          }
        },
        read: async () => {
          const next = globalThis.__mmTestHooks.bleReadQueue.shift();
          return next ? new DataView(next.buffer, next.byteOffset, next.byteLength) : new DataView(new ArrayBuffer(0));
        },
      };
    `,
    "@capacitor/preferences": `
      exports.Preferences = {
        get: async ({ key }) => ({ value: globalThis.__mmTestHooks.prefStore.get(key) ?? null }),
        set: async ({ key, value }) => {
          globalThis.__mmTestHooks.prefStore.set(key, value);
          globalThis.__mmTestHooks.prefHistory.push({ key, value });
        },
        remove: async ({ key }) => { globalThis.__mmTestHooks.prefStore.delete(key); },
      };
    `,
    "@capacitor/geolocation": `
      exports.Geolocation = { getCurrentPosition: async () => ({ coords: { latitude: 43.15, longitude: -77.61 } }) };
    `,
    "./sweep-plugin": `
      exports.MeshMapsSweep = {
        addListener: async (ev, cb) => {
          globalThis.__mmTestHooks.sweepListeners[ev] = cb;
          return { remove: async () => {} };
        },
        startForegroundSweep: async () => ({ ok: true }),
        updateForegroundSweep: async () => ({ ok: true }),
        stopForegroundSweep: async () => ({ ok: true }),
        notifyChat: async () => ({ ok: true }),
        tcpConnect: async () => ({ ok: true }),
        tcpWrite: async (args) => {
          if (args && args.dataBase64) {
            const raw = Uint8Array.from(Buffer.from(args.dataBase64, "base64"));
            const protoBytes = raw.byteLength > 4 && raw[0] === 0x94 && raw[1] === 0xc3 ? raw.subarray(4) : raw;
            globalThis.__mmTestHooks.bleWrites.push(protoBytes);
            if (globalThis.__mmTestHooks.onBleWrite) {
              globalThis.__mmTestHooks.onBleWrite(protoBytes);
            }
          }
          return { ok: true };
        },
        tcpDisconnect: async () => ({ ok: true }),
        pushTcpFromRadio: async (args) => { globalThis.__mmTestHooks.webPushCalls.push(args); return { ok: true }; },
        ackTcpToRadio: async (args) => { globalThis.__mmTestHooks.webAckCalls.push(args); return { ok: true }; },
        resetTcpClients: async () => ({ ok: true }),
        getBridgeInfo: async () => ({ ok: true, tcpRelayEnabled: false }),
        setTcpRelay: async () => ({ ok: true, tcpRelayEnabled: false }),
        shareCsv: async () => ({ ok: true }),
      };
    `,
  };

  return {
    mockModules,
    hooks: {
      prefStore,
      prefHistory,
      bleWrites,
      bleReadQueue,
      bleConnectCalls,
      webPushCalls,
      webAckCalls,
      sweepListeners,
      onBleWrite: (u8) => {
        if (autoSessionKeyResponder) autoSessionKeyResponder(u8);
      },
      setAutoSessionKeyResponder(fn) {
        autoSessionKeyResponder = fn;
      },
    },
  };
}

// ===========================================================================
// 1. meshtastic-proto.ts: wire-exact replyId, float, sfixed32, all 8+13 configs
// ===========================================================================
test("R7a: meshtastic-proto bit-exact replyId, float32, sfixed32, and all 8 Radio + 13 Module Config sections", async () => {
  const protoCode = await bundleTs(path.join(MOBILE_ROOT, "src", "meshtastic-proto.ts"));
  const proto = loadCjs(protoCode, "meshtastic-proto.ts");

  // 1. replyId wire encoding & decoding in encodeTextMessagePacket & encodeFromRadioChatPacket
  const txReply = proto.encodeTextMessagePacket(0x11111111, 0xffffffff, 0, "Reply TX", 12345, 7, 987654321);
  const trDecoded = proto.decodeToRadio(txReply);
  assert.equal(trDecoded.packet?.replyId, 987654321, "encodeTextMessagePacket must encode Data.reply_id (tag 7, fixed32)");

  // Wire-level verification of Data field 7 wireType 5
  const trFields = readWireFields(txReply);
  const mpFields = readWireFields(trFields.find((f) => f.fieldNo === 1).bytes);
  const dataFields = readWireFields(mpFields.find((f) => f.fieldNo === 4).bytes);
  const replyField = dataFields.find((f) => f.fieldNo === 7);
  assert.ok(replyField, "Data field 7 (reply_id) must be present on wire");
  assert.equal(replyField.wireType, 5, "Data.reply_id must use wire type 5 (fixed32)");
  assert.equal(replyField.u32, 987654321);

  const frReply = proto.encodeFromRadioChatPacket(77, {
    id: 555111,
    fromNum: 0x22222222,
    toNum: 0xffffffff,
    channel: 0,
    text: "Reply FR",
    ts: 1760000000,
    replyId: 444333222,
  });
  const frDecoded = proto.decodeFromRadio(frReply);
  assert.equal(frDecoded.packet?.replyId, 444333222, "encodeFromRadioChatPacket must round-trip replyId");

  // 2. Negative coordinate sfixed32 (wire type 5) in encodeFromRadioNodeInfo
  const niBytes = proto.encodeFromRadioNodeInfo(5, {
    num: 0x33333333,
    id: "!33333333",
    name: "NegCoord",
    shortName: "NEGC",
    lat: 43.1566,
    lon: -77.6088,
    alt: 162,
  });
  const niDec = proto.decodeFromRadio(niBytes);
  assert.ok(Math.abs((niDec.nodeInfo?.position?.lat ?? 0) - 43.1566) < 1e-5);
  assert.ok(Math.abs((niDec.nodeInfo?.position?.lon ?? 0) - -77.6088) < 1e-5);

  // 3. All 8 Radio Config sections + float32 fields (wire type 5) + security + user.isUnmessagable
  const devRes = proto.encodeAdminSetConfigAndFromRadio(1, {
    role: 2,
    serialEnabled: false,
    buttonGpio: 39,
    buzzerGpio: 14,
    rebroadcastMode: 1,
    nodeInfoBroadcastSecs: 7200,
    doubleTapAsButtonPress: true,
    isManaged: false,
    disableTripleClick: true,
    tzdef: "EST5EDT,M3.2.0,M11.1.0",
    ledHeartbeatDisabled: true,
    buzzerMode: 2,
  });
  const posRes = proto.encodeAdminSetConfigAndFromRadio(2, {
    positionBroadcastSecs: 600,
    smartPositionEnabled: true,
    fixedPosition: true,
    gpsUpdateInterval: 90,
    gpsAttemptTime: 30,
    positionFlags: 819,
    broadcastSmartMinimumDistance: 50,
    broadcastSmartMinimumIntervalSecs: 20,
    gpsMode: 1,
  });
  const pwrRes = proto.encodeAdminSetConfigAndFromRadio(3, {
    isPowerSaving: true,
    onBatteryShutdownAfterSecs: 1800,
    adcMultiplierOverride: 2.15,
    waitBluetoothSecs: 60,
    sdsSecs: 3600,
    lsSecs: 300,
    minWakeSecs: 10,
    deviceBatteryInaAddress: 64,
  });
  // Verify float32 wireType 5 on power.adc_multiplier_override (field 3)
  const pwrSetCfg = readWireFields(pwrRes.adminBytes).find((f) => f.fieldNo === 34);
  const pwrSub = readWireFields(readWireFields(pwrSetCfg.bytes).find((f) => f.fieldNo === 3).bytes);
  const adcF = pwrSub.find((f) => f.fieldNo === 3);
  assert.equal(adcF?.wireType, 5, "power.adc_multiplier_override must use wireType 5 (float32)");
  assert.ok(Math.abs(adcF.f32 - 2.15) < 1e-5);

  const netRes = proto.encodeAdminSetConfigAndFromRadio(4, {
    wifiEnabled: true,
    wifiSsid: "TacMesh",
    wifiPsk: "secretpsk",
    ntpServer: "pool.ntp.org",
    ethEnabled: false,
    addressMode: 0,
    rsyslogServer: "192.168.1.10",
    ipv6Enabled: true,
  });
  const dispRes = proto.encodeAdminSetConfigAndFromRadio(5, {
    screenOnSecs: 120,
    autoScreenCarouselSecs: 15,
    compassNorthTop: true,
    flipScreen: true,
    units: 1,
    oled: 2,
    displaymode: 1,
    headingBold: true,
    wakeOnTapOrMotion: true,
    compassOrientation: 3,
    use12hClock: true,
    useLongNodeName: true,
    enableMessageBubbles: true,
  });
  const loraRes = proto.encodeAdminSetConfigAndFromRadio(6, {
    usePreset: true,
    modemPreset: 0,
    bandwidth: 250,
    spreadFactor: 11,
    codingRate: 5,
    frequencyOffset: 1250.5,
    region: 1,
    hopLimit: 5,
    txEnabled: true,
    txPower: 27,
    channelNum: 20,
    overrideDutyCycle: true,
    sx126xRxBoostedGain: true,
    overrideFrequency: 906.875,
    paFanDisabled: true,
    ignoreMqtt: true,
    configOkToMqtt: true,
  });
  // Verify float32 wireType 5 on lora.override_frequency (field 14) and frequency_offset (field 6)
  const loraSetCfg = readWireFields(loraRes.adminBytes).find((f) => f.fieldNo === 34);
  const loraSub = readWireFields(readWireFields(loraSetCfg.bytes).find((f) => f.fieldNo === 6).bytes);
  assert.equal(loraSub.find((f) => f.fieldNo === 6)?.wireType, 5);
  assert.equal(loraSub.find((f) => f.fieldNo === 14)?.wireType, 5);
  assert.ok(Math.abs(loraSub.find((f) => f.fieldNo === 14).f32 - 906.875) < 1e-4);

  const btRes = proto.encodeAdminSetConfigAndFromRadio(7, {
    enabled: true,
    mode: 1,
    fixedPin: 123456,
  });
  const secPrivB64 = Buffer.alloc(32, 0x22).toString("base64");
  const secPubB64 = Buffer.alloc(32, 0x11).toString("base64");
  const secAdmB64 = Buffer.alloc(32, 0x33).toString("base64");
  const secRes = proto.encodeAdminSetConfigAndFromRadio(8, {
    publicKey: secPubB64,
    privateKey: secPrivB64,
    privateKeyDirty: true,
    adminKeys: [secAdmB64],
    adminKeysDirty: true,
    isManaged: true,
    serialEnabled: false,
    debugLogApiEnabled: true,
    adminChannelEnabled: true,
  });

  // 4. All 13 Module Config sections (subTag 1..13)
  const modPayloads = {
    1: { enabled: true, address: "mqtt.example.org", username: "u", password: "p", encryptionEnabled: true, jsonEnabled: true, tlsEnabled: true, root: "msh/US", proxyToClientEnabled: true, mapReportingEnabled: true },
    2: { enabled: true, echo: true, rxd: 19, txd: 20, baud: 5, timeout: 250, mode: 2, overrideConsoleSerialPort: true },
    3: { enabled: true, outputMs: 1200, output: 4, active: true, alertMessage: true, alertBell: true, usePwm: true, nagTimeout: 30 },
    4: { enabled: true, heartbeat: true, records: 150, historyReturnMax: 50, historyReturnWindow: 1440, isServer: true },
    5: { enabled: true, sender: 60, save: true, clearOnReboot: false },
    6: { deviceUpdateInterval: 900, environmentUpdateInterval: 600, environmentMeasurementEnabled: true, environmentScreenEnabled: true, environmentDisplayFahrenheit: true, airQualityEnabled: true, airQualityInterval: 600, powerMeasurementEnabled: true, powerUpdateInterval: 300, powerScreenEnabled: true, deviceTelemetryEnabled: true },
    7: { rotary1Enabled: true, inputbrokerPinA: 1, inputbrokerPinB: 2, inputbrokerPinPress: 3, updown1Enabled: true, enabled: true, allowInputSource: "rotary", sendBell: true },
    8: { codec2Enabled: true, pttPin: 12, bitrate: 2, i2sWs: 5, i2sSd: 6, i2sDin: 7, i2sSck: 8 },
    9: { enabled: true, allowUndefinedPinAccess: false },
    10: { enabled: true, updateInterval: 14400, transmitOverLora: true },
    11: { ledState: true, current: 10, red: 255, green: 64, blue: 16 },
    12: { enabled: true, minimumBroadcastSecs: 30, stateBroadcastSecs: 600, sendBell: true, name: "Door", monitorPin: 21, detectionTriggerType: 2, usePullup: true },
    13: { enabled: true, paxcounterUpdateInterval: 900, wifiThreshold: -75, bleThreshold: -80 },
  };
  const modFr = {};
  for (const [tagStr, patch] of Object.entries(modPayloads)) {
    const tag = Number(tagStr);
    modFr[tag] = proto.encodeAdminSetModuleConfigAndFromRadio(tag, patch).fromRadioBytes;
  }

  // Own node with isUnmessagable
  const ownerAdmin = proto.encodeAdminSetOwner({
    id: "!11223344",
    longName: "Owner R7",
    shortName: "OR07",
    isLicensed: true,
    isUnmessagable: true,
  });
  const ownerFields = readWireFields(ownerAdmin);
  const ownerUserFields = readWireFields(ownerFields.find((f) => f.fieldNo === 32).bytes);
  assert.equal(ownerUserFields.find((f) => f.fieldNo === 9)?.varint, 1, "User.is_unmessagable (tag 9) must be encoded");

  // Round-trip via decodeRadioConfigSnapshot
  const snap = proto.decodeRadioConfigSnapshot({
    deviceBytes: devRes.fromRadioBytes,
    positionBytes: posRes.fromRadioBytes,
    powerBytes: pwrRes.fromRadioBytes,
    networkBytes: netRes.fromRadioBytes,
    displayBytes: dispRes.fromRadioBytes,
    loraBytes: loraRes.fromRadioBytes,
    bluetoothBytes: btRes.fromRadioBytes,
    securityBytes: secRes.fromRadioBytes,
    mqttBytes: modFr[1],
    serialBytes: modFr[2],
    externalNotificationBytes: modFr[3],
    storeForwardBytes: modFr[4],
    rangeTestBytes: modFr[5],
    telemetryBytes: modFr[6],
    cannedMessageBytes: modFr[7],
    audioBytes: modFr[8],
    remoteHardwareBytes: modFr[9],
    neighborInfoBytes: modFr[10],
    ambientLightingBytes: modFr[11],
    detectionSensorBytes: modFr[12],
    paxcounterBytes: modFr[13],
    cannedMessagesText: "Copy|Wilco",
    metadataBytes: proto.encodeFromRadioMetadata(99, "2.7.11.test"),
  });

  assert.equal(snap.device.tzdef, "EST5EDT,M3.2.0,M11.1.0");
  assert.equal(snap.position.fixedPosition, true);
  assert.ok(Math.abs((snap.power?.adcMultiplierOverride ?? 0) - 2.15) < 1e-4);
  assert.equal(snap.network?.wifiSsid, "TacMesh");
  assert.equal(snap.display?.use12hClock, true);
  assert.ok(Math.abs((snap.lora?.overrideFrequency ?? 0) - 906.875) < 1e-4);
  assert.equal(snap.bluetooth?.fixedPin, 123456);
  assert.equal(snap.security?.isManaged, true);
  assert.equal(snap.security?.privateKey, secPrivB64);
  assert.equal(snap.mqtt.root, "msh/US");
  assert.equal(snap.serial?.baud, 5);
  assert.equal(snap.externalNotification?.outputMs, 1200);
  assert.equal(snap.storeForward?.isServer, true);
  assert.equal(snap.rangeTest?.sender, 60);
  assert.equal(snap.telemetry.powerMeasurementEnabled, true);
  assert.equal(snap.cannedMessage?.sendBell, true);
  assert.equal(snap.cannedMessage?.messages, "Copy|Wilco");
  assert.equal(snap.audio?.bitrate, 2);
  assert.equal(snap.remoteHardware?.enabled, true);
  assert.equal(snap.neighborInfo?.transmitOverLora, true);
  assert.equal(snap.ambientLighting?.red, 255);
  assert.equal(snap.detectionSensor?.name, "Door");
  assert.equal(snap.paxcounter?.wifiThreshold, -75);
  assert.equal(snap.metadata?.firmwareVersion, "2.7.11.test");
});

// ===========================================================================
// 2. ble-radio-manager.ts: R3 regressions, SESSIONKEY_CONFIG, dirty diff, NodeAdmin, replyId
// ===========================================================================
test("R7b: ble-radio-manager R3 standby hydration, corrupt mm_nodes isolation, myNodeNum reconciliation, sessionPasskey, dirty diff, runNodeAdmin, replyId & COOLDOWN_SEC=34", async () => {
  const { mockModules, hooks } = createRadioMocks();
  globalThis.__mmTestHooks = hooks;

  const fakeDoc = { hidden: false, getElementById: () => null, querySelectorAll: () => [] };
  const fakeWin = { document: fakeDoc, location: { href: "http://localhost/", origin: "http://localhost" } };
  globalThis.document = fakeDoc;
  globalThis.window = fakeWin;

  const trackedIntervals = [];
  const trackedTimeouts = [];
  const origSetInterval = globalThis.setInterval;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setInterval = (fn, ms, ...args) => {
    const t = origSetInterval(fn, ms, ...args);
    t.unref?.();
    trackedIntervals.push(t);
    return t;
  };
  globalThis.setTimeout = (fn, ms, ...args) => {
    const t = origSetTimeout(fn, ms, ...args);
    if ((Number(ms) || 0) >= 250) t.unref?.();
    trackedTimeouts.push(t);
    return t;
  };

  try {
    const proto = loadCjs(await bundleTs(path.join(MOBILE_ROOT, "src", "meshtastic-proto.ts")), "meshtastic-proto.ts");
    const mgrMod = loadCjs(await bundleTs(path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), mockModules), "ble-radio-manager.ts");
    assert.equal(mgrMod.COOLDOWN_SEC, 34, "COOLDOWN_SEC must remain 34");

    const RadioMgrClass = mgrMod.BleRadioManager || Object.values(mgrMod).find((v) => typeof v === "function" && v.prototype?.sendChatMessage);

    // -----------------------------------------------------------------
    // A. R3: Standby cache hydration after disconnectCurrent(true)
    // -----------------------------------------------------------------
    const radioAddr = "44:B1:76:BF:3C:F1";
    const myNum = 0x11111111;
    const peerNum = 0x22222222;
    const mgr1 = new RadioMgrClass();
    await mgr1.init();
    mgr1.activeAddr = radioAddr;
    mgr1.activeType = "ble";
    mgr1.activeName = "M5_3CF1";
    mgr1.connected = true;
    mgr1.myNodeNum = myNum;
    mgr1.handleFromRadioBytes(proto.encodeFromRadioChatPacket(1, {
      id: 7001,
      fromNum: peerNum,
      toNum: 0xffffffff,
      channel: 0,
      text: "Persisted across disconnect",
      ts: 1760000100,
      replyId: 6999,
    }));
    await new Promise((r) => setTimeout(r, 30));

    // User disconnects explicitly -> mm_last_active_radio_v1 removed, but standby cache survives
    await mgr1.disconnectCurrent(true);
    assert.equal(hooks.prefStore.has("mm_last_active_radio_v1"), false);

    // Cold boot a fresh BleRadioManager -> must hydrate chats in standby without calling BleClient.connect
    hooks.bleConnectCalls.length = 0;
    const mgr2 = new RadioMgrClass();
    await mgr2.init();
    assert.equal(mgr2.hydrated, true, "init() must set hydrated = true");
    assert.equal(mgr2.connected, false, "Standby hydration after user disconnect must NOT auto-connect");
    assert.equal(hooks.bleConnectCalls.length, 0);
    assert.ok(
      mgr2.chatMessages.some((m) => m.text === "Persisted across disconnect" && m.replyId === 6999),
      "Standby init() must hydrate saved chats & replyId"
    );

    // -----------------------------------------------------------------
    // B. R3: Corrupt mm_nodes_<sk> isolation -> chats still load!
    // -----------------------------------------------------------------
    const sk = "44_B1_76_BF_3C_F1";
    hooks.prefStore.set(`mm_nodes_${sk}`, "{corrupt-json!!!");
    const mgr3 = new RadioMgrClass();
    await mgr3.init();
    assert.equal(mgr3.hydrated, true);
    assert.ok(
      mgr3.chatMessages.some((m) => m.text === "Persisted across disconnect"),
      "Corrupt mm_nodes_ JSON must not abort mm_chats_ hydration"
    );

    // -----------------------------------------------------------------
    // C. R3: Asynchronous myNodeNum reconciliation fixes DM outgoing/threadKey
    // -----------------------------------------------------------------
    const mgr4 = new RadioMgrClass();
    await mgr4.init();
    mgr4.activeAddr = radioAddr;
    mgr4.activeType = "ble";
    mgr4.activeName = "M5_3CF1";
    mgr4.connected = true;
    mgr4.myNodeNum = 0; // Unknown yet!
    mgr4.chatMessages = [{
      id: 88001,
      from: "!11111111",
      fromName: "Base",
      fromShort: "BASE",
      to: "!22222222",
      channel: 0,
      threadKey: "dm:!11111111", // Misclassified when myNodeNum was 0!
      text: "My DM before myInfo",
      ts: 1760000200,
      outgoing: false,
      delivery: "sent",
    }];
    // Now deliver MyNodeInfo asynchronously
    mgr4.handleFromRadioBytes(proto.encodeFromRadioMyInfo(2, myNum));
    const reconciled = mgr4.chatMessages.find((m) => m.id === 88001);
    assert.equal(reconciled?.outgoing, true, "reconcileChatsWithMyNodeNum must mark from===myId as outgoing");
    assert.equal(reconciled?.threadKey, "dm:!22222222", "reconcileChatsWithMyNodeNum must fix DM threadKey to peer");

    // -----------------------------------------------------------------
    // D. replyId preservation in TX, RX, and S&F (plus self-reply rejection)
    // -----------------------------------------------------------------
    hooks.bleWrites.length = 0;
    await assert.rejects(
      () => mgr4.sendChatMessage("Self reply blocked", 0, "^all", 88001),
      /own message/i,
      "Replying to own reconciled message 88001 must be rejected"
    );
    assert.equal(hooks.bleWrites.length, 0, "Blocked self-reply must not write to BLE");

    mgr4.handleFromRadioBytes(
      proto.encodeFromRadioChatPacket(29, {
        id: 88002,
        fromNum: peerNum,
        toNum: 0xffffffff,
        channel: 0,
        text: "Peer message for reply",
        ts: 1760000250,
      })
    );
    hooks.bleWrites.length = 0;
    const sentOk = await mgr4.sendChatMessage("Reply from mobile", 0, "^all", 88002);
    assert.equal(sentOk, true);
    const txChat = mgr4.chatMessages.find((m) => m.text === "Reply from mobile");
    assert.equal(txChat?.replyId, 88002);
    assert.ok(hooks.bleWrites.some((w) => proto.decodeToRadio(w).packet?.replyId === 88002));

    // S&F packet carrying reply_id
    const sfInner = [
      ...encodeWireFieldVarint(1, 9), // ROUTER_TEXT_BROADCAST
      ...encodeWireFieldBytes(5, Buffer.from("SF reply text")),
    ];
    const sfData = [
      ...encodeWireFieldVarint(1, 65), // STORE_FORWARD_APP
      ...encodeWireFieldBytes(2, sfInner),
      ...encodeWireFieldFixed32(7, 777666), // Data.reply_id
    ];
    const sfMp = [
      ...encodeWireFieldFixed32(1, peerNum),
      ...encodeWireFieldFixed32(2, 0xffffffff),
      ...encodeWireFieldBytes(4, sfData),
      ...encodeWireFieldFixed32(6, 991234),
      ...encodeWireFieldFixed32(7, 1760000300),
    ];
    const sfFr = Uint8Array.from([...encodeWireFieldVarint(1, 30), ...encodeWireFieldBytes(2, sfMp)]);
    mgr4.handleFromRadioBytes(sfFr);
    const sfChat = mgr4.chatMessages.find((m) => m.text === "SF reply text");
    assert.equal(sfChat?.replyId, 777666, "S&F recovered text must preserve replyId");

    // -----------------------------------------------------------------
    // E. SESSIONKEY_CONFIG (8) pre-flight & sessionPasskey (tag 101) echo
    // -----------------------------------------------------------------
    const mgr5 = new RadioMgrClass();
    await mgr5.init();
    mgr5.activeAddr = radioAddr;
    mgr5.activeType = "ble";
    mgr5.activeName = "M5_3CF1";
    mgr5.connected = true;
    mgr5.myNodeNum = myNum;

    // Seed existing security config so we can verify key preservation invariant
    const seededSec = proto.encodeAdminSetConfigAndFromRadio(8, {
      publicKey: Buffer.alloc(32, 0xaa).toString("base64"),
      privateKey: Buffer.alloc(32, 0xbb).toString("base64"),
      privateKeyDirty: true,
      adminKeys: [Buffer.alloc(32, 0xcc).toString("base64")],
      adminKeysDirty: true,
      isManaged: false,
    }).fromRadioBytes;
    mgr5.handleFromRadioBytes(seededSec);

    hooks.bleWrites.length = 0;
    const expectedPasskey = Uint8Array.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04]);
    hooks.setAutoSessionKeyResponder((writtenBytes) => {
      const adm = extractAdminFromToRadio(writtenBytes);
      if (!adm) return;
      const reqF = adm.find((f) => f.fieldNo === 5); // get_config_request
      if (reqF && reqF.varint === 8) {
        // Respond asynchronously with get_config_response (tag 6) + session_passkey (tag 101)
        const respInner = Uint8Array.from([
          ...encodeWireFieldBytes(6, []),
          ...encodeWireFieldBytes(101, expectedPasskey),
        ]);
        const frBytes = buildAdminResponseFromRadio(55, myNum, myNum, respInner);
        setTimeout(() => mgr5.handleFromRadioBytes(frBytes), 5);
      }
    });

    const saveOk = await mgr5.saveRadioConfigBatch({
      security: {
        isManaged: true,
        privateKey: "", // blank, not dirty -> must preserve 0xbb*32!
        adminKeys: [],  // empty, not dirty -> must preserve 0xcc*32!
      },
      mqtt: { enabled: true },
    });
    assert.equal(saveOk, true);

    const adminPackets = hooks.bleWrites.map(extractAdminFromToRadio).filter(Boolean);
    assert.ok(adminPackets.length >= 3, "Expected pre-flight SESSIONKEY_CONFIG + security + mqtt writes");
    assert.equal(
      adminPackets[0].find((f) => f.fieldNo === 5)?.varint,
      8,
      "First admin write when sessionPasskey missing must be get_config_request = 8 (SESSIONKEY_CONFIG)"
    );

    // Subsequent admin writes must echo session_passkey (tag 101)
    const setCfgSecAdm = adminPackets.find((a) => a.some((f) => f.fieldNo === 34));
    assert.ok(setCfgSecAdm, "Expected set_config (tag 34) for dirty security section");
    assert.deepEqual(
      setCfgSecAdm.find((f) => f.fieldNo === 101)?.bytes,
      expectedPasskey,
      "Admin write must echo captured session_passkey (tag 101)"
    );

    // Dirty-section diffing: lora was NOT in patch, so only security (tag 8) in set_config and mqtt (tag 1) in set_module_config
    const setCfgTags = adminPackets
      .filter((a) => a.some((f) => f.fieldNo === 34))
      .flatMap((a) => readWireFields(a.find((f) => f.fieldNo === 34).bytes).map((sf) => sf.fieldNo));
    assert.deepEqual(setCfgTags, [8], "Dirty-section diffing must only write security (8), not untouched Radio sections");

    const setModTags = adminPackets
      .filter((a) => a.some((f) => f.fieldNo === 35))
      .flatMap((a) => readWireFields(a.find((f) => f.fieldNo === 35).bytes).map((sf) => sf.fieldNo));
    assert.deepEqual(setModTags, [1], "Dirty-section diffing must only write mqtt (1), not untouched Module sections");

    // Security key preservation check on encoded bytes
    const secInner = readWireFields(
      readWireFields(setCfgSecAdm.find((f) => f.fieldNo === 34).bytes).find((f) => f.fieldNo === 8).bytes
    );
    assert.deepEqual(
      secInner.find((f) => f.fieldNo === 2)?.bytes,
      new Uint8Array(32).fill(0xbb),
      "Security private_key must be preserved"
    );
    assert.deepEqual(
      secInner.find((f) => f.fieldNo === 3)?.bytes,
      new Uint8Array(32).fill(0xcc),
      "Security admin_key must be preserved"
    );

    // Positive privateKeyDirty + adminKeysDirty replacement test
    const newPrivB64 = Buffer.alloc(32, 0x44).toString("base64");
    const newAdmB64 = Buffer.alloc(32, 0x55).toString("base64");
    hooks.bleWrites.length = 0;
    const dirtyKeySaveOk = await mgr5.saveRadioConfigBatch({
      security: {
        privateKey: newPrivB64,
        privateKeyDirty: true,
        adminKeys: [newAdmB64],
        adminKeysDirty: true,
      },
    });
    assert.equal(dirtyKeySaveOk, true);
    const dirtyKeyAdm = hooks.bleWrites
      .map(extractAdminFromToRadio)
      .filter(Boolean)
      .find((a) => a.some((f) => f.fieldNo === 34));
    assert.ok(dirtyKeyAdm, "Expected set_config (tag 34) when privateKeyDirty/adminKeysDirty are true");
    const dirtySecInner = readWireFields(
      readWireFields(dirtyKeyAdm.find((f) => f.fieldNo === 34).bytes).find((f) => f.fieldNo === 8).bytes
    );
    assert.deepEqual(
      dirtySecInner.find((f) => f.fieldNo === 2)?.bytes,
      new Uint8Array(32).fill(0x44),
      "Security private_key must be replaced when privateKeyDirty=true"
    );
    assert.deepEqual(
      dirtySecInner.find((f) => f.fieldNo === 3)?.bytes,
      new Uint8Array(32).fill(0x55),
      "Security admin_key must be replaced when adminKeysDirty=true"
    );

    // -----------------------------------------------------------------
    // F. runNodeAdmin actions & wire verification (setFixedPosition sfixed32)
    // -----------------------------------------------------------------
    hooks.bleWrites.length = 0;
    const posRes = await mgr5.runNodeAdmin("setFixedPosition", { lat: 43.1566, lon: -77.6088, alt: 162 });
    assert.ok(posRes === true || posRes?.ok === true, "runNodeAdmin('setFixedPosition') must succeed");
    const admAfterPos = hooks.bleWrites.map(extractAdminFromToRadio).filter(Boolean);
    const setFixedAdm = admAfterPos.find((a) => a.some((f) => f.fieldNo === 41));
    assert.ok(setFixedAdm, "runNodeAdmin('setFixedPosition') must emit AdminMessage tag 41");
    const posFields = readWireFields(setFixedAdm.find((f) => f.fieldNo === 41).bytes);
    const latF = posFields.find((f) => f.fieldNo === 1);
    const lonF = posFields.find((f) => f.fieldNo === 2);
    assert.equal(latF?.wireType, 5, "Position.latitude_i must use wireType 5 (sfixed32)");
    assert.equal(lonF?.wireType, 5, "Position.longitude_i must use wireType 5 (sfixed32)");
    assert.equal(latF?.i32, Math.round(43.1566 * 1e7));
    assert.equal(lonF?.i32, Math.round(-77.6088 * 1e7));

    // Other Admin actions -> verify exact AdminMessage tags
    const actionChecks = [
      ["removeFixedPosition", {}, 42],
      ["shutdown", { secs: 4 }, 98],
      ["rebootOta", { secs: 3 }, 95],
      ["enterDfu", {}, 21],
      ["factoryResetConfig", {}, 99],
      ["factoryResetDevice", {}, 94],
      ["nodedbReset", {}, 100],
      ["setTime", { epochSec: 1760000500 }, 43],
      ["favoriteNode", { nodeId: "!22222222" }, 39],
      ["unfavoriteNode", { nodeId: "!22222222" }, 40],
      ["ignoreNode", { nodeId: "!22222222" }, 47],
      ["unignoreNode", { nodeId: "!22222222" }, 48],
      ["removeNode", { nodeId: "!22222222" }, 38],
      ["setCannedMessages", { messages: "Copy|Ack" }, 36],
    ];
    for (const [act, params, expectedTag] of actionChecks) {
      hooks.bleWrites.length = 0;
      const res = await mgr5.runNodeAdmin(act, params);
      assert.ok(res === true || res?.ok === true, `runNodeAdmin('${act}') must succeed`);
      const adms = hooks.bleWrites.map(extractAdminFromToRadio).filter(Boolean);
      assert.ok(
        adms.some((a) => a.some((f) => f.fieldNo === expectedTag)),
        `runNodeAdmin('${act}') must emit AdminMessage field ${expectedTag}`
      );
    }

    // refreshConfig emits AdminMessage requests
    hooks.bleWrites.length = 0;
    const refRes = await mgr5.runNodeAdmin("refreshConfig", {});
    assert.ok(refRes === true || refRes?.ok === true, "runNodeAdmin('refreshConfig') must succeed");
    assert.ok(hooks.bleWrites.length >= 1, "runNodeAdmin('refreshConfig') must request config/metadata frames");

    // -----------------------------------------------------------------
    // G. sessionPasskey cleared on reboot, handleDisconnect(), and connectBle({ isReconnect: true })
    // -----------------------------------------------------------------
    // 1) After reboot -> next admin write must re-request SESSIONKEY_CONFIG (8)
    await mgr5.runNodeAdmin("reboot", { secs: 2 });
    hooks.bleWrites.length = 0;
    await mgr5.runNodeAdmin("setTime", { epochSec: 1760000600 });
    const postRebootAdms = hooks.bleWrites.map(extractAdminFromToRadio).filter(Boolean);
    assert.equal(
      postRebootAdms[0]?.find((f) => f.fieldNo === 5)?.varint,
      8,
      "After reboot, next admin write must re-request SESSIONKEY_CONFIG (8)"
    );

    // 2) After handleDisconnect() -> next admin write must re-request SESSIONKEY_CONFIG (8)
    mgr5.handleDisconnect("BLE link lost");
    mgr5.connected = true;
    hooks.bleWrites.length = 0;
    await mgr5.runNodeAdmin("setTime", { epochSec: 1760000700 });
    const postDiscAdms = hooks.bleWrites.map(extractAdminFromToRadio).filter(Boolean);
    assert.equal(
      postDiscAdms[0]?.find((f) => f.fieldNo === 5)?.varint,
      8,
      "After handleDisconnect(), next admin write must re-request SESSIONKEY_CONFIG (8)"
    );

    // 3) After connectBle(..., { isReconnect: true }) -> next admin write must re-request SESSIONKEY_CONFIG (8)
    await mgr5.connectBle(radioAddr, "M5_3CF1", { isReconnect: true });
    mgr5.connected = true;
    hooks.bleWrites.length = 0;
    await mgr5.runNodeAdmin("setTime", { epochSec: 1760000800 });
    const postReconnAdms = hooks.bleWrites.map(extractAdminFromToRadio).filter(Boolean);
    assert.equal(
      postReconnAdms[0]?.find((f) => f.fieldNo === 5)?.varint,
      8,
      "After connectBle({ isReconnect: true }), next admin write must re-request SESSIONKEY_CONFIG (8)"
    );
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.setTimeout = origSetTimeout;
    for (const t of trackedIntervals) clearInterval(t);
    for (const t of trackedTimeouts) clearTimeout(t);
    hooks.setAutoSessionKeyResponder(null);
  }
});

// ===========================================================================
// 3. native-entry.ts: hydrated, runNodeAdmin, sendChat(replyId), nextChatSig, fetch intercepts
// ===========================================================================
test("R7c: native-entry.ts exposes hydrated, runNodeAdmin, sendChat(replyId), iframe load dispatch, and /api/node-admin + /api/radio-config intercepts", async () => {
  const { mockModules, hooks } = createRadioMocks();
  globalThis.__mmTestHooks = hooks;

  const nativeMocks = {
    ...mockModules,
    "@capacitor/core": `
      exports.Capacitor = { isNativePlatform: () => true, getPlatform: () => "android" };
    `,
    "./offline-tiles": `
      exports.OfflineTileManager = class {
        async init() {}
        tryHookMapLibre() {}
        async getCacheStats() { return { demTiles: 0, basemapAssets: 0, pmtilesArchives: [] }; }
        async precacheRegionDem() { return { fetched: 0, total: 0 }; }
        async importPmtilesBlob() { return { name: "", sizeMb: 0 }; }
        async clearPmtilesArchives() {}
        getArchiveNames() { return []; }
        async getTileBytes() { return null; }
      };
    `,
    "./rf-worker-client": `
      exports.RfWorkerClient = class {
        constructor() { this.focusNodeId = null; this.rasterOpacity = 0.7; this.scopeMode = "reachable"; }
        onSplatUpdated() {}
        getLatestSplatOverlay() { return null; }
        setFocusNode() {}
        setRfOptions() { return false; }
        getRfOptions() { return { viewMode: "coverage", scopeMode: "reachable", contoursOn: false }; }
        setRasterOpacity() {}
        applySplatToMapLibre() {}
        async ensureFreshCoverage() { return { coverage: {}, connectedness: {} }; }
        async runRelayPlanner() { return {}; }
      };
    `,
    "./foldable-ux": `
      exports.installFoldableMobileUX = () => {};
    `,
    "./gps-routing": `
      exports.installNativeGeolocationShim = () => {};
      exports.handlePlaceSearch = async () => [];
      exports.handleTurnByTurnRoute = async () => ({});
    `,
  };

  const postedMessages = [];
  const iframeListeners = {};
  const chatFrame = {
    id: "mmFrameChat",
    listeners: iframeListeners,
    style: { removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    getAttribute: () => "./mobile-chat.html?embed=1",
    setAttribute() {},
    addEventListener(ev, fn) {
      (iframeListeners[ev] ||= []).push(fn);
    },
    contentWindow: {
      postMessage: (msg, targetOrigin) => postedMessages.push({ msg, targetOrigin }),
    },
  };

  const trackedIntervals = [];
  const trackedTimeouts = [];
  const origSetInterval = globalThis.setInterval;
  const origSetTimeout = globalThis.setTimeout;
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origMutationObserver = globalThis.MutationObserver;
  const origCustomEvent = globalThis.CustomEvent;

  globalThis.setInterval = (fn, ms, ...args) => {
    const t = origSetInterval(fn, ms, ...args);
    t.unref?.();
    trackedIntervals.push(t);
    return t;
  };
  globalThis.setTimeout = (fn, ms, ...args) => {
    const t = origSetTimeout(fn, ms, ...args);
    if ((Number(ms) || 0) >= 250) t.unref?.();
    trackedTimeouts.push(t);
    return t;
  };

  const fakeDoc = {
    hidden: false,
    readyState: "complete",
    body: { classList: { add() {}, remove() {} } },
    getElementById: (id) => (id === "mmFrameChat" ? chatFrame : null),
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: () => {},
    createElement: () => ({ style: { removeProperty() {} }, classList: { add() {}, remove() {}, contains: () => false }, setAttribute() {}, getAttribute: () => "" }),
  };
  const fakeWin = {
    document: fakeDoc,
    location: { href: "http://localhost/index.html", origin: "http://localhost" },
    addEventListener: () => {},
    dispatchEvent: () => true,
    fetch: async () => new Response("{}", { status: 404 }),
  };
  fakeWin.window = fakeWin;
  fakeWin.self = fakeWin;
  fakeWin.top = fakeWin;

  globalThis.window = fakeWin;
  globalThis.document = fakeDoc;
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.CustomEvent = class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } };
  if (!globalThis.navigator) {
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent: "Android" },
      configurable: true,
      writable: true,
    });
  }

  try {
    const nativeCode = await bundleTs(path.join(MOBILE_ROOT, "src", "native-entry.ts"), nativeMocks);
    loadCjs(nativeCode, "native-entry.ts");

    // Allow async radio.init() microtasks to settle
    await new Promise((r) => origSetTimeout(r, 40));

    const api = fakeWin.MeshMapsNative;
    assert.ok(api, "window.MeshMapsNative must be installed");
    assert.equal(typeof api.runNodeAdmin, "function", "MeshMapsNative.runNodeAdmin must be exposed");
    assert.equal(typeof api.sendChat, "function", "MeshMapsNative.sendChat must be exposed");

    const st = api.getStatus();
    assert.equal(st.hydrated, true, "MeshMapsNative.getStatus().hydrated must be true after init()");

    // Verify iframe load event dispatches meshmaps-chats-updated with hydrated flag
    postedMessages.length = 0;
    for (const fn of iframeListeners.load || []) {
      fn();
    }
    assert.ok(
      postedMessages.some((p) => p.msg?.type === "meshmaps-chats-updated" && p.msg?.hydrated === true),
      "mmFrameChat load event must dispatch meshmaps-chats-updated with hydrated: true"
    );

    // Verify nextChatSig includes myNodeNum & hydrated in native-entry.ts source
    const nativeSrc = fs.readFileSync(path.join(MOBILE_ROOT, "src", "native-entry.ts"), "utf8");
    assert.match(nativeSrc, /nextChatSig[\s\S]{0,120}myNodeNum/, "nextChatSig must include radio.myNodeNum");
    assert.match(nativeSrc, /nextChatSig[\s\S]{0,120}hydrated/, "nextChatSig must include radio.hydrated");

    // Verify fetch intercepts for /api/radio-config, /api/node-admin, /api/chat/send (replyId)
    const cfgGetResp = await fakeWin.fetch("/api/radio-config");
    assert.equal(cfgGetResp.status, 200);
    const cfgGetJson = await cfgGetResp.json();
    assert.equal(cfgGetJson.ok, true);
    assert.ok(cfgGetJson.config?.lora, "GET /api/radio-config must return config snapshot");

    // /api/node-admin disconnected -> 503
    const adm503 = await fakeWin.fetch("/api/node-admin", {
      method: "POST",
      body: JSON.stringify({ action: "reboot" }),
    });
    assert.equal(adm503.status, 503);

    // /api/chat/send disconnected -> 503; garbage replyId or valid replyId contract check
    const send503 = await fakeWin.fetch("/api/chat/send", {
      method: "POST",
      body: JSON.stringify({ text: "Hi", channel: 0, destId: "^all", replyId: 12345 }),
    });
    assert.equal(send503.status, 503);

    // Static check that native-entry.ts intercepts /api/node-admin and passes replyId on /api/chat/send & /api/v1/chats
    assert.ok(nativeSrc.includes("/api/node-admin"), "native-entry.ts must intercept /api/node-admin");
    assert.ok(nativeSrc.includes("/api/radio-config"), "native-entry.ts must intercept /api/radio-config");
    assert.ok(nativeSrc.includes("replyId"), "native-entry.ts must propagate replyId");
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.setTimeout = origSetTimeout;
    globalThis.window = origWindow;
    globalThis.document = origDocument;
    if (origNavigatorDesc) Object.defineProperty(globalThis, "navigator", origNavigatorDesc);
    globalThis.MutationObserver = origMutationObserver;
    globalThis.CustomEvent = origCustomEvent;
    for (const t of trackedIntervals) clearInterval(t);
    for (const t of trackedTimeouts) clearTimeout(t);
  }
});

// ===========================================================================
// 4. mobile-chat.html (vm): buildDirtyCfgPatch, execNodeAdmin, refreshHttpState cache preservation
// ===========================================================================
test("R7d: mobile-chat.html buildDirtyCfgPatch key dirty flags, execNodeAdmin error throw, and refreshHttpState disconnected warm cache preservation", async () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, "mobile", "static", "mobile-chat.html"), "utf8");
  const scriptMatches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const mainScript = scriptMatches.map((m) => m[1]).sort((a, b) => b.length - a.length)[0];
  assert.ok(mainScript && mainScript.length > 5000, "Expected main inline <script> in mobile-chat.html");

  const trackedIntervals = [];
  const trackedTimeouts = [];
  const lsMap = new Map();
  const scopeAddr = "aa:bb:cc:dd:ee:11";
  lsMap.set(
    "mm_http_chats_cache_v1",
    JSON.stringify({
      lastScope: scopeAddr,
      scopes: {
        [scopeAddr]: {
          ts: 1760000000,
          chats: [
            {
              id: 50501,
              from: "!22222222",
              fromName: "Peer Node",
              fromShort: "PEER",
              to: "^all",
              channel: 0,
              threadKey: "ch:0",
              text: "Warm HTTP cache message",
              ts: 1760000000,
              outgoing: false,
            },
          ],
        },
      },
    })
  );

  const elCache = new Map();
  const makeEl = (id = "") => {
    const cls = new Set();
    const qCache = new Map();
    const el = {
      id,
      value: "",
      checked: false,
      disabled: false,
      innerHTML: "",
      textContent: "",
      scrollTop: 0,
      scrollHeight: 0,
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      classList: {
        add: (...cs) => cs.forEach((c) => cls.add(c)),
        remove: (...cs) => cs.forEach((c) => cls.delete(c)),
        toggle: (c, f) => (f === undefined ? (cls.has(c) ? (cls.delete(c), false) : (cls.add(c), true)) : (f ? cls.add(c) : cls.delete(c), Boolean(f))),
        contains: (c) => cls.has(c),
      },
      addEventListener() {},
      removeEventListener() {},
      setAttribute() {},
      getAttribute: () => null,
      hasAttribute: () => false,
      querySelector: (sel) => {
        if (!qCache.has(sel)) qCache.set(sel, makeEl(sel));
        return qCache.get(sel);
      },
      querySelectorAll: () => [],
      closest: () => null,
      focus() {},
      scrollIntoView() {},
      appendChild: (c) => c,
    };
    return el;
  };
  const getEl = (id) => {
    if (!elCache.has(id)) elCache.set(id, makeEl(id));
    return elCache.get(id);
  };

  let mockNative = null;
  const mockFetch = async (url) => {
    const u = String(url);
    let data = { ok: true };
    if (u.includes("/api/status")) {
      data = { ok: true, connected: false, node: null, status: "Disconnected" };
    } else if (u.includes("/api/v1/chats")) {
      data = { ok: true, chats: [] };
    } else if (u.includes("/api/nodes")) {
      data = { ok: true, nodes: [] };
    } else if (u.includes("/api/map-state")) {
      data = { ok: true, nodes: [] };
    } else if (u.includes("/api/channels")) {
      data = { ok: true, channels: [{ index: 0, role: 1, name: "LongFast" }] };
    } else if (u.includes("/api/radio-config")) {
      data = { ok: true, config: { lora: {}, device: {}, position: {}, user: {}, mqtt: {}, telemetry: {} } };
    } else if (u.includes("meshmaps-config.json")) {
      data = {};
    }
    return { ok: true, status: 200, json: async () => data };
  };

  const fakeDoc = {
    hidden: false,
    body: makeEl("body"),
    getElementById: getEl,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: () => makeEl(),
  };
  const fakeWin = {
    document: fakeDoc,
    location: { href: "http://127.0.0.1:8513/mobile-chat.html", origin: "http://127.0.0.1:8513", search: "" },
    addEventListener() {},
    removeEventListener() {},
    postMessage() {},
    open() {},
    confirm: () => true,
    fetch: mockFetch,
    get MeshMapsNative() {
      return mockNative;
    },
    set MeshMapsNative(v) {
      mockNative = v;
    },
  };
  fakeWin.parent = fakeWin;
  fakeWin.window = fakeWin;

  const sandbox = {
    window: fakeWin,
    parent: fakeWin,
    document: fakeDoc,
    navigator: { userAgent: "Mozilla/5.0", clipboard: { writeText: async () => {} } },
    localStorage: {
      getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
      setItem: (k, v) => lsMap.set(k, String(v)),
      removeItem: (k) => lsMap.delete(k),
    },
    fetch: mockFetch,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Error,
    Promise,
    RegExp,
    console,
    requestAnimationFrame: (cb) => {
      const t = setTimeout(cb, 0);
      trackedTimeouts.push(t);
      return t;
    },
    setTimeout: (cb, ms, ...args) => {
      const t = setTimeout(cb, ms, ...args);
      if ((Number(ms) || 0) >= 250) t.unref?.();
      trackedTimeouts.push(t);
      return t;
    },
    clearTimeout,
    setInterval: (cb, ms, ...args) => {
      const t = setInterval(cb, ms, ...args);
      t.unref?.();
      trackedIntervals.push(t);
      return t;
    },
    clearInterval,
  };

  try {
    const ctx = vm.createContext(sandbox);
    vm.runInContext(mainScript, ctx);
    await new Promise((r) => setTimeout(r, 30));

    // 1. refreshHttpState() preserves warm mm_http_chats_cache_v1 when /api/status reports disconnected (node: null)
    await vm.runInContext("refreshHttpState({ force: true })", ctx);
    const chatsAfterRefresh = vm.runInContext("httpState.chats", ctx);
    assert.ok(
      Array.isArray(chatsAfterRefresh) && chatsAfterRefresh.some((c) => c.text === "Warm HTTP cache message"),
      "refreshHttpState() must preserve warm mm_http_chats_cache_v1 chats when /api/status reports disconnected (node: null)"
    );

    // 2. buildDirtyCfgPatch() emits privateKeyDirty: true and adminKeysDirty: true when keys are dirty
    const validKey1 = Buffer.alloc(32, 0x12).toString("base64");
    const validKey2 = Buffer.alloc(32, 0x34).toString("base64");
    const patch = vm.runInContext(
      `(() => {
        cfgDraft = {
          security: {
            isManaged: true,
            adminChannelEnabled: false,
            serialEnabled: false,
            debugLogApiEnabled: false,
            privateKey: ${JSON.stringify(validKey1)},
            adminKeys: [${JSON.stringify(validKey2)}],
          },
        };
        cfgDirtySections.clear();
        cfgDirtySections.add("security");
        privateKeyDirty = true;
        adminKeysDirty = true;
        return buildDirtyCfgPatch(false);
      })()`,
      ctx
    );
    assert.equal(patch.security?.privateKeyDirty, true, "buildDirtyCfgPatch() must emit privateKeyDirty: true");
    assert.equal(patch.security?.adminKeysDirty, true, "buildDirtyCfgPatch() must emit adminKeysDirty: true");
    assert.equal(patch.security?.privateKey, validKey1);
    assert.deepEqual(Array.from(patch.security?.adminKeys || []), [validKey2]);

    // 3. execNodeAdmin() throws when native runNodeAdmin returns { ok: false, error }
    mockNative = {
      runNodeAdmin: async () => ({ ok: false, error: "Radio not connected" }),
    };
    await assert.rejects(
      () => vm.runInContext("execNodeAdmin('reboot', { secs: 2 })", ctx),
      /Radio not connected/,
      "execNodeAdmin() must throw when runNodeAdmin returns { ok: false, error }"
    );
  } finally {
    for (const t of trackedIntervals) clearInterval(t);
    for (const t of trackedTimeouts) clearTimeout(t);
  }
});
