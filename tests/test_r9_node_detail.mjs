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
    name: "mm-r9-mocks",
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
// Minimal wire-level protobuf helpers
// ---------------------------------------------------------------------------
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

function encodeWireFieldString(fieldNo, str) {
  return encodeWireFieldBytes(fieldNo, Buffer.from(str, "utf8"));
}

function encodeWireFieldVarint(fieldNo, val) {
  return [...encodeWireVarint((fieldNo << 3) | 0), ...encodeWireVarint(val >>> 0)];
}

function encodeWireFieldFixed32(fieldNo, val) {
  const u = val >>> 0;
  return [...encodeWireVarint((fieldNo << 3) | 5), u & 0xff, (u >>> 8) & 0xff, (u >>> 16) & 0xff, (u >>> 24) & 0xff];
}

function encodeWireFieldSFixed32(fieldNo, val) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setInt32(0, val | 0, true);
  const b = new Uint8Array(buf);
  return [...encodeWireVarint((fieldNo << 3) | 5), b[0], b[1], b[2], b[3]];
}

function encodeWireFieldFloat32(fieldNo, val) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, val, true);
  const b = new Uint8Array(buf);
  return [...encodeWireVarint((fieldNo << 3) | 5), b[0], b[1], b[2], b[3]];
}

function createRadioMocks() {
  const prefStore = new Map();
  const bleWrites = [];
  const bleReadQueue = [];
  const sweepListeners = {};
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
          globalThis.__mmTestHooks.bleWrites.push(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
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
        set: async ({ key, value }) => { globalThis.__mmTestHooks.prefStore.set(key, value); },
        remove: async ({ key }) => { globalThis.__mmTestHooks.prefStore.delete(key); },
      };
    `,
    "@capacitor/geolocation": `
      exports.Geolocation = { getCurrentPosition: async () => ({ coords: { latitude: 43.15, longitude: -77.61 } }) };
    `,
    "./sweep-plugin": `
      exports.MeshMapsSweep = {
        addListener: async (ev, cb) => { globalThis.__mmTestHooks.sweepListeners[ev] = cb; return { remove: async () => {} }; },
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
  return { mockModules, hooks: { prefStore, bleWrites, bleReadQueue, sweepListeners } };
}

// ---------------------------------------------------------------------------
// Lightweight HTML DOM + VM harness for mobile-chat.html
// ---------------------------------------------------------------------------
function loadMobileChatVm(opts = {}) {
  const html = fs.readFileSync(MOBILE_CHAT_HTML, "utf8");
  const scriptMatches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const mainScript = scriptMatches.map((m) => m[1]).sort((a, b) => b.length - a.length)[0];
  assert.ok(mainScript && mainScript.length > 5000, "Expected main inline <script> in mobile-chat.html");

  const store = new Map(opts.initialStorage || []);
  const byId = new Map();
  const docListeners = {};
  const winListeners = {};
  const parentListeners = {};
  const trackedIntervals = [];
  const trackedTimeouts = [];
  const fetchCalls = [];
  const clipboardWrites = [];
  let unitSetting = opts.initialUnit || "mi";

  const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr", "path", "circle", "rect", "line", "polygon", "polyline", "stop", "use"]);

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
    // Split compound selector tokens like div.mc-node-card[data-x="1"]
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
      } else {
        if (el.tagName !== tok.toUpperCase()) return false;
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
    getElementById: (id) => {
      if (byId.has(id)) return byId.get(id);
      return makeEl(id);
    },
    querySelector: (sel) => findDescendants(bodyEl, sel)[0] || null,
    querySelectorAll: (sel) => findDescendants(bodyEl, sel),
    addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn); },
    removeEventListener: () => {},
  };

  const mockNative = opts.noNative ? null : (opts.mockNative || null);

  const mockFetch = async (url, init) => {
    const u = String(url);
    fetchCalls.push({ url: u, init });
    if (opts.onFetch) {
      const custom = await opts.onFetch(u, init);
      if (custom) return custom;
    }
    let data = { ok: true };
    if (u.includes("/api/status")) data = { ok: true, connected: false, node: null };
    else if (u.includes("/api/nodes")) data = { ok: true, nodes: [] };
    else if (u.includes("/api/map-state")) data = { ok: true, nodes: [], neighbors: {}, traces: {} };
    else if (u.includes("/api/v1/chats")) data = { ok: true, chats: [] };
    else if (u.includes("/api/channels")) data = { ok: true, channels: [{ index: 0, role: 1, name: "LongFast" }] };
    else if (u.includes("/api/radio-config")) data = { ok: true, config: { lora: {}, device: {}, position: {}, user: {}, mqtt: {}, telemetry: {} } };
    else if (u.includes("/api/v1/connectedness")) data = { score: 82, tier: "Strong Mesh" };
    return { ok: true, status: 200, json: async () => data };
  };

  const parentWin = {
    localRadioGps: opts.parentLocalGps || null,
    mmDistUnit: () => unitSetting,
    addEventListener: (ev, fn) => { (parentListeners[ev] ||= []).push(fn); },
    removeEventListener: () => {},
    dispatchEvent: (ev) => {
      for (const fn of parentListeners[ev.type] || []) fn(ev);
      return true;
    },
    fetch: mockFetch,
    openMeshMapsView: opts.onOpenView || (() => {}),
    MeshMapsNative: mockNative,
  };

  const fakeWin = {
    innerWidth: 420,
    innerHeight: 800,
    location: { hostname: "127.0.0.1", origin: "http://127.0.0.1:8513", href: "http://127.0.0.1:8513/mobile-chat.html", protocol: "http:", search: "" },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    document: fakeDoc,
    MeshMapsNative: mockNative,
    mmDistUnit: () => unitSetting,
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
    requestAnimationFrame: (fn) => fn(),
    fetch: mockFetch,
  };
  fakeWin.window = fakeWin;
  fakeWin.parent = opts.distinctParent === false ? fakeWin : parentWin;
  if (fakeWin.parent === fakeWin) {
    fakeWin.localRadioGps = opts.parentLocalGps || null;
  }

  const sandbox = {
    ...fakeWin,
    navigator: {
      userAgent: "Mozilla/5.0",
      clipboard: {
        writeText: async (txt) => { clipboardWrites.push(String(txt)); },
      },
    },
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
    CustomEvent: class { constructor(type, o) { this.type = type; this.detail = o?.detail; } },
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

  function dispatchElEvent(targetEl, type, extra = {}) {
    const ev = {
      type,
      target: targetEl,
      currentTarget: targetEl,
      defaultPrevented: false,
      _stopped: false,
      stopPropagation() { this._stopped = true; },
      preventDefault() { this.defaultPrevented = true; },
      ...extra,
    };
    let cur = targetEl;
    while (cur && !ev._stopped) {
      ev.currentTarget = cur;
      const handler = cur["on" + type];
      if (typeof handler === "function") handler(ev);
      for (const fn of cur.listeners?.[type] || []) {
        if (ev._stopped) break;
        fn(ev);
      }
      cur = cur.parentElement;
    }
    return ev;
  }

  return {
    html,
    ctx,
    win: fakeWin,
    parentWin,
    doc: fakeDoc,
    byId,
    store,
    fetchCalls,
    clipboardWrites,
    winListeners,
    docListeners,
    parentListeners,
    dispatchElEvent,
    setUnit: (u) => {
      unitSetting = u;
      store.set("mm_dist_unit", u);
    },
    cleanup: () => {
      for (const item of trackedIntervals) clearInterval(item.t);
      for (const t of trackedTimeouts) clearTimeout(t);
    },
  };
}

