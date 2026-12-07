/**
 * MeshMaps On-Device 906.875 MHz RF Engine, 5-Pillar Connectedness Scorer & Optimal KING Site Planner.
 * Pure TypeScript + Float32Array port of `rf-engine/rf_engine.py`, `mesh_pathing.py`, and `relay_planner.py`.
 */

export const FREQ_MHZ = 906.875; // US LongFast Slot 20
export const LAMBDA_M = 299.792458 / FREQ_MHZ;
export const REFF_M = (6371000.0 * 4.0) / 3.0;
export const MAX_RANGE_KM = 18.0;
export const KING_MAX_RANGE_KM = 40.0;
export const LORA_SENSITIVITY_DBM = -131.0;
export const DEADSPOT_KM = 8.5;
export const BASE_CLUTTER_DB = 6.5;
export const DEFAULT_TX_DBM = 22.0;
export const ANT_GAIN_DB = 5.15;
export const MISC_LOSS_DB = 2.0;
export const TX_AGL_M = 5.5;
export const RX_AGL_M = 1.8;
export const MAST_HEIGHTS_M = [3, 6, 9, 12, 15, 18, 24, 30];
export const DEFAULT_RF_LIVE_WINDOW_SEC = 7200; // 2 Hours (Optimal · 6σ)

const FSPL_CONST = 32.45 + 20.0 * Math.log10(FREQ_MHZ);

export type RfViewMode = "dbm" | "hops" | "margin";
export type RfScopeMode = "reachable" | "my_radio" | "all_nodes";

export interface SplatCalibrationMeta {
  anchoredLinks: number;
  calibratedNodes: number;
  medianResidualDb: number;
  meanErpDeltaDb: number;
  mode: "viewshed" | "reachable_mesh";
  viewMode: RfViewMode;
  scopeMode: RfScopeMode;
  contoursOn: boolean;
  liveWindowSec: number | null;
  focusNodeId?: string;
  focusNodeName?: string;
  emitterCount: number;
}

export interface SplatRasterLayer {
  width: number;
  height: number;
  /** MapLibre ImageSource 4-corner coordinates: [NW, NE, SE, SW] as [lon, lat] */
  coordinates: [[number, number], [number, number], [number, number], [number, number]];
  rgba: Uint8ClampedArray;
  bounds: { minLat: number; maxLat: number; minLon: number; maxLon: number };
  calibration: SplatCalibrationMeta;
  contoursGeoJson: Record<string, unknown>;
}

export interface RfInputNode {
  id: string;
  num?: number;
  name?: string;
  shortName?: string;
  lat: number;
  lon: number;
  alt?: number;
  role?: string;
  lastHeard?: number;
  ageSec?: number;
  snr?: number | null;
  hopsAway?: number | null;
  isLocalActive?: boolean;
  isKing?: boolean;
  _rfProvenLive?: boolean;
  txDbm?: number;
}

export interface RfTraceInput {
  destId?: string;
  status?: string;
  path?: string[];
  snrs?: number[];
  ts?: number;
  updated?: number;
}

export function normalizeRfLiveWindowSec(raw: unknown): number | null {
  if (raw === undefined) return DEFAULT_RF_LIVE_WINDOW_SEC;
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

export function collectRecentTracedNodeIds(
  traces: Record<string, RfTraceInput> | undefined,
  liveWindowSec: number | null,
  nowSec: number
): Set<string> {
  const tracedIds = new Set<string>();
  for (const tr of Object.values(traces || {})) {
    if (!tr || tr.status !== "traced" || !Array.isArray(tr.path) || tr.path.length < 2) continue;
    const rawTs =
      typeof tr.ts === "number"
        ? tr.ts
        : typeof tr.updated === "number"
        ? tr.updated
        : 0;
    const trSec = rawTs > 1e11 ? rawTs / 1000 : rawTs;
    if (liveWindowSec !== null && trSec > 0 && Math.max(0, nowSec - trSec) > liveWindowSec) {
      continue;
    }
    for (const pid of tr.path) {
      if (pid) tracedIds.add(String(pid).toLowerCase());
    }
  }
  return tracedIds;
}

export function isRfNodeLive(
  node: RfInputNode | null | undefined,
  liveWindowSec: number | null,
  recentTracedIds: Set<string>,
  nowSec: number
): boolean {
  if (!node) return false;
  if (node.isLocalActive) return true;
  if (liveWindowSec === null) return true;
  if (node._rfProvenLive) return true;
  if (recentTracedIds.has(node.id.toLowerCase())) return true;
  const rawLh = typeof node.lastHeard === "number" ? node.lastHeard : 0;
  if (Number.isFinite(rawLh) && rawLh > 0) {
    const lhSec = rawLh > 1e11 ? rawLh / 1000 : rawLh;
    return Math.max(0, nowSec - lhSec) <= liveWindowSec;
  }
  if (typeof node.ageSec === "number" && Number.isFinite(node.ageSec)) {
    return node.ageSec >= 0 && node.ageSec <= liveWindowSec;
  }
  return false;
}

export interface DemTileMap {
  zoom: number;
  /** Keyed by `${z}/${x}/${y}`, each value is a 256*256 Float32Array of elevation meters */
  tiles: Record<string, Float32Array>;
  fallbackElevM?: number;
}

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = Math.PI / 180.0;
  const p1 = lat1 * toRad;
  const p2 = lat2 * toRad;
  const dp = (lat2 - lat1) * toRad;
  const dl = (lon2 - lon1) * toRad;
  const s1 = Math.sin(dp * 0.5);
  const s2 = Math.sin(dl * 0.5);
  const a = s1 * s1 + Math.cos(p1) * Math.cos(p2) * s2 * s2;
  return 6371.0 * 2.0 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0.0, 1.0 - a)));
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function lonLatToTileXY(lat: number, lon: number, z: number): { tx: number; ty: number; px: number; py: number } {
  const n = 1 << z;
  const wrappedLon = ((((lon + 180.0) % 360.0) + 360.0) % 360.0) - 180.0;
  const fx = clamp(((wrappedLon + 180.0) / 360.0) * n, 0.0, n - 1e-7);
  const latRad = (clamp(lat, -85.05112878, 85.05112878) * Math.PI) / 180.0;
  const fy = clamp(((1.0 - Math.log(Math.tan(latRad) + 1.0 / Math.cos(latRad)) / Math.PI) * 0.5) * n, 0.0, n - 1e-7);
  const tx = clamp(Math.floor(fx), 0, n - 1);
  const ty = clamp(Math.floor(fy), 0, n - 1);
  const px = clamp((fx - tx) * 256.0 - 0.5, 0.0, 255.0);
  const py = clamp((fy - ty) * 256.0 - 0.5, 0.0, 255.0);
  return { tx, ty, px, py };
}

export function getRequiredDemTileCoords(
  nodes: RfInputNode[],
  z = 11,
  padDegLat = 0.48,
  padDegLon = 0.65,
  focusNodeId?: string | null
): Array<{ z: number; x: number; y: number }> {
  if (!nodes.length) return [];
  const focusClean = (focusNodeId || "").trim().toLowerCase();
  const focusNode = focusClean ? nodes.find((n) => n.id.toLowerCase() === focusClean) : undefined;
  const sortedLats = nodes.map((n) => n.lat).sort((a, b) => a - b);
  const sortedLons = nodes.map((n) => n.lon).sort((a, b) => a - b);
  const local = focusNode || nodes.find((n) => n.isLocalActive);
  const refLat = local ? local.lat : sortedLats[Math.floor(sortedLats.length / 2)];
  const refLon = local ? local.lon : sortedLons[Math.floor(sortedLons.length / 2)];
  const inRegion = focusNode
    ? [focusNode]
    : nodes.filter((n) => haversineKm(refLat, refLon, n.lat, n.lon) <= 68.0);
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

  // Step down cleanly from z=11 (~76m) to z=10 (~152m) if the regional span exceeds 132 tiles so outer bounds are NEVER truncated!
  let useZ = z;
  let tl = lonLatToTileXY(maxLat + padDegLat, minLon - padDegLon, useZ);
  let br = lonLatToTileXY(minLat - padDegLat, maxLon + padDegLon, useZ);
  const totalAtZ = (br.tx - tl.tx + 1) * (br.ty - tl.ty + 1);
  if (totalAtZ > 132 && useZ > 10) {
    useZ = 10;
    tl = lonLatToTileXY(maxLat + padDegLat, minLon - padDegLon, useZ);
    br = lonLatToTileXY(minLat - padDegLat, maxLon + padDegLon, useZ);
  }

  const out: Array<{ z: number; x: number; y: number }> = [];
  for (let y = tl.ty; y <= br.ty; y++) {
    for (let x = tl.tx; x <= br.tx; x++) {
      out.push({ z: useZ, x, y });
      if (out.length >= 160) return out;
    }
  }
  return out;
}

export function sampleDemBilinear(lat: number, lon: number, dem: DemTileMap): number {
  const z = dem.zoom;
  const { tx, ty, px, py } = lonLatToTileXY(lat, lon, z);
  const tile = dem.tiles[`${z}/${tx}/${ty}`];
  if (!tile || tile.length < 65536) {
    // Seamlessly clamp to nearest loaded neighbor tile's edge pixel so uncached outer tiles NEVER create artificial elevation cliffs!
    for (let r = 1; r <= 2; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
          const nTile = dem.tiles[`${z}/${tx + dx}/${ty + dy}`];
          if (nTile && nTile.length >= 65536) {
            const cx = dx < 0 ? 255 : dx > 0 ? 0 : Math.round(px);
            const cy = dy < 0 ? 255 : dy > 0 ? 0 : Math.round(py);
            return nTile[cy * 256 + cx];
          }
        }
      }
    }
    return dem.fallbackElevM ?? 165.0;
  }

  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const x1 = x0 < 255 ? x0 + 1 : 255;
  const y1 = y0 < 255 ? y0 + 1 : 255;
  const wx = px - x0;
  const wy = py - y0;

  const v00 = tile[y0 * 256 + x0];
  const v10 = tile[y0 * 256 + x1];
  const v01 = tile[y1 * 256 + x0];
  const v11 = tile[y1 * 256 + x1];

  const top = v00 * (1.0 - wx) + v10 * wx;
  const bot = v01 * (1.0 - wx) + v11 * wx;
  return top * (1.0 - wy) + bot * wy;
}

export function knifeEdgeDb(v: number): number {
  if (v <= -0.78) return 0.0;
  const vm = v - 0.1;
  const loss = 6.9 + 20.0 * Math.log10(Math.sqrt(vm * vm + 1.0) + vm);
  return loss > 0.0 ? loss : 0.0;
}

/**
 * Single-ray 2-edge Deygout knife-edge diffraction loss (exact scalar match to `deygout_2edge_loss` in `rf_engine.py`).
 */
export function deygout2EdgeRayLoss(
  prof: Float32Array,
  steps: number,
  hTx: number,
  hRx: number,
  distM: number
): number {
  const dm = Math.max(distM, 25.0);
  let vmax1 = -99.0;
  let kIdx = 0;

  // Re-usable Earth-curved profile along ray
  for (let s = 1; s < steps - 1; s++) {
    const t = s / (steps - 1);
    const d1 = dm * t;
    const d2 = dm * (1.0 - t);
    const curv = (d1 * d2) / (2.0 * REFF_M);
    const hSurf = prof[s] + curv;
    const los = hTx * (1.0 - t) + hRx * t;
    const obs = hSurf - los;
    const denom = Math.max(LAMBDA_M * d1 * d2, 1e-3);
    const v1 = obs * Math.sqrt((2.0 * dm) / denom);
    if (v1 > vmax1) {
      vmax1 = v1;
      kIdx = s;
    }
  }

  const loss1 = knifeEdgeDb(vmax1);
  let loss2 = 0.0;

  if (vmax1 > -0.5 && kIdx < steps - 3) {
    const tk = kIdx / (steps - 1);
    const d1k = dm * tk;
    const d2k = dm * (1.0 - tk);
    const hk = prof[kIdx] + (d1k * d2k) / (2.0 * REFF_M);
    const subD = Math.max(dm * (1.0 - tk), 2.0);
    const denomSpan = Math.max(1.0 - tk, 1e-4);
    let vmax2 = -5.0;

    for (let j = kIdx + 1; j < steps - 1; j++) {
      const tj = j / (steps - 1);
      const frac = (tj - tk) / denomSpan;
      const d1j = dm * tj;
      const d2j = dm * (1.0 - tj);
      const hj = prof[j] + (d1j * d2j) / (2.0 * REFF_M);
      const subLos = hk * (1.0 - frac) + hRx * frac;
      const s1 = Math.max(subD * frac, 1.0);
      const s2 = Math.max(subD * (1.0 - frac), 1.0);
      const v2 = (hj - subLos) * Math.sqrt((2.0 * subD) / Math.max(LAMBDA_M * s1 * s2, 1e-3));
      if (v2 > vmax2) vmax2 = v2;
    }
    loss2 = knifeEdgeDb(vmax2) * 0.75;
  }

  return loss1 + loss2;
}

