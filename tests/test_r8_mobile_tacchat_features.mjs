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
    name: "mm-r8-mocks",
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
// Minimal wire-level protobuf helpers for black-box wire assertions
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

function extractAdminFromToRadio(toRadioBytes) {
  const trFields = readWireFields(toRadioBytes);
  const pktF = trFields.find((f) => f.fieldNo === 1 && f.wireType === 2);
  if (!pktF) return null;
  const pktFields = readWireFields(pktF.bytes);
  const dataF = pktFields.find((f) => f.fieldNo === 4 && f.wireType === 2);
  if (!dataF) return null;
  const dataFields = readWireFields(dataF.bytes);
  const portF = dataFields.find((f) => f.fieldNo === 1);
  if (!portF || portF.varint !== 6) return null;
  const payF = dataFields.find((f) => f.fieldNo === 2 && f.wireType === 2);
  if (!payF) return null;
  return readWireFields(payF.bytes);
}

function buildAdminSessionKeyFromRadio(seqId, fromNum, toNum, sessionPasskey) {
  const admBytes = [...encodeWireFieldBytes(101, sessionPasskey)];
  const dataBytes = [
    ...encodeWireFieldVarint(1, 6),
    ...encodeWireFieldBytes(2, admBytes),
  ];
  const pktBytes = [
    ...encodeWireFieldFixed32(1, fromNum),
    ...encodeWireFieldFixed32(2, toNum),
    ...encodeWireFieldBytes(4, dataBytes),
    ...encodeWireFieldFixed32(6, 700000 + seqId),
  ];
  return Uint8Array.from([...encodeWireFieldVarint(1, seqId), ...encodeWireFieldBytes(2, pktBytes)]);
}

function createRadioMocks() {
  const prefStore = new Map();
  const bleWrites = [];
  const bleReadQueue = [];
  const bleConnectCalls = [];
  const tcpConnectCalls = [];
  const sweepListeners = {};
  let prefGetDelayMs = 0;
  let onBleWrite = null;
  let writeHook = null;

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
          if (globalThis.__mmTestHooks.writeHook) {
            await globalThis.__mmTestHooks.writeHook(u8);
          }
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
        get: async ({ key }) => {
          const d = globalThis.__mmTestHooks.prefGetDelayMs || 0;
          if (d > 0) await new Promise((r) => setTimeout(r, d));
          return { value: globalThis.__mmTestHooks.prefStore.get(key) ?? null };
        },
        set: async ({ key, value }) => {
          globalThis.__mmTestHooks.prefStore.set(key, value);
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
        tcpConnect: async (args) => { globalThis.__mmTestHooks.tcpConnectCalls.push(args); return { ok: true }; },
        tcpWrite: async (args) => {
          if (args && args.dataBase64) {
            const raw = Uint8Array.from(Buffer.from(args.dataBase64, "base64"));
            const protoBytes = raw.byteLength > 4 && raw[0] === 0x94 && raw[1] === 0xc3 ? raw.subarray(4) : raw;
            if (globalThis.__mmTestHooks.writeHook) {
              await globalThis.__mmTestHooks.writeHook(protoBytes);
            }
            globalThis.__mmTestHooks.bleWrites.push(protoBytes);
            if (globalThis.__mmTestHooks.onBleWrite) {
              globalThis.__mmTestHooks.onBleWrite(protoBytes);
            }
          }
          return { ok: true };
        },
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
      bleConnectCalls,
      tcpConnectCalls,
      sweepListeners,
      get prefGetDelayMs() {
        return prefGetDelayMs;
      },
      set prefGetDelayMs(v) {
        prefGetDelayMs = v;
      },
      get onBleWrite() {
        return onBleWrite;
      },
      set onBleWrite(fn) {
        onBleWrite = fn;
      },
      get writeHook() {
        return writeHook;
      },
      set writeHook(fn) {
        writeHook = fn;
      },
    },
  };
}