// ===========================================================================
// 1. Protobuf wire tests: public_key, precision_bits, is_ignored, is_key_manually_verified, environment_metrics
// ===========================================================================
test("R9a: meshtastic-proto.ts decodes User.publicKey, Position.precisionBits, NodeInfo.isIgnored/isKeyManuallyVerified, and Telemetry.environmentMetrics (incl. 0.0)", async () => {
  const protoCode = await bundleTs(path.join(MOBILE_ROOT, "src", "meshtastic-proto.ts"));
  const proto = loadCjs(protoCode, "meshtastic-proto.ts");

  const pubKeyBytes = Uint8Array.from({ length: 32 }, (_, i) => (i + 1) & 0xff);
  const pubKeyB64 = Buffer.from(pubKeyBytes).toString("base64");

  const userBytes = [
    ...encodeWireFieldString(1, "!22334455"),
    ...encodeWireFieldString(2, "Relay Alpha"),
    ...encodeWireFieldString(3, "RLYA"),
    ...encodeWireFieldVarint(5, 43), // HELTEC_V3
    ...encodeWireFieldVarint(6, 1),  // is_licensed
    ...encodeWireFieldVarint(7, 2),  // role = ROUTER
    ...encodeWireFieldBytes(8, pubKeyBytes), // public_key
    ...encodeWireFieldVarint(9, 1),  // is_unmessagable
  ];
  const posBytes = [
    ...encodeWireFieldSFixed32(1, 431900000),
    ...encodeWireFieldSFixed32(2, -775700000),
    ...encodeWireFieldVarint(3, 200),
    ...encodeWireFieldVarint(19, 12), // sats_in_view
    ...encodeWireFieldVarint(23, 14), // precision_bits
  ];
  const nodeInfoBytes = [
    ...encodeWireFieldVarint(1, 0x22334455),
    ...encodeWireFieldBytes(2, userBytes),
    ...encodeWireFieldBytes(3, posBytes),
    ...encodeWireFieldFloat32(4, 7.25),
    ...encodeWireFieldVarint(5, 1760000100),
    ...encodeWireFieldVarint(8, 1),  // via_mqtt
    ...encodeWireFieldVarint(9, 1),  // hops_away
    ...encodeWireFieldVarint(10, 1), // is_favorite
    ...encodeWireFieldVarint(11, 1), // is_ignored
    ...encodeWireFieldVarint(12, 1), // is_key_manually_verified
  ];
  const frNode = Uint8Array.from([
    ...encodeWireFieldVarint(1, 1),
    ...encodeWireFieldBytes(4, nodeInfoBytes),
  ]);

  const decNode = proto.decodeFromRadio(frNode);
  assert.ok(decNode.nodeInfo, "decodeFromRadio must decode nodeInfo");
  assert.equal(decNode.nodeInfo.user?.publicKey, pubKeyB64);
  assert.equal(decNode.nodeInfo.user?.isLicensed, true);
  assert.equal(decNode.nodeInfo.user?.isUnmessagable, true);
  assert.equal(decNode.nodeInfo.position?.satsInView, 12);
  assert.equal(decNode.nodeInfo.position?.precisionBits, 14);
  assert.equal(decNode.nodeInfo.isIgnored, true);
  assert.equal(decNode.nodeInfo.isKeyManuallyVerified, true);
  assert.equal(decNode.nodeInfo.isFavorite, true);
  assert.equal(decNode.nodeInfo.viaMqtt, true);

  // Empty public_key must not yield empty publicKey string if omitted/empty
  const userEmptyPk = [
    ...encodeWireFieldString(1, "!33445566"),
    ...encodeWireFieldBytes(8, new Uint8Array(0)),
  ];
  const niEmpty = [...encodeWireFieldVarint(1, 0x33445566), ...encodeWireFieldBytes(2, userEmptyPk)];
  const decEmpty = proto.decodeFromRadio(Uint8Array.from([...encodeWireFieldVarint(1, 2), ...encodeWireFieldBytes(4, niEmpty)]));
  assert.ok(!decEmpty.nodeInfo?.user?.publicKey, "Empty public_key bytes must leave publicKey undefined/empty");

  // EnvironmentMetrics inside Telemetry (field 3) including 0.0 C temperature + rx_rssi
  const envBytes = [
    ...encodeWireFieldFloat32(1, 0.0),    // temperature = 0.0 C
    ...encodeWireFieldFloat32(2, 64.5),   // relative_humidity
    ...encodeWireFieldFloat32(3, 1012.8), // barometric_pressure
    ...encodeWireFieldFloat32(4, 45000),  // gas_resistance
    ...encodeWireFieldFloat32(5, 3.31),   // voltage
    ...encodeWireFieldFloat32(6, 12.5),   // current
    ...encodeWireFieldVarint(7, 38),      // iaq
    ...encodeWireFieldFloat32(9, 410.5),  // lux
    ...encodeWireFieldFloat32(14, 4.2),   // wind_speed
    ...encodeWireFieldVarint(13, 270),    // wind_direction
  ];
  const telBytes = [
    ...encodeWireFieldFixed32(1, 1760000200),
    ...encodeWireFieldBytes(3, envBytes),
  ];
  const dataBytes = [
    ...encodeWireFieldVarint(1, 67), // TELEMETRY_APP
    ...encodeWireFieldBytes(2, telBytes),
  ];
  const pktBytes = [
    ...encodeWireFieldFixed32(1, 0x22334455),
    ...encodeWireFieldFixed32(2, 0xffffffff),
    ...encodeWireFieldBytes(4, dataBytes),
    ...encodeWireFieldFixed32(6, 55001),
    ...encodeWireFieldFixed32(7, 1760000200),
    ...encodeWireFieldFloat32(8, 7.5),
    ...encodeWireFieldVarint(12, -82 | 0), // rx_rssi (int32 varint)
  ];
  const frPkt = Uint8Array.from([
    ...encodeWireFieldVarint(1, 3),
    ...encodeWireFieldBytes(2, pktBytes),
  ]);
  const decPkt = proto.decodeFromRadio(frPkt);
  assert.ok(decPkt.packet, "decodeFromRadio must decode packet");
  assert.equal(decPkt.packet.rxRssi, -82);
  assert.ok(decPkt.packet.environmentMetrics, "decodeFromRadio must decode Telemetry.environmentMetrics");
  assert.equal(decPkt.packet.environmentMetrics.temperature, 0, "0.0 C temperature must be decoded");
  assert.ok(Math.abs(decPkt.packet.environmentMetrics.relativeHumidity - 64.5) < 0.01);
  assert.ok(Math.abs(decPkt.packet.environmentMetrics.barometricPressure - 1012.8) < 0.1);
  assert.equal(decPkt.packet.environmentMetrics.iaq, 38);
  assert.ok(Math.abs(decPkt.packet.environmentMetrics.lux - 410.5) < 0.1);
  assert.ok(Math.abs(decPkt.packet.environmentMetrics.windSpeed - 4.2) < 0.05);
  assert.equal(decPkt.packet.environmentMetrics.windDirection, 270);
});