function clusterNodes(nodes: RfInputNode[], radiusKm = 30.0): RfInputNode[][] {
  const clusters: RfInputNode[][] = [];
  const used = new Uint8Array(nodes.length);
  for (let i = 0; i < nodes.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const grp = [nodes[i]];
    const q = [nodes[i]];
    while (q.length > 0) {
      const cur = q.pop()!;
      for (let j = 0; j < nodes.length; j++) {
        if (!used[j] && haversineKm(cur.lat, cur.lon, nodes[j].lat, nodes[j].lon) <= radiusKm) {
          used[j] = 1;
          grp.push(nodes[j]);
          q.push(nodes[j]);
        }
      }
    }
    clusters.push(grp);
  }
  return clusters;
}

/**
 * Fast Marching-Squares Iso-Band Contour Extractor -> GeoJSON MultiPolygon Feature.
 * Extracts filled bands `lo <= z < hi` on an `nx * ny` grid cleanly for MapLibre GL fill layers.
 */
function extractIsoBandMultiPolygon(
  lons: Float32Array,
  lats: Float32Array,
  zGrid: Float32Array,
  nx: number,
  ny: number,
  lo: number,
  hi: number,
  tier: string
): Record<string, unknown> | null {
  // Coarsen 2x (`90x90`) for ultra-clean vector polygon rings with tiny vertex count on mobile WebGL
  const step = 2;
  const cx = Math.floor((nx - 1) / step);
  const cy = Math.floor((ny - 1) / step);
  if (cx < 2 || cy < 2) return null;

  const mask = new Uint8Array(cx * cy);
  let activeCells = 0;
  for (let j = 0; j < cy; j++) {
    const sy = j * step;
    for (let i = 0; i < cx; i++) {
      const sx = i * step;
      // Sample 2x2 sub-block max so narrow ridge corridors never vanish
      let v = zGrid[sy * nx + sx];
      const v2 = zGrid[sy * nx + sx + 1];
      const v3 = zGrid[(sy + 1) * nx + sx];
      const v4 = zGrid[(sy + 1) * nx + sx + 1];
      if (v2 > v) v = v2;
      if (v3 > v) v = v3;
      if (v4 > v) v = v4;
      if (v >= lo && v < hi) {
        mask[j * cx + i] = 1;
        activeCells++;
      }
    }
  }
  if (activeCells === 0) return null;

  // Build directed boundary half-edges around active cells on vertex lattice (0..cx) x (0..cy)
  // Vertex ID = vy * (cx + 1) + vx
  const stride = cx + 1;
  const nextEdges = new Map<number, number[]>();
  const addEdge = (x0: number, y0: number, x1: number, y1: number) => {
    const u = y0 * stride + x0;
    const v = y1 * stride + x1;
    let list = nextEdges.get(u);
    if (!list) {
      list = [];
      nextEdges.set(u, list);
    }
    list.push(v);
  };

  for (let j = 0; j < cy; j++) {
    for (let i = 0; i < cx; i++) {
      if (!mask[j * cx + i]) continue;
      // Bottom (j == 0 or neighbor j-1 == 0): (i, j) -> (i+1, j)
      if (j === 0 || !mask[(j - 1) * cx + i]) addEdge(i, j, i + 1, j);
      // Right (i == cx-1 or neighbor i+1 == 0): (i+1, j) -> (i+1, j+1)
      if (i === cx - 1 || !mask[j * cx + (i + 1)]) addEdge(i + 1, j, i + 1, j + 1);
      // Top (j == cy-1 or neighbor j+1 == 0): (i+1, j+1) -> (i, j+1)
      if (j === cy - 1 || !mask[(j + 1) * cx + i]) addEdge(i + 1, j + 1, i, j + 1);
      // Left (i == 0 or neighbor i-1 == 0): (i, j+1) -> (i, j)
      if (i === 0 || !mask[j * cx + (i - 1)]) addEdge(i, j + 1, i, j);
    }
  }

  const gridToLon = (gx: number): number => {
    const idx = clamp(Math.round(gx * step), 0, nx - 1);
    return Math.round(lons[idx] * 1e5) / 1e5;
  };
  const gridToLat = (gy: number): number => {
    const idx = clamp(Math.round(gy * step), 0, ny - 1);
    return Math.round(lats[idx] * 1e5) / 1e5;
  };

  const polygons: number[][][][] = [];

  for (const [startU, list] of nextEdges.entries()) {
    while (list.length > 0) {
      const ringGrid: Array<[number, number]> = [];
      let cur = startU;
      let guard = 0;
      while (guard++ < 25000) {
        const vx = cur % stride;
        const vy = Math.floor(cur / stride);
        ringGrid.push([vx, vy]);
        const curOut = nextEdges.get(cur);
        if (!curOut || curOut.length === 0) break;
        const nxt = curOut.pop()!;
        if (nxt === startU) {
          ringGrid.push([startU % stride, Math.floor(startU / stride)]);
          break;
        }
        cur = nxt;
      }
      if (ringGrid.length >= 4) {
        // Chaikin corner-smoothing pass (1 iteration) so pixel steps become smooth organic RF contours!
        const opened = ringGrid.slice(0, -1);
        const smoothed: Array<[number, number]> = [];
        const m = opened.length;
        for (let k = 0; k < m; k++) {
          const p0 = opened[k];
          const p1 = opened[(k + 1) % m];
          // Skip colinear redundant points first
          const prev = opened[(k - 1 + m) % m];
          const dx1 = p0[0] - prev[0];
          const dy1 = p0[1] - prev[1];
          const dx2 = p1[0] - p0[0];
          const dy2 = p1[1] - p0[1];
          if (dx1 * dy2 === dy1 * dx2) continue;
          smoothed.push([0.75 * p0[0] + 0.25 * p1[0], 0.75 * p0[1] + 0.25 * p1[1]]);
          smoothed.push([0.25 * p0[0] + 0.75 * p1[0], 0.25 * p0[1] + 0.75 * p1[1]]);
        }
        if (smoothed.length >= 3) {
          const coords = smoothed.map(([gx, gy]) => [gridToLon(gx), gridToLat(gy)]);
          coords.push([coords[0][0], coords[0][1]]);
          polygons.push([coords]);
        }
      }
    }
  }

  if (polygons.length === 0) return null;
  return {
    type: "Feature",
    properties: { kind: "coverage", tier },
    geometry: { type: "MultiPolygon", coordinates: polygons },
  };
}

export function evalNodePairLink(a: RfInputNode, b: RfInputNode, dem: DemTileMap, steps = 64): Record<string, unknown> {
  const dKm = haversineKm(a.lat, a.lon, b.lat, b.lon);
  const dM = Math.max(dKm * 1000.0, 25.0);
  const prof = new Float32Array(steps);
  for (let s = 0; s < steps; s++) {
    const t = s / (steps - 1);
    prof[s] = sampleDemBilinear(a.lat + (b.lat - a.lat) * t, a.lon + (b.lon - a.lon) * t, dem);
  }
  const roleA = String(a.role || "CLIENT").toUpperCase();
  const roleB = String(b.role || "CLIENT").toUpperCase();
  const aglA = roleA.includes("ROUTER") || roleA.includes("REPEATER") ? 8.5 : TX_AGL_M;
  const aglB = roleB.includes("ROUTER") || roleB.includes("REPEATER") ? 8.5 : TX_AGL_M;
  const hA = prof[0] + aglA;
  const hB = prof[steps - 1] + aglB;

  let minClearRatio = 9.9;
  for (let s = 1; s < steps - 1; s++) {
    const t = s / (steps - 1);
    const d1 = dM * t;
    const d2 = dM * (1.0 - t);
    const curv = (d1 * d2) / (2.0 * REFF_M);
    const los = hA * (1.0 - t) + hB * t;
    const r1 = Math.sqrt((LAMBDA_M * d1 * d2) / dM);
    const ratio = (los - (prof[s] + curv)) / Math.max(r1, 0.1);
    if (ratio < minClearRatio) minClearRatio = ratio;
  }

  const ldiff = deygout2EdgeRayLoss(prof, steps, hA, hB, dM);
  const fspl = FSPL_CONST + 20.0 * Math.log10(Math.max(dKm, 0.04));
  const rxDbm = DEFAULT_TX_DBM + ANT_GAIN_DB - MISC_LOSS_DB - BASE_CLUTTER_DB - fspl - ldiff;
  const fresnelPct = Math.round(clamp(minClearRatio * 100.0, -100.0, 200.0));

  let los = "clear";
  if (rxDbm < -126.0 || ldiff > 26.0) los = "blocked";
  else if (fresnelPct < 60 || ldiff > 6.5) los = "graze";

  return {
    type: "Feature",
    properties: {
      kind: "link",
      from: a.id,
      to: b.id,
      los,
      fresnel_pct: fresnelPct,
      rx_dbm: Math.round(rxDbm * 10) / 10,
      dist_km: Math.round(dKm * 100) / 100,
    },
    geometry: {
      type: "LineString",
      coordinates: [
        [a.lon, a.lat],
        [b.lon, b.lat],
      ],
    },
  };
}

export function solveCoverageGeoJson(
  rawNodes: RfInputNode[],
  dem: DemTileMap,
  gridSize = 180,
  raySteps = 48,
  clutterOffsetDb = 0.0
): Record<string, unknown> {
  const valid = rawNodes.filter(
    (n) =>
      typeof n.lat === "number" &&
      typeof n.lon === "number" &&
      Number.isFinite(n.lat) &&
      Number.isFinite(n.lon) &&
      !(Math.abs(n.lat) < 1e-4 && Math.abs(n.lon) < 1e-4)
  );

  const demConnected = Object.keys(dem.tiles).length > 0;
  if (valid.length === 0) {
    return {
      type: "FeatureCollection",
      generated: Math.floor(Date.now() / 1000),
      node_count: 0,
      dem_connected: demConnected,
      buildings_3d: false,
      buildings_count: 0,
      features: [],
    };
  }

  const allFeatures: Array<Record<string, unknown>> = [];
  const clusters = clusterNodes(valid, 30.0);
  const profScratch = new Float32Array(raySteps);

  for (const grp of clusters) {
    let minLat = 90;
    let maxLat = -90;
    let minLon = 180;
    let maxLon = -180;
    for (const n of grp) {
      if (n.lat < minLat) minLat = n.lat;
      if (n.lat > maxLat) maxLat = n.lat;
      if (n.lon < minLon) minLon = n.lon;
      if (n.lon > maxLon) maxLon = n.lon;
    }
    // ~14km margin around cluster
    minLat -= 0.125;
    maxLat += 0.125;
    minLon -= 0.165;
    maxLon += 0.165;

    const nx = gridSize;
    const ny = gridSize;
    const lons = new Float32Array(nx);
    const lats = new Float32Array(ny);
    for (let i = 0; i < nx; i++) lons[i] = minLon + ((maxLon - minLon) * i) / (nx - 1);
    for (let j = 0; j < ny; j++) lats[j] = minLat + ((maxLat - minLat) * j) / (ny - 1);

    const dsm = new Float32Array(nx * ny);
    const bestRx = new Float32Array(nx * ny);
    const minDistKm = new Float32Array(nx * ny);
    bestRx.fill(-999.0);
    minDistKm.fill(999.0);

    for (let j = 0; j < ny; j++) {
      const lat = lats[j];
      const rowOff = j * nx;
      for (let i = 0; i < nx; i++) {
        dsm[rowOff + i] = sampleDemBilinear(lat, lons[i], dem);
      }
    }

    const spanLon = Math.max(maxLon - minLon, 1e-6);
    const spanLat = Math.max(maxLat - minLat, 1e-6);

    for (const node of grp) {
      const nlat = node.lat;
      const nlon = node.lon;
      const cosLat = Math.cos((nlat * Math.PI) / 180.0);
      const role = String(node.role || "CLIENT").toUpperCase();
      const txAgl = role.includes("ROUTER") || role.includes("REPEATER") ? 8.5 : TX_AGL_M;
      const nxIdx = clamp(Math.round(((nlon - minLon) / spanLon) * (nx - 1)), 0, nx - 1);
      const nyIdx = clamp(Math.round(((nlat - minLat) / spanLat) * (ny - 1)), 0, ny - 1);
      const hTx = dsm[nyIdx * nx + nxIdx] + txAgl;
      const txPwr = node.txDbm ?? DEFAULT_TX_DBM;

      for (let j = 0; j < ny; j++) {
        const dyKm = (lats[j] - nlat) * 111.132;
        if (Math.abs(dyKm) > MAX_RANGE_KM) continue;
        const rowOff = j * nx;

        for (let i = 0; i < nx; i++) {
          const dxKm = (lons[i] - nlon) * (111.32 * cosLat);
          const dKm = Math.sqrt(dyKm * dyKm + dxKm * dxKm);
          const cellIdx = rowOff + i;
          if (dKm < minDistKm[cellIdx]) minDistKm[cellIdx] = dKm;
          if (dKm > MAX_RANGE_KM) continue;

          const dM = Math.max(dKm * 1000.0, 25.0);
          // Quick optimistic FSPL bound: skip ray if even 0-diffraction FSPL cannot beat current bestRx!
          const fspl = FSPL_CONST + 20.0 * Math.log10(Math.max(dKm, 0.04));
          const maxPossibleRx = txPwr + ANT_GAIN_DB - MISC_LOSS_DB - (BASE_CLUTTER_DB + clutterOffsetDb) - fspl;
          if (maxPossibleRx <= bestRx[cellIdx] || maxPossibleRx < -130.0) continue;

          for (let s = 0; s < raySteps; s++) {
            const t = s / (raySteps - 1);
            const rx = clamp(Math.round(nxIdx + (i - nxIdx) * t), 0, nx - 1);
            const ry = clamp(Math.round(nyIdx + (j - nyIdx) * t), 0, ny - 1);
            profScratch[s] = dsm[ry * nx + rx];
          }

          const hRx = dsm[cellIdx] + RX_AGL_M;
          const ldiff = deygout2EdgeRayLoss(profScratch, raySteps, hTx, hRx, dM);
          const rxVal = maxPossibleRx - ldiff;
          if (rxVal > bestRx[cellIdx]) bestRx[cellIdx] = rxVal;
        }
      }
    }

    for (const [lo, hi, tier] of [
      [-126.0, -118.0, "fringe"],
      [-118.0, -105.0, "moderate"],
      [-105.0, 50.0, "strong"],
    ] as const) {
      const f = extractIsoBandMultiPolygon(lons, lats, bestRx, nx, ny, lo, hi, tier);
      if (f) allFeatures.push(f);
    }

    // Deadspot zones inside 8.5 km where bestRx < -126 dBm
    const deadGrid = new Float32Array(nx * ny);
    for (let k = 0; k < nx * ny; k++) {
      deadGrid[k] = minDistKm[k] <= DEADSPOT_KM && bestRx[k] < -126.0 ? 1.0 : 0.0;
    }
    const deadFeat = extractIsoBandMultiPolygon(lons, lats, deadGrid, nx, ny, 0.5, 2.0, "deadspot");
    if (deadFeat) allFeatures.push(deadFeat);

    // Pairwise RF links (up to 35 closest pairs <= 25 km, matching rf_engine.py lines 621-628)
    const pairs: Array<{ d: number; a: RfInputNode; b: RfInputNode }> = [];
    for (let i = 0; i < grp.length; i++) {
      for (let j = i + 1; j < grp.length; j++) {
        const d = haversineKm(grp[i].lat, grp[i].lon, grp[j].lat, grp[j].lon);
        if (d <= 25.0) pairs.push({ d, a: grp[i], b: grp[j] });
      }
    }
    pairs.sort((x, y) => x.d - y.d);
    for (const p of pairs.slice(0, 35)) {
      allFeatures.push(evalNodePairLink(p.a, p.b, dem));
    }
  }

  return {
    type: "FeatureCollection",
    generated: Math.floor(Date.now() / 1000),
    node_count: valid.length,
    dem_connected: demConnected,
    buildings_3d: false,
    buildings_count: 0,
    features: allFeatures,
  };
}

