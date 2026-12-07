import {
  collectRecentTracedNodeIds,
  DEFAULT_RF_LIVE_WINDOW_SEC,
  getRequiredDemTileCoords,
  isRfNodeLive,
  normalizeRfLiveWindowSec,
  type DemTileMap,
  type RfInputNode,
  type RfScopeMode,
  type RfTraceInput,
  type RfViewMode,
  type SplatCalibrationMeta,
  type SplatRasterLayer,
} from "./rf-solver-core";

const DEM_ZOOM = 11; // ~76m/px at 43°N (automatically steps down to z=10 on extra-wide >95km spans)
const WORKER_REQUEST_TIMEOUT_MS = 45000;

interface PendingWorkerWaiter {
  resolve: (val: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface SplatOverlayState {
  imageDataUrl: string;
  coordinates: [[number, number], [number, number], [number, number], [number, number]];
  calibration: SplatCalibrationMeta;
  opacity: number;
  contoursGeoJson?: Record<string, unknown>;
}

export interface RfDisplayOptions {
  viewMode: RfViewMode;
  scopeMode: RfScopeMode;
  contoursOn: boolean;
  liveWindowSec?: number | null;
}

export function readDomLiveWindowSec(): number | null {
  try {
    const sel = typeof document !== "undefined" ? (document.getElementById("selLiveWin") as HTMLSelectElement | null) : null;
    if (sel && sel.value !== "") {
      return normalizeRfLiveWindowSec(sel.value);
    }
  } catch {
    /* ignore */
  }
  return DEFAULT_RF_LIVE_WINDOW_SEC;
}

function ensureDefaultPresetV382(): void {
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
      "chkRoads",
    ].forEach((id) => localStorage.removeItem("mm_layer_" + id));
    localStorage.setItem("mm_default_preset_v382", "1");
  } catch {
    /* ignore */
  }
}
ensureDefaultPresetV382();

function readStoredViewMode(): RfViewMode {
  try {
    const v = localStorage.getItem("mm_rf_view_mode");
    if (v === "hops" || v === "margin" || v === "dbm") return v;
  } catch {
    /* ignore */
  }
  return "dbm";
}

function readStoredScopeMode(): RfScopeMode {
  try {
    const v = localStorage.getItem("mm_rf_scope_mode");
    if (v === "my_radio" || v === "all_nodes" || v === "reachable") return v;
  } catch {
    /* ignore */
  }
  return "reachable";
}

export class RfWorkerClient {
  private worker: Worker | null = null;
  private seq = 1;
  private pending = new Map<number, PendingWorkerWaiter>();
  private demLru = new Map<string, Float32Array>();

  private cachedSig = "";
  public focusNodeId: string | null = null;
  public viewMode: RfViewMode = readStoredViewMode();
  public scopeMode: RfScopeMode = readStoredScopeMode();
  public liveWindowSec: number | null = readDomLiveWindowSec();
  public contoursOn: boolean = (() => {
    try {
      return localStorage.getItem("mm_rf_contours_on") === "1";
    } catch {
      return false;
    }
  })();
  public rasterOpacity: number = (() => {
    try {
      const raw = localStorage.getItem("mm_rf_splat_opacity");
      if (raw !== null) {
        const n = Number(raw);
        if (Number.isFinite(n) && n >= 0.15 && n <= 1.0) return n;
      }
    } catch {
      /* ignore */
    }
    return 0.5;
  })();
  private latestSplatOverlay: SplatOverlayState | null = null;
  private splatCanvas: HTMLCanvasElement | null = null;
  private quadCanvases: HTMLCanvasElement[] = [];
  private appliedQuadKeys: string[] = [];
  private activeQuadCount = 0;
  private splatRevision = 0;
  private appliedRevision = -1;
  private appliedContoursRev = -1;
  private appliedCoordsKey = "";
  private appliedOpacity = -1;
  private onSplatListeners: Array<(state: SplatOverlayState | null) => void> = [];