// ===========================================================================
// 2. StandaloneRadioManager & MeshMapsNative.getMapState() + __mmHandleAndroidBack()
// ===========================================================================
test("R9b: StandaloneRadioManager node enrichment, rxRssi/publicKey preservation, MeshMapsNative.getMapState(), and __mmHandleAndroidBack()", async () => {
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
    const RadioMgrClass = mgrMod.StandaloneRadioManager || mgrMod.BleRadioManager || Object.values(mgrMod).find((v) => typeof v === "function" && v.prototype?.getNodesArray);
    assert.ok(RadioMgrClass, "Expected StandaloneRadioManager export");

    const mgr = new RadioMgrClass();
    mgrRef = mgr;
    await mgr.init();
    mgr.activeAddr = "AA:BB:CC:DD:EE:90";
    mgr.activeType = "ble";
    mgr.connected = true;
    mgr.myNodeNum = 0x11223344;

    const pkBytes = Uint8Array.from({ length: 32 }, (_, i) => (i + 10) & 0xff);
    const pkB64 = Buffer.from(pkBytes).toString("base64");
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Ingest FromRadio.nodeInfo with publicKey, precisionBits, isIgnored=false, isKeyManuallyVerified=true
    const niFr = Uint8Array.from([
      ...encodeWireFieldVarint(1, 10),
      ...encodeWireFieldBytes(4, [
        ...encodeWireFieldVarint(1, 0x22334455),
        ...encodeWireFieldBytes(2, [
          ...encodeWireFieldString(1, "!22334455"),
          ...encodeWireFieldString(2, "Peer Alpha"),
          ...encodeWireFieldString(3, "ALPH"),
          ...encodeWireFieldVarint(5, 43),
          ...encodeWireFieldVarint(6, 1),
          ...encodeWireFieldVarint(7, 2),
          ...encodeWireFieldBytes(8, pkBytes),
          ...encodeWireFieldVarint(9, 1),
        ]),
        ...encodeWireFieldBytes(3, [
          ...encodeWireFieldSFixed32(1, 431900000),
          ...encodeWireFieldSFixed32(2, -775700000),
          ...encodeWireFieldVarint(3, 190),
          ...encodeWireFieldVarint(19, 10),
          ...encodeWireFieldVarint(23, 14),
        ]),
        ...encodeWireFieldVarint(5, nowSec),
        ...encodeWireFieldVarint(12, 1), // is_key_manually_verified
      ]),
    ]);
    mgr.handleFromRadioBytes(niFr);

    // 2. Ingest TELEMETRY_APP environmentMetrics + rx_rssi=-84
    const envPkt = Uint8Array.from([
      ...encodeWireFieldVarint(1, 11),
      ...encodeWireFieldBytes(2, [
        ...encodeWireFieldFixed32(1, 0x22334455),
        ...encodeWireFieldFixed32(2, 0xffffffff),
        ...encodeWireFieldBytes(4, [
          ...encodeWireFieldVarint(1, 67),
          ...encodeWireFieldBytes(2, [
            ...encodeWireFieldFixed32(1, nowSec),
            ...encodeWireFieldBytes(3, [
              ...encodeWireFieldFloat32(1, 0.0),
              ...encodeWireFieldFloat32(2, 55.0),
              ...encodeWireFieldVarint(7, 42),
            ]),
          ]),
        ]),
        ...encodeWireFieldFixed32(6, 61001),
        ...encodeWireFieldFixed32(7, nowSec),
        ...encodeWireFieldFloat32(8, 6.5),
        ...encodeWireFieldVarint(12, -84 | 0),
      ]),
    ]);
    mgr.handleFromRadioBytes(envPkt);

    // 3. Follow-up NODEINFO_APP without publicKey and rx_rssi=0 must preserve publicKey & rssi=-84
    const niAppPkt = Uint8Array.from([
      ...encodeWireFieldVarint(1, 12),
      ...encodeWireFieldBytes(2, [
        ...encodeWireFieldFixed32(1, 0x22334455),
        ...encodeWireFieldFixed32(2, 0xffffffff),
        ...encodeWireFieldBytes(4, [
          ...encodeWireFieldVarint(1, 4), // NODEINFO_APP
          ...encodeWireFieldBytes(2, [
            ...encodeWireFieldString(1, "!22334455"),
            ...encodeWireFieldString(2, "Peer Alpha Updated"),
            ...encodeWireFieldString(3, "ALPH"),
            ...encodeWireFieldVarint(5, 43),
          ]),
        ]),
        ...encodeWireFieldFixed32(6, 61002),
        ...encodeWireFieldFixed32(7, nowSec),
      ]),
    ]);
    mgr.handleFromRadioBytes(niAppPkt);

    // 4. Ingest NEIGHBORINFO_APP and TRACEROUTE_APP
    const nbPkt = Uint8Array.from([
      ...encodeWireFieldVarint(1, 13),
      ...encodeWireFieldBytes(2, [
        ...encodeWireFieldFixed32(1, 0x22334455),
        ...encodeWireFieldFixed32(2, 0xffffffff),
        ...encodeWireFieldBytes(4, [
          ...encodeWireFieldVarint(1, 71),
          ...encodeWireFieldBytes(2, [
            ...encodeWireFieldFixed32(1, 0x22334455),
            ...encodeWireFieldBytes(4, [
              ...encodeWireFieldFixed32(1, 0x11223344),
              ...encodeWireFieldFloat32(2, 7.25),
            ]),
          ]),
        ]),
        ...encodeWireFieldFixed32(6, 61003),
      ]),
    ]);
    mgr.handleFromRadioBytes(nbPkt);

    // 5. runNodeAdmin ignoreNode -> unignoreNode updates nd.isIgnored
    await mgr.runNodeAdmin("ignoreNode", { nodeId: "!22334455", nodeNum: 0x22334455 });
    let nd = mgr.getNodesArray().find((x) => x.id === "!22334455");
    assert.ok(nd);
    assert.equal(nd.isIgnored, true);
    assert.equal(nd.publicKey, pkB64, "Existing publicKey must not be clobbered when omitted in NODEINFO_APP");
    assert.equal(nd.rssi, -84, "Existing rssi=-84 must not be clobbered when rx_rssi=0");
    assert.equal(nd.isLicensed, true);
    assert.equal(nd.isUnmessagable, true);
    assert.equal(nd.isKeyManuallyVerified, true);
    assert.equal(nd.precisionBits, 14);
    assert.equal(nd.satsInView, 10);
    assert.equal(nd.environmentMetrics?.temperature, 0);
    assert.equal(nd.environmentMetrics?.iaq, 42);

    await mgr.runNodeAdmin("unignoreNode", { nodeId: "!22334455", nodeNum: 0x22334455 });
    nd = mgr.getNodesArray().find((x) => x.id === "!22334455");
    assert.equal(nd.isIgnored, false);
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

  // 2B. native-entry.ts MeshMapsNative.getMapState() & __mmHandleAndroidBack()
  const { mockModules: nMods, hooks: nHooks } = createRadioMocks();
  globalThis.__mmTestHooks = nHooks;
  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origSI = globalThis.setInterval;
  const origST = globalThis.setTimeout;
  const origMO = globalThis.MutationObserver;
  const origCE = globalThis.CustomEvent;
  const nIntervals = [];
  const nTimeouts = [];
  globalThis.setInterval = (fn, ms, ...args) => { const t = origSI(fn, ms, ...args); t.unref?.(); nIntervals.push(t); return t; };
  globalThis.setTimeout = (fn, ms, ...args) => { const t = origST(fn, ms, ...args); if ((Number(ms) || 0) >= 250) t.unref?.(); nTimeouts.push(t); return t; };

  const makeCls = (initial = []) => {
    const s = new Set(initial);
    return {
      add: (...c) => c.forEach((x) => s.add(x)),
      remove: (...c) => c.forEach((x) => s.delete(x)),
      toggle: (c, f) => (f === undefined ? (s.has(c) ? (s.delete(c), false) : (s.add(c), true)) : (f ? s.add(c) : s.delete(c), Boolean(f))),
      contains: (c) => s.has(c),
    };
  };
  const modalInChat = { id: "mcNodeDetailModal", classList: makeCls(["mm-modal-backdrop", "open"]), querySelector: () => null };
  let throwOnContentDoc = false;
  const chatFrame = {
    id: "mmFrameChat",
    style: { removeProperty() {} },
    classList: makeCls(["active"]),
    getAttribute: () => "./mobile-chat.html?embed=1",
    setAttribute() {},
    addEventListener() {},
    contentWindow: { postMessage() {} },
    get contentDocument() {
      if (throwOnContentDoc) throw new Error("Cross-origin simulation");
      return {
        querySelectorAll: (sel) => {
          if (sel.includes(".mm-modal-backdrop.open") && modalInChat.classList.contains("open")) {
            return [modalInChat];
          }
          return [];
        },
      };
    },
  };
  const wsEl = { id: "mmWorkspace", classList: makeCls(["active"]) };
  const fakeDocN = {
    hidden: false,
    readyState: "complete",
    body: { classList: makeCls(["mm-ws-fullscreen"]) },
    getElementById: (id) => (id === "mmFrameChat" ? chatFrame : (id === "mmWorkspace" ? wsEl : null)),
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: () => {},
    createElement: () => ({ style: { removeProperty() {} }, classList: makeCls(), setAttribute() {}, getAttribute: () => "" }),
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
    loadCjs(nativeCode, "native-entry.ts");
    await new Promise((r) => origST(r, 30));

    assert.equal(typeof fakeWinN.MeshMapsNative?.getMapState, "function", "MeshMapsNative.getMapState must be exposed");
    fakeWinN.__mmRadioManager.currentProbe = { destId: "!22334455", destNum: 0x22334455, destName: "Peer", started: Date.now() };
    const ms = fakeWinN.MeshMapsNative.getMapState();
    assert.equal(ms.ok, true);
    assert.ok("switch_epoch" in ms);
    assert.ok(Array.isArray(ms.nodes));
    assert.ok(ms.traces && typeof ms.traces === "object");
    assert.ok(ms.nodeNames && typeof ms.nodeNames === "object");
    assert.ok(ms.neighbors && typeof ms.neighbors === "object");
    assert.equal(ms.probing_node_id, "!22334455");

    // Back button closes open modal inside #mmFrameChat first before closing #mmWorkspace
    const handled1 = fakeWinN.__mmHandleAndroidBack();
    assert.equal(handled1, true);
    assert.equal(modalInChat.classList.contains("open"), false, "__mmHandleAndroidBack must close open modal inside #mmFrameChat");
    assert.equal(wsEl.classList.contains("active"), true, "__mmHandleAndroidBack must keep #mmWorkspace active when closing chat modal");

    // Cross-origin error in contentDocument must not throw and falls back to collapsing workspace
    throwOnContentDoc = true;
    const handled2 = fakeWinN.__mmHandleAndroidBack();
    assert.equal(handled2, true);
    assert.equal(wsEl.classList.contains("active"), false, "__mmHandleAndroidBack must collapse #mmWorkspace when no chat modal is open");
  } finally {
    globalThis.window = origWin;
    globalThis.document = origDoc;
    globalThis.setInterval = origSI;
    globalThis.setTimeout = origST;
    globalThis.MutationObserver = origMO;
    globalThis.CustomEvent = origCE;
    for (const t of nIntervals) clearInterval(t);
    for (const t of nTimeouts) clearTimeout(t);
  }
});