// ============================================================================
// High-Res 384px Polar SPLAT/ITM Raster + Automatic Per-Node & Sector Calibration
// ============================================================================

function bearingRad(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = Math.PI / 180.0;
  const p1 = lat1 * toRad;
  const p2 = lat2 * toRad;
  const dl = (lon2 - lon1) * toRad;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  let ang = Math.atan2(y, x);
  if (ang < 0) ang += Math.PI * 2.0;
  return ang;
}

function medianScalar(arr: number[]): number {
  if (!arr.length) return 0.0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / Math.max(1e-5, edge1 - edge0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

function latToMercY(lat: number): number {
  const rad = (clamp(lat, -85.0511, 85.0511) * Math.PI) / 180.0;
  return Math.log(Math.tan(Math.PI * 0.25 + rad * 0.5));
}

function mercYToLat(y: number): number {
  return ((2.0 * Math.atan(Math.exp(y)) - Math.PI * 0.5) * 180.0) / Math.PI;
}

function lerpStops(
  val: number,
  stops: Array<[number, number, number, number, number]>
): [number, number, number, number] {
  if (val <= stops[0][0]) {
    const s = stops[0];
    return [s[1], s[2], s[3], s[4]];
  }
  const last = stops[stops.length - 1];
  if (val >= last[0]) {
    return [last[1], last[2], last[3], last[4]];
  }
  for (let k = 0; k < stops.length - 1; k++) {
    const a = stops[k];
    const b = stops[k + 1];
    if (val >= a[0] && val <= b[0]) {
      const t = smoothstep(a[0], b[0], val);
      return [
        Math.round(a[1] + (b[1] - a[1]) * t),
        Math.round(a[2] + (b[2] - a[2]) * t),
        Math.round(a[3] + (b[3] - a[3]) * t),
        Math.round(a[4] + (b[4] - a[4]) * t),
      ];
    }
  }
  return [0, 0, 0, 0];
}

/**
 * Multi-View 906.875 MHz LoRa SF11 Color Mapper:
 * - "dbm": Continuous SPLAT / CloudRF spectrum (-132.5 dBm smooth fade -> Crimson -> Amber -> Emerald -> Cyan)
 * - "hops": Direct 0-Hop Reach (Sky/Cyan) vs. Multi-Hop Relay Extended Reach (Emerald/Gold)
 * - "margin": LoRa SF11 Link Budget Margin above -131 dBm (0..7 dB Fringe, 7..15 dB Mobile, 15..25 dB Solid, 25+ dB Backbone)
 */
function rfPixelToRgba(
  allDbm: number,
  directDbm: number,
  viewMode: RfViewMode,
  reliefFactor: number
): [number, number, number, number] {
  const floorDbm = -132.5;
  if (allDbm <= floorDbm) return [0, 0, 0, 0];

  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;

  if (viewMode === "hops") {
    // Smooth blend between Direct 0-Hop (Sky/Cyan) and Relay-Extended Coverage (Warm Gold -> Emerald)
    const directStops: Array<[number, number, number, number, number]> = [
      [-132.5, 14, 116, 144, 0],
      [-128.5, 2, 132, 199, 88],
      [-120.0, 14, 165, 233, 145],
      [-108.0, 56, 189, 248, 182],
      [-92.0, 125, 211, 252, 208],
    ];
    const relayStops: Array<[number, number, number, number, number]> = [
      [-132.5, 180, 83, 9, 0],
      [-128.5, 217, 119, 6, 84],
      [-120.0, 245, 158, 11, 138],
      [-109.0, 16, 185, 129, 174],
      [-94.0, 52, 211, 153, 198],
    ];
    const wDirect = smoothstep(-131.8, -128.2, directDbm);
    const [dr, dg, db, da] = lerpStops(directDbm, directStops);
    const [rr, rg, rb, ra] = lerpStops(allDbm, relayStops);
    r = Math.round(rr * (1.0 - wDirect) + dr * wDirect);
    g = Math.round(rg * (1.0 - wDirect) + dg * wDirect);
    b = Math.round(rb * (1.0 - wDirect) + db * wDirect);
    a = Math.round(Math.max(ra * (1.0 - wDirect * 0.25), da * wDirect));
  } else if (viewMode === "margin") {
    const marginDb = allDbm - LORA_SENSITIVITY_DBM; // dB above -131 dBm
    const marginStops: Array<[number, number, number, number, number]> = [
      [-1.5, 220, 38, 38, 0],
      [1.5, 239, 68, 68, 76],
      [6.5, 239, 68, 68, 126],
      [8.0, 245, 158, 11, 142],
      [14.5, 245, 158, 11, 158],
      [16.0, 16, 185, 129, 172],
      [24.5, 16, 185, 129, 188],
      [26.5, 6, 182, 212, 200],
      [40.0, 103, 232, 249, 214],
    ];
    [r, g, b, a] = lerpStops(marginDb, marginStops);
  } else {
    // Organic SPLAT / CloudRF continuous dBm spectrum with gentle cubic fringe fade
    const dbmStops: Array<[number, number, number, number, number]> = [
      [-132.5, 190, 24, 93, 0],
      [-129.0, 220, 38, 38, 68],
      [-123.5, 249, 115, 22, 126],
      [-115.5, 250, 204, 21, 156],
      [-106.0, 34, 197, 94, 178],
      [-96.5, 6, 182, 212, 196],
      [-86.0, 103, 232, 249, 212],
    ];
    [r, g, b, a] = lerpStops(allDbm, dbmStops);
  }

  if (a <= 0) return [0, 0, 0, 0];
  return [
    clamp(Math.round(r * reliefFactor), 0, 255),
    clamp(Math.round(g * reliefFactor), 0, 255),
    clamp(Math.round(b * reliefFactor), 0, 255),
    clamp(a, 0, 255),
  ];
}

function smoothField5x5(src: Float32Array, nx: number, ny: number): Float32Array {
  const tmp = new Float32Array(nx * ny);
  const out = new Float32Array(nx * ny);
  const bg = -137.5;

  // Horizontal [1, 4, 6, 4, 1] / 16 pass
  for (let j = 0; j < ny; j++) {
    const row = j * nx;
    for (let i = 0; i < nx; i++) {
      const i0 = Math.max(0, i - 2);
      const i1 = Math.max(0, i - 1);
      const i3 = Math.min(nx - 1, i + 1);
      const i4 = Math.min(nx - 1, i + 2);
      const v0 = src[row + i0];
      const v1 = src[row + i1];
      const v2 = src[row + i];
      const v3 = src[row + i3];
      const v4 = src[row + i4];
      if (v0 < -160 && v1 < -160 && v2 < -160 && v3 < -160 && v4 < -160) {
        tmp[row + i] = -999.0;
      } else {
        const s0 = v0 < -160 ? bg : v0;
        const s1 = v1 < -160 ? bg : v1;
        const s2 = v2 < -160 ? bg : v2;
        const s3 = v3 < -160 ? bg : v3;
        const s4 = v4 < -160 ? bg : v4;
        tmp[row + i] = (s0 + 4.0 * s1 + 6.0 * s2 + 4.0 * s3 + s4) * 0.0625;
      }
    }
  }

  // Vertical [1, 4, 6, 4, 1] / 16 pass
  for (let j = 0; j < ny; j++) {
    const j0 = Math.max(0, j - 2) * nx;
    const j1 = Math.max(0, j - 1) * nx;
    const j2 = j * nx;
    const j3 = Math.min(ny - 1, j + 1) * nx;
    const j4 = Math.min(ny - 1, j + 2) * nx;
    for (let i = 0; i < nx; i++) {
      const v0 = tmp[j0 + i];
      const v1 = tmp[j1 + i];
      const v2 = tmp[j2 + i];
      const v3 = tmp[j3 + i];
      const v4 = tmp[j4 + i];
      if (v0 < -160 && v1 < -160 && v2 < -160 && v3 < -160 && v4 < -160) {
        out[j2 + i] = -999.0;
      } else {
        const s0 = v0 < -160 ? bg : v0;
        const s1 = v1 < -160 ? bg : v1;
        const s2 = v2 < -160 ? bg : v2;
        const s3 = v3 < -160 ? bg : v3;
        const s4 = v4 < -160 ? bg : v4;
        out[j2 + i] = (s0 + 4.0 * s1 + 6.0 * s2 + 4.0 * s3 + s4) * 0.0625;
      }
    }
  }
  return out;
}

interface CalibratedEmitter {
  node: RfInputNode;
  isHighSite: boolean;
  maxRangeKm: number;
  txAgl: number;
  erpOffsetDb: number;
  /** 12 angular 30-degree sector clutter/gain offsets (radians 0..2pi, clockwise from North) */
  sectorOffsetsDb: Float32Array;
}

function calibrateMeshEmitters(
  validNodes: RfInputNode[],
  traces: Record<string, RfTraceInput>,
  dem: DemTileMap
): {
  byId: Map<string, CalibratedEmitter>;
  anchoredLinks: number;
  calibratedNodes: number;
  medianResidualDb: number;
  meanErpDeltaDb: number;
} {
  const byId = new Map<string, CalibratedEmitter>();
  const nodeLookup = new Map<string, RfInputNode>();
  for (const n of validNodes) {
    const idLow = n.id.toLowerCase();
    nodeLookup.set(idLow, n);
    const role = String(n.role || "CLIENT").toUpperCase();
    const isHigh = Boolean(n.isKing || role.includes("ROUTER") || role.includes("REPEATER"));
    byId.set(idLow, {
      node: n,
      isHighSite: isHigh,
      maxRangeKm: isHigh ? KING_MAX_RANGE_KM : MAX_RANGE_KM,
      txAgl: isHigh ? 9.5 : n.isLocalActive ? 6.0 : TX_AGL_M,
      erpOffsetDb: 0.0,
      sectorOffsetsDb: new Float32Array(12),
    });
  }

  const localNode = validNodes.find((n) => n.isLocalActive) || null;
  const residualsByNode = new Map<string, Array<{ azRad: number; resDb: number }>>();
  const allResiduals: number[] = [];
  const pushRes = (idLow: string, azRad: number, resDb: number) => {
    const clamped = clamp(resDb, -14.0, 14.0);
    let arr = residualsByNode.get(idLow);
    if (!arr) {
      arr = [];
      residualsByNode.set(idLow, arr);
    }
    arr.push({ azRad, resDb: clamped });
    allResiduals.push(clamped);
  };

  const predictPairDbm = (a: RfInputNode, b: RfInputNode): number => {
    const props = (evalNodePairLink(a, b, dem, 48).properties || {}) as Record<string, unknown>;
    return Number(props.rx_dbm ?? -128.0);
  };

  // 1. Direct 0-hop SNR anchors relative to local connected radio (with MeshSurvey-MT near-noise SNR >= -5 dB guard for positive boosts)
  if (localNode) {
    const locId = localNode.id.toLowerCase();
    for (const peer of validNodes) {
      const peerId = peer.id.toLowerCase();
      if (peerId === locId) continue;
      if ((peer.hopsAway === 0 || peer.hopsAway === null || peer.hopsAway === undefined) && typeof peer.snr === "number" && Number.isFinite(peer.snr)) {
        const dKm = haversineKm(localNode.lat, localNode.lon, peer.lat, peer.lon);
        if (dKm < 0.08 || dKm > 45.0) continue;
        // Convert LoRa SF11 SNR to effective received signal power (~ -115 dBm + SNR, capped below noise floor)
        const measuredDbm = -115.0 + peer.snr;
        const predDbm = predictPairDbm(peer, localNode);
        let resDb = measuredDbm - predDbm;
        // MeshSurvey-MT MET-03 guard: below -5 dB SNR, noise inflates apparent power -> never over-boost positive residual
        if (peer.snr < -5.0 && resDb > 0) {
          resDb *= 0.25;
        }
        pushRes(peerId, bearingRad(peer.lat, peer.lon, localNode.lat, localNode.lon), resDb);
        pushRes(locId, bearingRad(localNode.lat, localNode.lon, peer.lat, peer.lon), resDb);
      }
    }
  }

  // 2. Confirmed over-the-air Traceroute hop-by-hop SNR anchors
  for (const tr of Object.values(traces || {})) {
    if (!tr || !Array.isArray(tr.path)) continue;
    if (tr.status === "traced" && tr.path.length >= 2) {
      for (let i = 0; i < tr.path.length - 1; i++) {
        const u = nodeLookup.get(String(tr.path[i]).toLowerCase());
        const v = nodeLookup.get(String(tr.path[i + 1]).toLowerCase());
        if (!u || !v) continue;
        const hopSnrRaw = Array.isArray(tr.snrs) && typeof tr.snrs[i] === "number" ? tr.snrs[i] : null;
        // Firmware stores traceroute SNR either in dB or scaled *4 depending on path normalization
        const hopSnr = hopSnrRaw !== null ? (Math.abs(hopSnrRaw) > 22 ? hopSnrRaw / 4.0 : hopSnrRaw) : 2.0;
        const measDbm = -115.0 + hopSnr;
        const predDbm = predictPairDbm(u, v);
        let resDb = measDbm - predDbm;
        if (hopSnr < -5.0 && resDb > 0) resDb *= 0.25;
        pushRes(u.id.toLowerCase(), bearingRad(u.lat, u.lon, v.lat, v.lon), resDb);
        pushRes(v.id.toLowerCase(), bearingRad(v.lat, v.lon, u.lat, u.lon), resDb);
      }
    } else if (tr.status === "failed" && localNode && tr.destId) {
      const dst = nodeLookup.get(String(tr.destId).toLowerCase());
      if (dst) {
        const predDbm = predictPairDbm(localNode, dst);
        if (predDbm > -120.0) {
          // Terrain predicted clear link, yet RF traceroute failed -> attenuate that sector slightly (-4.5 dB)
          const az = bearingRad(localNode.lat, localNode.lon, dst.lat, dst.lon);
          pushRes(localNode.id.toLowerCase(), az, -4.5);
        }
      }
    }
  }

  const globalMedianRes = allResiduals.length >= 2 ? clamp(medianScalar(allResiduals) * 0.55, -8.0, 8.0) : 0.0;
  let calibratedNodes = 0;
  let sumErp = 0;

  for (const [idLow, em] of byId.entries()) {
    const samples = residualsByNode.get(idLow);
    if (!samples || samples.length === 0) {
      // Unmeasured peers inherit gentle regional clutter calibration
      em.erpOffsetDb = globalMedianRes * 0.65;
      continue;
    }
    calibratedNodes += 1;
    const nodeMed = clamp(medianScalar(samples.map((s) => s.resDb)), -11.0, 12.0);
    // Shrink single-sample nodes slightly toward regional median so 1 noisy packet never wildly distorts ERP
    const weight = samples.length >= 3 ? 0.85 : samples.length === 2 ? 0.72 : 0.55;
    em.erpOffsetDb = nodeMed * weight + globalMedianRes * (1.0 - weight);
    sumErp += em.erpOffsetDb;

    // Directional 12-sector (30°) angular smoothing around each emitter
    for (let sec = 0; sec < 12; sec++) {
      const secCenter = ((sec + 0.5) * Math.PI) / 6.0;
      let num = 0.0;
      let den = 0.8; // Bayesian prior toward 0 sector delta
      for (const smp of samples) {
        let diff = Math.abs(smp.azRad - secCenter);
        if (diff > Math.PI) diff = Math.PI * 2.0 - diff;
        if (diff < Math.PI / 2.2) {
          const w = Math.cos(diff * 1.1);
          num += w * (smp.resDb - em.erpOffsetDb);
          den += w;
        }
      }
      em.sectorOffsetsDb[sec] = clamp(num / den, -7.5, 7.5);
    }
  }

  return {
    byId,
    anchoredLinks: Math.floor(allResiduals.length / 2),
    calibratedNodes,
    medianResidualDb: Math.round((allResiduals.length ? medianScalar(allResiduals) : 0) * 10) / 10,
    meanErpDeltaDb: calibratedNodes > 0 ? Math.round((sumErp / calibratedNodes) * 10) / 10 : 0,
  };
}

function smoothContourChain(pts: Array<[number, number]>, isClosed: boolean): Array<[number, number]> {
  const dedup = (arr: Array<[number, number]>, closed: boolean): Array<[number, number]> => {
    const res: Array<[number, number]> = [];
    for (const p of arr) {
      const prev = res[res.length - 1];
      if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 1e-7) {
        res.push([p[0], p[1]]);
      }
    }
    if (closed && res.length >= 2) {
      const first = res[0];
      const last = res[res.length - 1];
      if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-7) {
        res.pop();
      }
    }
    return res;
  };

  let cur = dedup(pts, isClosed);
  if (isClosed ? cur.length < 4 : cur.length < 3) return [];

  // Two zero-shrinkage Taubin Laplacian fairing passes (lambda / mu) to eliminate cellular ridges
  const laplacianPass = (src: Array<[number, number]>, factor: number): Array<[number, number]> => {
    const n = src.length;
    const out: Array<[number, number]> = new Array(n);
    for (let i = 0; i < n; i++) {
      if (!isClosed && (i === 0 || i === n - 1)) {
        out[i] = [src[i][0], src[i][1]];
        continue;
      }
      const pPrev = src[(i - 1 + n) % n];
      const pCur = src[i];
      const pNext = src[(i + 1) % n];
      const avgX = 0.5 * (pPrev[0] + pNext[0]);
      const avgY = 0.5 * (pPrev[1] + pNext[1]);
      out[i] = [pCur[0] + factor * (avgX - pCur[0]), pCur[1] + factor * (avgY - pCur[1])];
    }
    return out;
  };
  for (let pass = 0; pass < 2; pass++) {
    cur = laplacianPass(cur, 0.45);
    cur = laplacianPass(cur, -0.473);
  }

  // Two Chaikin corner-cutting subdivision passes for smooth organic cartographic curves
  for (let sub = 0; sub < 2; sub++) {
    const n = cur.length;
    if (n < 3) break;
    const next: Array<[number, number]> = [];
    if (isClosed) {
      for (let i = 0; i < n; i++) {
        const a = cur[i];
        const b = cur[(i + 1) % n];
        next.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]]);
        next.push([0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
      }
    } else {
      next.push([cur[0][0], cur[0][1]]);
      for (let i = 0; i < n - 1; i++) {
        const a = cur[i];
        const b = cur[i + 1];
        next.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]]);
        next.push([0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
      }
      next.push([cur[n - 1][0], cur[n - 1][1]]);
    }
    cur = next;
  }

  const rounded = dedup(
    cur.map(([x, y]) => [Math.round(x * 1e6) / 1e6, Math.round(y * 1e6) / 1e6]),
    isClosed
  );
  if (isClosed) {
    if (rounded.length < 4) return [];
    rounded.push([rounded[0][0], rounded[0][1]]);
    return rounded;
  }
  return rounded.length >= 2 ? rounded : [];
}

