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

async function bundleTs(entryPath, mockMap = {}) {
  const res = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: ["es2022"],
    write: false,
    plugins: [
      {
        name: "mock-deps",
        setup(build) {
          for (const [id, code] of Object.entries(mockMap)) {
            build.onResolve({ filter: new RegExp(`^${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }, () => ({
              path: id,
              namespace: "mock-ns",
            }));
          }
          build.onLoad({ filter: /.*/, namespace: "mock-ns" }, (args) => ({
            contents: mockMap[args.path],
            loader: "js",
          }));
        },
      },
    ],
  });
  return res.outputFiles[0].text;
}

function loadCjs(code, filename = "bundle.cjs") {
  const mod = { exports: {} };
  const req = createRequire(import.meta.url);
  const fn = new Function("exports", "require", "module", "__filename", "__dirname", code);
  fn(mod.exports, req, mod, filename, path.dirname(filename));
  return mod.exports;
}

function makeFlatDem() {
  return { zoom: 11, tiles: {}, fallbackElevM: 150 };
}

test("R10a: rf-solver-core live horizon filtering (1h, 2h Optimal default, 6h, 24h, all) & Guardrail #3 relay promotion", async () => {
  const code = await bundleTs(path.join(MOBILE_ROOT, "src", "rf-solver-core.ts"));
  const core = loadCjs(code, "rf-solver-core.ts");

  assert.equal(core.DEFAULT_RF_LIVE_WINDOW_SEC, 7200);
  assert.equal(core.normalizeRfLiveWindowSec(undefined), 7200);
  assert.equal(core.normalizeRfLiveWindowSec("3600"), 3600);
  assert.equal(core.normalizeRfLiveWindowSec("7200"), 7200);
  assert.equal(core.normalizeRfLiveWindowSec("all"), null);
  assert.equal(core.normalizeRfLiveWindowSec(Infinity), null);
  assert.equal(core.normalizeRfLiveWindowSec(0), null);

  const nowSec = 1796600000;
  const nodes = [
    { id: "!00000001", shortName: "LOC", lat: 43.15, lon: -77.61, isLocalActive: true, lastHeard: nowSec, hopsAway: 0 },
    { id: "!00000002", shortName: "N30M", lat: 43.16, lon: -77.60, lastHeard: nowSec - 1800, hopsAway: 0 },
    { id: "!00000003", shortName: "N90M", lat: 43.17, lon: -77.59, lastHeard: nowSec - 5400, hopsAway: 1 },
    // Stale 4h router with hopsAway=1 MUST be excluded in 2h Optimal unless promoted by recent trace
    { id: "!00000004", shortName: "R4H", lat: 43.18, lon: -77.58, role: "ROUTER", lastHeard: nowSec - 14400, hopsAway: 1 },
    // 18h old node
    { id: "!00000005", shortName: "N18H", lat: 43.19, lon: -77.57, lastHeard: nowSec - 64800, hopsAway: 2 },
    // 48h old node (only visible in All Cached)
    { id: "!00000006", shortName: "N48H", lat: 43.20, lon: -77.56, lastHeard: nowSec - 172800, hopsAway: 0 },
    // Guardrail #3: Silent relay whose NODEINFO is 8h old, but actively relayed a confirmed traceroute 15m ago
    { id: "!00000007", shortName: "REL", lat: 43.155, lon: -77.595, role: "ROUTER", lastHeard: nowSec - 28800, hopsAway: 1 },
  ];

  const traces = {
    "!00000001->!00000002": {
      destId: "!00000002",
      status: "traced",
      path: ["!00000001", "!00000007", "!00000002"],
      snrs: [6, 5],
      ts: nowSec - 900, // 15 minutes ago
    },
  };

  const dem = makeFlatDem();

  // 1. Default (undefined -> 7200 = 2h Optimal): LOC + N30M + N90M + REL = 4 emitters
  const resDef = core.solveSplatHeatmapAndLinks(nodes, traces, dem, { rasterSize: 64, nowSec });
  assert.ok(resDef.splat, "Default 2h solve must produce splat layer");
  assert.equal(resDef.splat.calibration.liveWindowSec, 7200);
  assert.equal(resDef.splat.calibration.emitterCount, 4, "2h Optimal must include LOC, N30M, N90M, and trace-promoted REL (exclude 4h/18h/48h)");

  // 2. 1 Hour (3600): LOC + N30M + REL = 3 emitters (N90M excluded)
  const res1h = core.solveSplatHeatmapAndLinks(nodes, traces, dem, { rasterSize: 64, liveWindowSec: 3600, nowSec });
  assert.equal(res1h.splat.calibration.liveWindowSec, 3600);
  assert.equal(res1h.splat.calibration.emitterCount, 3, "1h Strict must exclude 90m node while keeping recent trace-promoted relay");

  // 3. 6 Hours (21600): LOC + N30M + N90M + R4H + REL = 5 emitters
  const res6h = core.solveSplatHeatmapAndLinks(nodes, traces, dem, { rasterSize: 64, liveWindowSec: 21600, nowSec });
  assert.equal(res6h.splat.calibration.emitterCount, 5);

  // 4. 24 Hours (86400): + N18H = 6 emitters
  const res24h = core.solveSplatHeatmapAndLinks(nodes, traces, dem, { rasterSize: 64, liveWindowSec: 86400, nowSec });
  assert.equal(res24h.splat.calibration.emitterCount, 6);

  // 5. All Cached (null): all 7 emitters
  const resAll = core.solveSplatHeatmapAndLinks(nodes, traces, dem, { rasterSize: 64, liveWindowSec: null, nowSec });
  assert.equal(resAll.splat.calibration.liveWindowSec, null);
  assert.equal(resAll.splat.calibration.emitterCount, 7, "All Cached must include all 7 GPS nodes");

  // 6. All GPS scopeMode ignores liveWindowSec
  const resAllGps = core.solveSplatHeatmapAndLinks(nodes, traces, dem, {
    rasterSize: 64,
    scopeMode: "all_nodes",
    liveWindowSec: 3600,
    nowSec,
  });
  assert.equal(resAllGps.splat.calibration.emitterCount, 7, "All GPS TX scope must include all 7 nodes regardless of 1h horizon");

  // 7. Zero live emitters in finite horizon -> returns splat: null and emitterCount: 0 (no fallback to offline nodes)
  const offlineOnly = [
    { id: "!00000009", shortName: "OLD", lat: 43.18, lon: -77.58, role: "ROUTER", lastHeard: nowSec - 86400, hopsAway: 0 },
  ];
  const resZero = core.solveSplatHeatmapAndLinks(offlineOnly, {}, dem, { rasterSize: 64, liveWindowSec: 3600, nowSec });
  assert.equal(resZero.splat, null, "Zero live emitters in 1h horizon must return splat=null without falling back to offline node");
  assert.equal(resZero.coverageGeoJson.calibration.emitterCount, 0);
});

test("R10b: RfWorkerClient liveWindowSec cache invalidation, worker payload, and null-splat MapLibre clear", async () => {
  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origWorker = globalThis.Worker;
  const origLocalStorage = globalThis.localStorage;

  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  const selEl = { value: "7200" };
  const chkRfEl = { checked: true };
  const fakeCanvas = () => ({
    width: 0,
    height: 0,
    getContext: () => ({
      clearRect() {},
      drawImage() {},
      putImageData() {},
    }),
  });
  const layerVis = new Map([["mm-splat-layer-0", "visible"]]);
  let contSetDataCount = 0;
  let repaintCount = 0;
  const fakeMap = {
    isStyleLoaded: () => true,
    getSource: (id) => (id === "mm-rf-contours-src" ? { setData: () => { contSetDataCount++; } } : null),
    getLayer: (id) => (layerVis.has(id) ? { id } : null),
    getLayoutProperty: (id) => layerVis.get(id),
    setLayoutProperty: (id, _p, val) => layerVis.set(id, val),
    getStyle: () => ({ layers: [] }),
    triggerRepaint: () => { repaintCount++; },
  };

  globalThis.window = { __mmMap: fakeMap };
  globalThis.document = {
    getElementById: (id) => (id === "selLiveWin" ? selEl : id === "chkRf" ? chkRfEl : null),
    createElement: () => fakeCanvas(),
  };
  globalThis.ImageData = class {
    constructor(data, w, h) {
      this.data = data;
      this.width = w;
      this.height = h;
    }
  };

  const posted = [];
  let nextReturnEmpty = false;
  globalThis.Worker = class {
    postMessage(msg) {
      posted.push(msg);
      queueMicrotask(() => {
        if (nextReturnEmpty) {
          this.onmessage?.({
            data: {
              id: msg.id,
              ok: true,
              coverage: { type: "FeatureCollection", features: [] },
              splat: null,
              connectedness: { ok: true, score: 0 },
            },
          });
        } else {
          this.onmessage?.({
            data: {
              id: msg.id,
              ok: true,
              coverage: { type: "FeatureCollection", features: [] },
              splat: {
                width: 4,
                height: 4,
                coordinates: [[-77.7, 43.2], [-77.5, 43.2], [-77.5, 43.1], [-77.7, 43.1]],
                rgba: new Uint8ClampedArray(4 * 4 * 4),
                bounds: { minLat: 43.1, maxLat: 43.2, minLon: -77.7, maxLon: -77.5 },
                calibration: {
                  anchoredLinks: 0,
                  calibratedNodes: 0,
                  medianResidualDb: 0,
                  meanErpDeltaDb: 0,
                  mode: "reachable_mesh",
                  viewMode: "dbm",
                  scopeMode: "reachable",
                  contoursOn: false,
                  liveWindowSec: msg.options.liveWindowSec,
                  emitterCount: 2,
                },
                contoursGeoJson: { type: "FeatureCollection", features: [] },
              },
              connectedness: { ok: true, score: 80 },
            },
          });
        }
      });
    }
    terminate() {}
  };

  try {
    const rfCode = await bundleTs(path.join(MOBILE_ROOT, "src", "rf-worker-client.ts"));
    const { RfWorkerClient } = loadCjs(rfCode, "rf-worker-client.ts");
    const client = new RfWorkerClient();

    assert.equal(client.getLiveWindowSec(), 7200);
    const splatEvents = [];
    client.onSplatUpdated((s) => splatEvents.push(s));

    const nowSec = Math.floor(Date.now() / 1000);
    const nodes = [
      { id: "!11111111", lat: 43.15, lon: -77.61, isLocalActive: true, lastHeard: nowSec },
      { id: "!22222222", lat: 43.16, lon: -77.60, lastHeard: nowSec - 5000 },
    ];

    await client.ensureFreshCoverage(nodes, {});
    assert.equal(posted.length, 1);
    assert.equal(posted[0].options.liveWindowSec, 7200);

    // Calling again with same horizon hits signature cache
    await client.ensureFreshCoverage(nodes, {});
    assert.equal(posted.length, 1, "Unchanged horizon must hit cached signature");

    // Changing horizon to 1h invalidates signature and sends new liveWindowSec
    assert.equal(client.setLiveWindowSec("3600"), true);
    assert.equal(client.getRfOptions().liveWindowSec, 3600);
    await client.ensureFreshCoverage(nodes, {});
    assert.equal(posted.length, 2);
    assert.equal(posted[1].options.liveWindowSec, 3600);

    // Switching to "all" sends null
    assert.equal(client.setLiveWindowSec("all"), true);
    assert.equal(client.getLiveWindowSec(), null);
    await client.ensureFreshCoverage(nodes, {});
    assert.equal(posted.length, 3);
    assert.equal(posted[2].options.liveWindowSec, null);

    // Empty splat clears overlay and hides MapLibre layer
    nextReturnEmpty = true;
    assert.equal(client.setLiveWindowSec("3600"), true);
    await client.ensureFreshCoverage(nodes, {});
    assert.equal(client.getLatestSplatOverlay(), null);
    assert.equal(layerVis.get("mm-splat-layer-0"), "none");
    assert.ok(contSetDataCount > 0 && repaintCount > 0);
    assert.equal(splatEvents[splatEvents.length - 1], null);
  } finally {
    globalThis.window = origWin;
    globalThis.document = origDoc;
    globalThis.Worker = origWorker;
    globalThis.localStorage = origLocalStorage;
    delete globalThis.ImageData;
  }
});

test("R10c: desktop-rf-entry & native-entry auto-update RF map on horizon change without dropping concurrent solves", async () => {
  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origCE = globalThis.CustomEvent;
  const origSI = globalThis.setInterval;
  const origST = globalThis.setTimeout;

  // 1. desktop-rf-entry.ts
  {
    const listeners = new Map();
    const dispatched = [];
    const selLiveWin = {
      value: "7200",
      options: [{ value: "3600" }, { value: "7200" }, { value: "all" }],
    };
    const fakeWin = {
      __mmGetRfInput: () => ({
        nodes: [{ id: "!11111111", lat: 43.15, lon: -77.61, isLocalActive: true }],
        traces: {},
        liveWindowSec: selLiveWin.value === "all" ? null : Number(selLiveWin.value),
      }),
      addEventListener: (t, fn) => {
        if (!listeners.has(t)) listeners.set(t, []);
        listeners.get(t).push(fn);
      },
      dispatchEvent: (ev) => dispatched.push(ev),
    };
    const intervals = [];
    const timeouts = [];
    globalThis.window = fakeWin;
    globalThis.document = {
      readyState: "complete",
      hidden: false,
      getElementById: (id) => (id === "selLiveWin" ? selLiveWin : null),
      querySelectorAll: () => [],
      addEventListener: () => {},
    };
    globalThis.CustomEvent = class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } };
    globalThis.setInterval = (fn, ms) => { const t = origSI(fn, ms); intervals.push(t); return t; };
    globalThis.setTimeout = (fn, ms) => { const t = origST(fn, ms); timeouts.push(t); return t; };

    const solveWindows = [];
    const seenNodes = [];
    let releaseFirstSolve = null;
    try {
      const desktopCode = await bundleTs(path.join(MOBILE_ROOT, "src", "desktop-rf-entry.ts"), {
        "./rf-worker-client": `
          exports.RfWorkerClient = class {
            constructor() { this.focusNodeId = null; this.rasterOpacity = 0.5; this.viewMode = "dbm"; this.scopeMode = "reachable"; this.contoursOn = false; this.liveWindowSec = 7200; this._cb = null; this._latest = null; }
            onSplatUpdated(cb) { this._cb = cb; }
            getLatestSplatOverlay() { return this._latest; }
            setFocusNode() {}
            getRfOptions() { return { viewMode: this.viewMode, scopeMode: this.scopeMode, contoursOn: this.contoursOn, liveWindowSec: this.liveWindowSec }; }
            setRfOptions() { return false; }
            getLiveWindowSec() { return this.liveWindowSec; }
            setLiveWindowSec(v) { const n = v === null || v === "all" ? null : Number(v); if (n === this.liveWindowSec) return false; this.liveWindowSec = n; return true; }
            setRasterOpacity() {}
            applySplatToMapLibre() {}
            async ensureFreshCoverage(nodes) {
              const lw = this.liveWindowSec;
              if (globalThis.__holdFirstSolve && !globalThis.__heldOnce) {
                globalThis.__heldOnce = true;
                await new Promise((r) => { globalThis.__releaseFirstSolve = r; });
              }
              globalThis.__solveWindows.push(lw);
              globalThis.__seenNodes.push(nodes);
              this._latest = { calibration: { emitterCount: 1, liveWindowSec: lw } };
              this._cb?.(this._latest);
              return { coverage: {}, connectedness: {} };
            }
          };
        `,
      });
      globalThis.__solveWindows = solveWindows;
      globalThis.__seenNodes = seenNodes;
      globalThis.__holdFirstSolve = true;
      globalThis.__heldOnce = false;
      const origGetRfInput = fakeWin.__mmGetRfInput;
      fakeWin.__mmGetRfInput = () => ({
        nodes: [{ id: "!11111111", lat: 43.15, lon: -77.61, isLocalActive: true, _rfProvenLive: true }],
        traces: {},
        liveWindowSec: selLiveWin.value === "all" ? null : Number(selLiveWin.value),
      });
      loadCjs(desktopCode, "desktop-rf-entry.ts");

      const api = fakeWin.MeshMapsDesktopRF;
      assert.equal(typeof api.setLiveWindowSec, "function");
      assert.equal(typeof api.getLiveWindowSec, "function");

      // Start an in-flight solve, then immediately change liveWindowSec to "all" before it resolves
      const p1 = api.requestSolve();
      await new Promise((r) => origST(r, 10));
      selLiveWin.value = "all";
      const p2 = api.setLiveWindowSec("all");
      // Simulating ui/index.html dispatching mm-live-window-changed right after setLiveWindowSec must NOT cause a duplicate solve
      for (const fn of listeners.get("mm-live-window-changed") || []) fn({ detail: { rawWin: "all" } });
      globalThis.__releaseFirstSolve?.();
      await Promise.all([p1, p2]);
      await new Promise((r) => origST(r, 20));

      assert.ok(solveWindows.includes(null), "Queued horizon change during in-flight solve must NOT be dropped");
      assert.equal(solveWindows.filter((w) => w === null).length, 1, "mm-live-window-changed after setLiveWindowSec must NOT double-solve");
      assert.equal(seenNodes[0][0]._rfProvenLive, undefined, "desktop-rf-entry must not leak sticky _rfProvenLive into rf-solver-core");
      assert.equal(api.getLiveWindowSec(), null);
      assert.equal(selLiveWin.value, "all");
    } finally {
      for (const t of intervals) clearInterval(t);
      for (const t of timeouts) clearTimeout(t);
      delete globalThis.__solveWindows;
      delete globalThis.__seenNodes;
      delete globalThis.__holdFirstSolve;
      delete globalThis.__heldOnce;
      delete globalThis.__releaseFirstSolve;
      globalThis.window = origWin;
      globalThis.document = origDoc;
      globalThis.CustomEvent = origCE;
      globalThis.setInterval = origSI;
      globalThis.setTimeout = origST;
    }
  }

  // 2. native-entry.ts
  {
    const selLiveWin = {
      value: "7200",
      options: [{ value: "3600" }, { value: "7200" }, { value: "all" }],
    };
    const fakeWin = {
      location: { href: "https://localhost/", origin: "https://localhost" },
      self: null,
      top: null,
      fetch: async () => new Response("{}"),
      addEventListener: () => {},
      dispatchEvent: () => {},
    };
    fakeWin.self = fakeWin;
    fakeWin.top = fakeWin;
    const intervals = [];
    const timeouts = [];
    globalThis.window = fakeWin;
    globalThis.document = {
      readyState: "complete",
      getElementById: (id) => (id === "selLiveWin" ? selLiveWin : null),
      querySelectorAll: () => [],
      addEventListener: () => {},
    };
    globalThis.CustomEvent = class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } };
    globalThis.setInterval = (fn, ms) => { const t = origSI(fn, ms); intervals.push(t); return t; };
    globalThis.setTimeout = (fn, ms) => { const t = origST(fn, ms); timeouts.push(t); return t; };

    const nativeSolves = [];
    try {
      const nativeCode = await bundleTs(path.join(MOBILE_ROOT, "src", "native-entry.ts"), {
        "@capacitor/core": `exports.Capacitor = { isNativePlatform: () => true, getPlatform: () => "android" };`,
        "./ble-radio-manager": `exports.StandaloneRadioManager = class {
          constructor() { this.switchEpoch = 1; this.connected = false; this.activeAddr = ""; this.activeName = ""; this.chatMessages = []; this.hydrated = true; this.clientGps = { lat: 43.15, lon: -77.61 }; this.activeTraces = {}; this.traceHistory = []; this.sweepHistory = []; this.myNodeNum = 1; }
          async init() {}
          onStateChanged() {}
          getStatusPayload() { return { connected: false, hydrated: true }; }
          getNodesArray() { return [{ id: "!11111111", lat: 43.15, lon: -77.61, isLocalActive: true, lastHeard: 1000 }]; }
          getUiTracesPayload() { return {}; }
          getNodeNamesMap() { return {}; }
          getUiNeighborsMap() { return {}; }
          getAutoTracePayload() { return {}; }
          getLocalGpsPayload() { return {}; }
          getChannelsList() { return []; }
          getLogsSince() { return { seq: 0, lines: [] }; }
          appendLog() {}
        };`,
        "./offline-tiles": `exports.OfflineTileManager = class { async init() {} tryHookMapLibre() {} async getCacheStats() { return { demTiles: 0, basemapAssets: 0, pmtilesArchives: [] }; } };`,
        "./rf-worker-client": `exports.RfWorkerClient = class {
          constructor() { this.focusNodeId = null; this.rasterOpacity = 0.5; this.viewMode = "dbm"; this.scopeMode = "reachable"; this.contoursOn = false; this.liveWindowSec = 7200; this._latest = null; }
          onSplatUpdated() {}
          getLatestSplatOverlay() { return this._latest; }
          setFocusNode() {}
          getRfOptions() { return { viewMode: this.viewMode, scopeMode: this.scopeMode, contoursOn: this.contoursOn, liveWindowSec: this.liveWindowSec }; }
          setRfOptions() { return false; }
          getLiveWindowSec() { return this.liveWindowSec; }
          setLiveWindowSec(v) { const n = v === null || v === "all" ? null : Number(v); if (n === this.liveWindowSec) return false; this.liveWindowSec = n; return true; }
          setRasterOpacity() {}
          applySplatToMapLibre() {}
          async ensureFreshCoverage() {
            globalThis.__nativeSolves.push(this.liveWindowSec);
            this._latest = { calibration: { emitterCount: 1, liveWindowSec: this.liveWindowSec } };
            return { coverage: {}, connectedness: {} };
          }
        };`,
        "./foldable-ux": `exports.installFoldableMobileUX = () => {};`,
        "./gps-routing": `exports.installNativeGeolocationShim = () => {}; exports.handlePlaceSearch = async () => []; exports.handleTurnByTurnRoute = async () => ({});`,
        "./sweep-plugin": `exports.MeshMapsSweep = { shareCsv: async () => ({ ok: true }), getBridgeInfo: async () => ({ ok: true, tcpRelayEnabled: false }), setTcpRelay: async () => ({ ok: true, tcpRelayEnabled: false }) };`,
      });
      globalThis.__nativeSolves = nativeSolves;
      loadCjs(nativeCode, "native-entry.ts");
      await new Promise((r) => origST(r, 20));

      const nat = fakeWin.MeshMapsNative;
      assert.equal(typeof nat.setLiveWindowSec, "function");
      await nat.setLiveWindowSec("3600");
      assert.equal(nat.getLiveWindowSec(), 3600);
      assert.equal(selLiveWin.value, "3600");
      assert.deepEqual(nativeSolves, [3600]);

      selLiveWin.value = "all";
      await nat.requestSolve();
      assert.equal(nat.getLiveWindowSec(), null);
      assert.deepEqual(nativeSolves, [3600, null]);
    } finally {
      for (const t of intervals) clearInterval(t);
      for (const t of timeouts) clearTimeout(t);
      delete globalThis.__nativeSolves;
      globalThis.window = origWin;
      globalThis.document = origDoc;
      globalThis.CustomEvent = origCE;
      globalThis.setInterval = origSI;
      globalThis.setTimeout = origST;
    }
  }
});

test("R10d: UI selLiveWin auto-update wiring, fmtAgo 2-decimal hrs, and fixed Tactical Client reboot SVG icon", () => {
  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, "ui", "index.html"), "utf8");
  const mobileChatHtml = fs.readFileSync(path.join(REPO_ROOT, "mobile", "static", "mobile-chat.html"), "utf8");
  const iconsJs = fs.readFileSync(path.join(REPO_ROOT, "ui", "tactical-icons.js"), "utf8");
  const traceHistJs = fs.readFileSync(path.join(REPO_ROOT, "ui", "trace-history.js"), "utf8");

  // 1. Default 2 Hours Optimal selected, selLiveWin triggers RF solve, and _rfProvenLive is reset each pass
  assert.match(indexHtml, /<option value="7200" selected>2 Hours \(Optimal/);
  assert.match(indexHtml, /document\.getElementById\('selLiveWin'\)\.onchange[\s\S]{0,450}setLiveWindowSec/);
  assert.match(indexHtml, /window\.__mmGetRfInput\s*=[\s\S]{0,350}liveWindowSec/);
  assert.ok(indexHtml.includes("n._rfProvenLive = false;"), "recomputeMeshTopology must reset _rfProvenLive on each pass");
  assert.ok(mobileChatHtml.includes(".mc-hdr-icon-btn > span"), "Tactical header icon spans must be flex-centered");

  // 2. fmtAgo in ui/index.html and formatLastHeardDetail in mobile-chat.html switch to 2-decimal hrs ago after 60m
  const extractFn = (src, sig) => {
    const start = src.indexOf(sig);
    assert.ok(start >= 0, `Missing ${sig}`);
    const end = src.indexOf("\n    }", start);
    return src.slice(start, end + 6);
  };
  const idxFmt = extractFn(indexHtml, "function fmtAgo(");
  const mcFmt = extractFn(mobileChatHtml, "function formatLastHeardDetail(");
  const modIdx = {};
  vm.runInNewContext(`${idxFmt}; this.fmtAgo = fmtAgo;`, modIdx);
  const modMc = {};
  vm.runInNewContext(`${mcFmt}; this.formatLastHeardDetail = formatLastHeardDetail;`, modMc);
  const now = Math.floor(Date.now() / 1000);
  assert.equal(modIdx.fmtAgo(now - 75 * 60), "1.25 hrs ago", "ui/index.html 75m must render 1.25 hrs ago");
  assert.match(modIdx.fmtAgo(now - Math.round(4.56 * 3600)), /^4\.56 hrs ago$/, "ui/index.html 4.56h must render 4.56 hrs ago");
  assert.equal(modIdx.fmtAgo(now - 59 * 60), "59m ago", "ui/index.html 59m must stay in minutes");
  assert.equal(modMc.formatLastHeardDetail(now - 75 * 60, false).rel, "1.25 hrs ago", "mobile-chat.html 75m must render 1.25 hrs ago");
  assert.match(modMc.formatLastHeardDetail(now - Math.round(4.56 * 3600), false).rel, /^4\.56 hrs ago$/, "mobile-chat.html 4.56h must render 4.56 hrs ago");
  assert.equal(modMc.formatLastHeardDetail(now - 59 * 60, false).rel, "59m ago", "mobile-chat.html 59m must stay in minutes");

  // 3. Tactical Client reboot icon fixed (no broken backwards L-hook M4 4v5h5)
  assert.ok(mobileChatHtml.includes('id="btnHdrReboot"') && mobileChatHtml.includes('data-mm-ico="restart_alt"'));
  assert.ok(!iconsJs.includes("M12 4a8 8 0 1 1-7.4 5"), "tactical-icons.js must not contain broken reboot arc");
  assert.ok(!iconsJs.includes("M4 4v5h5"), "tactical-icons.js must not contain disconnected backwards arrowhead");
  assert.ok(!traceHistJs.includes("M12 4a8 8 0 1 1-7.4 5"), "trace-history.js fallback must not contain broken reboot arc");

  const icoCtx = {};
  vm.runInNewContext(iconsJs, icoCtx);
  const svg = icoCtx.mmIcon("restart_alt", 17);
  assert.match(svg, /^<svg[^>]*width="17"[^>]*height="17"[^>]*viewBox="0 0 24 24"/);
  assert.ok(svg.includes("M20 12a8 8 0 1 1-8-8") && svg.includes("M20 3.5v5h-5"));
  assert.equal(icoCtx.mmIcon("reboot", 17), svg, "reboot and restart_alt icons must share the clean clockwise SVG");
});

test("R10e: computeOptimalRelaySites aligns live_nodes count with liveWindowSec instead of hardcoded 14400", async () => {
  const code = await bundleTs(path.join(MOBILE_ROOT, "src", "rf-solver-core.ts"));
  const core = loadCjs(code, "rf-solver-core.ts");
  const nowSec = 1796600000;
  const nodes = [
    { id: "!00000001", shortName: "LOC", lat: 43.15, lon: -77.61, isLocalActive: true, lastHeard: nowSec },
    { id: "!00000002", shortName: "N30M", lat: 43.16, lon: -77.60, lastHeard: nowSec - 1800 },
    { id: "!00000003", shortName: "N90M", lat: 43.17, lon: -77.59, lastHeard: nowSec - 5400 },
    { id: "!00000004", shortName: "N3H", lat: 43.18, lon: -77.58, lastHeard: nowSec - 10800 },
  ];
  const dem = makeFlatDem();

  const res1h = core.computeOptimalRelaySites(nodes, {}, 0, dem, { liveWindowSec: 3600, nowSec, topK: 1 });
  const res2h = core.computeOptimalRelaySites(nodes, {}, 0, dem, { liveWindowSec: 7200, nowSec, topK: 1 });
  const resAll = core.computeOptimalRelaySites(nodes, {}, 0, dem, { liveWindowSec: null, nowSec, topK: 1 });

  assert.equal(res1h.network_summary.live_nodes, 2);
  assert.equal(res2h.network_summary.live_nodes, 3);
  assert.equal(resAll.network_summary.live_nodes, 4);
});
