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
    name: "mm-r14-mocks",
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

function encVarint(v) {
  const out = [];
  let n = v >>> 0;
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n & 0x7f);
  return out;
}
function encBytes(fieldNo, sub) {
  return [...encVarint((fieldNo << 3) | 2), ...encVarint(sub.length), ...sub];
}
function encVarField(fieldNo, val) {
  return [...encVarint((fieldNo << 3) | 0), ...encVarint(val >>> 0)];
}
function encFixed32(fieldNo, val) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setUint32(0, val >>> 0, true);
  return [...encVarint((fieldNo << 3) | 5), ...new Uint8Array(buf)];
}
function encF32(fieldNo, val) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, val, true);
  return [...encVarint((fieldNo << 3) | 5), ...new Uint8Array(buf)];
}
function encStr(fieldNo, s) {
  const bytes = Array.from(Buffer.from(s, "utf8"));
  return encBytes(fieldNo, bytes);
}

function encodeFromRadioStoreForward(seqId, { fromNum, toNum = 0xffffffff, pktId = 9001, channel = 0, rxTime = 1760000100, sfBytes }) {
  const dataBytes = [
    ...encVarField(1, 65), // PORTNUM.STORE_FORWARD_APP
    ...encBytes(2, sfBytes),
  ];
  const pktBytes = [
    ...encFixed32(1, fromNum),
    ...encFixed32(2, toNum),
    ...encVarField(3, channel),
    ...encBytes(4, dataBytes),
    ...encFixed32(6, pktId),
    ...encFixed32(7, rxTime),
  ];
  return Uint8Array.from([
    ...encVarField(1, seqId),
    ...encBytes(2, pktBytes),
  ]);
}

function encodeFromRadioPowerMetrics(seqId, { fromNum, pktId = 8001, rxTime, batteryLevel, voltage, ch1V, ch2V, ch3V }) {
  const dmBytes = [];
  if (batteryLevel !== undefined) dmBytes.push(...encVarField(1, batteryLevel));
  if (voltage !== undefined) dmBytes.push(...encF32(2, voltage));
  const pmBytes = [];
  if (ch1V !== undefined) pmBytes.push(...encF32(1, ch1V));
  if (ch2V !== undefined) pmBytes.push(...encF32(3, ch2V));
  if (ch3V !== undefined) pmBytes.push(...encF32(5, ch3V));
  const telBytes = [...encFixed32(1, rxTime)];
  if (dmBytes.length) telBytes.push(...encBytes(2, dmBytes));
  if (pmBytes.length) telBytes.push(...encBytes(5, pmBytes));
  const dataBytes = [...encVarField(1, 67), ...encBytes(2, telBytes)];
  const pktBytes = [
    ...encFixed32(1, fromNum),
    ...encFixed32(2, 0xffffffff),
    ...encBytes(4, dataBytes),
    ...encFixed32(6, pktId),
    ...encFixed32(7, rxTime),
  ];
  return Uint8Array.from([...encVarField(1, seqId), ...encBytes(2, pktBytes)]);
}

function createMgrHooks() {
  const state = {
    prefStore: new Map(),
    prefHistory: [],
    bleWrites: [],
    bleReadQueue: [],
    bleReadCalls: 0,
    connectCalls: [],
  };
  globalThis.__mmR14State = state;
  const mockModules = {
    "@capacitor-community/bluetooth-le": `
      const S = globalThis.__mmR14State;
      exports.ConnectionPriority = { CONNECTION_PRIORITY_HIGH: 1 };
      exports.ScanMode = { SCAN_MODE_LOW_POWER: 0, SCAN_MODE_BALANCED: 1, SCAN_MODE_LOW_LATENCY: 2 };
      exports.numbersToDataView = (arr) => new DataView(Uint8Array.from(arr).buffer);
      exports.dataViewToNumbers = (dv) => Array.from(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
      exports.BleClient = {
        initialize: async () => {},
        requestLEScan: async () => {},
        stopLEScan: async () => {},
        getConnectedDevices: async () => [],
        getBondedDevices: async () => [],
        connect: async (deviceId, onDisc, opts) => { S.connectCalls.push({ deviceId, opts }); },
        disconnect: async () => {},
        requestConnectionPriority: async () => {},
        startNotifications: async () => {},
        stopNotifications: async () => {},
        read: async () => {
          S.bleReadCalls += 1;
          if (S.bleReadQueue.length > 0) {
            const next = S.bleReadQueue.shift();
            if (next instanceof Error) throw next;
            return new DataView(Uint8Array.from(next).buffer);
          }
          return new DataView(new ArrayBuffer(0));
        },
        write: async (_addr, _svc, _chr, dv) => {
          S.bleWrites.push(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
        },
      };
    `,
    "@capacitor/preferences": `
      const S = globalThis.__mmR14State;
      exports.Preferences = {
        get: async ({ key }) => ({ value: S.prefStore.has(key) ? S.prefStore.get(key) : null }),
        set: async ({ key, value }) => { S.prefStore.set(key, value); S.prefHistory.push({ key, value }); },
        remove: async ({ key }) => { S.prefStore.delete(key); },
      };
    `,
    "@capacitor/geolocation": `exports.Geolocation = { getCurrentPosition: async () => ({ coords: { latitude: 43.16, longitude: -77.61 } }) };`,
    "./sweep-plugin": `exports.MeshMapsSweep = { addListener: async () => ({ remove: async () => {} }), startForegroundSweep: async () => ({ ok: true }), updateForegroundSweep: async () => ({ ok: true }), stopForegroundSweep: async () => ({ ok: true }), notifyChat: async () => ({ ok: true }), tcpConnect: async () => ({ ok: true }), tcpWrite: async () => ({ ok: true }), tcpDisconnect: async () => ({ ok: true }), pushTcpFromRadio: async () => ({ ok: true }), ackTcpToRadio: async () => ({ ok: true }), resetTcpClients: async () => ({ ok: true }), getBridgeInfo: async () => ({ ok: true, tcpRelayEnabled: false }), setTcpRelay: async () => ({ ok: true, tcpRelayEnabled: false }), shareCsv: async () => ({ ok: true }) };`,
  };
  return { state, mockModules };
}

function patchDocumentForNode() {
  if (typeof globalThis.document === "undefined") {
    globalThis.document = {
      hidden: false,
      readyState: "complete",
      getElementById: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    };
  }
}