/**
 * High-Res 384px Polar Horizon-Tracking SPLAT/ITM Propagation Solver.
 * Marches 360 radial rays per emitter in O(N_az * N_rad) using progressive 2-peak Deygout horizon tracking,
 * then bilinearly splats polar signal grids onto a crisp 384x384 RGBA terrain heatmap.
 */
export function solveSplatHeatmapAndLinks(
  rawNodes: RfInputNode[],
  traces: Record<string, RfTraceInput>,
  dem: DemTileMap,
  options: {
    focusNodeId?: string | null;
    rasterSize?: number;
    viewMode?: RfViewMode;
    scopeMode?: RfScopeMode;
    contoursOn?: boolean;
    liveWindowSec?: number | null;
    nowSec?: number;
  } = {}
): {
  coverageGeoJson: Record<string, unknown>;
  splat: SplatRasterLayer | null;
} {
  const nowSec = typeof options.nowSec === "number" && Number.isFinite(options.nowSec)
    ? Math.floor(options.nowSec)
    : Math.floor(Date.now() / 1000);
  const viewMode: RfViewMode = options.viewMode || "dbm";
  const scopeMode: RfScopeMode = options.scopeMode || "reachable";
  const contoursOn = Boolean(options.contoursOn);
  const effLiveWinSec = normalizeRfLiveWindowSec(options.liveWindowSec);

  const valid = rawNodes.filter(
    (n) =>
      typeof n.lat === "number" &&
      typeof n.lon === "number" &&
      Number.isFinite(n.lat) &&
      Number.isFinite(n.lon) &&
      !(Math.abs(n.lat) < 1e-4 && Math.abs(n.lon) < 1e-4)
  );
  const demConnected = Object.keys(dem.tiles).length > 0;

  if (valid.length === 0) {
    return {
      coverageGeoJson: {
        type: "FeatureCollection",
        generated: nowSec,
        node_count: 0,
        dem_connected: demConnected,
        buildings_3d: false,
        buildings_count: 0,
        features: [],
      },
      splat: null,
    };
  }

  // 1. Pairwise RF links for 5-Pillar Connectedness Scorer
  const linkFeatures: Array<Record<string, unknown>> = [];
  const clusters = clusterNodes(valid, 35.0);
  for (const grp of clusters) {
    const pairs: Array<{ d: number; a: RfInputNode; b: RfInputNode }> = [];
    for (let i = 0; i < grp.length; i++) {
      for (let j = i + 1; j < grp.length; j++) {
        const d = haversineKm(grp[i].lat, grp[i].lon, grp[j].lat, grp[j].lon);
        if (d <= 32.0) pairs.push({ d, a: grp[i], b: grp[j] });
      }
    }
    pairs.sort((x, y) => x.d - y.d);
    for (const p of pairs.slice(0, 40)) {
      linkFeatures.push(evalNodePairLink(p.a, p.b, dem));
    }
  }

  // 2. Calibrate per-node ERP & 12-sector clutter offsets from live mesh SNR + Traceroutes
  const cal = calibrateMeshEmitters(valid, traces, dem);

  // Guard against distant outlier GPS glitches stretching the regional raster and clipping resolution
  const sortedLats = valid.map((n) => n.lat).sort((a, b) => a - b);
  const sortedLons = valid.map((n) => n.lon).sort((a, b) => a - b);
  const localRef = valid.find((n) => n.isLocalActive);
  const refLat = localRef ? localRef.lat : sortedLats[Math.floor(sortedLats.length / 2)];
  const refLon = localRef ? localRef.lon : sortedLons[Math.floor(sortedLons.length / 2)];

  // 3. Select active emitters according to focusNodeId / scopeMode
  const focusIdClean = (options.focusNodeId || "").trim().toLowerCase();
  let emitters: CalibratedEmitter[] = [];
  let mode: "viewshed" | "reachable_mesh" = "reachable_mesh";
  let focusNodeName: string | undefined;

  let focusedEmitter: CalibratedEmitter | undefined = focusIdClean ? cal.byId.get(focusIdClean) : undefined;
  if (!focusedEmitter && (focusIdClean === "!local" || focusIdClean === "!localgps")) {
    focusedEmitter = Array.from(cal.byId.values()).find((em) => em.node.isLocalActive);
  }

  if (focusedEmitter) {
    emitters = [focusedEmitter];
    mode = "viewshed";
    focusNodeName = focusedEmitter.node.name || focusedEmitter.node.shortName || focusedEmitter.node.id;
  } else {
    const regionalPool = Array.from(cal.byId.values()).filter(
      (em) => haversineKm(refLat, refLon, em.node.lat, em.node.lon) <= 68.0
    );
    const basePool = regionalPool.length > 0 ? regionalPool : Array.from(cal.byId.values());

    if (scopeMode === "my_radio") {
      const myEm = basePool.find((em) => em.node.isLocalActive) || basePool[0];
      emitters = myEm ? [myEm] : [];
    } else {
      const tracedNodeIds = collectRecentTracedNodeIds(traces, effLiveWinSec, nowSec);

      let pool = basePool;
      if (scopeMode === "reachable") {
        pool = basePool.filter((em) =>
          isRfNodeLive(em.node, effLiveWinSec, tracedNodeIds, nowSec)
        );
      }

      pool.sort((a, b) => {
        const score = (e: CalibratedEmitter) =>
          (e.node.isLocalActive ? 1000 : 0) +
          (e.isHighSite ? 500 : 0) +
          (tracedNodeIds.has(e.node.id.toLowerCase()) ? 200 : 0) +
          e.erpOffsetDb * 5;
        return score(b) - score(a);
      });
      emitters = pool.slice(0, scopeMode === "all_nodes" || effLiveWinSec === null ? 24 : 18);
    }
  }

  if (emitters.length === 0) {
    const emptyMeta: SplatCalibrationMeta = {
      anchoredLinks: cal.anchoredLinks,
      calibratedNodes: cal.calibratedNodes,
      medianResidualDb: cal.medianResidualDb,
      meanErpDeltaDb: cal.meanErpDeltaDb,
      mode,
      viewMode,
      scopeMode,
      contoursOn,
      liveWindowSec: effLiveWinSec,
      focusNodeId: mode === "viewshed" ? focusIdClean : undefined,
      focusNodeName,
      emitterCount: 0,
    };
    return {
      coverageGeoJson: {
        type: "FeatureCollection",
        generated: nowSec,
        node_count: valid.length,
        dem_connected: demConnected,
        buildings_3d: false,
        buildings_count: 0,
        splat_active: false,
        calibration: emptyMeta,
        features: linkFeatures,
      },
      splat: null,
    };
  }

  // 4. Compute UNCUT bounding box around active emitters — always pad by FULL maxRangeKm * 1.10 so signal NEVER hits a rectangular box edge!
  let minLat = 90;
  let maxLat = -90;
  let minLon = 180;
  let maxLon = -180;
  for (const em of emitters) {
    const padKm = em.maxRangeKm * 1.10;
    const dLat = padKm / 111.132;
    const cosL = Math.max(0.15, Math.cos((em.node.lat * Math.PI) / 180.0));
    const dLon = padKm / (111.32 * cosL);
    if (em.node.lat - dLat < minLat) minLat = em.node.lat - dLat;
    if (em.node.lat + dLat > maxLat) maxLat = em.node.lat + dLat;
    if (em.node.lon - dLon < minLon) minLon = em.node.lon - dLon;
    if (em.node.lon + dLon > maxLon) maxLon = em.node.lon + dLon;
  }

  const size = options.rasterSize ?? 448;
  const nx = size;
  const ny = size;
  const bestAllDbm = new Float32Array(nx * ny);
  const bestDirectDbm = new Float32Array(nx * ny);
  bestAllDbm.fill(-999.0);
  bestDirectDbm.fill(-999.0);

  // Precompute Web Mercator Y row latitudes so raster rows align 1:1 with MapLibre's Spherical Mercator ImageSource!
  const mercMax = latToMercY(maxLat);
  const mercMin = latToMercY(minLat);
  const mercSpan = Math.max(1e-7, mercMax - mercMin);
  const rowLat = new Float32Array(ny);
  for (let j = 0; j < ny; j++) {
    const my = mercMax - (mercSpan * j) / (ny - 1);
    rowLat[j] = mercYToLat(my);
  }
  const latToRowFloat = (lat: number): number => ((mercMax - latToMercY(lat)) / mercSpan) * (ny - 1);

  const singleEmitterMode = emitters.length === 1;
  const nAz = singleEmitterMode ? 480 : 360;
  const nRad = singleEmitterMode ? 176 : 144;
  const polarDbm = new Float32Array(nAz * nRad);
  const sinTab = new Float32Array(nAz);
  const cosTab = new Float32Array(nAz);
  for (let a = 0; a < nAz; a++) {
    const ang = (a * Math.PI * 2.0) / nAz; // 0 = North, clockwise
    sinTab[a] = Math.sin(ang);
    cosTab[a] = Math.cos(ang);
  }

  const hasExplicitLocal = emitters.some((e) => Boolean(e.node.isLocalActive));

  // 5. March polar horizon-diffraction rays for each emitter & splat onto Mercator-aligned raster
  for (let eIdx = 0; eIdx < emitters.length; eIdx++) {
    const em = emitters[eIdx];
    const isDirectOrigin = singleEmitterMode || Boolean(em.node.isLocalActive) || (!hasExplicitLocal && eIdx === 0);
    const nlat = em.node.lat;
    const nlon = em.node.lon;
    const cosNodeLat = Math.max(0.15, Math.cos((nlat * Math.PI) / 180.0));
    const maxR = em.maxRangeKm;
    const stepKm = maxR / nRad;
    const hTx = sampleDemBilinear(nlat, nlon, dem) + em.txAgl;
    const baseTxBudget =
      (em.node.txDbm ?? DEFAULT_TX_DBM) + ANT_GAIN_DB - MISC_LOSS_DB - BASE_CLUTTER_DB + em.erpOffsetDb;
    // Realistic 906 MHz two-ray ground reflection / foliage distance roll-off scale
    const breakKm = em.isHighSite ? 14.5 : 6.8;
    const clutterSlope = em.isHighSite ? 6.2 : 8.4;

    for (let a = 0; a < nAz; a++) {
      const sinA = sinTab[a];
      const cosA = cosTab[a];
      const secFloat = (a / nAz) * 12.0;
      const s0 = Math.floor(secFloat) % 12;
      const s1 = (s0 + 1) % 12;
      const sf = secFloat - Math.floor(secFloat);
      const secDelta = em.sectorOffsetsDb[s0] * (1.0 - sf) + em.sectorOffsetsDb[s1] * sf;
      const rayBudget = baseTxBudget + secDelta;

      let maxSlope1 = -1e9;
      let peakDistM1 = 0.0;
      let peakHeight1 = hTx;
      let maxSlope2 = -1e9;
      let peakDistM2 = 0.0;
      let peakHeight2 = hTx;

      const rowBase = a * nRad;
      for (let rIdx = 0; rIdx < nRad; rIdx++) {
        const dKm = (rIdx + 1) * stepKm;
        const dM = dKm * 1000.0;
        const pLat = nlat + (dKm * cosA) / 111.132;
        const pLon = nlon + (dKm * sinA) / (111.32 * cosNodeLat);
        const groundM = sampleDemBilinear(pLat, pLon, dem);
        const effGround = groundM - (dM * dM) / (2.0 * REFF_M);
        const effRx = effGround + RX_AGL_M;

        let ldiff = 0.0;
        if (rIdx >= 1 && peakDistM1 > 0.0) {
          const d1 = peakDistM1;
          const d2 = Math.max(10.0, dM - d1);
          const losAtPeak = hTx + ((effRx - hTx) * d1) / dM;
          const obs1 = peakHeight1 - losAtPeak;
          const v1 = obs1 * Math.sqrt((2.0 * dM) / Math.max(LAMBDA_M * d1 * d2, 1.0));
          ldiff = knifeEdgeDb(v1);

          if (v1 > -0.45 && peakDistM2 > peakDistM1 + 25.0 && peakDistM2 < dM - 25.0) {
            const subSpan = dM - peakDistM1;
            const sd1 = peakDistM2 - peakDistM1;
            const sd2 = dM - peakDistM2;
            const subLos = peakHeight1 + ((effRx - peakHeight1) * sd1) / subSpan;
            const obs2 = peakHeight2 - subLos;
            const v2 = obs2 * Math.sqrt((2.0 * subSpan) / Math.max(LAMBDA_M * sd1 * sd2, 1.0));
            ldiff += knifeEdgeDb(v2) * 0.72;
          }
        }

        const fspl = FSPL_CONST + 20.0 * Math.log10(Math.max(dKm, 0.04));
        const ratio = dKm / breakKm;
        const excessRangeDb = clutterSlope * Math.log10(1.0 + ratio * ratio);
        // Smooth radial feather across outer 22% of maxR so flat/open-water rays NEVER form a harsh artificial circle
        const uOuter = dKm / maxR;
        const edgeFeatherDb = uOuter > 0.78 ? 15.0 * Math.pow((uOuter - 0.78) / 0.22, 2.0) : 0.0;

        polarDbm[rowBase + rIdx] = rayBudget - fspl - ldiff - excessRangeDb - edgeFeatherDb;

        const slopeFromTx = (effGround - hTx) / dM;
        if (slopeFromTx > maxSlope1) {
          maxSlope1 = slopeFromTx;
          peakDistM1 = dM;
          peakHeight1 = effGround;
          maxSlope2 = -1e9;
          peakDistM2 = 0.0;
        } else if (peakDistM1 > 0.0 && dM > peakDistM1 + 40.0) {
          const slopeFromP1 = (effGround - peakHeight1) / (dM - peakDistM1);
          if (slopeFromP1 > maxSlope2) {
            maxSlope2 = slopeFromP1;
            peakDistM2 = dM;
            peakHeight2 = effGround;
          }
        }
      }
    }

    const emLatSpan = maxR / 111.132;
    const emLonSpan = maxR / (111.32 * cosNodeLat);
    const j0 = clamp(Math.floor(latToRowFloat(nlat + emLatSpan)), 0, ny - 1);
    const j1 = clamp(Math.ceil(latToRowFloat(nlat - emLatSpan)), 0, ny - 1);
    const i0 = clamp(Math.floor((((nlon - emLonSpan) - minLon) / Math.max(1e-6, maxLon - minLon)) * (nx - 1)), 0, nx - 1);
    const i1 = clamp(Math.ceil((((nlon + emLonSpan) - minLon) / Math.max(1e-6, maxLon - minLon)) * (nx - 1)), 0, nx - 1);

    const twoPi = Math.PI * 2.0;
    for (let j = j0; j <= j1; j++) {
      const gLat = rowLat[j];
      const dyKm = (gLat - nlat) * 111.132;
      const rowOff = j * nx;

      for (let i = i0; i <= i1; i++) {
        const gLon = minLon + ((maxLon - minLon) * i) / (nx - 1);
        const dxKm = (gLon - nlon) * (111.32 * cosNodeLat);
        const dKm = Math.sqrt(dxKm * dxKm + dyKm * dyKm);
        if (dKm >= maxR) continue;

        let val: number;
        if (dKm < stepKm * 0.65) {
          val = baseTxBudget - (FSPL_CONST + 20.0 * Math.log10(Math.max(dKm, 0.04)));
        } else {
          let ang = Math.atan2(dxKm, dyKm);
          if (ang < 0) ang += twoPi;
          const azF = (ang / twoPi) * nAz;
          const a0 = Math.floor(azF) % nAz;
          const a1 = (a0 + 1) % nAz;
          const wa = azF - Math.floor(azF);

          const rF = clamp(dKm / stepKm - 1.0, 0.0, nRad - 1.001);
          const r0 = Math.floor(rF);
          const r1 = Math.min(nRad - 1, r0 + 1);
          const wr = rF - r0;

          const v00 = polarDbm[a0 * nRad + r0];
          const v10 = polarDbm[a1 * nRad + r0];
          const v01 = polarDbm[a0 * nRad + r1];
          const v11 = polarDbm[a1 * nRad + r1];
          val = (v00 * (1.0 - wa) + v10 * wa) * (1.0 - wr) + (v01 * (1.0 - wa) + v11 * wa) * wr;
        }

        const cellIdx = rowOff + i;
        if (val > bestAllDbm[cellIdx]) bestAllDbm[cellIdx] = val;
        if (isDirectOrigin && val > bestDirectDbm[cellIdx]) bestDirectDbm[cellIdx] = val;
      }
    }
  }

  // 6. Two-pass separable 5x5 binomial smoothing on both fields for organic, seam-free contours
  const smoothedAll = smoothField5x5(bestAllDbm, nx, ny);
  const smoothedDirect = viewMode === "hops" ? smoothField5x5(bestDirectDbm, nx, ny) : bestDirectDbm;

  // 7. Render RGBA with subtle NW terrain-slope relief shading + optional -125 / -115 / -105 dBm iso-contours
  const rgba = new Uint8ClampedArray(nx * ny * 4);
  const dLonStep = (maxLon - minLon) / Math.max(1, nx - 1);
  const cellScaleM = Math.max(40.0, ((maxLon - minLon) * 80000.0) / nx);

  for (let j = 0; j < ny; j++) {
    const gLat = rowLat[j];
    const dLatStep = j < ny - 1 ? Math.abs(rowLat[j] - rowLat[j + 1]) : 0.001;
    const rowOff = j * nx;
    for (let i = 0; i < nx; i++) {
      const idx = rowOff + i;
      const dbm = smoothedAll[idx];
      if (dbm <= -132.5) continue;

      let relief = 1.0;
      if (demConnected) {
        const gLon = minLon + dLonStep * i;
        const eW = sampleDemBilinear(gLat, gLon - dLonStep, dem);
        const eE = sampleDemBilinear(gLat, gLon + dLonStep, dem);
        const eN = sampleDemBilinear(gLat + dLatStep, gLon, dem);
        const eS = sampleDemBilinear(gLat - dLatStep, gLon, dem);
        // Sun from NW: positive when NW is higher or slope faces NW
        const dzDx = (eE - eW) / (2.0 * cellScaleM);
        const dzDy = (eN - eS) / (2.0 * cellScaleM);
        const shade = (-dzDx + dzDy) * 1.35;
        relief = clamp(1.0 + shade * 0.14, 0.88, 1.12);
      }

      const [r, g, b, a] = rfPixelToRgba(dbm, smoothedDirect[idx], viewMode, relief);
      const o = idx * 4;
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = a;
    }
  }

  // 8. Extract smooth Marching-Squares vector GeoJSON iso-dBm contour curves (-128 / -120 / -110 / -100 dBm)
  const contourField = smoothField5x5(smoothField5x5(smoothedAll, nx, ny), nx, ny);
  const contourLevels: Array<{ dbm: number; color: string; label: string }> = [
    { dbm: -128.0, color: "#fb7185", label: "-128 dBm" },
    { dbm: -120.0, color: "#facc15", label: "-120 dBm" },
    { dbm: -110.0, color: "#4ade80", label: "-110 dBm" },
    { dbm: -100.0, color: "#67e8f9", label: "-100 dBm" },
  ];
  const contourFeatures: Array<Record<string, unknown>> = [];
  const stride = 2;
  const gxMax = Math.floor((nx - 1) / stride);
  const gyMax = Math.floor((ny - 1) / stride);
  const latticeW = gxMax + 1;
  const horizOffset = (gyMax + 1) * latticeW;

  const hKey = (gx: number, gy: number): number => gy * latticeW + gx;
  const vKey = (gx: number, gy: number): number => horizOffset + gy * latticeW + gx;
  const normScalar = (v: number): number => (v < -160 ? -138.0 : v);
  const interpFrac = (va: number, vb: number, lv: number): number => {
    const a = normScalar(va);
    const b = normScalar(vb);
    return clamp((lv - a) / (Math.abs(b - a) < 1e-4 ? 1e-4 : b - a), 0.0, 1.0);
  };
  const gridToLonLat = (fx: number, fy: number): [number, number] => {
    const lon = minLon + dLonStep * clamp(fx, 0, nx - 1);
    const r0 = clamp(Math.floor(fy), 0, ny - 1);
    const r1 = Math.min(ny - 1, r0 + 1);
    const wy = clamp(fy - r0, 0, 1);
    const lat = rowLat[r0] * (1.0 - wy) + rowLat[r1] * wy;
    return [lon, lat];
  };

  for (const spec of contourLevels) {
    const lv = spec.dbm;
    const adj = new Map<number, Array<{ key: number; pt: [number, number]; edgeId: number }>>();
    const ptByKey = new Map<number, [number, number]>();
    let edgeSeq = 0;

    const addSeg = (kA: number, pA: [number, number], kB: number, pB: [number, number]) => {
      if (kA === kB) return;
      const eid = edgeSeq++;
      ptByKey.set(kA, pA);
      ptByKey.set(kB, pB);
      let listA = adj.get(kA);
      if (!listA) {
        listA = [];
        adj.set(kA, listA);
      }
      listA.push({ key: kB, pt: pB, edgeId: eid });
      let listB = adj.get(kB);
      if (!listB) {
        listB = [];
        adj.set(kB, listB);
      }
      listB.push({ key: kA, pt: pA, edgeId: eid });
    };

    for (let gy = 0; gy < gyMax; gy++) {
      const y0 = gy * stride;
      const y1 = y0 + stride;
      for (let gx = 0; gx < gxMax; gx++) {
        const x0 = gx * stride;
        const x1 = x0 + stride;
        const tl = contourField[y0 * nx + x0];
        const tr = contourField[y0 * nx + x1];
        const br = contourField[y1 * nx + x1];
        const bl = contourField[y1 * nx + x0];
        if (tl < -160 && tr < -160 && br < -160 && bl < -160) continue;

        const mask =
          (tl >= lv ? 8 : 0) |
          (tr >= lv ? 4 : 0) |
          (br >= lv ? 2 : 0) |
          (bl >= lv ? 1 : 0);
        if (mask === 0 || mask === 15) continue;

        const kTop = hKey(gx, gy);
        const kRight = vKey(gx + 1, gy);
        const kBot = hKey(gx, gy + 1);
        const kLeft = vKey(gx, gy);
        const pTop = (): [number, number] => gridToLonLat(x0 + interpFrac(tl, tr, lv) * stride, y0);
        const pRight = (): [number, number] => gridToLonLat(x1, y0 + interpFrac(tr, br, lv) * stride);
        const pBot = (): [number, number] => gridToLonLat(x0 + interpFrac(bl, br, lv) * stride, y1);
        const pLeft = (): [number, number] => gridToLonLat(x0, y0 + interpFrac(tl, bl, lv) * stride);

        switch (mask) {
          case 1:
          case 14:
            addSeg(kLeft, pLeft(), kBot, pBot());
            break;
          case 2:
          case 13:
            addSeg(kBot, pBot(), kRight, pRight());
            break;
          case 3:
          case 12:
            addSeg(kLeft, pLeft(), kRight, pRight());
            break;
          case 4:
          case 11:
            addSeg(kTop, pTop(), kRight, pRight());
            break;
          case 5: {
            const centerVal = 0.25 * (normScalar(tl) + normScalar(tr) + normScalar(br) + normScalar(bl));
            if (centerVal >= lv) {
              addSeg(kLeft, pLeft(), kTop, pTop());
              addSeg(kBot, pBot(), kRight, pRight());
            } else {
              addSeg(kTop, pTop(), kRight, pRight());
              addSeg(kLeft, pLeft(), kBot, pBot());
            }
            break;
          }
          case 6:
          case 9:
            addSeg(kTop, pTop(), kBot, pBot());
            break;
          case 7:
          case 8:
            addSeg(kLeft, pLeft(), kTop, pTop());
            break;
          case 10: {
            const centerVal = 0.25 * (normScalar(tl) + normScalar(tr) + normScalar(br) + normScalar(bl));
            if (centerVal >= lv) {
              addSeg(kTop, pTop(), kRight, pRight());
              addSeg(kLeft, pLeft(), kBot, pBot());
            } else {
              addSeg(kLeft, pLeft(), kTop, pTop());
              addSeg(kBot, pBot(), kRight, pRight());
            }
            break;
          }
        }
      }
    }

    if (edgeSeq > 0) {
      const usedEdges = new Uint8Array(edgeSeq);
      const lines: Array<Array<[number, number]>> = [];
      const traceFrom = (startKey: number, firstEdge: { key: number; pt: [number, number]; edgeId: number }) => {
        usedEdges[firstEdge.edgeId] = 1;
        const chain: Array<[number, number]> = [ptByKey.get(startKey)!, firstEdge.pt];
        let curKey = firstEdge.key;
        let guard = 0;
        while (guard++ < 30000) {
          if (curKey === startKey) break;
          const nextList = adj.get(curKey);
          const nxt = nextList?.find((e) => !usedEdges[e.edgeId]);
          if (!nxt) break;
          usedEdges[nxt.edgeId] = 1;
          chain.push(nxt.pt);
          curKey = nxt.key;
        }
        const isClosed = curKey === startKey && chain.length >= 4;
        if (isClosed) {
          const smoothedRing = smoothContourChain(chain.slice(0, -1), true);
          if (smoothedRing.length >= 5) lines.push(smoothedRing);
        } else if (chain.length >= 4) {
          const smoothedOpen = smoothContourChain(chain, false);
          if (smoothedOpen.length >= 2) lines.push(smoothedOpen);
        }
      };

      // Pass 1: Trace full open boundary-to-boundary contour arcs from degree-1 endpoints
      for (const [startKey, neighbors] of adj.entries()) {
        if (neighbors.length !== 1) continue;
        const firstEdge = neighbors[0];
        if (!usedEdges[firstEdge.edgeId]) traceFrom(startKey, firstEdge);
      }

      // Pass 2: Trace closed contour loops seamlessly without mid-chain splits
      for (const [startKey, neighbors] of adj.entries()) {
        for (const firstEdge of neighbors) {
          if (usedEdges[firstEdge.edgeId]) continue;
          traceFrom(startKey, firstEdge);
        }
      }

      if (lines.length > 0) {
        contourFeatures.push({
          type: "Feature",
          properties: { dbm: spec.dbm, color: spec.color, label: spec.label },
          geometry: { type: "MultiLineString", coordinates: lines },
        });
      }
    }
  }
  const contoursGeoJson: Record<string, unknown> = {
    type: "FeatureCollection",
    features: contourFeatures,
  };

  const coordinates: [[number, number], [number, number], [number, number], [number, number]] = [
    [minLon, maxLat], // NW
    [maxLon, maxLat], // NE
    [maxLon, minLat], // SE
    [minLon, minLat], // SW
  ];

  const calibrationMeta: SplatCalibrationMeta = {
    anchoredLinks: cal.anchoredLinks,
    calibratedNodes: cal.calibratedNodes,
    medianResidualDb: cal.medianResidualDb,
    meanErpDeltaDb: cal.meanErpDeltaDb,
    mode,
    viewMode,
    scopeMode,
    contoursOn,
    liveWindowSec: effLiveWinSec,
    focusNodeId: mode === "viewshed" ? focusIdClean : undefined,
    focusNodeName,
    emitterCount: emitters.length,
  };

  return {
    coverageGeoJson: {
      type: "FeatureCollection",
      generated: nowSec,
      node_count: valid.length,
      dem_connected: demConnected,
      buildings_3d: false,
      buildings_count: 0,
      splat_active: true,
      calibration: calibrationMeta,
      features: linkFeatures,
    },
    splat: {
      width: nx,
      height: ny,
      coordinates,
      rgba,
      bounds: { minLat, maxLat, minLon, maxLon },
      calibration: calibrationMeta,
      contoursGeoJson,
    },
  };
}