function loadMobileChatVm(opts = {}) {
  const html = fs.readFileSync(MOBILE_CHAT_HTML, "utf8");
  const scriptMatches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const mainScript = scriptMatches.map((m) => m[1]).sort((a, b) => b.length - a.length)[0];
  assert.ok(mainScript && mainScript.length > 5000, "Expected main inline <script> in mobile-chat.html");

  const store = new Map(opts.initialStorage || []);
  const byId = new Map();
  const docListeners = {};
  const winListeners = {};
  const trackedIntervals = [];
  const trackedTimeouts = [];
  const sentChats = [];
  const fetchCalls = [];

  function matchesSelector(el, sel) {
    if (!el || !sel) return false;
    if (sel.startsWith(".")) return el.classList.contains(sel.slice(1));
    if (sel.startsWith("#")) return el.id === sel.slice(1);
    const attrM = sel.match(/^\[([a-z0-9_-]+)=["']?([^"'\]]+)["']?\]$/i);
    if (attrM) return String(el.getAttribute(attrM[1]) ?? "") === attrM[2];
    return el.tagName === sel.toUpperCase();
  }

  function findDescendants(root, sel, out = []) {
    for (const ch of root.children || []) {
      if (matchesSelector(ch, sel)) out.push(ch);
      findDescendants(ch, sel, out);
    }
    return out;
  }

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
            if (cls.has(c)) {
              cls.delete(c);
              return false;
            }
            cls.add(c);
            return true;
          }
          if (f) cls.add(c);
          else cls.delete(c);
          return Boolean(f);
        },
        contains: (c) => cls.has(c),
      },
      set className(v) {
        cls.clear();
        for (const part of String(v || "").split(/\s+/).filter(Boolean)) cls.add(part);
      },
      get className() {
        return Array.from(cls).join(" ");
      },
      set innerHTML(v) {
        this._html = String(v);
        this.children = [];
        for (const mm of this._html.matchAll(/<([a-z0-9-]+)\b[^>]*\bid=["']([^"']+)["']/gi)) {
          const ch = makeEl(mm[2], mm[1]);
          ch.parentElement = this;
          byId.set(mm[2], ch);
          this.children.push(ch);
        }
      },
      get innerHTML() {
        return this._html;
      },
      appendChild(ch) {
        if (ch) {
          ch.parentElement = this;
          this.children.push(ch);
        }
        return ch;
      },
      addEventListener(ev, fn) {
        (this.listeners[ev] ||= []).push(fn);
      },
      removeEventListener(ev, fn) {
        if (this.listeners[ev]) {
          this.listeners[ev] = this.listeners[ev].filter((f) => f !== fn);
        }
      },
      setAttribute(k, v) {
        attrs[k] = String(v);
        if (k.startsWith("data-")) {
          const dk = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          this.dataset[dk] = String(v);
        }
      },
      getAttribute(k) {
        return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
      },
      hasAttribute(k) {
        return Object.prototype.hasOwnProperty.call(attrs, k);
      },
      querySelector(sel) {
        const hit = findDescendants(this, sel)[0];
        if (hit) return hit;
        if (sel === ".mc-msg-txt") return makeEl("", "div");
        return null;
      },
      querySelectorAll(sel) {
        return findDescendants(this, sel);
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (matchesSelector(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      focus() {},
      scrollIntoView() {},
      setSelectionRange() {},
      getBoundingClientRect() {
        return { left: 12, top: 680, width: 38, height: 38 };
      },
    };
    if (id) byId.set(id, el);
    return el;
  }

  [
    "btnChatBack", "btnSyncHistory", "btnHdrReboot", "btnHdrDisc",
    "btnCloseTrModal", "mcTraceModal", "msgTabCh", "msgTabDm", "nodeSort", "btnBell",
    "cfgCatRadio", "cfgCatModule", "cfgCatSecurity", "cfgCatAdmin",
    "btnCfgDiscard", "btnCfgSaveReboot", "btnSend", "msgIn", "byteCounter",
    "nodeFilter", "mcRadialBackdrop", "mcRadialMenu", "mcRadialPreview",
    "mcRadPrevTitle", "mcRadPrevBytes", "mcRadPrevTxt", "mcRadPrevHint",
    "btnCloseQcModal", "mcQuickChatModal", "mcQcBody", "hdrTitle", "hdrRadioDot",
    "hdrSubMeta", "hdrChUtil", "nCnt", "mNavUnread", "threadBar",
    "activeThreadBadge", "activeThreadTitle", "activeThreadMeta", "paneChat",
    "mcToast", "cfgUnsavedBar", "mcReplyBanner", "btnCancelReply",
    "mcReplyBannerWho", "mcReplyBannerTxt",
    "viewMessages", "viewNodes", "viewChannels", "viewConfig",
  ].forEach((id) => makeEl(id));

  let chatsList = opts.initialChats || [
    {
      id: 1001,
      from: "!22222222",
      fromName: "Peer Node",
      fromShort: "PEER",
      to: "^all",
      channel: 0,
      threadKey: "ch:0",
      text: "Hello from peer",
      ts: 1760000001,
      outgoing: false,
    },
    {
      id: 1002,
      from: "!15bd0c0b",
      fromNum: 0x15bd0c0b,
      fromName: "M6_Base",
      fromShort: "M6",
      to: "^all",
      channel: 0,
      threadKey: "ch:0",
      text: "My own outgoing msg",
      ts: 1760000002,
      outgoing: true,
    },
    {
      id: 1003,
      from: "!15bd0c0b",
      fromNum: 0x15bd0c0b,
      fromName: "M6_Base",
      fromShort: "M6",
      to: "^all",
      channel: 0,
      threadKey: "ch:0",
      text: "Self authored without outgoing flag",
      ts: 1760000003,
      outgoing: false,
    },
  ];

  const mockNative = opts.noNative ? null : {
    getStatus: () => ({
      connected: true,
      hydrated: true,
      node: { name: "M6_Base", shortName: "M6", id: "!15bd0c0b", num: 0x15bd0c0b, type: "ble" },
      localTelemetry: { satsInView: 11, battery: 92, voltage: 4.12, chUtil: 13.5, airUtilTx: 2.1, liveNodes: 2, totalNodes: 3 },
    }),
    getNodes: () => [
      { id: "!15bd0c0b", num: 0x15bd0c0b, name: "M6_Base", shortName: "M6", isLocalActive: true, lat: 43.1824, lon: -77.5612, alt: 160, battery: 92, voltage: 4.12, chUtil: 13.5, airUtilTx: 2.1, satsInView: 11, lastHeard: Math.floor(Date.now() / 1000) },
      { id: "!22222222", num: 0x22222222, name: "RoofRelay", shortName: "ROOF", isKing: true, lat: 43.19, lon: -77.57, lastHeard: Math.floor(Date.now() / 1000) },
      { id: "!33333333", num: 0x33333333, name: "DormantNode", shortName: "DORM", lat: 43.20, lon: -77.58, lastHeard: 1700000000 },
    ],
    getChannels: () => [{ index: 0, name: "LongFast" }],
    getChannelDetails: () => [{ index: 0, role: 1, name: "LongFast", pskBase64: "AQ==", uplinkEnabled: false, downlinkEnabled: false, positionPrecision: 32, moduleSettings: { positionPrecision: 32, isMuted: false } }],
    getConfigSnapshot: () => ({ lora: { hopLimit: 3 }, display: { gpsFormat: 0 }, network: { addressMode: 0 }, telemetry: {}, mqtt: {}, cannedMessage: {}, remoteHardware: {} }),
    getChats: () => chatsList,
    sendChat: async (text, ch, dest, replyId) => {
      sentChats.push({ text, ch, dest, replyId });
      return true;
    },
  };

  const fakeDoc = {
    hidden: false,
    body: makeEl("body", "body"),
    createElement: (tag) => makeEl("", tag),
    getElementById: (id) => {
      if (!byId.has(id)) makeEl(id);
      return byId.get(id);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (ev, fn) => {
      (docListeners[ev] ||= []).push(fn);
    },
    removeEventListener: () => {},
  };

  const mockFetch = async (url) => {
    const u = String(url);
    fetchCalls.push(u);
    let data = { ok: true };
    if (u.includes("/api/status")) {
      data = { ok: true, connected: !opts.disconnectedHttp, node: opts.disconnectedHttp ? null : { name: "M6_Base", shortName: "M6", id: "!15bd0c0b", num: 0x15bd0c0b } };
    } else if (u.includes("/api/v1/chats")) {
      data = { ok: true, chats: chatsList };
    } else if (u.includes("/api/nodes") || u.includes("/api/map-state")) {
      data = { ok: true, nodes: [] };
    } else if (u.includes("/api/channels")) {
      data = { ok: true, channels: [{ index: 0, role: 1, name: "LongFast" }] };
    } else if (u.includes("/api/radio-config")) {
      data = { ok: true, config: { lora: {}, device: {}, position: {}, user: {}, mqtt: {}, telemetry: {}, network: {}, display: {}, cannedMessage: {}, remoteHardware: {} } };
    } else if (u.includes("/api/v1/connectedness")) {
      data = { score: 86, tier: "Fortress Mesh" };
    }
    return { ok: true, status: 200, json: async () => data };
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
    MeshMapsPathing: { getScore: () => ({ score: 86, tier: "Fortress Mesh", kings: [{ short: "ROOF" }] }) },
    addEventListener: (ev, fn) => {
      (winListeners[ev] ||= []).push(fn);
    },
    removeEventListener: () => {},
    postMessage() {},
    open() {},
    confirm: () => true,
    requestAnimationFrame: (fn) => fn(),
    fetch: mockFetch,
  };
  fakeWin.window = fakeWin;
  fakeWin.parent = fakeWin;

  const sandbox = {
    ...fakeWin,
    navigator: { userAgent: "Mozilla/5.0", clipboard: { writeText: async () => {} } },
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    Math,
    Number,
    String,
    Array,
    Boolean,
    Object,
    Date,
    JSON,
    RegExp,
    Set,
    Map,
    Error,
    Promise,
    console,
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
      trackedIntervals.push({ cb, ms, t });
      return t;
    },
    clearInterval,
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(mainScript, ctx);

  return {
    html,
    ctx,
    win: fakeWin,
    doc: fakeDoc,
    byId,
    store,
    sentChats,
    fetchCalls,
    winListeners,
    docListeners,
    trackedIntervals,
    setChats: (arr) => { chatsList = arr; },
    cleanup: () => {
      for (const item of trackedIntervals) clearInterval(item.t);
      for (const t of trackedTimeouts) clearTimeout(t);
    },
  };
}

// ===========================================================================
// 1. TacChat Bell radial menu, Star selector, Single-click auto-print, Metrics
// ===========================================================================
test("R8a: Bell radial sibling DOM, Star default quick chat, short-click auto-print, empty-slot guard & metrics", async () => {
  const vmEnv = loadMobileChatVm();
  try {
    const rad = vmEnv.win.MeshMapsTacChatRadial;
    assert.ok(rad, "window.MeshMapsTacChatRadial must be exposed");
    assert.equal(typeof rad.getDefaultSlotId, "function", "getDefaultSlotId() must be exposed");
    assert.equal(typeof rad.setDefaultSlotId, "function", "setDefaultSlotId() must be exposed");

    // A. No duplicate sender node name in DEFAULT_QUICK_SLOTS or QUICK_METRIC_TOKENS, while resolveQuickChatText keeps {{mesh_name}} compat
    const slots = rad.getSlots();
    assert.ok(slots.length >= 4);
    for (const s of slots) {
      assert.ok(!s.template.includes("{{mesh_name}}"), `Default slot ${s.id} must not include {{mesh_name}}`);
      assert.ok(!s.template.includes("M6_Base") && !s.template.includes("M6 "), `Default slot ${s.id} must not duplicate node name`);
    }
    const qTokensBlock = vmEnv.html.match(/const\s+QUICK_METRIC_TOKENS\s*=\s*\[([\s\S]*?)\];/);
    assert.ok(qTokensBlock, "QUICK_METRIC_TOKENS array must exist");
    assert.ok(qTokensBlock[1].includes("{{total_nodes}}"), "QUICK_METRIC_TOKENS must include {{total_nodes}}");
    assert.ok(!qTokensBlock[1].includes("{{mesh_name}}"), "QUICK_METRIC_TOKENS must not expose {{mesh_name}}");

    const resolvedMetrics = rad.resolveQuickChatText("{{coords}} | {{live_count}} | {{total_nodes}} | {{connectedness}}");
    assert.ok(resolvedMetrics.includes("43.1824, -77.5612"), "Expected resolved coords: " + resolvedMetrics);
    assert.ok(resolvedMetrics.includes("2 live/3 DB"), "Expected resolved live_count: " + resolvedMetrics);
    assert.ok(resolvedMetrics.includes("3"), "Expected resolved total_nodes count in: " + resolvedMetrics);
    assert.ok(resolvedMetrics.includes("86/100 Fortress Mesh"), "Expected resolved connectedness: " + resolvedMetrics);
    assert.ok(!resolvedMetrics.includes("M6_Base"), "Metric template must not inject node name");

    // Backward compat for {{mesh_name}}
    const compat = rad.resolveQuickChatText("{{mesh_name}} @ {{coords}}");
    assert.ok(compat.includes("M6 @ 43.1824, -77.5612"), "resolveQuickChatText must remain backward-compatible with {{mesh_name}}");

    // B. Long-press Bell opens radial with sibling <div class="mc-radial-item"> -> <button class="mc-radial-slot"> + <button class="mc-radial-star">
    const bell = vmEnv.byId.get("btnBell");
    assert.ok(bell.listeners.pointerdown?.length > 0, "Bell must listen to pointerdown");
    bell.listeners.pointerdown[0]({ button: 0, pointerId: 1, preventDefault() {} });
    await new Promise((r) => setTimeout(r, 300));

    const backdrop = vmEnv.byId.get("mcRadialBackdrop");
    assert.ok(backdrop.classList.contains("open"), "Long-press (>=260ms) must open radial menu");
    const menu = vmEnv.byId.get("mcRadialMenu");
    const itemEls = menu.children.filter((c) => c.classList.contains("mc-radial-item"));
    assert.equal(itemEls.length, slots.length, "Each non-customize radial slot must be wrapped in <div class='mc-radial-item'>");
    for (const item of itemEls) {
      assert.equal(item.tagName, "DIV", "mc-radial-item must be a non-button container");
      const slotBtn = item.children.find((c) => c.classList.contains("mc-radial-slot"));
      const starBtn = item.children.find((c) => c.classList.contains("mc-radial-star"));
      assert.ok(slotBtn && slotBtn.tagName === "BUTTON", "mc-radial-item must contain <button class='mc-radial-slot'>");
      assert.ok(starBtn && starBtn.tagName === "BUTTON", "mc-radial-item must contain sibling <button class='mc-radial-star'>");
      assert.ok(!slotBtn._html.includes("<button"), "mc-radial-slot must never nest <button> inside <button>");
    }

    // C. Clicking .mc-radial-star persists mm_tacchat_default_quick_v1 without closing radial or sending
    const secondItem = itemEls[1];
    const secondStar = secondItem.children.find((c) => c.classList.contains("mc-radial-star"));
    let stopped = false;
    let prevented = false;
    const starEvt = {
      button: 0,
      pointerId: 9,
      stopPropagation() { stopped = true; },
      preventDefault() { prevented = true; },
    };
    for (const fn of secondStar.listeners.pointerdown || []) fn(starEvt);
    for (const fn of secondStar.listeners.pointerup || []) fn(starEvt);
    if (typeof secondStar.onclick === "function") secondStar.onclick(starEvt);
    for (const fn of secondStar.listeners.click || []) fn(starEvt);

    assert.ok(stopped && prevented, "Clicking .mc-radial-star must stopPropagation & preventDefault");
    assert.ok(backdrop.classList.contains("open"), "Clicking .mc-radial-star must NOT close radial menu");
    assert.equal(vmEnv.store.get("mm_tacchat_default_quick_v1"), slots[1].id, "Default quick chat ID must persist under mm_tacchat_default_quick_v1");
    assert.equal(rad.getDefaultSlotId(), slots[1].id);
    assert.ok(
      secondStar.classList.contains("is-default") || secondItem.classList.contains("is-default"),
      "Starred slot must have .is-default class"
    );
    assert.equal(secondStar.getAttribute("aria-pressed"), "true");

    // Close radial via hub
    const hub = menu.children.find((c) => c.classList.contains("mc-radial-hub"));
    if (hub?.onclick) hub.onclick({ stopPropagation() {} });
    assert.ok(!backdrop.classList.contains("open"));

    // Release pointer 1 before next bell tap
    for (const fn of vmEnv.winListeners.pointerup || []) fn({ pointerId: 1 });

    // D. Short-click Bell (<260ms) auto-prints starred default quick chat into #msgIn without auto-sending
    const msgIn = vmEnv.byId.get("msgIn");
    const btnSend = vmEnv.byId.get("btnSend");
    const byteCounter = vmEnv.byId.get("byteCounter");
    msgIn.value = "";
    btnSend.disabled = true;
    vmEnv.sentChats.length = 0;

    bell.listeners.pointerdown[0]({ button: 0, pointerId: 2, preventDefault() {} });
    for (const fn of vmEnv.winListeners.pointerup || []) fn({ pointerId: 2 });

    const expectedDefaultText = rad.resolveQuickChatText(slots[1].template);
    assert.ok(!backdrop.classList.contains("open"), "Short-click Bell must NOT leave radial open");
    assert.equal(vmEnv.sentChats.length, 0, "Short-click Bell must NOT auto-transmit over LoRa");
    assert.ok(msgIn.value.includes(expectedDefaultText.slice(0, 12)), `Short-click Bell must print default quick chat into #msgIn (got ${msgIn.value})`);
    assert.equal(btnSend.disabled, false, "Short-click Bell must enable #btnSend");
    assert.ok(String(byteCounter.textContent || "").includes("/200"), "Short-click Bell must update #byteCounter");

    // E. Empty slots [] short-click handles safely without throwing and opens quick-chat customizer
    rad.saveSlots([]);
    assert.equal(rad.getSlots().length, 0);
    msgIn.value = "";
    assert.doesNotThrow(() => {
      bell.listeners.pointerdown[0]({ button: 0, pointerId: 3, preventDefault() {} });
      for (const fn of vmEnv.winListeners.pointerup || []) fn({ pointerId: 3 });
    }, "Short-click Bell with empty slots [] must not throw");
    assert.ok(
      vmEnv.byId.get("mcQuickChatModal").classList.contains("open"),
      "Short-click Bell with empty slots [] must open #mcQuickChatModal"
    );
  } finally {
    vmEnv.cleanup();
  }
});

// ===========================================================================
// 2. Self-reply blocking across mobile-chat.html, ble-radio-manager.ts, native-entry.ts
// ===========================================================================
test("R8b: Self-reply blocking in mobile-chat.html, ble-radio-manager.ts (incl. >500 eviction & cachedMessages), and native-entry.ts", async () => {
  // 2A. mobile-chat.html UI & guards
  const vmEnv = loadMobileChatVm();
  try {
    vmEnv.ctx.render(true);
    const pane = vmEnv.byId.get("paneChat");
    const getBubbleHtml = (msgId) => {
      const bubble = pane.children.find((c) => c.getAttribute("data-msg-id") === String(msgId));
      assert.ok(bubble, `Expected message ${msgId} in rendered paneChat.children`);
      return bubble.innerHTML;
    };

    const peerBlock = getBubbleHtml(1001);
    const selfOutgoingBlock = getBubbleHtml(1002);
    const selfInboundBlock = getBubbleHtml(1003);

    assert.match(peerBlock, /mc-reply-btn|data-reply-id|Reply/i, "Peer incoming message must render Reply action");
    assert.doesNotMatch(selfOutgoingBlock, /mc-reply-btn|data-reply-id|>↩?\s*Reply</i, "Outgoing self message must NOT render Reply button");
    assert.doesNotMatch(selfInboundBlock, /mc-reply-btn|data-reply-id|>↩?\s*Reply</i, "Self-authored message matching local node must NOT render Reply button");

    // setReplyingTo() must reject self-authored messages
    vmEnv.ctx.setReplyingTo({ id: 1002, from: "!15bd0c0b", fromNum: 0x15bd0c0b, outgoing: true, text: "My own outgoing msg" });
    assert.equal(vmEnv.ctx.replyingTo, null, "setReplyingTo() must reject self-authored message");

    // Force replyingTo directly and verify doSend() + activateRadialSlot() block self-reply
    vmEnv.ctx.replyingTo = { id: 1002, from: "!15bd0c0b", fromNum: 0x15bd0c0b, outgoing: true, text: "My own" };
    vmEnv.byId.get("msgIn").value = "Attempted self reply";
    vmEnv.sentChats.length = 0;
    await vmEnv.ctx.doSend();
    assert.equal(vmEnv.sentChats.length, 0, "doSend() must block sending a reply to own message");
    assert.equal(vmEnv.ctx.replyingTo, null, "doSend() must clear invalid self replyingTo");

    vmEnv.ctx.replyingTo = { id: 1003, from: "!15bd0c0b", fromNum: 0x15bd0c0b, outgoing: false, text: "My own" };
    await vmEnv.win.MeshMapsTacChatRadial.activateRadialSlot({
      id: "tx_test",
      label: "TX",
      icon: "alert",
      sendNow: true,
      template: "Quick TX self reply",
    });
    assert.equal(vmEnv.sentChats.length, 0, "activateRadialSlot(sendNow=true) must block self-reply");
    assert.equal(vmEnv.ctx.replyingTo, null, "activateRadialSlot() must clear invalid self replyingTo");
  } finally {
    vmEnv.cleanup();
  }

  // 2B. ble-radio-manager.ts sendChatMessage self-reply rejection (sentPacketIds, >500 eviction, savedRadios.cachedMessages)
  const { mockModules, hooks } = createRadioMocks();
  globalThis.__mmTestHooks = hooks;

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
  if (!globalThis.document) {
    globalThis.document = { hidden: false, getElementById: () => null };
  }

  let mgrRef = null;
  try {
    const bleCode = await bundleTs(path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), mockModules);
    const mgrMod = loadCjs(bleCode, "ble-radio-manager.ts");
    const RadioMgrClass = mgrMod.BleRadioManager || mgrMod.AndroidBleRadioManager || Object.values(mgrMod).find((v) => typeof v === "function" && v.prototype?.sendChatMessage);
    assert.ok(RadioMgrClass, "Expected BleRadioManager class export");
    const protoCode = await bundleTs(path.join(MOBILE_ROOT, "src", "meshtastic-proto.ts"));
    const proto = loadCjs(protoCode, "meshtastic-proto.ts");

    const mgr = new RadioMgrClass();
    mgrRef = mgr;
    await mgr.init();
    const addr = "AA:BB:CC:DD:EE:91";
    mgr.activeAddr = addr;
    mgr.activeType = "ble";
    mgr.connected = true;
    mgr.myNodeNum = 0x11111111;
    mgr.nodes.set(0x11111111, { id: "!11111111", num: 0x11111111, name: "SelfBase", shortName: "SELF" });

    // Send an own message -> recorded in sentPacketIds and chatMessages
    hooks.bleWrites.length = 0;
    const okOwn = await mgr.sendChatMessage("My original message", 0, "^all");
    assert.equal(okOwn, true);
    const ownMsg = mgr.chatMessages.find((m) => m.text === "My original message");
    assert.ok(ownMsg && ownMsg.id > 0);

    // 1. Replying directly to ownMsg.id must reject without writing to BLE
    hooks.bleWrites.length = 0;
    await assert.rejects(
      () => mgr.sendChatMessage("Self reply", 0, "^all", ownMsg.id),
      /own message/i,
      "BleRadioManager.sendChatMessage must reject replyId targeting own message"
    );
    assert.equal(hooks.bleWrites.length, 0, "Self-reply must not transmit any BLE packet");

    // 2. Evict ownMsg from chatMessages (>500 peer messages) -> sentPacketIds must still block self-reply
    for (let i = 0; i < 520; i++) {
      const fr = proto.encodeFromRadioChatPacket(i + 1, {
        id: 200000 + i,
        fromNum: 0x22222222,
        toNum: 0xffffffff,
        channel: 0,
        text: `Peer filler ${i}`,
        ts: Math.floor(Date.now() / 1000),
      });
      mgr.handleFromRadioBytes(fr);
    }
    assert.ok(!mgr.chatMessages.some((m) => m.id === ownMsg.id), "ownMsg should have been evicted from 500-item chatMessages");
    hooks.bleWrites.length = 0;
    await assert.rejects(
      () => mgr.sendChatMessage("Self reply post-eviction", 0, "^all", ownMsg.id),
      /own message/i,
      "sentPacketIds must still block self-reply after 500-message splice"
    );
    assert.equal(hooks.bleWrites.length, 0);

    // 3. Cached self message only in savedRadios[addr].cachedMessages (not in chatMessages or sentPacketIds) must also reject
    mgr.savedRadios.set(addr, {
      address: addr,
      name: "SelfBase",
      type: "ble",
      state: "active",
      cached: true,
      cachedNodes: 1,
      cachedChannels: 1,
      cachedConfigs: 0,
      cachedMessages: 1,
      cacheUpdated: Math.floor(Date.now() / 1000),
      cachedChatMessages: [
        {
          id: 777001,
          from: "!11111111",
          fromName: "SelfBase",
          fromShort: "SELF",
          to: "^all",
          channel: 0,
          threadKey: "ch:0",
          text: "Cached self message",
          ts: 1760000000,
          outgoing: true,
        },
      ],
    });
    // Also verify plain cachedMessages array fallback if stored under savedRadios entry
    const rec = mgr.savedRadios.get(addr);
    rec.cachedMessagesList = rec.cachedChatMessages;
    hooks.bleWrites.length = 0;
    await assert.rejects(
      () => mgr.sendChatMessage("Reply to cached self", 0, "^all", 777001),
      /own message/i,
      "sendChatMessage must reject replyId targeting cached self message"
    );
    assert.equal(hooks.bleWrites.length, 0);

    // 4. Replying to a peer message must succeed
    const peerMsg = mgr.chatMessages.find((m) => !m.outgoing && m.id >= 200000);
    assert.ok(peerMsg);
    const okPeer = await mgr.sendChatMessage("Valid peer reply", 0, "^all", peerMsg.id);
    assert.equal(okPeer, true);
    assert.equal(hooks.bleWrites.length, 1);
  } finally {
    if (mgrRef) {
      mgrRef.connected = false;
      mgrRef.activeAddr = null;
    }
    globalThis.setInterval = origSetInterval;
    globalThis.setTimeout = origSetTimeout;
    for (const t of trackedIntervals) clearInterval(t);
    for (const t of trackedTimeouts) clearTimeout(t);
  }

  // 2C. native-entry.ts POST /api/chat/send returns HTTP 400 on self-reply
  const { mockModules: nMods, hooks: nHooks } = createRadioMocks();
  globalThis.__mmTestHooks = nHooks;
  const nativeTrackedIntervals = [];
  const nativeTrackedTimeouts = [];
  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origSI = globalThis.setInterval;
  const origST = globalThis.setTimeout;
  const origMO = globalThis.MutationObserver;
  const origCE = globalThis.CustomEvent;

  globalThis.setInterval = (fn, ms, ...args) => {
    const t = origSI(fn, ms, ...args);
    t.unref?.();
    nativeTrackedIntervals.push(t);
    return t;
  };
  globalThis.setTimeout = (fn, ms, ...args) => {
    const t = origST(fn, ms, ...args);
    if ((Number(ms) || 0) >= 250) t.unref?.();
    nativeTrackedTimeouts.push(t);
    return t;
  };
  const fakeDocN = {
    hidden: false,
    readyState: "complete",
    body: { classList: { add() {}, remove() {} } },
    getElementById: () => null,
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: () => {},
    createElement: () => ({ style: { removeProperty() {} }, classList: { add() {}, remove() {}, contains: () => false }, setAttribute() {}, getAttribute: () => "" }),
  };
  const fakeWinN = {
    document: fakeDocN,
    location: { href: "http://localhost/index.html", origin: "http://localhost" },
    addEventListener: () => {},
    dispatchEvent: () => true,
    fetch: async () => new Response("{}", { status: 404 }),
  };
  fakeWinN.window = fakeWinN;
  fakeWinN.self = fakeWinN;
  fakeWinN.top = fakeWinN;
  globalThis.window = fakeWinN;
  globalThis.document = fakeDocN;
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.CustomEvent = class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } };

  try {
    const nativeMocks = {
      ...nMods,
      "@capacitor/core": `exports.Capacitor = { isNativePlatform: () => true, getPlatform: () => "android" };`,
      "./offline-tiles": `exports.OfflineTileManager = class { async init() {} tryHookMapLibre() {} async getCacheStats() { return { demTiles: 0, basemapAssets: 0, pmtilesArchives: [] }; } };`,
      "./rf-worker-client": `exports.RfWorkerClient = class { constructor() { this.focusNodeId = null; this.rasterOpacity = 0.5; this.scopeMode = "reachable"; } onSplatUpdated() {} getLatestSplatOverlay() { return null; } setFocusNode() {} setRfOptions() { return false; } getRfOptions() { return { viewMode: "dbm", scopeMode: "reachable", contoursOn: false }; } setRasterOpacity() {} applySplatToMapLibre() {} };`,
      "./foldable-ux": `exports.installFoldableMobileUX = () => {};`,
      "./gps-routing": `exports.installNativeGeolocationShim = () => {}; exports.handlePlaceSearch = async () => []; exports.handleTurnByTurnRoute = async () => ({});`,
    };
    const nativeCode = await bundleTs(path.join(MOBILE_ROOT, "src", "native-entry.ts"), nativeMocks);
    const nativeExports = loadCjs(nativeCode, "native-entry.ts");
    await new Promise((r) => origST(r, 40));

    // Seed active connected state on native radio manager via exposed MeshMapsNative / radio instance
    const radioMgr = nativeExports.radio || fakeWinN.__mmRadioManager;
    if (radioMgr) {
      radioMgr.connected = true;
      radioMgr.activeAddr = "AA:BB:CC:DD:EE:92";
      radioMgr.activeType = "ble";
      radioMgr.myNodeNum = 0x44444444;
      await radioMgr.sendChatMessage("Own native msg", 0, "^all");
      const ownN = radioMgr.chatMessages.find((m) => m.text === "Own native msg");
      const resp400 = await fakeWinN.fetch("/api/chat/send", {
        method: "POST",
        body: JSON.stringify({ text: "Self reply HTTP", channel: 0, destId: "^all", replyId: ownN.id }),
      });
      assert.equal(resp400.status, 400, "native-entry POST /api/chat/send must return HTTP 400 on self-reply");
      const json400 = await resp400.json();
      assert.equal(json400.ok, false);
      assert.match(String(json400.error || ""), /own message/i);
    } else {
      const nativeSrc = fs.readFileSync(path.join(MOBILE_ROOT, "src", "native-entry.ts"), "utf8");
      assert.match(nativeSrc, /Cannot reply to your own message/, "native-entry.ts must return 400 on self-reply");
    }
  } finally {
    globalThis.window = origWin;
    globalThis.document = origDoc;
    globalThis.setInterval = origSI;
    globalThis.setTimeout = origST;
    globalThis.MutationObserver = origMO;
    globalThis.CustomEvent = origCE;
    for (const t of nativeTrackedIntervals) clearInterval(t);
    for (const t of nativeTrackedTimeouts) clearTimeout(t);
  }
});

