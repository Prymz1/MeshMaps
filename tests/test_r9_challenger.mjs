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
    name: "mm-r9-challenger-mocks",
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

function encodeWireFieldFloat32(fieldNo, val) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, val, true);
  const b = new Uint8Array(buf);
  return [...encodeWireVarint((fieldNo << 3) | 5), b[0], b[1], b[2], b[3]];
}

test("R9 Challenger: decodeEnvironmentMetrics maps field 9 to lux (not field 12 uv_lux) and preserves 0.0 C", async () => {
  const protoCode = await bundleTs(path.join(MOBILE_ROOT, "src", "meshtastic-proto.ts"));
  const proto = loadCjs(protoCode, "meshtastic-proto.ts");

  const envBytes = Uint8Array.from([
    ...encodeWireFieldFloat32(1, 0.0),   // temperature = 0.0 C
    ...encodeWireFieldFloat32(9, 410.5), // lux = field 9
    ...encodeWireFieldFloat32(12, 9.2),  // uv_lux = field 12 (must not overwrite lux)
    ...encodeWireFieldVarint(13, 0),     // wind_direction = 0 deg
    ...encodeWireFieldFloat32(14, 0.0),  // wind_speed = 0.0 m/s
  ]);

  const dec = proto.decodeEnvironmentMetrics(envBytes);
  assert.equal(dec.temperature, 0);
  assert.ok(Math.abs(dec.lux - 410.5) < 0.05, `Expected lux=410.5 from field 9, got ${dec.lux}`);
  assert.equal(dec.windDirection, 0);
  assert.equal(dec.windSpeed, 0);

  // Also ensure existing tests/test_r9_node_detail.mjs does not encode lux under tag 12
  const r9MjsSrc = fs.readFileSync(path.join(REPO_ROOT, "tests", "test_r9_node_detail.mjs"), "utf8");
  assert.equal(
    /encodeWireFieldFloat32\(\s*12\s*,[^)]*\)\s*,\s*\/\/\s*lux\b/.test(r9MjsSrc),
    false,
    "tests/test_r9_node_detail.mjs must encode EnvironmentMetrics.lux at field tag 9, not 12 (uv_lux)"
  );
});

test("R9 Challenger: ble-radio-manager.ts handles battery 0 vs 101, hopsAway 0, snr 0, powerHistory, and routeBack", async () => {
  const prefStore = new Map();
  globalThis.__mmTestHooks = { prefStore };
  const mockModules = {
    "@capacitor-community/bluetooth-le": `
      exports.ConnectionPriority = { CONNECTION_PRIORITY_HIGH: 1 };
      exports.numbersToDataView = (n) => new DataView(Uint8Array.from(n).buffer);
      exports.dataViewToNumbers = (dv) => Array.from(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
      exports.BleClient = { initialize: async () => {}, connect: async () => {}, disconnect: async () => {}, requestConnectionPriority: async () => {}, startNotifications: async () => {}, stopNotifications: async () => {}, requestLEScan: async () => {}, stopLEScan: async () => {}, write: async () => {}, read: async () => new DataView(new ArrayBuffer(0)) };
    `,
    "@capacitor/preferences": `
      exports.Preferences = {
        get: async ({ key }) => ({ value: globalThis.__mmTestHooks.prefStore.get(key) ?? null }),
        set: async ({ key, value }) => { globalThis.__mmTestHooks.prefStore.set(key, value); },
        remove: async ({ key }) => { globalThis.__mmTestHooks.prefStore.delete(key); },
      };
    `,
    "@capacitor/geolocation": `exports.Geolocation = { getCurrentPosition: async () => ({ coords: { latitude: 43.15, longitude: -77.61 } }) };`,
    "./sweep-plugin": `exports.MeshMapsSweep = { addListener: async () => ({ remove: async () => {} }), startForegroundSweep: async () => ({ ok: true }), updateForegroundSweep: async () => ({ ok: true }), stopForegroundSweep: async () => ({ ok: true }), notifyChat: async () => ({ ok: true }), tcpConnect: async () => ({ ok: true }), tcpWrite: async () => ({ ok: true }), tcpDisconnect: async () => ({ ok: true }), pushTcpFromRadio: async () => ({ ok: true }), ackTcpToRadio: async () => ({ ok: true }), resetTcpClients: async () => ({ ok: true }), getBridgeInfo: async () => ({ ok: true, tcpRelayEnabled: false }), setTcpRelay: async () => ({ ok: true, tcpRelayEnabled: false }), shareCsv: async () => ({ ok: true }) };`,
  };

  const origSetInterval = globalThis.setInterval;
  const origSetTimeout = globalThis.setTimeout;
  const timers = [];
  globalThis.setInterval = (fn, ms, ...a) => { const t = origSetInterval(fn, ms, ...a); t.unref?.(); timers.push(t); return t; };
  globalThis.setTimeout = (fn, ms, ...a) => { const t = origSetTimeout(fn, ms, ...a); t.unref?.(); timers.push(t); return t; };

  try {
    const code = await bundleTs(path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), mockModules);
    const mod = loadCjs(code, "ble-radio-manager.ts");
    assert.equal(mod.COOLDOWN_SEC, 34);

    const mgr = new mod.StandaloneRadioManager();
    const nowSec = Math.floor(Date.now() / 1000);
    mgr.myNodeNum = 0x11223344;
    mgr.activeAddr = "AA:BB:CC:DD:EE:88";

    // Battery = 0 vs Battery = 101 (extPower), hopsAway = 0, snr = 0, powerHistory 1 sample & flat 2 samples
    mgr.nodes.set(0x22334455, {
      id: "!22334455",
      num: 0x22334455,
      name: "DeadBatt",
      shortName: "ZERO",
      lat: 43.16,
      lon: -77.60,
      alt: 0,
      battery: 0,
      extPower: false,
      snr: 0,
      hopsAway: 0,
      lastHeard: nowSec,
      role: "CLIENT",
      isLocalActive: false,
      source: "Meshtastic",
    });
    mgr.nodes.set(0x33445566, {
      id: "!33445566",
      num: 0x33445566,
      name: "ExtPower",
      shortName: "EXT1",
      lat: null,
      lon: null,
      alt: 0,
      battery: 100,
      extPower: true,
      snr: 0,
      hopsAway: 0,
      lastHeard: nowSec,
      role: "ROUTER",
      isLocalActive: false,
      source: "Meshtastic",
    });
    mgr.powerHistoryByNode.set("!33445566", [
      { ts: nowSec - 600, pct: 100, v: 4.22, extPower: true },
      { ts: nowSec, pct: 100, v: 4.22, extPower: true },
    ]);
    mgr.activeTraces["!33445566"] = {
      originId: "!11223344",
      destId: "!33445566",
      status: "traced",
      hops: 1,
      path: ["!11223344", "!22334455", "!33445566"],
      snrs: [5.0, 3.0],
      routeBack: ["!99887766"],
      snrBack: [2.5],
      ts: nowSec,
    };

    const arr = mgr.getNodesArray();
    const zeroNode = arr.find((n) => n.id === "!22334455");
    const extNode = arr.find((n) => n.id === "!33445566");
    assert.equal(zeroNode.battery, 0);
    assert.equal(zeroNode.extPower, false);
    assert.equal(zeroNode.snr, 0);
    assert.equal(zeroNode.hopsAway, 0);
    assert.equal(zeroNode.alt, 0);
    assert.equal(zeroNode.powerHistory?.length, 1);

    assert.equal(extNode.battery, 100);
    assert.equal(extNode.extPower, true);
    assert.equal(extNode.powerHistory?.length, 2);

    const traces = mgr.getUiTracesPayload();
    assert.ok(traces["!11223344->!33445566"]?.routeBack?.includes("!99887766"));
    assert.equal(traces["!11223344->!99887766"]?.status, "traced");
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.setTimeout = origSetTimeout;
    for (const t of timers) clearTimeout(t);
  }
});