// ============================================================================
// 5-Pillar Mesh Connectedness Scorer (Port of `rf-engine/mesh_pathing.py`)
// ============================================================================

interface GraphEdge {
  u: string;
  v: string;
  quality: "proven" | "los" | "graze";
  rank: number;
  fresnelPct: number;
  distKm: number;
  baseCost: number;
}

function baseRfWeight(quality: "proven" | "los" | "graze", fresnelPct: number, distKm: number): number {
  if (quality === "proven") return 0.85 + 0.003 * distKm;
  if (quality === "los") {
    const fn = clamp((fresnelPct - 60.0) / 40.0, 0.0, 1.0);
    return 1.0 + 0.15 * (1.0 - fn) + 0.004 * distKm;
  }
  const fn = clamp(Math.max(0.0, fresnelPct) / 60.0, 0.0, 1.0);
  return 2.35 + 1.25 * (1.0 - fn) + 0.008 * distKm;
}

function connectedComponents(
  nodeIds: string[],
  adj: Map<string, Array<{ to: string; quality: string; baseCost: number }>>,
  allowGraze: boolean,
  excluded: Set<string>
): string[][] {
  const seen = new Set<string>();
  const comps: string[][] = [];
  for (const n of nodeIds) {
    if (excluded.has(n) || seen.has(n)) continue;
    const comp: string[] = [];
    const q = [n];
    seen.add(n);
    while (q.length > 0) {
      const u = q.shift()!;
      comp.push(u);
      for (const e of adj.get(u) || []) {
        if (excluded.has(e.to) || seen.has(e.to)) continue;
        if (!allowGraze && e.quality === "graze") continue;
        seen.add(e.to);
        q.push(e.to);
      }
    }
    comps.push(comp);
  }
  comps.sort((a, b) => b.length - a.length);
  return comps;
}