// ===========================================================================
// 3. mobile-chat.html (Native mode): Node detail modal, 5 sections, Mi/Km, actions, close triggers
// ===========================================================================
test("R9c: mobile-chat.html (Native) opens #mcNodeDetailModal for local & remote nodes, renders 5 sections, honors Mi/Km, blocks action bubbling, and handles stacking/close", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const cfgKey = Buffer.alloc(32, 0x55).toString("base64");
  const remoteKey = Buffer.alloc(32, 0x77).toString("base64");
  const adminCalls = [];
  const sentChats = [];
  const telemCalls = [];

  const cfgSnap = {
    lora: { hopLimit: 3 },
    security: { publicKey: cfgKey },
    metadata: { hasPKC: true },
    telemetry: { environmentDisplayFahrenheit: false },
  };

  const nodes = [
    {
      id: "!11223344",
      num: 0x11223344,
      name: "Local Solar",
      shortName: "LOC",
      hwModel: "HELTEC_V3",
      role: "CLIENT_BASE",
      isLocalActive: true,
      lat: 43.1500,
      lon: -77.6100,
      alt: 150,
      satsInView: 11,
      precisionBits: 32,
      battery: 94,
      voltage: 4.16,
      extPower: true,
      chUtil: 8.5,
      airUtilTx: 1.25,
      uptimeSeconds: 90061,
      lastHeard: nowSec,
      source: "Meshtastic",
    },
    {
      id: "!22334455",
      num: 0x22334455,
      name: "Hilltop Relay",
      shortName: "HILL",
      hwModel: "T_ECHO",
      role: "ROUTER",
      isLocalActive: false,
      isKing: true,
      isFavorite: true,
      isIgnored: false,
      viaMqtt: true,
      promotedByTrace: true,
      isLicensed: true,
      isUnmessagable: true,
      publicKey: remoteKey,
      isKeyManuallyVerified: true,
      snr: 7.5,
      rssi: -76,
      hopsAway: 1,
      relayNode: 0x44,
      chUtil: 14.2,
      airUtilTx: 2.34,
      lat: 43.1950,
      lon: -77.5600,
      alt: 240,
      satsInView: 9,
      precisionBits: 14,
      battery: 81,
      voltage: 3.98,
      extPower: false,
      solarV: 5.15,
      currentMa: 120.5,
      uptimeSeconds: 7380,
      powerHistory: [
        { ts: (nowSec - 600) * 1000, pct: 80, v: 3.95 }, // ms timestamp + zero Y-range
        { ts: nowSec * 1000, pct: 81, v: 3.95 },
      ],
      environmentMetrics: {
        ts: nowSec,
        temperature: 0.0,
        relativeHumidity: 61.5,
        barometricPressure: 1014.2,
        iaq: 35,
        gasResistance: 22100,
        lux: 310,
        windSpeed: 2.4,
        windDirection: 90,
      },
      lastHeard: nowSec - 180,
      source: "Meshtastic",
    },
  ];

  const mapState = {
    ok: true,
    localGps: { lat: 43.1500, lng: -77.6100 }, // lng alias
    nodeNames: { "!11223344": "LOC", "!22334455": "HILL", "!99887766": "WEST" },
    neighbors: {
      "!22334455": [{ id: "!99887766", snr: 5.5 }],
      "0x99887766": [{ id: 0x22334455, snr: 4.25 }], // inbound numeric/hex normalization check
    },
    traces: {
      "!11223344->!22334455": {
        key: "!11223344->!22334455",
        from: "!11223344",
        to: "!22334455",
        status: "traced",
        hops: 1,
        path: ["!11223344", "!99887766", "!22334455"],
        snrTowards: [6.0, 4.5],
        updated: nowSec - 60,
      },
    },
  };

  let switchedView = "";
  const vmEnv = loadMobileChatVm({
    initialUnit: "mi",
    initialStorage: [["mm_dist_unit", "mi"]],
    onOpenView: (v) => { switchedView = v; },
    mockNative: {
      getStatus: () => ({ connected: true, hydrated: true, node: { name: "Local Solar", shortName: "LOC", id: "!11223344", num: 0x11223344, type: "ble" } }),
      getNodes: () => nodes,
      getMapState: () => mapState,
      getChannels: () => [{ index: 0, name: "LongFast" }],
      getChannelDetails: () => [{ index: 0, role: 1, name: "LongFast", pskBase64: "AQ==" }],
      getConfigSnapshot: () => cfgSnap,
      getChats: () => [],
      sendChat: async (t, c, d) => { sentChats.push({ t, c, d }); return true; },
      requestTelemetry: async (id) => { telemCalls.push(id); return true; },
      runNodeAdmin: async (action, params) => { adminCalls.push({ action, params }); return { ok: true }; },
    },
  });

  try {
    // Switch to Nodes tab
    const nodesTabBtn = vmEnv.doc.querySelector('[data-mc-tab="nodes"]');
    assert.ok(nodesTabBtn, "Nodes tab button must exist");
    vmEnv.dispatchElEvent(nodesTabBtn, "click");

    const nodeList = vmEnv.byId.get("nodeList");
    const cards = nodeList.children.filter((c) => c.classList.contains("mc-node-card"));
    assert.equal(cards.length, 2, "Must render local and remote node cards");

    const localCard = cards.find((c) => c.getAttribute("data-node-detail-id") === "!11223344");
    const remoteCard = cards.find((c) => c.getAttribute("data-node-detail-id") === "!22334455");
    assert.ok(localCard, "Local node card must carry data-node-detail-id");
    assert.ok(remoteCard, "Remote node card must carry data-node-detail-id");
    assert.ok(remoteCard.innerHTML.includes("3m ago"), "Remote node card (<60m) must render 3m ago");
    assert.equal(localCard.getAttribute("role"), "button");
    assert.equal(localCard.getAttribute("tabindex"), "0");
    assert.ok((localCard.getAttribute("aria-label") || "").includes("Local Solar"));

    const modal = vmEnv.byId.get("mcNodeDetailModal");
    const modalBody = vmEnv.byId.get("mcNodeDetailBody");
    const modalFooter = vmEnv.byId.get("mcNodeDetailFooter");
    assert.ok(modal && modalBody && modalFooter, "Node detail modal DOM elements must exist");

    // 1. Clicking local card opens modal with LOCAL TX, 0.00 mi (Local), -- bearing, configSnapshot PKI fallback
    vmEnv.dispatchElEvent(localCard, "click");
    assert.ok(modal.classList.contains("open"), "Clicking local node card must open #mcNodeDetailModal");
    assert.ok(modal.textContent.includes("LOCAL TX") || modalBody.innerHTML.includes("LOCAL TX"));
    assert.ok(modalBody.innerHTML.includes("0.00 mi (Local)"), "Local node in Mi mode must show 0.00 mi (Local)");
    assert.ok(modalBody.innerHTML.includes("PKC Ready") || modalBody.innerHTML.includes(cfgKey.slice(0, 8)), "Local node must fall back to configSnapshot.security.publicKey / hasPKC");
    assert.ok(modalBody.innerHTML.includes("32 bits (Exact)"));

    // Close via close button
    vmEnv.dispatchElEvent(vmEnv.byId.get("btnCloseNodeDetail"), "click");
    assert.equal(modal.classList.contains("open"), false, "#btnCloseNodeDetail must close modal");

    // 2. Existing card action buttons limited to DM + Trace and must NOT open modal
    for (const sel of ["[data-dm]", "[data-tr-node]"]) {
      const btn = remoteCard.querySelector(sel);
      assert.ok(btn, `Expected action button ${sel} on remote card`);
      const ev = vmEnv.dispatchElEvent(btn, "click");
      assert.equal(modal.classList.contains("open"), false, `Clicking ${sel} must NOT open #mcNodeDetailModal`);
      assert.equal(ev._stopped, true, `${sel} must stopPropagation`);
    }
    for (const removedSel of ["[data-tel-node]", "[data-fav-node]", "[data-ign-node]", "[data-rm-node]", ".mc-node-admin-actions"]) {
      assert.equal(remoteCard.querySelector(removedSel), null, `Card should omit ${removedSel} (moved to expanded modal)`);
    }
    // Also verify clicking a non-button child inside .mc-node-actions does NOT open modal
    const actionsDiv = remoteCard.querySelector(".mc-node-actions");
    assert.ok(actionsDiv);
    const dummySpan = vmEnv.doc.createElement("span");
    actionsDiv.appendChild(dummySpan);
    vmEnv.dispatchElEvent(dummySpan, "click");
    assert.equal(modal.classList.contains("open"), false, "Click inside .mc-node-actions must NOT open modal");

    // Switch back to Nodes tab (since [data-dm] switched to messages) and clear #mcTraceModal
    vmEnv.byId.get("mcTraceModal").classList.remove("open");
    vmEnv.dispatchElEvent(nodesTabBtn, "click");
    const remoteCard2 = vmEnv.byId.get("nodeList").children.find((c) => c.getAttribute("data-node-detail-id") === "!22334455");

    // 3. Keyboard Enter on card opens modal; Enter on child button does not
    const dmBtn2 = remoteCard2.querySelector("[data-dm]");
    vmEnv.dispatchElEvent(dmBtn2, "keydown", { key: "Enter" });
    assert.equal(modal.classList.contains("open"), false, "Keydown on child button must not trigger card modal");

    vmEnv.dispatchElEvent(remoteCard2, "keydown", { key: "Enter" });
    assert.equal(modal.classList.contains("open"), true, "Enter on node card must open #mcNodeDetailModal");

    // Verify all 5 metadata sections in Mi mode and moved secondary footer actions
    for (const actSel of ['[data-nd-act="dm"]', '[data-nd-act="trace"]', '[data-nd-act="tel"]', '[data-nd-act="fav"]', '[data-nd-act="ign"]', '[data-nd-act="remove"]']) {
      assert.ok(modalFooter.querySelector(actSel), `Expected ${actSel} in expanded #mcNodeDetailFooter`);
    }
    const bodyHtmlMi = modalBody.innerHTML;
    assert.ok(bodyHtmlMi.includes("!22334455") && bodyHtmlMi.includes(String(0x22334455)));
    assert.ok(bodyHtmlMi.includes("Verified") || bodyHtmlMi.includes("PKC Ready"));
    assert.ok(modalBody.querySelector("[data-nd-copy-key]"), "Expected Copy PKI Key button");
    assert.ok(bodyHtmlMi.includes("+7.5 dB") && bodyHtmlMi.includes("-76 dBm") && bodyHtmlMi.includes("0x44"));
    assert.ok(bodyHtmlMi.includes("WEST"), "Inbound/outbound normalized neighbors must render peer WEST");
    assert.ok(bodyHtmlMi.includes("LOC") && bodyHtmlMi.includes("HILL"), "Traces must render path chain");
    assert.ok(/\d+\.\d{2}\s*mi/.test(bodyHtmlMi), "Expected distance in mi in Mi mode");
    assert.ok(/\d+°\s*[NSEW]{1,2}/.test(bodyHtmlMi), "Expected bearing deg + cardinal");
    assert.ok(bodyHtmlMi.includes(`${Math.round(240 * 3.28084)} ft`), "Expected altitude in ft in Mi mode");
    assert.ok(bodyHtmlMi.includes("9 sats") && bodyHtmlMi.includes("14 bits"));
    assert.ok(bodyHtmlMi.includes("<svg") && !bodyHtmlMi.includes("NaN"), "Power history zero Y-range sparkline must render valid SVG without NaN");
    assert.ok(bodyHtmlMi.includes("0.0") && bodyHtmlMi.includes("°C"), "0.0 C environment temperature must render");

    // 4. Unit toggle Mi -> Km via mm-unit-changed on window.parent updates modal in-place
    vmEnv.setUnit("km");
    for (const fn of vmEnv.parentListeners["mm-unit-changed"] || []) fn({ type: "mm-unit-changed", detail: { unit: "km" } });
    const bodyHtmlKm = modalBody.innerHTML;
    assert.ok(/\d+\.\d{2}\s*km/.test(bodyHtmlKm), "Switching to km must update distance in-place to km");
    assert.ok(bodyHtmlKm.includes("240 m"), "Switching to km must update altitude in-place to 240 m");

    // Also test storage event back to mi and environmentDisplayFahrenheit=true
    cfgSnap.telemetry.environmentDisplayFahrenheit = true;
    vmEnv.setUnit("mi");
    for (const fn of vmEnv.winListeners.storage || []) fn({ key: "mm_dist_unit", newValue: "mi" });
    assert.ok(/\d+\.\d{2}\s*mi/.test(modalBody.innerHTML), "storage event for mm_dist_unit must re-render distance to mi");
    assert.ok(modalBody.innerHTML.includes("32.0") && modalBody.innerHTML.includes("°F"), "environmentDisplayFahrenheit=true must render 0.0 C as 32.0 °F");

    // 5. Modal stacking: Run Traceroute / footer Traceroute closes #mcNodeDetailModal before opening #mcTraceModal
    const footerTrBtn = modalFooter.querySelector("[data-nd-act='trace']") || modalBody.querySelector("[data-nd-run-trace]");
    assert.ok(footerTrBtn, "Expected Traceroute button inside node detail modal");
    vmEnv.dispatchElEvent(footerTrBtn, "click");
    assert.equal(modal.classList.contains("open"), false, "Launching Traceroute from modal must close #mcNodeDetailModal");
    assert.equal(vmEnv.byId.get("mcTraceModal").classList.contains("open"), true, "Launching Traceroute must open #mcTraceModal");

    // Re-open node detail modal while mcTraceModal is open -> Escape must close topmost (#mcTraceModal) first!
    modal.classList.add("open");
    for (const fn of vmEnv.docListeners.keydown || []) fn({ key: "Escape" });
    assert.equal(vmEnv.byId.get("mcTraceModal").classList.contains("open"), false, "Escape must close #mcTraceModal first");
    assert.equal(modal.classList.contains("open"), true, "Escape must leave underlying #mcNodeDetailModal open when closing #mcTraceModal");

    // Next Escape closes #mcNodeDetailModal
    for (const fn of vmEnv.docListeners.keydown || []) fn({ key: "Escape" });
    assert.equal(modal.classList.contains("open"), false, "Second Escape must close #mcNodeDetailModal");

    // Backdrop click closes #mcNodeDetailModal
    vmEnv.dispatchElEvent(remoteCard2, "click");
    assert.equal(modal.classList.contains("open"), true);
    vmEnv.dispatchElEvent(modal, "click"); // ev.target === modal
    assert.equal(modal.classList.contains("open"), false, "Backdrop click must close #mcNodeDetailModal");

    // meshmaps-radio-switched closes #mcNodeDetailModal
    vmEnv.dispatchElEvent(remoteCard2, "click");
    assert.equal(modal.classList.contains("open"), true);
    vmEnv.win.postMessage({ type: "meshmaps-radio-switched", address: "AA:BB:CC:DD:EE:FF" });
    assert.equal(modal.classList.contains("open"), false, "meshmaps-radio-switched must close #mcNodeDetailModal");
  } finally {
    vmEnv.cleanup();
  }
});