  private cachedCoverage: Record<string, unknown> = { type: "FeatureCollection", features: [] };
  private cachedConnectedness: Record<string, unknown> = {
    ok: true,
    score: 0,
    tier: "Insufficient Nodes",
    color: "#94a3b8",
    node_count: 0,
    giant_component: 0,
    pillars: { reachability: 0, link_quality: 0, spof_resilience: 0, hop_efficiency: 0, king_backbone: 0 },
  };
  private solvingCoverage: Promise<void> | null = null;
  private lastPlannerKey = "";
  private lastPlannerResult: Record<string, unknown> | null = null;

  public onSplatUpdated(cb: (state: SplatOverlayState | null) => void): void {
    this.onSplatListeners.push(cb);
    if (this.latestSplatOverlay) {
      cb(this.latestSplatOverlay);
    }
  }

  public getLatestSplatOverlay(): SplatOverlayState | null {
    return this.latestSplatOverlay;
  }

  public setFocusNode(nodeId: string | null): void {
    const norm = nodeId ? nodeId.trim().toLowerCase() : null;
    if (this.focusNodeId === norm) return;
    this.focusNodeId = norm;
    this.cachedSig = "";
  }

  public getLiveWindowSec(): number | null {
    return this.liveWindowSec;
  }

  public setLiveWindowSec(winSec: number | string | null | undefined): boolean {
    const next = normalizeRfLiveWindowSec(winSec);
    if (next === this.liveWindowSec) return false;
    this.liveWindowSec = next;
    this.cachedSig = "";
    return true;
  }

  public getRfOptions(): RfDisplayOptions {
    return {
      viewMode: this.viewMode,
      scopeMode: this.scopeMode,
      contoursOn: this.contoursOn,
      liveWindowSec: this.liveWindowSec,
    };
  }

  public setRfOptions(opts: Partial<RfDisplayOptions>): boolean {
    let needResolve = false;
    if ("liveWindowSec" in opts && opts.liveWindowSec !== undefined) {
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
        /* ignore */
      }
    }
    if (opts.scopeMode && opts.scopeMode !== this.scopeMode) {
      this.scopeMode = opts.scopeMode;
      needResolve = true;
      try {
        localStorage.setItem("mm_rf_scope_mode", opts.scopeMode);
      } catch {
        /* ignore */
      }
    }
    if (typeof opts.contoursOn === "boolean" && opts.contoursOn !== this.contoursOn) {
      this.contoursOn = opts.contoursOn;
      try {
        localStorage.setItem("mm_rf_contours_on", opts.contoursOn ? "1" : "0");
      } catch {
        /* ignore */
      }
      // Instant 0ms MapLibre toggle using precomputed Marching-Squares vector contours!
      if (this.latestSplatOverlay) {
        this.applySplatToMapLibre(this.latestSplatOverlay);
        for (const cb of this.onSplatListeners) {
          try {
            cb(this.latestSplatOverlay);
          } catch {
            /* ignore */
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

  public setRasterOpacity(opacity: number): void {
    const clamped = Math.round(Math.max(0.15, Math.min(1.0, opacity)) * 100) / 100;
    this.rasterOpacity = clamped;
    try {
      localStorage.setItem("mm_rf_splat_opacity", String(clamped));
    } catch {
      /* ignore */
    }
    if (this.latestSplatOverlay) {
      this.latestSplatOverlay = { ...this.latestSplatOverlay, opacity: clamped };
      this.applySplatToMapLibre(this.latestSplatOverlay);
      for (const cb of this.onSplatListeners) {
        try {
          cb(this.latestSplatOverlay);
        } catch {
          /* ignore */
        }
      }
    }
  }

  private emitSplatState(next: SplatOverlayState | null): void {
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
        /* ignore */
      }
    }
  }

  private hideSplatOnMapLibre(): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m = (window as unknown as { __mmMap?: any }).__mmMap;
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
      /* style transitioning */
    }
  }