test("R14a: meshtastic-proto decodes StoreAndForward stats/history/heartbeat and encodes channel/destNum/from=0", async () => {
  const code = await bundleTs(path.join(MOBILE_ROOT, "src", "meshtastic-proto.ts"));
  const proto = loadCjs(code, "meshtastic-proto.ts");

  // 1. ROUTER_STATS (rr = 7) with stats field 2
  const statsSub = [
    ...encVarField(1, 420),
    ...encVarField(2, 85),
    ...encVarField(3, 100),
    ...encVarField(4, 3600),
    ...encVarField(5, 14),
    ...encVarField(6, 9),
    ...encVarField(7, 1),
    ...encVarField(8, 50),
    ...encVarField(9, 1440),
  ];
  const statsFr = encodeFromRadioStoreForward(1, {
    fromNum: 0x55555555,
    sfBytes: [...encVarField(1, proto.STORE_FORWARD_RR.ROUTER_STATS), ...encBytes(2, statsSub)],
  });
  const decStats = proto.decodeFromRadio(statsFr);
  assert.equal(decStats.packet?.storeForward?.rr, 7);
  assert.equal(decStats.packet?.storeForward?.stats?.messagesTotal, 420);
  assert.equal(decStats.packet?.storeForward?.stats?.messagesSaved, 85);
  assert.equal(decStats.packet?.storeForward?.stats?.heartbeat, true);
  assert.equal(decStats.packet?.storeForward?.stats?.returnWindow, 1440);

  // 2. ROUTER_HISTORY (rr = 6) with history field 3
  const histSub = [...encVarField(1, 12), ...encVarField(2, 720), ...encVarField(3, 1760000000)];
  const histFr = encodeFromRadioStoreForward(2, {
    fromNum: 0x55555555,
    sfBytes: [...encVarField(1, proto.STORE_FORWARD_RR.ROUTER_HISTORY), ...encBytes(3, histSub)],
  });
  const decHist = proto.decodeFromRadio(histFr);
  assert.equal(decHist.packet?.storeForward?.rr, 6);
  assert.equal(decHist.packet?.storeForward?.history?.historyMessages, 12);
  assert.equal(decHist.packet?.storeForward?.history?.window, 720);
  assert.equal(decHist.packet?.storeForward?.history?.lastRequest, 1760000000);

  // 3. ROUTER_HEARTBEAT (rr = 2) with heartbeat field 4
  const hbSub = [...encVarField(1, 900), ...encVarField(2, 1)];
  const hbFr = encodeFromRadioStoreForward(3, {
    fromNum: 0x55555555,
    sfBytes: [...encVarField(1, proto.STORE_FORWARD_RR.ROUTER_HEARTBEAT), ...encBytes(4, hbSub)],
  });
  const decHb = proto.decodeFromRadio(hbFr);
  assert.equal(decHb.packet?.storeForward?.rr, 2);
  assert.equal(decHb.packet?.storeForward?.heartbeat?.period, 900);
  assert.equal(decHb.packet?.storeForward?.heartbeat?.secondary, 1);

  // 4. encodeStoreForwardHistoryRequest preserves channel, destNum, lastRequest, and from=0
  const reqToRadio = proto.encodeStoreForwardHistoryRequest(0, 777123, 360, 40, 2, 0x55555555, 1760000050);
  // Strip outer ToRadio tag 1 (0x0a, len) -> wraps MeshPacket directly as FromRadio field 2 for decode verification
  const toReader = [];
  let idx = 1;
  let len = 0;
  let shift = 0;
  while (idx < reqToRadio.length) {
    const b = reqToRadio[idx++];
    len |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  const innerPkt = Array.from(reqToRadio.slice(idx, idx + len));
  const syntheticFr = Uint8Array.from([...encVarField(1, 9), ...encBytes(2, innerPkt)]);
  const decReq = proto.decodeFromRadio(syntheticFr);
  assert.equal(decReq.packet?.from, 0, "from=0 must not be replaced when myNodeNum=0");
  assert.equal(decReq.packet?.to, 0x55555555);
  assert.equal(decReq.packet?.channel, 2);
  assert.equal(decReq.packet?.storeForward?.rr, 65);
  assert.equal(decReq.packet?.storeForward?.history?.window, 360);
  assert.equal(decReq.packet?.storeForward?.history?.historyMessages, 40);
  assert.equal(decReq.packet?.storeForward?.history?.lastRequest, 1760000050);

  // 5. Reject broadcast 0xffffffff or invalid 0 S&F CLIENT_HISTORY targets so private stats can never leak on ^all
  assert.throws(
    () => proto.encodeStoreForwardHistoryRequest(0, 777124, 1440, 100, 0, 0xffffffff),
    /unicast/i
  );
  assert.throws(
    () => proto.encodeStoreForwardHistoryRequest(0, 777125, 1440, 100, 0, 0),
    /unicast/i
  );
});

test("R14b: Multi-radio chat combining across switches, DM isolation, reply rules, clearRadioCache, and 500 cap", async () => {
  patchDocumentForNode();
  const { state, mockModules } = createMgrHooks();
  const origSetInterval = globalThis.setInterval;
  const origSetTimeout = globalThis.setTimeout;
  const timers = [];
  globalThis.setInterval = (fn, ms, ...a) => { const t = origSetInterval(fn, ms, ...a); t.unref?.(); timers.push(t); return t; };
  globalThis.setTimeout = (fn, ms, ...a) => { const t = origSetTimeout(fn, ms, ...a); t.unref?.(); timers.push(t); return t; };

  try {
    const code = await bundleTs(path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), mockModules);
    const mod = loadCjs(code, "ble-radio-manager.ts");
    const protoCode = await bundleTs(path.join(MOBILE_ROOT, "src", "meshtastic-proto.ts"));
    const proto = loadCjs(protoCode, "meshtastic-proto.ts");

    const addrA = "AA:AA:AA:AA:AA:01";
    const addrB = "BB:BB:BB:BB:BB:02";
    const numA = 0x11111111;
    const numB = 0x22222222;
    const numCharlie = 0x33333333;
    const numDave = 0x44444444;

    const mgr = new mod.StandaloneRadioManager();
    await mgr.init();
    mgr.savedRadios.set(addrA, {
      address: addrA, name: "RadioA", type: "ble", state: "disconnected",
      packets: 0, cached: true, cachedNodes: 1, cachedMessages: 4, seen_ts: 1760000100,
    });
    mgr.savedRadios.set(addrB, {
      address: addrB, name: "RadioB", type: "ble", state: "disconnected",
      packets: 0, cached: true, cachedNodes: 1, cachedMessages: 1, seen_ts: 1760000200,
    });

    const skA = mgr.scopeKey(addrA);
    const skB = mgr.scopeKey(addrB);
    state.prefStore.set(`mm_nodes_${skA}`, JSON.stringify({ myNodeNum: numA, nodes: [] }));
    state.prefStore.set(`mm_nodes_${skB}`, JSON.stringify({ myNodeNum: numB, nodes: [] }));
    state.prefStore.set(`mm_chats_${skA}`, JSON.stringify([
      { id: 1001, from: "!11111111", fromName: "RadioA", fromShort: "RADA", to: "^all", channel: 0, threadKey: "ch:0", text: "A bcast", ts: 1760000100, outgoing: true, viaAddr: addrA, viaRadioId: "!11111111", viaRadioName: "RadioA" },
      { id: 1002, from: "!11111111", fromName: "RadioA", fromShort: "RADA", to: "!33333333", channel: 0, threadKey: "dm:!33333333", text: "A DM to Charlie", ts: 1760000110, outgoing: true, viaAddr: addrA, viaRadioId: "!11111111", viaRadioName: "RadioA" },
      { id: 1003, from: "!33333333", fromName: "Charlie", fromShort: "CHAR", to: "!11111111", channel: 0, threadKey: "dm:!33333333", text: "Charlie DM to A", ts: 1760000120, outgoing: false, viaAddr: addrA, viaRadioId: "!11111111", viaRadioName: "RadioA" },
      { id: 1004, from: "!11111111", fromName: "RadioA", fromShort: "RADA", to: "!22222222", channel: 0, threadKey: "dm:!22222222", text: "A direct to B", ts: 1760000130, outgoing: true, viaAddr: addrA, viaRadioId: "!11111111", viaRadioName: "RadioA" },
    ]));
    state.prefStore.set(`mm_chats_${skB}`, JSON.stringify([
      { id: 2001, from: "!44444444", fromName: "Dave", fromShort: "DAVE", to: "^all", channel: 0, threadKey: "ch:0", text: "B heard Dave", ts: 1760000200, outgoing: false, viaAddr: addrB, viaRadioId: "!22222222", viaRadioName: "RadioB" },
    ]));

    // Connect Radio B and deliver MyNodeInfo for B
    await mgr.connectBle(addrB, "RadioB");
    mgr.handleFromRadioBytes(proto.encodeFromRadioMyInfo(2, numB));

    assert.equal(mgr.chatMessages.length, 5, "Connecting to Radio B must retain and combine all 5 chats from Radio A and Radio B");
    const m1002 = mgr.chatMessages.find((m) => m.id === 1002);
    const m1003 = mgr.chatMessages.find((m) => m.id === 1003);
    const m1004 = mgr.chatMessages.find((m) => m.id === 1004);
    assert.equal(m1002?.outgoing, true, "Radio A -> Charlie DM must remain outgoing=true when switched to Radio B");
    assert.equal(m1002?.threadKey, "dm:!33333333", "Radio A -> Charlie DM threadKey must remain dm:!33333333");
    assert.equal(m1003?.outgoing, false);
    assert.equal(m1003?.threadKey, "dm:!33333333");
    assert.equal(m1004?.outgoing, false, "Direct DM A->B must re-orient to outgoing=false when viewed on Radio B");
    assert.equal(m1004?.threadKey, "dm:!11111111", "Direct DM A->B must orient threadKey to dm:!11111111 on Radio B");

    // Radio B CAN reply to Radio A's message 1001, while Radio B cannot reply to its own sent message
    state.bleWrites.length = 0;
    const replyOk = await mgr.sendChatMessage("Reply from B to A", 0, "^all", 1001);
    assert.equal(replyOk, true, "Radio B must be allowed to reply to Radio A's message");
    const bOwn = mgr.chatMessages.find((m) => m.text === "Reply from B to A");
    assert.ok(bOwn && bOwn.viaAddr === addrB && bOwn.viaRadioId === "!22222222");
    await assert.rejects(() => mgr.sendChatMessage("Blocked self", 0, "^all", bOwn.id), /own message/i);

    // persistChatsOnlyImmediate writes mm_chats_<skB> LAST as a JSON Array
    await mgr.persistCurrentRadioCache();
    const chatPrefWrites = state.prefHistory.filter((p) => p.key.startsWith("mm_chats_"));
    const lastChatPref = chatPrefWrites[chatPrefWrites.length - 1];
    assert.ok(lastChatPref && lastChatPref.key === `mm_chats_${skB}`);
    const parsedArr = JSON.parse(lastChatPref.value);
    assert.ok(Array.isArray(parsedArr), "mm_chats_<sk> must remain a JSON Array");
    assert.ok(!parsedArr.some((m) => m.id === 1002), "Radio B's scoped mm_chats_<skB> must not duplicate Radio A-only chats");

    // Overlapping broadcast heard by BOTH A and B survives clearRadioCache(addrB) via surviving Radio A cache
    const sharedPkt = proto.encodeFromRadioChatPacket(55, {
      id: 5001,
      fromNum: numCharlie,
      toNum: 0xffffffff,
      channel: 0,
      text: "Shared broadcast on A and B",
      ts: 1760000210,
    });
    mgr.handleFromRadioBytes(sharedPkt);
    assert.ok(mgr.chatMessages.some((m) => m.id === 5001));
    await mgr.persistCurrentRadioCache();
    // Ensure Radio A cache also holds id=5001 so clearing B keeps it via A
    const prevA = JSON.parse(state.prefStore.get(`mm_chats_${skA}`));
    prevA.push({ id: 5001, from: "!33333333", fromName: "Charlie", fromShort: "CHAR", to: "^all", channel: 0, threadKey: "ch:0", text: "Shared broadcast on A and B", ts: 1760000210, outgoing: false, viaAddr: addrA, viaRadioId: "!11111111", viaRadioName: "RadioA" });
    state.prefStore.set(`mm_chats_${skA}`, JSON.stringify(prevA));
    await mgr.clearRadioCache(addrB);
    assert.ok(mgr.chatMessages.some((m) => m.id === 5001), "clearRadioCache(addrB) must preserve overlapping mesh msg still cached on Radio A");

    // Restore B message then clear Radio A cache -> prunes only Radio A-only chats while preserving Radio B chats
    await mgr.connectBle(addrB, "RadioB");
    mgr.handleFromRadioBytes(proto.encodeFromRadioMyInfo(3, numB));
    mgr.handleFromRadioBytes(
      proto.encodeFromRadioChatPacket(56, {
        id: 2001,
        fromNum: numDave,
        toNum: 0xffffffff,
        channel: 0,
        text: "B heard Dave",
        ts: 1760000220,
      })
    );
    await mgr.persistCurrentRadioCache();
    await mgr.clearRadioCache(addrA);
    assert.ok(!mgr.chatMessages.some((m) => m.id === 1002), "clearRadioCache(addrA) must prune Radio A-only DM");
    assert.ok(mgr.chatMessages.some((m) => m.id === 2001), "clearRadioCache(addrA) must preserve Radio B chats");

    // Cold boot with corrupt JSON in mm_chats_<skA> must still combine valid Radio B + combined chats without throwing
    state.prefStore.set(`mm_chats_${skA}`, "{corrupt-json");
    const mgrCold = new mod.StandaloneRadioManager();
    await mgrCold.init();
    assert.ok(mgrCold.chatMessages.some((m) => m.id === 2001), "Cold boot must combine surviving chats despite corrupt key");
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.setTimeout = origSetTimeout;
    for (const t of timers) clearTimeout(t);
  }
});

