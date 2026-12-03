(function () {
  "use strict";
  if (window.__mmTraceHistoryLoadedV2) return;
  window.__mmTraceHistoryLoadedV2 = true;

  var state = {
    open: false,
    tab: "all",
    winSec: 0,
    query: "",
    timelineZoom: 1,
    timelineEven: false,
    spiderMode: "web",        // "web" (Node Topology Spiderweb) | "radar" (5-Axis Connectedness Radar)
    spiderScope: "hybrid",    // "hybrid" (Traced + Live Mesh) | "traced" (Confirmed Traces Only)
    spiderZoom: 1,
    spiderPanX: 0,
    spiderPanY: 0,
    spiderExpanded: false,
    spiderPosMap: null,
    selectedSpiderNode: null,
    data: { stats: {}, traces: [], sweeps: [] },
    connectedness: null,
    selectedTraceId: null,
    selectedSweepId: null,
    activeMapKey: null,
    activeMapTraces: [],
    activeMapTitle: "",
    activeSweepMeta: null,
    isolateRoute: true,
    hoveredDest: null
  };

  var PAST_LAYER_IDS = ["mm-past-trace-glow", "mm-past-trace-line", "mm-past-trace-bridged", "mm-past-trace-pts"];

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function hopColor(hops) {
    if (hops <= 0) return "#10b981";
    if (hops === 1) return "#22d3ee";
    if (hops === 2) return "#60a5fa";
    if (hops === 3) return "#a78bfa";
    return "#fbbf24";
  }

  function fmtDateTime(tsSec) {
    if (!tsSec) return "";
    var d = new Date(tsSec * 1000);
    return d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }

  function fmtAxisTime(tsSec, spanSec) {
    var d = new Date(tsSec * 1000);
    if (spanSec > 86400 * 4) {
      return d.toLocaleDateString([], { month: "short", day: "numeric" });
    }
    if (spanSec > 86400 * 1.25) {
      return d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    }
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  function estSvgTextWidth(str, fontPx) {
    var s = String(str == null ? "" : str);
    var chars = Array.from(s);
    var px = Number(fontPx || 11);
    var total = 4;
    for (var i = 0; i < chars.length; i++) {
      var cp = chars[i].codePointAt(0) || 0;
      if (cp > 0x2000) total += px * 1.32;
      else if ("MW@#%&QGO0".indexOf(chars[i]) !== -1) total += px * 0.72;
      else if ("il1.,:;|!()[] ".indexOf(chars[i]) !== -1) total += px * 0.36;
      else total += px * 0.61;
    }
    return total;
  }

  function boxesOverlap(a, b, pad) {
    var p = pad || 0;
    return !(
      (a.x2 + p) < b.x1 ||
      (a.x1 - p) > b.x2 ||
      (a.y2 + p) < b.y1 ||
      (a.y1 - p) > b.y2
    );
  }

  function getMapInstance() {
    var api = window.MeshMapsTopologyAPI;
    return (api && typeof api.getMap === "function" ? api.getMap() : null) || window.__meshmapsMap || window.__mmMap || null;
  }

  function isNodePathsChecked() {
    var chk = document.getElementById("chkPaths");
    return chk ? Boolean(chk.checked) : true;
  }

  function resolveLabel(nodeId, fallbackShort) {
    var api = window.MeshMapsTopologyAPI;
    if (api && typeof api.shortLabel === "function") {
      try {
        var lbl = api.shortLabel(nodeId, false);
        if (lbl && lbl.indexOf("!") !== 0) return lbl;
      } catch (e) {}
    }
    return fallbackShort || String(nodeId || "").slice(-4);
  }

  function scoreColor(sc) {
    if (sc >= 85) return "#10b981";
    if (sc >= 70) return "#22d3ee";
    if (sc >= 50) return "#f59e0b";
    if (sc >= 30) return "#f97316";
    return "#ef4444";
  }

  function buildPastTraceContext(key, tracesList, sweepMeta, titleText) {
    if (!key || !Array.isArray(tracesList) || !tracesList.length) return null;
    var nodeIds = new Set();
    var fallbackMap = new Map();
    var relayDownstream = new Map();
    var totalMulti = 0;
    var originId = "";

    tracesList.forEach(function (tr) {
      var ids = tr.path || [];
      var lbls = tr.path_labels || [];
      var coords = tr.path_coords || [];
      if (ids.length >= 2 && !originId) originId = String(ids[0]);
      var destId = ids.length >= 2 ? String(ids[ids.length - 1]) : "";
      if (ids.length >= 3) totalMulti++;

      for (var i = 0; i < ids.length; i++) {
        var rawId = String(ids[i] || "").trim();
        if (!rawId) continue;
        nodeIds.add(rawId);
        nodeIds.add(rawId.toLowerCase());
        if (ids.length >= 3 && i > 0 && i < ids.length - 1 && rawId !== originId && rawId !== destId) {
          var lowM = rawId.toLowerCase();
          if (!relayDownstream.has(lowM)) relayDownstream.set(lowM, { id: rawId, label: lbls[i] || rawId.slice(-4), dests: new Set() });
          relayDownstream.get(lowM).dests.add(destId.toLowerCase());
        }
        var pt = Array.isArray(coords[i]) && coords[i].length >= 2 ? coords[i] : null;
        if (pt && typeof pt[0] === "number" && typeof pt[1] === "number" && !fallbackMap.has(rawId.toLowerCase())) {
          var sh = lbls[i] || rawId.slice(-4);
          var fullNm = sh;
          if (i === 0 && (tr.origin_name || tr.originName)) fullNm = tr.origin_name || tr.originName;
          else if (i === ids.length - 1 && (tr.dest_name || tr.destName)) fullNm = tr.dest_name || tr.destName;
          fallbackMap.set(rawId.toLowerCase(), {
            id: rawId,
            shortName: sh,
            name: fullNm,
            lon: pt[0],
            lat: pt[1],
            role: i === 0 ? "CLIENT" : (i < ids.length - 1 ? "ROUTER" : "CLIENT"),
            lastHeard: tr.ts || Math.floor(Date.now() / 1000),
            hopsAway: i === 0 ? 0 : Math.max(0, i - 1),
            snr: Array.isArray(tr.snrs) && tr.snrs.length ? tr.snrs[Math.min(i - 1, tr.snrs.length - 1)] : null,
            isPastTraceFallback: true
          });
        }
      }
    });

    var kingIds = new Set();
    var kingsList = [];
    if (sweepMeta && sweepMeta.connectedness && Array.isArray(sweepMeta.connectedness.king_nodes)) {
      sweepMeta.connectedness.king_nodes.forEach(function (k) {
        if (k && k.id) {
          kingIds.add(String(k.id));
          kingIds.add(String(k.id).toLowerCase());
          kingsList.push({
            id: k.id,
            label: k.short || k.name || String(k.id).slice(-4),
            fullName: k.name || k.short || k.id,
            count: k.count || 0,
            sharePct: k.share_pct || 0
          });
        }
      });
    } else if (totalMulti > 0) {
      relayDownstream.forEach(function (entry, lowId) {
        var cnt = entry.dests.size;
        var pct = Math.round((cnt / totalMulti) * 100);
        if (cnt >= 2 || (totalMulti <= 3 && cnt >= 1 && pct >= 34)) {
          kingIds.add(entry.id);
          kingIds.add(lowId);
          kingsList.push({ id: entry.id, label: entry.label, fullName: entry.label, count: cnt, sharePct: pct });
        }
      });
      kingsList.sort(function (a, b) { return (b.count - a.count) || (b.sharePct - a.sharePct); });
    }

    return {
      key: key,
      isSweep: String(key).indexOf("sw:") === 0,
      title: titleText || "Past Trace",
      originId: originId,
      radio: (sweepMeta && sweepMeta.radio) || (tracesList[0] && (tracesList[0].radio || tracesList[0].viaRadio)) || "",
      traces: tracesList,
      sweep: sweepMeta || null,
      nodeIds: nodeIds,
      kingIds: kingIds,
      kingsList: kingsList,
      fallbackNodes: Array.from(fallbackMap.values())
    };
  }

  function buildTraceGeometryFeatures(tracesList) {
    var api = window.MeshMapsTopologyAPI;
    var snap = api && api.getSnapshot ? api.getSnapshot() : null;
    var nmap = (snap && snap.nodeMap) ? snap.nodeMap : null;
    var feats = [];
    var allLngLat = [];

    (tracesList || []).forEach(function (tr) {
      var ids = tr.path || [];
      var fb = tr.path_coords || [];
      var resolved = ids.map(function (id, idx) {
        var live = nmap ? (nmap.get(id) || nmap.get(String(id).toLowerCase())) : null;
        if (live && typeof live.lon === "number" && typeof live.lat === "number") {
          return [live.lon, live.lat];
        }
        if (Array.isArray(fb[idx]) && fb[idx].length >= 2) {
          return fb[idx];
        }
        return null;
      });

      var prevPt = null;
      var skippedMid = false;
      for (var i = 0; i < resolved.length; i++) {
        var pt = resolved[i];
        if (!pt) {
          skippedMid = true;
          continue;
        }
        allLngLat.push(pt);
        feats.push({
          type: "Feature",
          properties: { kind: "pt", id: tr.id },
          geometry: { type: "Point", coordinates: pt }
        });
        if (prevPt) {
          feats.push({
            type: "Feature",
            properties: { kind: skippedMid ? "bridged" : "solid", id: tr.id },
            geometry: { type: "LineString", coordinates: [prevPt, pt] }
          });
        }
        prevPt = pt;
        skippedMid = false;
      }
    });
    return { features: feats, boundsPts: allLngLat };
  }

  function ensureMapHighlightLayers(map) {
    if (!map || !map.getSource) return false;
    if (!map.getSource("mm-past-trace-src")) {
      map.addSource("mm-past-trace-src", {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] }
      });
      map.addLayer({
        id: "mm-past-trace-glow",
        type: "line",
        source: "mm-past-trace-src",
        filter: ["in", ["get", "kind"], ["literal", ["solid", "bridged"]]],
        paint: { "line-color": "#d946ef", "line-width": 9, "line-opacity": 0.28, "line-blur": 4 }
      });
      map.addLayer({
        id: "mm-past-trace-line",
        type: "line",
        source: "mm-past-trace-src",
        filter: ["==", ["get", "kind"], "solid"],
        paint: { "line-color": "#f0abfc", "line-width": 3.4, "line-opacity": 0.96 }
      });
      map.addLayer({
        id: "mm-past-trace-bridged",
        type: "line",
        source: "mm-past-trace-src",
        filter: ["==", ["get", "kind"], "bridged"],
        paint: { "line-color": "#f0abfc", "line-width": 2.8, "line-dasharray": [3, 2], "line-opacity": 0.88 }
      });
      map.addLayer({
        id: "mm-past-trace-pts",
        type: "circle",
        source: "mm-past-trace-src",
        filter: ["==", ["get", "kind"], "pt"],
        paint: { "circle-radius": 5.5, "circle-color": "#fae8ff", "circle-stroke-width": 2.2, "circle-stroke-color": "#c026d3" }
      });

      map.on("click", function (ev) {
        if (!state.activeMapKey) return;
        var t = ev.originalEvent && ev.originalEvent.target;
        if (t && t.closest && t.closest(".node-bar, .mesh-cluster-wrap, .maplibregl-popup, #mm-pt-map-banner")) return;
        clearMapHighlight();
      });
    }
    return true;
  }

  function syncLayerVisibility() {
    var map = getMapInstance();
    var pathsOn = isNodePathsChecked();
    var hasActive = Boolean(state.activeMapKey && state.activeMapTraces.length);
    var showPast = pathsOn && hasActive;

    if (map && map.getLayer) {
      PAST_LAYER_IDS.forEach(function (lid) {
        if (map.getLayer(lid)) {
          map.setLayoutProperty(lid, "visibility", showPast ? "visible" : "none");
        }
      });
    }

    var api = window.MeshMapsTopologyAPI;
    if (api && typeof api.setPastTraceIsolation === "function") {
      api.setPastTraceIsolation(Boolean(showPast && state.isolateRoute));
    }

    var clrSideBtn = document.getElementById("btnClearPastTrace");
    if (clrSideBtn) {
      clrSideBtn.style.display = hasActive ? "inline-flex" : "none";
    }
    var banner = document.getElementById("mm-pt-map-banner");
    if (banner) {
      banner.style.display = (hasActive && !state.open) ? "flex" : "none";
      var noteEl = document.getElementById("mm-pt-banner-hidden-note");
      if (noteEl) noteEl.style.display = (!pathsOn && hasActive) ? "inline" : "none";
    }
  }

  function closeModal() {
    state.open = false;
    var modal = document.getElementById("mm-pt-modal");
    if (modal) modal.classList.remove("open");
    var tip = document.getElementById("mm-pt-tip");
    if (tip) tip.style.display = "none";
    syncLayerVisibility();
  }

  function highlightTracesOnMap(key, tracesList, titleText, sweepMeta) {
    if (state.activeMapKey === key) {
      clearMapHighlight();
      if (state.open) renderModalContent();
      return;
    }

    var map = getMapInstance();
    if (!map || !ensureMapHighlightLayers(map)) return;

    var chk = document.getElementById("chkPaths");
    if (chk && !chk.checked) {
      chk.checked = true;
      chk.dispatchEvent(new Event("change", { bubbles: true }));
    }

    if (!sweepMeta && String(key).indexOf("sw:") === 0) {
      var swIdLookup = String(key).slice(3);
      sweepMeta = (state.data.sweeps || []).find(function (s) { return s.id === swIdLookup; }) || null;
    }

    var built = buildTraceGeometryFeatures(tracesList);
    map.getSource("mm-past-trace-src").setData({ type: "FeatureCollection", features: built.features });

    state.activeMapKey = key;
    state.activeMapTraces = tracesList || [];
    state.activeSweepMeta = sweepMeta || null;
    var scoreSuffix = (sweepMeta && typeof sweepMeta.score === "number")
      ? (" \u00B7 Score " + sweepMeta.score + "/100 (" + (sweepMeta.tier || "") + ")")
      : "";
    state.activeMapTitle = (titleText || "Past Trace") + scoreSuffix;

    var api = window.MeshMapsTopologyAPI;
    if (api && typeof api.setPastTraceContext === "function") {
      api.setPastTraceContext(buildPastTraceContext(key, state.activeMapTraces, state.activeSweepMeta, titleText));
    }

    if (built.boundsPts.length >= 2 && window.maplibregl && window.maplibregl.LngLatBounds) {
      var b = new window.maplibregl.LngLatBounds(built.boundsPts[0], built.boundsPts[0]);
      built.boundsPts.forEach(function (c) { b.extend(c); });
      map.fitBounds(b, { padding: 85, maxZoom: 13.8, duration: 800 });
    } else if (built.boundsPts.length === 1) {
      map.flyTo({ center: built.boundsPts[0], zoom: 13, duration: 700 });
    }

    closeModal();
    document.getElementById("mm-pt-banner-txt").textContent = state.activeMapTitle;
    syncLayerVisibility();
  }

  function clearMapHighlight() {
    state.activeMapKey = null;
    state.activeMapTraces = [];
    state.activeMapTitle = "";
    state.activeSweepMeta = null;
    var api = window.MeshMapsTopologyAPI;
    if (api && typeof api.setPastTraceContext === "function") {
      api.setPastTraceContext(null);
    }
    var map = getMapInstance();
    if (map && map.getSource && map.getSource("mm-past-trace-src")) {
      map.getSource("mm-past-trace-src").setData({ type: "FeatureCollection", features: [] });
    }
    syncLayerVisibility();
    if (state.open) renderModalContent();
  }

  function injectSidebarButtons() {
    var existingRow = document.getElementById("mm-past-traces-row");
    if (!existingRow) {
      var anchorBtn = document.getElementById("btnAutoTrace");
      if (!anchorBtn) {
        var allBtns = Array.from(document.querySelectorAll("button"));
        anchorBtn = allBtns.find(function (b) { return /auto-trace|stop trace/i.test(b.textContent || ""); });
      }
      if (!anchorBtn || !anchorBtn.parentElement) return;

      var oldInline = document.getElementById("btnPastTraces");
      if (oldInline && oldInline.parentElement === anchorBtn.parentElement) {
        oldInline.remove();
      }

      var row = document.createElement("div");
      row.id = "mm-past-traces-row";
      row.style.cssText = "display:flex;gap:6px;align-items:center;margin-top:5px;width:100%;";
      row.innerHTML =
        '<button id="btnPastTraces" type="button" title="Open timeline &amp; spiderweb connectedness analytics" style="flex:1;justify-content:center;background:#172554;border:1px solid #38bdf8;color:#e0f2fe;border-radius:6px;padding:6px 8px;font-size:12px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;gap:5px;">' +
          '\uD83D\uDCCA Past Traces &amp; Web <span id="mm-pt-cnt" style="color:#7dd3fc;font-size:11px;">(0)</span>' +
        '</button>' +
        '<button id="btnClearPastTrace" type="button" title="Deselect and clear past trace from map" style="display:none;background:#4a044e;border:1px solid #e879f9;color:#fae8ff;border-radius:6px;padding:6px 9px;font-size:11.5px;font-weight:700;cursor:pointer;align-items:center;gap:4px;white-space:nowrap;">' +
          '\u2715 Clear' +
        '</button>';

      var parentRow = anchorBtn.parentElement;
      if (parentRow.parentElement) {
        parentRow.parentElement.insertBefore(row, parentRow.nextSibling);
      } else {
        parentRow.appendChild(row);
      }

      document.getElementById("btnPastTraces").onclick = function (ev) {
        ev.preventDefault();
        openModal();
      };
      document.getElementById("btnClearPastTrace").onclick = function (ev) {
        ev.preventDefault();
        clearMapHighlight();
      };
      var cntNow = (state.data && state.data.stats && state.data.stats.total_successful) || (state.data && state.data.traces ? state.data.traces.length : 0);
      var badgeInit = document.getElementById("mm-pt-cnt");
      if (badgeInit) badgeInit.textContent = "(" + cntNow + ")";
    }

    var chkPaths = document.getElementById("chkPaths");
    if (chkPaths && !chkPaths.dataset.mmPastBound) {
      chkPaths.dataset.mmPastBound = "1";
      chkPaths.addEventListener("change", function () {
        syncLayerVisibility();
      });
    }
  }

  function ensureModalDom() {
    injectSidebarButtons();
    if (document.getElementById("mm-pt-modal")) return;

    var st = document.createElement("style");
    st.textContent = [
      "#mm-pt-modal{position:fixed;inset:0;z-index:9800;background:rgba(2,6,23,0.84);backdrop-filter:blur(8px);display:none;align-items:center;justify-content:center;font-family:system-ui,-apple-system,sans-serif;color:#e2e8f0;}",
      "#mm-pt-modal.open{display:flex;}",
      ".mm-pt-card{width:1020px;max-width:96vw;height:92dvh;max-height:92dvh;box-sizing:border-box;background:#0b1120;border:1px solid #26354d;border-radius:16px;box-shadow:0 24px 64px rgba(0,0,0,0.8);display:flex;flex-direction:column;overflow:hidden;}",
      "@media (max-width:640px){.mm-pt-card{width:100vw;max-width:100vw;height:100dvh;max-height:100dvh;border-radius:0;border:none;padding-top:var(--mm-safe-top,var(--safe-area-inset-top,env(safe-area-inset-top,0px)));padding-bottom:var(--mm-safe-bottom,var(--safe-area-inset-bottom,env(safe-area-inset-bottom,0px)));}}",
      ".mm-pt-hdr{padding:11px 14px;background:#080d1a;border-bottom:1px solid #1e293b;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:nowrap;flex-shrink:0;}",
      ".mm-pt-active-strip{padding:7px 14px;background:linear-gradient(90deg,#2e073b,#170c2b);border-bottom:1px solid rgba(232,121,249,0.45);display:none;justify-content:space-between;align-items:center;gap:10px;flex-shrink:0;}",
      ".mm-pt-bar{padding:9px 15px;background:#0c1426;border-bottom:1px solid #1e293b;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;flex-shrink:0;}",
      ".mm-pt-pill{background:#162033;color:#cbd5e1;border:1px solid #2d3d56;border-radius:999px;padding:5px 11px;font-size:12px;font-weight:600;cursor:pointer;line-height:1.2;}",
      ".mm-pt-pill.active{background:#0284c7;border-color:#38bdf8;color:#fff;box-shadow:0 2px 10px rgba(2,132,199,0.4);}",
      ".mm-pt-mini-pill{background:#131c2e;color:#94a3b8;border:1px solid #28364e;border-radius:7px;padding:4px 8px;font-size:11px;font-weight:700;cursor:pointer;}",
      ".mm-pt-mini-pill.active{background:#1e293b;color:#38bdf8;border-color:#38bdf8;}",
      ".mm-pt-body{padding:12px 14px 22px;overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;display:flex;flex-direction:column;gap:12px;flex:1 1 auto;min-height:0;}",
      ".mm-pt-kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;}",
      "@media (max-width:560px){.mm-pt-kpis{grid-template-columns:repeat(2,1fr);}}",
      ".mm-pt-kpi{background:linear-gradient(180deg,#111a2e,#0d1424);border:1px solid #1f2d44;border-radius:10px;padding:9px 11px;display:flex;flex-direction:column;gap:2px;}",
      ".mm-pt-kpi-k{font-size:10.5px;text-transform:uppercase;letter-spacing:0.4px;color:#94a3b8;font-weight:700;}",
      ".mm-pt-kpi-v{font-size:18px;font-weight:800;color:#f8fafc;line-height:1.2;}",
      ".mm-pt-kpi-s{font-size:11px;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}",
      ".mm-pt-section-card{background:#080e1c;border:1px solid #1e2d45;border-radius:12px;padding:11px 12px;display:flex;flex-direction:column;gap:8px;flex-shrink:0;}",
      ".mm-pt-sec-hdr{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;}",
      ".mm-pt-sec-title{font-size:13px;font-weight:800;color:#f1f5f9;display:flex;align-items:center;gap:6px;}",
      ".mm-pt-scroll-x{width:100%;overflow-x:auto;overflow-y:hidden;-webkit-overflow-scrolling:touch;border-radius:8px;background:#050913;border:1px solid #162136;}",
      ".mm-pt-hop-box{background:#0f192d;border:1px solid #38bdf8;border-radius:11px;padding:10px 12px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;flex-shrink:0;}",
      ".mm-pt-node-chip{display:inline-flex;align-items:center;gap:4px;padding:4px 9px;border-radius:7px;background:#1e293b;border:1px solid #334155;font-size:12px;font-weight:700;color:#f8fafc;}",
      ".mm-pt-node-chip.king{border-color:#ca8a04;background:#241c09;color:#fde68a;}",
      ".mm-pt-spider-info{background:#0e1729;border:1px solid #263650;border-radius:9px;padding:8px 11px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;font-size:12px;}",
      ".mm-pt-list{display:flex;flex-direction:column;gap:7px;flex-shrink:0;}",
      ".mm-pt-row{background:#0e1729;border:1px solid #1e2c44;border-radius:10px;padding:10px 12px;display:flex;justify-content:space-between;align-items:center;gap:10px;cursor:pointer;font-size:12.5px;flex-wrap:wrap;}",
      ".mm-pt-row:hover{border-color:#475569;}",
      ".mm-pt-row.sel{border-color:#38bdf8;background:#10203a;}",
      ".mm-pt-row.mapped{border-color:#e879f9;background:#240d30;}",
      ".mm-pt-tag{display:inline-block;padding:2px 7px;border-radius:999px;font-size:10.5px;font-weight:700;}",
      ".mm-pt-tag.single{background:rgba(56,189,248,0.16);color:#38bdf8;border:1px solid rgba(56,189,248,0.35);}",
      ".mm-pt-tag.auto{background:rgba(168,85,247,0.18);color:#c084fc;border:1px solid rgba(168,85,247,0.38);}",
      ".mm-pt-btn-sm{background:#1b263b;color:#e2e8f0;border:1px solid #334155;border-radius:7px;padding:6px 10px;font-size:11.5px;font-weight:700;cursor:pointer;}",
      ".mm-pt-btn-sm:hover{border-color:#38bdf8;color:#fff;}",
      ".mm-sp-viewport{position:relative;width:100%;height:clamp(330px,52dvh,470px);background:radial-gradient(circle at 50% 50%,#091326 0%,#050913 78%);border:1px solid #162136;border-radius:10px;overflow:hidden;touch-action:none;user-select:none;-webkit-user-select:none;cursor:grab;}",
      ".mm-sp-viewport.expanded{height:clamp(460px,74dvh,700px);}",
      ".mm-sp-viewport.dragging{cursor:grabbing;}",
      ".mm-sp-hud-tl{position:absolute;top:8px;left:8px;z-index:4;display:inline-flex;align-items:center;gap:6px;pointer-events:none;background:rgba(8,14,28,0.84);border:1px solid rgba(56,189,248,0.28);border-radius:999px;padding:3px 9px;font-size:10.5px;font-weight:700;color:#bae6fd;backdrop-filter:blur(4px);}",
      ".mm-sp-hud-tr{position:absolute;top:8px;right:8px;z-index:5;display:flex;flex-direction:column;gap:5px;}",
      ".mm-sp-ctl-btn{width:36px;height:36px;border-radius:9px;background:rgba(15,23,42,0.92);border:1px solid #334155;color:#f8fafc;font-size:16px;font-weight:800;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 4px 12px rgba(0,0,0,0.55);touch-action:manipulation;}",
      ".mm-sp-ctl-btn:hover,.mm-sp-ctl-btn:active{border-color:#38bdf8;background:#162544;color:#38bdf8;}",
      ".mm-sp-ctl-btn.fit{font-size:11px;font-weight:800;letter-spacing:-0.2px;}",
      "#mm-sp-svg .mm-sp-lbl-crowded{opacity:0;transition:opacity 0.16s ease;}",
      "#mm-sp-svg[data-zoomed-labels='1'] .mm-sp-lbl-crowded{opacity:1;}",
      "#mm-pt-tip{position:fixed;z-index:9999;pointer-events:none;background:rgba(9,15,29,0.96);border:1px solid #38bdf8;border-radius:8px;padding:7px 10px;font-size:11.5px;color:#f8fafc;box-shadow:0 10px 25px rgba(0,0,0,0.65);display:none;max-width:290px;}",
      "#mm-pt-map-banner{position:fixed;top:calc(10px + var(--mm-safe-top,var(--safe-area-inset-top,env(safe-area-inset-top,0px))));left:50%;transform:translateX(-50%);z-index:2150;background:rgba(15,23,42,0.96);border:1.5px solid #e879f9;border-radius:999px;padding:6px 12px;display:none;align-items:center;gap:8px;font-family:system-ui,-apple-system,sans-serif;font-size:12px;color:#fae8ff;box-shadow:0 12px 32px rgba(0,0,0,0.68);max-width:calc(100vw - 128px);box-sizing:border-box;overflow:hidden;}",
      "#mmTopPillStack #mm-pt-map-banner{position:relative !important;top:auto !important;left:auto !important;right:auto !important;transform:none !important;max-width:100% !important;pointer-events:auto;}",
      "@media (max-width:640px){#mm-pt-map-banner{left:10px;right:62px;transform:none;max-width:calc(100vw - 72px);padding:5px 9px;gap:5px;}}",
      "body.mm-ws-fullscreen #mm-pt-map-banner{display:none !important;}"
    ].join("\n");
    document.head.appendChild(st);

    var modal = document.createElement("div");
    modal.id = "mm-pt-modal";
    modal.innerHTML =
      '<div class="mm-pt-card">' +
        '<div class="mm-pt-hdr">' +
          '<div style="min-width:0;flex:1 1 auto;">' +
            '<div style="font-size:14.5px;font-weight:800;color:#f8fafc;line-height:1.22;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">\uD83D\uDCCA Traceroute Timeline &amp; Web</div>' +
            '<div id="mm-pt-sub" style="font-size:11px;color:#94a3b8;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Confirmed RF multi-hop routes &amp; live node connectedness</div>' +
          '</div>' +
          '<div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">' +
            '<button id="mm-pt-export" type="button" class="mm-pt-btn-sm">CSV</button>' +
            '<button id="mm-pt-clear" type="button" class="mm-pt-btn-sm" style="color:#fca5a5;border-color:#7f1d1d;">Clear</button>' +
            '<button id="mm-pt-close" type="button" aria-label="Close" style="background:#1e293b;border:1px solid #334155;border-radius:8px;color:#f8fafc;font-size:16px;font-weight:800;cursor:pointer;width:34px;height:34px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;">\u2715</button>' +
          '</div>' +
        '</div>' +
        '<div id="mm-pt-active-strip" class="mm-pt-active-strip">' +
          '<div style="display:flex;align-items:center;gap:7px;min-width:0;flex:1;">' +
            '<span style="width:8px;height:8px;border-radius:50%;background:#e879f9;box-shadow:0 0 7px #e879f9;flex-shrink:0;"></span>' +
            '<span id="mm-pt-active-strip-txt" style="font-size:11.5px;font-weight:700;color:#fae8ff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></span>' +
          '</div>' +
          '<button id="mm-pt-unmap-hdr" type="button" class="mm-pt-btn-sm" style="background:#701a75;border-color:#f0abfc;color:#fae8ff;padding:5px 10px;flex-shrink:0;white-space:nowrap;">\u2715 Deselect Map</button>' +
        '</div>' +
        '<div class="mm-pt-bar">' +
          '<div style="display:flex;gap:5px;flex-wrap:wrap;" id="mm-pt-tabs">' +
            '<button class="mm-pt-pill active" data-tab="all">All Traces</button>' +
            '<button class="mm-pt-pill" data-tab="single">Single</button>' +
            '<button class="mm-pt-pill" data-tab="sweeps">Sweeps</button>' +
          '</div>' +
          '<div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;flex:1;justify-content:flex-end;">' +
            '<button class="mm-pt-pill" data-win="86400">24h</button>' +
            '<button class="mm-pt-pill" data-win="604800">7d</button>' +
            '<button class="mm-pt-pill active" data-win="0">All</button>' +
            '<input id="mm-pt-q" type="text" placeholder="Search node / hop..." style="background:#050914;color:#f8fafc;border:1px solid #334155;border-radius:8px;padding:5px 10px;font-size:12px;min-width:130px;max-width:180px;flex:1;" />' +
          '</div>' +
        '</div>' +
        '<div class="mm-pt-body">' +
          '<div class="mm-pt-kpis" id="mm-pt-kpis"></div>' +
          '<div class="mm-pt-section-card" id="mm-pt-chart-wrap"></div>' +
          '<div class="mm-pt-hop-box" id="mm-pt-hop-detail" style="display:none;"></div>' +
          '<div class="mm-pt-section-card" id="mm-pt-spider-wrap"></div>' +
          '<div style="font-size:12.5px;font-weight:800;color:#cbd5e1;padding:2px 2px 0;">Confirmed Traceroute Log</div>' +
          '<div class="mm-pt-list" id="mm-pt-list"></div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(modal);

    var tip = document.createElement("div");
    tip.id = "mm-pt-tip";
    document.body.appendChild(tip);

    var banner = document.createElement("div");
    banner.id = "mm-pt-map-banner";
    banner.innerHTML =
      '<span style="width:8px;height:8px;border-radius:50%;background:#e879f9;box-shadow:0 0 8px #e879f9;flex-shrink:0;"></span>' +
      '<span id="mm-pt-banner-txt" style="flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:700;"></span>' +
      '<span id="mm-pt-banner-hidden-note" style="display:none;color:#fbbf24;font-size:11px;flex-shrink:0;">(Hidden)</span>' +
      '<label style="display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#e2e8f0;cursor:pointer;white-space:nowrap;flex-shrink:0;">' +
        '<input type="checkbox" id="mm-pt-isolate" checked /> Isolate' +
      '</label>' +
      '<button id="mm-pt-reopen" type="button" class="mm-pt-btn-sm" style="border-color:#38bdf8;color:#bae6fd;padding:4px 8px;flex-shrink:0;">Web</button>' +
      '<button id="mm-pt-clr-map" type="button" class="mm-pt-btn-sm" style="background:#701a75;border-color:#f0abfc;color:#fff;padding:4px 8px;flex-shrink:0;">\u2715</button>';
    var pillStack = document.getElementById("mmTopPillStack");
    (pillStack || document.body).appendChild(banner);

    document.getElementById("mm-pt-isolate").onchange = function (e) {
      state.isolateRoute = e.target.checked;
      syncLayerVisibility();
    };
    document.getElementById("mm-pt-reopen").onclick = function () { openModal(); };
    document.getElementById("mm-pt-clr-map").onclick = function () { clearMapHighlight(); };
    document.getElementById("mm-pt-unmap-hdr").onclick = function () { clearMapHighlight(); };
    document.getElementById("mm-pt-close").onclick = closeModal;
    modal.addEventListener("click", function (e) { if (e.target === modal) closeModal(); });

    window.addEventListener("resize", function () {
      if (state.open) renderModalContent();
    });

    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        if (state.open) closeModal();
        else if (state.activeMapKey) clearMapHighlight();
      }
    });

    var tabBtns = modal.querySelectorAll("[data-tab]");
    for (var i = 0; i < tabBtns.length; i++) {
      tabBtns[i].onclick = function () {
        state.tab = this.getAttribute("data-tab");
        state.selectedSweepId = null;
        tabBtns.forEach(function (b) { b.classList.toggle("active", b.getAttribute("data-tab") === state.tab); });
        renderModalContent();
      };
    }

    var winBtns = modal.querySelectorAll("[data-win]");
    for (var j = 0; j < winBtns.length; j++) {
      winBtns[j].onclick = function () {
        state.winSec = Number(this.getAttribute("data-win") || 0);
        winBtns.forEach(function (b) { b.classList.toggle("active", Number(b.getAttribute("data-win")) === state.winSec); });
        renderModalContent();
      };
    }

    document.getElementById("mm-pt-q").oninput = function (e) {
      state.query = (e.target.value || "").trim().toLowerCase();
      renderModalContent();
    };

    function csvCell(val) {
      var s = String(val == null ? "" : val);
      if (/^[=+\-@\t\r]/.test(s)) {
        s = "'" + s;
      }
      return '"' + s.replace(/"/g, '""') + '"';
    }

    document.getElementById("mm-pt-export").onclick = async function () {
      var exportList = filteredTraces();
      if (!exportList.length) exportList = state.data.traces || [];
      var rows = ["timestamp_iso,kind,radio,origin,destination,hops,dist_km,path"];
      exportList.forEach(function (t) {
        var chain = (t.path_labels || t.path || []).join(" -> ");
        rows.push([
          new Date((t.ts || 0) * 1000).toISOString(),
          csvCell(t.kind || "single"),
          csvCell(t.radio || t.viaRadio || ""),
          csvCell(t.origin_short || t.origin || t.originId || ""),
          csvCell(t.dest_name || t.destName || t.dest || t.destId || ""),
          Number(t.hops || 0),
          Number(t.dist_km || 0),
          csvCell(chain)
        ].join(","));
      });
      var csvText = rows.join("\n");
      var nat = window.MeshMapsNative;
      if (nat && typeof nat.shareCsv === "function") {
        try {
          await nat.shareCsv("meshmaps-past-traces.csv", csvText);
          return;
        } catch (err) {}
      }
      var blob = new Blob([csvText], { type: "text/csv;charset=utf-8" });
      var objUrl = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = objUrl;
      a.download = "meshmaps-past-traces.csv";
      a.click();
      setTimeout(function () {
        URL.revokeObjectURL(objUrl);
      }, 2000);
    };

    document.getElementById("mm-pt-clear").onclick = async function () {
      if (!confirm("Clear all saved past traceroutes and sweep summaries?")) return;
      clearMapHighlight();
      await fetch("/api/trace-history/clear", { method: "POST" });
      await fetchHistory();
      renderModalContent();
    };
  }

  function filteredTraces() {
    var nowSec = Date.now() / 1000;
    var q = state.query;
    return (state.data.traces || []).filter(function (t) {
      if (state.winSec > 0 && (nowSec - (t.ts || 0)) > state.winSec) return false;
      var k = t.kind || "single";
      if (state.tab === "single" && k !== "single") return false;
      if (state.tab === "sweeps" && state.selectedSweepId && t.sweep_id !== state.selectedSweepId) return false;
      if (state.tab === "sweeps" && !state.selectedSweepId && k !== "auto") return false;
      if (q) {
        var hay = [t.dest, t.destId, t.dest_name, t.destName, t.dest_short, t.origin, t.originId, t.origin_short, t.radio, t.viaRadio]
          .concat(t.path || [], t.path_labels || [])
          .join(" ")
          .toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
  }

  /**
   * Collect unified node + link graph from confirmed traceroutes + optional live mesh snapshot.
   */
  function buildMeshWebGraph(traces) {
    var api = window.MeshMapsTopologyAPI;
    var snap = (api && typeof api.getSnapshot === "function") ? api.getSnapshot() : null;
    var liveMap = (snap && snap.nodeMap) ? snap.nodeMap : new Map();
    var liveKings = (snap && snap.kings) ? snap.kings : new Map();
    var liveRoutes = (snap && snap.routes) ? snap.routes : new Map();

    var nodesById = new Map();
    var edgesByKey = new Map();
    var originId = (snap && snap.originId) ? String(snap.originId).toLowerCase() : "";

    function ensureGraphNode(rawId, labelHint, hopHint, roleHint) {
      if (!rawId) return null;
      var idLow = String(rawId).trim().toLowerCase();
      if (!idLow) return null;
      var live = liveMap.get(rawId) || liveMap.get(idLow) || null;
      var cur = nodesById.get(idLow);
      var lbl = resolveLabel(rawId, labelHint || (live && (live.shortName || live.name)) || idLow.slice(-4));
      var fullName = (live && (live.name || live.shortName)) || labelHint || lbl;
      var isK = Boolean(
        (live && live.isKing) ||
        (liveKings && (liveKings.has(rawId) || liveKings.has(idLow)))
      );
      if (!cur) {
        cur = {
          id: (live && live.id) || rawId,
          idLow: idLow,
          label: lbl,
          fullName: fullName,
          hops: typeof hopHint === "number" ? hopHint : (live && typeof live.hopsAway === "number" ? live.hopsAway : 2),
          role: (live && live.role) || roleHint || "CLIENT",
          isOrigin: Boolean((live && live.isLocalActive) || (originId && idLow === originId)),
          isKing: isK,
          tracedTouch: false,
          bestSnr: (live && typeof live.snr === "number") ? live.snr : null,
          peers: new Set(),
          downstream: new Set(),
          parentRelay: null,
          routeCount: 0
        };
        nodesById.set(idLow, cur);
      } else {
        if (typeof hopHint === "number" && hopHint < cur.hops) cur.hops = hopHint;
        if (isK) cur.isKing = true;
        if (live && live.isLocalActive) cur.isOrigin = true;
      }
      return cur;
    }

    function addEdge(aRaw, bRaw, kind, snrVal) {
      var a = String(aRaw || "").toLowerCase();
      var b = String(bRaw || "").toLowerCase();
      if (!a || !b || a === b) return;
      var key = a < b ? (a + "|" + b) : (b + "|" + a);
      var ex = edgesByKey.get(key);
      if (!ex) {
        ex = { a: a, b: b, kind: kind, count: 1, bestSnr: typeof snrVal === "number" ? snrVal : null };
        edgesByKey.set(key, ex);
      } else {
        ex.count += 1;
        if (kind === "traced") ex.kind = "traced";
        if (typeof snrVal === "number" && (ex.bestSnr === null || snrVal > ex.bestSnr)) {
          ex.bestSnr = snrVal;
        }
      }
      var na = nodesById.get(a);
      var nb = nodesById.get(b);
      if (na && nb) {
        na.peers.add(b);
        nb.peers.add(a);
      }
    }

    // 1. Ingest confirmed traceroutes first (highest fidelity RF ground truth)
    (traces || []).forEach(function (tr) {
      var path = tr.path || [];
      var lbls = tr.path_labels || [];
      var snrs = tr.snrs || [];
      if (path.length < 2) return;
      if (!originId) originId = String(path[0]).toLowerCase();
      var destLow = String(path[path.length - 1]).toLowerCase();

      for (var i = 0; i < path.length; i++) {
        var nid = path[i];
        var nd = ensureGraphNode(
          nid,
          lbls[i],
          i === 0 ? 0 : i,
          i === 0 ? "ACTIVE" : (i < path.length - 1 ? "ROUTER" : "CLIENT")
        );
        if (!nd) continue;
        nd.tracedTouch = true;
        nd.routeCount += 1;
        if (i === 0) nd.isOrigin = true;
        if (i > 0 && snrs[i - 1] !== undefined && typeof snrs[i - 1] === "number") {
          if (nd.bestSnr === null || snrs[i - 1] > nd.bestSnr) nd.bestSnr = snrs[i - 1];
        }
        if (i > 0) {
          var prevLow = String(path[i - 1]).toLowerCase();
          if (!nd.parentRelay && prevLow !== originId) nd.parentRelay = prevLow;
          addEdge(path[i - 1], nid, "traced", snrs[i - 1]);
        }
        if (path.length >= 3 && i > 0 && i < path.length - 1 && nd.idLow !== originId && nd.idLow !== destLow) {
          nd.downstream.add(destLow);
        }
      }
    });

    // Promote KING status from traced multi-hop downstream count as well
    var multiHopTotal = (traces || []).filter(function (t) { return (t.path || []).length >= 3; }).length;
    nodesById.forEach(function (nd) {
      if (nd.downstream.size >= 2 || (multiHopTotal > 0 && nd.downstream.size >= 1 && (nd.downstream.size / multiHopTotal) >= 0.34)) {
        nd.isKing = true;
      }
    });

    // 2. Supplement with live connected radio mesh topology when in "hybrid" mode (or if no traces yet)
    if (state.spiderScope === "hybrid" && snap && Array.isArray(snap.nodes)) {
      if (originId && liveMap.has(originId)) {
        var origLive = liveMap.get(originId);
        ensureGraphNode(origLive.id, origLive.shortName, 0, "ACTIVE").isOrigin = true;
      }
      var liveCandidates = snap.nodes
        .filter(function (n) { return n && (n._live || n.isLocalActive || n.isKing); })
        .slice(0, 42);

      liveCandidates.forEach(function (ln) {
        var rt = liveRoutes ? liveRoutes.get(ln._id || ln.id) : null;
        var hopEst = ln.isLocalActive ? 0 : (rt && typeof rt.hops === "number" ? rt.hops + 1 : (typeof ln.hopsAway === "number" ? ln.hopsAway + 1 : 2));
        var gNode = ensureGraphNode(ln.id || ln._id, ln.shortName || ln.name, hopEst, ln.role);
        if (!gNode) return;
        if (ln.isLocalActive) {
          gNode.isOrigin = true;
          gNode.hops = 0;
          if (!originId) originId = gNode.idLow;
        }
        if (rt && Array.isArray(rt.pathIds) && rt.pathIds.length >= 2) {
          for (var p = 1; p < rt.pathIds.length; p++) {
            var pa = rt.pathIds[p - 1];
            var pb = rt.pathIds[p];
            ensureGraphNode(pa, null, p - 1, p === 1 ? "ACTIVE" : "ROUTER");
            var child = ensureGraphNode(pb, null, p, p < rt.pathIds.length - 1 ? "ROUTER" : "CLIENT");
            if (child && !child.parentRelay && String(pa).toLowerCase() !== originId) {
              child.parentRelay = String(pa).toLowerCase();
            }
            addEdge(pa, pb, rt.mode === "traced" ? "traced" : "assumed", ln.snr);
          }
        } else if (!gNode.isOrigin && originId) {
          addEdge(originId, gNode.idLow, "assumed", ln.snr);
        }
      });
    }

    var allNodes = Array.from(nodesById.values());
    var originNode = allNodes.find(function (n) { return n.isOrigin; }) || allNodes[0] || null;
    if (originNode) {
      originNode.isOrigin = true;
      originNode.hops = 0;
    }

    return {
      origin: originNode,
      nodes: allNodes,
      edges: Array.from(edgesByKey.values())
    };
  }

  function renderKpiStrip(traces, graph) {
    var kpiWrap = document.getElementById("mm-pt-kpis");
    if (!kpiWrap) return;

    var stats = state.data.stats || {};
    var totalTr = traces.length;
    var singleCnt = traces.filter(function (t) { return (t.kind || "single") !== "auto"; }).length;
    var autoCnt = totalTr - singleCnt;
    var kingsCnt = graph.nodes.filter(function (n) { return n.isKing && !n.isOrigin; }).length;
    var snrVals = [];
    traces.forEach(function (t) {
      (t.snrs || []).forEach(function (s) { if (typeof s === "number") snrVals.push(s); });
    });
    var avgSnr = snrVals.length
      ? (snrVals.reduce(function (a, b) { return a + b; }, 0) / snrVals.length).toFixed(1) + " dB"
      : "—";

    var connScore = state.connectedness && typeof state.connectedness.score === "number"
      ? state.connectedness.score
      : null;
    var connTier = (state.connectedness && state.connectedness.tier) || (graph.nodes.length >= 6 ? "Active Mesh" : "Warming");

    kpiWrap.innerHTML =
      '<div class="mm-pt-kpi">' +
        '<span class="mm-pt-kpi-k">\uD83D\uDCE1 Confirmed Traces</span>' +
        '<span class="mm-pt-kpi-v" style="color:#38bdf8;">' + totalTr + '</span>' +
        '<span class="mm-pt-kpi-s">' + singleCnt + ' single \u00B7 ' + autoCnt + ' sweep</span>' +
      '</div>' +
      '<div class="mm-pt-kpi">' +
        '<span class="mm-pt-kpi-k">\uD83D\uDD78\uFE0F Web Nodes</span>' +
        '<span class="mm-pt-kpi-v" style="color:#34d399;">' + graph.nodes.length + '</span>' +
        '<span class="mm-pt-kpi-s">' + graph.edges.length + ' RF web links</span>' +
      '</div>' +
      '<div class="mm-pt-kpi">' +
        '<span class="mm-pt-kpi-k">\uD83D\uDC51 KING Relays</span>' +
        '<span class="mm-pt-kpi-v" style="color:#fbbf24;">' + kingsCnt + '</span>' +
        '<span class="mm-pt-kpi-s">Avg Hop SNR: ' + avgSnr + '</span>' +
      '</div>' +
      '<div class="mm-pt-kpi">' +
        '<span class="mm-pt-kpi-k">\uD83D\uDCF6 Connectedness</span>' +
        '<span class="mm-pt-kpi-v" style="color:' + (connScore !== null ? scoreColor(connScore) : '#a78bfa') + ';">' + (connScore !== null ? (connScore + '/100') : ((stats.completed_sweeps || 0) + ' Sweeps')) + '</span>' +
        '<span class="mm-pt-kpi-s">' + escHtml(connTier) + '</span>' +
      '</div>';
  }

  /**
   * Native-pixel full-size Traceroute Timeline SVG (collision-free 2D label layout + zoom & spaced sequence view).
   */
  function renderTimelineSvg(traces, sweeps) {
    var wrap = document.getElementById("mm-pt-chart-wrap");
    if (!wrap) return;

    var hdrHtml =
      '<div class="mm-pt-sec-hdr">' +
        '<div class="mm-pt-sec-title">\u23F1\uFE0F Traceroute Hop Timeline</div>' +
        '<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">' +
          '<button type="button" class="mm-pt-mini-pill' + (!state.timelineEven && state.timelineZoom === 1 ? ' active' : '') + '" data-tlz="1">Fit</button>' +
          '<button type="button" class="mm-pt-mini-pill' + (!state.timelineEven && state.timelineZoom === 2 ? ' active' : '') + '" data-tlz="2">2\u00D7</button>' +
          '<button type="button" class="mm-pt-mini-pill' + (!state.timelineEven && state.timelineZoom === 4 ? ' active' : '') + '" data-tlz="4">4\u00D7</button>' +
          '<button type="button" class="mm-pt-mini-pill' + (state.timelineEven ? ' active' : '') + '" data-tleven="1" title="Space traces evenly in chronological sequence">Spaced</button>' +
        '</div>' +
      '</div>' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;color:#94a3b8;">' +
        '<span>Tap any point to inspect route hops &amp; SNR</span>' +
        '<span style="display:flex;gap:9px;flex-wrap:wrap;">' +
          '<span><i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#10b981;margin-right:4px;"></i>Direct</span>' +
          '<span><i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#22d3ee;margin-right:4px;"></i>1 Hop</span>' +
          '<span><i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#60a5fa;margin-right:4px;"></i>2 Hops</span>' +
          '<span><i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#fbbf24;margin-right:4px;"></i>3+ Hops</span>' +
        '</span>' +
      '</div>';

    if (!traces.length) {
      wrap.innerHTML = hdrHtml +
        '<div style="padding:28px 14px;text-align:center;color:#94a3b8;font-size:12.5px;background:#050913;border-radius:8px;border:1px dashed #1e293b;">' +
          'No confirmed traceroutes recorded for this filter yet. Run <b>Auto-Trace</b> or tap a node on the map and press <b>Traceroute</b>.' +
        '</div>';
      bindZoomBtns(wrap);
      return;
    }

    var chron = traces.slice().sort(function (a, b) {
      return ((a.ts || 0) - (b.ts || 0)) || String(a.id || "").localeCompare(String(b.id || ""));
    });
    var idxById = {};
    chron.forEach(function (t, idx) { idxById[t.id] = idx; });

    var rawMinTs = chron[0].ts || 0;
    var rawMaxTs = chron[chron.length - 1].ts || 0;
    var minTs = rawMinTs;
    var maxTs = rawMaxTs;
    if (maxTs - minTs < 60) { minTs -= 60; maxTs += 60; }
    else { var padTsec = (maxTs - minTs) * 0.06; minTs -= padTsec; maxTs += padTsec; }
    var span = Math.max(1, maxTs - minTs);

    var candidateSweeps = [];
    if (state.tab !== "single") {
      (sweeps || []).forEach(function (sw) {
        if (state.tab === "sweeps" && state.selectedSweepId && sw.id !== state.selectedSweepId) return;
        var sStart = sw.started_at || sw.startedAt || 0;
        var sEnd = sw.ended_at || sw.endedAt || 0;
        if (state.timelineEven) {
          var firstIdx = -1, lastIdx = -1;
          for (var ci = 0; ci < chron.length; ci++) {
            var ct = chron[ci];
            if (ct.sweep_id === sw.id || ((ct.kind || "single") === "auto" && ct.ts >= sStart && ct.ts <= sEnd)) {
              if (firstIdx === -1) firstIdx = ci;
              lastIdx = ci;
            }
          }
          if (firstIdx === -1) return;
          candidateSweeps.push({ sw: sw, firstIdx: firstIdx, lastIdx: lastIdx, sStart: sStart, sEnd: sEnd });
        } else {
          if (sEnd < minTs || sStart > maxTs) return;
          candidateSweeps.push({ sw: sw, firstIdx: -1, lastIdx: -1, sStart: sStart, sEnd: sEnd });
        }
      });
    }

    var hasSweeps = candidateSweeps.length > 0;
    var baseW = Math.max(290, (wrap.clientWidth || Math.min(window.innerWidth - 36, 940)) - 26);
    var W = state.timelineEven
      ? Math.round(Math.max(baseW, chron.length * 48 + 84) * Math.max(1, state.timelineZoom > 1 ? state.timelineZoom * 0.65 : 1))
      : Math.round(Math.max(baseW, Math.min(chron.length * 26, baseW * 1.35)) * state.timelineZoom);
    var H = hasSweeps ? 256 : 238;
    var padL = 58, padR = 24, padT = hasSweeps ? 42 : 26, padB = 36;
    var plotW = Math.max(120, W - padL - padR);
    var plotH = H - padT - padB;

    function xOfTs(ts) { return padL + (((ts || 0) - minTs) / span) * plotW; }
    function xOfIdx(idx) {
      if (chron.length <= 1) return padL + plotW / 2;
      var innerPad = Math.min(22, plotW * 0.08);
      return padL + innerPad + (idx / (chron.length - 1)) * Math.max(40, plotW - innerPad * 2);
    }
    function xOfTrace(t) {
      return state.timelineEven ? xOfIdx(idxById[t.id] || 0) : xOfTs(t.ts);
    }
    function yOf(hops) {
      var clamped = Math.min(4, Math.max(0, Number(hops || 0)));
      return padT + plotH - (clamped / 4) * plotH;
    }

    var occupiedBoxes = [
      // Reserve left Y-axis label column so node/sweep/tick labels never touch "0 Hop".."4+ Hops"
      { x1: 0, y1: 0, x2: padL - 2, y2: H }
    ];

    var sweepRectsSvg = [];
    var sweepLabelsSvg = [];
    if (hasSweeps) {
      var swBands = candidateSweeps.map(function (item) {
        var sw = item.sw;
        var sx1, sx2;
        if (state.timelineEven) {
          sx1 = Math.max(padL, xOfIdx(item.firstIdx) - 14);
          sx2 = Math.min(W - padR, Math.max(sx1 + 20, xOfIdx(item.lastIdx) + 14));
        } else {
          sx1 = Math.max(padL, xOfTs(item.sStart));
          sx2 = Math.min(W - padR, Math.max(sx1 + 14, xOfTs(item.sEnd)));
        }
        var okCnt = sw.success_count != null ? sw.success_count : (sw.tracedOk || 0);
        return {
          sw: sw,
          sx1: sx1,
          sx2: sx2,
          cx: (sx1 + sx2) / 2,
          okCnt: okCnt,
          isSelSw: state.selectedSweepId === sw.id
        };
      }).sort(function (a, b) { return a.cx - b.cx; });

      swBands.forEach(function (b) {
        sweepRectsSvg.push(
          '<rect data-swid="' + escHtml(b.sw.id) + '" x="' + b.sx1.toFixed(1) + '" y="' + (padT - 6) + '" width="' + (b.sx2 - b.sx1).toFixed(1) + '" height="' + (plotH + 10) + '" rx="5" fill="' + (b.isSelSw ? 'rgba(192,132,252,0.24)' : 'rgba(168,85,247,0.12)') + '" stroke="rgba(192,132,252,0.4)" stroke-dasharray="4,3" style="cursor:pointer;" />'
        );
      });

      // Merge horizontally colliding sweep headers into clean non-overlapping badges
      var clusters = [];
      swBands.forEach(function (b) {
        var singleTxt = "Sweep (" + b.okCnt + ")";
        var singleHalfW = estSvgTextWidth(singleTxt, 10.5) / 2;
        var prev = clusters.length ? clusters[clusters.length - 1] : null;
        if (prev && (b.cx - singleHalfW) < (prev.cx + prev.halfW + 10)) {
          prev.items.push(b);
          prev.minX = Math.min(prev.minX, b.sx1);
          prev.maxX = Math.max(prev.maxX, b.sx2);
          prev.totalOk += b.okCnt;
          if (b.isSelSw) prev.selBand = b;
          prev.txt = prev.selBand
            ? ("Sweep (" + prev.selBand.okCnt + ")")
            : (prev.items.length + " Sweeps (" + prev.totalOk + ")");
          prev.halfW = estSvgTextWidth(prev.txt, 10.5) / 2;
          prev.cx = prev.selBand ? prev.selBand.cx : ((prev.minX + prev.maxX) / 2);
        } else {
          clusters.push({
            items: [b],
            minX: b.sx1,
            maxX: b.sx2,
            totalOk: b.okCnt,
            selBand: b.isSelSw ? b : null,
            txt: singleTxt,
            halfW: singleHalfW,
            cx: b.cx
          });
        }
      });

      clusters.forEach(function (cl) {
        var lx = Math.max(padL + cl.halfW + 2, Math.min(W - 6 - cl.halfW, cl.cx));
        var sBox = { x1: lx - cl.halfW - 2, y1: 3, x2: lx + cl.halfW + 2, y2: 21 };
        var collides = occupiedBoxes.some(function (ob) { return boxesOverlap(sBox, ob, 3); });
        if (!collides) {
          occupiedBoxes.push(sBox);
          sweepLabelsSvg.push(
            '<text x="' + lx.toFixed(1) + '" y="16" fill="' + (cl.selBand ? '#f0abfc' : '#d8b4fe') + '" font-size="10.5" font-weight="700" text-anchor="middle" stroke="#050913" stroke-width="3" stroke-linejoin="round" style="paint-order:stroke fill;pointer-events:none;">' + escHtml(cl.txt) + '</text>'
          );
        }
      });
    }

    var gridSvg = [];
    var yLabels = ["0 Hop", "1 Hop", "2 Hops", "3 Hops", "4+ Hops"];
    for (var h = 0; h <= 4; h++) {
      var yy = yOf(h).toFixed(1);
      gridSvg.push('<line x1="' + padL + '" y1="' + yy + '" x2="' + (W - padR) + '" y2="' + yy + '" stroke="#162238" stroke-width="1" />');
      gridSvg.push('<text x="' + (padL - 8) + '" y="' + (Number(yy) + 4) + '" fill="#94a3b8" font-size="11" font-weight="600" text-anchor="end">' + yLabels[h] + '</text>');
    }

    // Width-aware, edge-clamped X-axis ticks (guaranteed zero overlap at any screen width or span)
    var sampleTickW = Math.max(
      estSvgTextWidth(fmtAxisTime(rawMinTs || minTs, span), 10.5),
      estSvgTextWidth(fmtAxisTime(rawMaxTs || maxTs, span), 10.5)
    );
    var minTickGap = Math.max(66, sampleTickW + 20);
    var tickCount = Math.max(1, Math.min(7, Math.floor(plotW / minTickGap)));
    var axisSvg = [];

    if (state.timelineEven) {
      var stepIdx = chron.length <= 1 ? 1 : Math.max(1, Math.round((chron.length - 1) / tickCount));
      var tickIndices = [];
      for (var ei = 0; ei < chron.length; ei += stepIdx) tickIndices.push(ei);
      if (tickIndices[tickIndices.length - 1] !== chron.length - 1) tickIndices.push(chron.length - 1);
      tickIndices.forEach(function (cIdx) {
        var xxNum = xOfIdx(cIdx);
        var lblTxt = fmtAxisTime(chron[cIdx].ts || 0, Math.max(60, rawMaxTs - rawMinTs));
        var halfTw = estSvgTextWidth(lblTxt, 10.5) / 2;
        var lx = Math.max(padL + halfTw, Math.min(W - 6 - halfTw, xxNum));
        var tBox = { x1: lx - halfTw, y1: H - 21, x2: lx + halfTw, y2: H - 3 };
        axisSvg.push('<line x1="' + xxNum.toFixed(1) + '" y1="' + (padT + plotH) + '" x2="' + xxNum.toFixed(1) + '" y2="' + (padT + plotH + 5) + '" stroke="#334155" />');
        if (!occupiedBoxes.some(function (ob) { return boxesOverlap(tBox, ob, 6); })) {
          occupiedBoxes.push(tBox);
          axisSvg.push('<text x="' + lx.toFixed(1) + '" y="' + (H - 9) + '" fill="#94a3b8" font-size="10.5" text-anchor="middle">' + escHtml(lblTxt) + '</text>');
        }
      });
    } else {
      for (var ti = 0; ti <= tickCount; ti++) {
        var tVal = minTs + (span * ti) / tickCount;
        var xxNum2 = xOfTs(tVal);
        var lblTxt2 = fmtAxisTime(tVal, span);
        var halfTw2 = estSvgTextWidth(lblTxt2, 10.5) / 2;
        var lx2 = Math.max(padL + halfTw2, Math.min(W - 6 - halfTw2, xxNum2));
        var tBox2 = { x1: lx2 - halfTw2, y1: H - 21, x2: lx2 + halfTw2, y2: H - 3 };
        axisSvg.push('<line x1="' + xxNum2.toFixed(1) + '" y1="' + (padT + plotH) + '" x2="' + xxNum2.toFixed(1) + '" y2="' + (padT + plotH + 5) + '" stroke="#334155" />');
        if (!occupiedBoxes.some(function (ob) { return boxesOverlap(tBox2, ob, 6); })) {
          occupiedBoxes.push(tBox2);
          axisSvg.push('<text x="' + lx2.toFixed(1) + '" y="' + (H - 9) + '" fill="#94a3b8" font-size="10.5" text-anchor="middle">' + escHtml(lblTxt2) + '</text>');
        }
      }
    }

    var selTrace = chron.find(function (t) { return t.id === state.selectedTraceId; }) || null;
    var focusDest = selTrace ? (selTrace.dest || selTrace.destId) : null;
    var polySvg = [];
    if (focusDest) {
      var sameDest = chron.filter(function (t) { return (t.dest || t.destId) === focusDest; });
      if (sameDest.length >= 2) {
        var ptsStr = sameDest.map(function (t) { return xOfTrace(t).toFixed(1) + "," + yOf(t.hops).toFixed(1); }).join(" ");
        polySvg.push('<polyline points="' + ptsStr + '" fill="none" stroke="#38bdf8" stroke-width="2.2" stroke-dasharray="5,3" opacity="0.85" />');
      }
    }

    // Build point descriptors (oldest -> newest)
    var pts = chron.map(function (t, cIdx) {
      var cx = xOfTrace(t);
      var cy = yOf(t.hops);
      var isSel = Boolean(selTrace && selTrace.id === t.id);
      var isMapped = state.activeMapKey === t.id;
      var isFocus = Boolean(focusDest && (t.dest || t.destId) === focusDest);
      var r = isSel ? 8.8 : 6.8;
      var lbl = resolveLabel(t.dest || t.destId, t.dest_short || (t.path_labels && t.path_labels[t.path_labels.length - 1]));
      return {
        t: t,
        cIdx: cIdx,
        cx: cx,
        cy: cy,
        r: r,
        col: hopColor(t.hops),
        lbl: lbl,
        isSel: isSel,
        isMapped: isMapped,
        isFocus: isFocus
      };
    });

    var dotBoxes = pts.map(function (p) {
      return {
        id: p.t.id,
        x1: p.cx - p.r - 1.5,
        y1: p.cy - p.r - 1.5,
        x2: p.cx + p.r + 1.5,
        y2: p.cy + p.r + 1.5
      };
    });

    // Draw markers in clean z-order so selected/mapped markers sit visibly above dense clusters
    var drawOrder = pts.slice().sort(function (a, b) {
      var pa = a.isSel ? 3 : (a.isMapped ? 2 : (a.isFocus ? 1 : 0));
      var pb = b.isSel ? 3 : (b.isMapped ? 2 : (b.isFocus ? 1 : 0));
      return (pa - pb) || (a.cIdx - b.cIdx);
    });

    var markersSvg = [];
    var hitsSvg = [];
    drawOrder.forEach(function (p) {
      if (p.isSel || p.isMapped) {
        markersSvg.push('<circle cx="' + p.cx.toFixed(1) + '" cy="' + p.cy.toFixed(1) + '" r="14" fill="rgba(56,189,248,0.16)" stroke="' + (p.isMapped ? '#e879f9' : '#f8fafc') + '" stroke-width="2" />');
      }
      if ((p.t.kind || "single") === "auto") {
        var d = p.r * 1.18;
        var poly = [
          p.cx.toFixed(1) + "," + (p.cy - d).toFixed(1),
          (p.cx + d).toFixed(1) + "," + p.cy.toFixed(1),
          p.cx.toFixed(1) + "," + (p.cy + d).toFixed(1),
          (p.cx - d).toFixed(1) + "," + p.cy.toFixed(1)
        ].join(" ");
        markersSvg.push('<polygon points="' + poly + '" fill="' + p.col + '" stroke="#08101f" stroke-width="1.8" />');
      } else {
        markersSvg.push('<circle cx="' + p.cx.toFixed(1) + '" cy="' + p.cy.toFixed(1) + '" r="' + p.r + '" fill="' + p.col + '" stroke="#08101f" stroke-width="1.8" />');
      }
      hitsSvg.push('<circle data-trid="' + escHtml(p.t.id) + '" cx="' + p.cx.toFixed(1) + '" cy="' + p.cy.toFixed(1) + '" r="13" fill="transparent" style="cursor:pointer;" />');
    });

    // Solve 2D non-overlapping node label placement (priority: selected > mapped > focusDest > newest)
    var labelPriority = pts.slice().sort(function (a, b) {
      var pa = a.isSel ? 4 : (a.isMapped ? 3 : (a.isFocus ? 2 : 1));
      var pb = b.isSel ? 4 : (b.isMapped ? 3 : (b.isFocus ? 2 : 1));
      return (pb - pa) || (b.cIdx - a.cIdx);
    });

    var labelsSvg = [];
    var selLabelTopSvg = [];
    labelPriority.forEach(function (p) {
      if (!p.lbl) return;
      var fontPx = p.isSel ? 11 : 10.5;
      var lblW = estSvgTextWidth(p.lbl, fontPx);
      var halfW = lblW / 2;
      var clampedX = Math.max(padL + 3 + halfW, Math.min(W - 6 - halfW, p.cx));
      var lx = Math.abs(clampedX - p.cx) <= 24 ? clampedX : p.cx;
      if (lx - halfW < padL - 1 || lx + halfW > W - 2) return;

      var aboveBaseY = p.cy - p.r - 6;
      var belowBaseY = p.cy + p.r + 12.5;
      var candidates = (Number(p.t.hops || 0) >= 4 && hasSweeps)
        ? [aboveBaseY, belowBaseY]
        : (Number(p.t.hops || 0) <= 0 ? [aboveBaseY] : [aboveBaseY, belowBaseY]);

      var chosen = null;
      for (var ci = 0; ci < candidates.length; ci++) {
        var by = candidates[ci];
        var box = { x1: lx - halfW, y1: by - fontPx, x2: lx + halfW, y2: by + 2.5 };
        if (box.y1 < 3 || box.y2 > (padT + plotH + 4)) continue;
        var hitsText = occupiedBoxes.some(function (ob) { return boxesOverlap(box, ob, 3); });
        if (hitsText) continue;
        var hitsDot = dotBoxes.some(function (db) {
          return db.id !== p.t.id && boxesOverlap(box, db, 1.5);
        });
        if (hitsDot) continue;
        chosen = { lx: lx, by: by, box: box };
        break;
      }

      if (chosen) {
        occupiedBoxes.push(chosen.box);
        var txtSvg = '<text x="' + chosen.lx.toFixed(1) + '" y="' + chosen.by.toFixed(1) + '" fill="' + (p.isSel ? '#38bdf8' : (p.isMapped ? '#f0abfc' : '#e2e8f0')) + '" font-size="' + fontPx + '" font-weight="' + (p.isSel ? '800' : '700') + '" text-anchor="middle" stroke="#050913" stroke-width="3.2" stroke-linejoin="round" style="paint-order:stroke fill;pointer-events:none;">' + escHtml(p.lbl) + '</text>';
        if (p.isSel) selLabelTopSvg.push(txtSvg);
        else labelsSvg.push(txtSvg);
      } else if (p.isSel) {
        // Guaranteed pill badge for the actively selected point even inside an ultra-dense cluster
        var preferBelow = hasSweeps && Number(p.t.hops || 0) >= 4;
        var fallbackBy = (!preferBelow && (aboveBaseY - fontPx >= 3)) ? aboveBaseY : belowBaseY;
        var pillBox = { x1: lx - halfW - 4, y1: fallbackBy - fontPx - 2, x2: lx + halfW + 4, y2: fallbackBy + 4 };
        occupiedBoxes.push(pillBox);
        selLabelTopSvg.push(
          '<rect x="' + pillBox.x1.toFixed(1) + '" y="' + pillBox.y1.toFixed(1) + '" width="' + (pillBox.x2 - pillBox.x1).toFixed(1) + '" height="' + (pillBox.y2 - pillBox.y1).toFixed(1) + '" rx="4" fill="rgba(8,15,30,0.95)" stroke="#38bdf8" stroke-width="1" style="pointer-events:none;" />' +
          '<text x="' + lx.toFixed(1) + '" y="' + fallbackBy.toFixed(1) + '" fill="#7dd3fc" font-size="11" font-weight="800" text-anchor="middle" style="pointer-events:none;">' + escHtml(p.lbl) + '</text>'
        );
      }
    });

    var svg = [];
    svg.push('<div class="mm-pt-scroll-x"><svg id="mm-pt-svg" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" style="display:block;">');
    svg.push(sweepRectsSvg.join(""));
    svg.push(gridSvg.join(""));
    svg.push(axisSvg.join(""));
    svg.push(polySvg.join(""));
    svg.push(markersSvg.join(""));
    svg.push(sweepLabelsSvg.join(""));
    svg.push(labelsSvg.join(""));
    svg.push(selLabelTopSvg.join(""));
    svg.push(hitsSvg.join(""));
    svg.push("</svg></div>");

    wrap.innerHTML = hdrHtml + svg.join("");
    bindZoomBtns(wrap);

    var byId = {};
    chron.forEach(function (t) { byId[t.id] = t; });
    var dotEls = wrap.querySelectorAll("[data-trid]");
    for (var k = 0; k < dotEls.length; k++) {
      dotEls[k].onclick = function () {
        var clickedId = this.getAttribute("data-trid");
        state.selectedTraceId = (state.selectedTraceId === clickedId) ? null : clickedId;
        var tr = byId[clickedId];
        if (tr && tr.path && tr.path.length) {
          state.selectedSpiderNode = String(tr.path[tr.path.length - 1]).toLowerCase();
        }
        renderModalContent();
      };
    }

    var swRects = wrap.querySelectorAll("[data-swid]");
    for (var s = 0; s < swRects.length; s++) {
      swRects[s].onclick = function () {
        var swid = this.getAttribute("data-swid");
        state.selectedSweepId = (state.selectedSweepId === swid) ? null : swid;
        state.tab = "sweeps";
        var tabBtns = document.querySelectorAll("#mm-pt-tabs [data-tab]");
        tabBtns.forEach(function (b) { b.classList.toggle("active", b.getAttribute("data-tab") === "sweeps"); });
        renderModalContent();
      };
    }
  }

  function bindZoomBtns(wrap) {
    wrap.querySelectorAll("[data-tlz]").forEach(function (btn) {
      btn.onclick = function () {
        state.timelineEven = false;
        state.timelineZoom = Number(btn.getAttribute("data-tlz") || 1);
        renderModalContent();
      };
    });
    wrap.querySelectorAll("[data-tleven]").forEach(function (btn) {
      btn.onclick = function () {
        state.timelineEven = !state.timelineEven;
        renderModalContent();
      };
    });
  }

  var SPIDER_S = 500;
  var SPIDER_MIN_Z = 0.55;
  var SPIDER_MAX_Z = 6.5;

  function clampSpiderView() {
    var z = Number(state.spiderZoom || 1);
    if (!isFinite(z)) z = 1;
    z = Math.max(SPIDER_MIN_Z, Math.min(SPIDER_MAX_Z, z));
    state.spiderZoom = z;
    var maxOff = 235 * z + 170;
    var cxScreen = (state.spiderPanX || 0) + 250 * z;
    var cyScreen = (state.spiderPanY || 0) + 250 * z;
    cxScreen = Math.max(250 - maxOff, Math.min(250 + maxOff, cxScreen));
    cyScreen = Math.max(250 - maxOff, Math.min(250 + maxOff, cyScreen));
    state.spiderPanX = cxScreen - 250 * z;
    state.spiderPanY = cyScreen - 250 * z;
  }

  function applySpiderTransform() {
    clampSpiderView();
    var svgEl = document.getElementById("mm-sp-svg");
    var worldG = document.getElementById("mm-sp-world");
    if (!svgEl || !worldG) return;

    var z = state.spiderZoom;
    var tx = state.spiderPanX;
    var ty = state.spiderPanY;
    worldG.setAttribute("transform", "translate(" + tx.toFixed(2) + "," + ty.toFixed(2) + ") scale(" + z.toFixed(4) + ")");
    svgEl.setAttribute("data-zoomed-labels", z >= 1.35 ? "1" : "0");

    var nodeComp = z > 1 ? Math.pow(z, -0.58) : 1;
    var nodeCompStr = nodeComp.toFixed(4);
    var nds = svgEl.__spNodes || (svgEl.__spNodes = Array.from(worldG.querySelectorAll(".mm-sp-nd")));
    for (var i = 0; i < nds.length; i++) {
      var el = nds[i];
      var nx = el.__nx != null ? el.__nx : (el.__nx = el.getAttribute("data-nx") || "0");
      var ny = el.__ny != null ? el.__ny : (el.__ny = el.getAttribute("data-ny") || "0");
      el.setAttribute("transform", "translate(" + nx + "," + ny + ") scale(" + nodeCompStr + ")");
    }

    var ringComp = z > 1 ? Math.pow(z, -0.72) : 1;
    var ringCompStr = ringComp.toFixed(4);
    var rls = svgEl.__spRingLbls || (svgEl.__spRingLbls = Array.from(worldG.querySelectorAll(".mm-sp-ring-lbl")));
    for (var j = 0; j < rls.length; j++) {
      var rl = rls[j];
      var rx = rl.__rx != null ? rl.__rx : (rl.__rx = rl.getAttribute("data-rx") || "0");
      var ry = rl.__ry != null ? rl.__ry : (rl.__ry = rl.getAttribute("data-ry") || "0");
      rl.setAttribute("transform", "translate(" + rx + "," + ry + ") scale(" + ringCompStr + ")");
    }

    var zLbl = document.getElementById("mm-sp-zoom-lbl");
    if (zLbl) {
      var isDefault = Math.abs(z - 1) < 0.04 && Math.hypot(tx, ty) < 5;
      zLbl.textContent = isDefault ? "1.0\u00D7 \u00B7 Pinch to zoom \u00B7 Drag to pan" : (z.toFixed(1) + "\u00D7");
    }
  }

  function zoomSpiderAround(targetZ, focalSvgX, focalSvgY) {
    var oldZ = state.spiderZoom || 1;
    var newZ = Math.max(SPIDER_MIN_Z, Math.min(SPIDER_MAX_Z, targetZ));
    var wx = (focalSvgX - state.spiderPanX) / oldZ;
    var wy = (focalSvgY - state.spiderPanY) / oldZ;
    state.spiderZoom = newZ;
    state.spiderPanX = focalSvgX - wx * newZ;
    state.spiderPanY = focalSvgY - wy * newZ;
    applySpiderTransform();
  }

  function focusSpiderWorldPoint(wx, wy, targetZ) {
    var newZ = Math.max(SPIDER_MIN_Z, Math.min(SPIDER_MAX_Z, targetZ));
    state.spiderZoom = newZ;
    state.spiderPanX = 250 - wx * newZ;
    state.spiderPanY = 250 - wy * newZ;
    applySpiderTransform();
  }

  function clientToSpiderSvg(svgEl, clientX, clientY) {
    var rect = svgEl.getBoundingClientRect();
    var minDim = Math.max(1, Math.min(rect.width, rect.height));
    var pxToSvg = SPIDER_S / minDim;
    return {
      x: 250 + (clientX - (rect.left + rect.width / 2)) * pxToSvg,
      y: 250 + (clientY - (rect.top + rect.height / 2)) * pxToSvg,
      pxToSvg: pxToSvg
    };
  }

  function buildSpiderHudHtml() {
    return (
      '<div class="mm-sp-hud-tl"><span id="mm-sp-zoom-lbl">1.0\u00D7 \u00B7 Pinch to zoom \u00B7 Drag to pan</span></div>' +
      '<div class="mm-sp-hud-tr">' +
        '<button type="button" class="mm-sp-ctl-btn" id="mm-sp-zin" title="Zoom In">+</button>' +
        '<button type="button" class="mm-sp-ctl-btn" id="mm-sp-zout" title="Zoom Out">\u2212</button>' +
        '<button type="button" class="mm-sp-ctl-btn fit" id="mm-sp-zfit" title="Reset Zoom &amp; Center">Fit</button>' +
        '<button type="button" class="mm-sp-ctl-btn" id="mm-sp-zexp" title="Expand / Compact Spiderweb Viewport">' + (state.spiderExpanded ? '\u2715' : '\u26F6') + '</button>' +
      '</div>'
    );
  }

  /**
   * Interactive Spiderweb Graph for Node Connectedness (below the Traceroute Timeline!).
   * Supports both:
   *  - "web": Concentric Radial Mesh Topology Spiderweb (Origin center -> 1-Hop / KING ring -> 2-Hop ring -> 3+ Hop ring)
   *  - "radar": 5-Axis Mesh Connectedness Spider/Radar Chart
   */
  function renderSpiderwebSection(traces, graph) {
    var wrap = document.getElementById("mm-pt-spider-wrap");
    if (!wrap) return;

    var hdr =
      '<div class="mm-pt-sec-hdr">' +
        '<div class="mm-pt-sec-title">\uD83D\uDD78\uFE0F Node Connectedness Spiderweb</div>' +
        '<div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;">' +
          '<button type="button" class="mm-pt-mini-pill' + (state.spiderMode === 'web' ? ' active' : '') + '" data-spm="web">\uD83D\uDD78\uFE0F Node Web</button>' +
          '<button type="button" class="mm-pt-mini-pill' + (state.spiderMode === 'radar' ? ' active' : '') + '" data-spm="radar">\uD83D\uDCD0 5-Axis Radar</button>' +
          (state.spiderMode === 'web'
            ? ('<button type="button" class="mm-pt-mini-pill' + (state.spiderScope === 'hybrid' ? ' active' : '') + '" data-sps="hybrid">Live + Traced</button>' +
               '<button type="button" class="mm-pt-mini-pill' + (state.spiderScope === 'traced' ? ' active' : '') + '" data-sps="traced">Traced Only</button>')
            : '') +
        '</div>' +
      '</div>';

    if (state.spiderMode === "radar") {
      wrap.innerHTML = hdr + buildRadarSvgHtml(traces, graph);
      bindSpiderControls(wrap, graph);
      applySpiderTransform();
      return;
    }

    if (!graph.nodes.length) {
      wrap.innerHTML = hdr +
        '<div style="padding:26px 14px;text-align:center;color:#94a3b8;font-size:12.5px;background:#050913;border-radius:8px;border:1px dashed #1e293b;">' +
          'Connect a radio or run a traceroute to populate the Node Connectedness Spiderweb.' +
        '</div>';
      bindSpiderControls(wrap, graph);
      return;
    }

    var S = SPIDER_S;
    var cx = S / 2;
    var cy = S / 2;
    var maxR = (S / 2) - 38;
    var rRing1 = maxR * 0.36;
    var rRing2 = maxR * 0.68;
    var rRing3 = maxR * 0.96;

    var origin = graph.origin;
    var ring1 = [], ring2 = [], ring3 = [];
    graph.nodes.forEach(function (n) {
      if (origin && n.idLow === origin.idLow) return;
      if (n.hops <= 1) ring1.push(n);
      else if (n.hops === 2) ring2.push(n);
      else ring3.push(n);
    });

    // Sort Ring 1 so KING relays sit evenly spaced around the inner web
    ring1.sort(function (a, b) {
      if (a.isKing !== b.isKing) return a.isKing ? -1 : 1;
      return b.peers.size - a.peers.size;
    });

    var posMap = new Map();
    var angleMap = new Map();
    if (origin) {
      posMap.set(origin.idLow, { x: cx, y: cy });
      angleMap.set(origin.idLow, 0);
    }

    function placeRing(arr, radius, phaseOffset) {
      if (!arr.length) return;
      // Group outer-ring nodes near their parent relay's angle so multi-hop filaments fan out cleanly!
      arr.sort(function (a, b) {
        var pa = (a.parentRelay && angleMap.has(a.parentRelay)) ? angleMap.get(a.parentRelay) : 99;
        var pb = (b.parentRelay && angleMap.has(b.parentRelay)) ? angleMap.get(b.parentRelay) : 99;
        if (pa !== pb) return pa - pb;
        return (b.peers.size - a.peers.size) || a.label.localeCompare(b.label);
      });
      var stagger = arr.length >= 14 ? 6.5 : 0;
      for (var i = 0; i < arr.length; i++) {
        var ang = phaseOffset + (i / arr.length) * Math.PI * 2 - Math.PI / 2;
        var rEff = radius + (stagger ? (i % 2 === 0 ? -stagger : stagger) : 0);
        angleMap.set(arr[i].idLow, ang);
        posMap.set(arr[i].idLow, {
          x: cx + Math.cos(ang) * rEff,
          y: cy + Math.sin(ang) * rEff
        });
      }
    }

    placeRing(ring1, rRing1, 0);
    placeRing(ring2, rRing2, Math.PI / Math.max(6, ring2.length || 6));
    placeRing(ring3, rRing3, Math.PI / Math.max(8, ring3.length || 8));
    state.spiderPosMap = posMap;

    var selId = state.selectedSpiderNode;
    if (selId && !posMap.has(selId)) selId = null;
    var selNodeObj = selId ? graph.nodes.find(function (n) { return n.idLow === selId; }) : (origin || null);

    var svg = [];
    svg.push('<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;color:#94a3b8;">');
    svg.push('<span>Center = Active Radio \u00B7 Rings = 1 / 2 / 3+ Hops \u00B7 Pinch/drag to explore</span>');
    svg.push('<span style="display:flex;gap:8px;flex-wrap:wrap;">' +
      '<span><i style="display:inline-block;width:10px;height:2.5px;background:#e879f9;vertical-align:middle;margin-right:4px;"></i>Traced RF</span>' +
      '<span><i style="display:inline-block;width:10px;border-top:2px dashed #60a5fa;vertical-align:middle;margin-right:4px;"></i>Assumed</span>' +
      '<span>\uD83D\uDC51 KING</span>' +
      '</span></div>');

    svg.push('<div id="mm-sp-viewport" class="mm-sp-viewport' + (state.spiderExpanded ? ' expanded' : '') + '">');
    svg.push(buildSpiderHudHtml());
    svg.push('<svg id="mm-sp-svg" viewBox="0 0 ' + S + ' ' + S + '" preserveAspectRatio="xMidYMid meet" style="width:100%;height:100%;display:block;touch-action:none;">');
    svg.push('<g id="mm-sp-world">');

    // 1. Spiderweb radial silk spokes (12 spokes like a real cobweb)
    var spokes = 12;
    for (var sp = 0; sp < spokes; sp++) {
      var sang = (sp / spokes) * Math.PI * 2;
      svg.push('<line vector-effect="non-scaling-stroke" x1="' + cx.toFixed(1) + '" y1="' + cy.toFixed(1) + '" x2="' + (cx + Math.cos(sang) * rRing3).toFixed(1) + '" y2="' + (cy + Math.sin(sang) * rRing3).toFixed(1) + '" stroke="rgba(51,65,85,0.36)" stroke-width="1" />');
    }

    // 2. Concentric polygonal spiderweb silk rings (1-Hop, 2-Hop, 3+ Hop)
    [
      { r: rRing1, lbl: "1-Hop", col: "rgba(34,211,238,0.26)" },
      { r: rRing2, lbl: "2-Hop", col: "rgba(96,165,250,0.22)" },
      { r: rRing3, lbl: "3+ Hop", col: "rgba(167,139,250,0.20)" }
    ].forEach(function (rg) {
      var webPts = [];
      for (var w = 0; w < spokes; w++) {
        var wa = (w / spokes) * Math.PI * 2;
        webPts.push((cx + Math.cos(wa) * rg.r).toFixed(1) + "," + (cy + Math.sin(wa) * rg.r).toFixed(1));
      }
      var rlx = (cx + 4).toFixed(1);
      var rly = (cy - rg.r + 11).toFixed(1);
      svg.push('<polygon vector-effect="non-scaling-stroke" points="' + webPts.join(" ") + '" fill="none" stroke="' + rg.col + '" stroke-width="1.15" stroke-dasharray="4,3" />');
      svg.push('<g class="mm-sp-ring-lbl" data-rx="' + rlx + '" data-ry="' + rly + '" transform="translate(' + rlx + ',' + rly + ')"><text x="0" y="0" fill="#64748b" font-size="9.5" font-weight="700" style="pointer-events:none;">' + rg.lbl + '</text></g>');
    });

    // 3. RF Connectedness Web Filaments between nodes
    graph.edges.forEach(function (ed) {
      var pa = posMap.get(ed.a);
      var pb = posMap.get(ed.b);
      if (!pa || !pb) return;
      var touchesSel = !selId || ed.a === selId || ed.b === selId;
      var isTraced = ed.kind === "traced";
      var na = graph.nodes.find(function (x) { return x.idLow === ed.a; });
      var nb = graph.nodes.find(function (x) { return x.idLow === ed.b; });
      var hasKing = Boolean((na && na.isKing && !na.isOrigin) || (nb && nb.isKing && !nb.isOrigin));

      var strokeCol = isTraced ? (hasKing ? "#fbbf24" : "#e879f9") : "#3b82f6";
      var opacity = touchesSel ? (isTraced ? 0.9 : 0.48) : 0.11;
      var width = isTraced ? Math.min(3.8, 1.8 + ed.count * 0.45) : 1.3;
      var dash = isTraced ? "" : ' stroke-dasharray="3,3"';

      if (touchesSel && isTraced) {
        svg.push('<line vector-effect="non-scaling-stroke" x1="' + pa.x.toFixed(1) + '" y1="' + pa.y.toFixed(1) + '" x2="' + pb.x.toFixed(1) + '" y2="' + pb.y.toFixed(1) + '" stroke="' + strokeCol + '" stroke-width="' + (width + 3).toFixed(1) + '" opacity="0.18" />');
      }
      svg.push('<line vector-effect="non-scaling-stroke" x1="' + pa.x.toFixed(1) + '" y1="' + pa.y.toFixed(1) + '" x2="' + pb.x.toFixed(1) + '" y2="' + pb.y.toFixed(1) + '" stroke="' + strokeCol + '" stroke-width="' + width.toFixed(1) + '" opacity="' + opacity + '"' + dash + ' />');
    });

    // 4. Spiderweb Nodes (positioned via counter-scaled group so zooming in separates dense rings cleanly!)
    var crowded = graph.nodes.length > 24;
    graph.nodes.forEach(function (nd) {
      var pt = posMap.get(nd.idLow);
      if (!pt) return;
      var isSelected = selNodeObj && selNodeObj.idLow === nd.idLow;
      var isNeighborOfSel = !selId || nd.idLow === selId || nd.peers.has(selId);
      var alpha = isNeighborOfSel ? 1 : 0.32;

      var fill = nd.isOrigin
        ? "#06b6d4"
        : (nd.isKing ? "#f59e0b" : hopColor(Math.max(0, nd.hops - 1)));
      var r = nd.isOrigin ? 11 : (nd.isKing ? 8.8 : Math.min(8, 5.2 + Math.min(3, nd.peers.size * 0.45)));
      var nxStr = pt.x.toFixed(2);
      var nyStr = pt.y.toFixed(2);

      svg.push('<g class="mm-sp-nd" data-nx="' + nxStr + '" data-ny="' + nyStr + '" transform="translate(' + nxStr + ',' + nyStr + ')" opacity="' + alpha + '">');
      if (isSelected) {
        svg.push('<circle cx="0" cy="0" r="' + (r + 6).toFixed(1) + '" fill="rgba(56,189,248,0.18)" stroke="#f8fafc" stroke-width="2" />');
      } else if (nd.isOrigin || nd.isKing) {
        svg.push('<circle cx="0" cy="0" r="' + (r + 4).toFixed(1) + '" fill="none" stroke="' + (nd.isOrigin ? 'rgba(34,211,238,0.45)' : 'rgba(251,191,36,0.45)') + '" stroke-width="1.6" />');
      }
      svg.push('<circle cx="0" cy="0" r="' + r.toFixed(1) + '" fill="' + fill + '" stroke="#08101f" stroke-width="1.8" />');

      var alwaysShowLbl = !crowded || nd.isOrigin || nd.isKing || isSelected || (Boolean(selId) && isNeighborOfSel);
      var prefix = nd.isOrigin ? "\uD83D\uDCE1 " : (nd.isKing ? "\uD83D\uDC51 " : "");
      var ly = pt.y < cy ? (-r - 5) : (r + 12);
      svg.push('<text class="' + (alwaysShowLbl ? 'mm-sp-lbl' : 'mm-sp-lbl mm-sp-lbl-crowded') + '" x="0" y="' + ly.toFixed(1) + '" fill="' + (nd.isKing ? '#fde68a' : '#f1f5f9') + '" font-size="10.5" font-weight="700" text-anchor="middle" style="pointer-events:none;text-shadow:0 1px 3px #000;">' + escHtml(prefix + nd.label) + '</text>');
      svg.push('<circle data-spnode="' + escHtml(nd.idLow) + '" cx="0" cy="0" r="16" fill="transparent" style="cursor:pointer;" />');
      svg.push('</g>');
    });

    svg.push('</g></svg></div>');

    // 5. Selected Spiderweb Node Connectedness Inspector Bar
    if (selNodeObj) {
      var snrTxt = selNodeObj.bestSnr !== null ? (selNodeObj.bestSnr + " dB") : "—";
      var roleBadge = selNodeObj.isOrigin
        ? '<span style="color:#22d3ee;font-weight:800;">LOCAL ORIGIN</span>'
        : (selNodeObj.isKing ? '<span style="color:#fbbf24;font-weight:800;">\uD83D\uDC51 KING RELAY</span>' : escHtml(selNodeObj.role));
      svg.push(
        '<div class="mm-pt-spider-info">' +
          '<div style="min-width:0;flex:1;">' +
            '<div style="font-weight:800;color:#f8fafc;display:flex;align-items:center;gap:7px;flex-wrap:wrap;">' +
              '<span>' + escHtml(selNodeObj.fullName || selNodeObj.label) + ' (' + escHtml(selNodeObj.id) + ')</span>' +
              '<span style="font-size:11px;">' + roleBadge + '</span>' +
            '</div>' +
            '<div style="font-size:11.5px;color:#94a3b8;margin-top:2px;">' +
              'Connected Peers: <b style="color:#e2e8f0;">' + selNodeObj.peers.size + '</b> \u00B7 ' +
              'Relayed Downstream: <b style="color:#fde68a;">' + selNodeObj.downstream.size + '</b> \u00B7 ' +
              'Hop Ring: <b style="color:#38bdf8;">' + selNodeObj.hops + '</b> \u00B7 ' +
              'Best SNR: <b style="color:#34d399;">' + snrTxt + '</b>' +
            '</div>' +
          '</div>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
            (state.selectedSpiderNode ? '<button type="button" class="mm-pt-btn-sm" id="mm-sp-reset">Show All</button>' : '') +
            '<button type="button" class="mm-pt-btn-sm" id="mm-sp-focus-web" title="Zoom into this node inside the Spiderweb">\uD83D\uDD0D Zoom Here</button>' +
            '<button type="button" class="mm-pt-btn-sm" id="mm-sp-fly" style="background:#0284c7;border-color:#38bdf8;color:#fff;">\uD83D\uDDFA\uFE0F Focus Map</button>' +
          '</div>' +
        '</div>'
      );
    }

    wrap.innerHTML = hdr + svg.join("");
    bindSpiderControls(wrap, graph, selNodeObj);
    applySpiderTransform();
  }

  function buildRadarSvgHtml(traces, graph) {
    var totalNodes = Math.max(1, graph.nodes.length - 1);
    var tracedNodes = graph.nodes.filter(function (n) { return !n.isOrigin && n.tracedTouch; }).length;
    var reachPct = Math.min(100, Math.round((tracedNodes / totalNodes) * 100) || (graph.nodes.length > 1 ? 62 : 0));

    var kingsCnt = graph.nodes.filter(function (n) { return n.isKing && !n.isOrigin; }).length;
    var kingScore = Math.min(100, kingsCnt * 38 + (graph.edges.length >= 4 ? 24 : 0));

    var maxHops = 0;
    traces.forEach(function (t) { if ((t.hops || 0) > maxHops) maxHops = t.hops; });
    if (!maxHops) graph.nodes.forEach(function (n) { if (n.hops > maxHops) maxHops = n.hops; });
    var depthScore = Math.min(100, maxHops * 28 + (traces.length > 0 ? 20 : 0));

    var snrs = [];
    graph.nodes.forEach(function (n) { if (typeof n.bestSnr === "number") snrs.push(n.bestSnr); });
    var avgSnr = snrs.length ? (snrs.reduce(function (a, b) { return a + b; }, 0) / snrs.length) : 0;
    var snrScore = snrs.length ? Math.max(15, Math.min(100, Math.round(((avgSnr + 15) / 25) * 100))) : 50;

    var avgDeg = graph.nodes.length > 1 ? (graph.edges.length * 2) / graph.nodes.length : 0;
    var densityScore = Math.min(100, Math.round(avgDeg * 34));

    var overall = state.connectedness && typeof state.connectedness.score === "number"
      ? state.connectedness.score
      : Math.round((reachPct + kingScore + depthScore + snrScore + densityScore) / 5);

    var axes = [
      { label: "Reachability", val: reachPct },
      { label: "KING Backbone", val: kingScore },
      { label: "Multi-Hop Depth", val: depthScore },
      { label: "SNR Margin", val: snrScore },
      { label: "Web Density", val: densityScore }
    ];

    var S = SPIDER_S, cx = S / 2, cy = S / 2 + 8, R = 144;
    var out = [];
    out.push('<div id="mm-sp-viewport" class="mm-sp-viewport' + (state.spiderExpanded ? ' expanded' : '') + '">');
    out.push(buildSpiderHudHtml());
    out.push('<svg id="mm-sp-svg" viewBox="0 0 ' + S + ' ' + S + '" preserveAspectRatio="xMidYMid meet" style="width:100%;height:100%;display:block;touch-action:none;">');
    out.push('<g id="mm-sp-world">');

    [0.25, 0.5, 0.75, 1.0].forEach(function (lv) {
      var pts = axes.map(function (_, idx) {
        var a = (idx / axes.length) * Math.PI * 2 - Math.PI / 2;
        return (cx + Math.cos(a) * R * lv).toFixed(1) + "," + (cy + Math.sin(a) * R * lv).toFixed(1);
      }).join(" ");
      out.push('<polygon vector-effect="non-scaling-stroke" points="' + pts + '" fill="none" stroke="rgba(56,189,248,' + (lv === 1 ? '0.32' : '0.15') + ')" stroke-width="1" />');
    });

    axes.forEach(function (ax, idx) {
      var a = (idx / axes.length) * Math.PI * 2 - Math.PI / 2;
      var x2 = cx + Math.cos(a) * R;
      var y2 = cy + Math.sin(a) * R;
      var axTxt = ax.label + " (" + ax.val + "%)";
      var halfAxW = estSvgTextWidth(axTxt, 11.5) / 2;
      var lx = Math.max(halfAxW + 6, Math.min(S - halfAxW - 6, cx + Math.cos(a) * (R + 34)));
      var ly = cy + Math.sin(a) * (R + 22);
      out.push('<line vector-effect="non-scaling-stroke" x1="' + cx + '" y1="' + cy + '" x2="' + x2.toFixed(1) + '" y2="' + y2.toFixed(1) + '" stroke="#1e293b" stroke-width="1" />');
      out.push('<text x="' + lx.toFixed(1) + '" y="' + ly.toFixed(1) + '" fill="#cbd5e1" font-size="11.5" font-weight="700" text-anchor="middle">' + escHtml(axTxt) + '</text>');
    });

    var dataPts = axes.map(function (ax, idx) {
      var a = (idx / axes.length) * Math.PI * 2 - Math.PI / 2;
      var rr = R * Math.max(0.08, ax.val / 100);
      return (cx + Math.cos(a) * rr).toFixed(1) + "," + (cy + Math.sin(a) * rr).toFixed(1);
    }).join(" ");
    out.push('<polygon vector-effect="non-scaling-stroke" points="' + dataPts + '" fill="rgba(34,211,238,0.24)" stroke="#22d3ee" stroke-width="2.4" />');

    axes.forEach(function (ax, idx) {
      var a = (idx / axes.length) * Math.PI * 2 - Math.PI / 2;
      var rr = R * Math.max(0.08, ax.val / 100);
      out.push('<circle cx="' + (cx + Math.cos(a) * rr).toFixed(1) + '" cy="' + (cy + Math.sin(a) * rr).toFixed(1) + '" r="6" fill="#10b981" stroke="#f8fafc" stroke-width="1.8" />');
    });

    out.push('<text x="' + cx + '" y="' + (cy + 7) + '" fill="#f8fafc" font-size="22" font-weight="800" text-anchor="middle">' + overall + '/100</text>');
    out.push('</g></svg></div>');
    return out.join("");
  }

  function bindSpiderViewportGestures(vp, svgEl) {
    if (!vp || !svgEl) return;

    var panStartClientX = 0, panStartClientY = 0;
    var panStartTx = 0, panStartTy = 0;
    var movedMaxPx = 0;
    var isMouseDragging = false;
    var suppressNextClickUntil = 0;

    // 2-finger pinch + pan state
    var hadMultiTouch = false;
    var pinchStartDist = 0;
    var pinchStartZ = 1;
    var pinchAnchorWx = 250;
    var pinchAnchorWy = 250;
    var tapNodeId = null;
    var lastBgTapTs = 0;
    var lastBgTapX = 0, lastBgTapY = 0;

    function isHudTarget(t) {
      return Boolean(t && t.closest && t.closest(".mm-sp-hud-tr"));
    }

    function capturePinchAnchor(t0, t1) {
      var dx = t1.clientX - t0.clientX;
      var dy = t1.clientY - t0.clientY;
      pinchStartDist = Math.max(12, Math.hypot(dx, dy));
      pinchStartZ = state.spiderZoom || 1;
      var mid = clientToSpiderSvg(svgEl, (t0.clientX + t1.clientX) / 2, (t0.clientY + t1.clientY) / 2);
      pinchAnchorWx = (mid.x - state.spiderPanX) / pinchStartZ;
      pinchAnchorWy = (mid.y - state.spiderPanY) / pinchStartZ;
    }

    vp.addEventListener("touchstart", function (e) {
      if (isHudTarget(e.target)) return;
      e.stopPropagation();
      if (e.touches.length === 1) {
        hadMultiTouch = false;
        movedMaxPx = 0;
        var ndEl = e.target && e.target.closest ? e.target.closest("[data-spnode]") : null;
        tapNodeId = ndEl ? ndEl.getAttribute("data-spnode") : null;
        panStartClientX = e.touches[0].clientX;
        panStartClientY = e.touches[0].clientY;
        panStartTx = state.spiderPanX;
        panStartTy = state.spiderPanY;
      } else if (e.touches.length >= 2) {
        e.preventDefault();
        hadMultiTouch = true;
        tapNodeId = null;
        capturePinchAnchor(e.touches[0], e.touches[1]);
      }
    }, { passive: false });

    vp.addEventListener("touchmove", function (e) {
      if (isHudTarget(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.touches.length >= 2) {
        hadMultiTouch = true;
        var t0 = e.touches[0], t1 = e.touches[1];
        var curDist = Math.max(12, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
        var curMid = clientToSpiderSvg(svgEl, (t0.clientX + t1.clientX) / 2, (t0.clientY + t1.clientY) / 2);
        var nextZ = Math.max(SPIDER_MIN_Z, Math.min(SPIDER_MAX_Z, pinchStartZ * (curDist / pinchStartDist)));
        state.spiderZoom = nextZ;
        state.spiderPanX = curMid.x - pinchAnchorWx * nextZ;
        state.spiderPanY = curMid.y - pinchAnchorWy * nextZ;
        applySpiderTransform();
      } else if (e.touches.length === 1 && !hadMultiTouch) {
        var dx = e.touches[0].clientX - panStartClientX;
        var dy = e.touches[0].clientY - panStartClientY;
        var dist = Math.hypot(dx, dy);
        if (dist > movedMaxPx) movedMaxPx = dist;
        if (movedMaxPx > 4) {
          vp.classList.add("dragging");
          var pt = clientToSpiderSvg(svgEl, e.touches[0].clientX, e.touches[0].clientY);
          state.spiderPanX = panStartTx + dx * pt.pxToSvg;
          state.spiderPanY = panStartTy + dy * pt.pxToSvg;
          applySpiderTransform();
        }
      } else if (e.touches.length === 1 && hadMultiTouch) {
        var dx2 = e.touches[0].clientX - panStartClientX;
        var dy2 = e.touches[0].clientY - panStartClientY;
        var pt2 = clientToSpiderSvg(svgEl, e.touches[0].clientX, e.touches[0].clientY);
        state.spiderPanX = panStartTx + dx2 * pt2.pxToSvg;
        state.spiderPanY = panStartTy + dy2 * pt2.pxToSvg;
        applySpiderTransform();
      }
    }, { passive: false });

    vp.addEventListener("touchend", function (e) {
      if (isHudTarget(e.target)) return;
      e.stopPropagation();
      if (e.touches.length === 1) {
        // Re-anchor remaining finger seamlessly after lifting 2nd pinch finger
        panStartClientX = e.touches[0].clientX;
        panStartClientY = e.touches[0].clientY;
        panStartTx = state.spiderPanX;
        panStartTy = state.spiderPanY;
        return;
      }
      vp.classList.remove("dragging");
      if (e.touches.length === 0) {
        if (!hadMultiTouch && movedMaxPx <= 8) {
          suppressNextClickUntil = Date.now() + 450;
          if (tapNodeId) {
            state.selectedSpiderNode = (state.selectedSpiderNode === tapNodeId) ? null : tapNodeId;
            renderModalContent();
            return;
          }
          var ch = e.changedTouches && e.changedTouches[0];
          if (ch) {
            var now = Date.now();
            if (now - lastBgTapTs < 320 && Math.hypot(ch.clientX - lastBgTapX, ch.clientY - lastBgTapY) < 30) {
              lastBgTapTs = 0;
              var fPt = clientToSpiderSvg(svgEl, ch.clientX, ch.clientY);
              if (state.spiderZoom >= 3.2) {
                state.spiderZoom = 1;
                state.spiderPanX = 0;
                state.spiderPanY = 0;
                applySpiderTransform();
              } else {
                zoomSpiderAround(state.spiderZoom * 1.85, fPt.x, fPt.y);
              }
            } else {
              lastBgTapTs = now;
              lastBgTapX = ch.clientX;
              lastBgTapY = ch.clientY;
            }
          }
        } else if (movedMaxPx > 6 || hadMultiTouch) {
          suppressNextClickUntil = Date.now() + 350;
        }
      }
    }, { passive: false });

    vp.addEventListener("touchcancel", function () {
      vp.classList.remove("dragging");
    });

    // Mouse / Trackpad drag & wheel zoom support
    vp.addEventListener("mousedown", function (e) {
      if (e.button !== 0 || isHudTarget(e.target)) return;
      e.stopPropagation();
      isMouseDragging = true;
      movedMaxPx = 0;
      panStartClientX = e.clientX;
      panStartClientY = e.clientY;
      panStartTx = state.spiderPanX;
      panStartTy = state.spiderPanY;
    });

    var onMouseMove = function (e) {
      if (!isMouseDragging) return;
      var dx = e.clientX - panStartClientX;
      var dy = e.clientY - panStartClientY;
      var dist = Math.hypot(dx, dy);
      if (dist > movedMaxPx) movedMaxPx = dist;
      if (movedMaxPx > 4) {
        vp.classList.add("dragging");
        var pt = clientToSpiderSvg(svgEl, e.clientX, e.clientY);
        state.spiderPanX = panStartTx + dx * pt.pxToSvg;
        state.spiderPanY = panStartTy + dy * pt.pxToSvg;
        applySpiderTransform();
      }
    };
    var onMouseUp = function () {
      if (!isMouseDragging) return;
      isMouseDragging = false;
      vp.classList.remove("dragging");
      if (movedMaxPx > 5) {
        suppressNextClickUntil = Date.now() + 250;
      }
    };
    if (window.__mmSpiderMouseMove) {
      window.removeEventListener("mousemove", window.__mmSpiderMouseMove);
    }
    if (window.__mmSpiderMouseUp) {
      window.removeEventListener("mouseup", window.__mmSpiderMouseUp);
    }
    window.__mmSpiderMouseMove = onMouseMove;
    window.__mmSpiderMouseUp = onMouseUp;
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);

    vp.addEventListener("wheel", function (e) {
      e.preventDefault();
      e.stopPropagation();
      var pt = clientToSpiderSvg(svgEl, e.clientX, e.clientY);
      var factor = Math.exp(-e.deltaY * 0.0018);
      zoomSpiderAround((state.spiderZoom || 1) * factor, pt.x, pt.y);
    }, { passive: false });

    vp.addEventListener("dblclick", function (e) {
      if (isHudTarget(e.target) || (e.target && e.target.closest && e.target.closest("[data-spnode]"))) return;
      e.preventDefault();
      e.stopPropagation();
      var pt = clientToSpiderSvg(svgEl, e.clientX, e.clientY);
      if (state.spiderZoom >= 3.2) {
        state.spiderZoom = 1;
        state.spiderPanX = 0;
        state.spiderPanY = 0;
        applySpiderTransform();
      } else {
        zoomSpiderAround((state.spiderZoom || 1) * 1.85, pt.x, pt.y);
      }
    });

    vp.__shouldSuppressClick = function () {
      return Date.now() < suppressNextClickUntil;
    };
  }

  function bindSpiderControls(wrap, graph, selNodeObj) {
    var vp = document.getElementById("mm-sp-viewport");
    var svgEl = document.getElementById("mm-sp-svg");
    if (vp && svgEl) {
      bindSpiderViewportGestures(vp, svgEl);
    }

    var zIn = document.getElementById("mm-sp-zin");
    if (zIn) {
      zIn.onclick = function (e) {
        e.stopPropagation();
        zoomSpiderAround((state.spiderZoom || 1) * 1.38, 250, 250);
      };
    }
    var zOut = document.getElementById("mm-sp-zout");
    if (zOut) {
      zOut.onclick = function (e) {
        e.stopPropagation();
        zoomSpiderAround((state.spiderZoom || 1) / 1.38, 250, 250);
      };
    }
    var zFit = document.getElementById("mm-sp-zfit");
    if (zFit) {
      zFit.onclick = function (e) {
        e.stopPropagation();
        state.spiderZoom = 1;
        state.spiderPanX = 0;
        state.spiderPanY = 0;
        applySpiderTransform();
      };
    }
    var zExp = document.getElementById("mm-sp-zexp");
    if (zExp) {
      zExp.onclick = function (e) {
        e.stopPropagation();
        state.spiderExpanded = !state.spiderExpanded;
        renderModalContent();
        setTimeout(function () {
          var spWrap = document.getElementById("mm-pt-spider-wrap");
          if (spWrap && spWrap.scrollIntoView) {
            spWrap.scrollIntoView({ behavior: "smooth", block: "nearest" });
          }
        }, 40);
      };
    }

    wrap.querySelectorAll("[data-spm]").forEach(function (btn) {
      btn.onclick = function () {
        var nextMode = btn.getAttribute("data-spm") || "web";
        if (state.spiderMode !== nextMode) {
          state.spiderMode = nextMode;
          state.spiderZoom = 1;
          state.spiderPanX = 0;
          state.spiderPanY = 0;
        }
        renderModalContent();
      };
    });
    wrap.querySelectorAll("[data-sps]").forEach(function (btn) {
      btn.onclick = function () {
        state.spiderScope = btn.getAttribute("data-sps") || "hybrid";
        renderModalContent();
      };
    });
    wrap.querySelectorAll("[data-spnode]").forEach(function (el) {
      el.onclick = function (e) {
        if (vp && vp.__shouldSuppressClick && vp.__shouldSuppressClick()) {
          e.preventDefault();
          return;
        }
        var nid = el.getAttribute("data-spnode");
        state.selectedSpiderNode = (state.selectedSpiderNode === nid) ? null : nid;
        renderModalContent();
      };
    });
    var rstBtn = document.getElementById("mm-sp-reset");
    if (rstBtn) {
      rstBtn.onclick = function () {
        state.selectedSpiderNode = null;
        renderModalContent();
      };
    }
    var focWebBtn = document.getElementById("mm-sp-focus-web");
    if (focWebBtn && selNodeObj && state.spiderPosMap) {
      focWebBtn.onclick = function () {
        var pt = state.spiderPosMap.get(selNodeObj.idLow);
        if (pt) {
          focusSpiderWorldPoint(pt.x, pt.y, Math.max(2.4, state.spiderZoom || 1));
        }
      };
    }
    var flyBtn = document.getElementById("mm-sp-fly");
    if (flyBtn && selNodeObj) {
      flyBtn.onclick = function () {
        var api = window.MeshMapsTopologyAPI;
        closeModal();
        if (api && typeof api.flyToNode === "function") {
          api.flyToNode(selNodeObj.id);
        }
      };
    }
  }

  function renderSelectedHopGraphic(selTrace) {
    var box = document.getElementById("mm-pt-hop-detail");
    if (!box) return;
    if (!selTrace) {
      box.style.display = "none";
      return;
    }
    box.style.display = "flex";
    var api = window.MeshMapsTopologyAPI;
    var kings = (api && api.getSnapshot && api.getSnapshot().kings) ? api.getSnapshot().kings : new Map();
    var isMapped = state.activeMapKey === selTrace.id;

    var hopsHtml = (selTrace.path || []).map(function (nid, idx) {
      var lbl = resolveLabel(nid, selTrace.path_labels && selTrace.path_labels[idx]);
      var isK = kings && (kings.has(nid) || kings.has(String(nid).toLowerCase()));
      var chip = '<span class="mm-pt-node-chip' + (isK ? ' king' : '') + '" title="' + escHtml(nid) + '">' + (isK ? '\uD83D\uDC51 ' : '') + escHtml(lbl) + '</span>';
      if (idx === 0) return chip;
      var snrTxt = (selTrace.snrs && selTrace.snrs[idx - 1] !== undefined) ? (' <small style="color:#94a3b8;">(' + selTrace.snrs[idx - 1] + 'dB)</small>') : '';
      return '<span style="color:#64748b;margin:0 4px;">\u2500' + snrTxt + '\u25B6</span>' + chip;
    }).join("");

    var kindVal = selTrace.kind || "single";
    var radioLbl = selTrace.radio || selTrace.viaRadio || "";

    box.innerHTML =
      '<div style="flex:1;min-width:220px;">' +
        '<div style="font-size:11.5px;color:#94a3b8;margin-bottom:6px;">' +
          'Selected Route \u00B7 <b style="color:#e2e8f0;">' + fmtDateTime(selTrace.ts) + '</b> \u00B7 ' +
          '<span class="mm-pt-tag ' + kindVal + '">' + (kindVal === 'auto' ? 'Auto-Trace' : 'Single Trace') + '</span>' +
          (radioLbl ? (' \u00B7 via <b>' + escHtml(radioLbl) + '</b>') : '') +
          (selTrace.dist_km ? (' \u00B7 ' + selTrace.dist_km + ' km') : '') +
        '</div>' +
        '<div style="display:flex;align-items:center;flex-wrap:wrap;gap:4px;">' + hopsHtml + '</div>' +
      '</div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
        '<button id="mm-pt-desel-row" class="mm-pt-btn-sm">Unselect</button>' +
        '<button id="mm-pt-fly-sel" style="background:' + (isMapped ? '#701a75' : '#0284c7') + ';color:#fff;border:none;border-radius:8px;padding:7px 13px;font-size:12px;font-weight:800;cursor:pointer;white-space:nowrap;">' +
          (isMapped ? '\u2715 Remove from Map' : '\uD83D\uDDFA\uFE0F Show on Map') +
        '</button>' +
      '</div>';

    document.getElementById("mm-pt-desel-row").onclick = function () {
      state.selectedTraceId = null;
      renderModalContent();
    };
    document.getElementById("mm-pt-fly-sel").onclick = function () {
      var chain = (selTrace.path || []).map(function (id, idx) { return resolveLabel(id, selTrace.path_labels && selTrace.path_labels[idx]); }).join(" \u2192 ");
      highlightTracesOnMap(selTrace.id, [selTrace], "Past Trace: " + chain);
    };
  }

  function renderModalContent() {
    var stats = state.data.stats || {};
    var traces = filteredTraces();
    var sweeps = state.data.sweeps || [];
    var graph = buildMeshWebGraph(traces);

    var totalOk = stats.total_successful != null ? stats.total_successful : (state.data.traces || []).length;
    document.getElementById("mm-pt-sub").textContent =
      totalOk + " confirmed traces \u00B7 " +
      (stats.completed_sweeps || sweeps.length || 0) + " sweeps \u00B7 " +
      graph.nodes.length + " connected web nodes";

    var activeStrip = document.getElementById("mm-pt-active-strip");
    var activeStripTxt = document.getElementById("mm-pt-active-strip-txt");
    if (activeStrip) {
      activeStrip.style.display = state.activeMapKey ? "flex" : "none";
      if (activeStripTxt) {
        activeStripTxt.textContent = state.activeMapTitle || "Past trace active on map";
      }
    }

    var selTrace = state.selectedTraceId ? (traces.find(function (t) { return t.id === state.selectedTraceId; }) || null) : null;

    renderKpiStrip(traces, graph);
    renderTimelineSvg(traces, sweeps);
    renderSelectedHopGraphic(selTrace);
    renderSpiderwebSection(traces, graph);

    var listEl = document.getElementById("mm-pt-list");

    if (state.tab === "sweeps" && !state.selectedSweepId) {
      if (!sweeps.length) {
        listEl.innerHTML = '<div style="padding:18px;text-align:center;color:#64748b;background:#080e1c;border-radius:10px;border:1px solid #1e293b;">No completed Auto-Trace sweeps recorded yet.</div>';
        return;
      }
      listEl.innerHTML = sweeps.map(function (sw) {
        var dur = sw.duration_sec || Math.max(60, (sw.endedAt || 0) - (sw.startedAt || 0));
        var mins = Math.max(1, Math.round(dur / 60));
        var isSwMapped = state.activeMapKey === ("sw:" + sw.id);
        var conn = sw.connectedness || null;
        var okCnt = sw.success_count != null ? sw.success_count : (sw.tracedOk || 0);
        var sStart = sw.started_at || sw.startedAt || 0;
        var scBadge = "";
        if (conn && typeof conn.score === "number") {
          var sCol = scoreColor(conn.score);
          scBadge = ' \u00B7 <span style="display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:800;border:1px solid ' + sCol + '66;color:' + sCol + ';background:rgba(15,23,42,0.7);">' + conn.score + '/100 ' + escHtml(conn.tier || '') + '</span>';
        }
        return '<div class="mm-pt-row' + (isSwMapped ? ' mapped' : '') + '" data-open-sw="' + escHtml(sw.id) + '">' +
          '<div style="min-width:0;flex:1;">' +
            '<div style="font-weight:700;color:#f8fafc;display:flex;align-items:center;gap:6px;flex-wrap:wrap;"><span>\uD83E\uDDED Auto-Trace Sweep \u00B7 <span style="color:#34d399;">' + okCnt + ' Confirmed Route' + (okCnt === 1 ? '' : 's') + '</span></span>' + scBadge + '</div>' +
            '<div style="font-size:11px;color:#94a3b8;margin-top:2px;">' + fmtDateTime(sStart) + ' (' + mins + 'm) \u00B7 Mode: ' + escHtml(sw.mode || 'untraced') + '</div>' +
          '</div>' +
          '<div style="display:flex;gap:6px;align-items:center;">' +
            '<button class="mm-pt-btn-sm" data-map-sw="' + escHtml(sw.id) + '">' + (isSwMapped ? '\u2715 Hide' : '\uD83D\uDDFA\uFE0F Map Sweep') + '</button>' +
            '<button class="mm-pt-btn-sm">Routes \u2192</button>' +
          '</div>' +
        '</div>';
      }).join("");

      listEl.querySelectorAll("[data-map-sw]").forEach(function (btn) {
        btn.onclick = function (ev) {
          ev.stopPropagation();
          var swid = this.getAttribute("data-map-sw");
          var swObj = sweeps.find(function (s) { return s.id === swid; }) || null;
          var swTraces = (state.data.traces || []).filter(function (t) { return t.sweep_id === swid; });
          highlightTracesOnMap("sw:" + swid, swTraces, "Auto-Trace Sweep (" + swTraces.length + " routes)", swObj);
        };
      });
      listEl.querySelectorAll("[data-open-sw]").forEach(function (rowEl) {
        rowEl.onclick = function () {
          state.selectedSweepId = this.getAttribute("data-open-sw");
          renderModalContent();
        };
      });
      return;
    }

    var backBar = "";
    if (state.tab === "sweeps" && state.selectedSweepId) {
      var swKey = "sw:" + state.selectedSweepId;
      var swMapped = state.activeMapKey === swKey;
      backBar = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;gap:8px;flex-wrap:wrap;">' +
        '<button id="mm-pt-sw-back" class="mm-pt-btn-sm">\u2190 All Sweeps</button>' +
        '<button id="mm-pt-sw-mapall" class="mm-pt-btn-sm" style="border-color:#e879f9;color:#fae8ff;">' + (swMapped ? '\u2715 Remove Sweep' : '\uD83D\uDDFA\uFE0F Map All Sweep Routes') + '</button>' +
      '</div>';
    }

    if (!traces.length) {
      listEl.innerHTML = backBar + '<div style="padding:16px;text-align:center;color:#64748b;background:#080e1c;border-radius:10px;border:1px solid #1e293b;">No logged traceroutes match the active filter.</div>';
    } else {
      var rowsHtml = traces.slice(0, 150).map(function (t) {
        var chain = (t.path || []).map(function (id, idx) { return resolveLabel(id, t.path_labels && t.path_labels[idx]); }).join(" \u2192 ");
        var col = hopColor(t.hops);
        var isSel = selTrace && selTrace.id === t.id;
        var isMap = state.activeMapKey === t.id;
        var dstTitle = t.dest_name || t.destName || t.dest || t.destId || "Node";
        var kindVal = t.kind || "single";
        return '<div class="mm-pt-row' + (isMap ? ' mapped' : (isSel ? ' sel' : '')) + '" data-row-tr="' + escHtml(t.id) + '">' +
          '<div style="min-width:180px;flex:1;">' +
            '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">' +
              '<span style="font-weight:800;color:#f8fafc;">' + escHtml(dstTitle) + '</span>' +
              '<span style="font-size:11.5px;font-weight:800;color:' + col + ';">' + (t.hops === 0 ? 'Direct (0 Hops)' : (t.hops + ' Hop' + (t.hops === 1 ? '' : 's'))) + '</span>' +
              '<span class="mm-pt-tag ' + kindVal + '">' + (kindVal === 'auto' ? 'Auto-Trace' : 'Single') + '</span>' +
              (t.dist_km ? ('<span style="font-size:11px;color:#94a3b8;">' + t.dist_km + ' km</span>') : '') +
            '</div>' +
            '<div style="font-size:11.5px;color:#cbd5e1;margin-top:3px;word-break:break-word;">' + escHtml(chain) + '</div>' +
          '</div>' +
          '<div style="display:flex;align-items:center;gap:8px;white-space:nowrap;">' +
            '<span style="font-size:11px;color:#94a3b8;">' + fmtDateTime(t.ts) + '</span>' +
            '<button class="mm-pt-btn-sm" data-fly-tr="' + escHtml(t.id) + '" style="' + (isMap ? 'background:#701a75;border-color:#f0abfc;color:#fff;' : '') + '">' + (isMap ? '\u2715 Hide' : '\uD83D\uDDFA\uFE0F Map') + '</button>' +
          '</div>' +
        '</div>';
      }).join("");
      listEl.innerHTML = backBar + rowsHtml;
    }

    var backBtn = document.getElementById("mm-pt-sw-back");
    if (backBtn) backBtn.onclick = function () { state.selectedSweepId = null; renderModalContent(); };
    var mapAllBtn = document.getElementById("mm-pt-sw-mapall");
    if (mapAllBtn) mapAllBtn.onclick = function () {
      var swObj2 = sweeps.find(function (s) { return s.id === state.selectedSweepId; }) || null;
      highlightTracesOnMap("sw:" + state.selectedSweepId, traces, "Auto-Trace Sweep (" + traces.length + " routes)", swObj2);
    };

    listEl.querySelectorAll("[data-row-tr]").forEach(function (rowEl) {
      rowEl.onclick = function () {
        var id = this.getAttribute("data-row-tr");
        state.selectedTraceId = (state.selectedTraceId === id) ? null : id;
        renderModalContent();
      };
    });
    listEl.querySelectorAll("[data-fly-tr]").forEach(function (flyBtn) {
      flyBtn.onclick = function (ev) {
        ev.stopPropagation();
        var id = this.getAttribute("data-fly-tr");
        var tr = traces.find(function (x) { return x.id === id; });
        if (tr) {
          var chain = (tr.path || []).map(function (nid, idx) { return resolveLabel(nid, tr.path_labels && tr.path_labels[idx]); }).join(" \u2192 ");
          highlightTracesOnMap(tr.id, [tr], "Past Trace: " + chain);
        }
      };
    });
  }

  async function fetchHistory() {
    try {
      var r = await fetch("/api/trace-history?_=" + Date.now());
      if (!r.ok) r = await fetch("/trace-history.json?_=" + Date.now());
      if (r.ok) {
        var d = await r.json();
        if (d && Array.isArray(d.traces)) {
          state.data = d;
          var badge = document.getElementById("mm-pt-cnt");
          if (badge) badge.textContent = "(" + ((d.stats && d.stats.total_successful != null) ? d.stats.total_successful : d.traces.length) + ")";
        }
      }
    } catch (e) {}

    try {
      var cr = await fetch("/api/v1/connectedness?_=" + Date.now());
      if (cr.ok) {
        var cd = await cr.json();
        if (cd && typeof cd === "object") state.connectedness = cd;
      }
    } catch (e2) {}
  }

  async function openModal() {
    ensureModalDom();
    state.open = true;
    syncLayerVisibility();
    document.getElementById("mm-pt-modal").classList.add("open");
    await fetchHistory();
    if (!state.selectedTraceId && state.data.traces && state.data.traces.length) {
      state.selectedTraceId = state.data.traces[0].id;
    }
    requestAnimationFrame(function () {
      renderModalContent();
    });
  }

  window.MeshMapsTraceHistory = {
    notifyTracesUpdated: function () {
      fetchHistory().then(function () { if (state.open) renderModalContent(); });
    },
    openSpiderweb: function () {
      state.spiderMode = "web";
      openModal().then(function () {
        setTimeout(function () {
          var sp = document.getElementById("mm-pt-spider-wrap");
          if (sp && sp.scrollIntoView) sp.scrollIntoView({ behavior: "smooth", block: "start" });
        }, 80);
      });
    },
    clearHighlight: clearMapHighlight
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { ensureModalDom(); fetchHistory(); });
  } else {
    ensureModalDom();
    fetchHistory();
  }
  setInterval(injectSidebarButtons, 2000);
  setInterval(fetchHistory, 6000);
})();