function dijkstraHops(
  nodesSet: Set<string>,
  adj: Map<string, Array<{ to: string; quality: string; baseCost: number }>>,
  src: string,
  kingSet: Set<string>,
  allowGraze: boolean,
  excluded: Set<string>
): Map<string, number> {
  const dist = new Map<string, number>();
  const hops = new Map<string, number>();
  if (excluded.has(src) || !nodesSet.has(src)) return hops;
  dist.set(src, 0);
  hops.set(src, 0);
  const visited = new Set<string>();

  while (visited.size < nodesSet.size) {
    let u: string | null = null;
    let bestD = Infinity;
    for (const [k, d] of dist.entries()) {
      if (!visited.has(k) && d < bestD) {
        bestD = d;
        u = k;
      }
    }
    if (!u) break;
    visited.add(u);
    const hU = hops.get(u) || 0;

    for (const edge of adj.get(u) || []) {
      const v = edge.to;
      if (excluded.has(v) || !nodesSet.has(v)) continue;
      if (!allowGraze && edge.quality === "graze") continue;
      let w = edge.baseCost;
      const uKing = kingSet.has(u);
      const vKing = kingSet.has(v);
      if (uKing && vKing && edge.quality !== "graze") w *= 0.65;
      else if (uKing || vKing) w *= 0.72;
      else if (u !== src) w *= 1.15;
      const nh = hU + 1;
      if (nh > 7) w += 4.0 * (nh - 7);
      const nd = bestD + w;
      if (nd + 1e-9 < (dist.get(v) ?? Infinity)) {
        dist.set(v, nd);
        hops.set(v, nh);
      }
    }
  }
  return hops;
}