// ===========================================================================
// 4. mobile-chat.html (HTTP mode): /api/nodes + /api/map-state & partial/missing/edge-case fields
// ===========================================================================
test("R9d: mobile-chat.html (HTTP) renders node detail from /api/nodes + /api/map-state and handles partial/(0,0)/zero-alt/zero-precision cleanly without NaN or undefined", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const vmEnv = loadMobileChatVm({
    noNative: true,
    initialUnit: "km",
    initialStorage: [["mm_dist_unit", "km"]],
    onFetch: async (u) => {
      if (u.includes("/api/status")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, connected: true, node: { id: "!11223344", num: 0x11223344, name: "HTTP Base", shortName: "HBS", type: "ble" } }) };
      }
      if (u.includes("/api/nodes")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            nodes: [
              { id: "!11223344", num: 0x11223344, name: "HTTP Base", shortName: "HBS", isLocalActive: true, lat: 43.15, lon: -77.61, alt: 140, lastHeard: nowSec },
              {
                id: "!44556677",
                num: 0x44556677,
                name: "Partial Ghost",
                shortName: "GHST",
                lat: null,
                lon: null,
                alt: 0,
                precisionBits: 0,
                satsInView: null,
                publicKey: "",
                snr: null,
                rssi: null,
                hopsAway: null,
                powerHistory: [],
                environmentMetrics: null,
                lastHeard: 0,
              },
              {
                id: "!8899aabb",
                num: 0x8899aabb,
                name: "Rich HTTP Peer",
                shortName: "RICH",
                lat: 43.17,
                lon: -77.58,
                alt: 185,
                satsInView: 8,
                precisionBits: 12,
                publicKey: Buffer.alloc(32, 0x99).toString("base64"),
                isKeyManuallyVerified: true,
                isLicensed: true,
                snr: 4.5,
                rssi: -89,
                hopsAway: 0,
                environmentMetrics: { temperature: 12.3, relativeHumidity: 50.0 },
                lastHeard: nowSec - 120,
              },
            ],
          }),
        };
      }
      if (u.includes("/api/map-state")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            localGps: { lat: 0, lon: 0 }, // (0,0) must be rejected; local node GPS should be used instead
            nodes: [{ id: "!8899aabb", num: 0x8899aabb, lat: 43.17, lon: -77.58, isKing: true }],
            neighbors: { "!8899aabb": [{ id: "!11223344", snr: 4.5 }] },
            traces: {},
            nodeNames: { "!11223344": "HBS", "!8899aabb": "RICH" },
          }),
        };
      }
      return null;
    },
  });

  try {
    await vmEnv.ctx.refreshHttpState({ force: true });
    vmEnv.dispatchElEvent(vmEnv.doc.querySelector('[data-mc-tab="nodes"]'), "click");

    const cards = vmEnv.byId.get("nodeList").children.filter((c) => c.classList.contains("mc-node-card"));
    assert.equal(cards.length, 3);

    // 1. Partial/missing metadata card opens cleanly with no NaN / undefined, alt===0 without GPS -> --, precisionBits===0 -> --
    const ghostCard = cards.find((c) => c.getAttribute("data-node-detail-id") === "!44556677");
    assert.ok(ghostCard);
    vmEnv.dispatchElEvent(ghostCard, "click");
    const modal = vmEnv.byId.get("mcNodeDetailModal");
    const body = vmEnv.byId.get("mcNodeDetailBody");
    assert.equal(modal.classList.contains("open"), true);
    assert.ok(!body.innerHTML.includes("NaN"), "Partial metadata must never render NaN");
    assert.ok(!body.innerHTML.includes("undefined"), "Partial metadata must never render undefined");
    assert.ok(body.innerHTML.includes("No GPS fix"));
    assert.ok(body.innerHTML.includes("No Public Key"));
    assert.ok(body.innerHTML.includes("No neighbor links recorded"));
    assert.ok(body.innerHTML.includes("No environment telemetry"));
    assert.ok(!body.innerHTML.includes("0 m") && !body.innerHTML.includes("0 ft"), "alt===0 without GPS must render -- rather than 0 m / 0 ft");
    assert.ok(!body.innerHTML.includes("0 bits"), "precisionBits===0 must render -- rather than 0 bits");

    // 2. Rich HTTP peer merges /api/nodes + /api/map-state (isKing, neighbors, envMetrics, distance from valid local node even when localGps=(0,0))
    const richCard = cards.find((c) => c.getAttribute("data-node-detail-id") === "!8899aabb");
    assert.ok(richCard);
    vmEnv.dispatchElEvent(richCard, "click");
    assert.ok(body.innerHTML.includes("12.3"), "HTTP mode must render environmentMetrics");
    assert.ok(body.innerHTML.includes("HBS"), "HTTP mode must render neighbor from /api/map-state");
    assert.ok(/\d+\.\d{2}\s*km/.test(body.innerHTML), "HTTP mode must compute distance from valid local node when localGps is (0,0)");
    assert.ok(!body.innerHTML.includes("NaN") && !body.innerHTML.includes("undefined"));
  } finally {
    vmEnv.cleanup();
  }
});

