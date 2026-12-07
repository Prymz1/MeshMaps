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
    name: "mm-r13-mocks",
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

function buildBleManagerMocks(stateKey) {
  return {
    "@capacitor-community/bluetooth-le": `
      const S = globalThis[${JSON.stringify(stateKey)}];
      exports.ConnectionPriority = { CONNECTION_PRIORITY_HIGH: 1 };
      exports.ScanMode = { SCAN_MODE_LOW_POWER: 0, SCAN_MODE_BALANCED: 1, SCAN_MODE_LOW_LATENCY: 2 };
      exports.numbersToDataView = (arr) => new DataView(new Uint8Array(arr).buffer);
      exports.dataViewToNumbers = (dv) => Array.from(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
      exports.BleClient = {
        initialize: async () => { S.initCalls++; },
        requestLEScan: async (opts, cb) => {
          S.scanCalls.push(opts);
          if (S.onScan) S.onScan(opts, cb);
        },
        stopLEScan: async () => { S.stopScanCalls++; },
        getConnectedDevices: async (services) => {
          S.getConnectedCalls.push(services);
          return S.connectedDevices || [];
        },
        getBondedDevices: async () => {
          S.getBondedCalls++;
          return S.bondedDevices || [];
        },
        connect: async (deviceId, onDisc, opts) => {
          S.connectCalls.push({ deviceId, opts });
          if (S.onConnect) return S.onConnect(deviceId, onDisc, opts);
        },
        disconnect: async (deviceId) => { S.disconnectCalls.push(deviceId); },
        requestConnectionPriority: async () => {},
        startNotifications: async () => {},
        stopNotifications: async () => {},
        read: async () => new DataView(new Uint8Array(0).buffer),
        write: async () => {},
      };
    `,
    "@capacitor/preferences": `
      const store = new Map();
      exports.Preferences = {
        get: async ({ key }) => ({ value: store.has(key) ? store.get(key) : null }),
        set: async ({ key, value }) => { store.set(key, String(value)); },
        remove: async ({ key }) => { store.delete(key); },
      };
    `,
    "@capacitor/geolocation": `
      exports.Geolocation = {
        getCurrentPosition: async () => ({ coords: { latitude: 0, longitude: 0 } }),
      };
    `,
    "./sweep-plugin": `
      exports.MeshMapsSweep = {
        addListener: async () => ({ remove: async () => {} }),
        startForegroundSweep: async () => ({ ok: true }),
        updateForegroundSweep: async () => ({ ok: true }),
        stopForegroundSweep: async () => ({ ok: true }),
        notifyChat: async () => ({ ok: true }),
        tcpConnect: async () => ({ ok: true }),
        tcpWrite: async () => ({ ok: true }),
        tcpDisconnect: async () => ({ ok: true }),
        pushTcpFromRadio: async () => ({ ok: true }),
        ackTcpToRadio: async () => ({ ok: true }),
        resetTcpClients: async () => ({ ok: true }),
        getBridgeInfo: async () => ({ ok: true, tcpRelayEnabled: false }),
        setTcpRelay: async () => ({ ok: true, tcpRelayEnabled: false }),
        shareCsv: async () => ({ ok: true }),
      };
    `,
  };
}