// ===========================================================================
// 3. Node Config Parity Fields + saveRadioConfigBatch() try/finally
// ===========================================================================
test("R8c: Config parity fields in meshtastic-proto.ts + mobile-chat.html & saveRadioConfigBatch() try/finally", async () => {
  const protoCode = await bundleTs(path.join(MOBILE_ROOT, "src", "meshtastic-proto.ts"));
  const proto = loadCjs(protoCode, "meshtastic-proto.ts");

  // Display gpsFormat (field 2)
  const dispRes = proto.encodeAdminSetConfigAndFromRadio(5, { gpsFormat: 3, screenOnSecs: 90 });
  // LoRa ignoreIncoming (103), femLnaMode (106), serialHalOnly (107)
  const loraRes = proto.encodeAdminSetConfigAndFromRadio(6, {
    ignoreIncoming: [0x11223344, 0x55667788],
    femLnaMode: 2,
    serialHalOnly: true,
    hopLimit: 4,
  });
  // Network ipv4Config (8) + enabledProtocols (10)
  const netRes = proto.encodeAdminSetConfigAndFromRadio(4, {
    addressMode: 1,
    ipv4Config: { ip: "10.0.0.50", gateway: "10.0.0.1", subnet: "255.255.255.0", dns: "1.1.1.1" },
    enabledProtocols: 3,
  });
  // Telemetry healthMeasurementEnabled (11), healthUpdateInterval (12), healthScreenEnabled (13), airQualityScreenEnabled (15)
  const telRes = proto.encodeAdminSetModuleConfigAndFromRadio(6, {
    healthMeasurementEnabled: true,
    healthUpdateInterval: 600,
    healthScreenEnabled: true,
    airQualityScreenEnabled: true,
  });
  // MQTT mapReportSettings (11)
  const mqttRes = proto.encodeAdminSetModuleConfigAndFromRadio(1, {
    enabled: true,
    mapReportingEnabled: true,
    mapReportSettings: { publishIntervalSecs: 3600, positionPrecision: 14, shouldReportLocation: true },
  });
  // CannedMessage inputbrokerEventCw (5), inputbrokerEventCcw (6), inputbrokerEventPress (7)
  const cmRes = proto.encodeAdminSetModuleConfigAndFromRadio(7, {
    enabled: true,
    inputbrokerEventCw: 2,
    inputbrokerEventCcw: 3,
    inputbrokerEventPress: 1,
  });
  // RemoteHardware availablePins (3)
  const rhRes = proto.encodeAdminSetModuleConfigAndFromRadio(9, {
    enabled: true,
    availablePins: [{ gpioPin: 14, name: "Relay1", type: 2 }],
  });

  const snap = proto.decodeRadioConfigSnapshot({
    displayBytes: dispRes.fromRadioBytes,
    loraBytes: loraRes.fromRadioBytes,
    networkBytes: netRes.fromRadioBytes,
    telemetryBytes: telRes.fromRadioBytes,
    mqttBytes: mqttRes.fromRadioBytes,
    cannedMessageBytes: cmRes.fromRadioBytes,
    remoteHardwareBytes: rhRes.fromRadioBytes,
  });

  assert.equal(snap.display.gpsFormat, 3, "display.gpsFormat must round-trip");
  assert.deepEqual(snap.lora.ignoreIncoming, [0x11223344, 0x55667788], "lora.ignoreIncoming must round-trip");
  assert.equal(snap.lora.femLnaMode, 2, "lora.femLnaMode must round-trip");
  assert.equal(snap.lora.serialHalOnly, true, "lora.serialHalOnly must round-trip");
  assert.equal(snap.network.ipv4Config?.ip, "10.0.0.50");
  assert.equal(snap.network.ipv4Config?.gateway, "10.0.0.1");
  assert.equal(snap.network.enabledProtocols, 3, "network.enabledProtocols must round-trip");
  assert.equal(snap.telemetry.healthMeasurementEnabled, true);
  assert.equal(snap.telemetry.healthUpdateInterval, 600);
  assert.equal(snap.telemetry.healthScreenEnabled, true);
  assert.equal(snap.telemetry.airQualityScreenEnabled, true);
  assert.equal(snap.mqtt.mapReportSettings?.publishIntervalSecs, 3600);
  assert.equal(snap.mqtt.mapReportSettings?.positionPrecision, 14);
  assert.equal(snap.mqtt.mapReportSettings?.shouldReportLocation, true);
  assert.equal(snap.cannedMessage.inputbrokerEventCw, 2);
  assert.equal(snap.cannedMessage.inputbrokerEventCcw, 3);
  assert.equal(snap.cannedMessage.inputbrokerEventPress, 1);
  assert.equal(snap.remoteHardware.availablePins?.[0]?.gpioPin, 14);
  assert.equal(snap.remoteHardware.availablePins?.[0]?.name, "Relay1");
  assert.equal(snap.remoteHardware.availablePins?.[0]?.type, 2);

  // Channel moduleSettings.isMuted (ChannelSettings field 7 -> ModuleSettings field 2)
  const chBytes = proto.encodeFromRadioChannelDetail(1, {
    index: 1,
    role: 2,
    name: "Tac2",
    pskBase64: "AQ==",
    uplinkEnabled: false,
    downlinkEnabled: false,
    positionPrecision: 32,
    moduleSettings: { positionPrecision: 32, isMuted: true },
    isMuted: true,
  });
  const chDec = proto.decodeChannelDetail(chBytes, true);
  assert.equal(Boolean(chDec.moduleSettings?.isMuted ?? chDec.isMuted), true, "channel.moduleSettings.isMuted must round-trip");

  // mobile-chat.html parity surface
  const chatHtml = fs.readFileSync(MOBILE_CHAT_HTML, "utf8");
  for (const tok of [
    "gpsFormat",
    "ignoreIncoming",
    "femLnaMode",
    "serialHalOnly",
    "enabledProtocols",
    "ipv4Config",
    "healthMeasurementEnabled",
    "airQualityScreenEnabled",
    "mapReportSettings",
    "isMuted",
    "inputbrokerEventCw",
    "availablePins",
  ]) {
    assert.ok(chatHtml.includes(tok), `mobile-chat.html missing config parity field '${tok}'`);
  }

  // saveRadioConfigBatch() try/finally commits edit transaction even when intermediate write fails
  const { mockModules, hooks } = createRadioMocks();
  globalThis.__mmTestHooks = hooks;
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

  let mgrRef = null;
  try {
    const bleCode = await bundleTs(path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), mockModules);
    const mgrMod = loadCjs(bleCode, "ble-radio-manager.ts");
    const RadioMgrClass = mgrMod.BleRadioManager || mgrMod.AndroidBleRadioManager || Object.values(mgrMod).find((v) => typeof v === "function" && v.prototype?.sendChatMessage);
    assert.ok(RadioMgrClass, "Expected BleRadioManager class export");
    const mgr = new RadioMgrClass();
    mgrRef = mgr;
    await mgr.init();
    mgr.activeAddr = "AA:BB:CC:DD:EE:93";
    mgr.activeType = "ble";
    mgr.connected = true;
    mgr.myNodeNum = 0x12345678;

    hooks.onBleWrite = (u8) => {
      const adm = extractAdminFromToRadio(u8);
      if (adm && adm.some((f) => f.fieldNo === 5 && f.varint === 8)) {
        const resp = buildAdminSessionKeyFromRadio(1, 0x12345678, 0x12345678, Uint8Array.from([1, 2, 3, 4]));
        mgr.handleFromRadioBytes(resp);
      }
    };

    let writeCount = 0;
    hooks.writeHook = async (u8) => {
      const adm = extractAdminFromToRadio(u8);
      if (!adm) return;
      if (adm.some((f) => f.fieldNo === 34)) {
        writeCount += 1;
        throw new Error("Simulated GATT write error mid-batch");
      }
    };

    hooks.bleWrites.length = 0;
    await assert.rejects(
      () => mgr.saveRadioConfigBatch({ lora: { hopLimit: 4 } }),
      /Simulated GATT write error mid-batch/
    );
    assert.equal(writeCount, 1);
    const adms = hooks.bleWrites.map(extractAdminFromToRadio).filter(Boolean);
    assert.ok(adms.some((a) => a.some((f) => f.fieldNo === 64)), "Expected beginEdit (64)");
    assert.ok(
      adms.some((a) => a.some((f) => f.fieldNo === 65)),
      "saveRadioConfigBatch() finally must still emit commitEdit (65) on intermediate failure"
    );
  } finally {
    if (mgrRef) {
      mgrRef.connected = false;
      mgrRef.activeAddr = null;
    }
    globalThis.setInterval = origSetInterval;
    globalThis.setTimeout = origSetTimeout;
    for (const t of trackedIntervals) clearInterval(t);
    for (const t of trackedTimeouts) clearTimeout(t);
  }
});