test("R14c: syncHistoryDetailed offline merge, connected fromNum=0, channel+S&F targeting, to=0 broadcast, drain recovery", async () => {
  patchDocumentForNode();
  const { state, mockModules } = createMgrHooks();
  const origSetInterval = globalThis.setInterval;
  const origSetTimeout = globalThis.setTimeout;
  const timers = [];
  globalThis.setInterval = (fn, ms, ...a) => { const t = origSetInterval(fn, ms, ...a); t.unref?.(); timers.push(t); return t; };
  globalThis.setTimeout = (fn, ms, ...a) => { const t = origSetTimeout(fn, ms, ...a); t.unref?.(); timers.push(t); return t; };

  try {
    const code = await bundleTs(path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), mockModules);
    const mod = loadCjs(code, "ble-radio-manager.ts");
    const protoCode = await bundleTs(path.join(MOBILE_ROOT, "src", "meshtastic-proto.ts"));
    const proto = loadCjs(protoCode, "meshtastic-proto.ts");

    const addrA = "AA:BB:CC:DD:EE:10";
    const mgr = new mod.StandaloneRadioManager();
    await mgr.init();
    mgr.savedRadios.set(addrA, {
      address: addrA, name: "RoofNode", type: "ble", state: "disconnected",
      packets: 0, cached: true, cachedNodes: 1, cachedMessages: 1, seen_ts: 1760000100,
    });
    const skA = mgr.scopeKey(addrA);
    state.prefStore.set(`mm_chats_${skA}`, JSON.stringify([
      { id: 3001, from: "!99999999", fromName: "Peer", fromShort: "PEER", to: "^all", channel: 0, threadKey: "ch:0", text: "Saved offline chat", ts: 1760000100, outgoing: false },
    ]));

    // 1. Offline call merges saved radios cleanly
    const offRes = await mgr.syncHistoryDetailed({ address: addrA });
    assert.equal(offRes.ok, false);
    assert.equal(offRes.connected, false);
    assert.equal(offRes.mode, "offline-cache");
    assert.equal(offRes.requestsSent, 0);
    assert.ok(offRes.combinedChats >= 1);
    assert.ok(mgr.chatMessages.some((m) => m.id === 3001));

    // 2. Connected BLE with myNodeNum=0, discovered S&F server, channel=2
    mgr.activeAddr = addrA;
    mgr.activeType = "ble";
    mgr.activeName = "RoofNode";
    mgr.connected = true;
    mgr.myNodeNum = 0;

    // Discover S&F server via ROUTER_HEARTBEAT (rr=2)
    mgr.handleFromRadioBytes(
      encodeFromRadioStoreForward(5, {
        fromNum: 0x55555555,
        sfBytes: [...encVarField(1, 2), ...encBytes(4, [...encVarField(1, 600), ...encVarField(2, 0)])],
      })
    );
    assert.ok(mgr.sfServers.has(0x55555555), "ROUTER_HEARTBEAT must register S&F server");

    // Simulate incoming ROUTER_HISTORY + ROUTER_TEXT_BROADCAST (with pkt.to = 0) during immediate drainFromRadio()
    const sfReplyTextFrame = encodeFromRadioStoreForward(6, {
      fromNum: 0x44444444,
      toNum: 0,
      channel: 2,
      pktId: 4001,
      sfBytes: [...encVarField(1, 9), ...encStr(5, "Recovered ch2 history with to=0")],
    });
    const sfReplyHistFrame = encodeFromRadioStoreForward(7, {
      fromNum: 0x55555555,
      sfBytes: [...encVarField(1, 6), ...encBytes(3, [...encVarField(1, 1), ...encVarField(2, 720), ...encVarField(3, 1760000200)])],
    });
    state.bleReadQueue.push(sfReplyHistFrame, sfReplyTextFrame);
    state.bleWrites.length = 0;
    state.bleReadCalls = 0;

    const liveRes = await mgr.syncHistoryDetailed({ windowMin: 720, maxMessages: 50, channel: 2 });
    assert.equal(liveRes.ok, true);
    assert.equal(liveRes.connected, true);
    assert.equal(liveRes.mode, "live-sf");
    assert.equal(liveRes.sfAvailable, true);
    assert.equal(liveRes.sfServerCount, 1);
    assert.equal(liveRes.requestsSent, 2, "Should request ch=2 & ch=0 against discovered unicast S&F server ONLY (never broadcast ^all)");
    assert.ok(state.bleReadCalls >= 1, "syncHistoryDetailed must trigger immediate BLE drainFromRadio()");

    // Verify all outgoing ToRadio requests use from=0 and unicast S&F server dest=0x55555555 (never 0xffffffff)
    for (const w of state.bleWrites) {
      let i = 1, l = 0, s = 0;
      while (i < w.length) {
        const b = w[i++];
        l |= (b & 0x7f) << s;
        if ((b & 0x80) === 0) break;
        s += 7;
      }
      const fr = proto.decodeFromRadio(Uint8Array.from([...encVarField(1, 1), ...encBytes(2, Array.from(w.slice(i, i + l)))]));
      assert.equal(fr.packet?.from, 0, "Outgoing S&F request must use from=0 when myNodeNum=0");
      assert.equal(fr.packet?.to, 0x55555555, "Outgoing S&F request must NEVER target 0xffffffff ^all");
      assert.equal(fr.packet?.storeForward?.rr, 65);
    }

    const recovered = mgr.chatMessages.find((m) => m.id === 4001);
    assert.ok(recovered, "Immediate drainFromRadio should ingest S&F reply text");
    assert.equal(recovered.to, "^all", "pkt.to === 0 must normalize to broadcast ^all");
    assert.equal(recovered.threadKey, "ch:2");

    // 3. Clicking Sync History for a DIFFERENT offline saved radio while addrA is connected must NOT send S&F over addrA
    const addrB = "AA:BB:CC:DD:EE:22";
    const skB = mgr.scopeKey(addrB);
    mgr.savedRadios.set(addrB, {
      address: addrB, name: "HandHeldB", type: "ble", state: "offline",
      packets: 0, cached: true, cachedNodes: 1, cachedMessages: 1, seen_ts: 1760000100,
    });
    state.prefStore.set(`mm_chats_${skB}`, JSON.stringify([
      { id: 3002, from: "!88888888", fromName: "HandPeer", fromShort: "HP", to: "^all", channel: 0, threadKey: "ch:0", text: "From offline B", ts: 1760000150, outgoing: false },
    ]));
    state.bleWrites.length = 0;
    const otherRes = await mgr.syncHistoryDetailed({ address: addrB });
    assert.equal(otherRes.ok, false);
    assert.equal(otherRes.connected, false);
    assert.equal(otherRes.mode, "offline-cache");
    assert.equal(otherRes.requestsSent, 0, "Offline target radio must not transmit S&F over active radio A");
    assert.ok(mgr.chatMessages.some((m) => m.id === 3002), "Must still merge offline target radio B cache");
    assert.equal(state.bleWrites.length, 0);

    // 4. ROUTER_BUSY reply surfaces warning cleanly on live sync
    mgr.handleFromRadioBytes(
      encodeFromRadioStoreForward(8, {
        fromNum: 0x55555555,
        sfBytes: [...encVarField(1, 5)], // ROUTER_BUSY
      })
    );
    const busyRes = await mgr.syncHistoryDetailed({ channel: 0 });
    assert.equal(busyRes.ok, true);
    assert.match(busyRes.warning || "", /busy/i);

    // 5. Verify drainFromRadio error recovery keeps manager healthy
    state.bleReadQueue.push(new Error("Transient GATT read error"));
    await mgr.drainFromRadio();
    assert.equal(mgr.draining, false, "draining flag must reset after transient BLE read error");
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.setTimeout = origSetTimeout;
    for (const t of timers) clearTimeout(t);
  }
});