export function computeConnectednessScore(
  rawNodes: RfInputNode[],
  coverageFc: Record<string, unknown>,
  traces: Record<string, RfTraceInput>
): Record<string, unknown> {
  const nodesMap = new Map<string, RfInputNode>();
  for (const n of rawNodes) {
    if (typeof n.lat === "number" && typeof n.lon === "number" && !(n.lat === 0 && n.lon === 0)) {
      nodesMap.set(n.id.toLowerCase(), { ...n, id: n.id.toLowerCase() });
    }
  }

  const nodeIds = Array.from(nodesMap.keys());
  if (nodeIds.length < 2) {
    return {
      ok: true,
      score: 0,
      tier: "Insufficient Nodes",
      color: "#94a3b8",
      node_count: nodeIds.length,
      giant_component: nodeIds.length,
      pillars: { reachability: 0, link_quality: 0, spof_resilience: 0, hop_efficiency: 0, king_backbone: 0 },
    };
  }

  const edgesMap = new Map<string, GraphEdge>();
  const feats = (coverageFc.features as Array<Record<string, unknown>>) || [];
  for (const feat of feats) {
    const props = (feat.properties || {}) as Record<string, unknown>;
    if (props.kind !== "link") continue;
    const u = String(props.from || "").toLowerCase();
    const v = String(props.to || "").toLowerCase();
    if (!nodesMap.has(u) || !nodesMap.has(v) || u === v) continue;
    const los = String(props.los || "clear");
    if (los === "blocked") continue;
    const quality: "los" | "graze" = los === "graze" ? "graze" : "los";
    const rank = quality === "los" ? 2 : 1;
    const fresnelPct = Number(props.fresnel_pct ?? 80);
    const distKm = Number(props.dist_km ?? haversineKm(nodesMap.get(u)!.lat, nodesMap.get(u)!.lon, nodesMap.get(v)!.lat, nodesMap.get(v)!.lon));
    const key = u < v ? `${u}|${v}` : `${v}|${u}`;
    edgesMap.set(key, {
      u: u < v ? u : v,
      v: u < v ? v : u,
      quality,
      rank,
      fresnelPct,
      distKm,
      baseCost: baseRfWeight(quality, fresnelPct, distKm),
    });
  }

  // Fold in empirical over-the-air traceroutes
  for (const tr of Object.values(traces || {})) {
    if (!tr || tr.status !== "traced" || !Array.isArray(tr.path) || tr.path.length < 2) continue;
    for (let i = 0; i < tr.path.length - 1; i++) {
      const a = String(tr.path[i]).toLowerCase();
      const b = String(tr.path[i + 1]).toLowerCase();
      if (!nodesMap.has(a) || !nodesMap.has(b) || a === b) continue;
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      const distKm = haversineKm(nodesMap.get(a)!.lat, nodesMap.get(a)!.lon, nodesMap.get(b)!.lat, nodesMap.get(b)!.lon);
      edgesMap.set(key, {
        u: a < b ? a : b,
        v: a < b ? b : a,
        quality: "proven",
        rank: 3,
        fresnelPct: 85,
        distKm,
        baseCost: baseRfWeight("proven", 85, distKm),
      });
    }
  }

  const adj = new Map<string, Array<{ to: string; quality: string; baseCost: number }>>();
  for (const id of nodeIds) adj.set(id, []);
  for (const e of edgesMap.values()) {
    adj.get(e.u)!.push({ to: e.v, quality: e.quality, baseCost: e.baseCost });
    adj.get(e.v)!.push({ to: e.u, quality: e.quality, baseCost: e.baseCost });
  }

  const kingSet = new Set<string>();
  for (const [id, n] of nodesMap.entries()) {
    const role = String(n.role || "").toUpperCase();
    if (n.isKing || role.includes("ROUTER") || role.includes("REPEATER")) {
      kingSet.add(id);
    }
  }

  const emptyEx = new Set<string>();
  const comps = connectedComponents(nodeIds, adj, true, emptyEx);
  const giant = comps[0] || [];
  const giantSet = new Set(giant);
  const nTotal = nodeIds.length;
  const cMax = giant.length;

  // 1. Reachability (30 pts)
  const reachRatio = (cMax - 1) / Math.max(1, nTotal - 1);
  const pReach = 30.0 * Math.pow(reachRatio, 1.25);

  // 2. Link Quality (20 pts)
  const usableEdges = Array.from(edgesMap.values());
  const losEdges = usableEdges.filter((e) => e.quality === "los" || e.quality === "proven");
  const losEdgeRatio = usableEdges.length ? losEdges.length / usableEdges.length : 0;
  const losComps = connectedComponents(nodeIds, adj, false, emptyEx);
  const losGiant = losComps[0]?.length || 0;
  const pureLosReach = (losGiant - 1) / Math.max(1, nTotal - 1);
  const pQuality = usableEdges.length ? 20.0 * (0.6 * pureLosReach + 0.4 * losEdgeRatio) : 0;

  // 3. SPOF Resilience (25 pts)
  const spofRows: Array<{ id: string; disconnected: number; survival_pct: number }> = [];
  let sWorst = cMax === 2 ? 1.0 : 0.0;
  let sAvg3 = sWorst;
  if (cMax >= 3) {
    const cands = Array.from(kingSet).filter((k) => giantSet.has(k));
    const checkList = cands.length > 0 ? cands : giant;
    const survs: number[] = [];
    for (const cand of checkList) {
      const sub = connectedComponents(giant, adj, true, new Set([cand]));
      const subMax = sub[0]?.length || 0;
      const surv = subMax / Math.max(1, cMax - 1);
      const lost = cMax - 1 - subMax;
      survs.push(surv);
      spofRows.push({ id: cand, disconnected: lost, survival_pct: Math.round(surv * 1000) / 10 });
    }
    survs.sort((a, b) => a - b);
    spofRows.sort((a, b) => b.disconnected - a.disconnected);
    sWorst = survs[0] ?? 1.0;
    const top3 = survs.slice(0, Math.min(3, survs.length));
    sAvg3 = top3.reduce((s, v) => s + v, 0) / Math.max(1, top3.length);
  }
  let degGe2 = 0;
  for (const u of giant) {
    const nbrs = (adj.get(u) || []).filter((e) => giantSet.has(e.to));
    if (nbrs.length >= 2) degGe2++;
  }
  const bRed = degGe2 / Math.max(1, cMax);
  const pSpof = cMax >= 2 ? 25.0 * (0.5 * sWorst + 0.25 * sAvg3 + 0.25 * bRed) : 0;

  // 4. Hop Efficiency (15 pts)
  const pairHops: number[] = [];
  const sample = giant.slice(0, 50);
  for (const s of sample) {
    const hMap = dijkstraHops(giantSet, adj, s, kingSet, true, emptyEx);
    for (const [t, h] of hMap.entries()) {
      if (t !== s) pairHops.push(h);
    }
  }
  let meanHops = 0;
  let le4Ratio = 0;
  let pHops = 0;
  if (pairHops.length > 0) {
    meanHops = pairHops.reduce((a, b) => a + b, 0) / pairHops.length;
    le4Ratio = pairHops.filter((h) => h <= 4).length / pairHops.length;
    pHops = 15.0 * (0.65 * le4Ratio + 0.35 * clamp((6.0 - meanHops) / 4.0, 0.0, 1.0));
  }

  // 5. King Backbone (10 pts)
  const giantKings = Array.from(kingSet).filter((k) => giantSet.has(k));
  const targetKings = cMax >= 4 ? Math.max(2, Math.min(5, Math.round(cMax / 10))) : 1;
  const kingCountScore = clamp(giantKings.length / Math.max(1, targetKings), 0.0, 1.0);
  let kingMeshRatio = giantKings.length === 1 ? 0.25 : 0.0;
  if (giantKings.length >= 2) {
    let kAdjOk = 0;
    for (const k of giantKings) {
      const hk = dijkstraHops(giantSet, adj, k, kingSet, false, emptyEx);
      if (giantKings.some((ok) => ok !== k && (hk.get(ok) ?? 99) <= 2)) kAdjOk++;
    }
    kingMeshRatio = kAdjOk / giantKings.length;
  }
  const pKing = cMax >= 2 ? 10.0 * (0.5 * kingCountScore + 0.5 * kingMeshRatio) : 0;

  let rawTotal = pReach + pQuality + pSpof + pHops + pKing;
  if (cMax >= 5 && sWorst < 0.5) rawTotal = Math.min(rawTotal, 64.0);
  const score = Math.round(clamp(rawTotal, 0, 100));

  let tier = "Fragmented";
  let color = "#ef4444";
  if (score >= 85) {
    tier = "Fortress Mesh";
    color = "#10b981";
  } else if (score >= 70) {
    tier = "Robust";
    color = "#22d3ee";
  } else if (score >= 50) {
    tier = "Moderate";
    color = "#f59e0b";
  } else if (score >= 30) {
    tier = "Fragile";
    color = "#f97316";
  }

  return {
    ok: true,
    score,
    tier,
    color,
    node_count: nTotal,
    giant_component: cMax,
    component_count: comps.length,
    reachability_pct: Math.round(reachRatio * 1000) / 10,
    los_links: losEdges.length,
    graze_links: usableEdges.length - losEdges.length,
    mean_hops: Math.round(meanHops * 100) / 100,
    hops_le4_pct: Math.round(le4Ratio * 1000) / 10,
    worst_spof_survival_pct: Math.round(sWorst * 1000) / 10,
    king_count: giantKings.length,
    pillars: {
      reachability: Math.round(pReach * 10) / 10,
      link_quality: Math.round(pQuality * 10) / 10,
      spof_resilience: Math.round(pSpof * 10) / 10,
      hop_efficiency: Math.round(pHops * 10) / 10,
      king_backbone: Math.round(pKing * 10) / 10,
    },
    top_spof: spofRows.slice(0, 6),
  };
}

// ============================================================================
// Optimal KING Relay Site Planner & 3m-30m Mast Scrubber (`relay_planner.py`)
// ============================================================================

interface PlannerNodeEvidence {
  id: string;
  short: string;
  lat: number;
  lon: number;
  isLive: boolean;
  isLocal: boolean;
  isKing: boolean;
  statusTag: "proven" | "fragile_multihop" | "unreachable" | "untraced";
  demandW: number;
  rxAgl: number;
}