test("R13a: scanBleRadios uses SCAN_MODE_LOW_LATENCY, matches weak roof ads, clears stale cache, and strictly filters connected/bonded devices", async () => {
  const stateKey = "__mm_r13a_state";
  const S = {
    initCalls: 0,
    scanCalls: [],
    stopScanCalls: 0,
    getConnectedCalls: [],
    getBondedCalls: 0,
    connectCalls: [],
    disconnectCalls: [],
    connectedDevices: [],
    bondedDevices: [],
    onScan: null,
  };
  globalThis[stateKey] = S;

  const code = await bundleTs(
    path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"),
    buildBleManagerMocks(stateKey)
  );
  const { StandaloneRadioManager, MESH_SERVICE_UUID } = loadCjs(code, "ble-radio-manager.ts");
  const mgr = new StandaloneRadioManager();

  try {
    // Pre-seed two saved radios (one seen on-air, one offline)
    mgr.savedRadios.set("E7:97:8E:46:8B:2A", {
      address: "E7:97:8E:46:8B:2A",
      name: "🗿_8b2a",
      type: "ble",
      state: "disconnected",
      packets: 0,
      cached: true,
      cachedNodes: 42,
      cachedMessages: 5,
      seen_ts: 1700000000,
    });
    mgr.savedRadios.set("AA:BB:CC:DD:EE:11", {
      address: "AA:BB:CC:DD:EE:11",
      name: "ThinkNode_ee11",
      type: "ble",
      state: "disconnected",
      packets: 0,
      cached: true,
      cachedNodes: 10,
      cachedMessages: 0,
      seen_ts: 1700000000,
    });
    // Seed a stale discovered radio from an earlier scan that should be cleared
    mgr.discoveredRadios.set("11:22:33:44:55:66", {
      address: "11:22:33:44:55:66",
      name: "Ghost_5566",
      type: "ble",
      rssi: -60,
      state: "available",
      packets: 0,
      cached: false,
      cachedNodes: 0,
      cachedMessages: 0,
      seen_ts: 1700000000,
      live_now: true,
    });

    // Scan 1: Weak roof ad without service UUID (SCAN_RSP dropped) + non-Meshtastic noise
    S.onScan = (_opts, cb) => {
      cb({ device: { deviceId: "e7:97:8e:46:8b:2a", name: "🗿_8b2a" }, localName: "🗿_8b2a", rssi: -91, uuids: [] });
      cb({ device: { deviceId: "DE:AD:00:00:00:01", name: "Galaxy Watch6" }, localName: "Galaxy Watch6", rssi: -50, uuids: [] });
      cb({ device: { deviceId: "DE:AD:00:00:00:02", name: "Govee_H6008" }, localName: "Govee_H6008", rssi: -55, uuids: [] });
      cb({ device: { deviceId: "DE:AD:00:00:00:03", name: "LED_1234" }, localName: "LED_1234", rssi: -52, uuids: [] });
    };
    S.connectedDevices = [
      { deviceId: "DE:AD:00:00:00:09", name: "Pixel Buds Pro" },
      { deviceId: "CC:DD:EE:FF:00:02", name: "Heltec_0002" },
    ];
    S.bondedDevices = [
      { deviceId: "DE:AD:00:00:00:0A", name: "Car Multimedia" },
      { deviceId: "BB:CC:DD:EE:FF:99", name: "T-Echo_ff99" },
    ];

    const list1 = await mgr.scanBleRadios(30);
    const byAddr1 = new Map(list1.map((r) => [r.address, r]));

    assert.equal(S.scanCalls.length, 1);
    assert.equal(S.scanCalls[0].scanMode, 2, "Must scan with ScanMode.SCAN_MODE_LOW_LATENCY (2)");
    assert.equal(S.scanCalls[0].allowDuplicates, true);
    assert.equal(S.scanCalls[0].services, undefined, "Must NOT pass hardware services filter that drops weak SCAN_RSP");
    assert.equal(S.stopScanCalls, 1);
    assert.deepEqual(S.getConnectedCalls, [[MESH_SERVICE_UUID]]);
    assert.equal(S.getBondedCalls, 1);

    assert.equal(byAddr1.has("11:22:33:44:55:66"), false, "Stale discoveredRadios must be cleared on new scan");
    assert.equal(byAddr1.has("DE:AD:00:00:00:01"), false);
    assert.equal(byAddr1.has("DE:AD:00:00:00:02"), false);
    assert.equal(byAddr1.has("DE:AD:00:00:00:03"), false);
    assert.equal(byAddr1.has("DE:AD:00:00:00:09"), false, "Non-Meshtastic getConnectedDevices entry must be filtered out");
    assert.equal(byAddr1.has("DE:AD:00:00:00:0A"), false, "Non-Meshtastic getBondedDevices entry must be filtered out");

    const roof = byAddr1.get("E7:97:8E:46:8B:2A");
    assert.ok(roof);
    assert.equal(roof.state, "available");
    assert.equal(roof.live_now, true);
    assert.equal(roof.rssi, -91);
    assert.equal(roof.cachedNodes, 42);

    const osMesh = byAddr1.get("CC:DD:EE:FF:00:02");
    assert.ok(osMesh);
    assert.equal(osMesh.state, "available");
    assert.equal(osMesh.live_now, true);
    assert.equal(osMesh.os_connected, true);

    const bondedMesh = byAddr1.get("BB:CC:DD:EE:FF:99");
    assert.ok(bondedMesh);
    assert.equal(bondedMesh.state, "offline");
    assert.equal(bondedMesh.live_now, false);
    assert.equal(bondedMesh.bonded, true);

    const offSaved = byAddr1.get("AA:BB:CC:DD:EE:11");
    assert.ok(offSaved);
    assert.equal(offSaved.state, "offline");
    assert.equal(offSaved.live_now, false);
  } finally {
    await mgr.disconnectCurrent(true).catch(() => {});
    delete globalThis[stateKey];
  }
});

