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
const SWITCHER_HTML = path.join(MOBILE_ROOT, "static", "mobile-switcher.html");
const CHAT_HTML = path.join(MOBILE_ROOT, "static", "mobile-chat.html");

const require = createRequire(path.join(MOBILE_ROOT, "package.json"));
const esbuild = require("esbuild");

async function bundleTs(entryFile, mockModules = {}) {
  const plugin = {
    name: "mm-r18-mocks",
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

function encVarField(fieldNo, val) {
  return [...encVarint((fieldNo << 3) | 0), ...encVarint(val >>> 0)];
}

function encBytesField(fieldNo, bytes) {
  return [...encVarint((fieldNo << 3) | 2), ...encVarint(bytes.length), ...bytes];
}

function encodeFromRadioLoraConfig(seqId, {
  usePreset = true,
  bandwidth = 250,
  spreadFactor = 11,
  region,
  hopLimit = 3,
  txEnabled = true,
  txPower = 30,
  sx126xRxBoostedGain = true,
} = {}) {
  const lora = [
    ...(usePreset !== undefined ? encVarField(1, usePreset ? 1 : 0) : []),
    ...(bandwidth !== undefined ? encVarField(3, bandwidth) : []),
    ...(spreadFactor !== undefined ? encVarField(4, spreadFactor) : []),
    ...(region !== undefined ? encVarField(7, region) : []),
    ...(hopLimit !== undefined ? encVarField(8, hopLimit) : []),
    ...(txEnabled !== undefined ? encVarField(9, txEnabled ? 1 : 0) : []),
    ...(txPower !== undefined ? encVarField(10, txPower) : []),
    ...(sx126xRxBoostedGain !== undefined ? encVarField(13, sx126xRxBoostedGain ? 1 : 0) : []),
  ];
  const cfg = encBytesField(6, lora);
  return Uint8Array.from([
    ...encVarField(1, seqId),
    ...encBytesField(5, cfg),
  ]);
}

function encodeFromRadioConfigComplete(seqId, configCompleteId) {
  return Uint8Array.from([
    ...encVarField(1, seqId),
    ...encVarField(7, configCompleteId),
  ]);
}

function installBleMgrNodeEnv(stateKey) {
  const S = {
    initCalls: 0,
    scanCalls: [],
    stopScanCalls: 0,
    connectedDevices: [],
    bondedDevices: [],
    isBondedCalls: [],
    bonded: false,
    isBondedImpl: null,
    openBtSettingsCalls: 0,
    connectCalls: [],
    disconnectCalls: [],
    startNotifyCalls: [],
    stopNotifyCalls: [],
    readCalls: [],
    readQueue: [],
    writeCalls: [],
    events: [],
    prefStore: new Map(),
    onScan: null,
    onConnect: null,
    onStartNotifications: null,
    onWrite: null,
  };
  globalThis[stateKey] = S;

  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origSetInterval = globalThis.setInterval;
  const origSetTimeout = globalThis.setTimeout;
  const trackedIntervals = [];
  const trackedTimeouts = [];

  globalThis.document = { hidden: false, getElementById: () => null, querySelectorAll: () => [] };
  globalThis.window = { document: globalThis.document, location: { href: "http://localhost/", origin: "http://localhost" } };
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

  return {
    S,
    restore: () => {
      globalThis.setInterval = origSetInterval;
      globalThis.setTimeout = origSetTimeout;
      if (origDoc === undefined) delete globalThis.document;
      else globalThis.document = origDoc;
      if (origWin === undefined) delete globalThis.window;
      else globalThis.window = origWin;
      for (const t of trackedIntervals) clearInterval(t);
      for (const t of trackedTimeouts) clearTimeout(t);
      delete globalThis[stateKey];
    },
  };
}

function buildPairingBleMocks(stateKey) {
  return {
    "@capacitor-community/bluetooth-le": `
      const S = globalThis[${JSON.stringify(stateKey)}];
      exports.ConnectionPriority = { CONNECTION_PRIORITY_HIGH: 1 };
      exports.ScanMode = { SCAN_MODE_LOW_POWER: 0, SCAN_MODE_BALANCED: 1, SCAN_MODE_LOW_LATENCY: 2 };
      exports.numbersToDataView = (arr) => new DataView(Uint8Array.from(arr).buffer);
      exports.dataViewToNumbers = (dv) => Array.from(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
      exports.BleClient = {
        initialize: async () => { S.initCalls += 1; },
        requestLEScan: async (opts, cb) => {
          S.scanCalls.push(opts);
          if (S.onScan) S.onScan(opts, cb);
        },
        stopLEScan: async () => { S.stopScanCalls += 1; },
        getConnectedDevices: async () => S.connectedDevices || [],
        getBondedDevices: async () => S.bondedDevices || [],
        isBonded: async (deviceId) => {
          S.isBondedCalls.push(deviceId);
          return typeof S.isBondedImpl === "function" ? S.isBondedImpl(deviceId) : Boolean(S.bonded);
        },
        openBluetoothSettings: async () => {
          S.openBtSettingsCalls += 1;
        },
        connect: async (deviceId, onDisc, opts) => {
          S.connectCalls.push({ deviceId, opts });
          S.events.push("connect");
          if (S.onConnect) return S.onConnect(deviceId, onDisc, opts);
        },
        disconnect: async (deviceId) => {
          S.disconnectCalls.push(deviceId);
          S.events.push("disconnect");
        },
        requestConnectionPriority: async () => {},
        startNotifications: async (deviceId, service, characteristic, cb, opts) => {
          const call = { deviceId, service, characteristic, opts };
          S.startNotifyCalls.push(call);
          S.events.push("startNotifications:" + (opts && opts.timeout));
          if (S.onStartNotifications) {
            return S.onStartNotifications(call, cb);
          }
        },
        stopNotifications: async (deviceId, service, characteristic) => {
          S.stopNotifyCalls.push({ deviceId, service, characteristic });
          S.events.push("stopNotifications");
        },
        read: async (deviceId, service, characteristic, opts) => {
          S.readCalls.push({ deviceId, service, characteristic, opts });
          if (S.readQueue.length > 0) {
            const next = S.readQueue.shift();
            return new DataView(next.buffer, next.byteOffset, next.byteLength);
          }
          return new DataView(new ArrayBuffer(0));
        },
        write: async (deviceId, service, characteristic, dv, opts) => {
          const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
          S.writeCalls.push({ deviceId, service, characteristic, bytes, opts });
          S.events.push("write");
          if (S.onWrite) return S.onWrite(bytes);
        },
      };
    `,
    "@capacitor/preferences": `
      const S = globalThis[${JSON.stringify(stateKey)}];
      exports.Preferences = {
        get: async ({ key }) => ({ value: S.prefStore.has(key) ? S.prefStore.get(key) : null }),
        set: async ({ key, value }) => { S.prefStore.set(key, String(value)); },
        remove: async ({ key }) => { S.prefStore.delete(key); },
      };
    `,
    "@capacitor/geolocation": `
      exports.Geolocation = {
        getCurrentPosition: async () => ({ coords: { latitude: 43.16, longitude: -77.61 } }),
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

// ---------------------------------------------------------------------------
// Lightweight HTML DOM + VM harness for mobile-switcher.html & mobile-chat.html
// ---------------------------------------------------------------------------
function createHtmlDomHarness(html, opts = {}) {
  const byId = new Map();
  const docListeners = {};
  const winListeners = {};
  const parentListeners = {};
  const trackedIntervals = [];
  const trackedTimeouts = [];
  const store = new Map(opts.initialStorage || []);
  const fetchCalls = [];
  const alertCalls = [];
  const VOID_TAGS = new Set([
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
    "param", "source", "track", "wbr", "path", "circle", "rect", "line",
    "polygon", "polyline", "stop", "use",
  ]);

  function decodeEntities(s) {
    return String(s || "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
  }

  function matchSingleSelector(el, rawSel) {
    const sel = String(rawSel || "").trim();
    if (!el || !sel) return false;
    const parts = sel.match(/(?:#[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\]|[a-zA-Z0-9_-]+)/g);
    if (!parts || parts.length === 0) return false;
    for (const tok of parts) {
      if (tok.startsWith("#")) {
        if (el.id !== tok.slice(1)) return false;
      } else if (tok.startsWith(".")) {
        if (!el.classList.contains(tok.slice(1))) return false;
      } else if (tok.startsWith("[")) {
        const inner = tok.slice(1, -1).trim();
        const eqIdx = inner.indexOf("=");
        if (eqIdx < 0) {
          if (!el.hasAttribute(inner)) return false;
        } else {
          const attrName = inner.slice(0, eqIdx).trim();
          const attrVal = inner.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, "");
          if (String(el.getAttribute(attrName) ?? "") !== attrVal) return false;
        }
      } else if (el.tagName !== tok.toUpperCase()) {
        return false;
      }
    }
    return true;
  }

  function matchesSelector(el, sel) {
    if (!el || !sel) return false;
    return String(sel).split(",").some((part) => matchSingleSelector(el, part));
  }

  function findDescendants(root, sel, out = []) {
    for (const ch of root.children || []) {
      if (matchesSelector(ch, sel)) out.push(ch);
      findDescendants(ch, sel, out);
    }
    return out;
  }

  function parseHtmlInto(parentEl, rawHtml) {
    parentEl.children = [];
    parentEl._ownText = "";
    const clean = String(rawHtml || "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");

    const stack = [parentEl];
    const tokenRe = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(clean)) !== null) {
      if (m[4] !== undefined) {
        const top = stack[stack.length - 1];
        top._ownText = (top._ownText || "") + decodeEntities(m[4]);
        continue;
      }
      const isClose = m[1] === "/";
      const tag = m[2].toLowerCase();
      const attrStr = m[3] || "";
      if (isClose) {
        for (let i = stack.length - 1; i >= 1; i--) {
          if (stack[i].tagName === tag.toUpperCase()) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const el = makeEl("", tag);
      const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        const k = am[1];
        if (k === "/") continue;
        const v = am[2] ?? am[3] ?? am[4] ?? "";
        const dv = decodeEntities(v);
        if (k === "id") {
          el.id = dv;
          byId.set(dv, el);
        } else if (k === "class") {
          el.className = dv;
        } else if (k === "value") {
          el.value = dv;
        } else if (k === "checked") {
          el.checked = true;
        } else if (k === "disabled") {
          el.disabled = true;
        } else if (k === "style") {
          for (const rule of dv.split(";")) {
            const ci = rule.indexOf(":");
            if (ci > 0) {
              const sk = rule.slice(0, ci).trim();
              const sv = rule.slice(ci + 1).trim();
              if (sk) el.style[sk] = sv;
            }
          }
        }
        el.setAttribute(k, dv);
      }
      const curParent = stack[stack.length - 1];
      curParent.appendChild(el);
      if (!attrStr.trim().endsWith("/") && !VOID_TAGS.has(tag)) {
        stack.push(el);
      }
    }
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
      _ownText: "",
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
      set textContent(v) {
        this._ownText = String(v == null ? "" : v);
        this._html = "";
        this.children = [];
      },
      get textContent() {
        return (this._ownText || "") + this.children.map((c) => c.textContent).join("");
      },
      set innerHTML(v) {
        this._html = String(v == null ? "" : v);
        parseHtmlInto(this, this._html);
      },
      get innerHTML() {
        return this._html;
      },
      appendChild(ch) {
        if (ch) {
          if (ch.tagName === "FRAGMENT") {
            for (const sub of ch.children) this.appendChild(sub);
            return ch;
          }
          ch.parentElement = this;
          this.children.push(ch);
          if (ch.id) byId.set(ch.id, ch);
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
        if (k === "id") {
          this.id = String(v);
          byId.set(this.id, this);
        }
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
        return findDescendants(this, sel)[0] || null;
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

  const bodyEl = makeEl("body", "body");
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) {
    parseHtmlInto(bodyEl, bodyMatch[1]);
  }

  const fakeDoc = {
    hidden: false,
    body: bodyEl,
    createElement: (tag) => makeEl("", tag),
    createDocumentFragment: () => makeEl("", "fragment"),
    getElementById: (id) => {
      if (byId.has(id)) return byId.get(id);
      return makeEl(id);
    },
    querySelector: (sel) => findDescendants(bodyEl, sel)[0] || null,
    querySelectorAll: (sel) => findDescendants(bodyEl, sel),
    addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn); },
    removeEventListener: () => {},
  };

  const mockFetch = async (url, init) => {
    const u = String(url);
    fetchCalls.push({ url: u, init });
    let data = { ok: true };
    if (u.includes("/api/status")) data = { ok: true, connected: false, node: null };
    else if (u.includes("/api/nodes")) data = { ok: true, nodes: [] };
    else if (u.includes("/api/map-state")) data = { ok: true, nodes: [], neighbors: {}, traces: {} };
    else if (u.includes("/api/v1/chats")) data = { ok: true, chats: [] };
    else if (u.includes("/api/channels")) data = { ok: true, channels: [{ index: 0, role: 1, name: "LongFast" }] };
    else if (u.includes("/api/radio-config")) data = { ok: true, config: { lora: {}, device: {}, position: {}, user: {}, mqtt: {}, telemetry: {} } };
    return { ok: true, status: 200, json: async () => data };
  };

  const parentWin = {
    mmDistUnit: () => "mi",
    addEventListener: (ev, fn) => { (parentListeners[ev] ||= []).push(fn); },
    removeEventListener: () => {},
    dispatchEvent: (ev) => {
      for (const fn of parentListeners[ev.type] || []) fn(ev);
      return true;
    },
    fetch: mockFetch,
    openMeshMapsView: () => {},
    MeshMapsNative: opts.mockNative || null,
  };

  const fakeWin = {
    innerWidth: 420,
    innerHeight: 800,
    location: { hostname: "127.0.0.1", origin: "http://127.0.0.1:8513", href: "http://127.0.0.1:8513/", protocol: "http:", search: "" },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    document: fakeDoc,
    MeshMapsNative: opts.mockNative || null,
    mmDistUnit: () => "mi",
    addEventListener: (ev, fn) => { (winListeners[ev] ||= []).push(fn); },
    removeEventListener: () => {},
    dispatchEvent: (ev) => {
      for (const fn of winListeners[ev.type] || []) fn(ev);
      return true;
    },
    postMessage: (data) => {
      for (const fn of winListeners.message || []) fn({ data });
    },
    open() {},
    confirm: () => true,
    alert: (msg) => { alertCalls.push(String(msg)); },
    requestAnimationFrame: (fn) => fn(),
    fetch: mockFetch,
  };
  fakeWin.window = fakeWin;
  fakeWin.parent = parentWin;

  const sandbox = {
    ...fakeWin,
    navigator: { userAgent: "Mozilla/5.0", clipboard: { writeText: async () => {} } },
    performance: { now: () => Date.now() },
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
    MutationObserver: class { observe() {} disconnect() {} },
    CustomEvent: class { constructor(type, o) { this.type = type; this.detail = o?.detail; } },
    mmIcon: () => "",
    mmHydrateIcons: () => {},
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
      trackedIntervals.push(t);
      return t;
    },
    clearInterval,
  };

  const scriptMatches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const mainScript = scriptMatches.map((m) => m[1]).sort((a, b) => b.length - a.length)[0];
  assert.ok(mainScript && mainScript.length > 1000, "Expected main inline <script>");

  const ctx = vm.createContext(sandbox);
  vm.runInContext(mainScript, ctx);

  return {
    ctx,
    byId,
    alertCalls,
    cleanup: () => {
      for (const t of trackedIntervals) clearInterval(t);
      for (const t of trackedTimeouts) clearTimeout(t);
    },
  };
}

// ===========================================================================
// R18a: Unbonded BLE pairing & single-tap post-bond auto-heal
// ===========================================================================
test("R18a: Unbonded BLE pairing (65s timeout, Pairing phase, no stopNotifications hang, friendly errors), single-tap post-bond auto-heal & openBluetoothSettings", async () => {
  const stateKey = "__mm_r18a_state";
  const env = installBleMgrNodeEnv(stateKey);
  const { S } = env;

  let mgr = null;
  try {
    const code = await bundleTs(
      path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"),
      buildPairingBleMocks(stateKey)
    );
    const { StandaloneRadioManager, TORADIO_UUID, MESH_SERVICE_UUID, FROMNUM_UUID } = loadCjs(code, "ble-radio-manager.ts");
    mgr = new StandaloneRadioManager();
    mgr.retryScanWarmupMs = 10;
    mgr.postBondSettleMs = 10;
    await mgr.init();

    const addr = "E7:97:8E:46:8B:2A";
    const observedPhases = [];
    mgr.onStateChanged(() => {
      const ph = mgr.getStatusPayload().sync?.phase;
      if (ph) observedPhases.push(ph);
    });

    const resetCallLogs = async () => {
      await mgr.disconnectCurrent(true).catch(() => {});
      mgr.activeAddr = null;
      S.isBondedCalls.length = 0;
      S.connectCalls.length = 0;
      S.disconnectCalls.length = 0;
      S.startNotifyCalls.length = 0;
      S.stopNotifyCalls.length = 0;
      S.writeCalls.length = 0;
      S.readCalls.length = 0;
      S.events.length = 0;
      observedPhases.length = 0;
    };

    // 1. Unbonded pairing cancelled by user -> 65s timeout, Pairing phase, NO stopNotifications, disconnect cleanup, PIN/Pair & Connect error
    await resetCallLogs();
    S.bonded = false;
    let phaseAtStartNotify = "";
    S.onStartNotifications = async () => {
      phaseAtStartNotify = mgr.getStatusPayload().sync?.phase || "";
      throw new Error("Pairing request was cancelled by the user.");
    };
    let err1 = null;
    try {
      await mgr.connectBle(addr, "NewNode_8b2a");
    } catch (e) {
      err1 = e;
    }
    assert.ok(err1, "Unbonded cancelled pairing must reject");
    assert.match(err1.message, /Pair & Connect/, "Error must guide user to tap Pair & Connect");
    assert.match(err1.message, /6-digit PIN/, "Error must mention 6-digit PIN");
    assert.equal(S.startNotifyCalls.length, 1);
    assert.deepEqual(S.startNotifyCalls[0].opts, { timeout: 65000 }, "Unbonded device must pass { timeout: 65000 } to startNotifications");
    assert.equal(S.startNotifyCalls[0].service, MESH_SERVICE_UUID);
    assert.equal(S.startNotifyCalls[0].characteristic, FROMNUM_UUID);
    assert.match(phaseAtStartNotify, /Pairing/i, "syncState.phase must show Pairing while waiting");
    assert.ok(observedPhases.some((p) => /Pairing/i.test(p)), "onStateChanged must emit Pairing in syncState.phase");
    assert.equal(S.stopNotifyCalls.length, 0, "Failed startNotifications must NOT call stopNotifications (avoids 5s hang)");
    assert.ok(S.disconnectCalls.includes(addr), "Failed connectBle must call disconnect to clean up Device map");

    // 2. Unbonded PIN timeout -> friendly timeout error mentioning 6-digit PIN & Pair & Connect
    await resetCallLogs();
    S.bonded = false;
    S.onStartNotifications = async () => {
      throw new Error("Setting notification timeout.");
    };
    await assert.rejects(
      () => mgr.connectBle(addr, "NewNode_8b2a"),
      (e) => /6-digit PIN/.test(e.message) && /Pair & Connect/.test(e.message)
    );
    assert.equal(S.stopNotifyCalls.length, 0);
    assert.ok(S.disconnectCalls.includes(addr));

    // 3. Bonded descriptor failure -> Android Bluetooth Settings bond key mismatch guidance
    await resetCallLogs();
    S.bonded = true;
    S.onStartNotifications = async () => {
      throw new Error("Writing descriptor failed.");
    };
    await assert.rejects(
      () => mgr.connectBle(addr, "Reflashed_8b2a"),
      /Bluetooth bond key mismatch.*forget it in Android Bluetooth Settings/
    );
    assert.equal(S.startNotifyCalls.length, 1);
    assert.deepEqual(S.startNotifyCalls[0].opts, { timeout: 15000 }, "Bonded device must use { timeout: 15000 }");
    assert.equal(S.stopNotifyCalls.length, 0);
    assert.ok(S.disconnectCalls.includes(addr));

    // 4. Single-tap post-bond auto-heal: isBonded false -> flips true during 1st startNotifications reject -> disconnect, reconnect, 15s notify, wantConfig, connected & bonded
    await resetCallLogs();
    S.bonded = false;
    mgr.discoveredRadios.set(addr, {
      address: addr,
      name: "NewNode_8b2a",
      type: "ble",
      rssi: -70,
      state: "available",
      packets: 0,
      cached: false,
      cachedNodes: 0,
      cachedMessages: 0,
      seen_ts: Math.floor(Date.now() / 1000),
      live_now: true,
      bonded: false,
    });
    let notifyAttempt = 0;
    S.onStartNotifications = async () => {
      notifyAttempt += 1;
      if (notifyAttempt === 1) {
        S.bonded = true;
        throw new Error("Setting notification timeout.");
      }
    };
    await mgr.connectBle(addr, "NewNode_8b2a");
    assert.equal(mgr.connected, true, "Single-tap post-bond auto-heal must complete connection");
    assert.equal(S.connectCalls.length, 2, "Must disconnect and reconnect once during post-bond auto-heal");
    assert.ok(S.disconnectCalls.includes(addr), "Must cleanly disconnect before post-bond reconnect");
    assert.equal(S.startNotifyCalls.length, 2);
    assert.deepEqual(S.startNotifyCalls[0].opts, { timeout: 65000 });
    assert.deepEqual(S.startNotifyCalls[1].opts, { timeout: 15000 }, "Post-bond reconnect must pass { timeout: 15000 }");
    assert.ok(
      S.writeCalls.some((w) => w.characteristic === TORADIO_UUID && w.bytes.length >= 2 && w.bytes[0] === 0x18),
      "Post-bond heal must write ToRadio.want_config_id (field 3 varint)"
    );
    assert.deepEqual(
      S.events,
      ["connect", "startNotifications:65000", "disconnect", "connect", "startNotifications:15000", "write"],
      "Single-tap post-bond heal must follow connect -> 65s notify -> disconnect -> reconnect -> 15s notify -> wantConfig"
    );
    assert.equal(mgr.discoveredRadios.get(addr)?.bonded, true, "Discovered radio must be marked bonded: true");
    assert.equal(
      mgr.getStatusPayload().available_radios.find((r) => r.address === addr)?.bonded,
      true,
      "Status payload radio entry must reflect bonded: true"
    );

    // 5. openBluetoothSettings delegates to BleClient.openBluetoothSettings()
    assert.equal(S.openBtSettingsCalls, 0);
    await mgr.openBluetoothSettings();
    assert.equal(S.openBtSettingsCalls, 1, "openBluetoothSettings() must call BleClient.openBluetoothSettings()");
  } finally {
    if (mgr) {
      await mgr.disconnectCurrent(true).catch(() => {});
    }
    env.restore();
  }
});

// ===========================================================================
// R18b: LoRa Region = UNSET (0) decode, manager status/logs, Switcher & Chat UI
// ===========================================================================
test("R18b: LoRa Region = UNSET (0) protobuf decode, BleRadioManager status/logs, mobile-switcher.html & mobile-chat.html UI", async () => {
  const protoCode = await bundleTs(path.join(MOBILE_ROOT, "src", "meshtastic-proto.ts"));
  const proto = loadCjs(protoCode, "meshtastic-proto.ts");

  // 1. Protobuf decode preserves proto3 omitted region=0 alongside explicit fields
  const unsetLoraFromRadio = encodeFromRadioLoraConfig(1, {
    usePreset: true,
    bandwidth: 250,
    spreadFactor: 11,
    hopLimit: 3,
    txEnabled: true,
    txPower: 30,
    sx126xRxBoostedGain: true,
  });
  const snapUnset = proto.decodeRadioConfigSnapshot({ loraBytes: unsetLoraFromRadio });
  assert.strictEqual(snapUnset.lora.region, 0, "Omitted proto3 LoRa region must decode as 0 (UNSET), never undefined");
  assert.strictEqual(snapUnset.lora.txEnabled, true);
  assert.strictEqual(snapUnset.lora.usePreset, true);
  assert.strictEqual(snapUnset.lora.bandwidth, 250);
  assert.strictEqual(snapUnset.lora.spreadFactor, 11);
  assert.strictEqual(snapUnset.lora.hopLimit, 3);
  assert.strictEqual(snapUnset.lora.txPower, 30);
  assert.strictEqual(snapUnset.lora.sx126xRxBoostedGain, true);

  const usLoraFromRadio = encodeFromRadioLoraConfig(2, {
    usePreset: true,
    bandwidth: 250,
    spreadFactor: 11,
    region: 1,
    hopLimit: 3,
    txEnabled: true,
    txPower: 30,
    sx126xRxBoostedGain: true,
  });
  const snapUs = proto.decodeRadioConfigSnapshot({ loraBytes: usLoraFromRadio });
  assert.strictEqual(snapUs.lora.region, 1, "Encoded region=1 must decode as 1 (US)");

  // 2. BleRadioManager ingests UNSET LoRa config + configCompleteId -> status + WARN log; then US region -> clears unset
  const stateKey = "__mm_r18b_state";
  const env = installBleMgrNodeEnv(stateKey);
  env.S.bonded = true;

  let mgr = null;
  try {
    const bleCode = await bundleTs(
      path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"),
      buildPairingBleMocks(stateKey)
    );
    const { StandaloneRadioManager } = loadCjs(bleCode, "ble-radio-manager.ts");
    mgr = new StandaloneRadioManager();
    await mgr.init();
    mgr.activeAddr = "E7:97:8E:46:8B:2A";
    mgr.activeType = "ble";
    mgr.activeName = "NewNode_8b2a";
    mgr.connected = true;

    mgr.handleFromRadioBytes(unsetLoraFromRadio);
    mgr.handleFromRadioBytes(encodeFromRadioConfigComplete(3, 69420));

    const stUnset = mgr.getStatusPayload();
    assert.strictEqual(stUnset.lora_region, 0);
    assert.strictEqual(stUnset.lora_tx_enabled, true);
    assert.strictEqual(stUnset.lora_region_unset, true);
    assert.ok(
      mgr.getLogsSince(0).lines.some((l) => l.text.includes("LoRa Region is UNSET")),
      "Logs must include LoRa Region is UNSET warning on configCompleteId"
    );

    mgr.handleFromRadioBytes(usLoraFromRadio);
    const stSet = mgr.getStatusPayload();
    assert.strictEqual(stSet.lora_region, 1);
    assert.strictEqual(stSet.lora_region_unset, false);
  } finally {
    if (mgr) {
      await mgr.disconnectCurrent(true).catch(() => {});
    }
    env.restore();
  }

  // 3. mobile/static/mobile-switcher.html: NEW · PIN, Pair & Connect, #swRegionCard, inline #swNoticeCard & zero alert()
  const swHtml = fs.readFileSync(SWITCHER_HTML, "utf8");
  let openBtCalled = 0;
  let swStatus = {
    connected: false,
    connecting: false,
    status: "Found 2 radios",
    sync: { active: false },
    lora_region_unset: false,
    available_radios: [
      {
        address: "AA:11:22:33:44:55",
        name: "BrandNew_4455",
        type: "ble",
        state: "available",
        live_now: true,
        os_connected: false,
        bonded: false,
        cached: false,
        rssi: -68,
        cachedNodes: 0,
      },
      {
        address: "BB:11:22:33:44:66",
        name: "Bonded_4466",
        type: "ble",
        state: "available",
        live_now: true,
        os_connected: false,
        bonded: true,
        cached: true,
        rssi: -72,
        cachedNodes: 14,
      },
    ],
  };

  const swNative = {
    getStatus: () => swStatus,
    getLogs: () => ({ seq: 0, lines: [] }),
    getBridgeInfo: async () => ({ tcpRelayEnabled: false }),
    connectBle: async () => {
      throw new Error("Bluetooth pairing cancelled or PIN rejected — wake radio, tap Pair & Connect, and enter the 6-digit PIN (default 123456).");
    },
    openBluetoothSettings: async () => {
      openBtCalled += 1;
    },
  };

  const swVm = createHtmlDomHarness(swHtml, { mockNative: swNative });
  try {
    const radioList = swVm.byId.get("radioList");
    assert.equal(radioList.children.length, 2);
    const unbondedCard = radioList.children[0];
    const bondedCard = radioList.children[1];

    assert.ok(unbondedCard.innerHTML.includes("NEW · PIN"), "Unbonded+uncached live BLE radio must show NEW · PIN badge");
    assert.ok(unbondedCard.innerHTML.includes("Pair &amp; Connect") || unbondedCard.innerHTML.includes("Pair & Connect"), "Unbonded+uncached live BLE radio must show Pair & Connect button");
    assert.ok(!bondedCard.innerHTML.includes("NEW · PIN"), "Bonded+cached BLE radio must NOT show NEW · PIN badge");
    assert.ok(!bondedCard.innerHTML.includes("Pair & Connect"), "Bonded+cached BLE radio must show Connect instead of Pair & Connect");

    // #swRegionCard toggles with lora_region_unset
    const regionCard = swVm.byId.get("swRegionCard");
    assert.equal(regionCard.classList.contains("visible"), false, "#swRegionCard hidden when disconnected");

    swStatus = {
      ...swStatus,
      connected: true,
      lora_region_unset: true,
      lora_region: 0,
      node: { name: "BrandNew_4455", packets: 4 },
    };
    await swVm.ctx.refreshUI();
    assert.equal(regionCard.classList.contains("visible"), true, "#swRegionCard must become visible when lora_region_unset: true");
    assert.equal(swVm.byId.get("swRegionNodeName").textContent, "BrandNew_4455");

    swStatus = { ...swStatus, lora_region_unset: false, lora_region: 1 };
    await swVm.ctx.refreshUI();
    assert.equal(regionCard.classList.contains("visible"), false, "#swRegionCard must hide when lora_region_unset: false");

    // Clicking Pair & Connect triggers inline #swNoticeCard + Bluetooth Settings button with ZERO alert()
    const pairBtn = unbondedCard.querySelector("button[data-conn]");
    assert.ok(pairBtn, "Expected rendered Pair & Connect button element");
    await radioList.onclick({ target: pairBtn });

    const noticeCard = swVm.byId.get("swNoticeCard");
    assert.equal(swVm.alertCalls.length, 0, "Pairing error must NEVER call alert()");
    assert.equal(noticeCard.classList.contains("visible"), true, "#swNoticeCard must be visible on pairing error");
    assert.match(swVm.byId.get("swNoticeText").textContent, /Pair & Connect/);
    assert.equal(swVm.byId.get("swNoticeActions").style.display, "flex", "Bluetooth Settings action row must show for pairing error");

    await swVm.byId.get("btnSwOpenBtSettings").onclick();
    assert.equal(openBtCalled, 1, "Clicking Bluetooth Settings must invoke nat.openBluetoothSettings()");

    swVm.byId.get("btnSwDismissNotice").onclick();
    assert.equal(noticeCard.classList.contains("visible"), false, "Dismiss button must hide #swNoticeCard");
  } finally {
    swVm.cleanup();
  }

  // 4. mobile/static/mobile-chat.html: defaultCfgSnapshot().lora.region === 0, #mcRegionUnsetBanner, ackErr: 5 + Retry
  const chatHtml = fs.readFileSync(CHAT_HTML, "utf8");
  let chatRegionUnset = true;
  let chatConnected = true;
  let chatRegionVal = 0;
  const failedChat = [
    {
      id: 901,
      from: "!11111111",
      fromName: "Local",
      fromShort: "LOC",
      to: "^all",
      channel: 0,
      threadKey: "ch:0",
      text: "Hello RF",
      ts: 1760000100,
      outgoing: true,
      delivery: "nak",
      ackErr: 5,
    },
  ];

  const chatNative = {
    getStatus: () => ({
      connected: chatConnected,
      hydrated: true,
      lora_region: chatRegionVal,
      lora_region_unset: chatRegionUnset,
      node: chatConnected ? { id: "!11111111", num: 0x11111111, name: "NewNode", type: "ble" } : null,
    }),
    getNodes: () => [{ id: "!11111111", num: 0x11111111, name: "NewNode", shortName: "NEW", isLocalActive: true }],
    getChannels: () => [{ index: 0, name: "LongFast" }],
    getChannelDetails: () => [{ index: 0, name: "LongFast", pskBase64: "AQ==" }],
    getConfigSnapshot: () => ({ lora: { region: chatRegionVal, hopLimit: 3 } }),
    getChats: () => failedChat,
    onChange: () => {},
  };

  const chatVm = createHtmlDomHarness(chatHtml, { mockNative: chatNative });
  try {
    const defSnap = chatVm.ctx.defaultCfgSnapshot();
    assert.strictEqual(defSnap.lora.region, 0, "defaultCfgSnapshot().lora.region must default to 0 (UNSET)");

    // Region UNSET -> banner visible, ackErr: 5 shows LoRa Region UNSET (RF off) + Retry button
    chatVm.ctx.render(true);
    const banner = chatVm.byId.get("mcRegionUnsetBanner");
    const paneChat = chatVm.byId.get("paneChat");
    const renderedHtml1 = paneChat.children.map((c) => c.innerHTML).join("\n");
    assert.equal(banner.style.display, "flex", "#mcRegionUnsetBanner must show when lora_region_unset is true");
    assert.ok(renderedHtml1.includes("✕ Failed · LoRa Region UNSET (RF off)"), "ackErr 5 with region unset must render UNSET RF off label");
    assert.ok(renderedHtml1.includes("↻ Retry") && renderedHtml1.includes('data-retry-id="901"'), "Failed message must retain Retry button");

    // Region set (US = 1) -> banner hidden, ackErr: 5 shows No mesh ACK + Retry button
    chatRegionUnset = false;
    chatRegionVal = 1;
    chatVm.ctx.render(true);
    const renderedHtml2 = paneChat.children.map((c) => c.innerHTML).join("\n");
    assert.equal(banner.style.display, "none", "#mcRegionUnsetBanner must hide when region is set");
    assert.ok(renderedHtml2.includes("✕ Failed · No mesh ACK"), "ackErr 5 with region set must render No mesh ACK");
    assert.ok(renderedHtml2.includes("↻ Retry") && renderedHtml2.includes('data-retry-id="901"'), "Failed message must still retain Retry button");

    // Disconnected -> banner stays hidden
    chatConnected = false;
    chatRegionUnset = true;
    chatVm.ctx.render(true);
    assert.equal(banner.style.display, "none", "#mcRegionUnsetBanner must hide when disconnected");
  } finally {
    chatVm.cleanup();
  }
});
