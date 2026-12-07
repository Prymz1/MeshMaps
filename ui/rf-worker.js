"use strict";
(() => {
  // src/rf-solver-core.ts
  var FREQ_MHZ = 906.875;
  var LAMBDA_M = 299.792458 / FREQ_MHZ;
  var REFF_M = 6371e3 * 4 / 3;
  var MAX_RANGE_KM = 18;
  var KING_MAX_RANGE_KM = 40;
  var LORA_SENSITIVITY_DBM = -131;
  var BASE_CLUTTER_DB = 6.5;
  var DEFAULT_TX_DBM = 22;
  var ANT_GAIN_DB = 5.15;
  var MISC_LOSS_DB = 2;
  var TX_AGL_M = 5.5;
  var RX_AGL_M = 1.8;
  var MAST_HEIGHTS_M = [3, 6, 9, 12, 15, 18, 24, 30];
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
  function sampleDemBilinear(lat, lon, dem) {
    const z = dem.zoom;
    const { tx, ty, px, py } = lonLatToTileXY(lat, lon, z);
    const tile = dem.tiles[`${z}/${tx}/${ty}`];
    if (!tile || tile.length < 65536) {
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
      return dem.fallbackElevM ?? 165;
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
    const top = v00 * (1 - wx) + v10 * wx;
    const bot = v01 * (1 - wx) + v11 * wx;
    return top * (1 - wy) + bot * wy;
  }
  function knifeEdgeDb(v) {
    if (v <= -0.78) return 0;
    const vm = v - 0.1;
    const loss = 6.9 + 20 * Math.log10(Math.sqrt(vm * vm + 1) + vm);
    return loss > 0 ? loss : 0;
  }
  function deygout2EdgeRayLoss(prof, steps, hTx, hRx, distM) {
    const dm = Math.max(distM, 25);
    let vmax1 = -99;
    let kIdx = 0;
    for (let s = 1; s < steps - 1; s++) {
      const t = s / (steps - 1);
      const d1 = dm * t;
      const d2 = dm * (1 - t);
      const curv = d1 * d2 / (2 * REFF_M);
      const hSurf = prof[s] + curv;
      const los = hTx * (1 - t) + hRx * t;
      const obs = hSurf - los;
      const denom = Math.max(LAMBDA_M * d1 * d2, 1e-3);
      const v1 = obs * Math.sqrt(2 * dm / denom);
      if (v1 > vmax1) {
        vmax1 = v1;
        kIdx = s;
      }
    }
    const loss1 = knifeEdgeDb(vmax1);
    let loss2 = 0;
    if (vmax1 > -0.5 && kIdx < steps - 3) {
      const tk = kIdx / (steps - 1);
      const d1k = dm * tk;
      const d2k = dm * (1 - tk);
      const hk = prof[kIdx] + d1k * d2k / (2 * REFF_M);
      const subD = Math.max(dm * (1 - tk), 2);
      const denomSpan = Math.max(1 - tk, 1e-4);
      let vmax2 = -5;
      for (let j = kIdx + 1; j < steps - 1; j++) {
        const tj = j / (steps - 1);
        const frac = (tj - tk) / denomSpan;
        const d1j = dm * tj;
        const d2j = dm * (1 - tj);
        const hj = prof[j] + d1j * d2j / (2 * REFF_M);
        const subLos = hk * (1 - frac) + hRx * frac;
        const s1 = Math.max(subD * frac, 1);
        const s2 = Math.max(subD * (1 - frac), 1);
        const v2 = (hj - subLos) * Math.sqrt(2 * subD / Math.max(LAMBDA_M * s1 * s2, 1e-3));
        if (v2 > vmax2) vmax2 = v2;
      }
      loss2 = knifeEdgeDb(vmax2) * 0.75;
    }
    return loss1 + loss2;
  }
  function clusterNodes(nodes, radiusKm = 30) {
    const clusters = [];
    const used = new Uint8Array(nodes.length);
    for (let i = 0; i < nodes.length; i++) {
      if (used[i]) continue;
      used[i] = 1;
      const grp = [nodes[i]];
      const q = [nodes[i]];
      while (q.length > 0) {
        const cur = q.pop();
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
  function evalNodePairLink(a, b, dem, steps = 64) {
    const dKm = haversineKm(a.lat, a.lon, b.lat, b.lon);
    const dM = Math.max(dKm * 1e3, 25);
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
      const d2 = dM * (1 - t);
      const curv = d1 * d2 / (2 * REFF_M);
      const los2 = hA * (1 - t) + hB * t;
      const r1 = Math.sqrt(LAMBDA_M * d1 * d2 / dM);
      const ratio = (los2 - (prof[s] + curv)) / Math.max(r1, 0.1);
      if (ratio < minClearRatio) minClearRatio = ratio;
    }
    const ldiff = deygout2EdgeRayLoss(prof, steps, hA, hB, dM);
    const fspl = FSPL_CONST + 20 * Math.log10(Math.max(dKm, 0.04));
    const rxDbm = DEFAULT_TX_DBM + ANT_GAIN_DB - MISC_LOSS_DB - BASE_CLUTTER_DB - fspl - ldiff;
    const fresnelPct = Math.round(clamp(minClearRatio * 100, -100, 200));
    let los = "clear";
    if (rxDbm < -126 || ldiff > 26) los = "blocked";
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
        dist_km: Math.round(dKm * 100) / 100
      },
      geometry: {
        type: "LineString",
        coordinates: [
          [a.lon, a.lat],
          [b.lon, b.lat]
        ]
      }
    };
  }
  function bearingRad(lat1, lon1, lat2, lon2) {
    const toRad = Math.PI / 180;
    const p1 = lat1 * toRad;
    const p2 = lat2 * toRad;
    const dl = (lon2 - lon1) * toRad;
    const y = Math.sin(dl) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    let ang = Math.atan2(y, x);
    if (ang < 0) ang += Math.PI * 2;
    return ang;
  }
  function medianScalar(arr) {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 === 1 ? s[m] : 0.5 * (s[m - 1] + s[m]);
  }
  function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / Math.max(1e-5, edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }
  function latToMercY(lat) {
    const rad = clamp(lat, -85.0511, 85.0511) * Math.PI / 180;
    return Math.log(Math.tan(Math.PI * 0.25 + rad * 0.5));
  }
  function mercYToLat(y) {
    return (2 * Math.atan(Math.exp(y)) - Math.PI * 0.5) * 180 / Math.PI;
  }
  function lerpStops(val, stops) {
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
          Math.round(a[4] + (b[4] - a[4]) * t)
        ];
      }
    }
    return [0, 0, 0, 0];
  }
  function rfPixelToRgba(allDbm, directDbm, viewMode, reliefFactor) {
    const floorDbm = -132.5;
    if (allDbm <= floorDbm) return [0, 0, 0, 0];
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;
    if (viewMode === "hops") {
      const directStops = [
        [-132.5, 14, 116, 144, 0],
        [-128.5, 2, 132, 199, 88],
        [-120, 14, 165, 233, 145],
        [-108, 56, 189, 248, 182],
        [-92, 125, 211, 252, 208]
      ];
      const relayStops = [
        [-132.5, 180, 83, 9, 0],
        [-128.5, 217, 119, 6, 84],
        [-120, 245, 158, 11, 138],
        [-109, 16, 185, 129, 174],
        [-94, 52, 211, 153, 198]
      ];
      const wDirect = smoothstep(-131.8, -128.2, directDbm);
      const [dr, dg, db, da] = lerpStops(directDbm, directStops);
      const [rr, rg, rb, ra] = lerpStops(allDbm, relayStops);
      r = Math.round(rr * (1 - wDirect) + dr * wDirect);
      g = Math.round(rg * (1 - wDirect) + dg * wDirect);
      b = Math.round(rb * (1 - wDirect) + db * wDirect);
      a = Math.round(Math.max(ra * (1 - wDirect * 0.25), da * wDirect));
    } else if (viewMode === "margin") {
      const marginDb = allDbm - LORA_SENSITIVITY_DBM;
      const marginStops = [
        [-1.5, 220, 38, 38, 0],
        [1.5, 239, 68, 68, 76],
        [6.5, 239, 68, 68, 126],
        [8, 245, 158, 11, 142],
        [14.5, 245, 158, 11, 158],
        [16, 16, 185, 129, 172],
        [24.5, 16, 185, 129, 188],
        [26.5, 6, 182, 212, 200],
        [40, 103, 232, 249, 214]
      ];
      [r, g, b, a] = lerpStops(marginDb, marginStops);
    } else {
      const dbmStops = [
        [-132.5, 190, 24, 93, 0],
        [-129, 220, 38, 38, 68],
        [-123.5, 249, 115, 22, 126],
        [-115.5, 250, 204, 21, 156],
        [-106, 34, 197, 94, 178],
        [-96.5, 6, 182, 212, 196],
        [-86, 103, 232, 249, 212]
      ];
      [r, g, b, a] = lerpStops(allDbm, dbmStops);
    }
    if (a <= 0) return [0, 0, 0, 0];
    return [
      clamp(Math.round(r * reliefFactor), 0, 255),
      clamp(Math.round(g * reliefFactor), 0, 255),
      clamp(Math.round(b * reliefFactor), 0, 255),
      clamp(a, 0, 255)
    ];
  }
  function smoothField5x5(src, nx, ny) {
    const tmp = new Float32Array(nx * ny);
    const out = new Float32Array(nx * ny);
    const bg = -137.5;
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
          tmp[row + i] = -999;
        } else {
          const s0 = v0 < -160 ? bg : v0;
          const s1 = v1 < -160 ? bg : v1;
          const s2 = v2 < -160 ? bg : v2;
          const s3 = v3 < -160 ? bg : v3;
          const s4 = v4 < -160 ? bg : v4;
          tmp[row + i] = (s0 + 4 * s1 + 6 * s2 + 4 * s3 + s4) * 0.0625;
        }
      }
    }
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
          out[j2 + i] = -999;
        } else {
          const s0 = v0 < -160 ? bg : v0;
          const s1 = v1 < -160 ? bg : v1;
          const s2 = v2 < -160 ? bg : v2;
          const s3 = v3 < -160 ? bg : v3;
          const s4 = v4 < -160 ? bg : v4;
          out[j2 + i] = (s0 + 4 * s1 + 6 * s2 + 4 * s3 + s4) * 0.0625;
        }
      }
    }
    return out;
  }
  function calibrateMeshEmitters(validNodes, traces, dem) {
    const byId = /* @__PURE__ */ new Map();
    const nodeLookup = /* @__PURE__ */ new Map();
    for (const n of validNodes) {
      const idLow = n.id.toLowerCase();
      nodeLookup.set(idLow, n);
      const role = String(n.role || "CLIENT").toUpperCase();
      const isHigh = Boolean(n.isKing || role.includes("ROUTER") || role.includes("REPEATER"));
      byId.set(idLow, {
        node: n,
        isHighSite: isHigh,
        maxRangeKm: isHigh ? KING_MAX_RANGE_KM : MAX_RANGE_KM,
        txAgl: isHigh ? 9.5 : n.isLocalActive ? 6 : TX_AGL_M,
        erpOffsetDb: 0,
        sectorOffsetsDb: new Float32Array(12)
      });
    }
    const localNode = validNodes.find((n) => n.isLocalActive) || null;
    const residualsByNode = /* @__PURE__ */ new Map();
    const allResiduals = [];
    const pushRes = (idLow, azRad, resDb) => {
      const clamped = clamp(resDb, -14, 14);
      let arr = residualsByNode.get(idLow);
      if (!arr) {
        arr = [];
        residualsByNode.set(idLow, arr);
      }
      arr.push({ azRad, resDb: clamped });
      allResiduals.push(clamped);
    };
    const predictPairDbm = (a, b) => {
      const props = evalNodePairLink(a, b, dem, 48).properties || {};
      return Number(props.rx_dbm ?? -128);
    };
    if (localNode) {
      const locId = localNode.id.toLowerCase();
      for (const peer of validNodes) {
        const peerId = peer.id.toLowerCase();
        if (peerId === locId) continue;
        if ((peer.hopsAway === 0 || peer.hopsAway === null || peer.hopsAway === void 0) && typeof peer.snr === "number" && Number.isFinite(peer.snr)) {
          const dKm = haversineKm(localNode.lat, localNode.lon, peer.lat, peer.lon);
          if (dKm < 0.08 || dKm > 45) continue;
          const measuredDbm = -115 + peer.snr;
          const predDbm = predictPairDbm(peer, localNode);
          let resDb = measuredDbm - predDbm;
          if (peer.snr < -5 && resDb > 0) {
            resDb *= 0.25;
          }
          pushRes(peerId, bearingRad(peer.lat, peer.lon, localNode.lat, localNode.lon), resDb);
          pushRes(locId, bearingRad(localNode.lat, localNode.lon, peer.lat, peer.lon), resDb);
        }
      }
    }
    for (const tr of Object.values(traces || {})) {
      if (!tr || !Array.isArray(tr.path)) continue;
      if (tr.status === "traced" && tr.path.length >= 2) {
        for (let i = 0; i < tr.path.length - 1; i++) {
          const u = nodeLookup.get(String(tr.path[i]).toLowerCase());
          const v = nodeLookup.get(String(tr.path[i + 1]).toLowerCase());
          if (!u || !v) continue;
          const hopSnrRaw = Array.isArray(tr.snrs) && typeof tr.snrs[i] === "number" ? tr.snrs[i] : null;
          const hopSnr = hopSnrRaw !== null ? Math.abs(hopSnrRaw) > 22 ? hopSnrRaw / 4 : hopSnrRaw : 2;
          const measDbm = -115 + hopSnr;
          const predDbm = predictPairDbm(u, v);
          let resDb = measDbm - predDbm;
          if (hopSnr < -5 && resDb > 0) resDb *= 0.25;
          pushRes(u.id.toLowerCase(), bearingRad(u.lat, u.lon, v.lat, v.lon), resDb);
          pushRes(v.id.toLowerCase(), bearingRad(v.lat, v.lon, u.lat, u.lon), resDb);
        }
      } else if (tr.status === "failed" && localNode && tr.destId) {
        const dst = nodeLookup.get(String(tr.destId).toLowerCase());
        if (dst) {
          const predDbm = predictPairDbm(localNode, dst);
          if (predDbm > -120) {
            const az = bearingRad(localNode.lat, localNode.lon, dst.lat, dst.lon);
            pushRes(localNode.id.toLowerCase(), az, -4.5);
          }
        }
      }
    }
    const globalMedianRes = allResiduals.length >= 2 ? clamp(medianScalar(allResiduals) * 0.55, -8, 8) : 0;
    let calibratedNodes = 0;
    let sumErp = 0;
    for (const [idLow, em] of byId.entries()) {
      const samples = residualsByNode.get(idLow);
      if (!samples || samples.length === 0) {
        em.erpOffsetDb = globalMedianRes * 0.65;
        continue;
      }
      calibratedNodes += 1;
      const nodeMed = clamp(medianScalar(samples.map((s) => s.resDb)), -11, 12);
      const weight = samples.length >= 3 ? 0.85 : samples.length === 2 ? 0.72 : 0.55;
      em.erpOffsetDb = nodeMed * weight + globalMedianRes * (1 - weight);
      sumErp += em.erpOffsetDb;
      for (let sec = 0; sec < 12; sec++) {
        const secCenter = (sec + 0.5) * Math.PI / 6;
        let num = 0;
        let den = 0.8;
        for (const smp of samples) {
          let diff = Math.abs(smp.azRad - secCenter);
          if (diff > Math.PI) diff = Math.PI * 2 - diff;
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
      meanErpDeltaDb: calibratedNodes > 0 ? Math.round(sumErp / calibratedNodes * 10) / 10 : 0
    };
  }
  function smoothContourChain(pts, isClosed) {
    const dedup = (arr, closed) => {
      const res = [];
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
    const laplacianPass = (src, factor) => {
      const n = src.length;
      const out = new Array(n);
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
    for (let sub = 0; sub < 2; sub++) {
      const n = cur.length;
      if (n < 3) break;
      const next = [];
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
  function solveSplatHeatmapAndLinks(rawNodes, traces, dem, options = {}) {
    const nowSec = typeof options.nowSec === "number" && Number.isFinite(options.nowSec) ? Math.floor(options.nowSec) : Math.floor(Date.now() / 1e3);
    const viewMode = options.viewMode || "dbm";
    const scopeMode = options.scopeMode || "reachable";
    const contoursOn = Boolean(options.contoursOn);
    const effLiveWinSec = normalizeRfLiveWindowSec(options.liveWindowSec);
    const valid = rawNodes.filter(
      (n) => typeof n.lat === "number" && typeof n.lon === "number" && Number.isFinite(n.lat) && Number.isFinite(n.lon) && !(Math.abs(n.lat) < 1e-4 && Math.abs(n.lon) < 1e-4)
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
          features: []
        },
        splat: null
      };
    }
    const linkFeatures = [];
    const clusters = clusterNodes(valid, 35);
    for (const grp of clusters) {
      const pairs = [];
      for (let i = 0; i < grp.length; i++) {
        for (let j = i + 1; j < grp.length; j++) {
          const d = haversineKm(grp[i].lat, grp[i].lon, grp[j].lat, grp[j].lon);
          if (d <= 32) pairs.push({ d, a: grp[i], b: grp[j] });
        }
      }
      pairs.sort((x, y) => x.d - y.d);
      for (const p of pairs.slice(0, 40)) {
        linkFeatures.push(evalNodePairLink(p.a, p.b, dem));
      }
    }
    const cal = calibrateMeshEmitters(valid, traces, dem);
    const sortedLats = valid.map((n) => n.lat).sort((a, b) => a - b);
    const sortedLons = valid.map((n) => n.lon).sort((a, b) => a - b);
    const localRef = valid.find((n) => n.isLocalActive);
    const refLat = localRef ? localRef.lat : sortedLats[Math.floor(sortedLats.length / 2)];
    const refLon = localRef ? localRef.lon : sortedLons[Math.floor(sortedLons.length / 2)];
    const focusIdClean = (options.focusNodeId || "").trim().toLowerCase();
    let emitters = [];
    let mode = "reachable_mesh";
    let focusNodeName;
    let focusedEmitter = focusIdClean ? cal.byId.get(focusIdClean) : void 0;
    if (!focusedEmitter && (focusIdClean === "!local" || focusIdClean === "!localgps")) {
      focusedEmitter = Array.from(cal.byId.values()).find((em) => em.node.isLocalActive);
    }
    if (focusedEmitter) {
      emitters = [focusedEmitter];
      mode = "viewshed";
      focusNodeName = focusedEmitter.node.name || focusedEmitter.node.shortName || focusedEmitter.node.id;
    } else {
      const regionalPool = Array.from(cal.byId.values()).filter(
        (em) => haversineKm(refLat, refLon, em.node.lat, em.node.lon) <= 68
      );
      const basePool = regionalPool.length > 0 ? regionalPool : Array.from(cal.byId.values());
      if (scopeMode === "my_radio") {
        const myEm = basePool.find((em) => em.node.isLocalActive) || basePool[0];
        emitters = myEm ? [myEm] : [];
      } else {
        const tracedNodeIds = collectRecentTracedNodeIds(traces, effLiveWinSec, nowSec);
        let pool = basePool;
        if (scopeMode === "reachable") {
          pool = basePool.filter(
            (em) => isRfNodeLive(em.node, effLiveWinSec, tracedNodeIds, nowSec)
          );
        }
        pool.sort((a, b) => {
          const score = (e) => (e.node.isLocalActive ? 1e3 : 0) + (e.isHighSite ? 500 : 0) + (tracedNodeIds.has(e.node.id.toLowerCase()) ? 200 : 0) + e.erpOffsetDb * 5;
          return score(b) - score(a);
        });
        emitters = pool.slice(0, scopeMode === "all_nodes" || effLiveWinSec === null ? 24 : 18);
      }
    }
    if (emitters.length === 0) {
      const emptyMeta = {
        anchoredLinks: cal.anchoredLinks,
        calibratedNodes: cal.calibratedNodes,
        medianResidualDb: cal.medianResidualDb,
        meanErpDeltaDb: cal.meanErpDeltaDb,
        mode,
        viewMode,
        scopeMode,
        contoursOn,
        liveWindowSec: effLiveWinSec,
        focusNodeId: mode === "viewshed" ? focusIdClean : void 0,
        focusNodeName,
        emitterCount: 0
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
          features: linkFeatures
        },
        splat: null
      };
    }
    let minLat = 90;
    let maxLat = -90;
    let minLon = 180;
    let maxLon = -180;
    for (const em of emitters) {
      const padKm = em.maxRangeKm * 1.1;
      const dLat = padKm / 111.132;
      const cosL = Math.max(0.15, Math.cos(em.node.lat * Math.PI / 180));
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
    bestAllDbm.fill(-999);
    bestDirectDbm.fill(-999);
    const mercMax = latToMercY(maxLat);
    const mercMin = latToMercY(minLat);
    const mercSpan = Math.max(1e-7, mercMax - mercMin);
    const rowLat = new Float32Array(ny);
    for (let j = 0; j < ny; j++) {
      const my = mercMax - mercSpan * j / (ny - 1);
      rowLat[j] = mercYToLat(my);
    }
    const latToRowFloat = (lat) => (mercMax - latToMercY(lat)) / mercSpan * (ny - 1);
    const singleEmitterMode = emitters.length === 1;
    const nAz = singleEmitterMode ? 480 : 360;
    const nRad = singleEmitterMode ? 176 : 144;
    const polarDbm = new Float32Array(nAz * nRad);
    const sinTab = new Float32Array(nAz);
    const cosTab = new Float32Array(nAz);
    for (let a = 0; a < nAz; a++) {
      const ang = a * Math.PI * 2 / nAz;
      sinTab[a] = Math.sin(ang);
      cosTab[a] = Math.cos(ang);
    }
    const hasExplicitLocal = emitters.some((e) => Boolean(e.node.isLocalActive));
    for (let eIdx = 0; eIdx < emitters.length; eIdx++) {
      const em = emitters[eIdx];
      const isDirectOrigin = singleEmitterMode || Boolean(em.node.isLocalActive) || !hasExplicitLocal && eIdx === 0;
      const nlat = em.node.lat;
      const nlon = em.node.lon;
      const cosNodeLat = Math.max(0.15, Math.cos(nlat * Math.PI / 180));
      const maxR = em.maxRangeKm;
      const stepKm = maxR / nRad;
      const hTx = sampleDemBilinear(nlat, nlon, dem) + em.txAgl;
      const baseTxBudget = (em.node.txDbm ?? DEFAULT_TX_DBM) + ANT_GAIN_DB - MISC_LOSS_DB - BASE_CLUTTER_DB + em.erpOffsetDb;
      const breakKm = em.isHighSite ? 14.5 : 6.8;
      const clutterSlope = em.isHighSite ? 6.2 : 8.4;
      for (let a = 0; a < nAz; a++) {
        const sinA = sinTab[a];
        const cosA = cosTab[a];
        const secFloat = a / nAz * 12;
        const s0 = Math.floor(secFloat) % 12;
        const s1 = (s0 + 1) % 12;
        const sf = secFloat - Math.floor(secFloat);
        const secDelta = em.sectorOffsetsDb[s0] * (1 - sf) + em.sectorOffsetsDb[s1] * sf;
        const rayBudget = baseTxBudget + secDelta;
        let maxSlope1 = -1e9;
        let peakDistM1 = 0;
        let peakHeight1 = hTx;
        let maxSlope2 = -1e9;
        let peakDistM2 = 0;
        let peakHeight2 = hTx;
        const rowBase = a * nRad;
        for (let rIdx = 0; rIdx < nRad; rIdx++) {
          const dKm = (rIdx + 1) * stepKm;
          const dM = dKm * 1e3;
          const pLat = nlat + dKm * cosA / 111.132;
          const pLon = nlon + dKm * sinA / (111.32 * cosNodeLat);
          const groundM = sampleDemBilinear(pLat, pLon, dem);
          const effGround = groundM - dM * dM / (2 * REFF_M);
          const effRx = effGround + RX_AGL_M;
          let ldiff = 0;
          if (rIdx >= 1 && peakDistM1 > 0) {
            const d1 = peakDistM1;
            const d2 = Math.max(10, dM - d1);
            const losAtPeak = hTx + (effRx - hTx) * d1 / dM;
            const obs1 = peakHeight1 - losAtPeak;
            const v1 = obs1 * Math.sqrt(2 * dM / Math.max(LAMBDA_M * d1 * d2, 1));
            ldiff = knifeEdgeDb(v1);
            if (v1 > -0.45 && peakDistM2 > peakDistM1 + 25 && peakDistM2 < dM - 25) {
              const subSpan = dM - peakDistM1;
              const sd1 = peakDistM2 - peakDistM1;
              const sd2 = dM - peakDistM2;
              const subLos = peakHeight1 + (effRx - peakHeight1) * sd1 / subSpan;
              const obs2 = peakHeight2 - subLos;
              const v2 = obs2 * Math.sqrt(2 * subSpan / Math.max(LAMBDA_M * sd1 * sd2, 1));
              ldiff += knifeEdgeDb(v2) * 0.72;
            }
          }
          const fspl = FSPL_CONST + 20 * Math.log10(Math.max(dKm, 0.04));
          const ratio = dKm / breakKm;
          const excessRangeDb = clutterSlope * Math.log10(1 + ratio * ratio);
          const uOuter = dKm / maxR;
          const edgeFeatherDb = uOuter > 0.78 ? 15 * Math.pow((uOuter - 0.78) / 0.22, 2) : 0;
          polarDbm[rowBase + rIdx] = rayBudget - fspl - ldiff - excessRangeDb - edgeFeatherDb;
          const slopeFromTx = (effGround - hTx) / dM;
          if (slopeFromTx > maxSlope1) {
            maxSlope1 = slopeFromTx;
            peakDistM1 = dM;
            peakHeight1 = effGround;
            maxSlope2 = -1e9;
            peakDistM2 = 0;
          } else if (peakDistM1 > 0 && dM > peakDistM1 + 40) {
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
      const i0 = clamp(Math.floor((nlon - emLonSpan - minLon) / Math.max(1e-6, maxLon - minLon) * (nx - 1)), 0, nx - 1);
      const i1 = clamp(Math.ceil((nlon + emLonSpan - minLon) / Math.max(1e-6, maxLon - minLon) * (nx - 1)), 0, nx - 1);
      const twoPi = Math.PI * 2;
      for (let j = j0; j <= j1; j++) {
        const gLat = rowLat[j];
        const dyKm = (gLat - nlat) * 111.132;
        const rowOff = j * nx;
        for (let i = i0; i <= i1; i++) {
          const gLon = minLon + (maxLon - minLon) * i / (nx - 1);
          const dxKm = (gLon - nlon) * (111.32 * cosNodeLat);
          const dKm = Math.sqrt(dxKm * dxKm + dyKm * dyKm);
          if (dKm >= maxR) continue;
          let val;
          if (dKm < stepKm * 0.65) {
            val = baseTxBudget - (FSPL_CONST + 20 * Math.log10(Math.max(dKm, 0.04)));
          } else {
            let ang = Math.atan2(dxKm, dyKm);
            if (ang < 0) ang += twoPi;
            const azF = ang / twoPi * nAz;
            const a0 = Math.floor(azF) % nAz;
            const a1 = (a0 + 1) % nAz;
            const wa = azF - Math.floor(azF);
            const rF = clamp(dKm / stepKm - 1, 0, nRad - 1.001);
            const r0 = Math.floor(rF);
            const r1 = Math.min(nRad - 1, r0 + 1);
            const wr = rF - r0;
            const v00 = polarDbm[a0 * nRad + r0];
            const v10 = polarDbm[a1 * nRad + r0];
            const v01 = polarDbm[a0 * nRad + r1];
            const v11 = polarDbm[a1 * nRad + r1];
            val = (v00 * (1 - wa) + v10 * wa) * (1 - wr) + (v01 * (1 - wa) + v11 * wa) * wr;
          }
          const cellIdx = rowOff + i;
          if (val > bestAllDbm[cellIdx]) bestAllDbm[cellIdx] = val;
          if (isDirectOrigin && val > bestDirectDbm[cellIdx]) bestDirectDbm[cellIdx] = val;
        }
      }
    }
    const smoothedAll = smoothField5x5(bestAllDbm, nx, ny);
    const smoothedDirect = viewMode === "hops" ? smoothField5x5(bestDirectDbm, nx, ny) : bestDirectDbm;
    const rgba = new Uint8ClampedArray(nx * ny * 4);
    const dLonStep = (maxLon - minLon) / Math.max(1, nx - 1);
    const cellScaleM = Math.max(40, (maxLon - minLon) * 8e4 / nx);
    for (let j = 0; j < ny; j++) {
      const gLat = rowLat[j];
      const dLatStep = j < ny - 1 ? Math.abs(rowLat[j] - rowLat[j + 1]) : 1e-3;
      const rowOff = j * nx;
      for (let i = 0; i < nx; i++) {
        const idx = rowOff + i;
        const dbm = smoothedAll[idx];
        if (dbm <= -132.5) continue;
        let relief = 1;
        if (demConnected) {
          const gLon = minLon + dLonStep * i;
          const eW = sampleDemBilinear(gLat, gLon - dLonStep, dem);
          const eE = sampleDemBilinear(gLat, gLon + dLonStep, dem);
          const eN = sampleDemBilinear(gLat + dLatStep, gLon, dem);
          const eS = sampleDemBilinear(gLat - dLatStep, gLon, dem);
          const dzDx = (eE - eW) / (2 * cellScaleM);
          const dzDy = (eN - eS) / (2 * cellScaleM);
          const shade = (-dzDx + dzDy) * 1.35;
          relief = clamp(1 + shade * 0.14, 0.88, 1.12);
        }
        const [r, g, b, a] = rfPixelToRgba(dbm, smoothedDirect[idx], viewMode, relief);
        const o = idx * 4;
        rgba[o] = r;
        rgba[o + 1] = g;
        rgba[o + 2] = b;
        rgba[o + 3] = a;
      }
    }
    const contourField = smoothField5x5(smoothField5x5(smoothedAll, nx, ny), nx, ny);
    const contourLevels = [
      { dbm: -128, color: "#fb7185", label: "-128 dBm" },
      { dbm: -120, color: "#facc15", label: "-120 dBm" },
      { dbm: -110, color: "#4ade80", label: "-110 dBm" },
      { dbm: -100, color: "#67e8f9", label: "-100 dBm" }
    ];
    const contourFeatures = [];
    const stride = 2;
    const gxMax = Math.floor((nx - 1) / stride);
    const gyMax = Math.floor((ny - 1) / stride);
    const latticeW = gxMax + 1;
    const horizOffset = (gyMax + 1) * latticeW;
    const hKey = (gx, gy) => gy * latticeW + gx;
    const vKey = (gx, gy) => horizOffset + gy * latticeW + gx;
    const normScalar = (v) => v < -160 ? -138 : v;
    const interpFrac = (va, vb, lv) => {
      const a = normScalar(va);
      const b = normScalar(vb);
      return clamp((lv - a) / (Math.abs(b - a) < 1e-4 ? 1e-4 : b - a), 0, 1);
    };
    const gridToLonLat = (fx, fy) => {
      const lon = minLon + dLonStep * clamp(fx, 0, nx - 1);
      const r0 = clamp(Math.floor(fy), 0, ny - 1);
      const r1 = Math.min(ny - 1, r0 + 1);
      const wy = clamp(fy - r0, 0, 1);
      const lat = rowLat[r0] * (1 - wy) + rowLat[r1] * wy;
      return [lon, lat];
    };
    for (const spec of contourLevels) {
      const lv = spec.dbm;
      const adj = /* @__PURE__ */ new Map();
      const ptByKey = /* @__PURE__ */ new Map();
      let edgeSeq = 0;
      const addSeg = (kA, pA, kB, pB) => {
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
          const mask = (tl >= lv ? 8 : 0) | (tr >= lv ? 4 : 0) | (br >= lv ? 2 : 0) | (bl >= lv ? 1 : 0);
          if (mask === 0 || mask === 15) continue;
          const kTop = hKey(gx, gy);
          const kRight = vKey(gx + 1, gy);
          const kBot = hKey(gx, gy + 1);
          const kLeft = vKey(gx, gy);
          const pTop = () => gridToLonLat(x0 + interpFrac(tl, tr, lv) * stride, y0);
          const pRight = () => gridToLonLat(x1, y0 + interpFrac(tr, br, lv) * stride);
          const pBot = () => gridToLonLat(x0 + interpFrac(bl, br, lv) * stride, y1);
          const pLeft = () => gridToLonLat(x0, y0 + interpFrac(tl, bl, lv) * stride);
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
        const lines = [];
        const traceFrom = (startKey, firstEdge) => {
          usedEdges[firstEdge.edgeId] = 1;
          const chain = [ptByKey.get(startKey), firstEdge.pt];
          let curKey = firstEdge.key;
          let guard = 0;
          while (guard++ < 3e4) {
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
        for (const [startKey, neighbors] of adj.entries()) {
          if (neighbors.length !== 1) continue;
          const firstEdge = neighbors[0];
          if (!usedEdges[firstEdge.edgeId]) traceFrom(startKey, firstEdge);
        }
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
            geometry: { type: "MultiLineString", coordinates: lines }
          });
        }
      }
    }
    const contoursGeoJson = {
      type: "FeatureCollection",
      features: contourFeatures
    };
    const coordinates = [
      [minLon, maxLat],
      // NW
      [maxLon, maxLat],
      // NE
      [maxLon, minLat],
      // SE
      [minLon, minLat]
      // SW
    ];
    const calibrationMeta = {
      anchoredLinks: cal.anchoredLinks,
      calibratedNodes: cal.calibratedNodes,
      medianResidualDb: cal.medianResidualDb,
      meanErpDeltaDb: cal.meanErpDeltaDb,
      mode,
      viewMode,
      scopeMode,
      contoursOn,
      liveWindowSec: effLiveWinSec,
      focusNodeId: mode === "viewshed" ? focusIdClean : void 0,
      focusNodeName,
      emitterCount: emitters.length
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
        features: linkFeatures
      },
      splat: {
        width: nx,
        height: ny,
        coordinates,
        rgba,
        bounds: { minLat, maxLat, minLon, maxLon },
        calibration: calibrationMeta,
        contoursGeoJson
      }
    };
  }
  function baseRfWeight(quality, fresnelPct, distKm) {
    if (quality === "proven") return 0.85 + 3e-3 * distKm;
    if (quality === "los") {
      const fn2 = clamp((fresnelPct - 60) / 40, 0, 1);
      return 1 + 0.15 * (1 - fn2) + 4e-3 * distKm;
    }
    const fn = clamp(Math.max(0, fresnelPct) / 60, 0, 1);
    return 2.35 + 1.25 * (1 - fn) + 8e-3 * distKm;
  }
  function connectedComponents(nodeIds, adj, allowGraze, excluded) {
    const seen = /* @__PURE__ */ new Set();
    const comps = [];
    for (const n of nodeIds) {
      if (excluded.has(n) || seen.has(n)) continue;
      const comp = [];
      const q = [n];
      seen.add(n);
      while (q.length > 0) {
        const u = q.shift();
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
  function dijkstraHops(nodesSet, adj, src, kingSet, allowGraze, excluded) {
    const dist = /* @__PURE__ */ new Map();
    const hops = /* @__PURE__ */ new Map();
    if (excluded.has(src) || !nodesSet.has(src)) return hops;
    dist.set(src, 0);
    hops.set(src, 0);
    const visited = /* @__PURE__ */ new Set();
    while (visited.size < nodesSet.size) {
      let u = null;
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
        if (nh > 7) w += 4 * (nh - 7);
        const nd = bestD + w;
        if (nd + 1e-9 < (dist.get(v) ?? Infinity)) {
          dist.set(v, nd);
          hops.set(v, nh);
        }
      }
    }
    return hops;
  }
  function computeConnectednessScore(rawNodes, coverageFc, traces) {
    const nodesMap = /* @__PURE__ */ new Map();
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
        pillars: { reachability: 0, link_quality: 0, spof_resilience: 0, hop_efficiency: 0, king_backbone: 0 }
      };
    }
    const edgesMap = /* @__PURE__ */ new Map();
    const feats = coverageFc.features || [];
    for (const feat of feats) {
      const props = feat.properties || {};
      if (props.kind !== "link") continue;
      const u = String(props.from || "").toLowerCase();
      const v = String(props.to || "").toLowerCase();
      if (!nodesMap.has(u) || !nodesMap.has(v) || u === v) continue;
      const los = String(props.los || "clear");
      if (los === "blocked") continue;
      const quality = los === "graze" ? "graze" : "los";
      const rank = quality === "los" ? 2 : 1;
      const fresnelPct = Number(props.fresnel_pct ?? 80);
      const distKm = Number(props.dist_km ?? haversineKm(nodesMap.get(u).lat, nodesMap.get(u).lon, nodesMap.get(v).lat, nodesMap.get(v).lon));
      const key = u < v ? `${u}|${v}` : `${v}|${u}`;
      edgesMap.set(key, {
        u: u < v ? u : v,
        v: u < v ? v : u,
        quality,
        rank,
        fresnelPct,
        distKm,
        baseCost: baseRfWeight(quality, fresnelPct, distKm)
      });
    }
    for (const tr of Object.values(traces || {})) {
      if (!tr || tr.status !== "traced" || !Array.isArray(tr.path) || tr.path.length < 2) continue;
      for (let i = 0; i < tr.path.length - 1; i++) {
        const a = String(tr.path[i]).toLowerCase();
        const b = String(tr.path[i + 1]).toLowerCase();
        if (!nodesMap.has(a) || !nodesMap.has(b) || a === b) continue;
        const key = a < b ? `${a}|${b}` : `${b}|${a}`;
        const distKm = haversineKm(nodesMap.get(a).lat, nodesMap.get(a).lon, nodesMap.get(b).lat, nodesMap.get(b).lon);
        edgesMap.set(key, {
          u: a < b ? a : b,
          v: a < b ? b : a,
          quality: "proven",
          rank: 3,
          fresnelPct: 85,
          distKm,
          baseCost: baseRfWeight("proven", 85, distKm)
        });
      }
    }
    const adj = /* @__PURE__ */ new Map();
    for (const id of nodeIds) adj.set(id, []);
    for (const e of edgesMap.values()) {
      adj.get(e.u).push({ to: e.v, quality: e.quality, baseCost: e.baseCost });
      adj.get(e.v).push({ to: e.u, quality: e.quality, baseCost: e.baseCost });
    }
    const kingSet = /* @__PURE__ */ new Set();
    for (const [id, n] of nodesMap.entries()) {
      const role = String(n.role || "").toUpperCase();
      if (n.isKing || role.includes("ROUTER") || role.includes("REPEATER")) {
        kingSet.add(id);
      }
    }
    const emptyEx = /* @__PURE__ */ new Set();
    const comps = connectedComponents(nodeIds, adj, true, emptyEx);
    const giant = comps[0] || [];
    const giantSet = new Set(giant);
    const nTotal = nodeIds.length;
    const cMax = giant.length;
    const reachRatio = (cMax - 1) / Math.max(1, nTotal - 1);
    const pReach = 30 * Math.pow(reachRatio, 1.25);
    const usableEdges = Array.from(edgesMap.values());
    const losEdges = usableEdges.filter((e) => e.quality === "los" || e.quality === "proven");
    const losEdgeRatio = usableEdges.length ? losEdges.length / usableEdges.length : 0;
    const losComps = connectedComponents(nodeIds, adj, false, emptyEx);
    const losGiant = losComps[0]?.length || 0;
    const pureLosReach = (losGiant - 1) / Math.max(1, nTotal - 1);
    const pQuality = usableEdges.length ? 20 * (0.6 * pureLosReach + 0.4 * losEdgeRatio) : 0;
    const spofRows = [];
    let sWorst = cMax === 2 ? 1 : 0;
    let sAvg3 = sWorst;
    if (cMax >= 3) {
      const cands = Array.from(kingSet).filter((k) => giantSet.has(k));
      const checkList = cands.length > 0 ? cands : giant;
      const survs = [];
      for (const cand of checkList) {
        const sub = connectedComponents(giant, adj, true, /* @__PURE__ */ new Set([cand]));
        const subMax = sub[0]?.length || 0;
        const surv = subMax / Math.max(1, cMax - 1);
        const lost = cMax - 1 - subMax;
        survs.push(surv);
        spofRows.push({ id: cand, disconnected: lost, survival_pct: Math.round(surv * 1e3) / 10 });
      }
      survs.sort((a, b) => a - b);
      spofRows.sort((a, b) => b.disconnected - a.disconnected);
      sWorst = survs[0] ?? 1;
      const top3 = survs.slice(0, Math.min(3, survs.length));
      sAvg3 = top3.reduce((s, v) => s + v, 0) / Math.max(1, top3.length);
    }
    let degGe2 = 0;
    for (const u of giant) {
      const nbrs = (adj.get(u) || []).filter((e) => giantSet.has(e.to));
      if (nbrs.length >= 2) degGe2++;
    }
    const bRed = degGe2 / Math.max(1, cMax);
    const pSpof = cMax >= 2 ? 25 * (0.5 * sWorst + 0.25 * sAvg3 + 0.25 * bRed) : 0;
    const pairHops = [];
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
      pHops = 15 * (0.65 * le4Ratio + 0.35 * clamp((6 - meanHops) / 4, 0, 1));
    }
    const giantKings = Array.from(kingSet).filter((k) => giantSet.has(k));
    const targetKings = cMax >= 4 ? Math.max(2, Math.min(5, Math.round(cMax / 10))) : 1;
    const kingCountScore = clamp(giantKings.length / Math.max(1, targetKings), 0, 1);
    let kingMeshRatio = giantKings.length === 1 ? 0.25 : 0;
    if (giantKings.length >= 2) {
      let kAdjOk = 0;
      for (const k of giantKings) {
        const hk = dijkstraHops(giantSet, adj, k, kingSet, false, emptyEx);
        if (giantKings.some((ok) => ok !== k && (hk.get(ok) ?? 99) <= 2)) kAdjOk++;
      }
      kingMeshRatio = kAdjOk / giantKings.length;
    }
    const pKing = cMax >= 2 ? 10 * (0.5 * kingCountScore + 0.5 * kingMeshRatio) : 0;
    let rawTotal = pReach + pQuality + pSpof + pHops + pKing;
    if (cMax >= 5 && sWorst < 0.5) rawTotal = Math.min(rawTotal, 64);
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
      reachability_pct: Math.round(reachRatio * 1e3) / 10,
      los_links: losEdges.length,
      graze_links: usableEdges.length - losEdges.length,
      mean_hops: Math.round(meanHops * 100) / 100,
      hops_le4_pct: Math.round(le4Ratio * 1e3) / 10,
      worst_spof_survival_pct: Math.round(sWorst * 1e3) / 10,
      king_count: giantKings.length,
      pillars: {
        reachability: Math.round(pReach * 10) / 10,
        link_quality: Math.round(pQuality * 10) / 10,
        spof_resilience: Math.round(pSpof * 10) / 10,
        hop_efficiency: Math.round(pHops * 10) / 10,
        king_backbone: Math.round(pKing * 10) / 10
      },
      top_spof: spofRows.slice(0, 6)
    };
  }
  function evaluateCandidateAcrossMasts(candLat, candLon, nodes, dem, steps = 40) {
    const groundM = sampleDemBilinear(candLat, candLon, dem);
    const profiles = [];
    for (const nd of nodes) {
      const dKm = haversineKm(candLat, candLon, nd.lat, nd.lon);
      if (dKm > 28 || dKm < 0.05) continue;
      const prof = new Float32Array(steps);
      for (let s = 0; s < steps; s++) {
        const t = s / (steps - 1);
        prof[s] = sampleDemBilinear(candLat + (nd.lat - candLat) * t, candLon + (nd.lon - candLon) * t, dem);
      }
      profiles.push({
        node: nd,
        distKm: dKm,
        distM: Math.max(dKm * 1e3, 25),
        prof,
        hNode: prof[steps - 1] + nd.rxAgl
      });
    }
    const mastCurve = [];
    const linksByMast = {};
    const nTotal = Math.max(1, nodes.length);
    for (const mastM of MAST_HEIGHTS_M) {
      const hTx = groundM + mastM;
      let clearNodes = 0;
      let grazeNodes = 0;
      let rescuedNodes = 0;
      let weightedReach = 0;
      let kingBackboneLinks = 0;
      const links = [];
      for (const item of profiles) {
        const ldiff = deygout2EdgeRayLoss(item.prof, steps, hTx, item.hNode, item.distM);
        const fspl = FSPL_CONST + 20 * Math.log10(Math.max(item.distKm, 0.04));
        const rxDbm = DEFAULT_TX_DBM + ANT_GAIN_DB - MISC_LOSS_DB - BASE_CLUTTER_DB - fspl - ldiff;
        if (rxDbm < -123) continue;
        const quality = ldiff <= 6 && rxDbm >= -114 ? "clear" : "graze";
        const isRescued = item.node.statusTag === "unreachable" || item.node.statusTag === "untraced";
        if (quality === "clear") {
          clearNodes++;
          weightedReach += item.node.demandW * 1;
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
          rescued: isRescued
        });
      }
      const reachNorm = clamp((clearNodes + 0.45 * grazeNodes) / Math.max(1, Math.min(nTotal, 18)), 0, 1);
      const rescueNorm = clamp(weightedReach / Math.max(2, nTotal * 0.85), 0, 1);
      const trunkBonus = kingBackboneLinks >= 2 ? 1 : kingBackboneLinks === 1 ? 0.65 : 0.15;
      const rawScore = 100 * (0.44 * reachNorm + 0.36 * rescueNorm + 0.2 * trunkBonus);
      const siteScore = Math.round(clamp(rawScore, 5, 99));
      mastCurve.push({
        mast_m: mastM,
        mast_ft: Math.round(mastM * 3.28084),
        site_score: siteScore,
        clear_nodes: clearNodes,
        graze_nodes: grazeNodes,
        rescued_nodes: rescuedNodes,
        deadspots_lit: Math.min(rescuedNodes, Math.ceil(clearNodes / 3))
      });
      linksByMast[String(mastM)] = links;
    }
    const maxScore = Math.max(...mastCurve.map((m) => m.site_score));
    const optEntry = mastCurve.find((m) => m.site_score >= maxScore - 3 && m.mast_m >= 6) || mastCurve.reduce((best, cur) => cur.site_score > best.site_score ? cur : best, mastCurve[0]);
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
      links_by_mast: linksByMast
    };
  }
  function computeOptimalRelaySites(rawNodes, traces, sweepsCount, dem, options = {}) {
    const t0 = Date.now();
    const nowSec = typeof options.nowSec === "number" && Number.isFinite(options.nowSec) ? Math.floor(options.nowSec) : Math.floor(t0 / 1e3);
    const effLiveWinSec = normalizeRfLiveWindowSec(options.liveWindowSec);
    const recentTracedIds = collectRecentTracedNodeIds(traces, effLiveWinSec, nowSec);
    const topK = clamp(options.topK ?? 5, 1, 8);
    const nodes = [];
    for (const n of rawNodes) {
      if (typeof n.lat !== "number" || typeof n.lon !== "number" || n.lat === 0 && n.lon === 0) continue;
      const idLow = n.id.toLowerCase();
      const tr = traces[n.id] || traces[idLow];
      let statusTag = "untraced";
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
        rxAgl: role.includes("ROUTER") || role.includes("REPEATER") ? 7.5 : 2.5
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
      deadspot_zones: Math.max(1, Math.round(nodes.filter((n) => n.statusTag !== "proven").length / 3))
    };
    if (typeof options.customLat === "number" && typeof options.customLon === "number") {
      const scored = evaluateCandidateAcrossMasts(options.customLat, options.customLon, nodes, dem, 48);
      scored.rank = 0;
      scored.label = "Custom Audited Site";
      scored.why = `Ground ${scored.ground_elev_m}m (${scored.ground_elev_ft}ft) \xB7 Optimal ${scored.optimal_mast_m}m (${scored.optimal_mast_ft}ft) mast reaches ${scored.clear_nodes} Clear LOS + ${scored.graze_nodes} Graze nodes.`;
      return {
        ok: true,
        mode: "custom_audit",
        elapsed_ms: Date.now() - t0,
        custom_site: scored,
        network_summary: summary
      };
    }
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
    const cosLat = Math.cos(cLat * Math.PI / 180);
    const cands = [];
    let minElev = Infinity;
    let maxElev = -Infinity;
    let maxProx = 1e-5;
    for (let j = 0; j < gN; j++) {
      const glat = minLat + (maxLat - minLat) * j / (gN - 1);
      for (let i = 0; i < gN; i++) {
        const glon = minLon + (maxLon - minLon) * i / (gN - 1);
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
    const elevSpan = Math.max(8, maxElev - minElev);
    const rankedSeeds = cands.map((c) => ({
      ...c,
      h: 0.54 * clamp((c.elev - minElev) / elevSpan, 0, 1.25) + 0.46 * (c.prox / maxProx)
    })).sort((a, b) => b.h - a.h);
    const seeds = [];
    const dLatFine = (maxLat - minLat) / (gN * 3);
    const dLonFine = (maxLon - minLon) / (gN * 3);
    for (const item of rankedSeeds) {
      if (seeds.some(([slat, slon]) => haversineKm(item.lat, item.lon, slat, slon) < 0.85)) continue;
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
    const chosen = [];
    for (const cand of evaluated) {
      if (chosen.some((c) => haversineKm(Number(cand.lat), Number(cand.lon), Number(c.lat), Number(c.lon)) < 1.35)) {
        continue;
      }
      const rankNum = chosen.length + 1;
      cand.rank = rankNum;
      cand.label = rankNum === 1 ? "Optimal #1 KING Site" : `Rank #${rankNum} Relay Candidate`;
      cand.why = `Elev ${cand.ground_elev_m}m (${cand.ground_elev_ft}ft) \xB7 ${cand.optimal_mast_m}m (${cand.optimal_mast_ft}ft) mast unlocks ${cand.clear_nodes} Clear LOS & ${cand.graze_nodes} Graze links, rescuing ${cand.rescued_nodes} untraced/dead nodes.`;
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
      sites: chosen
    };
  }

  // src/rf-worker.ts
  self.onmessage = (ev) => {
    const req = ev.data;
    try {
      if (req.cmd === "solveCoverage") {
        const { coverageGeoJson, splat } = solveSplatHeatmapAndLinks(req.nodes, req.traces || {}, req.dem, {
          focusNodeId: req.options?.focusNodeId ?? null,
          rasterSize: req.options?.rasterSize ?? 448,
          viewMode: req.options?.viewMode ?? "dbm",
          scopeMode: req.options?.scopeMode ?? "reachable",
          contoursOn: Boolean(req.options?.contoursOn),
          liveWindowSec: req.options?.liveWindowSec
        });
        const connectedness = computeConnectednessScore(req.nodes, coverageGeoJson, req.traces || {});
        const transfer = [];
        if (splat?.rgba?.buffer) {
          transfer.push(splat.rgba.buffer);
        }
        self.postMessage(
          { id: req.id, ok: true, coverage: coverageGeoJson, splat, connectedness },
          transfer
        );
      } else if (req.cmd === "solvePlanner") {
        const result = computeOptimalRelaySites(
          req.nodes,
          req.traces || {},
          req.sweepsCount ?? 0,
          req.dem,
          req.options || {}
        );
        self.postMessage({ id: req.id, ok: true, result });
      }
    } catch (err) {
      self.postMessage({
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  };
})();