// ===========================================================================
// 4. Past-chat loading fixes: drain >260, connectTcp drain, clampMeshTs, hydration, scroll/hidden
// ===========================================================================
test("R8d: Past-chat loading (drain >260, connectTcp, clampMeshTs TEXT+S&F, hydrationPromise, hidden/scroll)", async () => {
  const { mockModules, hooks } = createRadioMocks();
  globalThis.__mmTestHooks = hooks;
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

  let mgrRef = null;
  try {
    const bleCode = await bundleTs(path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), mockModules);
    const mgrMod = loadCjs(bleCode, "ble-radio-manager.ts");
    const RadioMgrClass = mgrMod.BleRadioManager || mgrMod.AndroidBleRadioManager || Object.values(mgrMod).find((v) => typeof v === "function" && v.prototype?.sendChatMessage);
    assert.ok(RadioMgrClass, "Expected BleRadioManager class export");
    const protoCode = await bundleTs(path.join(MOBILE_ROOT, "src", "meshtastic-proto.ts"));
    const proto = loadCjs(protoCode, "meshtastic-proto.ts");

    const mgr = new RadioMgrClass();
    mgrRef = mgr;
    await mgr.init();
    mgr.activeAddr = "AA:BB:CC:DD:EE:94";
    mgr.activeType = "ble";
    mgr.connected = true;
    mgr.myNodeNum = 0x11111111;

    // A. drainFromRadio drains >260 frames (e.g. 305 frames) without truncating at 260
    hooks.bleReadQueue.length = 0;
    const nowSec = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 305; i++) {
      hooks.bleReadQueue.push(
        proto.encodeFromRadioChatPacket(i + 1, {
          id: 900000 + i,
          fromNum: 0x22222222,
          toNum: 0xffffffff,
          channel: 0,
          text: `History frame ${i}`,
          ts: nowSec - 1000 + i,
        })
      );
    }
    await mgr.drainFromRadio();
    assert.ok(
      mgr.chatMessages.some((m) => m.text === "History frame 304"),
      `drainFromRadio() must drain past 260 frames (found ${mgr.chatMessages.length} messages)`
    );

    // B. clampMeshTs on both TEXT_MESSAGE_APP and STORE_FORWARD_APP
    // Bogus uptime ts=123 and far-future ts=4000000000
    const badTextLow = proto.encodeFromRadioChatPacket(400, {
      id: 950001,
      fromNum: 0x22222222,
      toNum: 0xffffffff,
      channel: 0,
      text: "Bogus uptime TEXT",
      ts: 123,
    });
    const badTextHigh = proto.encodeFromRadioChatPacket(401, {
      id: 950002,
      fromNum: 0x22222222,
      toNum: 0xffffffff,
      channel: 0,
      text: "Bogus future TEXT",
      ts: 4000000000,
    });
    mgr.handleFromRadioBytes(badTextLow);
    mgr.handleFromRadioBytes(badTextHigh);

    // Build STORE_FORWARD_APP FromRadio packet (portnum=65, StoreAndForward { rr=9, text=... }) with bogus rxTime=45
    const sfPayload = Uint8Array.from([
      ...encodeWireFieldVarint(1, 9), // ROUTER_TEXT_BROADCAST
      ...encodeWireFieldBytes(5, Buffer.from("Bogus uptime SF", "utf8")),
    ]);
    const sfData = Uint8Array.from([
      ...encodeWireFieldVarint(1, 65),
      ...encodeWireFieldBytes(2, sfPayload),
    ]);
    const sfPkt = Uint8Array.from([
      ...encodeWireFieldFixed32(1, 0x22222222),
      ...encodeWireFieldFixed32(2, 0xffffffff),
      ...encodeWireFieldBytes(4, sfData),
      ...encodeWireFieldFixed32(6, 950003),
      ...encodeWireFieldFixed32(7, 45), // bogus rx_time = 45
    ]);
    const sfFr = Uint8Array.from([...encodeWireFieldVarint(1, 402), ...encodeWireFieldBytes(2, sfPkt)]);
    mgr.handleFromRadioBytes(sfFr);

    for (const txt of ["Bogus uptime TEXT", "Bogus future TEXT", "Bogus uptime SF"]) {
      const m = mgr.chatMessages.find((c) => c.text === txt);
      assert.ok(m, `Expected ${txt} to be ingested`);
      assert.ok(m.ts >= 1577836800 && m.ts <= nowSec + 86400, `${txt} timestamp ${m.ts} must be clamped to valid range`);
    }

    // C. connectTcp must check activeType === "tcp" (not "ble") for initial drain / TCP connect flow
    const bleMgrSrc = fs.readFileSync(path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), "utf8");
    const connectTcpBody = bleMgrSrc.slice(bleMgrSrc.indexOf("connectTcp("), bleMgrSrc.indexOf("private scheduleMissingStarredPositionQuery"));
    assert.ok(!connectTcpBody.includes('this.activeType === "ble"'), "connectTcp() must not gate drain on activeType === 'ble'");
    assert.ok(connectTcpBody.includes('activeType === "tcp"'), "connectTcp() must check activeType === 'tcp'");
  } finally {
    if (mgrRef) {
      mgrRef.connected = false;
      mgrRef.activeAddr = null;
    }
    globalThis.setInterval = origSetInterval;
    globalThis.setTimeout = origSetTimeout;
    for (const t of trackedIntervals) clearInterval(t);
    for (const t of trackedTimeouts) clearTimeout(t);
  }

  // D. Hydration race in native-entry.ts: slow Preferences.get (45ms) must be awaited by /api/v1/chats
  const { mockModules: hMods, hooks: hHooks } = createRadioMocks();
  hHooks.prefGetDelayMs = 45;
  hHooks.prefStore.set(
    "mm_last_active_radio_v1",
    JSON.stringify({ address: "AA:BB:CC:DD:EE:95", type: "ble", name: "HydrateRadio" })
  );
  hHooks.prefStore.set(
    "mm_nodes_AA_BB_CC_DD_EE_95",
    JSON.stringify({ myNodeNum: 0x11111111, nodes: [] })
  );
  hHooks.prefStore.set(
    "mm_chats_AA_BB_CC_DD_EE_95",
    JSON.stringify([
      {
        id: 881122,
        from: "!22222222",
        fromName: "Peer",
        fromShort: "PEER",
        to: "^all",
        channel: 0,
        threadKey: "ch:0",
        text: "Hydrated past chat",
        ts: 1760000100,
        outgoing: false,
      },
    ])
  );
  globalThis.__mmTestHooks = hHooks;

  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origSI = globalThis.setInterval;
  const origST = globalThis.setTimeout;
  const origMO = globalThis.MutationObserver;
  const origCE = globalThis.CustomEvent;
  const hIntervals = [];
  const hTimeouts = [];
  const postedMsgs = [];

  globalThis.setInterval = (fn, ms, ...args) => {
    const t = origSI(fn, ms, ...args);
    t.unref?.();
    hIntervals.push(t);
    return t;
  };
  globalThis.setTimeout = (fn, ms, ...args) => {
    const t = origST(fn, ms, ...args);
    if ((Number(ms) || 0) >= 250) t.unref?.();
    hTimeouts.push(t);
    return t;
  };
  const chatIframe = {
    id: "mmFrameChat",
    style: { removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    getAttribute: () => "./mobile-chat.html?embed=1",
    setAttribute() {},
    addEventListener() {},
    contentWindow: { postMessage: (msg) => postedMsgs.push(msg) },
  };
  const fakeDocH = {
    hidden: false,
    readyState: "complete",
    body: { classList: { add() {}, remove() {} } },
    getElementById: (id) => (id === "mmFrameChat" ? chatIframe : null),
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: () => {},
    createElement: () => ({ style: { removeProperty() {} }, classList: { add() {}, remove() {}, contains: () => false }, setAttribute() {}, getAttribute: () => "" }),
  };
  const fakeWinH = {
    document: fakeDocH,
    location: { href: "http://localhost/index.html", origin: "http://localhost" },
    addEventListener: () => {},
    dispatchEvent: () => true,
    fetch: async () => new Response("{}", { status: 404 }),
  };
  fakeWinH.window = fakeWinH;
  fakeWinH.self = fakeWinH;
  fakeWinH.top = fakeWinH;
  globalThis.window = fakeWinH;
  globalThis.document = fakeDocH;
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.CustomEvent = class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } };

  try {
    const nativeMocks = {
      ...hMods,
      "@capacitor/core": `exports.Capacitor = { isNativePlatform: () => true, getPlatform: () => "android" };`,
      "./offline-tiles": `exports.OfflineTileManager = class { async init() {} tryHookMapLibre() {} async getCacheStats() { return { demTiles: 0, basemapAssets: 0, pmtilesArchives: [] }; } };`,
      "./rf-worker-client": `exports.RfWorkerClient = class { constructor() { this.focusNodeId = null; this.rasterOpacity = 0.5; this.scopeMode = "reachable"; } onSplatUpdated() {} getLatestSplatOverlay() { return null; } setFocusNode() {} setRfOptions() { return false; } getRfOptions() { return { viewMode: "dbm", scopeMode: "reachable", contoursOn: false }; } setRasterOpacity() {} applySplatToMapLibre() {} };`,
      "./foldable-ux": `exports.installFoldableMobileUX = () => {};`,
      "./gps-routing": `exports.installNativeGeolocationShim = () => {}; exports.handlePlaceSearch = async () => []; exports.handleTurnByTurnRoute = async () => ({});`,
    };
    const nativeCode = await bundleTs(path.join(MOBILE_ROOT, "src", "native-entry.ts"), nativeMocks);
    loadCjs(nativeCode, "native-entry.ts");

    // Query /api/v1/chats immediately before 45ms Preferences.get resolves
    const resp = await fakeWinH.fetch("/api/v1/chats");
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.ok(
      Array.isArray(data.chats) && data.chats.some((c) => c.text === "Hydrated past chat"),
      "GET /api/v1/chats must await hydrationPromise before returning chats"
    );
    const nativeSrc = fs.readFileSync(path.join(MOBILE_ROOT, "src", "native-entry.ts"), "utf8");
    assert.ok(nativeSrc.includes("meshmaps-chats-updated"), "native-entry.ts must preserve meshmaps-chats-updated event");
  } finally {
    globalThis.window = origWin;
    globalThis.document = origDoc;
    globalThis.setInterval = origSI;
    globalThis.setTimeout = origST;
    globalThis.MutationObserver = origMO;
    globalThis.CustomEvent = origCE;
    for (const t of hIntervals) clearInterval(t);
    for (const t of hTimeouts) clearTimeout(t);
  }

  // E. mobile-chat.html hidden-tab poll skip & scroll preservation when scrolled up >80px
  const chatEnv = loadMobileChatVm({ noNative: true });
  try {
    await chatEnv.ctx.refreshHttpState({ force: true });
    chatEnv.fetchCalls.length = 0;
    chatEnv.doc.hidden = true;
    for (const item of chatEnv.trackedIntervals) {
      if (item.ms >= 800 && item.ms <= 3000) await item.cb();
    }
    assert.equal(chatEnv.fetchCalls.length, 0, "Background polling must skip when document.hidden === true");

    // Scroll preservation: simulate user scrolled up far from bottom (>80px)
    chatEnv.doc.hidden = false;
    const pane = chatEnv.byId.get("paneChat");
    pane.scrollHeight = 2000;
    pane.clientHeight = 400;
    pane.scrollTop = 350; // distance from bottom = 2000 - (350 + 400) = 1250px > 80px
    chatEnv.setChats([
      { id: 1001, from: "!22222222", fromName: "Peer", fromShort: "PEER", to: "^all", channel: 0, threadKey: "ch:0", text: "Msg 1", ts: 1760000001, outgoing: false },
      { id: 1004, from: "!22222222", fromName: "Peer", fromShort: "PEER", to: "^all", channel: 0, threadKey: "ch:0", text: "New arrival while scrolled up", ts: 1760000010, outgoing: false },
    ]);
    await chatEnv.ctx.refreshHttpState({ force: true });
    assert.notEqual(pane.scrollTop, pane.scrollHeight, "render() must NOT yank scrollTop to scrollHeight when user is reading older history");
    assert.ok(pane.scrollTop <= 400, `User scrollTop should stay near 350 (got ${pane.scrollTop})`);
  } finally {
    chatEnv.cleanup();
  }
});