test("R14d: Sticky extPower & solarV unlatch cleanly on battery switch across nodeInfo, powerMetrics, and sample dedup", async () => {
  patchDocumentForNode();
  const { mockModules } = createMgrHooks();
  const origSetInterval = globalThis.setInterval;
  const origSetTimeout = globalThis.setTimeout;
  const timers = [];
  globalThis.setInterval = (fn, ms, ...a) => { const t = origSetInterval(fn, ms, ...a); t.unref?.(); timers.push(t); return t; };
  globalThis.setTimeout = (fn, ms, ...a) => { const t = origSetTimeout(fn, ms, ...a); t.unref?.(); timers.push(t); return t; };

  try {
    const code = await bundleTs(path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), mockModules);
    const mod = loadCjs(code, "ble-radio-manager.ts");
    const mgr = new mod.StandaloneRadioManager();
    mgr.activeAddr = "AA:BB:CC:DD:EE:99";
    mgr.myNodeNum = 0x11223344;

    const nowSec = Math.floor(Date.now() / 1000);
    // 1. Node is on solar/external power: battery=101, solar bus=5.35V
    mgr.handleFromRadioBytes(encodeFromRadioPowerMetrics(1, {
      fromNum: 0x11223344,
      rxTime: nowSec - 600,
      batteryLevel: 101,
      voltage: 4.24,
      ch1V: 4.24,
      ch2V: 5.35,
    }));
    let nd = mgr.getNodesArray().find((n) => n.num === 0x11223344);
    assert.equal(nd?.extPower, true);
    assert.equal(nd?.solarV, 5.35);

    // 2. Switched to battery: batteryLevel drops to 92 (still v=4.22V fresh off charge!) and ch2V drops to 0.0V
    mgr.handleFromRadioBytes(encodeFromRadioPowerMetrics(2, {
      fromNum: 0x11223344,
      rxTime: nowSec - 10,
      batteryLevel: 92,
      voltage: 4.22,
      ch1V: 3.98,
      ch2V: 0.0,
    }));
    nd = mgr.getNodesArray().find((n) => n.num === 0x11223344);
    assert.equal(nd?.extPower, false, "extPower must unlatch when batteryLevel <= 100 even if v >= 4.21");
    assert.equal(nd?.solarV, null, "solarV must unlatch to null when solar bus drops to 0.0V");
    const lastHist = nd?.powerHistory?.[nd.powerHistory.length - 1];
    assert.equal(lastHist?.extPower, false, "Latest powerHistory sample must unlatch extPower=false");
    assert.equal(lastHist?.solarV, null, "Latest powerHistory sample must clear solarV=null");

    // 3. Equal-timestamp dedup in sanitizePowerSamples clears extPower & solarV even when solarV is omitted
    const clean = mgr.sanitizePowerSamples([
      { ts: nowSec - 50, pct: 100, v: 4.25, solarV: 5.2, extPower: true },
      { ts: nowSec - 50, pct: 85, v: 3.92, extPower: false },
    ]);
    assert.equal(clean.length, 1);
    assert.equal(clean[0].extPower, false);
    assert.equal(clean[0].solarV, null);

    // 4. fr.nodeInfo unlatches BOTH extPower & solarV when batteryLevel drops <= 100 (even without new powerMetrics)
    const encodeNodeInfoFr = (seq, num, batt, volts) => {
      const dm = [...encVarField(1, batt), ...encF32(2, volts)];
      const ni = [...encVarField(1, num), ...encFixed32(5, nowSec), ...encBytes(6, dm)];
      return Uint8Array.from([...encVarField(1, seq), ...encBytes(4, ni)]);
    };
    mgr.handleFromRadioBytes(encodeFromRadioPowerMetrics(3, {
      fromNum: 0x22334455,
      rxTime: nowSec - 1200,
      batteryLevel: 101,
      voltage: 4.24,
      ch1V: 4.24,
      ch2V: 5.45,
    }));
    assert.equal(mgr.nodes.get(0x22334455)?.extPower, true);
    assert.equal(mgr.nodes.get(0x22334455)?.solarV, 5.45);
    mgr.handleFromRadioBytes(encodeNodeInfoFr(4, 0x22334455, 88, 4.22));
    assert.equal(mgr.nodes.get(0x22334455)?.extPower, false);
    assert.equal(mgr.nodes.get(0x22334455)?.solarV, null, "nodeInfo battery<=100 must clear stale solarV");

    // 5. deviceMetrics-only TELEMETRY_APP (no powerMetrics oneof) unlatches solarV & extPower when unplugged,
    //    yet preserves fresh solarV while actively charging within 900s, and blocks out-of-order sample flapping
    const encodeDeviceMetricsOnlyFr = (seq, num, rxTime, batt, volts) => {
      const dm = [...encVarField(1, batt), ...encF32(2, volts)];
      const tel = [...encFixed32(1, rxTime), ...encBytes(2, dm)];
      const data = [...encVarField(1, 67), ...encBytes(2, tel)];
      const pkt = [...encFixed32(1, num), ...encFixed32(2, 0xffffffff), ...encBytes(4, data), ...encFixed32(6, 7000 + seq), ...encFixed32(7, rxTime)];
      return Uint8Array.from([...encVarField(1, seq), ...encBytes(2, pkt)]);
    };
    // Active solar node reporting batt=85 + powerMetrics solarV=5.6V -> rising batt=86 60s later keeps solarV
    mgr.handleFromRadioBytes(encodeDeviceMetricsOnlyFr(5, 0x33445566, nowSec - 120, 85, 4.04));
    mgr.handleFromRadioBytes(encodeFromRadioPowerMetrics(6, { fromNum: 0x33445566, rxTime: nowSec - 119, ch2V: 5.6 }));
    mgr.handleFromRadioBytes(encodeDeviceMetricsOnlyFr(7, 0x33445566, nowSec - 60, 86, 4.07));
    assert.equal(mgr.nodes.get(0x33445566)?.solarV, 5.6, "Active solar node within 900s with rising charge must keep solarV");
    assert.equal(mgr.nodes.get(0x33445566)?.extPower, true);
    // Now unplug: battery drops from 86 to 83 and voltage drops >= 0.015V (without any powerMetrics packet)
    mgr.handleFromRadioBytes(encodeDeviceMetricsOnlyFr(8, 0x33445566, nowSec - 10, 83, 4.02));
    assert.equal(mgr.nodes.get(0x33445566)?.extPower, false, "deviceMetrics-only drop must unlatch extPower");
    assert.equal(mgr.nodes.get(0x33445566)?.solarV, null, "deviceMetrics-only drop must clear stale solarV");
    // Out-of-order older packet (nowSec - 300) must not overwrite newer sample or flap timestamp
    const histBefore = mgr.getNodesArray().find((n) => n.num === 0x33445566)?.powerHistory || [];
    mgr.handleFromRadioBytes(encodeDeviceMetricsOnlyFr(9, 0x33445566, nowSec - 300, 99, 4.19));
    const histAfter = mgr.getNodesArray().find((n) => n.num === 0x33445566)?.powerHistory || [];
    assert.equal(histAfter.length, histBefore.length);
    assert.equal(histAfter[histAfter.length - 1]?.pct, 83, "Out-of-order historical telemetry must not overwrite newer sample");
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.setTimeout = origSetTimeout;
    for (const t of timers) clearTimeout(t);
  }
});

