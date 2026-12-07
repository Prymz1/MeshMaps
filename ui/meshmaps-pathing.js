(function () {
  "use strict";

  var STORAGE_OPEN_KEY = "mm_conn_card_open";
  var uiState = {
    open: localStorage.getItem(STORAGE_OPEN_KEY) === "1",
    lastReport: null,
    apiData: null,
    fetching: false,
    lastFetchTs: 0,
    bootSettled: false
  };

  setTimeout(function () { uiState.bootSettled = true; }, 1800);

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function paletteFor(score, unverified) {
    if (unverified) {
      return { tier: "Unverified", color: "#94a3b8", bg: "rgba(148,163,184,0.14)" };
    }
    var col = score >= 85 ? "#10b981" : score >= 70 ? "#22d3ee" : score >= 50 ? "#f59e0b" : score >= 30 ? "#f97316" : "#ef4444";
    var bg = score >= 85 ? "rgba(16,185,129,0.16)" : score >= 70 ? "rgba(34,211,238,0.16)" : score >= 50 ? "rgba(245,158,11,0.16)" : score >= 30 ? "rgba(249,115,22,0.16)" : "rgba(239,68,68,0.16)";
    var tier = score >= 85 ? "Fortress Mesh" : score >= 70 ? "Robust" : score >= 50 ? "Moderate" : score >= 30 ? "Fragile" : "Fragmented";
    return { tier: tier, color: col, bg: bg };
  }

  function scoreFromRoutes(routesList, nFailed, nLive, kingsArr, droppedSet) {
    var activeRoutes = [];
    var severedCount = 0;

    routesList.forEach(function (rt) {
      var p = rt.pathIds || [];
      var hitDrop = p.slice(1).some(function (pid) { return droppedSet && droppedSet.has(pid); });
      if (hitDrop || rt.mode === "severed") {
        severedCount++;
      } else {
        activeRoutes.push(rt);
      }
    });

    var nTotalTraced = routesList.length;
    var nActiveTraced = activeRoutes.length;
    var nProbed = nTotalTraced + nFailed;
    var effLive = Math.max(nLive, nProbed);

    if (nTotalTraced === 0 && nFailed === 0) {
      return {
        unverified: true,
        score: 0,
        tracedNodes: 0,
        activeTraced: 0,
        severedRoutes: 0,
        probedNodes: 0,
        liveNodes: effLive,
        provenHops: 0,
        avgSnr: null,
        meanHops: 0,
        multiHopCount: 0,
        multiHopAckPct: 0,
        backboneSharePct: 0,
        worstSpof: null,
        spofCount: 0,
        pillars: { reach: 0, qual: 0, spof: 0, hops: 0, king: 0 }
      };
    }

    var edgeSet = new Set();
    var snrs = [];
    var hopsArr = [];
    var multiHopTotal = 0;

    activeRoutes.forEach(function (rt) {
      var gp = rt.gpsPathIds && rt.gpsPathIds.length >= 2 ? rt.gpsPathIds : (rt.pathIds || []);
      for (var i = 0; i < gp.length - 1; i++) {
        var a = gp[i], b = gp[i + 1];
        if (a && b && a !== b) edgeSet.add(a < b ? (a + "|" + b) : (b + "|" + a));
      }
      var h = typeof rt.hops === "number" ? rt.hops : Math.max(0, (rt.pathIds || []).length - 2);
      hopsArr.push(h);
      if ((rt.pathIds || []).length >= 3) multiHopTotal++;
      if (Array.isArray(rt.snrs)) {
        rt.snrs.forEach(function (s) { if (typeof s === "number" && isFinite(s)) snrs.push(s); });
      }
    });

    var nEdges = edgeSet.size;
    var avgSnr = snrs.length ? (snrs.reduce(function (a, b) { return a + b; }, 0) / snrs.length) : null;
    var meanHops = hopsArr.length ? (hopsArr.reduce(function (a, b) { return a + b; }, 0) / hopsArr.length) : 0;

    if (nActiveTraced === 0) {
      return {
        unverified: false,
        score: 0,
        tracedNodes: nTotalTraced,
        activeTraced: 0,
        severedRoutes: severedCount,
        probedNodes: nProbed,
        liveNodes: effLive,
        provenHops: 0,
        avgSnr: avgSnr != null ? Math.round(avgSnr * 10) / 10 : null,
        meanHops: 0,
        multiHopCount: 0,
        multiHopAckPct: 0,
        backboneSharePct: 0,
        worstSpof: null,
        spofCount: 0,
        pillars: { reach: 0, qual: 0, spof: 0, hops: 0, king: 0 }
      };
    }

    var conf = clamp(nProbed / Math.min(8, Math.max(1, effLive)), 0.30, 1.0);
    var sweepRate = nActiveTraced / Math.max(1, nProbed);
    var meshCov = clamp(nActiveTraced / Math.max(1, effLive), 0, 1);
    var pReach = Math.round(30 * (0.55 * sweepRate * conf + 0.45 * Math.pow(meshCov, 0.85)) * 10) / 10;

    var snrNorm = clamp(((avgSnr != null ? avgSnr : -6.5) + 18) / 22, 0.2, 1.0);
    var edgeRel = clamp(nEdges / Math.max(1, nActiveTraced), 0, 1);
    var pQual = Math.round(20 * conf * (0.65 * snrNorm + 0.35 * edgeRel) * 10) / 10;

    var activeKings = kingsArr.filter(function (k) { return !droppedSet || !droppedSet.has(k.id); });
    var activeKingIds = new Set(activeKings.map(function (k) { return k.id; }));
    var sWorst = 1.0, sAvg = 1.0;
    var worstSpof = null;
    var spofCount = 0;
    if (activeKings.length > 0 && nActiveTraced >= 2) {
      var survs = activeKings.map(function (k) {
        var cut = activeRoutes.filter(function (rt) {
          var mids = (rt.pathIds || []).slice(1);
          return mids.indexOf(k.id) !== -1;
        }).length;
        var dropPct = Math.round((cut / Math.max(1, nActiveTraced)) * 100);
        if (cut >= 2 || dropPct >= 15) spofCount++;
        if (!worstSpof || cut > worstSpof.cut) {
          worstSpof = { id: k.id, label: k.label || k.id, cut: cut, dropPct: dropPct };
        }
        return clamp((nActiveTraced - cut) / Math.max(1, nActiveTraced), 0, 1);
      }).sort(function (a, b) { return a - b; });
      sWorst = survs[0];
      var top3 = survs.slice(0, Math.min(3, survs.length));
      sAvg = top3.reduce(function (a, b) { return a + b; }, 0) / top3.length;
    }
    var spofDropFactor = nTotalTraced > 0 ? (nActiveTraced / nTotalTraced) : 1.0;
    var pSpof = Math.round(25 * conf * spofDropFactor * (0.65 * sWorst + 0.35 * sAvg) * 10) / 10;

    var le3 = hopsArr.filter(function (h) { return h <= 3; }).length / Math.max(1, hopsArr.length);
    var hopEff = clamp((4.5 - meanHops) / 3.5, 0, 1);
    var pHops = Math.round(15 * conf * (0.65 * le3 + 0.35 * hopEff) * 10) / 10;

    var backboneCovered = new Set();
    activeRoutes.forEach(function (rt) {
      var mids = (rt.pathIds || []).slice(1, -1);
      if (mids.some(function (id) { return activeKingIds.has(id); })) {
        backboneCovered.add(rt.to);
      }
    });
    var backboneSharePct = nActiveTraced > 0 ? Math.round((backboneCovered.size / nActiveTraced) * 100) : 0;
    var multiHopAckPct = Math.round(le3 * 100);

    var pKing;
    if (multiHopTotal === 0) {
      pKing = Math.round(5.0 * conf * 10) / 10;
    } else {
      var targetK = Math.max(2, Math.min(4, Math.round(Math.max(2, multiHopTotal) / 4)));
      var kRatio = clamp(activeKings.length / targetK, 0, 1);
      pKing = Math.round(10 * conf * (activeKings.length >= 2 ? (0.6 * kRatio + 0.4) : (0.55 * kRatio)) * 10) / 10;
    }

    var rawSum = pReach + pQual + pSpof + pHops + pKing;
    var score = clamp(Math.round(rawSum), 0, 100);
    var resid = Math.round((score - Math.round(rawSum * 10) / 10) * 10) / 10;
    if (Math.abs(resid) >= 0.1 && (pReach + resid) >= 0 && (pReach + resid) <= 30) {
      pReach = Math.round((pReach + resid) * 10) / 10;
    }

    return {
      unverified: false,
      score: score,
      tracedNodes: nTotalTraced,
      activeTraced: nActiveTraced,
      severedRoutes: severedCount,
      probedNodes: nProbed,
      liveNodes: effLive,
      provenHops: nEdges,
      avgSnr: avgSnr != null ? Math.round(avgSnr * 10) / 10 : null,
      meanHops: Math.round(meanHops * 100) / 100,
      multiHopCount: multiHopTotal,
      multiHopAckPct: multiHopAckPct,
      backboneSharePct: backboneSharePct,
      worstSpof: (worstSpof && worstSpof.cut > 0) ? worstSpof : null,
      spofCount: spofCount,
      pillars: { reach: pReach, qual: pQual, spof: pSpof, hops: pHops, king: pKing }
    };
  }

  function buildReport() {
    var topoApi = window.MeshMapsTopologyAPI;
    var snap = (topoApi && typeof topoApi.getSnapshot === "function") ? topoApi.getSnapshot() : null;
    var api = uiState.apiData;
    var apiStaleForOrigin = Boolean(
      api && api.active_node_id && snap && snap.originId &&
      String(api.active_node_id).toLowerCase() !== String(snap.originId).toLowerCase()
    );
    var effApi = apiStaleForOrigin ? null : api;
    var tracesReady = Boolean(uiState.bootSettled || (snap && snap.hasTraceStore));
    var pastCtx = (topoApi && typeof topoApi.getPastTraceContext === "function") ? topoApi.getPastTraceContext() : (window.__mmPastTraceCtx || null);
    if (pastCtx && Array.isArray(pastCtx.traces) && pastCtx.traces.length > 0) {
      var pDropped = (snap && snap.dropped) ? snap.dropped : new Set();
      var dedupByDest = new Map();
      pastCtx.traces.forEach(function (tr) {
        var pIds = (tr.path || []).map(function (x) { return String(x); });
        if (pIds.length < 2) return;
        var dst = pIds[pIds.length - 1];
        dedupByDest.set(dst, {
          to: dst,
          mode: "traced",
          pathIds: pIds,
          gpsPathIds: pIds,
          hops: typeof tr.hops === "number" ? tr.hops : Math.max(0, pIds.length - 2),
          snrs: Array.isArray(tr.snrs) ? tr.snrs : []
        });
      });
      var histRoutes = Array.from(dedupByDest.values());
      var swMeta = pastCtx.sweep || null;
      var swConn = (swMeta && swMeta.connectedness) ? swMeta.connectedness : null;
      var histProbed = swMeta ? Math.max(Number(swMeta.probed_count || 0), histRoutes.length) : histRoutes.length;
      var histFailed = Math.max(0, histProbed - histRoutes.length);
      var histLive = swMeta ? Math.max(Number(swMeta.total_targets || 0), histProbed, histRoutes.length) : histRoutes.length;
      var histKings = Array.isArray(pastCtx.kingsList) ? pastCtx.kingsList : [];

      var pCurEval = scoreFromRoutes(histRoutes, histFailed, histLive, histKings, pDropped);
      var pBaseEval = pDropped.size > 0 ? scoreFromRoutes(histRoutes, histFailed, histLive, histKings, new Set()) : pCurEval;

      var finalScore = (pDropped.size === 0 && swConn && typeof swConn.score === "number") ? swConn.score : pCurEval.score;
      var pPal = paletteFor(finalScore, pCurEval.unverified);
      var pPillars = (pDropped.size === 0 && swConn && swConn.pillars) ? {
        reach: Number(swConn.pillars.reachability || pCurEval.pillars.reach),
        qual: Number(swConn.pillars.link_quality || pCurEval.pillars.qual),
        spof: Number(swConn.pillars.spof_resilience || pCurEval.pillars.spof),
        hops: Number(swConn.pillars.hop_efficiency || pCurEval.pillars.hops),
        king: Number(swConn.pillars.king_backbone || pCurEval.pillars.king)
      } : pCurEval.pillars;

      var pActiveKings = histKings.filter(function (k) { return !pDropped.has(k.id); }).length;
      var radioTag = pastCtx.radio || (swConn && swConn.radio) || (pastCtx.originId ? String(pastCtx.originId).slice(-4) : "Saved Radio");
      return {
        isHistorical: true,
        historicalLabel: pastCtx.isSweep ? "Sweep Connectedness" : "Trace Connectedness",
        unverified: pCurEval.unverified,
        score: finalScore,
        spofDelta: pDropped.size > 0 ? (pCurEval.score - pBaseEval.score) : 0,
        tier: pPal.tier,
        color: pPal.color,
        tierBg: pPal.bg,
        kings: histKings,
        totalKings: histKings.length,
        activeKingCount: pActiveKings,
        tracedNodes: pCurEval.activeTraced,
        totalTracedNodes: pCurEval.tracedNodes,
        severedRoutes: pCurEval.severedRoutes,
        probedNodes: pCurEval.probedNodes,
        liveNodes: pCurEval.liveNodes,
        provenHops: pCurEval.provenHops,
        avgSnr: pCurEval.avgSnr,
        meanHops: pCurEval.meanHops,
        multiHopCount: pCurEval.multiHopCount,
        multiHopAckPct: pCurEval.multiHopAckPct,
        backboneSharePct: pCurEval.backboneSharePct,
        worstSpof: pCurEval.worstSpof,
        spofCount: pCurEval.spofCount,
        medianRssi: null,
        baseScore: pDropped.size > 0 ? pBaseEval.score : null,
        basePillars: pDropped.size > 0 ? pBaseEval.pillars : null,
        activeRadio: radioTag + (pastCtx.isSweep ? " (Sweep)" : " (Trace)"),
        dropped: pDropped,
        pillars: pPillars
      };
    }


    if (snap && snap.originId && snap.routes && (snap.routes.size > 0 ? (tracesReady || !effApi || Number(effApi.probed_nodes || 0) === 0) : (!effApi || Number(effApi.probed_nodes || 0) === 0))) {
      var dropped = snap.dropped || new Set();
      var kingsArr = [];
      if (snap.kings) {
        snap.kings.forEach(function (k) { kingsArr.push(k); });
        kingsArr.sort(function (a, b) { return (b.count - a.count) || (b.sharePct - a.sharePct); });
      }

      var allTracedRoutes = [];
      var nFailed = 0;
      snap.routes.forEach(function (rt, dstId) {
        if (!rt || dstId === snap.originId) return;
        if (rt.mode === "traced" || rt.mode === "severed") {
          allTracedRoutes.push({
            to: dstId,
            mode: rt.mode,
            pathIds: rt.pathIds || rt.origPath || [],
            gpsPathIds: rt.gpsPathIds || [],
            hops: rt.hops,
            snrs: rt.snrs || []
          });
        } else if (rt.mode === "failed") {
          nFailed++;
        }
      });

      var nLive = 0;
      var rssis = [];
      if (Array.isArray(snap.nodes)) {
        snap.nodes.forEach(function (n) {
          if (n && n._live && !n.isLocalActive && n._id !== snap.originId) {
            nLive++;
            var rv = typeof n.rssi === "number" ? n.rssi : (typeof n.rxRssi === "number" ? n.rxRssi : null);
            if (rv != null && isFinite(rv) && rv < 0 && rv > -160) rssis.push(rv);
          }
        });
      }
      var medianRssi = null;
      if (rssis.length > 0) {
        rssis.sort(function (a, b) { return a - b; });
        medianRssi = Math.round(rssis[Math.floor(rssis.length / 2)]);
      }

      var curEval = scoreFromRoutes(allTracedRoutes, nFailed, nLive, kingsArr, dropped);
      var baseEval = dropped.size > 0 ? scoreFromRoutes(allTracedRoutes, nFailed, nLive, kingsArr, new Set()) : curEval;
      var pal = paletteFor(curEval.score, curEval.unverified);
      var activeKingCount = kingsArr.filter(function (k) { return !dropped.has(k.id); }).length;

      return {
        unverified: curEval.unverified,
        score: curEval.score,
        spofDelta: dropped.size > 0 ? (curEval.score - baseEval.score) : 0,
        tier: pal.tier,
        color: pal.color,
        tierBg: pal.bg,
        kings: kingsArr,
        totalKings: kingsArr.length,
        activeKingCount: activeKingCount,
        tracedNodes: curEval.activeTraced,
        totalTracedNodes: curEval.tracedNodes,
        severedRoutes: curEval.severedRoutes,
        probedNodes: curEval.probedNodes,
        liveNodes: curEval.liveNodes,
        provenHops: curEval.provenHops,
        avgSnr: curEval.avgSnr,
        meanHops: curEval.meanHops,
        multiHopCount: curEval.multiHopCount,
        multiHopAckPct: curEval.multiHopAckPct,
        backboneSharePct: curEval.backboneSharePct,
        worstSpof: curEval.worstSpof,
        spofCount: curEval.spofCount,
        medianRssi: medianRssi,
        baseScore: dropped.size > 0 ? baseEval.score : null,
        basePillars: dropped.size > 0 ? baseEval.pillars : null,
        activeRadio: (effApi && effApi.active_radio) || snap.originLabel || "Live Radio",
        dropped: dropped,
        pillars: curEval.pillars
      };
    }

    if (effApi && effApi.ok) {
      var unv = effApi.tier === "Unverified" || (Number(effApi.probed_nodes || 0) === 0 && Number(effApi.traced_nodes || 0) === 0);
      var sc = Number(effApi.score || 0);
      var pal2 = paletteFor(sc, unv);
      var pObj = effApi.pillars || {};
      var apiKings = Array.isArray(effApi.king_nodes) ? effApi.king_nodes.map(function (k) {
        return { id: k.id, label: k.short || k.name || k.id.slice(-4), fullName: k.name || "", count: k.count || 0, sharePct: k.share_pct || 0 };
      }) : [];
      var apiTraced = Number(effApi.traced_nodes || 0);
      var apiTopKing = apiKings.length > 0 ? apiKings[0] : null;
      return {
        unverified: unv,
        score: sc,
        spofDelta: 0,
        tier: effApi.tier || pal2.tier,
        color: pal2.color,
        tierBg: pal2.bg,
        kings: apiKings,
        totalKings: apiKings.length,
        activeKingCount: apiKings.length,
        tracedNodes: apiTraced,
        totalTracedNodes: apiTraced,
        severedRoutes: 0,
        probedNodes: Number(effApi.probed_nodes || 0),
        liveNodes: Number(effApi.live_nodes || 0),
        provenHops: Number(effApi.proven_hops || 0),
        avgSnr: effApi.avg_snr != null ? Number(effApi.avg_snr) : null,
        meanHops: Number(effApi.mean_hops || 0),
        multiHopCount: 0,
        multiHopAckPct: effApi.multi_hop_ack_pct != null ? Number(effApi.multi_hop_ack_pct) : null,
        backboneSharePct: apiTopKing ? Number(apiTopKing.sharePct || 0) : 0,
        worstSpof: apiTopKing && apiTraced > 0 ? { id: apiTopKing.id, label: apiTopKing.label, cut: apiTopKing.count || 0, dropPct: Math.round(((apiTopKing.count || 0) / apiTraced) * 100) } : null,
        spofCount: apiTopKing && (apiTopKing.count >= 2) ? 1 : 0,
        medianRssi: effApi.median_rssi != null ? Number(effApi.median_rssi) : null,
        baseScore: null,
        basePillars: null,
        activeRadio: String(effApi.active_radio || "Live Radio"),
        dropped: new Set(),
        pillars: {
          reach: Number(pObj.reachability || 0),
          qual: Number(pObj.link_quality || 0),
          spof: Number(pObj.spof_resilience || 0),
          hops: Number(pObj.hop_efficiency || 0),
          king: Number(pObj.king_backbone || 0)
        }
      };
    }
    return null;
  }

  function ensureCardDom() {
    ["mm-conn-hud", "mm-conn-popover"].forEach(function (id) {
      var old = document.getElementById(id);
      if (old && old.parentNode) old.parentNode.removeChild(old);
    });

    if (!document.getElementById("mm-conn-card-css")) {
      var st = document.createElement("style");
      st.id = "mm-conn-card-css";
      st.textContent = [
        ".mm-conn-card{background:rgba(20,27,41,0.92);border:1px solid #334155;border-radius:12px;padding:9px 10px;display:flex;flex-direction:column;gap:6px;color:#e2e8f0;user-select:none;}",
        ".mm-conn-hdr{display:flex;justify-content:space-between;align-items:center;gap:6px;cursor:pointer;}",
        ".mm-conn-hdr:hover .mm-conn-title{color:#f8fafc;}",
        ".mm-conn-lhs{display:flex;align-items:center;gap:7px;min-width:0;}",
        ".mm-conn-dot{width:8.5px;height:8.5px;border-radius:50%;flex-shrink:0;}",
        ".mm-conn-title{font-size:12px;font-weight:700;color:#e2e8f0;white-space:nowrap;}",
        ".mm-conn-rhs{display:flex;align-items:center;gap:5px;flex-shrink:0;}",
        ".mm-conn-score{font-size:12.5px;font-weight:800;letter-spacing:-0.2px;}",
        ".mm-conn-tier{font-size:10px;font-weight:700;padding:1px 6px;border-radius:999px;border:1px solid rgba(148,163,184,0.28);}",
        ".mm-conn-delta{font-size:10px;font-weight:800;padding:1px 5px;border-radius:5px;background:rgba(239,68,68,0.22);border:1px solid #ef4444;color:#fca5a5;}",
        ".mm-conn-chev{font-size:11px;color:#94a3b8;transition:transform 0.18s ease;display:inline-block;}",
        ".mm-conn-card.collapsed .mm-conn-chev{transform:rotate(-90deg);}",
        ".mm-conn-bar-wrap{height:4.5px;background:#0b101b;border-radius:999px;overflow:hidden;border:1px solid #1e293b;}",
        ".mm-conn-bar-fill{height:100%;border-radius:999px;transition:width 0.3s ease,background 0.3s ease;}",
        ".mm-conn-meta{display:flex;flex-wrap:wrap;gap:4px 7px;font-size:10.8px;color:#94a3b8;align-items:center;line-height:1.25;}",
        ".mm-conn-body{display:flex;flex-direction:column;gap:7px;padding-top:6px;border-top:1px solid rgba(148,163,184,0.14);}",
        ".mm-conn-card.collapsed .mm-conn-body{display:none;}",
        ".mm-conn-grid{display:grid;grid-template-columns:1fr 1fr;gap:5px;}",
        ".mm-conn-stat{background:#0f1522;border:1px solid #1e293b;border-radius:6px;padding:4px 6px;display:flex;flex-direction:column;gap:1px;}",
        ".mm-conn-stat span{font-size:9.8px;color:#94a3b8;}",
        ".mm-conn-stat b{font-size:11px;color:#f1f5f9;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}",
        ".mm-p-row{margin:1px 0;}",
        ".mm-p-lbl{display:flex;justify-content:space-between;font-size:10.4px;color:#cbd5e1;margin-bottom:2px;}",
        ".mm-p-bg{height:4.5px;background:#0b101b;border-radius:4px;overflow:hidden;}",
        ".mm-p-fg{height:100%;border-radius:4px;transition:width 0.25s ease;}",
        ".mm-k-sec{padding-top:6px;border-top:1px solid #1e293b;display:flex;flex-direction:column;gap:4px;}",
        ".mm-k-sec-hdr{display:flex;justify-content:space-between;align-items:center;font-size:10.8px;font-weight:700;color:#fde68a;}",
        ".mm-k-list{display:flex;flex-direction:column;gap:3px;max-height:132px;overflow-y:auto;}",
        ".mm-k-row{display:flex;justify-content:space-between;align-items:center;gap:6px;padding:3px 6px;border-radius:5px;background:rgba(251,191,36,0.08);border:1px solid rgba(251,191,36,0.24);font-size:11px;color:#fef3c7;}",
        ".mm-k-row.off{background:rgba(220,38,38,0.15);border-color:rgba(239,68,68,0.55);}",
        ".mm-k-jump{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;}",
        ".mm-k-jump:hover{color:#38bdf8;text-decoration:underline;}",
        ".mm-k-row.off .mm-k-jump{text-decoration:line-through;color:#fca5a5;}",
        ".mm-k-meta{font-size:10.3px;color:#fbbf24;font-weight:700;white-space:nowrap;}",
        ".mm-k-sim{padding:1px 6px;font-size:10px;border-radius:4px;background:#272015;border:1px solid #a16207;color:#fde68a;cursor:pointer;}",
        ".mm-k-sim:hover{border-color:#fbbf24;}",
        ".mm-k-sim.active{background:#dc2626;border-color:#f87171;color:#fff;}",
        ".mm-k-rst{padding:1px 6px;font-size:10px;border-radius:4px;background:#0f172a;border:1px solid #38bdf8;color:#7dd3fc;cursor:pointer;}"
      ].join("\n");
      document.head.appendChild(st);
    }

    var card = document.getElementById("mmConnCard");
    if (!card) {
      var panelBody = document.getElementById("panelBody");
      if (!panelBody) return null;
      card = document.createElement("div");
      card.id = "mmConnCard";
      card.className = "mm-conn-card" + (uiState.open ? "" : " collapsed");
      var bridgeBar = panelBody.querySelector(".bridge-bar");
      if (bridgeBar && bridgeBar.nextSibling) panelBody.insertBefore(card, bridgeBar.nextSibling);
      else panelBody.insertBefore(card, panelBody.firstChild);
    }
    card.classList.toggle("collapsed", !uiState.open);
    return card;
  }

  function render() {
    var card = ensureCardDom();
    if (!card) return;

    var rep = buildReport();
    if (!rep) {
      card.innerHTML =
        '<div id="connectednessCardBtn" class="mm-conn-top" role="button" tabindex="0" aria-label="Open Mesh Connectedness Calculations & Charts">' +
          '<div style="display:flex;flex-direction:column;gap:2px;min-width:0;flex:1;">' +
            '<div class="mm-conn-lhs"><span class="mm-conn-dot" style="background:#64748b;"></span><span class="mm-conn-title">Mesh Connectedness</span><span style="color:#38bdf8;display:inline-flex;align-items:center;">' + (typeof window.mmIcon === "function" ? window.mmIcon("hub", 14) : "") + '</span></div>' +
            '<div class="mm-conn-sub">Syncing mesh topology...</div>' +
          '</div>' +
          '<div class="mm-conn-score-col">' +
            '<div class="mm-conn-big-row"><span class="mm-conn-big-val" style="color:#94a3b8;">0</span><span class="mm-conn-big-den">/100</span></div>' +
            '<span class="mm-conn-calc-lbl">Calculations</span>' +
          '</div>' +
        '</div>';
      var syncBtn = document.getElementById("connectednessCardBtn");
      if (syncBtn) syncBtn.onclick = function (ev) { ev.stopPropagation(); if (typeof window.openMeshwebModal === "function") window.openMeshwebModal(); };
      return;
    }

    uiState.lastReport = rep;

    function pBar(lbl, val, max, col) {
      var vStr = Number(val || 0).toFixed(1);
      var w = clamp((Number(val || 0) / max) * 100, 0, 100);
      return '<div class="mm-p-row">' +
        '<div class="mm-p-lbl"><span>' + lbl + '</span><span style="font-variant-numeric:tabular-nums;">' + vStr + ' / ' + max + '</span></div>' +
        '<div class="mm-p-bg"><div class="mm-p-fg" style="width:' + w + '%;background:' + col + ';"></div></div>' +
      '</div>';
    }

    var kingLbl = rep.dropped.size > 0 && rep.activeKingCount !== rep.totalKings
      ? (rep.activeKingCount + '/' + rep.totalKings + ' Kings')
      : (rep.totalKings + ' King' + (rep.totalKings === 1 ? '' : 's'));

    var snrHopStr = (rep.avgSnr != null ? (rep.avgSnr + ' dB') : 'n/a') + ' \u00B7 ' + rep.meanHops + ' hops';
    var sweepStr = rep.probedNodes + ' / ' + rep.liveNodes + (rep.isHistorical ? ' sweep probed' : ' live probed');

    var crownIco = typeof window.mmIcon === "function" ? window.mmIcon("crown", 11) : "\uD83D\uDC51";
    var warnIco = typeof window.mmIcon === "function" ? window.mmIcon("warning", 11) : "\u26A0";
    var kingRowsHtml = "";
    if (rep.kings.length > 0) {
      kingRowsHtml = '<div class="mm-k-list">' + rep.kings.map(function (k, idx) {
        var isOff = Boolean(k.id && rep.dropped.has(k.id));
        var cntVal = k.count != null ? k.count : 0;
        var pctVal = k.sharePct != null ? k.sharePct : 0;
        return '<div class="mm-k-row' + (isOff ? ' off' : '') + '">' +
          '<span class="mm-k-jump" data-mm-fly="' + esc(k.id) + '" title="Fly to ' + esc(k.fullName || k.label) + ' on map"><b>#' + (idx + 1) + ' ' + esc(k.label) + '</b></span>' +
          '<span class="mm-k-meta">' + pctVal + '% (' + cntVal + ')</span>' +
          '<button type="button" class="mm-k-sim' + (isOff ? ' active' : '') + '" data-mm-drop="' + esc(k.id) + '" title="Simulate taking this KING relay offline">' + (isOff ? 'Restore' : 'Sim Drop') + '</button>' +
        '</div>';
      }).join("") + '</div>';
    } else {
      kingRowsHtml = '<div style="font-size:10.5px;color:#94a3b8;">' +
        (rep.unverified
          ? 'Run <b>Auto-Trace</b> below to score live mesh &amp; identify KING relays.'
          : 'No multi-hop KING relays in current Auto-Trace routes.') +
      '</div>';
    }

    var reachPct = rep.liveNodes > 0 ? Math.min(100, Math.round((rep.tracedNodes / rep.liveNodes) * 100)) : 0;
    var summaryLine = rep.unverified
      ? ('0/' + rep.liveNodes + ' traced \u00B7 Run Auto-Trace to score')
      : (rep.tracedNodes + '/' + rep.liveNodes + ' traced \u00B7 ' + rep.activeKingCount + ' KING relay' + (rep.activeKingCount === 1 ? '' : 's') + ' \u00B7 ' + reachPct + '% reach');

    card.innerHTML =
      '<div id="connectednessCardBtn" class="mm-conn-top" role="button" tabindex="0" aria-label="Open Mesh Connectedness Calculations & Charts">' +
        '<div style="display:flex;flex-direction:column;gap:2px;min-width:0;flex:1;">' +
          '<div class="mm-conn-lhs">' +
            '<span class="mm-conn-dot" style="background:' + rep.color + ';box-shadow:0 0 8px ' + rep.color + ';"></span>' +
            '<span class="mm-conn-title">' + (rep.isHistorical ? esc(rep.historicalLabel) : 'Mesh Connectedness') + '</span>' +
            '<span style="color:#38bdf8;display:inline-flex;align-items:center;">' + (typeof window.mmIcon === "function" ? window.mmIcon("hub", 14) : "") + '</span>' +
          '</div>' +
          '<div class="mm-conn-sub">' + esc(summaryLine) + '</div>' +
        '</div>' +
        '<div class="mm-conn-score-col">' +
          '<div class="mm-conn-big-row">' +
            (rep.spofDelta < 0 ? ('<span class="mm-conn-delta" style="margin-right:4px;" title="SPOF What-If score impact">' + rep.spofDelta + '</span>') : '') +
            '<span class="mm-conn-big-val" style="color:' + rep.color + ';">' + rep.score + '</span>' +
            '<span class="mm-conn-big-den">/100</span>' +
          '</div>' +
          '<span class="mm-conn-calc-lbl">Calculations</span>' +
        '</div>' +
      '</div>' +
      '<div class="mm-conn-bar-wrap"><div class="mm-conn-bar-fill" style="width:' + clamp(rep.score, 0, 100) + '%;background:' + rep.color + ';"></div></div>' +
      '<div class="mm-conn-foot-row">' +
        '<span class="mm-conn-tier" style="color:' + rep.color + ';background:' + rep.tierBg + ';border-color:' + rep.color + '55;">' + esc(rep.tier) + '</span>' +
        '<div style="display:flex;align-items:center;gap:5px;min-width:0;">' +
          (rep.severedRoutes > 0 ? ('<span style="font-size:10px;color:#fb923c;font-weight:700;display:inline-flex;align-items:center;gap:3px;">' + warnIco + ' ' + rep.severedRoutes + ' Severed</span>') : '') +
          '<button type="button" id="mmConnHdr" class="mm-conn-expand-btn" title="Expand/collapse KING Relays &amp; SPOF Simulator">' +
            '<span style="display:inline-flex;align-items:center;gap:3px;color:#fbbf24">' + crownIco + '</span><span>' + kingLbl + '</span>' +
            '<span class="mm-conn-chev">&#9662;</span>' +
          '</button>' +
        '</div>' +
      '</div>' +
      '<div class="mm-conn-body">' +
        '<div class="mm-conn-grid">' +
          '<div class="mm-conn-stat"><span>Auto-Trace Proven</span><b style="color:#c084fc;">' + rep.tracedNodes + ' nodes &middot; ' + rep.provenHops + ' hops</b></div>' +
          '<div class="mm-conn-stat"><span>Sweep Coverage</span><b>' + esc(sweepStr) + '</b></div>' +
          '<div class="mm-conn-stat"><span>Avg SNR &amp; Hops</span><b>' + esc(snrHopStr) + '</b></div>' +
          '<div class="mm-conn-stat"><span>Active Radio</span><b style="color:#38bdf8;">' + esc(rep.activeRadio) + '</b></div>' +
        '</div>' +
        '<div>' +
          pBar("Auto-Trace Reachability", rep.pillars.reach, 30, "#38bdf8") +
          pBar("Proven Link SNR &amp; Quality", rep.pillars.qual, 20, "#34d399") +
          pBar("Relay SPOF Fault Tolerance", rep.pillars.spof, 25, "#a78bfa") +
          pBar("Multi-Hop Efficiency", rep.pillars.hops, 15, "#22d3ee") +
          pBar("King Relay Backbone", rep.pillars.king, 10, "#fbbf24") +
        '</div>' +
        '<div class="mm-k-sec">' +
          '<div class="mm-k-sec-hdr">' +
            '<span style="display:inline-flex;align-items:center;gap:4px;">' + crownIco + ' KING Backbone Relays (' + rep.totalKings + ')</span>' +
            (rep.dropped.size > 0 ? '<button type="button" class="mm-k-rst" id="mmConnResetSpof">Restore All (' + rep.dropped.size + ')</button>' : '') +
          '</div>' +
          kingRowsHtml +
        '</div>' +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:7px;">' +
          '<button type="button" id="mmOpenMeshwebBtn" style="background:#0f172a;border:1px solid #334155;color:#e0f2fe;border-radius:8px;padding:6px 8px;font-size:11px;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:5px;">' + (typeof window.mmIcon === "function" ? window.mmIcon("analytics", 13) : "") + '<span>Calculations</span></button>' +
          '<button type="button" id="mmOpenSpiderBtn" style="background:rgba(3,105,161,0.28);border:1px solid rgba(56,189,248,0.55);color:#7dd3fc;border-radius:8px;padding:6px 8px;font-size:11px;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:5px;">' + (typeof window.mmIcon === "function" ? window.mmIcon("timeline", 13) : "") + '<span>Spiderweb</span></button>' +
        '</div>' +
      '</div>';

    var connBtn = document.getElementById("connectednessCardBtn");
    if (connBtn) {
      connBtn.onclick = function (ev) {
        ev.stopPropagation();
        if (typeof window.openMeshwebModal === "function") window.openMeshwebModal();
      };
      connBtn.onkeydown = function (ev) {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          ev.stopPropagation();
          if (typeof window.openMeshwebModal === "function") window.openMeshwebModal();
        }
      };
    }

    var openMwBtn = document.getElementById("mmOpenMeshwebBtn");
    if (openMwBtn) {
      openMwBtn.onclick = function (ev) {
        ev.stopPropagation();
        if (typeof window.openMeshwebModal === "function") window.openMeshwebModal();
      };
    }

    var openSpBtn = document.getElementById("mmOpenSpiderBtn");
    if (openSpBtn) {
      openSpBtn.onclick = function (ev) {
        ev.stopPropagation();
        if (window.MeshMapsTraceHistory && typeof window.MeshMapsTraceHistory.openSpiderweb === "function") {
          window.MeshMapsTraceHistory.openSpiderweb();
        }
      };
    }

    var hdr = document.getElementById("mmConnHdr");
    if (hdr) {
      hdr.onclick = function (ev) {
        ev.stopPropagation();
        uiState.open = !uiState.open;
        localStorage.setItem(STORAGE_OPEN_KEY, uiState.open ? "1" : "0");
        card.classList.toggle("collapsed", !uiState.open);
      };
    }

    var rst = document.getElementById("mmConnResetSpof");
    if (rst) {
      rst.onclick = function (ev) {
        ev.stopPropagation();
        if (window.MeshMapsTopologyAPI && typeof window.MeshMapsTopologyAPI.clearSpoF === "function") {
          window.MeshMapsTopologyAPI.clearSpoF();
        }
        setTimeout(render, 30);
      };
    }

    var flyEls = card.querySelectorAll("[data-mm-fly]");
    for (var i = 0; i < flyEls.length; i++) {
      flyEls[i].onclick = function (ev) {
        ev.stopPropagation();
        var kid = this.getAttribute("data-mm-fly");
        if (kid && window.MeshMapsTopologyAPI && typeof window.MeshMapsTopologyAPI.flyToNode === "function") {
          window.MeshMapsTopologyAPI.flyToNode(kid);
        }
      };
    }

    var dropBtns = card.querySelectorAll("[data-mm-drop]");
    for (var j = 0; j < dropBtns.length; j++) {
      dropBtns[j].onclick = function (ev) {
        ev.stopPropagation();
        var kid = this.getAttribute("data-mm-drop");
        if (kid && window.MeshMapsTopologyAPI && typeof window.MeshMapsTopologyAPI.toggleSpoF === "function") {
          window.MeshMapsTopologyAPI.toggleSpoF(kid);
          setTimeout(render, 40);
        }
      };
    }

    var mwModal = document.getElementById("mmMeshwebModal");
    if (mwModal && mwModal.classList.contains("open") && typeof window.renderMeshwebModalBody === "function") {
      window.renderMeshwebModalBody();
    }
  }

  function refreshFromServer(force) {
    var now = Date.now();
    if (uiState.fetching) return Promise.resolve(uiState.apiData);
    if (!force && now - uiState.lastFetchTs < 1200 && uiState.apiData) {
      render();
      return Promise.resolve(uiState.apiData);
    }
    uiState.fetching = true;
    uiState.lastFetchTs = now;

    return fetch("/api/v1/connectedness?_=" + now, { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; })
      .then(function (d) {
        if (d && d.ok) {
          uiState.apiData = d;
          window.__mmLastConnData = d;
        }
        render();
        return uiState.apiData;
      })
      .finally(function () {
        uiState.fetching = false;
      });
  }

  document.addEventListener("click", function (ev) {
    var t = ev && ev.target;
    if (!t || !t.closest) return;
    if (t.closest("#btnResetTraces")) {
      uiState.apiData = null;
      setTimeout(function () { refreshFromServer(true); }, 200);
    } else if (t.closest("#btnClearSpof") || t.closest(".btn-sim-drop")) {
      setTimeout(function () { refreshFromServer(true); }, 150);
    }
  });

  window.MeshMapsPathing = {
    onLiveTopologyUpdated: render,
    refresh: function () { return refreshFromServer(true); },
    getScore: function () { return uiState.lastReport; },
    getLastScore: function () { return uiState.lastReport ? uiState.lastReport.score : null; }
  };
  window.refreshMeshConnectedness = function () { return refreshFromServer(true); };

  function boot() {
    render();
    refreshFromServer(true);
    setTimeout(function () { refreshFromServer(true); }, 1200);
    setInterval(render, 2000);
    setInterval(function () { refreshFromServer(false); }, 6000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
