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
      for (const [spec, code] of Object.entries(mockModules)) {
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

function createSpecCompliantDom() {
  const observers = new Set();
  let pendingRecords = [];
  let scheduled = false;

  function emitMutation(rec) {
    for (const obs of observers) {
      if (obs.observing && obs.opts?.subtree) {
        obs.queue.push(rec);
      }
    }
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        for (const obs of observers) {
          if (obs.queue.length > 0) {
            const batch = obs.queue.splice(0, obs.queue.length);
            obs.cb(batch, obs);
          }
        }
      });
    }
  }

  class MiniElement {
    constructor(tagName, id = "") {
      this.tagName = tagName.toUpperCase();
      this.id = id;
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.dataset = {};
      this.style = {};
      this.listeners = {};
      this.disabled = false;
      this.checked = false;
      this._textContent = "";
      this.textAssignCount = 0;
      this.classChangeCount = 0;
      const clsSet = new Set();
      const self = this;
      this.classList = {
        add(...cs) {
          for (const c of cs) {
            if (!clsSet.has(c)) { clsSet.add(c); self.classChangeCount++; }
          }
        },
        remove(...cs) {
          for (const c of cs) {
            if (clsSet.has(c)) { clsSet.delete(c); self.classChangeCount++; }
          }
        },
        toggle(c, force) {
          const has = clsSet.has(c);
          const want = force === undefined ? !has : Boolean(force);
          if (want !== has) {
            if (want) clsSet.add(c); else clsSet.delete(c);
            self.classChangeCount++;
          }
          return want;
        },
        contains(c) { return clsSet.has(c); },
      };
    }

    set className(v) {
      this.classList.remove(...Array.from(this.attributes.get("class")?.split(/\s+/) || []));
      this.attributes.set("class", String(v));
      for (const c of String(v).split(/\s+/).filter(Boolean)) this.classList.add(c);
    }
    get className() {
      return this.attributes.get("class") || "";
    }

    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "id") this.id = String(v);
      if (k === "class") this.className = String(v);
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    hasAttribute(k) {
      return this.attributes.has(k);
    }

    // Per DOM spec: assigning Element.textContent replaces child Text nodes (childList mutation!),
    // even when assigning the identical string!
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this.textAssignCount += 1;
      this._textContent = String(v ?? "");
      this.children = [];
      emitMutation({ type: "childList", target: this });
    }

    set innerHTML(v) {
      this._innerHTML = String(v);
      // Materialize lightweight child stubs for id="..." attributes so getElementById works
      for (const m of this._innerHTML.matchAll(/<([a-z0-9-]+)\b[^>]*\bid=["']([^"']+)["']/gi)) {
        const tag = m[1];
        const cid = m[2];
        if (!this.children.some((c) => c.id === cid)) {
          const ch = new MiniElement(tag, cid);
          ch.parentNode = this;
          this.children.push(ch);
        }
      }
      emitMutation({ type: "childList", target: this });
    }
    get innerHTML() {
      return this._innerHTML || "";
    }

    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      emitMutation({ type: "childList", target: this, addedNodes: [child] });
      return child;
    }
    insertBefore(child) {
      return this.appendChild(child);
    }
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
      }
      emitMutation({ type: "childList", target: this.parentNode || this });
    }
    addEventListener(ev, fn) {
      (this.listeners[ev] ||= []).push(fn);
    }
    dispatchEvent() { return true; }

    _matchesSimple(sel) {
      if (sel.startsWith("#")) return this.id === sel.slice(1);
      if (sel.startsWith(".")) return this.classList.contains(sel.slice(1)) || this.className.split(/\s+/).includes(sel.slice(1));
      if (sel === "[data-node-id]") return this.hasAttribute("data-node-id");
      if (sel === "[data-mm-ico], svg") return this.hasAttribute("data-mm-ico") || this.tagName === "SVG";
      if (sel === "span:last-child") return this.tagName === "SPAN";
      if (sel === 'meta[name="viewport"]') return this.tagName === "META" && this.getAttribute("name") === "viewport";
      return this.tagName.toLowerCase() === sel.toLowerCase();
    }

    querySelectorAll(sel) {
      const out = [];
      const visit = (node) => {
        for (const ch of node.children) {
          if (ch._matchesSimple(sel)) out.push(ch);
          visit(ch);
        }
      };
      visit(this);
      return out;
    }
    querySelector(sel) {
      if (sel === "span:last-child") {
        const spans = this.children.filter((c) => c.tagName === "SPAN");
        return spans[spans.length - 1] || null;
      }
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  const head = new MiniElement("head");
  const body = new MiniElement("body");
  const root = new MiniElement("html");
  root.appendChild(head);
  root.appendChild(body);

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.observing = false;
      this.opts = null;
      this.queue = [];
      this.callCount = 0;
      const origCb = cb;
      this.cb = (recs, obs) => {
        this.callCount += 1;
        return origCb(recs, obs);
      };
      observers.add(this);
    }
    observe(target, opts) {
      this.observing = true;
      this.target = target;
      this.opts = opts;
    }
    disconnect() {
      this.observing = false;
    }
  }

  const doc = {
    head,
    body,
    documentElement: root,
    hidden: false,
    readyState: "complete",
    createElement: (tag) => new MiniElement(tag),
    getElementById: (id) => root.querySelector(`#${id}`),
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    addEventListener: () => {},
  };

  return { doc, body, head, MiniElement, MockMutationObserver, observers };
}