  public clearSplatOverlay(): void {
    this.emitSplatState(null);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private invalidateTerrainRtt(m: any): void {
    try {
      if (m?.terrain?.sourceCache && typeof m.terrain.sourceCache.freeRtt === "function") {
        m.terrain.sourceCache.freeRtt();
      }
    } catch {
      /* ignore */
    }
  }

  private buildMercatorTileQuads(
    coords: [[number, number], [number, number], [number, number], [number, number]]
  ): Array<{
    key: string;
    coordinates: [[number, number], [number, number], [number, number], [number, number]];
    sx: number;
    sy: number;
    sw: number;
    sh: number;
    dx: number;
    dy: number;
    dw: number;
    dh: number;
  }> {
    if (!this.splatCanvas) return [];
    const west = coords[0][0];
    const north = coords[0][1];
    const east = coords[1][0];
    const south = coords[2][1];

    const lonToMercX = (lon: number) => (lon + 180.0) / 360.0;
    const latToMercY = (lat: number) => {
      const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
      const rad = (clamped * Math.PI) / 180.0;
      return (1.0 - Math.log(Math.tan(rad) + 1.0 / Math.cos(rad)) / Math.PI) * 0.5;
    };
    const mercXToLon = (mx: number) => mx * 360.0 - 180.0;
    const mercYToLat = (my: number) =>
      (180.0 / Math.PI) * (2.0 * Math.atan(Math.exp((1.0 - 2.0 * my) * Math.PI)) - Math.PI * 0.5);

    const mx0 = lonToMercX(west);
    const mx1 = lonToMercX(east);
    const my0 = latToMercY(north);
    const my1 = latToMercY(south);
    const dMx = Math.max(1e-7, mx1 - mx0);
    const dMy = Math.max(1e-7, my1 - my0);
    const span = Math.max(dMx, dMy);

    // Choose Mercator tile zoom z such that span <= 2^(-z), guaranteeing at most 2x2 = 4 tiles
    // and locking every CanvasSource strictly inside [0..8192] of its canonical tileID for 3D Terrain draping!
    const z = Math.max(3, Math.min(12, Math.floor(-Math.log(span) / Math.LN2)));
    const scale = Math.pow(2, z);
    const maxIdx = scale - 1;
    const tx0 = Math.max(0, Math.min(maxIdx, Math.floor(mx0 * scale)));
    const tx1 = Math.max(tx0, Math.min(maxIdx, Math.min(tx0 + 1, Math.floor(Math.max(mx0, mx1 - 1e-12) * scale))));
    const ty0 = Math.max(0, Math.min(maxIdx, Math.floor(my0 * scale)));
    const ty1 = Math.max(ty0, Math.min(ty0 + 1, Math.min(maxIdx, Math.floor(Math.max(my0, my1 - 1e-12) * scale))));

    const srcW = this.splatCanvas.width;
    const srcH = this.splatCanvas.height;
    // IMPORTANT: Must NOT be a power-of-two (e.g. 480, NOT 512)!
    // MapLibre's Texture.bind() sets gl.LINEAR_MIPMAP_NEAREST whenever isSizePowerOfTwo() is true,
    // even though CanvasSource creates textures with useMipmap=false, making 512x512 WebGL textures mipmap-incomplete (invisible)!
    const tilePx = 480;
    const eps = 1e-9;
    const out: Array<{
      key: string;
      coordinates: [[number, number], [number, number], [number, number], [number, number]];
      sx: number;
      sy: number;
      sw: number;
      sh: number;
      dx: number;
      dy: number;
      dw: number;
      dh: number;
    }> = [];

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
            [qW, qS],
          ],
          sx: ((ovMx0 - mx0) / dMx) * srcW,
          sy: ((ovMy0 - my0) / dMy) * srcH,
          sw: ((ovMx1 - ovMx0) / dMx) * srcW,
          sh: ((ovMy1 - ovMy0) / dMy) * srcH,
          dx: ((ovMx0 - tMx0) / (tMx1 - tMx0)) * tilePx,
          dy: ((ovMy0 - tMy0) / (tMy1 - tMy0)) * tilePx,
          dw: ((ovMx1 - ovMx0) / (tMx1 - tMx0)) * tilePx,
          dh: ((ovMy1 - ovMy0) / (tMy1 - tMy0)) * tilePx,
        });
      }
    }
    return out;
  }

  public applySplatToMapLibre(state: SplatOverlayState | null = this.latestSplatOverlay): void {
    if (!state || !this.splatCanvas) {
      if (!state) this.hideSplatOnMapLibre();
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m = (window as unknown as { __mmMap?: any }).__mmMap;
    if (!m || typeof m.getSource !== "function") return;

    const rfChecked = Boolean((document.getElementById("chkRf") as HTMLInputElement | null)?.checked ?? true);
    const vis = rfChecked ? "visible" : "none";

    try {
      if (typeof m.isStyleLoaded === "function" && !m.isStyleLoaded()) {
        setTimeout(() => this.applySplatToMapLibre(state), 250);
        return;
      }

      // Clean up legacy single-source layer if present
      if (m.getLayer("mm-splat-layer")) m.removeLayer("mm-splat-layer");
      if (m.getSource("mm-splat-src")) m.removeSource("mm-splat-src");

      const quads = this.buildMercatorTileQuads(state.coordinates);
      const coordsKey = quads.map((q) => q.key).join("|") + "::" + state.coordinates.map((c) => `${c[0].toFixed(5)},${c[1].toFixed(5)}`).join("|");
      const revChanged = this.appliedRevision !== this.splatRevision;
      const coordsChanged = this.appliedCoordsKey !== coordsKey;
      const opacityChanged = Math.abs(this.appliedOpacity - state.opacity) > 1e-4;
      let anyTextureOrPaintUpdated = false;

      // Remove any surplus quad layers/sources if quad count shrank (e.g. 4 -> 2)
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

      const layers = (m.getStyle?.()?.layers || []) as Array<{ id: string; type: string }>;
      // Insert ABOVE all water/watershed/landuse/landcover fills & waterways, and BELOW basemap roads, buildings & labels!
      let lastSurfaceIdx = -1;
      for (let i = 0; i < layers.length; i++) {
        const lid = layers[i].id || "";
        if (
          lid.startsWith("rf-") ||
          lid.startsWith("paths-") ||
          lid.startsWith("los-") ||
          lid.startsWith("mm-")
        ) {
          continue;
        }
        if (
          layers[i].type === "background" ||
          (layers[i].type !== "symbol" &&
            /^(water|waterway|water_|ocean|lake|river|landcover|landuse|earth|park|wetland|glacier|sand|grass|forest|runway|aeroway|roads_runway|roads_taxiway)/i.test(lid))
        ) {
          lastSurfaceIdx = i;
        }
      }
      const beforeId =
        layers.find(
          (l, idx) =>
            idx > lastSurfaceIdx &&
            (l.type === "line" || l.type === "symbol" || l.type === "fill-extrusion" || /building/i.test(l.id)) &&
            !l.id.startsWith("rf-") &&
            !l.id.startsWith("paths-") &&
            !l.id.startsWith("los-") &&
            !l.id.startsWith("mm-rf-") &&
            !l.id.startsWith("mm-splat-")
        )?.id ||
        layers.find(
          (l) =>
            (l.type === "symbol" || l.type === "fill-extrusion") &&
            !l.id.startsWith("mm-")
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
            animate: false,
          });
          const createdSrc = m.getSource(sid);
          if (createdSrc && typeof createdSrc.loadTile === "function") {
            const origLoadTile = createdSrc.loadTile.bind(createdSrc);
            // Prevent wrap=-1/+1 world copies from stacking 3x opacity inside MapLibre's 3D Terrain RenderToTexture!
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createdSrc.loadTile = async (tile: any) => {
              if (tile?.tileID && tile.tileID.wrap !== 0) {
                tile.state = "errored";
                return;
              }
              return origLoadTile(tile);
            };
            // Clean any already-queued wrapped tiles from initial addSource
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
                "raster-fade-duration": 0,
              },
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

      // Crisp screen-space Marching-Squares iso-dBm vector contour rings + topo dBm labels
      const contoursVis = rfChecked && this.contoursOn ? "visible" : "none";
      const fc = state.contoursGeoJson || { type: "FeatureCollection", features: [] };
      const existingContSrc = m.getSource("mm-rf-contours-src");
      if (!existingContSrc) {
        m.addSource("mm-rf-contours-src", { type: "geojson", data: fc, tolerance: 0.08 });
        this.appliedContoursRev = this.splatRevision;
        const layersNow = (m.getStyle?.()?.layers || []) as Array<{ id: string; type: string }>;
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
              "line-blur": 0.55,
            },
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
              "line-blur": 0.2,
            },
          },
          contBeforeId
        );
        const firstSymbolWithFont = (m.getStyle?.()?.layers || []).find(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (l: any) => l.type === "symbol" && Array.isArray(l.layout?.["text-font"])
        );
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const fontStack = (firstSymbolWithFont as any)?.layout?.["text-font"];
        const labelLayout: Record<string, unknown> = {
          visibility: contoursVis,
          "symbol-placement": "line",
          "symbol-spacing": 240,
          "text-max-angle": 30,
          "text-field": ["get", "label"],
          "text-size": 10.5,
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
              "text-halo-width": 1.8,
            },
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
      /* style transitioning */
    }
  }

  private writeSplatToCanvas(splat: SplatRasterLayer): boolean {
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

  private ensureWorker(): Worker {
    if (!this.worker) {
      const w = new Worker("./rf-worker.js?v=20261206_100500");
      w.onmessage = (ev: MessageEvent) => {
        const msg = ev.data || {};
        const waiter = this.pending.get(msg.id);
        if (!waiter) return;
        clearTimeout(waiter.timer);
        this.pending.delete(msg.id);
        if (msg.ok) waiter.resolve(msg);
        else waiter.reject(new Error(msg.error || "RF Worker error"));
      };
      const failAllPending = (reason: string) => {
        if (this.worker === w) {
          this.worker = null;
        }
        try {
          w.terminate();
        } catch {
          /* ignore */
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

  private postWorkerRequest(
    payload: Record<string, unknown>,
    timeoutMs: number = WORKER_REQUEST_TIMEOUT_MS
  ): Promise<Record<string, unknown>> {
    const w = this.ensureWorker();
    const id = this.seq++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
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
          /* ignore */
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

  private async decodeDemTile(z: number, x: number, y: number): Promise<Float32Array | null> {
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
        const elev = r * 256.0 + g + b / 256.0 - 32768.0;
        out[i] = elev < -500 ? -500 : elev > 9000 ? 9000 : elev;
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

  private async buildDemMapForNodes(nodes: RfInputNode[]): Promise<DemTileMap> {
    const coords = getRequiredDemTileCoords(nodes, DEM_ZOOM, 0.48, 0.65, this.focusNodeId);
    const activeZ = coords[0]?.z ?? DEM_ZOOM;
    const tiles: Record<string, Float32Array> = {};
    let elevSum = 0.0;
    let elevCnt = 0;
    await Promise.all(
      coords.map(async ({ z, x, y }) => {
        const arr = await this.decodeDemTile(z, x, y);
        if (arr) {
          tiles[`${z}/${x}/${y}`] = arr;
          elevSum += arr[32896]; // center pixel sample
          elevCnt++;
        }
      })
    );
    const fallbackElevM = elevCnt > 0 ? elevSum / elevCnt : 165.0;
    return { zoom: activeZ, tiles, fallbackElevM };
  }

  private computeSignature(nodes: RfInputNode[], traces: Record<string, RfTraceInput>): string {
    const nowSec = Math.floor(Date.now() / 1000);
    const tracedIds = collectRecentTracedNodeIds(traces, this.liveWindowSec, nowSec);
    const valid = nodes
      .filter((n) => typeof n.lat === "number" && typeof n.lon === "number" && !(n.lat === 0 && n.lon === 0))
      .map(
        (n) =>
          `${n.id}:${n.lat.toFixed(4)}:${n.lon.toFixed(4)}:${n.isKing ? 1 : 0}:${
            typeof n.snr === "number" ? Math.round(n.snr) : "x"
          }:${n.hopsAway ?? "x"}:L${isRfNodeLive(n, this.liveWindowSec, tracedIds, nowSec) ? 1 : 0}`
      )
      .sort()
      .join("|");
    const trKeys = Object.entries(traces || {})
      .filter(([, t]) => t?.status === "traced" || t?.status === "failed")
      .map(([k, t]) => `${k}:${t.status}:${(t.path || []).join(">")}`)
      .sort()
      .join("|");
    const lwKey = this.liveWindowSec === null ? "all" : String(this.liveWindowSec);
    return `${valid}#${trKeys}#focus=${this.focusNodeId || "mesh"}#vm=${this.viewMode}#sc=${this.scopeMode}#lw=${lwKey}`;
  }

  public async ensureFreshCoverage(
    nodes: RfInputNode[],
    traces: Record<string, RfTraceInput>
  ): Promise<{ coverage: Record<string, unknown>; connectedness: Record<string, unknown> }> {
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
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const m = (window as unknown as { __mmMap?: any }).__mmMap;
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
            liveWindowSec: liveWinSnap,
          },
        });

        this.cachedSig = sig;
        this.cachedCoverage = (res.coverage as Record<string, unknown>) || this.cachedCoverage;
        this.cachedConnectedness = (res.connectedness as Record<string, unknown>) || this.cachedConnectedness;

        const splatRaw = res.splat as SplatRasterLayer | null | undefined;
        if (splatRaw && splatRaw.rgba && splatRaw.width > 0) {
          if (this.writeSplatToCanvas(splatRaw)) {
            this.emitSplatState({
              imageDataUrl: "",
              coordinates: splatRaw.coordinates,
              calibration: splatRaw.calibration,
              opacity: this.rasterOpacity,
              contoursGeoJson: splatRaw.contoursGeoJson,
            });
          }
        } else {
          this.clearSplatOverlay();
        }
      } catch {
        /* retain last good coverage */
      } finally {
        this.solvingCoverage = null;
      }
    })();

    await this.solvingCoverage;
    return { coverage: this.cachedCoverage, connectedness: this.cachedConnectedness };
  }

  public async runRelayPlanner(
    nodes: RfInputNode[],
    traces: Record<string, RfTraceInput>,
    sweepsCount: number,
    options: { topK?: number; force?: boolean; customLat?: number; customLon?: number }
  ): Promise<Record<string, unknown>> {
    const valid = nodes.filter(
      (n) => typeof n.lat === "number" && typeof n.lon === "number" && !(n.lat === 0 && n.lon === 0)
    );
    if (valid.length === 0) {
      return { ok: false, error: "Connect a radio or load GPS mesh nodes first." };
    }

    const isAudit = typeof options.customLat === "number" && typeof options.customLon === "number";
    const key = isAudit
      ? ""
      : `${this.computeSignature(valid, traces)}:${sweepsCount}:${options.topK ?? 5}`;
    if (!isAudit && !options.force && key && key === this.lastPlannerKey && this.lastPlannerResult) {
      return this.lastPlannerResult;
    }

    const demNodes = isAudit
      ? [...valid, { id: "_audit", lat: options.customLat!, lon: options.customLon! }]
      : valid;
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
        liveWindowSec: this.liveWindowSec,
      },
    });

    const plannerRes = (res.result as Record<string, unknown>) || { ok: false };
    if (!isAudit && plannerRes.ok) {
      this.lastPlannerKey = key;
      this.lastPlannerResult = plannerRes;
    }
    return plannerRes;
  }
}