test("R13b: connectBle passes { timeout: 15000 } and performs 1 brief scan-assisted retry on GATT_ERROR (133)", async () => {
  const stateKey = "__mm_r13b_state";
  const S = {
    initCalls: 0,
    scanCalls: [],
    stopScanCalls: 0,
    getConnectedCalls: [],
    getBondedCalls: 0,
    connectCalls: [],
    disconnectCalls: [],
    onScan: null,
    onConnect: null,
  };
  globalThis[stateKey] = S;

  const code = await bundleTs(
    path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"),
    buildBleManagerMocks(stateKey)
  );
  const { StandaloneRadioManager } = loadCjs(code, "ble-radio-manager.ts");
  const mgr = new StandaloneRadioManager();
  mgr.retryScanWarmupMs = 250;
  const origDoc = globalThis.document;
  globalThis.document = { querySelectorAll: () => [] };

  try {
    let connectAttempt = 0;
    S.onConnect = async () => {
      connectAttempt += 1;
      if (connectAttempt === 1) {
        throw new Error("Connection failed: GATT_ERROR (133)");
      }
    };
    S.onScan = (_opts, cb) => {
      setTimeout(() => {
        cb({ device: { deviceId: "E7:97:8E:46:8B:2A", name: "🗿_8b2a" }, rssi: -84 });
      }, 10);
    };

    await mgr.connectBle("E7:97:8E:46:8B:2A", "🗿_8b2a");
    assert.equal(mgr.connected, true);
    assert.equal(S.connectCalls.length, 2, "Must retry once after GATT_ERROR (133)");
    assert.deepEqual(S.connectCalls[0].opts, { timeout: 15000 });
    assert.deepEqual(S.connectCalls[1].opts, { timeout: 15000 });
    assert.equal(S.scanCalls.length, 1, "Must run brief warmup scan before retrying GATT 133");
    assert.equal(S.scanCalls[0].scanMode, 2);
    assert.equal(S.stopScanCalls, 1);

    // Non-retryable error (e.g. Bluetooth disabled) must fail fast without retrying, and clean up GATT entry
    await mgr.disconnectCurrent(true);
    S.connectCalls.length = 0;
    S.scanCalls.length = 0;
    S.disconnectCalls.length = 0;
    S.onConnect = async () => {
      throw new Error("Bluetooth is disabled");
    };
    await assert.rejects(() => mgr.connectBle("E7:97:8E:46:8B:2A", "🗿_8b2a"), /Bluetooth is disabled/);
    assert.equal(S.connectCalls.length, 1, "Non-retryable error must NOT retry");
    assert.equal(S.scanCalls.length, 0);
    assert.ok(S.disconnectCalls.includes("E7:97:8E:46:8B:2A"), "Failed connectBle must call BleClient.disconnect to clean up Device map");

    // Service discovery failure retries once and cleans up GATT if retry also fails
    await mgr.disconnectCurrent(true);
    mgr.activeAddr = null;
    S.connectCalls.length = 0;
    S.scanCalls.length = 0;
    S.disconnectCalls.length = 0;
    S.onConnect = async () => {
      throw new Error("Service discovery failed.");
    };
    await assert.rejects(() => mgr.connectBle("E7:97:8E:46:8B:2A", "🗿_8b2a"), /Service discovery failed/);
    assert.equal(S.connectCalls.length, 2, "Service discovery failed must trigger 1 scan-assisted retry");
    assert.equal(S.disconnectCalls.filter((d) => d === "E7:97:8E:46:8B:2A").length, 2, "Must disconnect after both attempt 1 and final failure");

    // In-flight BleClient.connect aborted immediately on disconnectCurrent without blocking behind 15s withGattLock
    await mgr.disconnectCurrent(true);
    mgr.activeAddr = null;
    S.disconnectCalls.length = 0;
    let pendingReject = null;
    S.onConnect = (deviceId) =>
      new Promise((_res, rej) => {
        pendingReject = () => rej(new Error(`Aborted ${deviceId}`));
      });
    const inflight = mgr.connectBle("E7:97:8E:46:8B:2A", "🗿_8b2a");
    await new Promise((r) => setTimeout(r, 25));
    // Simulate Device.kt rejecting connect when disconnect() is invoked while connecting
    const discCheck = setInterval(() => {
      if (S.disconnectCalls.includes("E7:97:8E:46:8B:2A") && pendingReject) {
        const fn = pendingReject;
        pendingReject = null;
        fn();
      }
    }, 5);
    try {
      const t0 = Date.now();
      await mgr.disconnectCurrent(true);
      await inflight.catch(() => {});
      assert.ok(Date.now() - t0 < 1000, "disconnectCurrent must abort in-flight BleClient.connect without waiting 15s");
    } finally {
      clearInterval(discCheck);
    }
  } finally {
    await mgr.disconnectCurrent(true).catch(() => {});
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
    delete globalThis[stateKey];
  }
});

