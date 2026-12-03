/**
 * Field RF Survey Grid & Prediction Residual Calibrator
 * Incorporates empirical coverage estimation & prediction-vs-measured comparison concepts
 * from SupremeVerminLabs/MeshSurvey-MT (MIT License, Copyright (c) 2026 MeshSurvey contributors):
 *   - Cosine-latitude-corrected metric square grid (`Grid` in `Coverage.kt`, default 250 m cells)
 *   - Per-cell median RSSI / median SNR aggregation, direct (0-hop) count, & near-noise guard (`medianSnr < -5 dB`)
 *   - Predicted-vs-Measured residual comparison (`PredictionCompare` in `Prediction.kt`, ±6 dB tolerance):
 *       AGREES (#2e7d32), STRONGER (#1565c0), WEAKER (#e65100), HEARD_NOT_PREDICTED (#6a1b9a),
 *       PREDICTED_NOT_HEARD (#c62828), HEARD_NO_RSSI (#00838f)
 *   - Relayed last-byte (`relayNode & 0xff`) group candidate matcher (`Heard.kt`)
 *   - Closed-loop DEM Clutter Calibration: uses `medianResidualDb` across non-noise direct cells
 *     to calibrate our 906.875 MHz Deygout RF solver's clutter offset (`[-8 dB, +14 dB]`)!
 */

import type { MeshNodeRecord } from "./ble-radio-manager";

export interface RfSurveyObservation {
  ts: number;
  lat: number;
  lon: number;
  txId: string;
  txLat?: number | null;
  txLon?: number | null;
  rssi: number | null;
  snr: number | null;
  hopsAway: number | null;
  relayByte?: number | null;
}

export interface RfSurveyTrackPoint {
  ts: number;
  lat: number;
  lon: number;
  radioReady: boolean;
}

export type SurveyCellClass =
  | "AGREES"
  | "STRONGER"
  | "WEAKER"
  | "HEARD_NOT_PREDICTED"
  | "PREDICTED_NOT_HEARD"
  | "BOTH_NONE"
  | "HEARD_NO_RSSI"
  | "MEASURED";

const CELL_COLORS: Record<SurveyCellClass, string> = {
  AGREES: "#2e7d32",
  STRONGER: "#1565c0",
  WEAKER: "#e65100",
  HEARD_NOT_PREDICTED: "#8e24aa",
  PREDICTED_NOT_HEARD: "#c62828",
  BOTH_NONE: "#64748b",
  HEARD_NO_RSSI: "#00838f",
  MEASURED: "#10b981",
};

export class MetricSurveyGrid {
  private readonly dLat: number;

  constructor(public readonly sizeM = 250.0) {
    this.dLat = sizeM / 111320.0;
  }

  private dLon(row: number): number {
    const centerLat = (row + 0.5) * this.dLat;
    const cosLat = Math.max(0.01, Math.cos((centerLat * Math.PI) / 180.0));
    return this.sizeM / (111320.0 * cosLat);
  }

  public key(lat: number, lon: number): string {
    const row = Math.floor(lat / this.dLat);
    const col = Math.floor(lon / this.dLon(row));
    return `${row}:${col}`;
  }

  public bounds(key: string): { lat0: number; lat1: number; lon0: number; lon1: number; cLat: number; cLon: number } {
    const [rStr, cStr] = key.split(":");
    const row = Number.parseInt(rStr, 10);
    const col = Number.parseInt(cStr, 10);
    const lat0 = row * this.dLat;
    const lat1 = lat0 + this.dLat;
    const dl = this.dLon(row);
    const lon0 = col * dl;
    const lon1 = lon0 + dl;
    return {
      lat0,
      lat1,
      lon0,
      lon1,
      cLat: (lat0 + lat1) * 0.5,
      cLon: (lon0 + lon1) * 0.5,
    };
  }
}