// ===========================================================================
// 5. lastHeard relative formatting: <60m stays s/m, >=60m switches to X.XX hrs ago
// ===========================================================================
test("R9e: mobile-chat.html renders s/m under 60 minutes and switches to decimal hrs ago at >= 60 minutes on both card and detail modal", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const vmEnv = loadMobileChatVm({
    noNative: true,
    onFetch: async (u) => {
      if (u.includes("/api/status")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, connected: true, node: { id: "!11223344", num: 0x11223344, name: "Base", shortName: "BASE", type: "ble" } }) };
      }
      if (u.includes("/api/nodes")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            nodes: [
              { id: "!11223344", num: 0x11223344, name: "Base", shortName: "BASE", isLocalActive: true, lastHeard: nowSec },
              { id: "!00000001", num: 1, name: "Fresh", shortName: "FRSH", lastHeard: nowSec - 25 },
              { id: "!00000002", num: 2, name: "FiftyNine", shortName: "59M", lastHeard: nowSec - 3590 },
              { id: "!00000003", num: 3, name: "OneHour", shortName: "1H", lastHeard: nowSec - 3600 },
              { id: "!00000004", num: 4, name: "HourQuarter", shortName: "125H", lastHeard: nowSec - 4500 },
              { id: "!00000005", num: 5, name: "FourFiveSix", shortName: "456H", lastHeard: nowSec - 16416 },
              { id: "!00000006", num: 6, name: "NeverNode", shortName: "NEVR", lastHeard: 0 },
            ],
          }),
        };
      }
      if (u.includes("/api/map-state")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, nodes: [], neighbors: {}, traces: {}, nodeNames: {} }) };
      }
      return null;
    },
  });

  try {
    await vmEnv.ctx.refreshHttpState({ force: true });
    vmEnv.dispatchElEvent(vmEnv.doc.querySelector('[data-mc-tab="nodes"]'), "click");
    const cards = vmEnv.byId.get("nodeList").children.filter((c) => c.classList.contains("mc-node-card"));
    const body = vmEnv.byId.get("mcNodeDetailBody");

    const cases = [
      { id: "!00000001", cardRe: /\b(2[456])s ago\b/, modalRe: /\b(2[456])s ago\b/ },
      { id: "!00000002", cardRe: /\b59m ago\b/, modalRe: /\b59m ago\b/ },
      { id: "!00000003", cardRe: /\b1\.0[01] hrs ago\b/, modalRe: /\b1\.0[01] hrs ago\b/ },
      { id: "!00000004", cardRe: /\b1\.25 hrs ago\b/, modalRe: /\b1\.25 hrs ago\b/ },
      { id: "!00000005", cardRe: /\b4\.56 hrs ago\b/, modalRe: /\b4\.56 hrs ago\b/ },
      { id: "!00000006", cardRe: /\bnever\b/, modalRe: /\bNever\b/ },
    ];

    for (const c of cases) {
      const card = cards.find((el) => el.getAttribute("data-node-detail-id") === c.id);
      assert.ok(card, `Expected node card for ${c.id}`);
      assert.match(card.innerHTML, c.cardRe, `Card ${c.id} expected ${c.cardRe}`);
      vmEnv.dispatchElEvent(card, "click");
      assert.match(body.innerHTML, c.modalRe, `Modal ${c.id} expected ${c.modalRe}`);
    }
  } finally {
    vmEnv.cleanup();
  }
});