test("R2a: foldable-ux popObserver & updateViewshedBtnUi are idempotent (zero DOM mutation loop on node click)", async () => {
  const cjsCode = await bundleTs(path.join(MOBILE_ROOT, "src", "foldable-ux.ts"));
  const { doc, body, MiniElement, MockMutationObserver, observers } = createSpecCompliantDom();

  let currentFocus = "";
  const win = {
    document: doc,
    innerWidth: 800,
    innerHeight: 900,
    location: { href: "http://localhost/" },
    addEventListener: () => {},
    dispatchEvent: () => true,
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    MeshMapsNative: {
      getRfFocusNode: () => currentFocus,
      setRfFocusNode: async (id) => { currentFocus = id || ""; },
      getStatus: () => ({ connected: true, node: { name: "TestRadio" } }),
      getNodes: () => [],
      getAppLogText: () => "",
      getOfflineCacheStats: async () => ({ pmtilesCount: 0, demCount: 0, pmtilesBytes: 0, demBytes: 0 }),
    },
  };
  win.window = win;

  const trackedTimers = [];
  const safeSetInterval = (cb, ms, ...args) => {
    const t = setInterval(cb, ms, ...args);
    t.unref?.();
    trackedTimers.push({ kind: "interval", id: t });
    return t;
  };
  const safeSetTimeout = (cb, ms, ...args) => {
    const t = setTimeout(cb, ms, ...args);
    t.unref?.();
    trackedTimers.push({ kind: "timeout", id: t });
    return t;
  };

  const mod = { exports: {} };
  const fn = new Function(
    "exports",
    "module",
    "require",
    "window",
    "document",
    "MutationObserver",
    "ResizeObserver",
    "Event",
    "CustomEvent",
    "navigator",
    "localStorage",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "setInterval",
    "setTimeout",
    cjsCode
  );
  fn(
    mod.exports,
    mod,
    require,
    win,
    doc,
    MockMutationObserver,
    class MockResizeObserver { observe() {} unobserve() {} disconnect() {} },
    class MockEvent { constructor(t) { this.type = t; } },
    class MockCustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    { userAgent: "Android" },
    { getItem: () => null, setItem: () => {} },
    (cb) => safeSetTimeout(cb, 0),
    (id) => clearTimeout(id),
    safeSetInterval,
    safeSetTimeout
  );

  try {
    mod.exports.installFoldableMobileUX();

    // Construct .nomad-pop exactly like ui/index.html buildNodeDropdownCard()
    const pop = new MiniElement("div");
    pop.className = "nomad-pop";
    const card = new MiniElement("div");
    card.setAttribute("data-node-id", "!12345678");
    const grid = new MiniElement("div");
    grid.className = "nd-action-grid";
    const vsBtn = new MiniElement("button");
    vsBtn.className = "nd-act-btn b-viewshed";
    vsBtn.setAttribute("data-vs-id", "!12345678");
    const svg = new MiniElement("svg");
    const lbl = new MiniElement("span");
    lbl._textContent = "VS Node"; // Already has "VS Node", not focused
    vsBtn.appendChild(svg);
    vsBtn.appendChild(lbl);
    grid.appendChild(vsBtn);
    card.appendChild(grid);
    pop.appendChild(card);

    // Reset setup-time counters before attaching to document.body
    vsBtn.classChangeCount = 0;
    lbl.textAssignCount = 0;

    // Append .nomad-pop to document.body and flush microtasks
    body.appendChild(pop);
    for (let tick = 0; tick < 30; tick++) {
      await new Promise((r) => queueMicrotask(r));
    }

    const totalObserverCalls = Array.from(observers).reduce((acc, o) => acc + o.callCount, 0);
    assert.ok(totalObserverCalls <= 3, `Expected MutationObserver to settle immediately (<=3 calls), saw ${totalObserverCalls} calls (infinite loop bug!)`);
    assert.equal(lbl.textAssignCount, 0, `Expected zero redundant lbl.textContent assignments when already "VS Node", got ${lbl.textAssignCount}`);
    assert.equal(vsBtn.classChangeCount, 0, "Expected zero redundant .active class toggles");

    // Now flip focus to true and trigger a benign DOM mutation -> should update ONCE and settle
    currentFocus = "!12345678";
    const ping = new MiniElement("span");
    pop.appendChild(ping);
    for (let tick = 0; tick < 30; tick++) {
      await new Promise((r) => queueMicrotask(r));
    }
    assert.equal(lbl.textContent, "Full Mesh", "Focused node should update label to Full Mesh");
    assert.equal(lbl.textAssignCount, 1, `Expected exactly 1 textContent update on focus change, got ${lbl.textAssignCount}`);
    assert.equal(vsBtn.classList.contains("active"), true, "Focused button should have .active class");
  } finally {
    for (const t of trackedTimers) {
      if (t.kind === "interval") clearInterval(t.id);
      else clearTimeout(t.id);
    }
  }
});