// ===========================================================================
// 5. RfWorkerClient timeout cleanup & gps-routing.ts finally timer cleanup
// ===========================================================================
test("R8e: RfWorkerClient 45000ms timeout cleanup & gps-routing.ts finally timer cleanup", async () => {
  // 5A. RfWorkerClient
  const origWin = globalThis.window;
  const origWorker = globalThis.Worker;
  const origBlob = globalThis.Blob;
  const origURL = globalThis.URL;
  const origST = globalThis.setTimeout;
  const origCT = globalThis.clearTimeout;
  const origLS = globalThis.localStorage;

  const scheduledTimeouts = [];
  const clearedTimeouts = new Set();
  let terminatedCount = 0;

  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.window = { localStorage: globalThis.localStorage };
  globalThis.Blob = class { constructor(parts) { this.parts = parts; } };
  globalThis.URL = { createObjectURL: () => "blob:mock-worker", revokeObjectURL() {} };
  globalThis.Worker = class {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
    }
    postMessage() {}
    terminate() {
      terminatedCount += 1;
    }
  };
  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = origST(() => {}, 60000);
    id.unref?.();
    scheduledTimeouts.push({ id, fn, ms, args });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    clearedTimeouts.add(id);
    origCT(id);
  };

  try {
    const rfCode = await bundleTs(path.join(MOBILE_ROOT, "src", "rf-worker-client.ts"));
    const { RfWorkerClient } = loadCjs(rfCode, "rf-worker-client.ts");
    const client = new RfWorkerClient();

    const nodes = [{ id: "!11111111", lat: 43.15, lon: -77.61 }];
    const pendingSolve = client.ensureFreshCoverage(nodes, {});
    // Wait a microtask tick for buildDemMapForNodes + postMessage + setTimeout(45000)
    await new Promise((r) => origST(r, 30));

    const timeout45 = scheduledTimeouts.find((t) => t.ms === 45000);
    assert.ok(timeout45, "RfWorkerClient must schedule a 45000ms timeout for worker requests");
    timeout45.fn(...timeout45.args);

    const res = await pendingSolve;
    assert.ok(res && res.coverage, "ensureFreshCoverage must resolve cleanly after worker timeout");
    assert.equal(terminatedCount >= 1, true, "Timed-out worker should be terminated/reset");

    // Second ensureFreshCoverage call must NOT deadlock on solvingCoverage
    const secondSolve = client.ensureFreshCoverage(nodes, {});
    await new Promise((r) => origST(r, 30));
    const timeout45_2 = scheduledTimeouts.filter((t) => t.ms === 45000)[1];
    assert.ok(timeout45_2, "Second ensureFreshCoverage must proceed rather than hanging on solvingCoverage");
    timeout45_2.fn(...timeout45_2.args);
    await secondSolve;
  } finally {
    globalThis.window = origWin;
    globalThis.Worker = origWorker;
    globalThis.Blob = origBlob;
    globalThis.URL = origURL;
    globalThis.setTimeout = origST;
    globalThis.clearTimeout = origCT;
    globalThis.localStorage = origLS;
    for (const t of scheduledTimeouts) origCT(t.id);
  }

  // 5B. gps-routing.ts handleTurnByTurnRoute clears timer in finally even when origFetch throws
  const origST2 = globalThis.setTimeout;
  const origCT2 = globalThis.clearTimeout;
  const gpsTimers = [];
  const gpsCleared = [];
  globalThis.setTimeout = (fn, ms) => {
    const id = origST2(() => {}, 60000);
    id.unref?.();
    gpsTimers.push({ id, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    gpsCleared.push(id);
    origCT2(id);
  };

  try {
    const gpsCode = await bundleTs(path.join(MOBILE_ROOT, "src", "gps-routing.ts"), {
      "@capacitor/geolocation": `exports.Geolocation = { getCurrentPosition: async () => ({ coords: { latitude: 43.15, longitude: -77.61 } }) };`,
    });
    const { handleTurnByTurnRoute } = loadCjs(gpsCode, "gps-routing.ts");
    const sp = new URLSearchParams("point=43.15,-77.61&point=43.16,-77.62");
    const throwingFetch = async () => {
      throw new Error("Network unreachable");
    };
    const out = await handleTurnByTurnRoute(sp, throwingFetch);
    assert.ok(Array.isArray(out.paths), "handleTurnByTurnRoute must return fallback response on fetch failure");
    assert.ok(gpsTimers.length >= 1, "Expected timeout timer to be scheduled");
    for (const t of gpsTimers) {
      assert.ok(gpsCleared.includes(t.id), "Every scheduled timer in handleTurnByTurnRoute must be cleared in finally");
    }
  } finally {
    globalThis.setTimeout = origST2;
    globalThis.clearTimeout = origCT2;
    for (const t of gpsTimers) origCT2(t.id);
  }
});