test("R13c: mobile-switcher.html distinguishes OFFLINE saved radios from NEARBY/OS LINK live radios and stays in sync with mobile/www", () => {
  const staticPath = path.join(MOBILE_ROOT, "static", "mobile-switcher.html");
  const wwwPath = path.join(MOBILE_ROOT, "www", "mobile-switcher.html");
  const html = fs.readFileSync(staticPath, "utf8");
  const wwwHtml = fs.readFileSync(wwwPath, "utf8");
  assert.equal(wwwHtml, html, "mobile/www/mobile-switcher.html must match mobile/static/mobile-switcher.html");

  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(scripts.length >= 1, "Expected inline script in mobile-switcher.html");
  const mainScript = scripts[scripts.length - 1];

  const byId = new Map();
  class FakeEl {
    constructor(tag, id = "") {
      this.tagName = tag;
      this.id = id;
      this.children = [];
      this.className = "";
      this.textContent = "";
      this.innerHTML = "";
      this.style = {};
      this.checked = true;
      this.disabled = false;
      this.dataset = {};
      this.classList = {
        _s: new Set(),
        add(c) { this._s.add(c); },
        remove(c) { this._s.delete(c); },
        toggle(c, f) { if (f === undefined ? !this._s.has(c) : f) this._s.add(c); else this._s.delete(c); },
        contains(c) { return this._s.has(c); },
      };
      if (id) byId.set(id, this);
    }
    appendChild(c) { this.children.push(c); return c; }
    addEventListener() {}
    querySelectorAll() { return []; }
    closest() { return null; }
  }

  for (const id of [
    "stText", "syncCard", "syncTitle", "syncPct", "syncPhase", "syncFill",
    "stPill", "btnDisc", "usbStatusBadge", "usbBody", "radioList", "btnScan",
    "btnTcp", "tcpInput", "chkTcpRelay", "btnConnectUsb", "btnSwBack",
    "cmdLogBox", "modalLogBox", "logMeta", "chkFollow", "btnCopyLog",
    "btnClearLog", "btnExpandLog", "swLogModal", "btnCloseLogModal",
    "btnModalCloseFooter", "btnModalClearLog", "btnModalCopyLog", "btnModalSendPing",
    "logFilterBar", "modalLogFilterBar",
  ]) {
    new FakeEl("DIV", id);
  }

  const mockNative = {
    getStatus: () => ({
      connected: false,
      connecting: false,
      status: "Found 2 live BLE radio(s)",
      sync: { active: false },
      available_radios: [
        {
          address: "E7:97:8E:46:8B:2A",
          name: "🗿_8b2a",
          type: "ble",
          state: "available",
          live_now: true,
          os_connected: false,
          rssi: -88,
          cached: true,
          cachedNodes: 40,
        },
        {
          address: "CC:DD:EE:FF:00:02",
          name: "Heltec_0002",
          type: "ble",
          state: "available",
          live_now: true,
          os_connected: true,
          cached: false,
          cachedNodes: 0,
        },
        {
          address: "AA:BB:CC:DD:EE:11",
          name: "ThinkNode_ee11",
          type: "ble",
          state: "offline",
          live_now: false,
          os_connected: false,
          rssi: -62,
          cached: true,
          cachedNodes: 15,
        },
      ],
    }),
    getLogs: () => [],
    getTcpRelayState: () => ({ enabled: false }),
    onChange: () => {},
  };

  const ctx = {
    window: { MeshMapsNative: mockNative, parent: null, addEventListener() {} },
    document: {
      getElementById: (id) => byId.get(id) || new FakeEl("DIV", id),
      createElement: (tag) => new FakeEl(tag),
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    mmIcon: () => "",
    mmHydrateIcons: () => {},
    alert: () => {},
    console,
  };
  ctx.window.parent = ctx.window;
  vm.createContext(ctx);
  vm.runInContext(mainScript, ctx);

  const radioList = byId.get("radioList");
  assert.equal(radioList.children.length, 3);

  const liveCard = radioList.children[0];
  assert.ok(!liveCard.className.includes("offline"));
  assert.ok(liveCard.innerHTML.includes("NEARBY"), "Live scanned radio should show NEARBY badge");
  assert.ok(liveCard.innerHTML.includes("RSSI -88 dBm"), "Live scanned radio should show RSSI");

  const osCard = radioList.children[1];
  assert.ok(osCard.innerHTML.includes("OS LINK"), "OS-connected radio should show OS LINK badge");
  assert.ok(osCard.innerHTML.includes("Android BLE Link Ready"));

  const offlineCard = radioList.children[2];
  assert.ok(offlineCard.className.includes("offline"), "Offline saved radio must have .offline class");
  assert.ok(offlineCard.innerHTML.includes('<span class="sw-badge off">OFFLINE</span>'), "Offline saved radio must show explicit OFFLINE badge");
  assert.ok(offlineCard.innerHTML.includes("CACHED"), "Offline cached radio should retain CACHED badge");
  assert.ok(!offlineCard.innerHTML.includes("RSSI -62 dBm"), "Offline radio must NOT show stale RSSI");
});
