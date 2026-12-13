import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MOBILE_ROOT = path.join(REPO_ROOT, "mobile");

const require = createRequire(path.join(MOBILE_ROOT, "package.json"));
const esbuild = require("esbuild");

async function bundleTs(entryFile, mockModules = {}) {
  const plugin = {
    name: "mm-r16-mocks",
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

function encodeFromRadioRoutingAck(seqId, { fromNum, toNum, requestId, errReason = 0 }) {
  const rtBytes = errReason ? encVarField(3, errReason) : [];
  const dataBytes = [
    ...encVarField(1, 5), // PORTNUM.ROUTING_APP
    ...encBytes(2, rtBytes),
    ...encFixed32(6, requestId >>> 0),
  ];
  const pktBytes = [
    ...encFixed32(1, fromNum),
    ...encFixed32(2, toNum),
    ...encBytes(4, dataBytes),
    ...encFixed32(6, (requestId + 500) >>> 0),
  ];
  return Uint8Array.from([
    ...encVarField(1, seqId),
    ...encBytes(2, pktBytes),
  ]);
}

function createMgrHooks() {
  const state = {
    prefStore: new Map(),
    bleWrites: [],
  };
  globalThis.__mmR16State = state;
  const mockModules = {
    "@capacitor-community/bluetooth-le": `
      const S = globalThis.__mmR16State;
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
        connect: async () => {},
        disconnect: async () => {},
        requestConnectionPriority: async () => {},
        startNotifications: async () => {},
        stopNotifications: async () => {},
        read: async () => new DataView(new ArrayBuffer(0)),
        write: async (_addr, _svc, _chr, dv) => {
          S.bleWrites.push(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
        },
      };
    `,
    "@capacitor/preferences": `
      const S = globalThis.__mmR16State;
      exports.Preferences = {
        get: async ({ key }) => ({ value: S.prefStore.has(key) ? S.prefStore.get(key) : null }),
        set: async ({ key, value }) => { S.prefStore.set(key, value); },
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

test("R16a: scheduleAutoHistorySync merges locally with 0 RF writes and syncHistoryDetailed never broadcasts S&F", async () => {
  patchDocumentForNode();
  const { state, mockModules } = createMgrHooks();
  const origSetInterval = globalThis.setInterval;
  const origSetTimeout = globalThis.setTimeout;
  const intervals = [];
  globalThis.setInterval = (fn, ms, ...a) => { const t = origSetInterval(fn, ms, ...a); t.unref?.(); intervals.push(t); return t; };

  try {
    const code = await bundleTs(path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), mockModules);
    const mod = loadCjs(code, "ble-radio-manager.ts");
    const mgr = new mod.StandaloneRadioManager();
    await mgr.init();

    const addr = "E7:97:8E:46:8B:2A";
    mgr.activeAddr = addr;
    mgr.activeType = "ble";
    mgr.activeName = "Roof_8b2a";
    mgr.connected = true;
    mgr.myNodeNum = 0x15bd0c0b;
    mgr.connGen = 3;

    // Seed another saved radio cache to prove auto-sync merges local caches without RF packets
    mgr.savedRadios.set("44:B1:76:BF:3C:F1", {
      address: "44:B1:76:BF:3C:F1", name: "Hand_3cf0", type: "ble", state: "offline",
      packets: 0, cached: true, cachedNodes: 1, cachedMessages: 1, seen_ts: 1760000100,
    });
    state.prefStore.set("mm_chats_44_B1_76_BF_3C_F1", JSON.stringify([
      { id: 91001, from: "!22223333", fromName: "Peer", fromShort: "PEER", to: "^all", channel: 0, threadKey: "ch:0", text: "Saved local chat", ts: 1760000100, outgoing: false },
    ]));

    // 1. scheduleAutoHistorySync must execute local merge ONLY (0 BLE writes)
    const callbacks = [];
    globalThis.setTimeout = (fn, delay) => { callbacks.push({ fn, delay }); return origSetTimeout(() => {}, 0); };
    mgr.scheduleAutoHistorySync(3);
    for (const cb of callbacks) {
      await cb.fn();
    }
    await new Promise((r) => origSetTimeout(r, 15));
    globalThis.setTimeout = origSetTimeout;

    assert.equal(state.bleWrites.length, 0, "scheduleAutoHistorySync must NEVER write RF packets");
    assert.ok(mgr.chatMessages.some((m) => m.id === 91001), "scheduleAutoHistorySync must still merge saved chats locally");

    // 2. Manual syncHistoryDetailed with NO discovered S&F servers sends 0 RF packets and returns local-merge mode
    const res = await mgr.syncHistoryDetailed({ channel: 0 });
    assert.equal(res.ok, true);
    assert.equal(res.mode, "local-merge");
    assert.equal(res.requestsSent, 0);
    assert.equal(state.bleWrites.length, 0, "syncHistoryDetailed without S&F server must send 0 RF packets");
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.setTimeout = origSetTimeout;
    for (const t of intervals) clearInterval(t);
  }
});

test("R16b: Broadcast ack/nak vs DM mesh_ack/ack/nak, mesh_ack persistence, and in-place retry", async () => {
  patchDocumentForNode();
  const { state, mockModules } = createMgrHooks();
  const origSetInterval = globalThis.setInterval;
  const origSetTimeout = globalThis.setTimeout;
  const intervals = [];
  const timers = [];
  globalThis.setInterval = (fn, ms, ...a) => { const t = origSetInterval(fn, ms, ...a); t.unref?.(); intervals.push(t); return t; };
  globalThis.setTimeout = (fn, ms, ...a) => { const t = origSetTimeout(fn, ms, ...a); t.unref?.(); timers.push(t); return t; };

  try {
    const code = await bundleTs(path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), mockModules);
    const mod = loadCjs(code, "ble-radio-manager.ts");
    const mgr = new mod.StandaloneRadioManager();
    await mgr.init();

    const myNum = 0x15bd0c0b;
    const recipientNum = 0x76bf3cf0;
    const deadNodeNum = 0xdeadbeef;
    mgr.activeAddr = "E7:97:8E:46:8B:2A";
    mgr.activeType = "ble";
    mgr.activeName = "Roof_8b2a";
    mgr.connected = true;
    mgr.myNodeNum = myNum;

    // 1. Broadcast ACK (err=0) -> "ack", failed broadcast (err=5) -> "nak"
    await mgr.sendChatMessage("Mesh broadcast 1", 0, "^all");
    const b1 = mgr.chatMessages.find((m) => m.text === "Mesh broadcast 1");
    assert.equal(b1.delivery, "sent");
    mgr.handleFromRadioBytes(encodeFromRadioRoutingAck(1, { fromNum: myNum, toNum: myNum, requestId: b1.id, errReason: 0 }));
    assert.equal(b1.delivery, "ack");

    await mgr.sendChatMessage("Mesh broadcast fail", 0, "^all");
    const b2 = mgr.chatMessages.find((m) => m.text === "Mesh broadcast fail");
    mgr.handleFromRadioBytes(encodeFromRadioRoutingAck(2, { fromNum: myNum, toNum: myNum, requestId: b2.id, errReason: 5 }));
    assert.equal(b2.delivery, "nak");

    // 2. DM implicit mesh ACK (from != target) -> "mesh_ack", preserves across error=5, upgrades on recipient ACK (from == target)
    await mgr.sendChatMessage("Personal DM", 0, "!76bf3cf0");
    const dm1 = mgr.chatMessages.find((m) => m.text === "Personal DM");
    assert.equal(dm1.delivery, "sent");

    mgr.handleFromRadioBytes(encodeFromRadioRoutingAck(3, { fromNum: myNum, toNum: myNum, requestId: dm1.id, errReason: 0 }));
    assert.equal(dm1.delivery, "mesh_ack", "Implicit relay ACK on DM must set mesh_ack");

    mgr.handleFromRadioBytes(encodeFromRadioRoutingAck(4, { fromNum: myNum, toNum: myNum, requestId: dm1.id, errReason: 5 }));
    assert.equal(dm1.delivery, "mesh_ack", "Later MAX_RETRANSMIT must NOT overwrite mesh_ack with nak");

    // Verify "mesh_ack" survives normalization/persistence round-trip
    await mgr.persistChatsOnlyImmediate();
    const mgrReloaded = new mod.StandaloneRadioManager();
    await mgrReloaded.init();
    const persistedDm = mgrReloaded.chatMessages.find((m) => m.id === dm1.id);
    assert.equal(persistedDm?.delivery, "mesh_ack", "mesh_ack delivery must survive storage reload");

    // Recipient finally sends direct ACK -> upgrades mesh_ack -> ack
    mgr.handleFromRadioBytes(encodeFromRadioRoutingAck(5, { fromNum: recipientNum, toNum: myNum, requestId: dm1.id, errReason: 0 }));
    assert.equal(dm1.delivery, "ack", "Recipient ROUTING_APP ACK must upgrade mesh_ack to ack");

    // 3. Unacked DM fails -> nak, then retry replaces failed message cleanly in-place
    await mgr.sendChatMessage("Retry DM text", 0, "!deadbeef");
    const dmFail = mgr.chatMessages.find((m) => m.text === "Retry DM text");
    const oldId = dmFail.id;
    mgr.handleFromRadioBytes(encodeFromRadioRoutingAck(6, { fromNum: deadNodeNum, toNum: myNum, requestId: oldId, errReason: 5 }));
    assert.equal(dmFail.delivery, "nak");
    assert.equal(dmFail.ackErr, 5);

    await mgr.sendChatMessage("Retry DM text", 0, "!deadbeef", undefined, oldId);
    const matching = mgr.chatMessages.filter((m) => m.text === "Retry DM text");
    assert.equal(matching.length, 1, "Retry with replaceId must remove old failed message and keep single new entry");
    assert.notEqual(matching[0].id, oldId);
    assert.equal(matching[0].delivery, "sent");
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.setTimeout = origSetTimeout;
    for (const t of intervals) clearInterval(t);
    for (const t of timers) clearTimeout(t);
  }
});

test("R16c: mobile-chat.html renders distinct Broadcast vs DM ACK labels, Retry button, and replaceId", () => {
  const html = fs.readFileSync(path.join(MOBILE_ROOT, "static", "mobile-chat.html"), "utf8");
  assert.ok(html.includes("✓ Acknowledged"), "Broadcast ACK label must appear");
  assert.ok(html.includes("✓✓ Acked"), "DM recipient ACK label must appear");
  assert.ok(html.includes("✓ Acked by mesh · not recipient"), "DM mesh relay ACK label must appear");
  assert.ok(html.includes("mc-msg-ack.mesh-ack"), "mesh-ack style class must exist");
  assert.ok(html.includes("data-retry-id"), "Failed message Retry button must render");
  assert.ok(html.includes("retryFailedMessage"), "retryFailedMessage handler must exist");
  assert.ok(html.includes("pruneHttpCachedMessageId"), "HTTP cache pruning on retry must exist");
  assert.ok(html.includes("body.replaceId"), "httpTransportApi.sendChat must forward replaceId");
});
