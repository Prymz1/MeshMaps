"use strict";
(() => {
  // src/rf-solver-core.ts
  var FREQ_MHZ = 906.875;
  var LAMBDA_M = 299.792458 / FREQ_MHZ;
  var REFF_M = 6371e3 * 4 / 3;
  var DEFAULT_RF_LIVE_WINDOW_SEC = 7200;
  var FSPL_CONST = 32.45 + 20 * Math.log10(FREQ_MHZ);
  function normalizeRfLiveWindowSec(raw) {
    if (raw === void 0) return DEFAULT_RF_LIVE_WINDOW_SEC;
    if (raw === null) return null;
    if (typeof raw === "number") {
      if (!Number.isFinite(raw)) return null;
      if (raw <= 0 || raw > 604800 * 4) return null;
      return Math.round(raw);
    }
    const s = String(raw).trim().toLowerCase();
    if (!s) return DEFAULT_RF_LIVE_WINDOW_SEC;
    if (s === "all" || s === "0" || s === "-1" || s === "none" || s === "off" || s === "infinity") {
      return null;
    }
    const n = Number(s);
    if (!Number.isFinite(n)) return DEFAULT_RF_LIVE_WINDOW_SEC;
    if (n <= 0 || n > 604800 * 4) return null;
    return Math.round(n);
  }
  function collectRecentTracedNodeIds(traces, liveWindowSec, nowSec) {
    const tracedIds = /* @__PURE__ */ new Set();
    for (const tr of Object.values(traces || {})) {
      if (!tr || tr.status !== "traced" || !Array.isArray(tr.path) || tr.path.length < 2) continue;
      const rawTs = typeof tr.ts === "number" ? tr.ts : typeof tr.updated === "number" ? tr.updated : 0;
      const trSec = rawTs > 1e11 ? rawTs / 1e3 : rawTs;
      if (liveWindowSec !== null && trSec > 0 && Math.max(0, nowSec - trSec) > liveWindowSec) {
        continue;
      }
      for (const pid of tr.path) {
        if (pid) tracedIds.add(String(pid).toLowerCase());
      }
    }
    return tracedIds;
  }
  function isRfNodeLive(node, liveWindowSec, recentTracedIds, nowSec) {
    if (!node) return false;
    if (node.isLocalActive) return true;
    if (liveWindowSec === null) return true;
    if (node._rfProvenLive) return true;
    if (recentTracedIds.has(node.id.toLowerCase())) return true;
    const rawLh = typeof node.lastHeard === "number" ? node.lastHeard : 0;
    if (Number.isFinite(rawLh) && rawLh > 0) {
      const lhSec = rawLh > 1e11 ? rawLh / 1e3 : rawLh;
      return Math.max(0, nowSec - lhSec) <= liveWindowSec;
    }
    if (typeof node.ageSec === "number" && Number.isFinite(node.ageSec)) {
      return node.ageSec >= 0 && node.ageSec <= liveWindowSec;
    }
    return false;
  }
  function haversineKm(lat1, lon1, lat2, lon2) {
    const toRad = Math.PI / 180;
    const p1 = lat1 * toRad;
    const p2 = lat2 * toRad;
    const dp = (lat2 - lat1) * toRad;
    const dl = (lon2 - lon1) * toRad;
    const s1 = Math.sin(dp * 0.5);
    const s2 = Math.sin(dl * 0.5);
    const a = s1 * s1 + Math.cos(p1) * Math.cos(p2) * s2 * s2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  }
  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }
  function lonLatToTileXY(lat, lon, z) {
    const n = 1 << z;
    const wrappedLon = ((lon + 180) % 360 + 360) % 360 - 180;
    const fx = clamp((wrappedLon + 180) / 360 * n, 0, n - 1e-7);
    const latRad = clamp(lat, -85.05112878, 85.05112878) * Math.PI / 180;
    const fy = clamp((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) * 0.5 * n, 0, n - 1e-7);
    const tx = clamp(Math.floor(fx), 0, n - 1);
    const ty = clamp(Math.floor(fy), 0, n - 1);
    const px = clamp((fx - tx) * 256 - 0.5, 0, 255);
    const py = clamp((fy - ty) * 256 - 0.5, 0, 255);
    return { tx, ty, px, py };
  }
  function getRequiredDemTileCoords(nodes, z = 11, padDegLat = 0.48, padDegLon = 0.65, focusNodeId) {
    if (!nodes.length) return [];
    const focusClean = (focusNodeId || "").trim().toLowerCase();
    const focusNode = focusClean ? nodes.find((n) => n.id.toLowerCase() === focusClean) : void 0;
    const sortedLats = nodes.map((n) => n.lat).sort((a, b) => a - b);
    const sortedLons = nodes.map((n) => n.lon).sort((a, b) => a - b);
    const local = focusNode || nodes.find((n) => n.isLocalActive);
    const refLat = local ? local.lat : sortedLats[Math.floor(sortedLats.length / 2)];
    const refLon = local ? local.lon : sortedLons[Math.floor(sortedLons.length / 2)];
    const inRegion = focusNode ? [focusNode] : nodes.filter((n) => haversineKm(refLat, refLon, n.lat, n.lon) <= 68);
    const target = inRegion.length > 0 ? inRegion : nodes;
    let minLat = 90;
    let maxLat = -90;
    let minLon = 180;
    let maxLon = -180;
    for (const n of target) {
      if (n.lat < minLat) minLat = n.lat;
      if (n.lat > maxLat) maxLat = n.lat;
      if (n.lon < minLon) minLon = n.lon;
      if (n.lon > maxLon) maxLon = n.lon;
    }
    let useZ = z;
    let tl = lonLatToTileXY(maxLat + padDegLat, minLon - padDegLon, useZ);
    let br = lonLatToTileXY(minLat - padDegLat, maxLon + padDegLon, useZ);
    const totalAtZ = (br.tx - tl.tx + 1) * (br.ty - tl.ty + 1);
    if (totalAtZ > 132 && useZ > 10) {
      useZ = 10;
      tl = lonLatToTileXY(maxLat + padDegLat, minLon - padDegLon, useZ);
      br = lonLatToTileXY(minLat - padDegLat, maxLon + padDegLon, useZ);
    }
    const out = [];
    for (let y = tl.ty; y <= br.ty; y++) {
      for (let x = tl.tx; x <= br.tx; x++) {
        out.push({ z: useZ, x, y });
        if (out.length >= 160) return out;
      }
    }
    return out;
  }

  // src/rf-worker-client.ts
  var DEM_ZOOM = 11;
  var WORKER_REQUEST_TIMEOUT_MS = 45e3;
  function readDomLiveWindowSec() {
    try {
      const sel = typeof document !== "undefined" ? document.getElementById("selLiveWin") : null;
      if (sel && sel.value !== "") {
        return normalizeRfLiveWindowSec(sel.value);
      }
    } catch {
    }
    return DEFAULT_RF_LIVE_WINDOW_SEC;
  }
  function ensureDefaultPresetV382() {
    try {
      if (localStorage.getItem("mm_default_preset_v382") === "1") return;
      localStorage.setItem("meshmaps_basemap", "ofm:dark");
      localStorage.setItem("mm_rf_view_mode", "dbm");
      localStorage.setItem("mm_rf_scope_mode", "reachable");
      localStorage.setItem("mm_rf_contours_on", "0");
      localStorage.setItem("mm_rf_trace_glow_v1", "1");
      localStorage.setItem("mm_rf_splat_opacity", "0.5");
      localStorage.setItem("mm_dist_unit", "mi");
      localStorage.setItem("mm_subcard_rf-heatmap", "1");
      localStorage.setItem("mm_subcard_layers", "1");
      localStorage.setItem("mm_layers_collapsed_v1", '["rfLegend"]');
      [
        "chkRf",
        "chkTraceRf",
        "chkPaths",
        "chkKings",
        "chk3D",
        "chkTerrain",
        "chkTrails",
        "chkBike",
        "chkRail",
        "chkSat",
        "chkRoads"
      ].forEach((id) => localStorage.removeItem("mm_layer_" + id));
      localStorage.setItem("mm_default_preset_v382", "1");
    } catch {
    }
  }
  ensureDefaultPresetV382();
  function readStoredViewMode() {
    try {
      const v = localStorage.getItem("mm_rf_view_mode");
      if (v === "hops" || v === "margin" || v === "dbm") return v;
    } catch {
    }
    return "dbm";
  }
  function readStoredScopeMode() {
    try {
      const v = localStorage.getItem("mm_rf_scope_mode");
      if (v === "my_radio" || v === "all_nodes" || v === "reachable") return v;
    } catch {
    }
    return "reachable";
  }
  var RfWorkerClient = class {
    worker = null;
    seq = 1;
    pending = /* @__PURE__ */ new Map();
    demLru = /* @__PURE__ */ new Map();
    cachedSig = "";
    focusNodeId = null;
    viewMode = readStoredViewMode();
    scopeMode = readStoredScopeMode();
    liveWindowSec = readDomLiveWindowSec();
    contoursOn = (() => {
      try {
        return localStorage.getItem("mm_rf_contours_on") === "1";
      } catch {
        return false;
      }
    })();
    rasterOpacity = (() => {
      try {
        const raw = localStorage.getItem("mm_rf_splat_opacity");
        if (raw !== null) {
          const n = Number(raw);
          if (Number.isFinite(n) && n >= 0.15 && n <= 1) return n;
        }
      } catch {
      }
      return 0.5;
    })();
    latestSplatOverlay = null;
    splatCanvas = null;
    quadCanvases = [];
    appliedQuadKeys = [];
    activeQuadCount = 0;
    splatRevision = 0;
    appliedRevision = -1;
    appliedContoursRev = -1;
    appliedCoordsKey = "";
    appliedOpacity = -1;
    onSplatListeners = [];
    cachedCoverage = { type: "FeatureCollection", features: [] };
    cachedConnectedness = {
      ok: true,
      score: 0,
      tier: "Insufficient Nodes",
      color: "#94a3b8",
      node_count: 0,
      giant_component: 0,
      pillars: { reachability: 0, link_quality: 0, spof_resilience: 0, hop_efficiency: 0, king_backbone: 0 }
    };
    solvingCoverage = null;
    lastPlannerKey = "";
    lastPlannerResult = null;
    onSplatUpdated(cb) {
      this.onSplatListeners.push(cb);
      if (this.latestSplatOverlay) {
        cb(this.latestSplatOverlay);
      }
    }
    getLatestSplatOverlay() {
      return this.latestSplatOverlay;
    }
    setFocusNode(nodeId) {
      const norm = nodeId ? nodeId.trim().toLowerCase() : null;
      if (this.focusNodeId === norm) return;
      this.focusNodeId = norm;
      this.cachedSig = "";
    }
    getLiveWindowSec() {
      return this.liveWindowSec;
    }
    setLiveWindowSec(winSec) {
      const next = normalizeRfLiveWindowSec(winSec);
      if (next === this.liveWindowSec) return false;
      this.liveWindowSec = next;
      this.cachedSig = "";
      return true;
    }
    getRfOptions() {
      return {
        viewMode: this.viewMode,
        scopeMode: this.scopeMode,
        contoursOn: this.contoursOn,
        liveWindowSec: this.liveWindowSec
      };
    }
    setRfOptions(opts) {
      let needResolve = false;
      if ("liveWindowSec" in opts && opts.liveWindowSec !== void 0) {
        if (this.setLiveWindowSec(opts.liveWindowSec)) {
          needResolve = true;
        }
      }
      if (opts.viewMode && opts.viewMode !== this.viewMode) {
        this.viewMode = opts.viewMode;
        needResolve = true;
        try {
          localStorage.setItem("mm_rf_view_mode", opts.viewMode);
        } catch {
        }
      }
      if (opts.scopeMode && opts.scopeMode !== this.scopeMode) {
        this.scopeMode = opts.scopeMode;
        needResolve = true;
        try {
          localStorage.setItem("mm_rf_scope_mode", opts.scopeMode);
        } catch {
        }
      }
      if (typeof opts.contoursOn === "boolean" && opts.contoursOn !== this.contoursOn) {
        this.contoursOn = opts.contoursOn;
        try {
          localStorage.setItem("mm_rf_contours_on", opts.contoursOn ? "1" : "0");
        } catch {
        }
        if (this.latestSplatOverlay) {
          this.applySplatToMapLibre(this.latestSplatOverlay);
          for (const cb of this.onSplatListeners) {
            try {
              cb(this.latestSplatOverlay);
            } catch {
            }
          }
        } else {
          needResolve = true;
        }
      }
      if (needResolve) {
        this.cachedSig = "";
      }
      return needResolve;
    }
    setRasterOpacity(opacity) {
      const clamped = Math.round(Math.max(0.15, Math.min(1, opacity)) * 100) / 100;
      this.rasterOpacity = clamped;
      try {
        localStorage.setItem("mm_rf_splat_opacity", String(clamped));
      } catch {
      }
      if (this.latestSplatOverlay) {
        this.latestSplatOverlay = { ...this.latestSplatOverlay, opacity: clamped };
        this.applySplatToMapLibre(this.latestSplatOverlay);
        for (const cb of this.onSplatListeners) {
          try {
            cb(this.latestSplatOverlay);
          } catch {
          }
        }
      }
    }
    emitSplatState(next) {
      this.latestSplatOverlay = next;
      if (next) {
        this.applySplatToMapLibre(next);
      } else {
        this.hideSplatOnMapLibre();
      }
      for (const cb of this.onSplatListeners) {
        try {
          cb(next);
        } catch {
        }
      }
    }
    hideSplatOnMapLibre() {
      const m = window.__mmMap;
      if (!m || typeof m.getSource !== "function") return;
      try {
        let changed = false;
        for (let idx = 0; idx < Math.max(4, this.activeQuadCount); idx++) {
          const lid = `mm-splat-layer-${idx}`;
          if (m.getLayer(lid) && m.getLayoutProperty?.(lid, "visibility") !== "none") {
            m.setLayoutProperty(lid, "visibility", "none");
            changed = true;
          }
        }
        const contSrc = m.getSource("mm-rf-contours-src");
        if (contSrc) {
          contSrc.setData({ type: "FeatureCollection", features: [] });
          changed = true;
        }
        for (const lid of ["mm-rf-contours-casing", "mm-rf-contours-line", "mm-rf-contours-label"]) {
          if (m.getLayer(lid) && m.getLayoutProperty?.(lid, "visibility") !== "none") {
            m.setLayoutProperty(lid, "visibility", "none");
            changed = true;
          }
        }
        if (changed) {
          this.invalidateTerrainRtt(m);
          m.triggerRepaint?.();
        }
      } catch {
      }
    }
    clearSplatOverlay() {
      this.emitSplatState(null);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    invalidateTerrainRtt(m) {
      try {
        if (m?.terrain?.sourceCache && typeof m.terrain.sourceCache.freeRtt === "function") {
          m.terrain.sourceCache.freeRtt();
        }
      } catch {
      }
    }
    buildMercatorTileQuads(coords) {
      if (!this.splatCanvas) return [];
      const west = coords[0][0];
      const north = coords[0][1];
      const east = coords[1][0];
      const south = coords[2][1];
      const lonToMercX = (lon) => (lon + 180) / 360;
      const latToMercY = (lat) => {
        const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
        const rad = clamped * Math.PI / 180;
        return (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) * 0.5;
      };
      const mercXToLon = (mx) => mx * 360 - 180;
      const mercYToLat = (my) => 180 / Math.PI * (2 * Math.atan(Math.exp((1 - 2 * my) * Math.PI)) - Math.PI * 0.5);
      const mx0 = lonToMercX(west);
      const mx1 = lonToMercX(east);
      const my0 = latToMercY(north);
      const my1 = latToMercY(south);
      const dMx = Math.max(1e-7, mx1 - mx0);
      const dMy = Math.max(1e-7, my1 - my0);
      const span = Math.max(dMx, dMy);
      const z = Math.max(3, Math.min(12, Math.floor(-Math.log(span) / Math.LN2)));
      const scale = Math.pow(2, z);
      const maxIdx = scale - 1;
      const tx0 = Math.max(0, Math.min(maxIdx, Math.floor(mx0 * scale)));
      const tx1 = Math.max(tx0, Math.min(maxIdx, Math.min(tx0 + 1, Math.floor(Math.max(mx0, mx1 - 1e-12) * scale))));
      const ty0 = Math.max(0, Math.min(maxIdx, Math.floor(my0 * scale)));
      const ty1 = Math.max(ty0, Math.min(ty0 + 1, Math.min(maxIdx, Math.floor(Math.max(my0, my1 - 1e-12) * scale))));
      const srcW = this.splatCanvas.width;
      const srcH = this.splatCanvas.height;
      const tilePx = 480;
      const eps = 1e-9;
      const out = [];
      for (let ty = ty0; ty <= ty1; ty++) {
        const tMy0 = ty / scale;
        const tMy1 = (ty + 1) / scale;
        const ovMy0 = Math.max(my0, tMy0);
        const ovMy1 = Math.min(my1, tMy1);
        if (ovMy1 <= ovMy0 + 1e-11) continue;
        for (let tx = tx0; tx <= tx1; tx++) {
          const tMx0 = tx / scale;
          const tMx1 = (tx + 1) / scale;
          const ovMx0 = Math.max(mx0, tMx0);
          const ovMx1 = Math.min(mx1, tMx1);
          if (ovMx1 <= ovMx0 + 1e-11) continue;
          const qW = mercXToLon(tMx0 + eps);
          const qE = mercXToLon(tMx1 - eps);
          const qN = mercYToLat(tMy0 + eps);
          const qS = mercYToLat(tMy1 - eps);
          out.push({
            key: `${z}/${tx}/${ty}`,
            coordinates: [
              [qW, qN],
              [qE, qN],
              [qE, qS],
              [qW, qS]
            ],
            sx: (ovMx0 - mx0) / dMx * srcW,
            sy: (ovMy0 - my0) / dMy * srcH,
            sw: (ovMx1 - ovMx0) / dMx * srcW,
            sh: (ovMy1 - ovMy0) / dMy * srcH,
            dx: (ovMx0 - tMx0) / (tMx1 - tMx0) * tilePx,
            dy: (ovMy0 - tMy0) / (tMy1 - tMy0) * tilePx,
            dw: (ovMx1 - ovMx0) / (tMx1 - tMx0) * tilePx,
            dh: (ovMy1 - ovMy0) / (tMy1 - tMy0) * tilePx
          });
        }
      }
      return out;
    }
    applySplatToMapLibre(state = this.latestSplatOverlay) {
      if (!state || !this.splatCanvas) {
        if (!state) this.hideSplatOnMapLibre();
        return;
      }
      const m = window.__mmMap;
      if (!m || typeof m.getSource !== "function") return;
      const rfChecked = Boolean(document.getElementById("chkRf")?.checked ?? true);
      const vis = rfChecked ? "visible" : "none";
      try {
        if (typeof m.isStyleLoaded === "function" && !m.isStyleLoaded()) {
          setTimeout(() => this.applySplatToMapLibre(state), 250);
          return;
        }
        if (m.getLayer("mm-splat-layer")) m.removeLayer("mm-splat-layer");
        if (m.getSource("mm-splat-src")) m.removeSource("mm-splat-src");
        const quads = this.buildMercatorTileQuads(state.coordinates);
        const coordsKey = quads.map((q) => q.key).join("|") + "::" + state.coordinates.map((c) => `${c[0].toFixed(5)},${c[1].toFixed(5)}`).join("|");
        const revChanged = this.appliedRevision !== this.splatRevision;
        const coordsChanged = this.appliedCoordsKey !== coordsKey;
        const opacityChanged = Math.abs(this.appliedOpacity - state.opacity) > 1e-4;
        let anyTextureOrPaintUpdated = false;
        for (let idx = quads.length; idx < Math.max(4, this.activeQuadCount); idx++) {
          const lid = `mm-splat-layer-${idx}`;
          const sid = `mm-splat-src-${idx}`;
          if (m.getLayer(lid)) {
            m.removeLayer(lid);
            anyTextureOrPaintUpdated = true;
          }
          if (m.getSource(sid)) m.removeSource(sid);
        }
        this.activeQuadCount = quads.length;
        const layers = m.getStyle?.()?.layers || [];
        let lastSurfaceIdx = -1;
        for (let i = 0; i < layers.length; i++) {
          const lid = layers[i].id || "";
          if (lid.startsWith("rf-") || lid.startsWith("paths-") || lid.startsWith("los-") || lid.startsWith("mm-")) {
            continue;
          }
          if (layers[i].type === "background" || layers[i].type !== "symbol" && /^(water|waterway|water_|ocean|lake|river|landcover|landuse|earth|park|wetland|glacier|sand|grass|forest|runway|aeroway|roads_runway|roads_taxiway)/i.test(lid)) {
            lastSurfaceIdx = i;
          }
        }
        const beforeId = layers.find(
          (l, idx) => idx > lastSurfaceIdx && (l.type === "line" || l.type === "symbol" || l.type === "fill-extrusion" || /building/i.test(l.id)) && !l.id.startsWith("rf-") && !l.id.startsWith("paths-") && !l.id.startsWith("los-") && !l.id.startsWith("mm-rf-") && !l.id.startsWith("mm-splat-")
        )?.id || layers.find(
          (l) => (l.type === "symbol" || l.type === "fill-extrusion") && !l.id.startsWith("mm-")
        )?.id;
        for (let idx = 0; idx < quads.length; idx++) {
          const q = quads[idx];
          let qCanvas = this.quadCanvases[idx];
          if (!qCanvas) {
            qCanvas = document.createElement("canvas");
            qCanvas.width = 480;
            qCanvas.height = 480;
            this.quadCanvases[idx] = qCanvas;
          } else if (qCanvas.width !== 480 || qCanvas.height !== 480) {
            qCanvas.width = 480;
            qCanvas.height = 480;
          }
          const sid = `mm-splat-src-${idx}`;
          const lid = `mm-splat-layer-${idx}`;
          const existingSrc = m.getSource(sid);
          const existingLayer = m.getLayer(lid);
          const tileKeyChanged = this.appliedQuadKeys[idx] !== q.key;
          const needCreate = !existingSrc || !existingLayer || tileKeyChanged;
          if (needCreate || revChanged || coordsChanged) {
            const qCtx = qCanvas.getContext("2d");
            if (qCtx) {
              qCtx.clearRect(0, 0, 480, 480);
              qCtx.imageSmoothingEnabled = true;
              qCtx.drawImage(this.splatCanvas, q.sx, q.sy, q.sw, q.sh, q.dx, q.dy, q.dw, q.dh);
            }
          }
          if (needCreate) {
            if (existingLayer) m.removeLayer(lid);
            if (existingSrc) m.removeSource(sid);
            m.addSource(sid, {
              type: "canvas",
              canvas: qCanvas,
              coordinates: q.coordinates,
              animate: false
            });
            const createdSrc = m.getSource(sid);
            if (createdSrc && typeof createdSrc.loadTile === "function") {
              const origLoadTile = createdSrc.loadTile.bind(createdSrc);
              createdSrc.loadTile = async (tile) => {
                if (tile?.tileID && tile.tileID.wrap !== 0) {
                  tile.state = "errored";
                  return;
                }
                return origLoadTile(tile);
              };
              if (createdSrc.tiles) {
                delete createdSrc.tiles["-1"];
                delete createdSrc.tiles["1"];
              }
              const sc = m.style?.sourceCaches?.[sid];
              if (sc?._tiles) {
                for (const tk of Object.keys(sc._tiles)) {
                  if (sc._tiles[tk]?.tileID?.wrap !== 0) {
                    delete sc._tiles[tk];
                  }
                }
              }
            }
            m.addLayer(
              {
                id: lid,
                type: "raster",
                source: sid,
                layout: { visibility: vis },
                paint: {
                  "raster-opacity": state.opacity,
                  "raster-resampling": "linear",
                  "raster-fade-duration": 0
                }
              },
              beforeId
            );
            this.appliedQuadKeys[idx] = q.key;
            anyTextureOrPaintUpdated = true;
          } else {
            if (m.getLayoutProperty?.(lid, "visibility") !== vis) {
              m.setLayoutProperty(lid, "visibility", vis);
              anyTextureOrPaintUpdated = true;
            }
            if (opacityChanged || m.getPaintProperty?.(lid, "raster-opacity") !== state.opacity) {
              m.setPaintProperty(lid, "raster-opacity", state.opacity);
              anyTextureOrPaintUpdated = true;
            }
            if (revChanged || coordsChanged) {
              if (existingSrc.texture && typeof existingSrc.texture.update === "function") {
                existingSrc.texture.update(qCanvas, { premultiply: true });
              } else {
                existingSrc.play?.();
                existingSrc.pause?.();
              }
              anyTextureOrPaintUpdated = true;
            }
          }
        }
        this.appliedRevision = this.splatRevision;
        this.appliedCoordsKey = coordsKey;
        this.appliedOpacity = state.opacity;
        if (anyTextureOrPaintUpdated) {
          this.invalidateTerrainRtt(m);
          m.triggerRepaint?.();
          if (coordsChanged) {
            setTimeout(() => {
              this.invalidateTerrainRtt(m);
              m.triggerRepaint?.();
            }, 36);
          }
        }
        const contoursVis = rfChecked && this.contoursOn ? "visible" : "none";
        const fc = state.contoursGeoJson || { type: "FeatureCollection", features: [] };
        const existingContSrc = m.getSource("mm-rf-contours-src");
        if (!existingContSrc) {
          m.addSource("mm-rf-contours-src", { type: "geojson", data: fc, tolerance: 0.08 });
          this.appliedContoursRev = this.splatRevision;
          const layersNow = m.getStyle?.()?.layers || [];
          const contBeforeId = layersNow.find((l) => l.id === "paths-casing" || l.id === "los-casing")?.id;
          m.addLayer(
            {
              id: "mm-rf-contours-casing",
              type: "line",
              source: "mm-rf-contours-src",
              layout: { visibility: contoursVis, "line-cap": "round", "line-join": "round" },
              paint: {
                "line-color": "#060b14",
                "line-width": ["interpolate", ["linear"], ["zoom"], 9, 2.8, 13, 3.8],
                "line-opacity": 0.78,
                "line-blur": 0.55
              }
            },
            contBeforeId
          );
          m.addLayer(
            {
              id: "mm-rf-contours-line",
              type: "line",
              source: "mm-rf-contours-src",
              layout: { visibility: contoursVis, "line-cap": "round", "line-join": "round" },
              paint: {
                "line-color": ["get", "color"],
                "line-width": ["interpolate", ["linear"], ["zoom"], 9, 1.35, 13, 1.95],
                "line-opacity": 0.94,
                "line-blur": 0.2
              }
            },
            contBeforeId
          );
          const firstSymbolWithFont = (m.getStyle?.()?.layers || []).find(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (l) => l.type === "symbol" && Array.isArray(l.layout?.["text-font"])
          );
          const fontStack = firstSymbolWithFont?.layout?.["text-font"];
          const labelLayout = {
            visibility: contoursVis,
            "symbol-placement": "line",
            "symbol-spacing": 240,
            "text-max-angle": 30,
            "text-field": ["get", "label"],
            "text-size": 10.5
          };
          if (Array.isArray(fontStack) && fontStack.length > 0) {
            labelLayout["text-font"] = fontStack;
          }
          m.addLayer(
            {
              id: "mm-rf-contours-label",
              type: "symbol",
              source: "mm-rf-contours-src",
              layout: labelLayout,
              paint: {
                "text-color": ["get", "color"],
                "text-halo-color": "#060b14",
                "text-halo-width": 1.8
              }
            },
            contBeforeId
          );
        } else {
          if (this.appliedContoursRev !== this.splatRevision) {
            this.appliedContoursRev = this.splatRevision;
            existingContSrc.setData(fc);
          }
          for (const lid of ["mm-rf-contours-casing", "mm-rf-contours-line", "mm-rf-contours-label"]) {
            if (m.getLayer(lid) && m.getLayoutProperty?.(lid, "visibility") !== contoursVis) {
              m.setLayoutProperty(lid, "visibility", contoursVis);
            }
          }
        }
      } catch {
      }
    }
    writeSplatToCanvas(splat) {
      if (!this.splatCanvas) {
        this.splatCanvas = document.createElement("canvas");
      }
      if (this.splatCanvas.width !== splat.width) this.splatCanvas.width = splat.width;
      if (this.splatCanvas.height !== splat.height) this.splatCanvas.height = splat.height;
      const ctx = this.splatCanvas.getContext("2d");
      if (!ctx) return false;
      const imgData = new ImageData(new Uint8ClampedArray(splat.rgba), splat.width, splat.height);
      ctx.putImageData(imgData, 0, 0);
      this.splatRevision++;
      return true;
    }
    ensureWorker() {
      if (!this.worker) {
        const w = new Worker("./rf-worker.js?v=20261206_100500");
        w.onmessage = (ev) => {
          const msg = ev.data || {};
          const waiter = this.pending.get(msg.id);
          if (!waiter) return;
          clearTimeout(waiter.timer);
          this.pending.delete(msg.id);
          if (msg.ok) waiter.resolve(msg);
          else waiter.reject(new Error(msg.error || "RF Worker error"));
        };
        const failAllPending = (reason) => {
          if (this.worker === w) {
            this.worker = null;
          }
          try {
            w.terminate();
          } catch {
          }
          const entries = Array.from(this.pending.values());
          this.pending.clear();
          for (const waiter of entries) {
            clearTimeout(waiter.timer);
            waiter.reject(new Error(reason));
          }
        };
        w.onerror = (ev) => {
          failAllPending(ev?.message || "RF Worker crashed");
        };
        w.onmessageerror = () => {
          failAllPending("RF Worker message serialization error");
        };
        this.worker = w;
      }
      return this.worker;
    }
    postWorkerRequest(payload, timeoutMs = WORKER_REQUEST_TIMEOUT_MS) {
      const w = this.ensureWorker();
      const id = this.seq++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const timedOut = this.pending.get(id);
          if (!timedOut) return;
          this.pending.delete(id);
          if (this.worker === w) {
            this.worker = null;
          }
          try {
            w.terminate();
          } catch {
          }
          for (const [otherId, otherWaiter] of Array.from(this.pending.entries())) {
            clearTimeout(otherWaiter.timer);
            this.pending.delete(otherId);
            otherWaiter.reject(new Error(`RF Worker restarted after ${timeoutMs}ms timeout`));
          }
          timedOut.reject(new Error(`RF Worker request ${String(payload.cmd || "unknown")} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        this.pending.set(id, { resolve, reject, timer });
        try {
          w.postMessage({ id, ...payload });
        } catch (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    }
    async decodeDemTile(z, x, y) {
      const key = `${z}/${x}/${y}`;
      const hit = this.demLru.get(key);
      if (hit) return hit;
      try {
        const resp = await fetch(`/tiles/terrain-us/${z}/${x}/${y}`);
        const ct = (resp.headers.get("content-type") || "").toLowerCase();
        if (!resp.ok || resp.headers.get("X-MeshMaps-Offline-Fallback") || !ct.startsWith("image/")) {
          return null;
        }
        const blob = await resp.blob();
        const bmp = await createImageBitmap(blob);
        const canvas = document.createElement("canvas");
        canvas.width = 256;
        canvas.height = 256;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) {
          bmp.close();
          return null;
        }
        ctx.drawImage(bmp, 0, 0, 256, 256);
        bmp.close();
        const rgba = ctx.getImageData(0, 0, 256, 256).data;
        const out = new Float32Array(65536);
        for (let i = 0; i < 65536; i++) {
          const o = i * 4;
          const r = rgba[o];
          const g = rgba[o + 1];
          const b = rgba[o + 2];
          const elev = r * 256 + g + b / 256 - 32768;
          out[i] = elev < -500 ? -500 : elev > 9e3 ? 9e3 : elev;
        }
        if (this.demLru.size >= 180) {
          const oldest = this.demLru.keys().next().value;
          if (oldest) this.demLru.delete(oldest);
        }
        this.demLru.set(key, out);
        return out;
      } catch {
        return null;
      }
    }
    async buildDemMapForNodes(nodes) {
      const coords = getRequiredDemTileCoords(nodes, DEM_ZOOM, 0.48, 0.65, this.focusNodeId);
      const activeZ = coords[0]?.z ?? DEM_ZOOM;
      const tiles = {};
      let elevSum = 0;
      let elevCnt = 0;
      await Promise.all(
        coords.map(async ({ z, x, y }) => {
          const arr = await this.decodeDemTile(z, x, y);
          if (arr) {
            tiles[`${z}/${x}/${y}`] = arr;
            elevSum += arr[32896];
            elevCnt++;
          }
        })
      );
      const fallbackElevM = elevCnt > 0 ? elevSum / elevCnt : 165;
      return { zoom: activeZ, tiles, fallbackElevM };
    }
    computeSignature(nodes, traces) {
      const nowSec = Math.floor(Date.now() / 1e3);
      const tracedIds = collectRecentTracedNodeIds(traces, this.liveWindowSec, nowSec);
      const valid = nodes.filter((n) => typeof n.lat === "number" && typeof n.lon === "number" && !(n.lat === 0 && n.lon === 0)).map(
        (n) => `${n.id}:${n.lat.toFixed(4)}:${n.lon.toFixed(4)}:${n.isKing ? 1 : 0}:${typeof n.snr === "number" ? Math.round(n.snr) : "x"}:${n.hopsAway ?? "x"}:L${isRfNodeLive(n, this.liveWindowSec, tracedIds, nowSec) ? 1 : 0}`
      ).sort().join("|");
      const trKeys = Object.entries(traces || {}).filter(([, t]) => t?.status === "traced" || t?.status === "failed").map(([k, t]) => `${k}:${t.status}:${(t.path || []).join(">")}`).sort().join("|");
      const lwKey = this.liveWindowSec === null ? "all" : String(this.liveWindowSec);
      return `${valid}#${trKeys}#focus=${this.focusNodeId || "mesh"}#vm=${this.viewMode}#sc=${this.scopeMode}#lw=${lwKey}`;
    }
    async ensureFreshCoverage(nodes, traces) {
      const valid = nodes.filter(
        (n) => typeof n.lat === "number" && typeof n.lon === "number" && !(n.lat === 0 && n.lon === 0)
      );
      if (valid.length === 0) {
        return { coverage: this.cachedCoverage, connectedness: this.cachedConnectedness };
      }
      while (this.solvingCoverage) {
        await this.solvingCoverage;
      }
      const sig = this.computeSignature(valid, traces);
      if (sig === this.cachedSig && this.latestSplatOverlay) {
        const m = window.__mmMap;
        if (m && typeof m.getLayer === "function" && !m.getLayer("mm-splat-layer-0")) {
          this.applySplatToMapLibre(this.latestSplatOverlay);
        }
        return { coverage: this.cachedCoverage, connectedness: this.cachedConnectedness };
      }
      const viewModeSnap = this.viewMode;
      const scopeModeSnap = this.scopeMode;
      const contoursSnap = this.contoursOn;
      const focusSnap = this.focusNodeId;
      const liveWinSnap = this.liveWindowSec;
      this.solvingCoverage = (async () => {
        try {
          const dem = await this.buildDemMapForNodes(valid);
          const res = await this.postWorkerRequest({
            cmd: "solveCoverage",
            nodes: valid,
            traces,
            dem,
            options: {
              focusNodeId: focusSnap,
              rasterSize: 448,
              viewMode: viewModeSnap,
              scopeMode: scopeModeSnap,
              contoursOn: contoursSnap,
              liveWindowSec: liveWinSnap
            }
          });
          this.cachedSig = sig;
          this.cachedCoverage = res.coverage || this.cachedCoverage;
          this.cachedConnectedness = res.connectedness || this.cachedConnectedness;
          const splatRaw = res.splat;
          if (splatRaw && splatRaw.rgba && splatRaw.width > 0) {
            if (this.writeSplatToCanvas(splatRaw)) {
              this.emitSplatState({
                imageDataUrl: "",
                coordinates: splatRaw.coordinates,
                calibration: splatRaw.calibration,
                opacity: this.rasterOpacity,
                contoursGeoJson: splatRaw.contoursGeoJson
              });
            }
          } else {
            this.clearSplatOverlay();
          }
        } catch {
        } finally {
          this.solvingCoverage = null;
        }
      })();
      await this.solvingCoverage;
      return { coverage: this.cachedCoverage, connectedness: this.cachedConnectedness };
    }
    async runRelayPlanner(nodes, traces, sweepsCount, options) {
      const valid = nodes.filter(
        (n) => typeof n.lat === "number" && typeof n.lon === "number" && !(n.lat === 0 && n.lon === 0)
      );
      if (valid.length === 0) {
        return { ok: false, error: "Connect a radio or load GPS mesh nodes first." };
      }
      const isAudit = typeof options.customLat === "number" && typeof options.customLon === "number";
      const key = isAudit ? "" : `${this.computeSignature(valid, traces)}:${sweepsCount}:${options.topK ?? 5}`;
      if (!isAudit && !options.force && key && key === this.lastPlannerKey && this.lastPlannerResult) {
        return this.lastPlannerResult;
      }
      const demNodes = isAudit ? [...valid, { id: "_audit", lat: options.customLat, lon: options.customLon }] : valid;
      const dem = await this.buildDemMapForNodes(demNodes);
      const res = await this.postWorkerRequest({
        cmd: "solvePlanner",
        nodes: valid,
        traces,
        sweepsCount,
        dem,
        options: {
          topK: options.topK ?? 5,
          customLat: options.customLat,
          customLon: options.customLon,
          liveWindowSec: this.liveWindowSec
        }
      });
      const plannerRes = res.result || { ok: false };
      if (!isAudit && plannerRes.ok) {
        this.lastPlannerKey = key;
        this.lastPlannerResult = plannerRes;
      }
      return plannerRes;
    }
  };

  // src/desktop-rf-entry.ts
  (() => {
    const wAny = window;
    if (wAny.Capacitor?.isNativePlatform?.() || wAny.MeshMapsNative) {
      return;
    }
    const rfClient = new RfWorkerClient();
    let lastNodes = [];
    let lastTraces = {};
    let syncInFlight = false;
    let syncQueued = false;
    let lastObservedDomWinVal = (() => {
      try {
        const sel = document.getElementById("selLiveWin");
        return sel ? sel.value : null;
      } catch {
        return null;
      }
    })();
    const syncDomLiveWindowIfChanged = () => {
      try {
        const sel = document.getElementById("selLiveWin");
        if (sel && sel.value !== lastObservedDomWinVal) {
          lastObservedDomWinVal = sel.value;
          return rfClient.setLiveWindowSec(sel.value);
        }
      } catch {
      }
      return false;
    };
    const ensureMapRef = () => {
      const w = window;
      if (!w.__mmMap && w.map && typeof w.map.getSource === "function") {
        w.__mmMap = w.map;
      }
      return w.__mmMap || null;
    };
    const normalizeNodes = (rawList) => {
      if (!Array.isArray(rawList)) return [];
      const out = [];
      for (const item of rawList) {
        if (!item || typeof item !== "object") continue;
        const n = item;
        const lat = Number(n.lat ?? n.latitude);
        const lon = Number(n.lon ?? n.lng ?? n.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) < 1e-4 && Math.abs(lon) < 1e-4) {
          continue;
        }
        const id = String(n.id ?? n.nodeId ?? (typeof n.num === "number" ? `!${n.num.toString(16).padStart(8, "0")}` : "")).trim();
        if (!id) continue;
        out.push({
          id,
          num: typeof n.num === "number" ? n.num : void 0,
          name: typeof n.name === "string" ? n.name : typeof n.longName === "string" ? n.longName : void 0,
          shortName: typeof n.shortName === "string" ? n.shortName : typeof n.short === "string" ? n.short : void 0,
          lat,
          lon,
          alt: typeof n.alt === "number" ? n.alt : typeof n.altitude === "number" ? n.altitude : void 0,
          role: typeof n.role === "string" ? n.role : void 0,
          lastHeard: typeof n.lastHeard === "number" ? n.lastHeard : typeof n.last_heard === "number" ? n.last_heard : void 0,
          ageSec: typeof n.ageSec === "number" ? n.ageSec : void 0,
          snr: typeof n.snr === "number" ? n.snr : null,
          hopsAway: typeof n.hopsAway === "number" ? n.hopsAway : typeof n.hops_away === "number" ? n.hops_away : null,
          isLocalActive: Boolean(n.isLocalActive ?? n.is_local ?? n.isLocal),
          isKing: Boolean(n.isKing ?? n.is_king),
          txDbm: typeof n.txDbm === "number" ? n.txDbm : typeof n.tx_dbm === "number" ? n.tx_dbm : void 0
        });
      }
      return out;
    };
    const normalizeTraces = (rawTraces) => {
      if (!rawTraces || typeof rawTraces !== "object") return {};
      const out = {};
      for (const [k, val] of Object.entries(rawTraces)) {
        if (!val || typeof val !== "object") continue;
        const t = val;
        const snrArr = Array.isArray(t.snrs) ? t.snrs : Array.isArray(t.snrTowards) ? t.snrTowards : void 0;
        out[k] = {
          destId: typeof t.destId === "string" ? t.destId : typeof t.to === "string" ? t.to : typeof t.dest === "string" ? t.dest : k,
          status: typeof t.status === "string" && t.status ? t.status : Array.isArray(t.path) && t.path.length >= 2 ? "traced" : void 0,
          path: Array.isArray(t.path) ? t.path.map(String) : void 0,
          snrs: snrArr ? snrArr.map(Number) : void 0,
          ts: typeof t.ts === "number" ? t.ts : typeof t.updated === "number" ? t.updated : void 0,
          updated: typeof t.updated === "number" ? t.updated : void 0
        };
      }
      return out;
    };
    const pullLiveState = async () => {
      syncDomLiveWindowIfChanged();
      try {
        const direct = window.__mmGetRfInput?.();
        if (direct && Array.isArray(direct.nodes)) {
          if ("liveWindowSec" in direct && direct.liveWindowSec !== void 0) {
            rfClient.setLiveWindowSec(direct.liveWindowSec);
          }
          const nodes = normalizeNodes(direct.nodes);
          const traces = normalizeTraces(direct.traces || {});
          if (nodes.length > 0) {
            lastNodes = nodes;
            lastTraces = traces;
            return { nodes, traces };
          }
        }
      } catch {
      }
      try {
        const resp = await fetch("./api/map-state", { cache: "no-store" });
        if (resp.ok) {
          const data = await resp.json();
          const nodes = normalizeNodes(data.nodes);
          const traces = normalizeTraces(data.traces);
          if (nodes.length > 0) {
            lastNodes = nodes;
            lastTraces = traces;
            return { nodes, traces };
          }
        }
      } catch {
      }
      return { nodes: lastNodes, traces: lastTraces };
    };
    const runCoverageSync = async () => {
      if (syncInFlight) {
        syncQueued = true;
        return;
      }
      syncInFlight = true;
      try {
        ensureMapRef();
        const { nodes, traces } = await pullLiveState();
        if (nodes.length === 0) return;
        await rfClient.ensureFreshCoverage(nodes, traces);
        ensureMapRef();
        rfClient.applySplatToMapLibre();
      } finally {
        syncInFlight = false;
        if (syncQueued) {
          syncQueued = false;
          void runCoverageSync();
        }
      }
    };
    rfClient.onSplatUpdated((state) => {
      ensureMapRef();
      const detail = state ?? {
        cleared: true,
        calibration: {
          emitterCount: 0,
          viewMode: rfClient.viewMode,
          scopeMode: rfClient.scopeMode,
          contoursOn: rfClient.contoursOn,
          liveWindowSec: rfClient.liveWindowSec
        }
      };
      window.dispatchEvent(new CustomEvent("mm-splat-updated", { detail }));
    });
    const api = {
      getRfOptions: () => rfClient.getRfOptions(),
      setRfOptions: async (opts) => {
        const changed = rfClient.setRfOptions(opts);
        if (changed) {
          await runCoverageSync();
        }
      },
      getLiveWindowSec: () => rfClient.getLiveWindowSec(),
      setLiveWindowSec: async (winSec) => {
        const norm = normalizeRfLiveWindowSec(winSec);
        const changed = rfClient.setLiveWindowSec(norm);
        try {
          const sel = document.getElementById("selLiveWin");
          if (sel) {
            const targetVal = norm === null ? "all" : String(norm);
            const hasOpt = Array.from(sel.options).some((o) => o.value === targetVal);
            if (hasOpt && sel.value !== targetVal) {
              sel.value = targetVal;
            }
            lastObservedDomWinVal = sel.value;
          }
        } catch {
        }
        if (changed || !rfClient.getLatestSplatOverlay()) {
          await runCoverageSync();
        }
      },
      setViewMode: async (mode) => {
        await api.setRfOptions({ viewMode: mode });
      },
      setRfViewMode: async (mode) => {
        await api.setRfOptions({ viewMode: mode });
      },
      setTxScope: async (scope) => {
        if (scope !== "my_radio" && rfClient.focusNodeId) {
          rfClient.setFocusNode(null);
        }
        await api.setRfOptions({ scopeMode: scope });
      },
      setRfTxScope: async (scope) => {
        await api.setTxScope(scope);
      },
      setContours: async (on) => {
        await api.setRfOptions({ contoursOn: Boolean(on) });
      },
      setRfContours: async (on) => {
        await api.setContours(on);
      },
      getRasterOpacity: () => rfClient.rasterOpacity,
      setRasterOpacity: (opacity) => {
        ensureMapRef();
        rfClient.setRasterOpacity(opacity);
      },
      getRfOpacity: () => rfClient.rasterOpacity,
      setRfOpacity: (opacity) => {
        ensureMapRef();
        rfClient.setRasterOpacity(opacity);
      },
      getFocusNode: () => rfClient.focusNodeId,
      setFocusNode: async (nodeId) => {
        rfClient.setFocusNode(nodeId);
        if (!nodeId && rfClient.scopeMode === "my_radio") {
          rfClient.setRfOptions({ scopeMode: "reachable" });
          document.querySelectorAll("#mmRfScopeSeg .mm-rf-seg-btn").forEach((b) => {
            const val = b.getAttribute("data-rf-scope") ?? b.getAttribute("data-rf-sc");
            b.classList.toggle("active", val === "reachable");
          });
        }
        await runCoverageSync();
      },
      getRfFocusNode: () => rfClient.focusNodeId,
      setRfFocusNode: async (nodeId) => {
        await api.setFocusNode(nodeId);
      },
      syncSplatVisibility: () => {
        ensureMapRef();
        rfClient.applySplatToMapLibre();
      },
      requestSolve: async () => {
        await runCoverageSync();
      },
      onSplatUpdated: (cb) => {
        rfClient.onSplatUpdated(cb);
      },
      getSplatState: () => rfClient.getLatestSplatOverlay()
    };
    window.MeshMapsDesktopRF = api;
    const scheduleInitialAndPeriodicSync = () => {
      setTimeout(() => void runCoverageSync(), 850);
      setTimeout(() => void runCoverageSync(), 2400);
      setInterval(() => {
        if (!document.hidden) {
          void runCoverageSync();
        }
      }, 8e3);
    };
    window.addEventListener("mm-trace-state-changed", () => {
      setTimeout(() => void runCoverageSync(), 180);
    });
    window.addEventListener("mm-map-state-updated", () => {
      setTimeout(() => void runCoverageSync(), 180);
    });
    window.addEventListener("mm-live-window-changed", () => {
      if (syncDomLiveWindowIfChanged() || !rfClient.getLatestSplatOverlay()) {
        void runCoverageSync();
      }
    });
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", scheduleInitialAndPeriodicSync);
    } else {
      scheduleInitialAndPeriodicSync();
    }
  })();
})();