test("R14e: native-entry nextChatSig/syncHistory, mobile-chat multi-scope combine & toast, mobile-switcher Sync History, www sync", async () => {
  const nativeSrc = fs.readFileSync(path.join(MOBILE_ROOT, "src", "native-entry.ts"), "utf8");
  const sigMatch = nativeSrc.match(/const nextChatSig =[^;]+;/);
  assert.ok(sigMatch, "native-entry.ts must define nextChatSig");
  assert.match(sigMatch[0], /chatRevision/, "nextChatSig must include radio.chatRevision");
  assert.match(sigMatch[0], /head\?\.id/, "nextChatSig must include head?.id");
  assert.match(nativeSrc, /nextChatSig[\s\S]{0,120}myNodeNum/, "R7c guard: myNodeNum stays near nextChatSig");
  assert.match(nativeSrc, /nextChatSig[\s\S]{0,120}hydrated/, "R7c guard: hydrated stays near nextChatSig");
  assert.ok(nativeSrc.includes("radio.chatMessages.slice(-500)"), "/api/v1/chats must return up to 500 messages");
  assert.ok(nativeSrc.includes("syncHistoryDetailed"), "native-entry must expose syncHistoryDetailed");

  // Verify mobile-chat.html HTTP multi-scope combining & non-wiping switch
  const chatHtml = fs.readFileSync(path.join(MOBILE_ROOT, "static", "mobile-chat.html"), "utf8");
  const scripts = [...chatHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const mainScript = scripts.map((m) => m[1]).sort((a, b) => b.length - a.length)[0];
  assert.ok(mainScript && mainScript.length > 5000);

  const storageMap = new Map();
  storageMap.set("mm_http_chats_cache_v1", JSON.stringify({
    lastScope: "bb:bb:bb:bb:bb:02",
    scopes: {
      "aa:aa:aa:aa:aa:01": { ts: 1760000100, chats: [{ id: 11, from: "!11111111", fromName: "RadioA", fromShort: "RADA", to: "^all", channel: 0, threadKey: "ch:0", text: "From A scope", ts: 1760000100, outgoing: true, viaAddr: "AA:AA:AA:AA:AA:01", viaRadioId: "!11111111" }] },
      "bb:bb:bb:bb:bb:02": { ts: 1760000200, chats: [{ id: 12, from: "!33333333", fromName: "Peer", fromShort: "PEER", to: "^all", channel: 0, threadKey: "ch:0", text: "From B scope", ts: 1760000200, outgoing: false, viaAddr: "BB:BB:BB:BB:BB:02", viaRadioId: "!22222222" }] },
    },
  }));

  const makeEl = (id = "") => ({
    id, value: "", textContent: "", innerHTML: "", disabled: false, style: {}, dataset: {}, children: [],
    scrollHeight: 0, scrollTop: 0, clientHeight: 0,
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle(c, v) { if (v) this._s.add(c); else this._s.delete(c); }, contains(c) { return this._s.has(c); } },
    setAttribute() {}, getAttribute() { return ""; }, focus() {},
    appendChild(c) { this.children.push(c); },
    addEventListener() {}, querySelector: () => makeEl(""), querySelectorAll: () => [], closest: () => null, scrollTo() {},
  });
  const byId = new Map();
  const listeners = new Map();
  const trackedTimeouts = [];
  const trackedIntervals = [];
  const origSetTimeout = globalThis.setTimeout;
  const origSetInterval = globalThis.setInterval;
  const toasts = [];

  let mockSyncResp = { ok: false, mode: "offline-cache", combinedChats: 2, message: "Radio offline — merged 2 cached chats" };
  let mockStatusResp = { connected: false, node: null };
  let mockChatsResp = { chats: [] };
  let fetchSyncPayloads = [];
  let chatFetches = 0;

  const chatCtx = {
    window: {
      location: { origin: "http://127.0.0.1:8765", href: "http://127.0.0.1:8765/mobile-chat.html" },
      parent: null,
      MeshMapsNative: null,
      addEventListener: (t, fn) => listeners.set(t, fn),
      fetch: async (url, init) => {
        if (String(url).includes("/api/history/sync")) {
          fetchSyncPayloads.push(JSON.parse(init.body));
          return { ok: mockSyncResp.ok !== false, status: mockSyncResp.ok === false ? 404 : 200, json: async () => mockSyncResp };
        }
        if (String(url).includes("/api/status")) {
          return { ok: true, status: 200, json: async () => mockStatusResp };
        }
        if (String(url).includes("/api/v1/chats")) {
          chatFetches += 1;
          return { ok: true, status: 200, json: async () => mockChatsResp };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, nodes: [], channels: [] }) };
      },
    },
    document: {
      hidden: false,
      body: makeEl("body"),
      getElementById: (id) => {
        if (!byId.has(id)) byId.set(id, makeEl(id));
        return byId.get(id);
      },
      createElement: (tag) => makeEl(tag),
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
    Map, Set, Array, Object, Number, String, Boolean, JSON, Math, Date, RegExp, Error, Promise, URL, console,
    setTimeout: (cb, ms, ...a) => { const t = origSetTimeout(cb, ms, ...a); t.unref?.(); trackedTimeouts.push(t); return t; },
    clearTimeout,
    setInterval: (cb, ms, ...a) => { const t = origSetInterval(cb, ms, ...a); t.unref?.(); trackedIntervals.push(t); return t; },
    clearInterval,
    requestAnimationFrame: (cb) => { const t = origSetTimeout(cb, 0); t.unref?.(); trackedTimeouts.push(t); return t; },
  };
  chatCtx.window.parent = chatCtx.window;

  try {
    vm.createContext(chatCtx);
    vm.runInContext(mainScript, chatCtx);
    await new Promise((r) => origSetTimeout(r, 25));

    const chatsCombined = vm.runInContext("httpState.chats", chatCtx);
    assert.ok(chatsCombined.some((c) => c.id === 11), "restoreHttpChatsCache must include Radio A scope");
    assert.ok(chatsCombined.some((c) => c.id === 12), "restoreHttpChatsCache must combine Radio B scope");

    // Radio switch event must preserve combined chats instead of wiping httpState.chats = []
    const msgListener = listeners.get("message");
    assert.ok(typeof msgListener === "function");
    await msgListener({ data: { type: "meshmaps-radio-switched", address: "aa:aa:aa:aa:aa:01" } });
    const chatsAfterSwitch = vm.runInContext("httpState.chats", chatCtx);
    assert.ok(chatsAfterSwitch.some((c) => c.id === 11) && chatsAfterSwitch.some((c) => c.id === 12), "Radio switch must preserve multi-scope combined chats");

    // Cross-radio reply allowance in isSelfMessage (supports both viaRadioId and Desktop/Pi radioId)
    const canReplyToAFromB = vm.runInContext(
      `isSelfMessage({ id: 11, from: "!11111111", outgoing: true, viaRadioId: "!11111111" }, "!22222222", 0x22222222)`,
      chatCtx
    );
    assert.equal(canReplyToAFromB, false, "Radio B must not treat Radio A's outgoing message as own self-message");
    const canReplyHubField = vm.runInContext(
      `isSelfMessage({ id: 13, from: "!11111111", outgoing: true, radioId: "!11111111" }, "!22222222", 0x22222222)`,
      chatCtx
    );
    assert.equal(canReplyHubField, false, "Desktop/Pi radioId field must also allow cross-radio reply");

    // Verify normalizeHttpChat recognizes Desktop/Pi radioAddr/radioId/radioName & sparkline respects explicit extPower=false at 4.22V
    const normHub = vm.runInContext(
      `normalizeHttpChat({ id: 99, from: "!11111111", to: "!33333333", text: "Hub DM", radioAddr: "AA:01", radioId: "!11111111", radioName: "BaseA", outgoing: true, threadKey: "dm:!33333333" }, new Map(), "!22222222")`,
      chatCtx
    );
    assert.equal(normHub.viaAddr, "AA:01");
    assert.equal(normHub.viaRadioId, "!11111111");
    assert.equal(normHub.outgoing, true);
    assert.equal(normHub.threadKey, "dm:!33333333");

    assert.ok(chatHtml.includes("node.extPower == null && node.voltage != null"), "mobile-chat.html sparkline must not override explicit extPower===false with voltage>=4.21");
    assert.ok(nativeSrc.includes("radioAddr: m.viaAddr"), "/api/v1/chats must include radioAddr alias for HTTP parity");

    // Verify meshmaps-chats-updated triggers HTTP refreshHttpState() to fetch /api/v1/chats
    const fetchesBefore = chatFetches;
    await msgListener({ data: { type: "meshmaps-chats-updated" } });
    await new Promise((r) => origSetTimeout(r, 20));
    assert.ok(chatFetches > fetchesBefore, "meshmaps-chats-updated in HTTP mode must trigger /api/v1/chats refetch");

    // Verify active radio with 0 own chats does not pollute its mm_http_chats_cache_v1 scope with Radio A's chats
    mockStatusResp = { connected: true, active_addr: "CC:CC:CC:CC:CC:03", node: { id: "!33333333", address: "CC:CC:CC:CC:CC:03", name: "RadioC" } };
    mockChatsResp = { active_addr: "CC:CC:CC:CC:CC:03", chats: [{ id: 15, from: "!11111111", to: "^all", channel: 0, text: "Only from A", ts: 1760000300, radioAddr: "AA:AA:AA:AA:AA:01", radioId: "!11111111" }] };
    await vm.runInContext("refreshHttpState({ force: true })", chatCtx);
    const cacheAfterC = JSON.parse(storageMap.get("mm_http_chats_cache_v1"));
    assert.equal(cacheAfterC.scopes["cc:cc:cc:cc:cc:03"], undefined, "Active radio with 0 own chats must not save Radio A chats into its scope");

    // Verify openNodeDetailModal renders sparkline BLUE (#38bdf8) when extPower===false even at voltage=4.22V and solarPref===null
    const nowSecUi = Math.floor(Date.now() / 1000);
    vm.runInContext(`openNodeDetailModal(${JSON.stringify({
      id: "!15bd0c0b",
      num: 0x15bd0c0b,
      name: "Unplugged Node",
      shortName: "UNPL",
      battery: 98,
      voltage: 4.22,
      extPower: false,
      solarV: null,
      lastHeard: nowSecUi,
      powerHistory: [
        { ts: nowSecUi - 600, pct: 100, v: 4.25, extPower: true },
        { ts: nowSecUi, pct: 98, v: 4.22, extPower: false },
      ],
    })})`, chatCtx);
    const detailHtml = byId.get("mcNodeDetailBody").innerHTML;
    assert.ok(detailHtml.includes('stroke="#38bdf8"'), "Explicit extPower=false at 4.22V must render sparkline blue (#38bdf8)");
    assert.ok(!detailHtml.includes('stroke="#fbbf24"'), "Explicit extPower=false at 4.22V must not render sparkline amber");

    // Spy showToast and click btnSyncHistory (including Desktop/Pi 404 JSON offline payload)
    vm.runInContext("showToast = (m, err) => globalThis.__toasts.push({ m, err });", Object.assign(chatCtx, { globalThis: { __toasts: toasts } }));
    await byId.get("btnSyncHistory").onclick();
    assert.ok(fetchSyncPayloads.length >= 1);
    assert.ok(toasts.some((t) => /merged 2 cached chats/i.test(t.m) && !t.err), "Offline cache merge toast should not flag as hard error");

    toasts.length = 0;
    mockSyncResp = { ok: false, combinedChats: 3, message: "No radio connected; loaded 3 local cached chat(s).", warning: "No radio connected" };
    await byId.get("btnSyncHistory").onclick();
    assert.ok(toasts.some((t) => /loaded 3 local cached chat/i.test(t.m) && !t.err), "HTTP 404 with combinedChats>0 should show cached message as non-error");

    // Verify mobile-switcher.html has Sync History button & wires syncHistoryDetailed
    const swHtml = fs.readFileSync(path.join(MOBILE_ROOT, "static", "mobile-switcher.html"), "utf8");
    const swScript = [...swHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).sort((a, b) => b.length - a.length)[0];
    const swById = new Map();
    for (const id of [
      "stText", "syncCard", "syncTitle", "syncPct", "syncPhase", "syncFill", "stPill", "btnDisc",
      "usbStatusBadge", "usbBody", "radioList", "btnScan", "btnTcp", "tcpInput", "chkTcpRelay",
      "btnConnectUsb", "btnSwBack", "cmdLogBox", "modalLogBox", "logMeta", "chkFollow",
      "btnCopyLog", "btnClearLog", "btnExpandLog", "swLogModal", "btnCloseLogModal",
      "btnModalCloseFooter", "btnModalClearLog", "btnModalCopyLog", "btnModalSendPing",
      "logFilterBar", "modalLogFilterBar",
    ]) {
      swById.set(id, makeEl(id));
    }
    let syncHistCall = null;
    const swCtx = {
      window: {
        parent: null,
        addEventListener() {},
        MeshMapsNative: {
          getStatus: () => ({
            connected: true, connecting: false, status: "Connected", sync: { active: false },
            available_radios: [{ address: "AA:BB:CC:DD:EE:01", name: "BaseA", type: "ble", state: "connected", cached: true, cachedNodes: 5, cachedMessages: 12 }],
          }),
          getLogs: () => ({ seq: 0, lines: [] }),
          getTcpRelayState: () => ({ enabled: false }),
          syncHistoryDetailed: async (opts) => { syncHistCall = opts; return { ok: true, combinedChats: 12, message: "History sync requested (12 combined chats)" }; },
        },
      },
      document: {
        getElementById: (id) => swById.get(id) || makeEl(id),
        createElement: (tag) => makeEl(tag),
        querySelectorAll: () => [],
        addEventListener: () => {},
      },
      setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {},
      mmIcon: () => "", mmHydrateIcons: () => {}, alert: () => {}, console,
    };
    swCtx.window.parent = swCtx.window;
    vm.createContext(swCtx);
    vm.runInContext(swScript, swCtx);
    const listHtml = swById.get("radioList").children[0]?.innerHTML || "";
    assert.ok(listHtml.includes('data-sync-hist="AA:BB:CC:DD:EE:01"'), "mobile-switcher row must render Sync History button");
    assert.ok(listHtml.includes("12 chats"), "mobile-switcher row must show cachedMessages count");
    const fakeBtn = { dataset: { syncHist: "AA:BB:CC:DD:EE:01" }, disabled: false, textContent: "Sync History" };
    await swById.get("radioList").onclick({ target: { closest: () => fakeBtn } });
    assert.equal(syncHistCall?.address, "AA:BB:CC:DD:EE:01");
    assert.match(swById.get("stText").textContent, /12 combined chats/);

    // Verify mobile/www matches mobile/static byte-for-byte (R9/R13 bundle sync)
    for (const fname of ["mobile-chat.html", "mobile-switcher.html"]) {
      const staticBytes = fs.readFileSync(path.join(MOBILE_ROOT, "static", fname), "utf8");
      const wwwBytes = fs.readFileSync(path.join(MOBILE_ROOT, "www", fname), "utf8");
      assert.equal(wwwBytes, staticBytes, `mobile/www/${fname} must stay synced with mobile/static/${fname}`);
    }
  } finally {
    for (const t of trackedIntervals) clearInterval(t);
    for (const t of trackedTimeouts) clearTimeout(t);
  }
});