function evaluateCandidateAcrossMasts(
  candLat: number,
  candLon: number,
  nodes: PlannerNodeEvidence[],
  dem: DemTileMap,
  steps = 40
): Record<string, unknown> {
  const groundM = sampleDemBilinear(candLat, candLon, dem);
  const profiles: Array<{ node: PlannerNodeEvidence; distKm: number; distM: number; prof: Float32Array; hNode: number }> = [];

  for (const nd of nodes) {
    const dKm = haversineKm(candLat, candLon, nd.lat, nd.lon);
    if (dKm > 28.0 || dKm < 0.05) continue;
    const prof = new Float32Array(steps);
    for (let s = 0; s < steps; s++) {
      const t = s / (steps - 1);
      prof[s] = sampleDemBilinear(candLat + (nd.lat - candLat) * t, candLon + (nd.lon - candLon) * t, dem);
    }
    profiles.push({
      node: nd,
      distKm: dKm,
      distM: Math.max(dKm * 1000.0, 25.0),
      prof,
      hNode: prof[steps - 1] + nd.rxAgl,
    });
  }

  const mastCurve: Array<{
    mast_m: number;
    mast_ft: number;
    site_score: number;
    clear_nodes: number;
    graze_nodes: number;
    rescued_nodes: number;
    deadspots_lit: number;
  }> = [];
  const linksByMast: Record<
    string,
    Array<{ id: string; short: string; lat: number; lon: number; quality: "clear" | "graze"; rescued: boolean }>
  > = {};

  const nTotal = Math.max(1, nodes.length);

  for (const mastM of MAST_HEIGHTS_M) {
    const hTx = groundM + mastM;
    let clearNodes = 0;
    let grazeNodes = 0;
    let rescuedNodes = 0;
    let weightedReach = 0;
    let kingBackboneLinks = 0;
    const links: Array<{ id: string; short: string; lat: number; lon: number; quality: "clear" | "graze"; rescued: boolean }> = [];

    for (const item of profiles) {
      const ldiff = deygout2EdgeRayLoss(item.prof, steps, hTx, item.hNode, item.distM);
      const fspl = FSPL_CONST + 20.0 * Math.log10(Math.max(item.distKm, 0.04));
      const rxDbm = DEFAULT_TX_DBM + ANT_GAIN_DB - MISC_LOSS_DB - BASE_CLUTTER_DB - fspl - ldiff;
      if (rxDbm < -123.0) continue;

      const quality: "clear" | "graze" = ldiff <= 6.0 && rxDbm >= -114.0 ? "clear" : "graze";
      const isRescued = item.node.statusTag === "unreachable" || item.node.statusTag === "untraced";
      if (quality === "clear") {
        clearNodes++;
        weightedReach += item.node.demandW * 1.0;
        if (item.node.isKing || item.node.isLocal) kingBackboneLinks++;
      } else {
        grazeNodes++;
        weightedReach += item.node.demandW * 0.45;
      }
      if (isRescued) rescuedNodes++;

      links.push({
        id: item.node.id,
        short: item.node.short,
        lat: item.node.lat,
        lon: item.node.lon,
        quality,
        rescued: isRescued,
      });
    }

    const reachNorm = clamp((clearNodes + 0.45 * grazeNodes) / Math.max(1, Math.min(nTotal, 18)), 0, 1);
    const rescueNorm = clamp(weightedReach / Math.max(2.0, nTotal * 0.85), 0, 1);
    const trunkBonus = kingBackboneLinks >= 2 ? 1.0 : kingBackboneLinks === 1 ? 0.65 : 0.15;
    const rawScore = 100.0 * (0.44 * reachNorm + 0.36 * rescueNorm + 0.2 * trunkBonus);
    const siteScore = Math.round(clamp(rawScore, 5, 99));

    mastCurve.push({
      mast_m: mastM,
      mast_ft: Math.round(mastM * 3.28084),
      site_score: siteScore,
      clear_nodes: clearNodes,
      graze_nodes: grazeNodes,
      rescued_nodes: rescuedNodes,
      deadspots_lit: Math.min(rescuedNodes, Math.ceil(clearNodes / 3)),
    });
    linksByMast[String(mastM)] = links;
  }

  // Knee-of-curve optimal mast selection: pick smallest mast within 4 points of peak score (or highest efficiency)
  const maxScore = Math.max(...mastCurve.map((m) => m.site_score));
  const optEntry =
    mastCurve.find((m) => m.site_score >= maxScore - 3 && m.mast_m >= 6) ||
    mastCurve.reduce((best, cur) => (cur.site_score > best.site_score ? cur : best), mastCurve[0]);

  const estGain = Math.max(2, Math.min(28, Math.round(optEntry.rescued_nodes * 2.4 + optEntry.clear_nodes * 0.9)));

  return {
    lat: Math.round(candLat * 1e6) / 1e6,
    lon: Math.round(candLon * 1e6) / 1e6,
    ground_elev_m: Math.round(groundM),
    ground_elev_ft: Math.round(groundM * 3.28084),
    rooftop_m: 0,
    optimal_mast_m: optEntry.mast_m,
    optimal_mast_ft: optEntry.mast_ft,
    site_score: optEntry.site_score,
    est_connectedness_gain: estGain,
    clear_nodes: optEntry.clear_nodes,
    graze_nodes: optEntry.graze_nodes,
    rescued_nodes: optEntry.rescued_nodes,
    deadspots_lit: optEntry.deadspots_lit,
    mast_curve: mastCurve,
    links_by_mast: linksByMast,
  };
}

export function computeOptimalRelaySites(
  rawNodes: RfInputNode[],
  traces: Record<string, RfTraceInput>,
  sweepsCount: number,
  dem: DemTileMap,
  options: { topK?: number; customLat?: number; customLon?: number; liveWindowSec?: number | null; nowSec?: number } = {}
): Record<string, unknown> {
  const t0 = Date.now();
  const nowSec = typeof options.nowSec === "number" && Number.isFinite(options.nowSec)
    ? Math.floor(options.nowSec)
    : Math.floor(t0 / 1000);
  const effLiveWinSec = normalizeRfLiveWindowSec(options.liveWindowSec);
  const recentTracedIds = collectRecentTracedNodeIds(traces, effLiveWinSec, nowSec);
  const topK = clamp(options.topK ?? 5, 1, 8);

  const nodes: PlannerNodeEvidence[] = [];
  for (const n of rawNodes) {
    if (typeof n.lat !== "number" || typeof n.lon !== "number" || (n.lat === 0 && n.lon === 0)) continue;
    const idLow = n.id.toLowerCase();
    const tr = traces[n.id] || traces[idLow];
    let statusTag: PlannerNodeEvidence["statusTag"] = "untraced";
    let demandW = 1.25;
    if (tr?.status === "traced") {
      if ((tr.path?.length || 0) >= 4) {
        statusTag = "fragile_multihop";
        demandW = 1.15;
      } else {
        statusTag = "proven";
        demandW = 0.7;
      }
    } else if (tr?.status === "failed") {
      statusTag = "unreachable";
      demandW = 1.6;
    }

    const role = String(n.role || "CLIENT").toUpperCase();
    nodes.push({
      id: n.id,
      short: n.shortName || n.id.slice(-4),
      lat: n.lat,
      lon: n.lon,
      isLive: isRfNodeLive(n, effLiveWinSec, recentTracedIds, nowSec),
      isLocal: Boolean(n.isLocalActive),
      isKing: Boolean(n.isKing || role.includes("ROUTER") || role.includes("REPEATER")),
      statusTag,
      demandW,
      rxAgl: role.includes("ROUTER") || role.includes("REPEATER") ? 7.5 : 2.5,
    });
  }

  if (nodes.length === 0) {
    return { ok: false, error: "No GPS mesh nodes available yet to analyze." };
  }

  const summary = {
    total_nodes: nodes.length,
    live_nodes: nodes.filter((n) => n.isLive).length,
    unreachable_nodes: nodes.filter((n) => n.statusTag === "unreachable" || n.statusTag === "untraced").length,
    fragile_multihop_nodes: nodes.filter((n) => n.statusTag === "fragile_multihop").length,
    existing_kings: nodes.filter((n) => n.isKing).length,
    sweeps_analyzed: sweepsCount,
    traces_analyzed: Object.keys(traces || {}).length,
    deadspot_zones: Math.max(1, Math.round(nodes.filter((n) => n.statusTag !== "proven").length / 3)),
  };

  if (typeof options.customLat === "number" && typeof options.customLon === "number") {
    const scored = evaluateCandidateAcrossMasts(options.customLat, options.customLon, nodes, dem, 48);
    scored.rank = 0;
    scored.label = "Custom Audited Site";
    scored.why = `Ground ${scored.ground_elev_m}m (${scored.ground_elev_ft}ft) · Optimal ${scored.optimal_mast_m}m (${scored.optimal_mast_ft}ft) mast reaches ${scored.clear_nodes} Clear LOS + ${scored.graze_nodes} Graze nodes.`;
    return {
      ok: true,
      mode: "custom_audit",
      elapsed_ms: Date.now() - t0,
      custom_site: scored,
      network_summary: summary,
    };
  }

  // Coarse 26x26 terrain + demand heuristic scan + 3x3 crest refinement
  let sumLat = 0;
  let sumLon = 0;
  let minLat = 90;
  let maxLat = -90;
  let minLon = 180;
  let maxLon = -180;
  for (const n of nodes) {
    sumLat += n.lat;
    sumLon += n.lon;
    if (n.lat < minLat) minLat = n.lat;
    if (n.lat > maxLat) maxLat = n.lat;
    if (n.lon < minLon) minLon = n.lon;
    if (n.lon > maxLon) maxLon = n.lon;
  }
  const cLat = sumLat / nodes.length;
  const cLon = sumLon / nodes.length;
  minLat = Math.max(minLat - 0.018, cLat - 0.14);
  maxLat = Math.min(maxLat + 0.018, cLat + 0.14);
  minLon = Math.max(minLon - 0.024, cLon - 0.18);
  maxLon = Math.min(maxLon + 0.024, cLon + 0.18);

  const gN = 26;
  const cosLat = Math.cos((cLat * Math.PI) / 180.0);
  const cands: Array<{ lat: number; lon: number; elev: number; prox: number }> = [];
  let minElev = Infinity;
  let maxElev = -Infinity;
  let maxProx = 1e-5;

  for (let j = 0; j < gN; j++) {
    const glat = minLat + ((maxLat - minLat) * j) / (gN - 1);
    for (let i = 0; i < gN; i++) {
      const glon = minLon + ((maxLon - minLon) * i) / (gN - 1);
      // Skip spots within 280m of an existing KING/origin radio
      let tooClose = false;
      let prox = 0;
      for (const nd of nodes) {
        const dy = (glat - nd.lat) * 111.132;
        const dx = (glon - nd.lon) * (111.32 * cosLat);
        const d = Math.sqrt(dy * dy + dx * dx);
        if ((nd.isKing || nd.isLocal) && d < 0.28) {
          tooClose = true;
          break;
        }
        const effD = Math.max(0, d - 1.5) / 7.5;
        prox += nd.demandW * Math.exp(-(effD * effD));
      }
      if (tooClose) continue;
      const elev = sampleDemBilinear(glat, glon, dem);
      if (elev < minElev) minElev = elev;
      if (elev > maxElev) maxElev = elev;
      if (prox > maxProx) maxProx = prox;
      cands.push({ lat: glat, lon: glon, elev, prox });
    }
  }

  const elevSpan = Math.max(8.0, maxElev - minElev);
  const rankedSeeds = cands
    .map((c) => ({
      ...c,
      h: 0.54 * clamp((c.elev - minElev) / elevSpan, 0, 1.25) + 0.46 * (c.prox / maxProx),
    }))
    .sort((a, b) => b.h - a.h);

  const seeds: Array<[number, number]> = [];
  const dLatFine = (maxLat - minLat) / (gN * 3);
  const dLonFine = (maxLon - minLon) / (gN * 3);

  for (const item of rankedSeeds) {
    if (seeds.some(([slat, slon]) => haversineKm(item.lat, item.lon, slat, slon) < 0.85)) continue;
    // 3x3 local crest snap
    let bestLat = item.lat;
    let bestLon = item.lon;
    let bestE = item.elev;
    for (let sy = -1; sy <= 1; sy++) {
      for (let sx = -1; sx <= 1; sx++) {
        const tl = item.lat + sy * dLatFine;
        const to = item.lon + sx * dLonFine;
        const te = sampleDemBilinear(tl, to, dem);
        if (te > bestE) {
          bestE = te;
          bestLat = tl;
          bestLon = to;
        }
      }
    }
    seeds.push([bestLat, bestLon]);
    if (seeds.length >= 14) break;
  }

  const evaluated = seeds.map(([slat, slon]) => evaluateCandidateAcrossMasts(slat, slon, nodes, dem, 36));
  evaluated.sort((a, b) => {
    const sd = Number(b.site_score) - Number(a.site_score);
    if (sd !== 0) return sd;
    const rd = Number(b.rescued_nodes) - Number(a.rescued_nodes);
    if (rd !== 0) return rd;
    return Number(b.clear_nodes) - Number(a.clear_nodes);
  });

  const chosen: Array<Record<string, unknown>> = [];
  for (const cand of evaluated) {
    if (chosen.some((c) => haversineKm(Number(cand.lat), Number(cand.lon), Number(c.lat), Number(c.lon)) < 1.35)) {
      continue;
    }
    const rankNum = chosen.length + 1;
    cand.rank = rankNum;
    cand.label = rankNum === 1 ? "Optimal #1 KING Site" : `Rank #${rankNum} Relay Candidate`;
    cand.why = `Elev ${cand.ground_elev_m}m (${cand.ground_elev_ft}ft) · ${cand.optimal_mast_m}m (${cand.optimal_mast_ft}ft) mast unlocks ${cand.clear_nodes} Clear LOS & ${cand.graze_nodes} Graze links, rescuing ${cand.rescued_nodes} untraced/dead nodes.`;
    chosen.push(cand);
    if (chosen.length >= topK) break;
  }

  return {
    ok: true,
    mode: "auto_optimal",
    generated_at: nowSec,
    elapsed_ms: Date.now() - t0,
    candidates_evaluated: evaluated.length,
    network_summary: summary,
    sites: chosen,
  };
}