export function medianOf(vals: number[]): number | null {
  if (!vals.length) return null;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

/**
 * Match Meshtastic `relay_node` 1-byte suffix (`mt:~xx`) to known nodes, prioritizing ROUTER / REPEATER roles
 * (adapted from MeshSurvey-MT `Heard.kt`).
 */
export function resolveRelayByteLabel(relayByte: number | undefined | null, knownNodes: MeshNodeRecord[]): string {
  if (relayByte === undefined || relayByte === null || relayByte <= 0) return "";
  const hex2 = (relayByte & 0xff).toString(16).padStart(2, "0").toLowerCase();
  const groupTag = `mt:~${hex2}`;
  const cands = knownNodes
    .filter((n) => n.id.toLowerCase().endsWith(hex2))
    .sort((a, b) => {
      const aR = /ROUTER|REPEATER/i.test(a.role || "") ? 0 : 1;
      const bR = /ROUTER|REPEATER/i.test(b.role || "") ? 0 : 1;
      return aR - bR;
    });
  if (cands.length === 0) return groupTag;
  if (cands.length === 1) return `${cands[0].shortName || cands[0].name} (${groupTag})`;
  const top2 = cands
    .slice(0, 2)
    .map((c) => c.shortName || c.name)
    .join(" or ");
  return `possibly ${top2}${cands.length > 2 ? ` +${cands.length - 2}` : ""} (${groupTag})`;
}

interface PolyBand {
  lo: number;
  hi: number | null;
  rings: number[][][];
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
}

function pointInRingLonLat(ring: number[][], lon: number, lat: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-15) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function extractPredictionBands(coverageGeoJson: Record<string, unknown> | null | undefined): PolyBand[] {
  const out: PolyBand[] = [];
  const feats = (coverageGeoJson?.features as Array<Record<string, unknown>>) || [];
  const tierToDbm: Record<string, [number, number | null]> = {
    strong: [-105.0, null],
    moderate: [-118.0, -105.0],
    fringe: [-126.0, -118.0],
  };

  for (const f of feats) {
    const props = (f.properties as Record<string, unknown>) || {};
    const geom = (f.geometry as Record<string, unknown>) || {};
    let lo: number | null = null;
    let hi: number | null = null;

    if (typeof props.tier === "string" && tierToDbm[props.tier]) {
      [lo, hi] = tierToDbm[props.tier];
    } else {
      for (const k of ["dbm", "signal_dbm", "rssi"]) {
        const v = Number(props[k]);
        if (Number.isFinite(v) && v >= -200 && v <= 30) {
          lo = v;
          break;
        }
      }
    }
    if (lo === null) continue;

    const gType = String(geom.type || "");
    const rawPolys: number[][][][] =
      gType === "Polygon"
        ? [geom.coordinates as number[][][]]
        : gType === "MultiPolygon"
        ? (geom.coordinates as number[][][][])
        : [];

    for (const rings of rawPolys) {
      if (!rings || !rings[0] || rings[0].length < 3) continue;
      let minLon = 180;
      let maxLon = -180;
      let minLat = 90;
      let maxLat = -90;
      for (const pt of rings[0]) {
        if (pt[0] < minLon) minLon = pt[0];
        if (pt[0] > maxLon) maxLon = pt[0];
        if (pt[1] < minLat) minLat = pt[1];
        if (pt[1] > maxLat) maxLat = pt[1];
      }
      out.push({ lo, hi, rings, minLat, maxLat, minLon, maxLon });
    }
  }

  out.sort((a, b) => b.lo - a.lo);
  return out;
}

function queryPredictedBand(
  bands: PolyBand[],
  lat: number,
  lon: number
): { kind: "in_band"; lo: number; hi: number | null } | { kind: "below"; floorDbm: number } | { kind: "none" } {
  if (!bands.length) return { kind: "none" };
  for (const b of bands) {
    if (lat < b.minLat || lat > b.maxLat || lon < b.minLon || lon > b.maxLon) continue;
    if (!pointInRingLonLat(b.rings[0], lon, lat)) continue;
    let inHole = false;
    for (let h = 1; h < b.rings.length; h++) {
      if (pointInRingLonLat(b.rings[h], lon, lat)) {
        inHole = true;
        break;
      }
    }
    if (!inHole) {
      return { kind: "in_band", lo: b.lo, hi: b.hi };
    }
  }
  return { kind: "below", floorDbm: -126.0 };
}

export interface RfSurveySummary {
  ok: true;
  cellSizeM: number;
  totalCells: number;
  heardCells: number;
  agrees: number;
  stronger: number;
  weaker: number;
  heardNotPredicted: number;
  predictedNotHeard: number;
  heardNoRssi: number;
  nearNoiseCells: number;
  receptionsUsed: number;
  medianResidualDb: number | null;
  recommendedClutterDeltaDb: number;
  summaryLines: string[];
  geojson: {
    type: "FeatureCollection";
    features: Array<Record<string, unknown>>;
  };
}

export function buildRfSurveyComparison(
  observations: RfSurveyObservation[],
  track: RfSurveyTrackPoint[],
  coverageGeoJson: Record<string, unknown> | null | undefined,
  knownNodes: MeshNodeRecord[],
  cellSizeM = 250.0,
  toleranceDb = 6.0
): RfSurveySummary {
  const grid = new MetricSurveyGrid(cellSizeM);
  const bands = extractPredictionBands(coverageGeoJson);

  interface CellAcc {
    rssis: number[];
    snrs: number[];
    residuals: number[];
    predLos: number[];
    predHis: number[];
    inBandCount: number;
    belowCount: number;
    noRssiCount: number;
    directCount: number;
    trackCount: number;
    lastRelayByte: number | null;
  }

  const cells = new Map<string, CellAcc>();
  const ensure = (k: string): CellAcc => {
    let c = cells.get(k);
    if (!c) {
      c = {
        rssis: [],
        snrs: [],
        residuals: [],
        predLos: [],
        predHis: [],
        inBandCount: 0,
        belowCount: 0,
        noRssiCount: 0,
        directCount: 0,
        trackCount: 0,
        lastRelayByte: null,
      };
      cells.set(k, c);
    }
    return c;
  };

  let receptionsUsed = 0;

  for (const o of observations) {
    if (!Number.isFinite(o.lat) || !Number.isFinite(o.lon)) continue;
    const k = grid.key(o.lat, o.lon);
    const acc = ensure(k);
    if (typeof o.snr === "number" && Number.isFinite(o.snr)) acc.snrs.push(o.snr);
    if (o.hopsAway === 0) acc.directCount += 1;
    if (o.relayByte) acc.lastRelayByte = o.relayByte;

    const pred = queryPredictedBand(bands, o.lat, o.lon);
    // Estimate RSSI from SNR when firmware omits rxRssi on NodeInfo frames (-115 + snr fallback)
    const rssiVal =
      typeof o.rssi === "number" && o.rssi < 0 && o.rssi >= -160
        ? o.rssi
        : typeof o.snr === "number" && Number.isFinite(o.snr)
        ? Math.round(-115.0 + o.snr)
        : null;

    if (rssiVal === null) {
      acc.noRssiCount += 1;
      continue;
    }

    // Only direct (0-hop) or unknown-hop packets calibrate TX propagation directly
    if (o.hopsAway !== null && o.hopsAway !== undefined && o.hopsAway > 0) {
      acc.rssis.push(rssiVal);
      continue;
    }

    receptionsUsed += 1;
    acc.rssis.push(rssiVal);
    if (pred.kind === "in_band") {
      acc.inBandCount += 1;
      acc.predLos.push(pred.lo);
      if (pred.hi !== null) acc.predHis.push(pred.hi);
      const res =
        rssiVal < pred.lo ? rssiVal - pred.lo : pred.hi !== null && rssiVal > pred.hi ? rssiVal - pred.hi : 0.0;
      acc.residuals.push(res);
    } else if (pred.kind === "below") {
      acc.belowCount += 1;
    }
  }

  for (const t of track) {
    if (!t.radioReady || !Number.isFinite(t.lat) || !Number.isFinite(t.lon)) continue;
    ensure(grid.key(t.lat, t.lon)).trackCount += 1;
  }

  let heardCells = 0;
  let agrees = 0;
  let stronger = 0;
  let weaker = 0;
  let heardNotPredicted = 0;
  let predictedNotHeard = 0;
  let heardNoRssi = 0;
  let nearNoiseCells = 0;
  const calibrationResiduals: number[] = [];
  const features: Array<Record<string, unknown>> = [];

  for (const [k, acc] of cells.entries()) {
    const b = grid.bounds(k);
    const medRssi = medianOf(acc.rssis);
    const medSnr = medianOf(acc.snrs);
    const medRes = medianOf(acc.residuals);
    const nearNoise = medSnr !== null && medSnr < -5.0;

    let cls: SurveyCellClass = "BOTH_NONE";

    if (acc.rssis.length > 0) {
      heardCells += 1;
      if (nearNoise) nearNoiseCells += 1;

      if (!bands.length) {
        cls = "MEASURED";
      } else if (acc.inBandCount === 0 && acc.belowCount > 0) {
        cls = "HEARD_NOT_PREDICTED";
        heardNotPredicted += 1;
      } else if (medRes === null || Math.abs(medRes) <= toleranceDb) {
        cls = "AGREES";
        agrees += 1;
      } else if (medRes > 0) {
        cls = "STRONGER";
        stronger += 1;
      } else {
        cls = "WEAKER";
        weaker += 1;
      }

      if (medRes !== null && !nearNoise && acc.inBandCount > 0) {
        calibrationResiduals.push(medRes);
      }
    } else if (acc.noRssiCount > 0) {
      cls = "HEARD_NO_RSSI";
      heardNoRssi += 1;
    } else if (acc.trackCount > 0) {
      const centerPred = queryPredictedBand(bands, b.cLat, b.cLon);
      if (centerPred.kind === "in_band") {
        cls = "PREDICTED_NOT_HEARD";
        predictedNotHeard += 1;
      } else {
        cls = "BOTH_NONE";
      }
    } else {
      continue;
    }

    const relayHint = resolveRelayByteLabel(acc.lastRelayByte, knownNodes);
    features.push({
      type: "Feature",
      properties: {
        kind: "survey-cell",
        cellKey: k,
        cellClass: cls,
        color: CELL_COLORS[cls],
        receptions: acc.rssis.length + acc.noRssiCount,
        direct: acc.directCount,
        medianRssi: medRssi !== null ? Math.round(medRssi * 10) / 10 : null,
        medianSnr: medSnr !== null ? Math.round(medSnr * 10) / 10 : null,
        residualDb: medRes !== null ? Math.round(medRes * 10) / 10 : null,
        nearNoise,
        trackPoints: acc.trackCount,
        relayHint,
      },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [b.lon0, b.lat0],
            [b.lon1, b.lat0],
            [b.lon1, b.lat1],
            [b.lon0, b.lat1],
            [b.lon0, b.lat0],
          ],
        ],
      },
    });
  }

  const medianResidualDb = medianOf(calibrationResiduals);
  // Negative residual means field RSSI is weaker than DEM model -> positive extra clutter loss needed!
  const recommendedClutterDeltaDb =
    medianResidualDb !== null && calibrationResiduals.length >= 2
      ? Math.round(Math.max(-8.0, Math.min(14.0, -medianResidualDb)) * 10) / 10
      : 0.0;

  const summaryLines: string[] = [];
  if (heardCells === 0 && predictedNotHeard === 0) {
    summaryLines.push("Move with GPS active or receive LoRa packets to populate 250m field survey cells.");
  } else {
    summaryLines.push(
      `Surveyed ${features.length} grid cells (${cellSizeM}m): ${heardCells} heard (${agrees} match ±${toleranceDb}dB, ${stronger} stronger, ${weaker} weaker, ${heardNotPredicted} beyond predicted).`
    );
    if (medianResidualDb !== null) {
      const rRound = Math.round(medianResidualDb * 10) / 10;
      summaryLines.push(
        Math.abs(rRound) < 0.5
          ? "DEM model matches real-world field RSSI within 0.5 dB."
          : rRound < 0
          ? `Field signal is ${Math.abs(rRound)} dB weaker than raw terrain model (recommended +${recommendedClutterDeltaDb} dB foliage/clutter calibration).`
          : `Field signal is +${rRound} dB stronger than baseline model (recommended ${recommendedClutterDeltaDb} dB clutter offset).`
      );
    }
    if (predictedNotHeard > 0) {
      summaryLines.push(`Passed through ${predictedNotHeard} predicted-coverage cell(s) with 0 packets heard.`);
    }
  }

  return {
    ok: true,
    cellSizeM,
    totalCells: features.length,
    heardCells,
    agrees,
    stronger,
    weaker,
    heardNotPredicted,
    predictedNotHeard,
    heardNoRssi,
    nearNoiseCells,
    receptionsUsed,
    medianResidualDb: medianResidualDb !== null ? Math.round(medianResidualDb * 10) / 10 : null,
    recommendedClutterDeltaDb,
    summaryLines,
    geojson: {
      type: "FeatureCollection",
      features,
    },
  };
}