test("R9 Challenger: mobile-chat.html edge-case formatters, XSS escaping, and mobile/www bundle freshness", () => {
  const staticChatPath = path.join(MOBILE_ROOT, "static", "mobile-chat.html");
  const wwwChatPath = path.join(MOBILE_ROOT, "www", "mobile-chat.html");
  const wwwNativePath = path.join(MOBILE_ROOT, "www", "mobile-native.js");

  const staticHtml = fs.readFileSync(staticChatPath, "utf8");
  const wwwHtml = fs.readFileSync(wwwChatPath, "utf8");
  const wwwNative = fs.readFileSync(wwwNativePath, "utf8");

  assert.ok(wwwHtml.includes("mcNodeDetailModal"), "mobile/www/mobile-chat.html is stale (missing #mcNodeDetailModal); run build-web.mjs");
  assert.ok(wwwNative.includes("getMapState"), "mobile/www/mobile-native.js is stale (missing MeshMapsNative.getMapState); run build-web.mjs");
  assert.equal(wwwHtml, staticHtml, "mobile/www/mobile-chat.html must match mobile/static/mobile-chat.html");

  // Extract pure helper functions from mobile/static/mobile-chat.html and evaluate in isolated vm
  const scriptMatches = [...staticHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const mainScript = scriptMatches.map((m) => m[1]).sort((a, b) => b.length - a.length)[0];
  const fnNames = [
    "esc",
    "normalizeNodeId",
    "isValidGpsCoord",
    "formatChatAltitude",
    "formatPrecisionBits",
    "fmtHwModelStr",
  ];
  const extracted = [];
  for (const name of fnNames) {
    const m = mainScript.match(new RegExp(`function ${name}\\([^{]*\\)\\s*\\{[\\s\\S]*?\\n    \\}`));
    assert.ok(m, `Expected helper ${name} in mobile-chat.html`);
    extracted.push(m[0]);
  }
  const ctx = vm.createContext({ Number, String, Math, Boolean });
  vm.runInContext(extracted.join("\n"), ctx);

  assert.equal(ctx.formatChatAltitude(0, true, "km"), "0 m");
  assert.equal(ctx.formatChatAltitude(0, true, "mi"), "0 ft");
  assert.equal(ctx.formatChatAltitude(0, false, "km"), "--");
  assert.equal(ctx.formatPrecisionBits(0), "--");
  assert.equal(ctx.formatPrecisionBits(32), "32 bits (Exact)");
  assert.equal(ctx.isValidGpsCoord(0, 0), false);
  assert.equal(ctx.isValidGpsCoord(43.15, -77.61), true);
  assert.equal(ctx.normalizeNodeId(0x22334455), "!22334455");
  assert.equal(ctx.normalizeNodeId("0x22334455"), "!22334455");
  assert.equal(ctx.normalizeNodeId("22334455"), "!22334455");
  assert.equal(ctx.fmtHwModelStr(43), "#43");

  const xss = `<img src=x onerror="alert('xss')">`;
  const escaped = ctx.esc(xss);
  assert.ok(!escaped.includes("<") && !escaped.includes(">") && !escaped.includes('"') && !escaped.includes("'"));
});
