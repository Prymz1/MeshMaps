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
const MOBILE_CHAT_HTML = path.join(MOBILE_ROOT, "static", "mobile-chat.html");
const require = createRequire(path.join(MOBILE_ROOT, "package.json"));
const esbuild = require("esbuild");

async function bundleTs(entryFile, mockModules = {}) {
  const plugin = {
    name: "mm-challenger-mocks",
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
          if (args.path === spec) return { contents: mockModules[spec], loader: "js" };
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

function createRadioMocks() {
  const prefStore = new Map();
  const bleWrites = [];
  const bleReadQueue = [];
  let bleReadCalls = 0;

  const mockModules = {
    "@capacitor-community/bluetooth-le": `
      exports.ConnectionPriority = { CONNECTION_PRIORITY_HIGH: 1 };
      exports.numbersToDataView = (nums) => new DataView(Uint8Array.from(nums).buffer);
      exports.dataViewToNumbers = (dv) => Array.from(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
      exports.BleClient = {
        initialize: async () => {},
        connect: async () => {},
        disconnect: async () => {},
        requestConnectionPriority: async () => {},
        startNotifications: async () => {},
        stopNotifications: async () => {},
        requestLEScan: async () => {},
        stopLEScan: async () => {},
        write: async (addr, svc, ch, dv) => {
          globalThis.__mmCh1Hooks.bleWrites.push(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
        },
        read: async () => {
          globalThis.__mmCh1Hooks.bleReadCalls += 1;
          const next = globalThis.__mmCh1Hooks.bleReadQueue.shift();
          return next ? new DataView(next.buffer, next.byteOffset, next.byteLength) : new DataView(new ArrayBuffer(0));
        },
      };
    `,
    "@capacitor/preferences": `
      exports.Preferences = {
        get: async ({ key }) => ({ value: globalThis.__mmCh1Hooks.prefStore.get(key) ?? null }),
        set: async ({ key, value }) => { globalThis.__mmCh1Hooks.prefStore.set(key, value); },
        remove: async ({ key }) => { globalThis.__mmCh1Hooks.prefStore.delete(key); },
      };
    `,
    "@capacitor/geolocation": `
      exports.Geolocation = { getCurrentPosition: async () => ({ coords: { latitude: 43.15, longitude: -77.61 } }) };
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

  return {
    mockModules,
    hooks: {
      prefStore,
      bleWrites,
      bleReadQueue,
      get bleReadCalls() {
        return bleReadCalls;
      },
      set bleReadCalls(v) {
        bleReadCalls = v;
      },
    },
  };
}

function loadMobileChatVm() {
  const html = fs.readFileSync(MOBILE_CHAT_HTML, "utf8");
  const scriptMatches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const mainScript = scriptMatches.map((m) => m[1]).sort((a, b) => b.length - a.length)[0];

  const store = new Map();
  const byId = new Map();
  const winListeners = {};
  const trackedIntervals = [];
  const trackedTimeouts = [];

  function makeEl(id = "", tag = "div") {
    const cls = new Set();
    const attrs = {};
    const el = {
      id,
      tagName: String(tag || "div").toUpperCase(),
      type: "",
      value: "",
      checked: false,
      disabled: false,
      textContent: "",
      _html: "",
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 400,
      dataset: {},
      parentElement: null,
      children: [],
      listeners: {},
      style: { setProperty() {}, removeProperty() {} },
      classList: {
        add: (...cs) => cs.forEach((c) => c && cls.add(c)),
        remove: (...cs) => cs.forEach((c) => cls.delete(c)),
        toggle: (c, f) => {
          if (f === undefined) {
            if (cls.has(c)) { cls.delete(c); return false; }
            cls.add(c); return true;
          }
          if (f) cls.add(c); else cls.delete(c);
          return Boolean(f);
        },
        contains: (c) => cls.has(c),
      },
      set className(v) {
        cls.clear();
        for (const part of String(v || "").split(/\s+/).filter(Boolean)) cls.add(part);
      },
      get className() { return Array.from(cls).join(" "); },
      set innerHTML(v) { this._html = String(v); this.children = []; },
      get innerHTML() { return this._html; },
      appendChild(ch) { if (ch) { ch.parentElement = this; this.children.push(ch); } return ch; },
      addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
      removeEventListener() {},
      setPointerCapture() {},
      releasePointerCapture() {},
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      focus() {},
      scrollIntoView() {},
      setSelectionRange() {},
      getBoundingClientRect() { return { left: 12, top: 680, width: 38, height: 38 }; },
    };
    if (id) byId.set(id, el);
    return el;
  }

  [
    "btnChatBack", "btnSyncHistory", "btnHdrReboot", "btnHdrDisc",
    "btnCloseTrModal", "mcTraceModal", "msgTabCh", "msgTabDm", "nodeSort", "btnBell",
    "cfgCatRadio", "cfgCatModule", "cfgCatSecurity", "cfgCatAdmin",
    "btnCfgDiscard", "btnCfgSave", "btnCfgSaveReboot", "btnSend", "msgIn", "byteCounter",
    "nodeFilter", "mcRadialBackdrop", "mcRadialMenu", "mcRadialPreview",
    "mcRadPrevTitle", "mcRadPrevBytes", "mcRadPrevTxt", "mcRadPrevHint",
    "btnCloseQcModal", "mcQuickChatModal", "mcQcBody", "hdrTitle", "hdrRadioDot",
    "hdrSubMeta", "hdrChUtil", "nCnt", "mNavUnread", "threadBar",
    "activeThreadBadge", "activeThreadTitle", "activeThreadMeta", "paneChat",
    "mcToast", "cfgUnsavedBar", "mcReplyBanner", "btnCancelReply",
    "mcReplyBannerWho", "mcReplyBannerTxt",
    "viewMessages", "viewNodes", "viewChannels", "viewConfig",
  ].forEach((id) => makeEl(id));

  const mockNative = {
    getStatus: () => ({
      connected: true,
      hydrated: true,
      node: { name: "M6_Base", shortName: "M6", id: "!15bd0c0b", num: 0x15bd0c0b, type: "ble" },
      localTelemetry: { satsInView: 11, battery: 92, voltage: 4.12, chUtil: 13.5, airUtilTx: 2.1, liveNodes: 1, totalNodes: 1 },
    }),
    getNodes: () => [
      { id: "!15bd0c0b", num: 0x15bd0c0b, name: "M6_Base", shortName: "M6", isLocalActive: true, lat: 43.1824, lon: -77.5612, alt: 160 },
    ],
    getChannels: () => [{ index: 0, name: "LongFast" }],
    getChannelDetails: () => [],
    getConfigSnapshot: () => ({ lora: { hopLimit: 3 } }),
    getChats: () => [],
    sendChat: async () => true,
  };

  const fakeDoc = {
    hidden: false,
    body: makeEl("body", "body"),
    createElement: (tag) => makeEl("", tag),
    getElementById: (id) => { if (!byId.has(id)) makeEl(id); return byId.get(id); },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const fakeWin = {
    innerWidth: 400,
    innerHeight: 780,
    location: { hostname: "127.0.0.1", origin: "http://127.0.0.1:8513", href: "http://127.0.0.1:8513/mobile-chat.html", protocol: "http:", search: "" },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    document: fakeDoc,
    MeshMapsNative: mockNative,
    MeshMapsPathing: { getScore: () => ({ score: 86, tier: "Fortress Mesh", kings: [] }) },
    addEventListener: (ev, fn) => { (winListeners[ev] ||= []).push(fn); },
    removeEventListener: () => {},
    postMessage() {},
    open() {},
    confirm: () => true,
    requestAnimationFrame: (fn) => fn(),
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
  };
  fakeWin.window = fakeWin;
  fakeWin.parent = fakeWin;

  const sandbox = {
    ...fakeWin,
    navigator: { userAgent: "Mozilla/5.0", clipboard: { writeText: async () => {} } },
    URLSearchParams, TextEncoder, TextDecoder, atob, btoa, Math, Number, String, Array, Boolean, Object, Date, JSON, RegExp, Set, Map, Error, Promise, console,
    setTimeout: (cb, ms, ...args) => { const t = setTimeout(cb, ms, ...args); t.unref?.(); trackedTimeouts.push(t); return t; },
    clearTimeout,
    setInterval: (cb, ms, ...args) => { const t = setInterval(cb, ms, ...args); t.unref?.(); trackedIntervals.push({ cb, ms, t }); return t; },
    clearInterval,
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(mainScript, ctx);
  return {
    ctx, win: fakeWin, byId, winListeners,
    cleanup: () => {
      for (const item of trackedIntervals) clearInterval(item.t);
      for (const t of trackedTimeouts) clearTimeout(t);
    },
  };
}

test("R8 Challenger Shard 1: connectBle schedules actual BLE follow-up drain (not gated on activeType === tcp)", async () => {
  const { mockModules, hooks } = createRadioMocks();
  globalThis.__mmCh1Hooks = hooks;
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  globalThis.document = { hidden: false, getElementById: () => null, querySelectorAll: () => [] };
  globalThis.window = { document: globalThis.document, location: { href: "http://localhost/", origin: "http://localhost" } };

  let mgr = null;
  try {
    const bleCode = await bundleTs(path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), mockModules);
    const mgrMod = loadCjs(bleCode, "ble-radio-manager.ts");
    const protoCode = await bundleTs(path.join(MOBILE_ROOT, "src", "meshtastic-proto.ts"));
    const proto = loadCjs(protoCode, "meshtastic-proto.ts");
    const RadioMgrClass = mgrMod.BleRadioManager || Object.values(mgrMod).find((v) => typeof v === "function" && v.prototype?.sendChatMessage);

    mgr = new RadioMgrClass();
    await mgr.init();
    await mgr.connectBle("AA:BB:CC:DD:EE:01", "TestBLE");

    const readsAtConnect = hooks.bleReadCalls;
    hooks.bleReadQueue.push(
      proto.encodeFromRadioChatPacket(99, {
        id: 555001,
        fromNum: 0x22222222,
        toNum: 0xffffffff,
        channel: 0,
        text: "Late queued BLE packet",
        ts: Math.floor(Date.now() / 1000),
      })
    );
    await new Promise((r) => setTimeout(r, 1200));
    assert.ok(
      hooks.bleReadCalls > readsAtConnect && mgr.chatMessages.some((m) => m.text === "Late queued BLE packet"),
      `connectBle() must actually drain queued BLE frames on follow-up ticks (readsAtConnect=${readsAtConnect}, readsAfter=${hooks.bleReadCalls})`
    );
  } finally {
    if (mgr) await mgr.disconnectCurrent(true);
    globalThis.document = origDoc;
    globalThis.window = origWin;
  }
});

test("R8 Challenger Shard 1: out-of-order S&F history messages are sorted chronologically in chatMessages", async () => {
  const { mockModules, hooks } = createRadioMocks();
  globalThis.__mmCh1Hooks = hooks;
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  globalThis.document = { hidden: false, getElementById: () => null, querySelectorAll: () => [] };
  globalThis.window = { document: globalThis.document, location: { href: "http://localhost/", origin: "http://localhost" } };

  let mgr = null;
  try {
    const bleCode = await bundleTs(path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), mockModules);
    const mgrMod = loadCjs(bleCode, "ble-radio-manager.ts");
    const protoCode = await bundleTs(path.join(MOBILE_ROOT, "src", "meshtastic-proto.ts"));
    const proto = loadCjs(protoCode, "meshtastic-proto.ts");
    const RadioMgrClass = mgrMod.BleRadioManager || Object.values(mgrMod).find((v) => typeof v === "function" && v.prototype?.sendChatMessage);

    mgr = new RadioMgrClass();
    await mgr.init();
    mgr.activeAddr = "AA:BB:CC:DD:EE:02";
    mgr.activeType = "ble";
    mgr.connected = true;
    mgr.myNodeNum = 0x11111111;

    const nowSec = Math.floor(Date.now() / 1000);
    mgr.handleFromRadioBytes(
      proto.encodeFromRadioChatPacket(100, {
        id: 600001,
        fromNum: 0x22222222,
        toNum: 0xffffffff,
        channel: 0,
        text: "Newer live message",
        ts: nowSec - 10,
      })
    );
    mgr.handleFromRadioBytes(
      proto.encodeFromRadioChatPacket(101, {
        id: 600002,
        fromNum: 0x22222222,
        toNum: 0xffffffff,
        channel: 0,
        text: "Older S&F recovered message",
        ts: nowSec - 3600,
      })
    );
    const idxOld = mgr.chatMessages.findIndex((m) => m.id === 600002);
    const idxNew = mgr.chatMessages.findIndex((m) => m.id === 600001);
    assert.ok(idxOld >= 0 && idxNew >= 0 && idxOld < idxNew, `Expected older S&F message before newer live message, got idxOld=${idxOld}, idxNew=${idxNew}`);
  } finally {
    if (mgr) await mgr.disconnectCurrent(true);
    globalThis.document = origDoc;
    globalThis.window = origWin;
  }
});

test("R8 Challenger Shard 1: Bell pointercancel does not auto-print, leading node name before '(' is stripped, and 0x hex self-from is blocked", async () => {
  const env = loadMobileChatVm();
  try {
    const bell = env.byId.get("btnBell");
    const msgIn = env.byId.get("msgIn");
    const rad = env.win.MeshMapsTacChatRadial;

    msgIn.value = "";
    bell.listeners.pointerdown[0]({ button: 0, pointerId: 21, preventDefault() {} });
    for (const fn of env.winListeners.pointercancel || []) fn({ pointerId: 21 });
    assert.equal(msgIn.value, "", "pointercancel on #btnBell must not auto-print default quick chat");

    rad.saveSlots([{ id: "paren_test", label: "Paren", icon: "chat", sendNow: false, template: "M6_Base: ({{coords}})" }]);
    const saved = rad.getSlots()[0];
    assert.equal(saved.template, "({{coords}})", "Leading local node name before '(' must be stripped");

    assert.equal(
      env.ctx.isSelfMessage({ id: 5, from: "0x15bd0c0b", outgoing: false }, "!15bd0c0b", 0x15bd0c0b),
      true,
      "0x-prefixed hex from must be recognized as self-authored"
    );
  } finally {
    env.cleanup();
  }
});