// ===========================================================================
// 6. Power history sparkline respects mm_pwr_solar_<id> override
// ===========================================================================
test("R9f: mobile-chat.html power sparkline turns blue (#38bdf8) when mm_pwr_solar_<id> is switched to battery even with extPower/solarV", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const testNodes = [
    {
      id: "!15bd0c0b",
      num: 0x15bd0c0b,
      name: "Prymz Base",
      shortName: "BASE",
      isLocalActive: false,
      battery: 100,
      voltage: 4.165,
      extPower: true,
      solarV: 5.15,
      lastHeard: nowSec - 30,
      powerHistory: [
        { ts: nowSec - 3600, pct: 100, v: 4.18, extPower: true },
        { ts: nowSec, pct: 100, v: 4.165, extPower: true },
      ],
    },
    {
      id: "!76bf3cf0",
      num: 0x76bf3cf0,
      name: "Prymz Node",
      shortName: "HAND",
      isLocalActive: true,
      battery: 75,
      voltage: 3.943,
      extPower: true,
      lastHeard: nowSec,
      powerHistory: [
        { ts: nowSec - 3600, pct: 76, v: 3.95, extPower: false },
        { ts: nowSec, pct: 75, v: 3.943, extPower: true },
      ],
    },
  ];
  const vmEnv = loadMobileChatVm({
    mockNative: {
      getStatus: () => ({ connected: true, hydrated: true, node: { id: "!76bf3cf0", num: 0x76bf3cf0, name: "Prymz Node", shortName: "HAND", type: "ble" } }),
      getNodes: () => testNodes,
      getMapState: () => ({ ok: true, nodes: testNodes, neighbors: {}, traces: {} }),
      getChannels: () => [{ index: 0, name: "LongFast" }],
      getChannelDetails: () => [{ index: 0, role: 1, name: "LongFast", pskBase64: "AQ==" }],
      getConfigSnapshot: () => ({}),
      getChats: () => [],
    },
  });

  try {
    vmEnv.dispatchElEvent(vmEnv.doc.querySelector('[data-mc-tab="nodes"]'), "click");
    const cards = vmEnv.byId.get("nodeList").children.filter((c) => c.classList.contains("mc-node-card"));
    const body = vmEnv.byId.get("mcNodeDetailBody");

    const baseCard = cards.find((c) => c.getAttribute("data-node-detail-id") === "!15bd0c0b");
    assert.ok(baseCard);
    vmEnv.dispatchElEvent(baseCard, "click");
    assert.ok(body.innerHTML.includes('stroke="#fbbf24"'), "Default extPower/solarV node sparkline should be amber #fbbf24");

    // Simulate switching Solar -> Battery in parent map UI
    vmEnv.store.set("mm_pwr_solar_!15bd0c0b", "0");
    for (const fn of vmEnv.parentListeners["mm-power-mode-changed"] || []) {
      fn({ type: "mm-power-mode-changed", detail: { id: "!15bd0c0b", isSolar: false } });
    }
    assert.ok(body.innerHTML.includes('stroke="#38bdf8"'), "Battery override ('0') must render sparkline in blue #38bdf8");
    assert.ok(!body.innerHTML.includes('stroke="#fbbf24"'));

    // Simulate switching Battery -> Solar via storage event
    vmEnv.store.set("mm_pwr_solar_!15bd0c0b", "1");
    for (const fn of vmEnv.winListeners.storage || []) {
      fn({ key: "mm_pwr_solar_!15bd0c0b", newValue: "1" });
    }
    assert.ok(body.innerHTML.includes('stroke="#fbbf24"'), "Solar override ('1') must restore sparkline to amber #fbbf24");

    // Check handheld node (!76bf3cf0) with extPower=true and Battery override
    vmEnv.store.set("mm_pwr_solar_!76bf3cf0", "0");
    const handCard = cards.find((c) => c.getAttribute("data-node-detail-id") === "!76bf3cf0");
    assert.ok(handCard);
    vmEnv.dispatchElEvent(handCard, "click");
    assert.ok(body.innerHTML.includes('stroke="#38bdf8"'), "Handheld node with Battery override ('0') must render sparkline in blue #38bdf8");
  } finally {
    vmEnv.cleanup();
  }
});