test("R2b: ble-radio-manager immediate chat persist, :4403 TCP relay tee, auto history sync guard, BLE drain follow-up, and chUtil/airUtilTx", async () => {
  const prefHistory = [];
  const prefStore = new Map();
  const bleReads = [];
  const bleWrites = [];
  const webPushCalls = [];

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
        write: async (addr, svc, ch, dv) => {
          globalThis.__mmTestHooks.bleWrites.push(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
        },
        read: async () => {
          const next = globalThis.__mmTestHooks.bleReadQueue.shift();
          globalThis.__mmTestHooks.bleReads.push(next ? next.byteLength : 0);
          return next ? new DataView(next.buffer, next.byteOffset, next.byteLength) : new DataView(new ArrayBuffer(0));
        },
      };
    `,
    "@capacitor/preferences": `
      exports.Preferences = {
        get: async ({ key }) => ({ value: globalThis.__mmTestHooks.prefStore.get(key) ?? null }),
        set: async ({ key, value }) => {
          globalThis.__mmTestHooks.prefStore.set(key, value);
          globalThis.__mmTestHooks.prefHistory.push({ key, value, ts: Date.now() });
        },
        remove: async ({ key }) => { globalThis.__mmTestHooks.prefStore.delete(key); },
      };
    `,
    "@capacitor/geolocation": `
      exports.Geolocation = { getCurrentPosition: async () => ({ coords: { latitude: 43.1, longitude: -77.6 } }) };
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
        tcpWrite: async () => ({ ok: true }),
        tcpDisconnect: async () => ({ ok: true }),
        pushTcpFromRadio: async (args) => {
          globalThis.__mmTestHooks.webPushCalls.push(args);
          return { ok: true };
        },
        ackTcpToRadio: async (args) => {
          globalThis.__mmTestHooks.webAckCalls.push(args);
          return { ok: true };
        },
        resetTcpClients: async () => ({ ok: true }),
        getBridgeInfo: async () => ({ ok: true, tcpRelayEnabled: false }),
        setTcpRelay: async () => ({ ok: true, tcpRelayEnabled: false }),
        shareCsv: async () => ({ ok: true }),
      };
    `,
  };

  const bleReadQueue = [];
  const sweepListeners = {};
  const webAckCalls = [];
  globalThis.__mmTestHooks = { prefHistory, prefStore, bleReads, bleWrites, bleReadQueue, webPushCalls, webAckCalls, sweepListeners };

  const protoCode = await bundleTs(path.join(MOBILE_ROOT, "src", "meshtastic-proto.ts"));
  const mgrCode = await bundleTs(path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), mockModules);

  // Minimal DOM/window shims needed by BleRadioManager
  const fakeDoc = { hidden: false, getElementById: () => null, querySelectorAll: () => [] };
  const fakeWin = { document: fakeDoc, location: { href: "http://localhost/", origin: "http://localhost" } };
  globalThis.document = fakeDoc;
  globalThis.window = fakeWin;

  const trackedIntervals = [];
  const origSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms, ...args) => {
    const t = origSetInterval(fn, ms, ...args);
    t.unref?.();
    trackedIntervals.push(t);
    return t;
  };

  try {
    const loadCjs = (code) => {
      const m = { exports: {} };
      const fn = new Function("exports", "module", "require", "__filename", "__dirname", code);
      fn(m.exports, m, require, path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), path.join(MOBILE_ROOT, "src"));
      return m.exports;
    };

    const proto = loadCjs(protoCode);
    const mgrMod = loadCjs(mgrCode);
    const RadioMgrClass = mgrMod.BleRadioManager || Object.values(mgrMod).find((v) => typeof v === "function" && v.prototype?.sendChatMessage);
    const mgr = mgrMod.radioManager || new RadioMgrClass();

    // Set up connected state for deterministic offline tests
    const radioAddr = "44:B1:76:BF:3C:F1";
    const myNum = 0x11111111;
    const peerNum = 0x22222222;
    await mgr.init();
    mgr.activeAddr = radioAddr;
    mgr.activeType = "ble";
    mgr.activeName = "M5_3CF1";
    mgr.connected = true;
    mgr.myNodeNum = myNum;

    // Register an active :4403 TCP App Relay client via the real tcpToRadio listener so tee on sendChatMessage can be verified
    const wantCfgBytes = proto.encodeToRadioWantConfig(100);
    await sweepListeners.tcpToRadio({
      reqId: 1,
      cid: "tcp4403_1",
      dataBase64: Buffer.from(wantCfgBytes).toString("base64"),
    });
    assert.ok(
      webAckCalls.some((c) => c.cid === "tcp4403_1" && Array.isArray(c.framesBase64) && c.framesBase64.length > 0),
      "tcpToRadio wantConfigId must ack with cached FromRadio burst via ackTcpToRadio"
    );

  // 1. Incoming TEXT_MESSAGE_APP must persist mm_chats_<sk> IMMEDIATELY (not waiting 1500ms)
  prefHistory.length = 0;
  const chatPkt = proto.encodeFromRadioChatPacket(10, {
    id: 990011,
    fromNum: peerNum,
    toNum: 0xffffffff,
    channel: 0,
    text: "Immediate persist check",
    ts: Math.floor(Date.now() / 1000),
  });
  mgr.handleFromRadioBytes(chatPkt);
  await new Promise((r) => setTimeout(r, 30)); // << 1500ms debounce!

  const chatPrefWrites = prefHistory.filter((p) => p.key.startsWith("mm_chats_"));
  assert.ok(chatPrefWrites.length >= 1, "Incoming chat must persist mm_chats_<sk> immediately (< 50ms), without relying on 1500ms timer");
  const savedMsgs = JSON.parse(chatPrefWrites[chatPrefWrites.length - 1].value);
  assert.ok(savedMsgs.some((m) => m.text === "Immediate persist check"), "Saved chat store must contain the received message");

  // 2. sendChatMessage must persist immediately AND tee to active :4403 TCP App Relay clients
  prefHistory.length = 0;
  webPushCalls.length = 0;
  const sentOk = await mgr.sendChatMessage("Outbound test msg", 0, "^all");
  assert.equal(sentOk, true);
  await new Promise((r) => setTimeout(r, 30));

  const sendChatWrites = prefHistory.filter((p) => p.key.startsWith("mm_chats_"));
  assert.ok(sendChatWrites.length >= 1, "sendChatMessage must persist mm_chats_<sk> immediately");
  assert.ok(
    webPushCalls.some((c) => c.cid === "tcp4403_1" && Array.isArray(c.framesBase64) && c.framesBase64.length > 0),
    "sendChatMessage must tee outgoing packet to active :4403 TCP relay clients via pushTcpFromRadio"
  );

  // 3. chUtil and airUtilTx must be recorded in powerHistory via TELEMETRY_APP DeviceMetrics packet
  const encodeVarint = (v) => {
    const out = [];
    let n = v >>> 0;
    while (n >= 0x80) { out.push((n & 0x7f) | 0x80); n >>>= 7; }
    out.push(n);
    return out;
  };
  const encodeF32 = (f) => {
    const buf = new ArrayBuffer(4);
    new DataView(buf).setFloat32(0, f, true);
    return Array.from(new Uint8Array(buf));
  };
  const encodeU32Fixed = (u) => {
    const buf = new ArrayBuffer(4);
    new DataView(buf).setUint32(0, u >>> 0, true);
    return Array.from(new Uint8Array(buf));
  };
  const lenField = (tagByte, bytes) => [tagByte, ...encodeVarint(bytes.length), ...bytes];

  const dmBytes = [
    0x08, ...encodeVarint(100),
    0x15, ...encodeF32(4.165),
    0x1d, ...encodeF32(18.5),
    0x25, ...encodeF32(3.4),
  ];
  const telBytes = [
    0x0d, ...encodeU32Fixed(Math.floor(Date.now() / 1000)),
    ...lenField(0x12, dmBytes),
  ];
  const dataBytes = [
    0x08, ...encodeVarint(67), // PORTNUM.TELEMETRY_APP
    ...lenField(0x12, telBytes),
  ];
  const mpBytes = [
    0x0d, ...encodeU32Fixed(peerNum),
    0x15, ...encodeU32Fixed(0xffffffff),
    ...lenField(0x22, dataBytes),
    0x35, ...encodeU32Fixed(881122),
    0x3d, ...encodeU32Fixed(Math.floor(Date.now() / 1000)),
  ];
  const telFromRadio = Uint8Array.from([
    0x08, ...encodeVarint(21),
    ...lenField(0x12, mpBytes),
  ]);
  mgr.handleFromRadioBytes(telFromRadio);
  const nodesArr = mgr.getNodesArray();
  const peerNode = nodesArr.find((n) => n.num === peerNum);
  assert.ok(peerNode, "Peer node should exist in getNodesArray()");
  assert.ok(Array.isArray(peerNode.powerHistory) && peerNode.powerHistory.length >= 1, "powerHistory must be populated");
  const lastSample = peerNode.powerHistory[peerNode.powerHistory.length - 1];
  assert.equal(lastSample.chUtil, 18.5, "powerHistory sample must persist chUtil");
  assert.equal(lastSample.airUtilTx, 3.4, "powerHistory sample must persist airUtilTx");

  // 4. scheduleAutoHistorySync safety guard: merges local saved caches ONLY and NEVER transmits unsolicited S&F broadcasts over RF
  bleWrites.length = 0;
  mgr.rawCfg.modules.clear(); // local S&F disabled/absent!
  assert.ok(mgr.chatMessages.length > 0, "chatMessages is non-empty");
  const origSetTimeout = globalThis.setTimeout;
  const scheduledCallbacks = [];
  globalThis.setTimeout = (fn, delay, ...args) => {
    scheduledCallbacks.push({ fn, delay });
    return origSetTimeout(() => {}, 0);
  };
  try {
    mgr.lastAutoHistoryAtByAddr?.clear?.();
    mgr.autoHistoryGen = 0;
    mgr.connGen = 7;
    mgr.scheduleAutoHistorySync(7);
    const histTimer = scheduledCallbacks.find((t) => t.delay >= 1000 && t.delay <= 10000);
    assert.ok(histTimer, "scheduleAutoHistorySync must schedule local history merge timer");
    await histTimer.fn();
    await new Promise((r) => origSetTimeout(r, 10));
    assert.equal(bleWrites.length, 0, "scheduleAutoHistorySync must NEVER transmit unsolicited STORE_FORWARD_APP packets over RF");
    const firstMergeTs = mgr.lastAutoHistoryAtByAddr.get(mgr.activeAddr);
    assert.ok(firstMergeTs > 0, "scheduleAutoHistorySync must record per-radio merge timestamp");

    // Repeat immediately with new connGen -> 60s cooldown must skip duplicate auto-merge
    mgr.connGen = 8;
    scheduledCallbacks.length = 0;
    mgr.scheduleAutoHistorySync(8);
    for (const t of scheduledCallbacks) {
      await t.fn();
    }
    await new Promise((r) => origSetTimeout(r, 10));
    assert.equal(bleWrites.length, 0, "Repeated connect must transmit 0 unsolicited S&F packets");
    assert.equal(mgr.lastAutoHistoryAtByAddr.get(mgr.activeAddr), firstMergeTs, "Auto history merge must respect 60s per-radio cooldown");
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }

  // 5. connectBle schedules follow-up drainFromRadio burst after wantConfig
  const mgrCodeSrc = fs.readFileSync(path.join(MOBILE_ROOT, "src", "ble-radio-manager.ts"), "utf8");
  const connectMatch = mgrCodeSrc.match(/async connectBle\([\s\S]*?\n  \}/);
  assert.ok(connectMatch, "connectBle method must exist");
  assert.match(connectMatch[0], /scheduleBleDrainBurst|drainFromRadio/, "connectBle must schedule follow-up drainFromRadio bursts");
  } finally {
    globalThis.setInterval = origSetInterval;
    for (const t of trackedIntervals) clearInterval(t);
  }
});

test("R2b: native-entry.ts intercepts /api/v1/chats and /api/chats", () => {
  const nativeSrc = fs.readFileSync(path.join(MOBILE_ROOT, "src", "native-entry.ts"), "utf8");
  assert.ok(nativeSrc.includes("/api/v1/chats"), "native-entry.ts must intercept /api/v1/chats");
  assert.ok(nativeSrc.includes("/api/chats"), "native-entry.ts must intercept /api/chats");
});
