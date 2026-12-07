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
    expandModalOpen: false,
    expandModalTab: "timeline",
    listCollapsed: false,
    spiderPosMap: null,
    selectedSpiderNode: null,
    data: { stats: {}, traces: [], sweeps: [] },
    connectedness: null,
    sessionRadioName: "",
    selectedTraceId: null,
    selectedSweepId: null,
    activeMapKey: null,
    activeMapTraces: [],
    activeMapTitle: "",
    activeSweepMeta: null,
    isolateRoute: true,
    hoveredDest: null,
    retriedIds: {}
  };

  var PAST_LAYER_IDS = ["mm-past-trace-glow", "mm-past-trace-line", "mm-past-trace-bridged", "mm-past-trace-pts"];

  var FALLBACK_ICONS = {
    arrow_back: '<path d="M19 12H5M12 19l-7-7 7-7"/>',
    close: '<path d="M18 6L6 18M6 6l12 12"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M16.5 16.5L21 21"/>',
    timeline: '<path d="M3 17l5-5 4 3 6-7 3 2"/><circle cx="8" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="15" r="1.5" fill="currentColor" stroke="none"/><circle cx="18" cy="8" r="1.5" fill="currentColor" stroke="none"/>',
    open_in_full: '<path d="M15 3h6v6M21 3l-7 7M9 21H3v-6M3 21l7-7"/>',
    map: '<path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3V6z"/><path d="M9 3v15M15 6v15"/>',
    download: '<path d="M12 3v12M7 10l5 5 5-5M4 19h16"/>',
    delete_sweep: '<path d="M3 6h10M5 6l1 13h6l1-13M8 3h2M15 11h6M15 15h5M15 19h4"/>',
    hub: '<circle cx="12" cy="12" r="2.6"/><circle cx="5" cy="6" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="5" cy="18" r="2"/><circle cx="19" cy="18" r="2"/><path d="M6.7 7.4L10 10.2M17.3 7.4L14 10.2M6.7 16.6L10 13.8M17.3 16.6L14 13.8"/>',
    route: '<circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="6" r="2.5"/><path d="M8.5 18H13a3 3 0 0 0 0-6h-2a3 3 0 0 1 0-6h4.5"/>',
    expand_more: '<path d="M6 9l6 6 6-6"/>',
    cell_tower: '<circle cx="12" cy="8" r="2" fill="currentColor" stroke="none"/><path d="M8.5 11.5a5 5 0 0 1 0-7M15.5 4.5a5 5 0 0 1 0 7M5.6 14.4a9 9 0 0 1 0-12.8M18.4 1.6a9 9 0 0 1 0 12.8M12 10l-4 11h8l-4-11zM9.2 17.5h5.6"/>',
    analytics: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 17v-5M12 17V7M16 17v-3"/>',
    restart_alt: '<path d="M20 12a8 8 0 1 1-8-8c2.3 0 4.4.9 6 2.5L20 8.5"/><path d="M20 3.5v5h-5"/>'
  };

  function ico(name, size) {
    if (typeof window.mmIcon === "function") return window.mmIcon(name, size);
    var s = Number(size) || 15;
    var p = FALLBACK_ICONS[name] || FALLBACK_ICONS.timeline;
    return '<svg class="mm-ico" width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + p + "</svg>";
  }

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function hopColor(hops) {
    var h = Number(hops || 0);
    if (h <= 0) return "#10b981";
    if (h === 1) return "#22d3ee";
    if (h === 2) return "#38bdf8";
    if (h === 3) return "#a855f7";
    if (h === 4) return "#fbbf24";
    if (h === 5) return "#f97316";
    if (h === 6) return "#ef4444";
    return "#94a3b8";
  }

  function toSec(v) {
    var n = Number(v || 0);
    if (!isFinite(n) || n <= 0) return 0;
    return n > 1e11 ? (n / 1000) : n;
  }

  function fmtDateTime(tsSec) {
    var s = toSec(tsSec);
    if (!s) return "";
    var d = new Date(s * 1000);
    return d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }

  function fmtShortTime(tsSec) {
    var s = toSec(tsSec);
    if (!s) return "";
    var d = new Date(s * 1000);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  }

  function fmtAxisTime(tsSec, spanSec) {
    var s = toSec(tsSec);
    if (!s) return "";
    var d = new Date(s * 1000);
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

  function resolveActiveRadioLabel() {
    var api = window.MeshMapsTopologyAPI;
    var snap = (api && typeof api.getSnapshot === "function") ? api.getSnapshot() : null;
    if (snap && snap.originLabel) return snap.originLabel;
    if (window.__mmLastBridgeStatus && window.__mmLastBridgeStatus.node && window.__mmLastBridgeStatus.node.name) {
      return window.__mmLastBridgeStatus.node.name;
    }
    if (state.sessionRadioName) return state.sessionRadioName;
    if (state.connectedness && state.connectedness.active_node_name) return state.connectedness.active_node_name;
    var firstTr = state.data && Array.isArray(state.data.traces) && state.data.traces[0];
    if (firstTr && (firstTr.radio || firstTr.viaRadio)) return firstTr.radio || firstTr.viaRadio;
    return "Standby";
  }

  function scoreColor(sc) {
    if (sc >= 85) return "#10b981";
    if (sc >= 70) return "#22d3ee";
    if (sc >= 50) return "#f59e0b";
    if (sc >= 30) return "#f97316";
    return "#ef4444";
  }

  function winLabelText() {
    if (state.winSec === 86400) return "24h";
    if (state.winSec === 604800) return "7d";
    return "All";
  }

  function parseNodeNum(nodeId, nodeObj) {
    if (nodeObj && typeof nodeObj.num === "number") return nodeObj.num;
    var s = String(nodeId || "").trim();
    if (s.indexOf("!") === 0 && s.length > 1) {
      var parsed = parseInt(s.slice(1), 16);
      if (isFinite(parsed) && parsed > 0) return parsed;
    }
    return null;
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
        if (t && t.closest && t.closest(".node-bar, .mesh-cluster-wrap, .maplibregl-popup, #mm-pt-map-banner, #mmTopPillStack, #panel")) return;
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
    syncSidebarSweepButton();
    var banner = document.getElementById("mm-pt-map-banner");
    if (banner) {
      banner.style.display = (hasActive && !state.open) ? "flex" : "none";
      var noteEl = document.getElementById("mm-pt-banner-hidden-note");
      if (noteEl) noteEl.style.display = (!pathsOn && hasActive) ? "inline" : "none";
    }
  }

  function closeExpandModal() {
    state.expandModalOpen = false;
    var exp = document.getElementById("mm-pt-expand-modal");
    if (exp) exp.classList.remove("open");
  }

  function openExpandModal(tabName) {
    state.expandModalTab = tabName || "timeline";
    state.expandModalOpen = true;
    var exp = document.getElementById("mm-pt-expand-modal");
    if (exp) {
      exp.classList.add("open");
      renderExpandModalContent();
    }
  }

  function closeModal() {
    closeExpandModal();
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
    if (typeof window.__mmCollapseCoverSheet === "function") {
      try { window.__mmCollapseCoverSheet(); } catch (e) {}
    }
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

  function getTracesForSweep(swObj) {
    if (!swObj) return [];
    var all = (state.data && Array.isArray(state.data.traces)) ? state.data.traces : [];
    var swId = swObj.id;
    var bySwId = all.filter(function (t) { return t && t.status !== "failed" && t.sweep_id === swId; });
    if (bySwId.length) return bySwId;
    var rawIds = swObj.trace_ids || swObj.traceIds;
    if (Array.isArray(rawIds) && rawIds.length) {
      var idSet = new Set(rawIds);
      var byTid = all.filter(function (t) { return t && t.status !== "failed" && idSet.has(t.id); });
      if (byTid.length) return byTid;
    }
    var sStart = toSec(swObj.started_at || swObj.startedAt || 0);
    var sEnd = toSec(swObj.ended_at || swObj.endedAt || swObj.last_activity || sStart || 0);
    if (sStart > 0) {
      return all.filter(function (t) {
        if (!t || t.status === "failed" || (t.kind || "single") !== "auto") return false;
        var tTs = toSec(t.ts);
        return tTs >= (sStart - 15) && tTs <= (sEnd + 45);
      });
    }
    return [];
  }

  function getLatestPlottableSweep() {
    var sweeps = (state.data && Array.isArray(state.data.sweeps)) ? state.data.sweeps : [];
    if (!sweeps.length) return null;
    for (var i = 0; i < sweeps.length; i++) {
      if (getTracesForSweep(sweeps[i]).length > 0) return sweeps[i];
    }
    return sweeps[0];
  }

  function syncSidebarSweepButton() {
    var btn = document.getElementById("btnPlotLastSweep");
    if (!btn) return;
    var lastSw = getLatestPlottableSweep();
    var isMapped = Boolean(lastSw && state.activeMapKey === ("sw:" + lastSw.id));
    btn.disabled = !lastSw;
    if (!lastSw) {
      btn.style.opacity = "0.48";
      btn.style.cursor = "not-allowed";
      btn.style.background = "#1e293b";
      btn.style.borderColor = "#334155";
      btn.style.color = "#94a3b8";
      btn.title = "No Auto-Trace sweeps recorded yet";
      btn.innerHTML = ico("map", 14) + "<span>Plot Last Sweep</span>";
      return;
    }
    btn.style.opacity = "1";
    btn.style.cursor = "pointer";
    var swTraces = getTracesForSweep(lastSw);
    var rCnt = swTraces.length || (lastSw.success_count != null ? lastSw.success_count : (lastSw.tracedOk || 0));
    var sc = computeSweepScore(lastSw);
    if (isMapped) {
      btn.style.background = "#701a75";
      btn.style.borderColor = "#e879f9";
      btn.style.color = "#fae8ff";
      btn.title = "Hide plotted sweep from map";
      btn.innerHTML = "&#10005; <span>Hide Sweep</span>";
    } else {
      btn.style.background = "#0c4a6e";
      btn.style.borderColor = "#38bdf8";
      btn.style.color = "#e0f2fe";
      btn.title = "Plot last sweep (" + rCnt + " routes · Score " + sc + "/100) on map";
      btn.innerHTML = ico("map", 14) + "<span>Plot Last Sweep</span>";
    }
  }

  async function plotLastSweepOnMap() {
    if (!state.data || !Array.isArray(state.data.sweeps) || !state.data.sweeps.length) {
      await fetchHistory();
    }
    var lastSw = getLatestPlottableSweep();
    if (!lastSw) return false;
    var swTraces = getTracesForSweep(lastSw);
    if (!swTraces.length) {
      if (typeof window.showStatus === "function") {
        window.showStatus("Last sweep has no GPS routes to plot yet.");
      }
      return false;
    }
    highlightTracesOnMap("sw:" + lastSw.id, swTraces, "Auto-Trace Sweep (" + swTraces.length + " routes)", lastSw);
    return true;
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
      row.style.cssText = "display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:5px;width:100%;";
      row.innerHTML =
        '<button id="btnPastTraces" type="button" title="Open timeline &amp; spiderweb connectedness analytics" style="flex:1 1 140px;justify-content:center;background:#172554;border:1px solid #38bdf8;color:#e0f2fe;border-radius:6px;padding:6px 8px;font-size:12px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;gap:5px;">' +
          ico("timeline", 14) +
          '<span>Past Traces &amp; Web <span id="mm-pt-cnt" style="color:#7dd3fc;font-size:11px;">(0)</span></span>' +
        "</button>" +
        '<button id="btnPlotLastSweep" type="button" title="Plot last Auto-Trace sweep on map" style="flex:1 1 120px;justify-content:center;background:#0c4a6e;border:1px solid #38bdf8;color:#e0f2fe;border-radius:6px;padding:6px 8px;font-size:12px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;gap:5px;">' +
          ico("map", 14) +
          "<span>Plot Last Sweep</span>" +
        "</button>" +
        '<button id="btnClearPastTrace" type="button" title="Deselect and clear past trace from map" style="display:none;background:#4a044e;border:1px solid #e879f9;color:#fae8ff;border-radius:6px;padding:6px 9px;font-size:11.5px;font-weight:700;cursor:pointer;align-items:center;gap:4px;white-space:nowrap;">' +
          "&#10005; Clear" +
        "</button>";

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
      document.getElementById("btnPlotLastSweep").onclick = function (ev) {
        ev.preventDefault();
        plotLastSweepOnMap();
      };
      document.getElementById("btnClearPastTrace").onclick = function (ev) {
        ev.preventDefault();
        clearMapHighlight();
      };
      var cntNow = (state.data && state.data.stats && state.data.stats.total_successful) || (state.data && state.data.traces ? state.data.traces.length : 0);
      var badgeInit = document.getElementById("mm-pt-cnt");
      if (badgeInit) badgeInit.textContent = "(" + cntNow + ")";
      syncSidebarSweepButton();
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
      "#mm-pt-modal{position:fixed;inset:0;z-index:9800;background:rgba(6,9,17,0.88);backdrop-filter:blur(8px);display:none;align-items:center;justify-content:center;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#f8fafc;}",
      "#mm-pt-modal.open{display:flex;}",
      ".mm-pt-card{width:1020px;max-width:96vw;height:92dvh;max-height:92dvh;box-sizing:border-box;background:#0b101a;border:1px solid #334155;border-radius:16px;box-shadow:0 24px 64px rgba(0,0,0,0.85);display:flex;flex-direction:column;overflow:hidden;}",
      "@media (max-width:640px){.mm-pt-card{width:100vw;max-width:100vw;height:100dvh;max-height:100dvh;border-radius:0;border:none;padding-top:var(--mm-safe-top,var(--safe-area-inset-top,env(safe-area-inset-top,0px)));padding-bottom:var(--mm-safe-bottom,var(--safe-area-inset-bottom,env(safe-area-inset-bottom,0px)));}}",
      ".mm-pt-hdr{position:sticky;top:0;z-index:10;padding:10px 12px;background:rgba(15,20,30,0.96);backdrop-filter:blur(10px);border-bottom:1px solid #1e293b;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:nowrap;flex-shrink:0;}",
      ".mm-pt-back-btn{width:38px;height:38px;border-radius:8px;background:#141b29;border:1px solid #334155;color:#f8fafc;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;}",
      ".mm-pt-back-btn:hover{background:#1e293b;border-color:#38bdf8;}",
      ".mm-pt-radio-pill{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;background:#141b29;border:1px solid #10b981;color:#34d399;font-size:11px;font-weight:700;flex-shrink:0;max-width:140px;}",
      ".mm-pt-active-strip{padding:7px 14px;background:linear-gradient(90deg,#2e073b,#170c2b);border-bottom:1px solid rgba(232,121,249,0.45);display:none;justify-content:space-between;align-items:center;gap:10px;flex-shrink:0;}",
      ".mm-pt-body{padding:12px;overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;display:flex;flex-direction:column;gap:12px;flex:1 1 auto;min-height:0;}",
      ".mm-pt-filter-stack{display:flex;flex-direction:column;gap:8px;flex-shrink:0;}",
      ".mm-pt-search-box{display:flex;align-items:center;gap:8px;background:#060911;border:1px solid #334155;border-radius:8px;padding:7px 11px;}",
      ".mm-pt-search-box:focus-within{border-color:#38bdf8;}",
      ".mm-pt-search-box input{width:100%;background:transparent;border:none;outline:none;color:#f8fafc;font-size:12.5px;padding:0;}",
      ".mm-pt-search-box input::placeholder{color:#94a3b8;}",
      ".mm-pt-seg3{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;background:#060911;border:1px solid #1e293b;border-radius:8px;padding:4px;}",
      ".mm-pt-seg3-btn{min-height:36px;padding:6px 8px;border-radius:6px;border:1px solid transparent;background:transparent;color:#94a3b8;font-size:11.5px;font-weight:700;cursor:pointer;font-variant-numeric:tabular-nums;}",
      ".mm-pt-seg3-btn:hover{color:#f8fafc;}",
      ".mm-pt-seg3-btn.active{background:#1e293b;border-color:#38bdf8;color:#f8fafc;}",
      ".mm-pt-section-card{position:relative;background:#141b29;border:1px solid #334155;border-radius:12px;overflow:hidden;display:flex;flex-direction:column;flex-shrink:0;}",
      ".mm-pt-sec-hdr{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:9px 12px;border-bottom:1px solid #1e293b;flex-wrap:wrap;}",
      ".mm-pt-sec-title{font-size:13.5px;font-weight:700;color:#f8fafc;display:flex;align-items:center;gap:7px;}",
      ".mm-pt-sec-body{padding:11px 12px;display:flex;flex-direction:column;gap:9px;}",
      ".mm-pt-icon-btn{width:32px;height:32px;border-radius:7px;background:#0f141e;border:1px solid #38bdf8;color:#38bdf8;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;}",
      ".mm-pt-icon-btn:hover{background:#1e293b;}",
      ".mm-pt-pill{background:#0f141e;color:#cbd5e1;border:1px solid #334155;border-radius:999px;padding:4px 10px;font-size:11px;font-weight:700;cursor:pointer;line-height:1.2;}",
      ".mm-pt-pill.active{background:#0369a1;border-color:#38bdf8;color:#fff;}",
      ".mm-pt-mini-pill{background:#060911;color:#94a3b8;border:1px solid #334155;border-radius:6px;padding:4px 8px;font-size:10.5px;font-weight:700;cursor:pointer;}",
      ".mm-pt-mini-pill.active{background:#0369a1;color:#f8fafc;border-color:#38bdf8;}",
      ".mm-pt-scroll-x{width:100%;overflow-x:auto;overflow-y:hidden;-webkit-overflow-scrolling:touch;border-radius:8px;background:#060911;border:1px solid #1e293b;}",
      ".mm-pt-card-ftr{display:flex;align-items:center;gap:8px;padding-top:8px;border-top:1px solid #1e293b;flex-wrap:wrap;}",
      ".mm-pt-btn-pri{flex:1;min-height:36px;padding:6px 12px;border-radius:8px;background:#0369a1;border:1px solid #38bdf8;color:#f8fafc;font-size:11.5px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;}",
      ".mm-pt-btn-pri:hover{filter:brightness(1.1);}",
      ".mm-pt-btn-sec{min-height:36px;padding:6px 11px;border-radius:8px;background:#060911;border:1px solid #334155;color:#f8fafc;font-size:11.5px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:5px;}",
      ".mm-pt-btn-sec:hover{background:#1e293b;}",
      ".mm-pt-btn-danger{min-height:36px;padding:6px 11px;border-radius:8px;background:#060911;border:1px solid #334155;color:#94a3b8;font-size:11.5px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:5px;}",
      ".mm-pt-btn-danger:hover{color:#ef4444;border-color:#ef4444;}",
      ".mm-pt-hop-box{background:#0f192d;border:1px solid #38bdf8;border-radius:11px;padding:10px 12px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;flex-shrink:0;}",
      ".mm-pt-node-chip{display:inline-flex;align-items:center;gap:4px;padding:4px 9px;border-radius:7px;background:#1e293b;border:1px solid #334155;font-size:12px;font-weight:700;color:#f8fafc;}",
      ".mm-pt-node-chip.king{border-color:#ca8a04;background:#241c09;color:#fde68a;}",
      ".mm-pt-hop-legend{display:grid;grid-template-columns:repeat(4,1fr);gap:6px 8px;font-size:10.5px;font-weight:700;color:#94a3b8;}",
      "@media (max-width:420px){.mm-pt-hop-legend{grid-template-columns:repeat(2,1fr);}}",
      ".mm-pt-spider-info{background:#0f141e;border:1px solid #334155;border-radius:9px;padding:8px 11px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;font-size:12px;}",
      ".mm-pt-list-card{background:#0b101a;display:flex;flex-direction:column;gap:5px;flex-shrink:0;}",
      ".mm-pt-list-card.collapsed #mm-pt-list{display:none;}",
      ".mm-pt-list-hdr{width:100%;display:flex;justify-content:space-between;align-items:center;gap:8px;padding:9px 11px;border-radius:8px;background:#141b29;border:1px solid #38bdf8;color:#38bdf8;cursor:pointer;user-select:none;box-sizing:border-box;}",
      ".mm-pt-list-hdr:hover{background:#1e293b;}",
      ".mm-pt-list{background:#0f141e;border:1px solid #38bdf8;border-radius:10px;padding:5px;display:flex;flex-direction:column;gap:4px;}",
      ".mm-pt-row{background:transparent;border:1px solid transparent;border-radius:7px;padding:8px 10px;display:flex;justify-content:space-between;align-items:center;gap:8px;cursor:pointer;font-size:12px;flex-wrap:wrap;}",
      ".mm-pt-row:hover{background:#141b29;border-color:#334155;}",
      ".mm-pt-row.sel{border-color:#38bdf8;background:#141b29;}",
      ".mm-pt-row.mapped{border-color:#e879f9;background:#240d30;}",
      ".mm-pt-tag{display:inline-block;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:700;}",
      ".mm-pt-tag.single{background:rgba(56,189,248,0.16);color:#38bdf8;border:1px solid rgba(56,189,248,0.35);}",
      ".mm-pt-tag.auto{background:rgba(168,85,247,0.18);color:#c084fc;border:1px solid rgba(168,85,247,0.38);}",
      ".mm-pt-tag.failed{background:rgba(239,68,68,0.16);color:#fca5a5;border:1px solid rgba(239,68,68,0.45);}",
      ".mm-pt-btn-sm{min-height:30px;background:#1e293b;color:#e2e8f0;border:1px solid #334155;border-radius:7px;padding:4px 10px;font-size:11px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;gap:4px;}",
      ".mm-pt-btn-sm:hover{border-color:#38bdf8;color:#fff;}",
      ".mm-pt-btn-plot{min-height:30px;background:#0369a1;color:#f8fafc;border:1px solid #38bdf8;border-radius:7px;padding:4px 11px;font-size:11px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;gap:4px;}",
      ".mm-pt-btn-retry{min-height:30px;background:#0f141e;color:#ef4444;border:1px solid #ef4444;border-radius:7px;padding:4px 10px;font-size:11px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;gap:4px;}",
      ".mm-sp-viewport{position:relative;width:100%;height:clamp(290px,46dvh,420px);background:#060911;border:1px solid #1e293b;border-radius:9px;overflow:hidden;touch-action:none;user-select:none;-webkit-user-select:none;cursor:grab;}",
      ".mm-sp-viewport.expanded{height:clamp(440px,70dvh,660px);}",
      ".mm-sp-viewport.dragging{cursor:grabbing;}",
      ".mm-sp-hud-tl{position:absolute;top:8px;left:8px;z-index:4;display:inline-flex;align-items:center;gap:6px;pointer-events:none;background:rgba(6,9,17,0.86);border:1px solid rgba(56,189,248,0.28);border-radius:999px;padding:3px 9px;font-size:10.5px;font-weight:700;color:#bae6fd;}",
      ".mm-sp-hud-tr{position:absolute;top:8px;right:8px;z-index:5;display:flex;flex-direction:column;gap:5px;}",
      ".mm-sp-ctl-btn{width:34px;height:34px;border-radius:8px;background:rgba(15,20,30,0.92);border:1px solid #334155;color:#f8fafc;font-size:15px;font-weight:800;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;touch-action:manipulation;}",
      ".mm-sp-ctl-btn:hover,.mm-sp-ctl-btn:active{border-color:#38bdf8;background:#1e293b;color:#38bdf8;}",
      ".mm-sp-ctl-btn.fit{font-size:10.5px;font-weight:800;}",
      "#mm-sp-svg .mm-sp-lbl-crowded{opacity:0;transition:opacity 0.16s ease;}",
      "#mm-sp-svg[data-zoomed-labels='1'] .mm-sp-lbl-crowded{opacity:1;}",
      "#mm-pt-expand-modal{position:fixed;inset:0;z-index:9900;background:rgba(6,9,17,0.88);backdrop-filter:blur(8px);display:none;align-items:center;justify-content:center;padding:12px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#f8fafc;}",
      "#mm-pt-expand-modal.open{display:flex;}",
      ".mm-pt-exp-card{width:min(760px,96vw);max-height:90dvh;background:#141b29;border:1px solid #334155;border-radius:14px;overflow:hidden;display:flex;flex-direction:column;box-shadow:0 24px 64px rgba(0,0,0,0.85);}",
      ".mm-pt-exp-hdr{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 13px;background:#0f141e;border-bottom:1px solid #1e293b;}",
      ".mm-pt-exp-body{padding:12px;overflow-y:auto;display:flex;flex-direction:column;gap:10px;}",
      ".mm-pt-exp-ftr{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 13px;background:#0f141e;border-top:1px solid #1e293b;}",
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
        '<header class="mm-pt-hdr">' +
          '<div style="display:flex;align-items:center;gap:9px;min-width:0;flex:1;">' +
            '<button id="mm-pt-back" type="button" class="mm-pt-back-btn" aria-label="Back to Live Mesh Map">' + ico("arrow_back", 18) + "</button>" +
            '<div style="display:flex;flex-direction:column;min-width:0;">' +
              '<div style="font-size:15.5px;font-weight:700;color:#f8fafc;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Past Node Tracing</div>' +
              '<div id="mm-pt-sub" style="font-size:11.5px;color:#94a3b8;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Sweep History &amp; Topology</div>' +
            "</div>" +
          "</div>" +
          '<div style="display:flex;align-items:center;gap:7px;flex-shrink:0;">' +
            '<span id="mm-pt-radio-pill" class="mm-pt-radio-pill" role="status">' +
              '<span style="width:7px;height:7px;border-radius:50%;background:#10b981;flex-shrink:0;"></span>' +
              '<span id="mm-pt-radio-lbl" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">Standby</span>' +
            "</span>" +
            '<button id="mm-pt-close" type="button" aria-label="Close" style="background:#141b29;border:1px solid #334155;border-radius:8px;color:#cbd5e1;cursor:pointer;width:36px;height:36px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;">' + ico("close", 16) + "</button>" +
          "</div>" +
        "</header>" +
        '<div id="mm-pt-active-strip" class="mm-pt-active-strip">' +
          '<div style="display:flex;align-items:center;gap:7px;min-width:0;flex:1;">' +
            '<span style="width:8px;height:8px;border-radius:50%;background:#e879f9;box-shadow:0 0 7px #e879f9;flex-shrink:0;"></span>' +
            '<span id="mm-pt-active-strip-txt" style="font-size:11.5px;font-weight:700;color:#fae8ff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></span>' +
          "</div>" +
          '<button id="mm-pt-unmap-hdr" type="button" class="mm-pt-btn-sm" style="background:#701a75;border-color:#f0abfc;color:#fae8ff;padding:4px 10px;flex-shrink:0;white-space:nowrap;">&#10005; Deselect Map</button>' +
        "</div>" +
        '<div class="mm-pt-body">' +
          '<div class="mm-pt-filter-stack">' +
            '<div class="mm-pt-search-box">' +
              '<span style="color:#94a3b8;display:inline-flex;">' + ico("search", 16) + "</span>" +
              '<input id="mm-pt-q" type="text" aria-label="Filter past traces" placeholder="Filter by node name, ID, or relay..." />' +
            "</div>" +
            '<div id="mm-pt-tabs" role="tablist" aria-label="Trace history filter" class="mm-pt-seg3">' +
              '<button type="button" class="mm-pt-seg3-btn active" data-tab="all" role="tab" aria-selected="true">All (0)</button>' +
              '<button type="button" class="mm-pt-seg3-btn" data-tab="sweeps" role="tab" aria-selected="false">Sweeps (0)</button>' +
              '<button type="button" class="mm-pt-seg3-btn" data-tab="single" role="tab" aria-selected="false">Single (0)</button>' +
            "</div>" +
          "</div>" +
          '<section class="mm-pt-section-card mm-hud-box" id="mm-pt-chart-wrap" aria-label="Sweeps Timeline"></section>' +
          '<div class="mm-pt-hop-box" id="mm-pt-hop-detail" style="display:none;"></div>' +
          '<section class="mm-pt-section-card mm-hud-box" id="mm-pt-spider-wrap" aria-label="Mesh Topology"></section>' +
          '<section class="mm-pt-list-card" id="mm-pt-list-card" aria-label="Recorded sweeps and traces">' +
            '<button id="mm-pt-list-toggle" type="button" class="mm-pt-list-hdr" aria-expanded="true" aria-controls="mm-pt-list">' +
              '<span style="display:inline-flex;align-items:center;gap:6px;min-width:0;">' +
                '<span style="display:inline-flex;flex-shrink:0;">' + ico("route", 15) + "</span>" +
                '<span style="font-size:12px;font-weight:700;color:#38bdf8;white-space:nowrap;">Recorded Sweeps &amp; Traces</span>' +
              "</span>" +
              '<span style="display:inline-flex;align-items:center;gap:5px;color:#f8fafc;flex-shrink:0;">' +
                '<span id="mm-pt-list-badge" style="font-family:ui-monospace,monospace;font-size:11px;font-weight:600;">0 Recent</span>' +
                '<span id="mm-pt-list-chev" style="display:inline-flex;color:#38bdf8;transition:transform 0.15s ease;">' + ico("expand_more", 15) + "</span>" +
              "</span>" +
            "</button>" +
            '<div class="mm-pt-list" id="mm-pt-list"></div>' +
          "</section>" +
        "</div>" +
      "</div>";
    document.body.appendChild(modal);

    // Dedicated Expanded Graph Modal (Timeline / Spiderweb / 5-Axis Radar)
    var expModal = document.createElement("div");
    expModal.id = "mm-pt-expand-modal";
    expModal.setAttribute("role", "dialog");
    expModal.setAttribute("aria-modal", "true");
    expModal.setAttribute("aria-labelledby", "mm-pt-exp-title");
    expModal.innerHTML =
      '<div class="mm-pt-exp-card">' +
        '<header class="mm-pt-exp-hdr">' +
          '<div style="display:flex;align-items:center;gap:8px;min-width:0;">' +
            '<span style="color:#38bdf8;display:inline-flex;">' + ico("analytics", 18) + "</span>" +
            '<div style="min-width:0;">' +
              '<h2 id="mm-pt-exp-title" style="margin:0;font-size:14px;font-weight:700;color:#f8fafc;">Expanded Graph</h2>' +
              '<p id="mm-pt-exp-sub" style="margin:2px 0 0 0;font-family:ui-monospace,monospace;font-size:11px;color:#34d399;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></p>' +
            "</div>" +
          "</div>" +
          '<button id="mm-pt-exp-close" type="button" aria-label="Close expanded graph" style="width:34px;height:34px;border-radius:8px;background:#060911;border:1px solid #334155;color:#cbd5e1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;">' + ico("close", 16) + "</button>" +
        "</header>" +
        '<div class="mm-pt-exp-body">' +
          '<div class="mm-pt-seg3">' +
            '<button type="button" data-exp-tab="timeline" class="mm-pt-seg3-btn active">Timeline</button>' +
            '<button type="button" data-exp-tab="spider" class="mm-pt-seg3-btn">Spiderweb</button>' +
            '<button type="button" data-exp-tab="radar" class="mm-pt-seg3-btn">5-Axis Radar</button>' +
          "</div>" +
          '<div id="mm-pt-exp-content"></div>' +
        "</div>" +
        '<footer class="mm-pt-exp-ftr">' +
          '<button id="mm-pt-exp-close-ftr" type="button" class="mm-pt-btn-sec">Close</button>' +
          '<button id="mm-pt-exp-load-sw" type="button" class="mm-pt-btn-pri" style="flex:0 0 auto;">' + ico("map", 14) + "<span>Load Sweep on Map</span></button>" +
        "</footer>" +
      "</div>";
    document.body.appendChild(expModal);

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
      "</label>" +
      '<button id="mm-pt-reopen" type="button" class="mm-pt-btn-sm" style="border-color:#38bdf8;color:#bae6fd;padding:4px 8px;flex-shrink:0;">Web</button>' +
      '<button id="mm-pt-clr-map" type="button" class="mm-pt-btn-sm" style="background:#701a75;border-color:#f0abfc;color:#fff;padding:4px 8px;flex-shrink:0;">&#10005;</button>';
    var pillStack = document.getElementById("mmTopPillStack");
    (pillStack || document.body).appendChild(banner);

    document.getElementById("mm-pt-isolate").onchange = function (e) {
      state.isolateRoute = e.target.checked;
      syncLayerVisibility();
    };
    document.getElementById("mm-pt-reopen").onclick = function () { openModal(); };
    document.getElementById("mm-pt-clr-map").onclick = function () { clearMapHighlight(); };
    document.getElementById("mm-pt-unmap-hdr").onclick = function () { clearMapHighlight(); };
    document.getElementById("mm-pt-back").onclick = closeModal;
    document.getElementById("mm-pt-close").onclick = closeModal;

    document.getElementById("mm-pt-exp-close").onclick = closeExpandModal;
    document.getElementById("mm-pt-exp-close-ftr").onclick = closeExpandModal;
    expModal.addEventListener("click", function (e) { if (e.target === expModal) closeExpandModal(); });
    expModal.querySelectorAll("[data-exp-tab]").forEach(function (btn) {
      btn.onclick = function () {
        state.expandModalTab = btn.getAttribute("data-exp-tab") || "timeline";
        renderExpandModalContent();
      };
    });
    document.getElementById("mm-pt-exp-load-sw").onclick = function () {
      var sweeps = (state.data && state.data.sweeps) || [];
      var swObj = (state.selectedSweepId && sweeps.find(function (s) { return s.id === state.selectedSweepId; })) || sweeps[0];
      if (!swObj) return;
      var swTraces = getTracesForSweep(swObj);
      closeExpandModal();
      highlightTracesOnMap("sw:" + swObj.id, swTraces, "Auto-Trace Sweep (" + swTraces.length + " routes)", swObj);
    };

    var listToggle = document.getElementById("mm-pt-list-toggle");
    var listCard = document.getElementById("mm-pt-list-card");
    if (listToggle && listCard) {
      listToggle.onclick = function () {
        state.listCollapsed = listCard.classList.toggle("collapsed");
        listToggle.setAttribute("aria-expanded", state.listCollapsed ? "false" : "true");
        var ch = document.getElementById("mm-pt-list-chev");
        if (ch) ch.style.transform = state.listCollapsed ? "rotate(-90deg)" : "rotate(0deg)";
      };
    }
    modal.addEventListener("click", function (e) { if (e.target === modal) closeModal(); });

    window.addEventListener("resize", function () {
      if (state.open) renderModalContent();
      if (state.expandModalOpen) renderExpandModalContent();
    });

    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        if (state.expandModalOpen) closeExpandModal();
        else if (state.open) closeModal();
        else if (state.activeMapKey) clearMapHighlight();
      }
    });

    var tabBtns = modal.querySelectorAll("#mm-pt-tabs [data-tab]");
    for (var i = 0; i < tabBtns.length; i++) {
      tabBtns[i].onclick = function () {
        state.tab = this.getAttribute("data-tab");
        state.selectedSweepId = null;
        tabBtns.forEach(function (b) {
          var isA = b.getAttribute("data-tab") === state.tab;
          b.classList.toggle("active", isA);
          b.setAttribute("aria-selected", isA ? "true" : "false");
        });
        renderModalContent();
      };
    }

    document.getElementById("mm-pt-q").oninput = function (e) {
      state.query = (e.target.value || "").trim().toLowerCase();
      renderModalContent();
    };
  }

  function csvCell(val) {
    var s = String(val == null ? "" : val);
    if (/^[=+\-@\t\r]/.test(s)) {
      s = "'" + s;
    }
    return '"' + s.replace(/"/g, '""') + '"';
  }

  async function runExportCsv() {
    var exportList = filteredTraces();
    if (!exportList.length) exportList = state.data.traces || [];
    var rows = ["timestamp_iso,kind,radio,origin,destination,hops,dist_km,path"];
    exportList.forEach(function (t) {
      var chain = (t.path_labels || t.path || []).join(" -> ");
      rows.push([
        new Date(toSec(t.ts) * 1000).toISOString(),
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
  }

  async function runClearHistory() {
    if (!confirm("Clear all saved past traceroutes and sweep summaries?")) return;
    clearMapHighlight();
    await fetch("/api/trace-history/clear", { method: "POST" });
    await fetchHistory();
    renderModalContent();
  }

  function filteredTraces(tabOverride) {
    var activeTab = tabOverride || state.tab;
    var nowSec = Date.now() / 1000;
    var q = state.query;
    return (state.data.traces || []).filter(function (t) {
      var tSec = toSec(t.ts);
      if (state.winSec > 0 && (nowSec - tSec) > state.winSec) return false;
      var k = t.kind || "single";
      if (activeTab === "single" && k !== "single") return false;
      if (activeTab === "sweeps" && state.selectedSweepId && t.sweep_id !== state.selectedSweepId) return false;
      if (activeTab === "sweeps" && !state.selectedSweepId && k !== "auto") return false;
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

  function filteredSweeps() {
    var nowSec = Date.now() / 1000;
    var q = state.query;
    return (state.data.sweeps || []).filter(function (sw) {
      var ts = toSec(sw.ended_at || sw.endedAt || sw.started_at || sw.startedAt || 0);
      if (state.winSec > 0 && ts > 0 && (nowSec - ts) > state.winSec) return false;
      if (q) {
        var hay = [sw.id, sw.mode, sw.radio, sw.connectedness && sw.connectedness.tier]
          .join(" ")
          .toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
  }

  function collectFailedTraces(existingTraces) {
    var out = [];
    var seenDest = new Set();
    (existingTraces || []).forEach(function (t) {
      if (t && t.status === "failed") {
        var dst = String(t.dest || t.destId || "").toLowerCase();
        if (dst) seenDest.add(dst);
        out.push(t);
      }
    });

    if (state.tab === "sweeps") return out;

    var api = window.MeshMapsTopologyAPI;
    var snap = (api && typeof api.getSnapshot === "function") ? api.getSnapshot() : null;
    if (!snap || !(snap.routes instanceof Map)) return out;

    var nmap = snap.nodeMap instanceof Map ? snap.nodeMap : new Map();
    var originNd = snap.originId ? (nmap.get(snap.originId) || null) : null;
    var originLbl = (originNd && (originNd.shortName || originNd.name)) || snap.originLabel || "Local";
    var q = state.query;

    snap.routes.forEach(function (rt, dstId) {
      if (!rt || rt.mode !== "failed") return;
      var low = String(dstId).toLowerCase();
      if (seenDest.has(low)) return;
      var nd = nmap.get(dstId) || nmap.get(low) || null;
      var dstName = (nd && (nd.name || nd.shortName)) || resolveLabel(dstId);
      var pathIds = Array.isArray(rt.pathIds) && rt.pathIds.length >= 2 ? rt.pathIds : [snap.originId || "local", dstId];
      var pathLbls = pathIds.map(function (pid) { return resolveLabel(pid); });
      if (q) {
        var hay = [dstId, dstName, originLbl].concat(pathIds, pathLbls).join(" ").toLowerCase();
        if (hay.indexOf(q) === -1) return;
      }
      seenDest.add(low);
      out.push({
        id: "failed_" + dstId,
        dest: dstId,
        destId: dstId,
        destNum: parseNodeNum(dstId, nd),
        dest_name: dstName,
        origin_short: originLbl,
        path: pathIds,
        path_labels: pathLbls,
        ts: rt.updated || Math.floor(Date.now() / 1000),
        status: "failed",
        reason: rt.reason || "Timeout",
        kind: "single"
      });
    });

    return out;
  }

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

    var multiHopTotal = (traces || []).filter(function (t) { return (t.path || []).length >= 3; }).length;
    nodesById.forEach(function (nd) {
      if (nd.downstream.size >= 2 || (multiHopTotal > 0 && nd.downstream.size >= 1 && (nd.downstream.size / multiHopTotal) >= 0.34)) {
        nd.isKing = true;
      }
    });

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

  function computeSweepScore(sw) {
    if (!sw) return 0;
    if (sw.connectedness && typeof sw.connectedness.score === "number") return Math.max(0, Math.min(100, Math.round(sw.connectedness.score)));
    if (typeof sw.connectedness_score === "number") return Math.max(0, Math.min(100, Math.round(sw.connectedness_score)));
    if (typeof sw.score === "number") return Math.max(0, Math.min(100, Math.round(sw.score)));
    var ok = sw.success_count != null ? Number(sw.success_count) : Number(sw.tracedOk || 0);
    var tot = Number(sw.total_targets || sw.total || Math.max(ok, 1));
    return Math.max(0, Math.min(100, Math.round((ok / Math.max(1, tot)) * 100)));
  }

  function bindTimelineTooltips(rootEl) {
    var tip = document.getElementById("mm-pt-tip");
    if (!rootEl || !tip) return;
    var hideTip = function () { tip.style.display = "none"; };
    rootEl.querySelectorAll("[data-tip]").forEach(function (el) {
      el.addEventListener("mouseenter", function (ev) {
        var txt = this.getAttribute("data-tip");
        if (!txt) return;
        tip.textContent = txt;
        tip.style.display = "block";
        tip.style.left = Math.min(window.innerWidth - 260, Math.max(8, ev.clientX + 12)) + "px";
        tip.style.top = Math.min(window.innerHeight - 60, Math.max(8, ev.clientY - 34)) + "px";
      });
      el.addEventListener("mousemove", function (ev) {
        if (tip.style.display !== "block") return;
        tip.style.left = Math.min(window.innerWidth - 260, Math.max(8, ev.clientX + 12)) + "px";
        tip.style.top = Math.min(window.innerHeight - 60, Math.max(8, ev.clientY - 34)) + "px";
      });
      el.addEventListener("mouseleave", hideTip);
    });
    var scroller = rootEl.querySelector(".mm-pt-scroll-x");
    if (scroller) scroller.addEventListener("scroll", hideTip);
  }

  function buildSweepScoreTimelineSvg(sweeps, traces, targetW, expanded) {
    var swChron = (sweeps || []).slice().sort(function (a, b) {
      var ta = toSec(a.ended_at || a.endedAt || a.started_at || a.startedAt || 0);
      var tb = toSec(b.ended_at || b.endedAt || b.started_at || b.startedAt || 0);
      return ta - tb;
    });
    if (!swChron.length) return "";

    var rawNodes = [];
    var isSingleProgression = swChron.length === 1;
    var winTag = winLabelText().toUpperCase();
    var leftHudTitle = "SWEEP // " + winTag;

    if (isSingleProgression) {
      var onlySw = swChron[0];
      var swFinalScore = computeSweepScore(onlySw);
      var swStartTs = toSec(onlySw.started_at || onlySw.startedAt || 0);
      var swEndTs = toSec(onlySw.ended_at || onlySw.endedAt || swStartTs || 0);
      var allPool = (traces && traces.length) ? traces : ((state.data && state.data.traces) || []);
      var swTraces = allPool.filter(function (t) {
        if (!t || t.status === "failed") return false;
        if (t.sweep_id === onlySw.id) return true;
        var tTs = toSec(t.ts);
        return (t.kind || "single") === "auto" && swStartTs > 0 && tTs >= (swStartTs - 15) && tTs <= (swEndTs + 45);
      }).slice().sort(function (a, b) {
        return toSec(a.ts) - toSec(b.ts);
      });
      leftHudTitle = "SWEEP #1 // " + (swTraces.length ? (swTraces.length + " ROUTES") : winTag);
      if (swTraces.length >= 2) {
        var denom = Math.max(1, swTraces.length);
        for (var si = 0; si < swTraces.length; si++) {
          var trItem = swTraces[si];
          var isLastTr = (si === swTraces.length - 1);
          var frac = (si + 1) / denom;
          var hopBonus = Math.max(0, Math.min(8, (3 - Math.min(3, Number(trItem.hops || 0))) * 2));
          var stepScore = isLastTr
            ? swFinalScore
            : Math.max(6, Math.min(swFinalScore, Math.round(swFinalScore * (0.28 + 0.72 * Math.pow(frac, 0.78)) + (hopBonus - 3))));
          rawNodes.push({
            sw: onlySw,
            tr: trItem,
            idx: si,
            ts: toSec(trItem.ts) || swEndTs,
            score: stepScore,
            isActive: isLastTr,
            lbl: resolveLabel(trItem.dest || trItem.destId, trItem.dest_short)
          });
        }
      } else {
        var anchorTs = (swStartTs > 0 && swStartTs < swEndTs - 5) ? swStartTs : Math.max(0, (swEndTs || Math.floor(Date.now() / 1000)) - 60);
        rawNodes.push({
          sw: onlySw,
          tr: null,
          idx: 0,
          ts: anchorTs,
          score: swFinalScore,
          isActive: false,
          isAnchor: true,
          lbl: "Start"
        });
        rawNodes.push({
          sw: onlySw,
          tr: swTraces[0] || null,
          idx: 1,
          ts: swEndTs || (anchorTs + 60),
          score: swFinalScore,
          isActive: true,
          lbl: fmtShortTime(swEndTs) || "S#1"
        });
      }
    } else {
      var activeSwObj = (state.selectedSweepId && swChron.find(function (s) { return s.id === state.selectedSweepId; })) || swChron[swChron.length - 1];
      rawNodes = swChron.map(function (sw, idx) {
        var tSw = toSec(sw.ended_at || sw.endedAt || sw.started_at || sw.startedAt || 0);
        var scSw = computeSweepScore(sw);
        return {
          sw: sw,
          tr: null,
          idx: idx,
          ts: tSw,
          score: scSw,
          isActive: activeSwObj && sw.id === activeSwObj.id,
          lbl: tSw ? fmtShortTime(tSw) : ("S#" + (idx + 1))
        };
      });
    }

    var baseW = expanded ? Math.max(340, Math.round(targetW || 640)) : Math.max(320, Math.round(targetW || 520));
    var zoom = expanded ? 1 : Math.max(1, Number(state.timelineZoom || 1));
    var minContentW = state.timelineEven ? Math.max(baseW, rawNodes.length * 52 + 84) : Math.max(baseW, rawNodes.length * 30 + 68);
    var W = Math.round(minContentW * zoom);
    var H = expanded ? 210 : 128;
    var padL = 30, padR = 18, padT = expanded ? 32 : 22, padB = expanded ? 46 : 26;
    var plotW = Math.max(140, W - padL - padR);
    var plotH = Math.max(48, H - padT - padB);
    var innerPad = Math.min(26, plotW * 0.08);
    var usableW = Math.max(60, plotW - innerPad * 2);

    var validTs = rawNodes.map(function (n) { return n.ts; }).filter(function (v) { return v > 0; });
    var minTs = validTs.length ? Math.min.apply(null, validTs) : 0;
    var maxTs = validTs.length ? Math.max.apply(null, validTs) : 0;
    var spanTs = maxTs - minTs;
    var useEven = Boolean(state.timelineEven) || spanTs < 15 || rawNodes.length <= 1;

    var pts = rawNodes.map(function (n, idx) {
      var x = useEven
        ? (rawNodes.length <= 1 ? (padL + plotW / 2) : (padL + innerPad + (idx / (rawNodes.length - 1)) * usableW))
        : (padL + innerPad + ((Math.max(minTs, n.ts) - minTs) / spanTs) * usableW);
      var y = padT + plotH - (n.score / 100) * plotH;
      return Object.assign({}, n, { x: x, y: y });
    });

    // Ensure adjacent non-identical points stay visually clickable
    for (var gi = 1; gi < pts.length; gi++) {
      if (pts[gi].x - pts[gi - 1].x < 10) {
        pts[gi].x = Math.min(W - padR - 4, pts[gi - 1].x + 10);
      }
    }

    var basePt = pts[0];
    var peakScore = pts.reduce(function (m, p) { return Math.max(m, p.score); }, 0);
    var deltaPeak = peakScore - basePt.score;
    var deltaHud = (deltaPeak >= 0 ? "+" : "") + deltaPeak;
    var activePt = pts.find(function (p) { return p.isActive; }) || pts[pts.length - 1];

    var yForScore = function (sc) { return padT + plotH - (Math.max(0, Math.min(100, sc)) / 100) * plotH; };
    var polyPts = pts.map(function (p) { return p.x.toFixed(1) + "," + p.y.toFixed(1); }).join(" ");
    var areaPts = pts[0].x.toFixed(1) + "," + (padT + plotH).toFixed(1) + " " + polyPts + " " + pts[pts.length - 1].x.toFixed(1) + "," + (padT + plotH).toFixed(1);
    var svgWAttr = (!expanded && W > baseW + 8) ? ('width="' + W + '" style="width:' + W + 'px;min-width:100%;height:' + (expanded ? "224px" : "136px") + ';display:block;"') : ('style="width:100%;height:' + (expanded ? "224px" : "136px") + ';display:block;"');

    var out = [];
    out.push('<div class="mm-pt-scroll-x"><svg viewBox="0 0 ' + W + " " + H + '" ' + svgWAttr + ' aria-label="Connectedness score timeline across sweeps">');
    // Tactical Corner Brackets & HUD Header
    out.push('<path d="M7,14 L7,6 L15,6 M' + (W - 7) + ',14 L' + (W - 7) + ',6 L' + (W - 15) + ',6 M7,' + (H - 14) + ' L7,' + (H - 6) + ' L15,' + (H - 6) + ' M' + (W - 7) + ',' + (H - 14) + ' L' + (W - 7) + ',' + (H - 6) + ' L' + (W - 15) + ',' + (H - 6) + '" fill="none" stroke="#38bdf8" stroke-opacity="0.55" stroke-width="1.2"></path>');
    out.push('<text x="' + padL + '" y="15" fill="#38bdf8" font-size="' + (expanded ? "8.5" : "7.5") + '" font-weight="700" font-family="monospace">' + escHtml(leftHudTitle) + "</text>");
    out.push('<text x="' + (W - padR) + '" y="15" text-anchor="end" fill="#34d399" font-size="' + (expanded ? "8.5" : "7.5") + '" font-weight="700" font-family="monospace">PEAK ' + peakScore + " (" + deltaHud + ")</text>");

    // Horizontal & Vertical Tactical Grid
    [100, 75, 50].forEach(function (tick) {
      var gy = yForScore(tick).toFixed(1);
      out.push('<line x1="' + padL + '" y1="' + gy + '" x2="' + (W - padR) + '" y2="' + gy + '" stroke="#1e293b" stroke-dasharray="2 2"></line>');
      out.push('<text x="' + (padL - 5) + '" y="' + (Number(gy) + 3).toFixed(1) + '" text-anchor="end" fill="#64748b" font-size="' + (expanded ? "8" : "7.5") + '" font-weight="600" font-family="monospace">' + tick + "</text>");
    });
    out.push('<line x1="' + padL + '" y1="' + (padT + plotH).toFixed(1) + '" x2="' + (W - padR) + '" y2="' + (padT + plotH).toFixed(1) + '" stroke="#334155"></line>');
    if (expanded) {
      out.push('<text x="' + (padL - 5) + '" y="' + (padT + plotH + 3).toFixed(1) + '" text-anchor="end" fill="#64748b" font-size="8" font-family="monospace">0</text>');
    }
    pts.forEach(function (p) {
      out.push('<line x1="' + p.x.toFixed(1) + '" y1="' + padT + '" x2="' + p.x.toFixed(1) + '" y2="' + (padT + plotH).toFixed(1) + '" stroke="#1e293b" stroke-width="0.8"></line>');
    });

    // Baseline Reference
    out.push('<line x1="' + padL + '" y1="' + basePt.y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + basePt.y.toFixed(1) + '" stroke="#fbbf24" stroke-opacity="0.38" stroke-width="1.1" stroke-dasharray="3 2"></line>');

    // Trend Line & Area
    if (pts.length >= 2) {
      out.push('<polygon points="' + areaPts + '" fill="#22d3ee" fill-opacity="0.13"></polygon>');
      out.push('<polyline points="' + polyPts + '" fill="none" stroke="#38bdf8" stroke-width="' + (expanded ? "2.4" : "2") + '" stroke-linecap="round" stroke-linejoin="round"></polyline>');
    }

    // Active Vertical Guide + Points + Time Axis
    var lastTimeX = -999;
    pts.forEach(function (p, pidx) {
      var isAct = Boolean(activePt && p === activePt);
      var col = p.tr ? hopColor(p.tr.hops) : (p.idx === 0 ? "#fbbf24" : (p.score >= 80 ? "#34d399" : "#22d3ee"));
      if (isAct) {
        out.push('<line x1="' + p.x.toFixed(1) + '" y1="' + (padT - 2) + '" x2="' + p.x.toFixed(1) + '" y2="' + (padT + plotH).toFixed(1) + '" stroke="#34d399" stroke-opacity="0.55" stroke-dasharray="2 2"></line>');
        out.push('<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' + (expanded ? "9.5" : "8") + '" fill="none" stroke="#34d399" stroke-opacity="0.35" stroke-width="1.1"></circle>');
        out.push('<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' + (expanded ? "5.2" : "4.4") + '" fill="#10b981" stroke="#f8fafc" stroke-width="1.8"></circle>');
        out.push('<text x="' + p.x.toFixed(1) + '" y="' + Math.max(14, p.y - (expanded ? 12 : 9)).toFixed(1) + '" text-anchor="middle" fill="#34d399" font-size="' + (expanded ? "10" : "8.5") + '" font-weight="700" font-family="monospace">' + p.score + "</text>");
      } else {
        out.push('<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' + (expanded ? "4.5" : "3.5") + '" fill="#060911" stroke="' + col + '" stroke-width="1.8"></circle>');
        if (expanded) {
          out.push('<text x="' + p.x.toFixed(1) + '" y="' + Math.max(14, p.y - 10).toFixed(1) + '" text-anchor="middle" fill="' + col + '" font-size="8.5" font-weight="700" font-family="monospace">' + (p.tr ? p.lbl : p.score) + "</text>");
        }
      }

      if (!p.isAnchor) {
        var tipText;
        var hitAttr;
        if (p.tr && !isAct) {
          var chainTxt = (p.tr.path || []).map(function (id, ci) { return resolveLabel(id, p.tr.path_labels && p.tr.path_labels[ci]); }).join(" \u2192 ");
          tipText = chainTxt + " \u00B7 " + (p.tr.hops || 0) + "H \u00B7 " + fmtShortTime(p.tr.ts);
          hitAttr = 'data-trid="' + escHtml(p.tr.id) + '"';
        } else {
          var okCnt = p.sw.success_count != null ? p.sw.success_count : (p.sw.tracedOk || 0);
          var swNum = isSingleProgression ? 1 : (pidx + 1);
          tipText = "Sweep #" + swNum + " \u00B7 " + fmtShortTime(p.ts) + " \u00B7 " + p.score + "/100 (" + okCnt + " reached)";
          hitAttr = 'data-swid="' + escHtml(p.sw.id) + '"';
        }
        out.push('<circle ' + hitAttr + ' data-tip="' + escHtml(tipText) + '" cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="14" fill="transparent" style="cursor:pointer;"></circle>');
      }

      if ((p.x - lastTimeX) >= 44 || isAct || p.idx === 0) {
        lastTimeX = p.x;
        var tLbl = p.isAnchor ? (p.ts ? fmtShortTime(p.ts) : "Start") : (p.ts ? fmtShortTime(p.ts) : ("S#" + (pidx + 1)));
        out.push('<text x="' + p.x.toFixed(1) + '" y="' + (H - (expanded ? 22 : 10)).toFixed(1) + '" text-anchor="middle" fill="' + (isAct ? "#34d399" : "#94a3b8") + '" font-size="' + (expanded ? "9" : "8") + '" font-weight="' + (isAct ? "700" : "600") + '" font-family="monospace">' + escHtml(tLbl) + "</text>");
      }
    });

    out.push("</svg></div>");
    return out.join("");
  }

  function buildTimelineSvgMarkup(traces, sweeps, targetW, expanded) {
    if (state.tab === "sweeps" && Array.isArray(sweeps) && sweeps.length > 0) {
      return buildSweepScoreTimelineSvg(sweeps, traces, targetW, expanded);
    }
    if ((!traces || !traces.length) && state.tab !== "single" && Array.isArray(sweeps) && sweeps.length > 0) {
      return buildSweepScoreTimelineSvg(sweeps, traces, targetW, expanded);
    }
    if (!traces || !traces.length) return "";
    var chron = traces.slice().sort(function (a, b) {
      return (toSec(a.ts) - toSec(b.ts)) || String(a.id || "").localeCompare(String(b.id || ""));
    });
    var idxById = {};
    chron.forEach(function (t, idx) { idxById[t.id] = idx; });

    var rawMinTs = toSec(chron[0].ts);
    var rawMaxTs = toSec(chron[chron.length - 1].ts);
    var minTs = rawMinTs;
    var maxTs = rawMaxTs;
    if (maxTs - minTs < 60) { minTs -= 60; maxTs += 60; }
    else { var padTsec = (maxTs - minTs) * 0.06; minTs -= padTsec; maxTs += padTsec; }
    var span = Math.max(1, maxTs - minTs);

    var candidateSweeps = [];
    if (state.tab !== "single") {
      (sweeps || []).forEach(function (sw) {
        if (state.tab === "sweeps" && state.selectedSweepId && sw.id !== state.selectedSweepId) return;
        var sEnd = toSec(sw.ended_at || sw.endedAt || sw.last_activity || 0);
        var sStart = toSec(sw.started_at || sw.startedAt || sEnd || 0);
        if (!sEnd) sEnd = sStart;
        if (!sStart || !sEnd) return;
        if (state.timelineEven) {
          var firstIdx = -1, lastIdx = -1;
          for (var ci = 0; ci < chron.length; ci++) {
            var ct = chron[ci];
            var cTs = toSec(ct.ts);
            if (ct.sweep_id === sw.id || ((ct.kind || "single") === "auto" && sStart > 0 && cTs >= (sStart - 15) && cTs <= (sEnd + 45))) {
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
    var baseW = Math.max(300, targetW || 560);
    var W = expanded
      ? Math.round(Math.max(baseW, chron.length * 36 + 90))
      : (state.timelineEven
          ? Math.round(Math.max(baseW, chron.length * 48 + 84) * Math.max(1, state.timelineZoom > 1 ? state.timelineZoom * 0.65 : 1))
          : Math.round(Math.max(baseW, Math.min(chron.length * 26, baseW * 1.35)) * state.timelineZoom));
    var H = expanded ? 280 : (hasSweeps ? 228 : 210);
    var padL = 56, padR = 24, padT = hasSweeps ? 42 : 24, padB = 34;
    var plotW = Math.max(120, W - padL - padR);
    var plotH = H - padT - padB;

    function xOfTs(ts) { return padL + (((toSec(ts)) - minTs) / span) * plotW; }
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
      { x1: 0, y1: 0, x2: padL - 2, y2: H },
      { x1: padL - 2, y1: 2, x2: padL + 108, y2: 18 },
      { x1: W - padR - 92, y1: 2, x2: W, y2: 18 }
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
          '<rect data-swid="' + escHtml(b.sw.id) + '" x="' + b.sx1.toFixed(1) + '" y="' + (padT - 6) + '" width="' + (b.sx2 - b.sx1).toFixed(1) + '" height="' + (plotH + 10) + '" rx="5" fill="' + (b.isSelSw ? "rgba(192,132,252,0.24)" : "rgba(168,85,247,0.12)") + '" stroke="rgba(192,132,252,0.4)" stroke-dasharray="4,3" style="cursor:pointer;" />'
        );
      });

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
            '<text x="' + lx.toFixed(1) + '" y="16" fill="' + (cl.selBand ? "#f0abfc" : "#d8b4fe") + '" font-size="10.5" font-weight="700" text-anchor="middle" stroke="#060911" stroke-width="3" stroke-linejoin="round" style="paint-order:stroke fill;pointer-events:none;">' + escHtml(cl.txt) + "</text>"
          );
        }
      });
    }

    var gridSvg = [];
    var yLabels = ["0 Hop", "1 Hop", "2 Hops", "3 Hops", "4+ Hops"];
    for (var h = 0; h <= 4; h++) {
      var yy = yOf(h).toFixed(1);
      gridSvg.push('<line x1="' + padL + '" y1="' + yy + '" x2="' + (W - padR) + '" y2="' + yy + '" stroke="#1e293b" stroke-width="1" stroke-dasharray="2,2" />');
      gridSvg.push('<text x="' + (padL - 8) + '" y="' + (Number(yy) + 4) + '" fill="#64748b" font-size="10.5" font-weight="600" font-family="monospace" text-anchor="end">' + yLabels[h] + "</text>");
    }

    var sampleTickW = Math.max(
      estSvgTextWidth(fmtAxisTime(rawMinTs || minTs, span), 10),
      estSvgTextWidth(fmtAxisTime(rawMaxTs || maxTs, span), 10)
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
        var halfTw = estSvgTextWidth(lblTxt, 10) / 2;
        var lx = Math.max(padL + halfTw, Math.min(W - 6 - halfTw, xxNum));
        var tBox = { x1: lx - halfTw, y1: H - 20, x2: lx + halfTw, y2: H - 3 };
        axisSvg.push('<line x1="' + xxNum.toFixed(1) + '" y1="' + (padT + plotH) + '" x2="' + xxNum.toFixed(1) + '" y2="' + (padT + plotH + 5) + '" stroke="#334155" />');
        if (!occupiedBoxes.some(function (ob) { return boxesOverlap(tBox, ob, 6); })) {
          occupiedBoxes.push(tBox);
          axisSvg.push('<text x="' + lx.toFixed(1) + '" y="' + (H - 8) + '" fill="#94a3b8" font-size="10" font-family="monospace" text-anchor="middle">' + escHtml(lblTxt) + "</text>");
        }
      });
    } else {
      for (var ti = 0; ti <= tickCount; ti++) {
        var tVal = minTs + (span * ti) / tickCount;
        var xxNum2 = xOfTs(tVal);
        var lblTxt2 = fmtAxisTime(tVal, span);
        var halfTw2 = estSvgTextWidth(lblTxt2, 10) / 2;
        var lx2 = Math.max(padL + halfTw2, Math.min(W - 6 - halfTw2, xxNum2));
        var tBox2 = { x1: lx2 - halfTw2, y1: H - 20, x2: lx2 + halfTw2, y2: H - 3 };
        axisSvg.push('<line x1="' + xxNum2.toFixed(1) + '" y1="' + (padT + plotH) + '" x2="' + xxNum2.toFixed(1) + '" y2="' + (padT + plotH + 5) + '" stroke="#334155" />');
        if (!occupiedBoxes.some(function (ob) { return boxesOverlap(tBox2, ob, 6); })) {
          occupiedBoxes.push(tBox2);
          axisSvg.push('<text x="' + lx2.toFixed(1) + '" y="' + (H - 8) + '" fill="#94a3b8" font-size="10" font-family="monospace" text-anchor="middle">' + escHtml(lblTxt2) + "</text>");
        }
      }
    }

    var selTrace = chron.find(function (t) { return t.id === state.selectedTraceId; }) || null;
    var focusDest = selTrace ? (selTrace.dest || selTrace.destId) : null;
    var polySvg = [];

    var pts = chron.map(function (t, cIdx) {
      var cx = xOfTrace(t);
      var cy = yOf(t.hops);
      var isSel = Boolean(selTrace && selTrace.id === t.id);
      var isMapped = state.activeMapKey === t.id;
      var isFocus = Boolean(focusDest && (t.dest || t.destId) === focusDest);
      var r = isSel ? 8.2 : 6.2;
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

    if (pts.length >= 2) {
      var chronPoly = pts.map(function (p) { return p.cx.toFixed(1) + "," + p.cy.toFixed(1); }).join(" ");
      var chronArea = pts[0].cx.toFixed(1) + "," + (padT + plotH).toFixed(1) + " " + chronPoly + " " + pts[pts.length - 1].cx.toFixed(1) + "," + (padT + plotH).toFixed(1);
      polySvg.push('<polygon points="' + chronArea + '" fill="#22d3ee" fill-opacity="0.08" />');
      polySvg.push('<polyline points="' + chronPoly + '" fill="none" stroke="#38bdf8" stroke-opacity="0.55" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />');
    } else if (pts.length === 1) {
      polySvg.push('<line x1="' + padL + '" y1="' + pts[0].cy.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + pts[0].cy.toFixed(1) + '" stroke="#38bdf8" stroke-opacity="0.38" stroke-width="1.4" stroke-dasharray="3 2" />');
    }
    if (focusDest) {
      var sameDest = pts.filter(function (p) { return (p.t.dest || p.t.destId) === focusDest; });
      if (sameDest.length >= 2) {
        var ptsStr = sameDest.map(function (p) { return p.cx.toFixed(1) + "," + p.cy.toFixed(1); }).join(" ");
        polySvg.push('<polyline points="' + ptsStr + '" fill="none" stroke="#38bdf8" stroke-width="2.4" stroke-dasharray="5,3" opacity="0.92" />');
      }
    }

    var dotBoxes = pts.map(function (p) {
      return { id: p.t.id, x1: p.cx - p.r - 1.5, y1: p.cy - p.r - 1.5, x2: p.cx + p.r + 1.5, y2: p.cy + p.r + 1.5 };
    });

    var drawOrder = pts.slice().sort(function (a, b) {
      var pa = a.isSel ? 3 : (a.isMapped ? 2 : (a.isFocus ? 1 : 0));
      var pb = b.isSel ? 3 : (b.isMapped ? 2 : (b.isFocus ? 1 : 0));
      return (pa - pb) || (a.cIdx - b.cIdx);
    });

    var markersSvg = [];
    var hitsSvg = [];
    drawOrder.forEach(function (p) {
      if (p.isSel || p.isMapped) {
        markersSvg.push('<circle cx="' + p.cx.toFixed(1) + '" cy="' + p.cy.toFixed(1) + '" r="13" fill="rgba(56,189,248,0.16)" stroke="' + (p.isMapped ? "#e879f9" : "#f8fafc") + '" stroke-width="2" />');
      }
      if ((p.t.kind || "single") === "auto") {
        var d = p.r * 1.18;
        var poly = [
          p.cx.toFixed(1) + "," + (p.cy - d).toFixed(1),
          (p.cx + d).toFixed(1) + "," + p.cy.toFixed(1),
          p.cx.toFixed(1) + "," + (p.cy + d).toFixed(1),
          (p.cx - d).toFixed(1) + "," + p.cy.toFixed(1)
        ].join(" ");
        markersSvg.push('<polygon points="' + poly + '" fill="' + p.col + '" stroke="#060911" stroke-width="1.8" />');
      } else {
        markersSvg.push('<circle cx="' + p.cx.toFixed(1) + '" cy="' + p.cy.toFixed(1) + '" r="' + p.r + '" fill="' + p.col + '" stroke="#060911" stroke-width="1.8" />');
      }
      var trTip = (p.t.path || []).map(function (nid, pi) { return resolveLabel(nid, p.t.path_labels && p.t.path_labels[pi]); }).join(" \u2192 ") + " \u00B7 " + (p.t.hops || 0) + "H \u00B7 " + fmtShortTime(p.t.ts);
      hitsSvg.push('<circle data-trid="' + escHtml(p.t.id) + '" data-tip="' + escHtml(trTip) + '" cx="' + p.cx.toFixed(1) + '" cy="' + p.cy.toFixed(1) + '" r="13" fill="transparent" style="cursor:pointer;" />');
    });

    var labelPriority = pts.slice().sort(function (a, b) {
      var pa = a.isSel ? 4 : (a.isMapped ? 3 : (a.isFocus ? 2 : 1));
      var pb = b.isSel ? 4 : (b.isMapped ? 3 : (b.isFocus ? 2 : 1));
      return (pb - pa) || (b.cIdx - a.cIdx);
    });

    var labelsSvg = [];
    var selLabelTopSvg = [];
    labelPriority.forEach(function (p) {
      if (!p.lbl) return;
      var fontPx = p.isSel ? 11 : 10;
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
        var txtSvg = '<text x="' + chosen.lx.toFixed(1) + '" y="' + chosen.by.toFixed(1) + '" fill="' + (p.isSel ? "#38bdf8" : (p.isMapped ? "#f0abfc" : "#e2e8f0")) + '" font-size="' + fontPx + '" font-weight="' + (p.isSel ? "800" : "700") + '" text-anchor="middle" stroke="#060911" stroke-width="3.2" stroke-linejoin="round" style="paint-order:stroke fill;pointer-events:none;">' + escHtml(p.lbl) + "</text>";
        if (p.isSel) selLabelTopSvg.push(txtSvg);
        else labelsSvg.push(txtSvg);
      } else if (p.isSel) {
        var preferBelow = hasSweeps && Number(p.t.hops || 0) >= 4;
        var fallbackBy = (!preferBelow && (aboveBaseY - fontPx >= 3)) ? aboveBaseY : belowBaseY;
        var pillBox = { x1: lx - halfW - 4, y1: fallbackBy - fontPx - 2, x2: lx + halfW + 4, y2: fallbackBy + 4 };
        occupiedBoxes.push(pillBox);
        selLabelTopSvg.push(
          '<rect x="' + pillBox.x1.toFixed(1) + '" y="' + pillBox.y1.toFixed(1) + '" width="' + (pillBox.x2 - pillBox.x1).toFixed(1) + '" height="' + (pillBox.y2 - pillBox.y1).toFixed(1) + '" rx="4" fill="rgba(6,9,17,0.95)" stroke="#38bdf8" stroke-width="1" style="pointer-events:none;" />' +
          '<text x="' + lx.toFixed(1) + '" y="' + fallbackBy.toFixed(1) + '" fill="#7dd3fc" font-size="11" font-weight="800" text-anchor="middle" style="pointer-events:none;">' + escHtml(p.lbl) + "</text>"
        );
      }
    });

    var trSvgStyle = (!expanded && W > baseW + 8) ? ('width="' + W + '" style="width:' + W + 'px;min-width:100%;height:' + H + 'px;display:block;"') : ('style="width:100%;height:' + H + 'px;display:block;"');
    return (
      '<div class="mm-pt-scroll-x"><svg viewBox="0 0 ' + W + " " + H + '" ' + trSvgStyle + ">" +
      '<path d="M7,14 L7,6 L15,6 M' + (W - 7) + ',14 L' + (W - 7) + ',6 L' + (W - 15) + ',6 M7,' + (H - 14) + ' L7,' + (H - 6) + ' L15,' + (H - 6) + ' M' + (W - 7) + ',' + (H - 14) + ' L' + (W - 7) + ',' + (H - 6) + ' L' + (W - 15) + ',' + (H - 6) + '" fill="none" stroke="#38bdf8" stroke-opacity="0.55" stroke-width="1.2" />' +
      '<text x="' + padL + '" y="14" fill="#38bdf8" font-size="8" font-weight="700" font-family="monospace">TRACES // ' + escHtml(winLabelText().toUpperCase()) + "</text>" +
      '<text x="' + (W - padR) + '" y="14" text-anchor="end" fill="#34d399" font-size="8" font-weight="700" font-family="monospace">' + chron.length + " LOGGED</text>" +
      sweepRectsSvg.join("") +
      gridSvg.join("") +
      axisSvg.join("") +
      polySvg.join("") +
      markersSvg.join("") +
      sweepLabelsSvg.join("") +
      labelsSvg.join("") +
      selLabelTopSvg.join("") +
      hitsSvg.join("") +
      "</svg></div>"
    );
  }

  function renderTimelineSvg(traces, sweeps) {
    var wrap = document.getElementById("mm-pt-chart-wrap");
    if (!wrap) return;

    var latestSw = (sweeps && sweeps.length) ? sweeps[0] : null;
    var activeSw = (state.selectedSweepId && sweeps.find(function (s) { return s.id === state.selectedSweepId; })) || latestSw;
    var baseSw = (sweeps && sweeps.length > 1) ? sweeps[sweeps.length - 1] : null;

    var winTxt = winLabelText();
    var swCountBadge = state.tab === "all"
      ? (winTxt + " \u00B7 " + traces.length + " Trace" + (traces.length === 1 ? "" : "s") + " \u00B7 " + sweeps.length + " Sweep" + (sweeps.length === 1 ? "" : "s"))
      : (winTxt + " \u00B7 " + sweeps.length + " Sweep" + (sweeps.length === 1 ? "" : "s"));

    var selSweepLbl = "No sweeps recorded";
    var deltaLbl = traces.length + " trace" + (traces.length === 1 ? "" : "s");
    var deltaCol = "#94a3b8";

    if (activeSw) {
      var activeIdx = sweeps.indexOf(activeSw);
      var swNum = Math.max(1, sweeps.length - activeIdx);
      var activeTs = activeSw.ended_at || activeSw.endedAt || activeSw.started_at || activeSw.startedAt || 0;
      selSweepLbl = "Sweep #" + swNum + (activeTs ? (" (" + fmtShortTime(activeTs) + ")") : "");

      var activeScore = (activeSw.connectedness && typeof activeSw.connectedness.score === "number")
        ? activeSw.connectedness.score
        : (typeof activeSw.score === "number" ? activeSw.score : null);
      var baseScore = (baseSw && baseSw !== activeSw && baseSw.connectedness && typeof baseSw.connectedness.score === "number")
        ? baseSw.connectedness.score
        : (baseSw && baseSw !== activeSw && typeof baseSw.score === "number" ? baseSw.score : null);

      if (activeScore !== null && baseScore !== null) {
        var diff = Math.round(activeScore - baseScore);
        var bTs = baseSw.ended_at || baseSw.endedAt || baseSw.started_at || baseSw.startedAt || 0;
        deltaLbl = (diff >= 0 ? "+" : "") + diff + " pts vs " + (bTs ? fmtShortTime(bTs) : "base");
        deltaCol = diff >= 0 ? "#34d399" : "#fb923c";
      } else if (activeScore !== null) {
        deltaLbl = "Score " + activeScore + "/100";
        deltaCol = scoreColor(activeScore);
      } else {
        var okCnt = activeSw.success_count != null ? activeSw.success_count : (activeSw.tracedOk || 0);
        deltaLbl = okCnt + " routes confirmed";
        deltaCol = "#38bdf8";
      }
    }

    var hdrHtml =
      '<span class="mm-hud-c tl"></span><span class="mm-hud-c tr"></span>' +
      '<span class="mm-hud-c bl"></span><span class="mm-hud-c br"></span>' +
      '<div class="mm-pt-sec-hdr">' +
        '<div class="mm-pt-sec-title">' +
          '<span style="color:#38bdf8;display:inline-flex;">' + ico("timeline", 17) + "</span>" +
          "<span>Sweeps Timeline</span>" +
        "</div>" +
        '<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">' +
          '<button type="button" id="mm-pt-win-cycle" class="mm-pt-pill" title="Click to cycle timeframe (All / 24h / 7d)" style="font-family:ui-monospace,monospace;">' + escHtml(swCountBadge) + "</button>" +
          '<button type="button" class="mm-pt-mini-pill' + (!state.timelineEven && state.timelineZoom === 1 ? " active" : "") + '" data-tlz="1">Fit</button>' +
          '<button type="button" class="mm-pt-mini-pill' + (!state.timelineEven && state.timelineZoom === 2 ? " active" : "") + '" data-tlz="2">2\u00D7</button>' +
          '<button type="button" class="mm-pt-mini-pill' + (!state.timelineEven && state.timelineZoom === 4 ? " active" : "") + '" data-tlz="4">4\u00D7</button>' +
          '<button type="button" class="mm-pt-mini-pill' + (state.timelineEven ? " active" : "") + '" data-tleven="1" title="Space traces evenly in chronological sequence">Spaced</button>' +
          '<button type="button" id="mm-pt-expand-timeline" class="mm-pt-icon-btn" aria-label="Expand Sweeps Timeline graph" title="Expand Sweeps Timeline">' + ico("open_in_full", 15) + "</button>" +
        "</div>" +
      "</div>";

    var chartInner = (!traces.length && (state.tab === "single" || !sweeps.length))
      ? '<div style="padding:26px 14px;text-align:center;color:#94a3b8;font-size:12px;background:#060911;border-radius:8px;border:1px dashed #1e293b;">' +
          "No confirmed traceroutes recorded for this filter yet. Run <b>Auto-Trace</b> or tap a node on the map and press <b>Trace</b>." +
        "</div>"
      : buildTimelineSvgMarkup(traces, sweeps, (wrap.clientWidth || Math.min(window.innerWidth - 36, 940)) - 26, false);

    var summaryRowHtml =
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;flex-wrap:wrap;">' +
        '<span style="color:#94a3b8;">Selected: <b id="selectedSweepLabel" style="color:#f8fafc;">' + escHtml(selSweepLbl) + "</b></span>" +
        '<span style="font-family:ui-monospace,monospace;font-size:11px;font-weight:700;color:' + deltaCol + ';font-variant-numeric:tabular-nums;">' + escHtml(deltaLbl) + "</span>" +
      "</div>";

    var footerHtml =
      '<div class="mm-pt-card-ftr">' +
        '<button type="button" id="mm-tl-load-sw" class="mm-pt-btn-pri"' + (activeSw ? "" : ' disabled style="opacity:0.48;cursor:not-allowed;"') + ">" +
          ico("map", 15) +
          "<span>Load Sweep on Map</span>" +
        "</button>" +
        '<button type="button" id="mm-pt-export" class="mm-pt-btn-sec">' +
          ico("download", 14) +
          "<span>Export</span>" +
        "</button>" +
        '<button type="button" id="mm-pt-clear" class="mm-pt-btn-danger" aria-label="Clear history">' +
          ico("delete_sweep", 14) +
          "<span>Clear</span>" +
        "</button>" +
      "</div>";

    wrap.innerHTML =
      hdrHtml +
      '<div class="mm-pt-sec-body">' +
        chartInner +
        summaryRowHtml +
        footerHtml +
      "</div>";

    bindTimelineControls(wrap, traces, sweeps);
  }

  function bindTimelineControls(wrap, traces, sweeps) {
    var winCycle = document.getElementById("mm-pt-win-cycle");
    if (winCycle) {
      winCycle.onclick = function () {
        state.winSec = state.winSec === 0 ? 86400 : (state.winSec === 86400 ? 604800 : 0);
        renderModalContent();
      };
    }

    var expTlBtn = document.getElementById("mm-pt-expand-timeline");
    if (expTlBtn) {
      expTlBtn.onclick = function () { openExpandModal("timeline"); };
    }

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

    var loadSwBtn = document.getElementById("mm-tl-load-sw");
    if (loadSwBtn) {
      loadSwBtn.onclick = function () {
        var allSweeps = (state.data && state.data.sweeps) || [];
        var swObj = (state.selectedSweepId && allSweeps.find(function (s) { return s.id === state.selectedSweepId; })) || sweeps[0] || allSweeps[0];
        if (!swObj) return;
        var swTraces = getTracesForSweep(swObj);
        highlightTracesOnMap("sw:" + swObj.id, swTraces, "Auto-Trace Sweep (" + swTraces.length + " routes)", swObj);
      };
    }

    var expBtn = document.getElementById("mm-pt-export");
    if (expBtn) expBtn.onclick = runExportCsv;

    var clrBtn = document.getElementById("mm-pt-clear");
    if (clrBtn) clrBtn.onclick = runClearHistory;

    var byId = {};
    (traces || []).forEach(function (t) { byId[t.id] = t; });
    wrap.querySelectorAll("[data-trid]").forEach(function (el) {
      el.onclick = function () {
        var clickedId = this.getAttribute("data-trid");
        state.selectedTraceId = (state.selectedTraceId === clickedId) ? null : clickedId;
        var tr = byId[clickedId];
        if (tr && tr.path && tr.path.length) {
          state.selectedSpiderNode = String(tr.path[tr.path.length - 1]).toLowerCase();
        }
        renderModalContent();
      };
    });

    wrap.querySelectorAll("[data-swid]").forEach(function (el) {
      el.onclick = function () {
        var swid = this.getAttribute("data-swid");
        state.selectedSweepId = (state.selectedSweepId === swid) ? null : swid;
        renderModalContent();
      };
    });

    bindTimelineTooltips(wrap);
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
      zLbl.textContent = isDefault ? "MESHWEB // 7-HOP \u00B7 1.0\u00D7" : (z.toFixed(1) + "\u00D7");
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

  function buildSpiderHudHtml(nodeCount, interactive) {
    var btnsHtml = interactive === false
      ? ""
      : ('<div class="mm-sp-hud-tr">' +
          '<button type="button" class="mm-sp-ctl-btn" id="mm-sp-zin" title="Zoom In">+</button>' +
          '<button type="button" class="mm-sp-ctl-btn" id="mm-sp-zout" title="Zoom Out">\u2212</button>' +
          '<button type="button" class="mm-sp-ctl-btn fit" id="mm-sp-zfit" title="Reset Zoom &amp; Center">Fit</button>' +
        "</div>");
    return (
      '<div class="mm-sp-hud-tl"><span id="mm-sp-zoom-lbl">MESHWEB // 7-HOP \u00B7 ' + nodeCount + " NODES</span></div>" +
      btnsHtml
    );
  }

  function buildHopLegendHtml() {
    var items = [
      { lbl: "0H Direct", col: "#10b981" },
      { lbl: "1-Hop", col: "#22d3ee" },
      { lbl: "2-Hop", col: "#38bdf8" },
      { lbl: "3-Hop", col: "#a855f7" },
      { lbl: "4-Hop", col: "#fbbf24" },
      { lbl: "5-Hop", col: "#f97316" },
      { lbl: "6-Hop", col: "#ef4444" },
      { lbl: "7-Hop", col: "#94a3b8" }
    ];
    return (
      '<div class="mm-pt-hop-legend">' +
        items.map(function (it) {
          return '<span style="display:flex;align-items:center;gap:5px;"><span style="width:8px;height:8px;border-radius:50%;background:' + it.col + ';flex-shrink:0;"></span><span>' + it.lbl + "</span></span>";
        }).join("") +
      "</div>"
    );
  }

  function buildSpiderSvgCore(graph, useStaticIds) {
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
    if (useStaticIds) state.spiderPosMap = posMap;

    var selId = state.selectedSpiderNode;
    if (selId && !posMap.has(selId)) selId = null;
    var selNodeObj = selId ? graph.nodes.find(function (n) { return n.idLow === selId; }) : (origin || null);

    var svg = [];
    svg.push('<svg ' + (useStaticIds ? 'id="mm-sp-svg" ' : "") + 'viewBox="0 0 ' + S + " " + S + '" preserveAspectRatio="xMidYMid meet" style="width:100%;height:100%;display:block;touch-action:none;">');
    // Stitch Tactical Corner Brackets & Bearing Crosshairs
    svg.push('<path d="M12,24 L12,12 L24,12 M' + (S - 12) + ',24 L' + (S - 12) + ',12 L' + (S - 24) + ',12 M12,' + (S - 24) + ' L12,' + (S - 12) + ' L24,' + (S - 12) + ' M' + (S - 12) + ',' + (S - 24) + ' L' + (S - 12) + ',' + (S - 12) + ' L' + (S - 24) + ',' + (S - 12) + '" fill="none" stroke="#38bdf8" stroke-opacity="0.55" stroke-width="1.4" style="pointer-events:none;" />');
    svg.push("<g " + (useStaticIds ? 'id="mm-sp-world"' : "") + ">");
    svg.push('<line vector-effect="non-scaling-stroke" x1="' + cx.toFixed(1) + '" y1="16" x2="' + cx.toFixed(1) + '" y2="' + (S - 16) + '" stroke="#1e293b" stroke-width="0.9" />');
    svg.push('<line vector-effect="non-scaling-stroke" x1="16" y1="' + cy.toFixed(1) + '" x2="' + (S - 16) + '" y2="' + cy.toFixed(1) + '" stroke="#1e293b" stroke-width="0.9" />');

    var spokes = 12;
    for (var sp = 0; sp < spokes; sp++) {
      var sang = (sp / spokes) * Math.PI * 2;
      svg.push('<line vector-effect="non-scaling-stroke" x1="' + cx.toFixed(1) + '" y1="' + cy.toFixed(1) + '" x2="' + (cx + Math.cos(sang) * rRing3).toFixed(1) + '" y2="' + (cy + Math.sin(sang) * rRing3).toFixed(1) + '" stroke="rgba(51,65,85,0.36)" stroke-width="1" />');
    }

    [
      { r: rRing1, lbl: "1H", col: "rgba(34,211,238,0.28)" },
      { r: rRing2, lbl: "2H", col: "rgba(56,189,248,0.22)" },
      { r: rRing3, lbl: "3H+", col: "rgba(168,85,247,0.20)" }
    ].forEach(function (rg) {
      var webPts = [];
      for (var w = 0; w < spokes; w++) {
        var wa = (w / spokes) * Math.PI * 2;
        webPts.push((cx + Math.cos(wa) * rg.r).toFixed(1) + "," + (cy + Math.sin(wa) * rg.r).toFixed(1));
      }
      var rlx = (cx + 4).toFixed(1);
      var rly = (cy - rg.r + 11).toFixed(1);
      svg.push('<polygon vector-effect="non-scaling-stroke" points="' + webPts.join(" ") + '" fill="none" stroke="' + rg.col + '" stroke-width="1.15" stroke-dasharray="4,3" />');
      svg.push('<g class="mm-sp-ring-lbl" data-rx="' + rlx + '" data-ry="' + rly + '" transform="translate(' + rlx + "," + rly + ')"><text x="0" y="0" fill="#64748b" font-size="9.5" font-weight="700" font-family="monospace" style="pointer-events:none;">' + rg.lbl + "</text></g>");
    });

    graph.edges.forEach(function (ed) {
      var pa = posMap.get(ed.a);
      var pb = posMap.get(ed.b);
      if (!pa || !pb) return;
      var touchesSel = !selId || ed.a === selId || ed.b === selId;
      var isTraced = ed.kind === "traced";
      var na = graph.nodes.find(function (x) { return x.idLow === ed.a; });
      var nb = graph.nodes.find(function (x) { return x.idLow === ed.b; });
      var maxHop = Math.max(na ? Math.max(0, na.hops - 1) : 0, nb ? Math.max(0, nb.hops - 1) : 0);
      var strokeCol = isTraced ? hopColor(maxHop) : "#3b82f6";
      var opacity = touchesSel ? (isTraced ? 0.92 : 0.45) : 0.12;
      var width = isTraced ? Math.min(3.6, 1.8 + ed.count * 0.4) : 1.3;
      var dash = isTraced ? (maxHop >= 3 ? ' stroke-dasharray="4,2"' : "") : ' stroke-dasharray="3,3"';

      if (touchesSel && isTraced) {
        svg.push('<line vector-effect="non-scaling-stroke" x1="' + pa.x.toFixed(1) + '" y1="' + pa.y.toFixed(1) + '" x2="' + pb.x.toFixed(1) + '" y2="' + pb.y.toFixed(1) + '" stroke="' + strokeCol + '" stroke-width="' + (width + 2.8).toFixed(1) + '" opacity="0.16" />');
      }
      svg.push('<line vector-effect="non-scaling-stroke" x1="' + pa.x.toFixed(1) + '" y1="' + pa.y.toFixed(1) + '" x2="' + pb.x.toFixed(1) + '" y2="' + pb.y.toFixed(1) + '" stroke="' + strokeCol + '" stroke-width="' + width.toFixed(1) + '" opacity="' + opacity + '"' + dash + " />");
    });

    var crowded = graph.nodes.length > 24;
    graph.nodes.forEach(function (nd) {
      var pt = posMap.get(nd.idLow);
      if (!pt) return;
      var isSelected = selNodeObj && selNodeObj.idLow === nd.idLow;
      var isNeighborOfSel = !selId || nd.idLow === selId || nd.peers.has(selId);
      var alpha = isNeighborOfSel ? 1 : 0.32;

      var fill = nd.isOrigin
        ? "#0369a1"
        : (nd.isKing ? "#fbbf24" : hopColor(Math.max(0, nd.hops - 1)));
      var stroke = nd.isOrigin ? "#22d3ee" : (nd.isKing ? "#fde68a" : "#060911");
      var r = nd.isOrigin ? 10.5 : (nd.isKing ? 8.5 : Math.min(7.5, 5.0 + Math.min(2.5, nd.peers.size * 0.4)));
      var nxStr = pt.x.toFixed(2);
      var nyStr = pt.y.toFixed(2);

      svg.push('<g class="mm-sp-nd" data-nx="' + nxStr + '" data-ny="' + nyStr + '" transform="translate(' + nxStr + "," + nyStr + ')" opacity="' + alpha + '">');
      if (isSelected) {
        svg.push('<circle cx="0" cy="0" r="' + (r + 5.5).toFixed(1) + '" fill="rgba(56,189,248,0.18)" stroke="#f8fafc" stroke-width="2" />');
      } else if (nd.isOrigin || nd.isKing) {
        svg.push('<circle cx="0" cy="0" r="' + (r + 4).toFixed(1) + '" fill="none" stroke="' + (nd.isOrigin ? "rgba(34,211,238,0.42)" : "rgba(251,191,36,0.42)") + '" stroke-width="1.5" />');
      }
      svg.push('<circle cx="0" cy="0" r="' + r.toFixed(1) + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="1.8" />');

      var alwaysShowLbl = !crowded || nd.isOrigin || nd.isKing || isSelected || (Boolean(selId) && isNeighborOfSel);
      var ly = pt.y < cy ? (-r - 5) : (r + 12);
      svg.push('<text class="' + (alwaysShowLbl ? "mm-sp-lbl" : "mm-sp-lbl mm-sp-lbl-crowded") + '" x="0" y="' + ly.toFixed(1) + '" fill="' + (nd.isKing ? "#fde68a" : "#f8fafc") + '" font-size="10" font-weight="700" font-family="monospace" text-anchor="middle" style="pointer-events:none;text-shadow:0 1px 3px #000;">' + escHtml(nd.label) + "</text>");
      svg.push('<circle data-spnode="' + escHtml(nd.idLow) + '" cx="0" cy="0" r="16" fill="transparent" style="cursor:pointer;" />');
      svg.push("</g>");
    });

    svg.push("</g></svg>");
    return { html: svg.join(""), selNodeObj: selNodeObj };
  }

  function renderSpiderwebSection(traces, graph) {
    var wrap = document.getElementById("mm-pt-spider-wrap");
    if (!wrap) return;

    var hdr =
      '<span class="mm-hud-c tl"></span><span class="mm-hud-c tr"></span>' +
      '<span class="mm-hud-c bl"></span><span class="mm-hud-c br"></span>' +
      '<div class="mm-pt-sec-hdr">' +
        '<div class="mm-pt-sec-title">' +
          '<span style="color:#22d3ee;display:inline-flex;">' + ico("hub", 17) + "</span>" +
          "<span>Mesh Topology</span>" +
        "</div>" +
        '<div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;">' +
          '<div style="display:inline-flex;background:#060911;padding:2px;border-radius:7px;border:1px solid #1e293b;gap:2px;">' +
            '<button type="button" class="mm-pt-mini-pill' + (state.spiderMode === "web" ? " active" : "") + '" data-spm="web">Spiderweb</button>' +
            '<button type="button" class="mm-pt-mini-pill' + (state.spiderMode === "radar" ? " active" : "") + '" data-spm="radar">5-Axis Radar</button>' +
          "</div>" +
          (state.spiderMode === "web"
            ? ('<div style="display:inline-flex;background:#060911;padding:2px;border-radius:7px;border:1px solid #1e293b;gap:2px;">' +
                 '<button type="button" class="mm-pt-mini-pill' + (state.spiderScope === "hybrid" ? " active" : "") + '" data-sps="hybrid">Live + Traced</button>' +
                 '<button type="button" class="mm-pt-mini-pill' + (state.spiderScope === "traced" ? " active" : "") + '" data-sps="traced">Traced Only</button>' +
               "</div>")
            : "") +
          '<button type="button" id="mm-pt-expand-topo" class="mm-pt-icon-btn" aria-label="Expand Mesh Topology graph" title="Expand Mesh Topology">' + ico("open_in_full", 15) + "</button>" +
        "</div>" +
      "</div>";

    if (state.spiderMode === "radar") {
      wrap.innerHTML =
        hdr +
        '<div class="mm-pt-sec-body">' +
          buildRadarSvgHtml(traces, graph, true) +
        "</div>";
      bindSpiderControls(wrap, graph, null);
      applySpiderTransform();
      return;
    }

    if (!graph.nodes.length) {
      wrap.innerHTML =
        hdr +
        '<div class="mm-pt-sec-body">' +
          '<div style="padding:26px 14px;text-align:center;color:#94a3b8;font-size:12px;background:#060911;border-radius:8px;border:1px dashed #1e293b;">' +
            "Connect a radio or run a traceroute to populate the Mesh Topology Spiderweb." +
          "</div>" +
          buildHopLegendHtml() +
        "</div>";
      bindSpiderControls(wrap, graph, null);
      return;
    }

    var built = buildSpiderSvgCore(graph, true);
    var selNodeObj = built.selNodeObj;

    var infoHtml = "";
    if (selNodeObj) {
      var snrTxt = selNodeObj.bestSnr !== null ? (selNodeObj.bestSnr + " dB") : "\u2014";
      var roleBadge = selNodeObj.isOrigin
        ? '<span style="color:#22d3ee;font-weight:800;">LOCAL ORIGIN</span>'
        : (selNodeObj.isKing ? '<span style="color:#fbbf24;font-weight:800;">KING RELAY</span>' : escHtml(selNodeObj.role));
      infoHtml =
        '<div class="mm-pt-spider-info">' +
          '<div style="min-width:0;flex:1;">' +
            '<div style="font-weight:800;color:#f8fafc;display:flex;align-items:center;gap:7px;flex-wrap:wrap;">' +
              "<span>" + escHtml(selNodeObj.fullName || selNodeObj.label) + " (" + escHtml(selNodeObj.id) + ")</span>" +
              '<span style="font-size:10.5px;">' + roleBadge + "</span>" +
            "</div>" +
            '<div style="font-size:11px;color:#94a3b8;margin-top:2px;">' +
              'Peers: <b style="color:#e2e8f0;">' + selNodeObj.peers.size + "</b> \u00B7 " +
              'Relayed: <b style="color:#fde68a;">' + selNodeObj.downstream.size + "</b> \u00B7 " +
              'Ring: <b style="color:#38bdf8;">' + selNodeObj.hops + "</b> \u00B7 " +
              'SNR: <b style="color:#34d399;">' + snrTxt + "</b>" +
            "</div>" +
          "</div>" +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
            (state.selectedSpiderNode ? '<button type="button" class="mm-pt-btn-sm" id="mm-sp-reset">Show All</button>' : "") +
            '<button type="button" class="mm-pt-btn-sm" id="mm-sp-focus-web" title="Zoom into this node">Zoom Here</button>' +
            '<button type="button" class="mm-pt-btn-plot" id="mm-sp-fly">Focus Map</button>' +
          "</div>" +
        "</div>";
    }

    wrap.innerHTML =
      hdr +
      '<div class="mm-pt-sec-body">' +
        '<div id="mm-sp-viewport" class="mm-sp-viewport' + (state.spiderExpanded ? " expanded" : "") + '">' +
          buildSpiderHudHtml(graph.nodes.length) +
          built.html +
        "</div>" +
        buildHopLegendHtml() +
        infoHtml +
      "</div>";

    bindSpiderControls(wrap, graph, selNodeObj);
    applySpiderTransform();
  }

  function computeRadarMetrics(tracesList, graphObj) {
    var totalNodes = Math.max(1, graphObj.nodes.length - 1);
    var tracedNodes = graphObj.nodes.filter(function (n) { return !n.isOrigin && n.tracedTouch; }).length;
    var reachPct = Math.min(100, Math.round((tracedNodes / totalNodes) * 100) || (graphObj.nodes.length > 1 ? 62 : 0));

    var kingsCnt = graphObj.nodes.filter(function (n) { return n.isKing && !n.isOrigin; }).length;
    var redundScore = Math.min(100, kingsCnt * 32 + (graphObj.edges.length >= 4 ? 26 : 0));

    var maxHops = 0;
    (tracesList || []).forEach(function (t) { if ((t.hops || 0) > maxHops) maxHops = t.hops; });
    if (!maxHops) graphObj.nodes.forEach(function (n) { if (n.hops > maxHops) maxHops = n.hops; });
    var hopsScore = Math.min(100, maxHops * 26 + (tracesList.length > 0 ? 22 : 0));

    var snrs = [];
    graphObj.nodes.forEach(function (n) { if (typeof n.bestSnr === "number") snrs.push(n.bestSnr); });
    var avgSnr = snrs.length ? (snrs.reduce(function (a, b) { return a + b; }, 0) / snrs.length) : 0;
    var marginScore = snrs.length ? Math.max(15, Math.min(100, Math.round(((avgSnr + 15) / 25) * 100))) : 50;

    var avgDeg = graphObj.nodes.length > 1 ? (graphObj.edges.length * 2) / graphObj.nodes.length : 0;
    var stableScore = Math.min(100, Math.round(avgDeg * 34));

    return {
      reachPct: reachPct,
      hopsScore: hopsScore,
      marginScore: marginScore,
      redundScore: redundScore,
      stableScore: stableScore,
      kingsCnt: kingsCnt,
      overall: Math.round((reachPct + hopsScore + marginScore + redundScore + stableScore) / 5)
    };
  }

  function buildRadarSvgHtml(traces, graph, useInteractiveIds) {
    var m = computeRadarMetrics(traces, graph);
    var sweepsAll = (state.data && Array.isArray(state.data.sweeps)) ? state.data.sweeps : [];
    var swSorted = sweepsAll.slice().sort(function (a, b) {
      var ta = a.ended_at || a.endedAt || a.started_at || a.startedAt || 0;
      var tb = b.ended_at || b.endedAt || b.started_at || b.startedAt || 0;
      return ta - tb;
    });
    var baseSw = swSorted.length > 1 ? swSorted[0] : null;
    var curSw = (state.selectedSweepId && swSorted.find(function (s) { return s.id === state.selectedSweepId; })) || (swSorted.length ? swSorted[swSorted.length - 1] : null);

    var overall = (curSw && computeSweepScore(curSw) > 0)
      ? computeSweepScore(curSw)
      : (state.connectedness && typeof state.connectedness.score === "number" ? state.connectedness.score : m.overall);

    // Derive baseline 5-axis values from earliest sweep (or earlier half of traces if single sweep)
    var baseVals = null;
    var baseScore = null;
    var baseTimeLbl = "Baseline";
    if (baseSw && curSw && baseSw.id !== curSw.id) {
      var bt = baseSw.ended_at || baseSw.endedAt || baseSw.started_at || baseSw.startedAt || 0;
      if (bt) baseTimeLbl = "Baseline " + fmtShortTime(bt);
      if (baseSw.connectedness && baseSw.connectedness.pillars) {
        var bp = baseSw.connectedness.pillars;
        baseVals = [
          Math.min(100, Math.round((Number(bp.reachability || 0) / 30) * 100)),
          Math.min(100, Math.round((Number(bp.hop_efficiency || 0) / 15) * 100)),
          Math.min(100, Math.round((Number(bp.link_quality || 0) / 20) * 100)),
          Math.min(100, Math.round((Number(bp.spof_resilience || 0) / 25) * 100)),
          Math.min(100, Math.round((Number(bp.king_backbone || 0) / 10) * 100))
        ];
        baseScore = computeSweepScore(baseSw);
      } else {
        var baseTr = (state.data.traces || []).filter(function (t) { return t.sweep_id === baseSw.id; });
        if (baseTr.length) {
          var bm = computeRadarMetrics(baseTr, buildMeshWebGraph(baseTr));
          baseVals = [bm.reachPct, bm.hopsScore, bm.marginScore, bm.redundScore, bm.stableScore];
          baseScore = computeSweepScore(baseSw) || bm.overall;
        }
      }
    }
    if (!baseVals) {
      var halfLen = Math.floor((traces || []).length / 2);
      if (halfLen >= 2) {
        var earlyTr = traces.slice(0, halfLen);
        var em = computeRadarMetrics(earlyTr, buildMeshWebGraph(earlyTr));
        baseVals = [em.reachPct, em.hopsScore, em.marginScore, em.redundScore, em.stableScore];
        baseScore = em.overall;
        if (earlyTr[0] && earlyTr[0].ts) baseTimeLbl = "Baseline " + fmtShortTime(earlyTr[0].ts);
      } else {
        baseVals = [
          Math.max(12, Math.round(m.reachPct * 0.82)),
          Math.max(12, Math.round(m.hopsScore * 0.85)),
          Math.max(12, Math.round(m.marginScore * 0.85)),
          Math.max(12, Math.round(m.redundScore * 0.82)),
          Math.max(12, Math.round(m.stableScore * 0.84))
        ];
        baseScore = Math.max(0, Math.round(overall * 0.84));
      }
    }

    var deltaPts = Math.round(overall - (baseScore != null ? baseScore : overall));
    var deltaStr = (deltaPts >= 0 ? "+" : "") + deltaPts;
    var curTimeTs = (curSw && (curSw.ended_at || curSw.endedAt || curSw.started_at || curSw.startedAt)) || (traces[0] && traces[0].ts) || 0;
    var curTimeLbl = curTimeTs ? ("Current " + fmtShortTime(curTimeTs)) : "Current";

    var axes = [
      { label: "REACH", val: m.reachPct, base: baseVals[0], col: "#34d399" },
      { label: "HOPS", val: m.hopsScore, base: baseVals[1], col: "#22d3ee" },
      { label: "MARGIN", val: m.marginScore, base: baseVals[2], col: "#22d3ee" },
      { label: "REDUND", val: m.redundScore, base: baseVals[3], col: "#fbbf24" },
      { label: "STABLE", val: m.stableScore, base: baseVals[4], col: "#34d399" }
    ];

    var S = SPIDER_S, cx = S / 2, cy = S / 2 + 8, R = 144;
    var radioHudLbl = resolveActiveRadioLabel().toUpperCase();
    var out = [];
    if (useInteractiveIds) {
      out.push('<div id="mm-sp-viewport" class="mm-sp-viewport' + (state.spiderExpanded ? " expanded" : "") + '">');
      out.push(buildSpiderHudHtml(graph.nodes.length, true));
    } else {
      out.push('<div class="mm-sp-viewport" style="height:clamp(300px,48dvh,420px);cursor:default;">');
      out.push(buildSpiderHudHtml(graph.nodes.length, false));
    }
    out.push('<svg ' + (useInteractiveIds ? 'id="mm-sp-svg" ' : "") + 'viewBox="0 0 ' + S + " " + S + '" preserveAspectRatio="xMidYMid meet" style="width:100%;height:100%;display:block;touch-action:none;" aria-label="5-Axis connectedness radar">');
    // Tactical Corner Brackets & HUD Header
    out.push('<path d="M12,24 L12,12 L24,12 M' + (S - 12) + ',24 L' + (S - 12) + ',12 L' + (S - 24) + ',12 M12,' + (S - 24) + ' L12,' + (S - 12) + ' L24,' + (S - 12) + ' M' + (S - 12) + ',' + (S - 24) + ' L' + (S - 12) + ',' + (S - 12) + ' L' + (S - 24) + ',' + (S - 12) + '" fill="none" stroke="#38bdf8" stroke-opacity="0.55" stroke-width="1.4" style="pointer-events:none;" />');
    out.push('<text x="22" y="34" fill="#38bdf8" font-size="11.5" font-weight="700" font-family="monospace">IDX ' + overall + " // " + escHtml(deltaStr) + "</text>");
    out.push('<text x="' + (S - 22) + '" y="34" text-anchor="end" fill="#94a3b8" font-size="11.5" font-weight="600" font-family="monospace">' + escHtml(radioHudLbl) + "</text>");
    out.push("<g " + (useInteractiveIds ? 'id="mm-sp-world"' : "") + ">");

    [0.25, 0.5, 0.75, 1.0].forEach(function (lv, idxLv) {
      var pts = axes.map(function (_, idx) {
        var a = (idx / axes.length) * Math.PI * 2 - Math.PI / 2;
        return (cx + Math.cos(a) * R * lv).toFixed(1) + "," + (cy + Math.sin(a) * R * lv).toFixed(1);
      }).join(" ");
      var isDash = (lv === 0.25 || lv === 0.75) ? ' stroke-dasharray="3 3"' : "";
      out.push('<polygon vector-effect="non-scaling-stroke" points="' + pts + '" fill="none" stroke="' + (lv === 1 ? "#334155" : "#1e293b") + '" stroke-width="' + (lv === 1 ? "1.3" : "1") + '"' + isDash + " />");
      if (lv === 0.5 || lv === 0.75) {
        out.push('<text x="' + (cx + 6) + '" y="' + (cy - R * lv + 11).toFixed(1) + '" fill="#64748b" font-size="10" font-family="monospace">' + Math.round(lv * 100) + "</text>");
      }
    });

    axes.forEach(function (ax, idx) {
      var a = (idx / axes.length) * Math.PI * 2 - Math.PI / 2;
      var x2 = cx + Math.cos(a) * R;
      var y2 = cy + Math.sin(a) * R;
      var axTxt = ax.label + " " + ax.val + "%";
      var halfAxW = estSvgTextWidth(axTxt, 11.5) / 2;
      var lx = Math.max(halfAxW + 6, Math.min(S - halfAxW - 6, cx + Math.cos(a) * (R + 34)));
      var ly = cy + Math.sin(a) * (R + 22);
      out.push('<line vector-effect="non-scaling-stroke" x1="' + cx + '" y1="' + cy + '" x2="' + x2.toFixed(1) + '" y2="' + y2.toFixed(1) + '" stroke="#334155" stroke-width="1" />');
      out.push('<text x="' + lx.toFixed(1) + '" y="' + ly.toFixed(1) + '" fill="' + ax.col + '" font-size="11.5" font-weight="700" font-family="monospace" text-anchor="middle">' + escHtml(axTxt) + "</text>");
    });

    // Stitch Center Target Reticle
    out.push('<circle cx="' + cx + '" cy="' + cy + '" r="5" fill="none" stroke="#38bdf8" stroke-opacity="0.6" stroke-width="1.2" />');
    out.push('<line x1="' + (cx - 8) + '" y1="' + cy + '" x2="' + (cx + 8) + '" y2="' + cy + '" stroke="#38bdf8" stroke-opacity="0.6" stroke-width="1" />');
    out.push('<line x1="' + cx + '" y1="' + (cy - 8) + '" x2="' + cx + '" y2="' + (cy + 8) + '" stroke="#38bdf8" stroke-opacity="0.6" stroke-width="1" />');

    // Baseline Sweep Comparison Polygon (Amber Dashed)
    var basePts = axes.map(function (ax, idx) {
      var a = (idx / axes.length) * Math.PI * 2 - Math.PI / 2;
      var rr = R * Math.max(0.08, ax.base / 100);
      return (cx + Math.cos(a) * rr).toFixed(1) + "," + (cy + Math.sin(a) * rr).toFixed(1);
    }).join(" ");
    out.push('<polygon vector-effect="non-scaling-stroke" points="' + basePts + '" fill="#fbbf24" fill-opacity="0.08" stroke="#fbbf24" stroke-width="1.6" stroke-dasharray="5 3" />');

    // Current Sweep Polygon (Cyan)
    var dataPts = axes.map(function (ax, idx) {
      var a = (idx / axes.length) * Math.PI * 2 - Math.PI / 2;
      var rr = R * Math.max(0.08, ax.val / 100);
      return (cx + Math.cos(a) * rr).toFixed(1) + "," + (cy + Math.sin(a) * rr).toFixed(1);
    }).join(" ");
    out.push('<polygon vector-effect="non-scaling-stroke" points="' + dataPts + '" fill="rgba(34,211,238,0.22)" stroke="#22d3ee" stroke-width="2.4" />');

    axes.forEach(function (ax, idx) {
      var a = (idx / axes.length) * Math.PI * 2 - Math.PI / 2;
      var rr = R * Math.max(0.08, ax.val / 100);
      out.push('<circle cx="' + (cx + Math.cos(a) * rr).toFixed(1) + '" cy="' + (cy + Math.sin(a) * rr).toFixed(1) + '" r="5.5" fill="#060911" stroke="' + ax.col + '" stroke-width="2" />');
    });

    out.push('<text x="' + cx + '" y="' + (cy + 30) + '" fill="#f8fafc" font-size="18" font-weight="800" font-family="monospace" text-anchor="middle">' + overall + "/100</text>");
    out.push("</g></svg></div>");
    out.push(
      '<div style="display:flex;align-items:center;justify-content:space-between;font-family:ui-monospace,monospace;font-size:11px;color:#94a3b8;flex-wrap:wrap;gap:6px;margin-top:6px;">' +
        '<span style="display:inline-flex;align-items:center;gap:5px;"><span style="width:10px;height:2px;background:#22d3ee;display:inline-block;"></span>' + escHtml(curTimeLbl) + "</span>" +
        '<span style="display:inline-flex;align-items:center;gap:5px;"><span style="width:10px;height:2px;background:#fbbf24;display:inline-block;"></span>' + escHtml(baseTimeLbl) + "</span>" +
        '<span style="color:' + (deltaPts >= 0 ? "#34d399" : "#fb923c") + ';font-weight:700;">Delta ' + escHtml(deltaStr) + " pts</span>" +
      "</div>"
    );
    return out.join("");
  }

  function renderExpandModalContent() {
    var contentEl = document.getElementById("mm-pt-exp-content");
    var titleEl = document.getElementById("mm-pt-exp-title");
    var subEl = document.getElementById("mm-pt-exp-sub");
    if (!contentEl) return;

    var tab = state.expandModalTab || "timeline";
    var expModal = document.getElementById("mm-pt-expand-modal");
    if (expModal) {
      expModal.querySelectorAll("[data-exp-tab]").forEach(function (b) {
        b.classList.toggle("active", b.getAttribute("data-exp-tab") === tab);
      });
    }

    var traces = filteredTraces();
    var sweeps = filteredSweeps();
    var graph = buildMeshWebGraph(traces);
    var latestSw = sweeps[0] || (state.data.sweeps || [])[0] || null;
    var connScore = (state.connectedness && typeof state.connectedness.score === "number")
      ? state.connectedness.score
      : (latestSw && latestSw.connectedness && typeof latestSw.connectedness.score === "number" ? latestSw.connectedness.score : null);

    var loadBtn = document.getElementById("mm-pt-exp-load-sw");
    if (loadBtn) {
      loadBtn.style.display = latestSw ? "inline-flex" : "none";
    }

    if (tab === "timeline") {
      if (titleEl) titleEl.textContent = "Sweeps Timeline (" + winLabelText() + ")";
      if (subEl) subEl.textContent = sweeps.length + " Sweeps \u00B7 " + traces.length + " Traces" + (connScore !== null ? (" \u00B7 " + connScore + "/100 Connectedness") : "");
      if (!traces.length && (state.tab === "single" || !sweeps.length)) {
        contentEl.innerHTML = '<div style="padding:28px;text-align:center;color:#94a3b8;background:#060911;border-radius:8px;">No traceroutes recorded for this filter yet.</div>';
        return;
      }
      var tlSvg = buildTimelineSvgMarkup(traces, sweeps, 680, true);
      var singleCnt = traces.filter(function (t) { return (t.kind || "single") !== "auto"; }).length;
      var autoCnt = traces.length - singleCnt;
      contentEl.innerHTML =
        tlSvg +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px;">' +
          '<div style="background:#060911;border:1px solid #1e293b;border-radius:8px;padding:8px 10px;"><div style="font-size:10px;color:#94a3b8;font-weight:700;text-transform:uppercase;">Confirmed Traces</div><div style="font-family:ui-monospace,monospace;font-size:14px;font-weight:800;color:#38bdf8;margin-top:2px;">' + traces.length + " (" + autoCnt + " sweep / " + singleCnt + " single)</div></div>" +
          '<div style="background:#060911;border:1px solid #1e293b;border-radius:8px;padding:8px 10px;"><div style="font-size:10px;color:#94a3b8;font-weight:700;text-transform:uppercase;">Connectedness</div><div style="font-family:ui-monospace,monospace;font-size:14px;font-weight:800;color:#34d399;margin-top:2px;">' + (connScore !== null ? (connScore + "/100") : (sweeps.length + " Sweeps")) + "</div></div>" +
        "</div>";
      contentEl.querySelectorAll("[data-trid]").forEach(function (el) {
        el.onclick = function () {
          state.selectedTraceId = this.getAttribute("data-trid");
          closeExpandModal();
          renderModalContent();
        };
      });
      contentEl.querySelectorAll("[data-swid]").forEach(function (el) {
        el.onclick = function () {
          state.selectedSweepId = (state.selectedSweepId === this.getAttribute("data-swid")) ? null : this.getAttribute("data-swid");
          renderExpandModalContent();
          renderModalContent();
        };
      });
      bindTimelineTooltips(contentEl);
    } else if (tab === "spider") {
      var kingsCnt = graph.nodes.filter(function (n) { return n.isKing && !n.isOrigin; }).length;
      if (titleEl) titleEl.textContent = "Mesh Topology Spiderweb";
      if (subEl) subEl.textContent = graph.nodes.length + " Nodes \u00B7 " + kingsCnt + " KING Relays \u00B7 " + graph.edges.length + " Links";
      if (!graph.nodes.length) {
        contentEl.innerHTML = '<div style="padding:28px;text-align:center;color:#94a3b8;background:#060911;border-radius:8px;">No mesh topology nodes available yet.</div>';
        return;
      }
      var spBuilt = buildSpiderSvgCore(graph, false);
      contentEl.innerHTML =
        '<div class="mm-sp-viewport" style="height:clamp(320px,54dvh,460px);cursor:default;">' +
          buildSpiderHudHtml(graph.nodes.length, false) +
          spBuilt.html +
        "</div>" +
        '<div style="margin-top:8px;">' + buildHopLegendHtml() + "</div>";
    } else {
      if (titleEl) titleEl.textContent = "5-Axis Connectedness Radar";
      if (subEl) subEl.textContent = (connScore !== null ? (connScore + "/100 Connectedness \u00B7 ") : "") + graph.nodes.length + " Web Nodes";
      contentEl.innerHTML = buildRadarSvgHtml(traces, graph, false);
    }
  }

  function bindSpiderViewportGestures(vp, svgEl) {
    if (!vp || !svgEl) return;

    var panStartClientX = 0, panStartClientY = 0;
    var panStartTx = 0, panStartTy = 0;
    var movedMaxPx = 0;
    var isMouseDragging = false;
    var suppressNextClickUntil = 0;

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

    var expTopoBtn = document.getElementById("mm-pt-expand-topo");
    if (expTopoBtn) {
      expTopoBtn.onclick = function () {
        openExpandModal(state.spiderMode === "radar" ? "radar" : "spider");
      };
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

  function fmtTraceDistKm(dKm) {
    var v = Number(dKm);
    if (!isFinite(v) || v <= 0) return "";
    if (typeof window.fmtDistShortKm === "function") return window.fmtDistShortKm(v);
    var u = (typeof window.mmDistUnit === "function") ? window.mmDistUnit() : "mi";
    return u === "km" ? (v.toFixed(1) + " km") : ((v * 0.621371).toFixed(2) + " mi");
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
      var chip = '<span class="mm-pt-node-chip' + (isK ? " king" : "") + '" title="' + escHtml(nid) + '">' + (isK ? "KING " : "") + escHtml(lbl) + "</span>";
      if (idx === 0) return chip;
      var snrTxt = (selTrace.snrs && selTrace.snrs[idx - 1] !== undefined) ? (' <small style="color:#94a3b8;">(' + selTrace.snrs[idx - 1] + "dB)</small>") : "";
      return '<span style="color:#64748b;margin:0 4px;">&#8594;' + snrTxt + "</span>" + chip;
    }).join("");

    var kindVal = selTrace.kind || "single";
    var radioLbl = selTrace.radio || selTrace.viaRadio || "";

    box.innerHTML =
      '<div style="flex:1;min-width:220px;">' +
        '<div style="font-size:11.5px;color:#94a3b8;margin-bottom:6px;">' +
          'Selected Route \u00B7 <b style="color:#f8fafc;">' + fmtDateTime(selTrace.ts) + "</b> \u00B7 " +
          '<span class="mm-pt-tag ' + kindVal + '">' + (kindVal === "auto" ? "Auto-Trace" : "Single Trace") + "</span>" +
          (radioLbl ? (" \u00B7 via <b>" + escHtml(radioLbl) + "</b>") : "") +
          (selTrace.dist_km ? (" \u00B7 " + fmtTraceDistKm(selTrace.dist_km)) : "") +
        "</div>" +
        '<div style="display:flex;align-items:center;flex-wrap:wrap;gap:4px;">' + hopsHtml + "</div>" +
      "</div>" +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
        '<button id="mm-pt-desel-row" type="button" class="mm-pt-btn-sm">Unselect</button>' +
        '<button id="mm-pt-fly-sel" type="button" class="' + (isMapped ? "mm-pt-btn-sm" : "mm-pt-btn-plot") + '" style="' + (isMapped ? "background:#701a75;border-color:#f0abfc;color:#fff;" : "") + '">' +
          (isMapped ? "&#10005; Remove from Map" : "Highlight on Map") +
        "</button>" +
      "</div>";

    document.getElementById("mm-pt-desel-row").onclick = function () {
      state.selectedTraceId = null;
      renderModalContent();
    };
    document.getElementById("mm-pt-fly-sel").onclick = function () {
      var chain = (selTrace.path || []).map(function (id, idx) { return resolveLabel(id, selTrace.path_labels && selTrace.path_labels[idx]); }).join(" \u2192 ");
      highlightTracesOnMap(selTrace.id, [selTrace], "Past Trace: " + chain);
    };
  }

  async function triggerRetryTrace(destId, destNum, destName, btnEl, metaEl) {
    if (!destId) return;
    var keyLow = String(destId).toLowerCase();
    state.retriedIds[keyLow] = Date.now();
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = "Queued";
      btnEl.style.borderColor = "#38bdf8";
      btnEl.style.color = "#38bdf8";
    }
    if (metaEl) {
      metaEl.textContent = "Queued \u00B7 Probing " + (destName || destId);
      metaEl.style.color = "#38bdf8";
    }
    try {
      var r = await fetch("/api/traceroute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ destId: destId, destNum: destNum, destName: destName || destId })
      });
      if (!r.ok && btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = "Retry";
      } else if (typeof window.__mmTriggerLiveMapSync === "function") {
        setTimeout(function () { window.__mmTriggerLiveMapSync(); }, 1000);
      }
    } catch (e) {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = "Retry";
      }
    }
  }

  function renderModalContent() {
    var stats = state.data.stats || {};
    var traces = filteredTraces();
    var sweeps = filteredSweeps();
    var allMatchingAll = filteredTraces("all");
    var singleMatching = filteredTraces("single");
    var failedTraces = collectFailedTraces(traces);
    var okTraces = traces.filter(function (t) { return t && t.status !== "failed"; });
    var graph = buildMeshWebGraph(okTraces);

    var totalOk = stats.total_successful != null ? stats.total_successful : (state.data.traces || []).length;
    var subEl = document.getElementById("mm-pt-sub");
    if (subEl) {
      subEl.textContent = "Sweep History & Topology \u00B7 " + totalOk + " traces \u00B7 " + graph.nodes.length + " nodes";
    }

    var radioLblEl = document.getElementById("mm-pt-radio-lbl");
    if (radioLblEl) {
      radioLblEl.textContent = resolveActiveRadioLabel();
    }

    var tabBtns = document.querySelectorAll("#mm-pt-tabs [data-tab]");
    tabBtns.forEach(function (b) {
      var tb = b.getAttribute("data-tab");
      if (tb === "all") b.textContent = "All (" + (allMatchingAll.length + sweeps.length) + ")";
      else if (tb === "sweeps") b.textContent = "Sweeps (" + sweeps.length + ")";
      else if (tb === "single") b.textContent = "Single (" + (singleMatching.length + failedTraces.length) + ")";
    });

    var activeStrip = document.getElementById("mm-pt-active-strip");
    var activeStripTxt = document.getElementById("mm-pt-active-strip-txt");
    if (activeStrip) {
      activeStrip.style.display = state.activeMapKey ? "flex" : "none";
      if (activeStripTxt) {
        activeStripTxt.textContent = state.activeMapTitle || "Past trace active on map";
      }
    }

    var selTrace = state.selectedTraceId ? (okTraces.find(function (t) { return t.id === state.selectedTraceId; }) || null) : null;

    renderTimelineSvg(okTraces, sweeps);
    renderSelectedHopGraphic(selTrace);
    renderSpiderwebSection(okTraces, graph);

    var listEl = document.getElementById("mm-pt-list");
    var listBadge = document.getElementById("mm-pt-list-badge");

    if (state.tab === "sweeps" && !state.selectedSweepId) {
      if (listBadge) {
        listBadge.textContent = sweeps.length + " Recent \u00B7 Sweeps";
      }
      if (!sweeps.length) {
        listEl.innerHTML = '<div style="padding:18px;text-align:center;color:#94a3b8;">No completed Auto-Trace sweeps recorded yet.</div>';
        return;
      }
      listEl.innerHTML = sweeps.map(function (sw, idx) {
        var swNum = Math.max(1, sweeps.length - idx);
        var dur = sw.duration_sec || Math.max(60, (sw.endedAt || 0) - (sw.startedAt || 0));
        var mins = Math.max(1, Math.round(dur / 60));
        var isSwMapped = state.activeMapKey === ("sw:" + sw.id);
        var conn = sw.connectedness || null;
        var okCnt = sw.success_count != null ? sw.success_count : (sw.tracedOk || 0);
        var sStart = sw.started_at || sw.startedAt || 0;
        var scTxt = (conn && typeof conn.score === "number") ? (" \u00B7 " + conn.score + "/100") : "";
        return (
          '<div class="mm-pt-row' + (isSwMapped ? " mapped" : "") + '" data-open-sw="' + escHtml(sw.id) + '">' +
            '<div style="min-width:0;flex:1;">' +
              '<div style="display:flex;align-items:center;gap:6px;">' +
                '<span style="color:#38bdf8;display:inline-flex;flex-shrink:0;">' + ico("cell_tower", 14) + "</span>" +
                '<span style="font-weight:700;color:#f8fafc;">Auto-Trace Sweep #' + swNum + "</span>" +
              "</div>" +
              '<div style="font-family:ui-monospace,monospace;font-size:11px;color:#94a3b8;margin-top:2px;">' +
                fmtShortTime(sStart) + " \u00B7 " + okCnt + " reached (" + mins + "m)" + scTxt +
              "</div>" +
            "</div>" +
            '<div style="display:flex;gap:5px;align-items:center;flex-shrink:0;">' +
              '<button type="button" class="mm-pt-btn-plot" data-map-sw="' + escHtml(sw.id) + '">' + (isSwMapped ? "Hide" : "Plot") + "</button>" +
              '<button type="button" class="mm-pt-btn-sm">Routes</button>' +
            "</div>" +
          "</div>"
        );
      }).join("");

      listEl.querySelectorAll("[data-map-sw]").forEach(function (btn) {
        btn.onclick = function (ev) {
          ev.stopPropagation();
          var swid = this.getAttribute("data-map-sw");
          var swObj = sweeps.find(function (s) { return s.id === swid; }) || null;
          var swTraces = getTracesForSweep(swObj);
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
      backBar =
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;gap:8px;flex-wrap:wrap;">' +
          '<button id="mm-pt-sw-back" type="button" class="mm-pt-btn-sm">&#8592; All Sweeps</button>' +
          '<button id="mm-pt-sw-mapall" type="button" class="mm-pt-btn-plot">' + (swMapped ? "Hide Sweep" : "Plot All Sweep Routes") + "</button>" +
        "</div>";
    }

    var sweepQuickRow = "";
    var visibleSweepBannerCount = 0;
    if (state.tab === "all" && sweeps.length > 0) {
      var topSw = sweeps[0];
      var topSwMapped = state.activeMapKey === ("sw:" + topSw.id);
      var topOk = topSw.success_count != null ? topSw.success_count : (topSw.tracedOk || 0);
      var topTs = topSw.ended_at || topSw.endedAt || topSw.started_at || topSw.startedAt || 0;
      var topConn = topSw.connectedness || null;
      var topScore = (topConn && typeof topConn.score === "number") ? (" \u00B7 " + topConn.score + "/100") : "";
      visibleSweepBannerCount = 1;
      sweepQuickRow =
        '<div class="mm-pt-row' + (topSwMapped ? " mapped" : " sel") + '" data-open-sw="' + escHtml(topSw.id) + '">' +
          '<div style="min-width:0;flex:1;">' +
            '<div style="display:flex;align-items:center;gap:6px;">' +
              '<span style="color:#38bdf8;display:inline-flex;flex-shrink:0;">' + ico("cell_tower", 14) + "</span>" +
              '<span style="font-weight:700;color:#f8fafc;">Auto-Trace Sweep #' + sweeps.length + "</span>" +
            "</div>" +
            '<div style="font-family:ui-monospace,monospace;font-size:11px;color:#94a3b8;margin-top:2px;">' +
              fmtShortTime(topTs) + " \u00B7 " + topOk + " reached" + topScore +
            "</div>" +
          "</div>" +
          '<button type="button" class="mm-pt-btn-plot" data-map-sw="' + escHtml(topSw.id) + '">' + (topSwMapped ? "Hide" : "Plot") + "</button>" +
        "</div>";
    }

    var totalRowsShown = visibleSweepBannerCount + okTraces.length + failedTraces.length;
    if (listBadge) {
      var tailTxt = sweeps.length > 0 ? ("Sweep #" + sweeps.length) : "Traces";
      listBadge.textContent = totalRowsShown + " Recent \u00B7 " + tailTxt;
    }

    if (!okTraces.length && !failedTraces.length && !sweepQuickRow) {
      listEl.innerHTML = backBar + '<div style="padding:16px;text-align:center;color:#94a3b8;">No logged traceroutes match the active filter.</div>';
    } else {
      var api = window.MeshMapsTopologyAPI;
      var snap = (api && typeof api.getSnapshot === "function") ? api.getSnapshot() : null;
      var nmap = (snap && snap.nodeMap instanceof Map) ? snap.nodeMap : new Map();

      var rowsHtml = okTraces.slice(0, 150).map(function (t) {
        var chain = (t.path || []).map(function (id, idx) { return resolveLabel(id, t.path_labels && t.path_labels[idx]); }).join(" \u2192 ");
        var col = hopColor(t.hops);
        var isSel = selTrace && selTrace.id === t.id;
        var isMap = state.activeMapKey === t.id;
        var dstId = t.dest || t.destId || ((t.path && t.path.length) ? t.path[t.path.length - 1] : "");
        var dstNode = dstId ? (nmap.get(dstId) || nmap.get(String(dstId).toLowerCase())) : null;
        var dstNum = parseNodeNum(dstId, dstNode);
        var dstName = t.dest_name || t.destName || dstId || "Node";
        var snrLast = (Array.isArray(t.snrs) && t.snrs.length) ? t.snrs[t.snrs.length - 1] : null;
        var snrMeta = typeof snrLast === "number" ? (" \u00B7 " + (snrLast > 0 ? "+" : "") + snrLast.toFixed(1) + " dB") : "";
        var hopTxt = t.hops === 0 ? "0 Hops" : (t.hops + (t.hops === 1 ? " Hop" : " Hops"));
        var isRetried = Boolean(dstId && state.retriedIds[String(dstId).toLowerCase()]);

        return (
          '<div class="mm-pt-row' + (isMap ? " mapped" : (isSel ? " sel" : "")) + '" data-row-tr="' + escHtml(t.id) + '">' +
            '<div style="min-width:160px;flex:1;">' +
              '<div style="display:flex;align-items:center;gap:6px;min-width:0;">' +
                '<span style="width:8px;height:8px;border-radius:50%;background:' + col + ';flex-shrink:0;"></span>' +
                '<span style="font-weight:700;color:#f8fafc;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + escHtml(chain || dstName) + "</span>" +
              "</div>" +
              '<div style="font-family:ui-monospace,monospace;font-size:11px;color:#94a3b8;margin-top:2px;">' +
                hopTxt + snrMeta + " \u00B7 " + fmtShortTime(t.ts) +
              "</div>" +
            "</div>" +
            '<div style="display:flex;align-items:center;gap:5px;flex-shrink:0;">' +
              '<button type="button" class="' + (isMap ? "mm-pt-btn-plot" : "mm-pt-btn-sm") + '" data-fly-tr="' + escHtml(t.id) + '">' + (isMap ? "Highlighted" : "Highlight") + "</button>" +
              (dstId ? '<button type="button" class="mm-pt-btn-sm" data-retry-id="' + escHtml(dstId) + '" data-retry-num="' + (dstNum || "") + '" data-retry-name="' + escHtml(dstName) + '"' + (isRetried ? " disabled" : "") + ">" + (isRetried ? "Queued" : "Retry") + "</button>" : "") +
            "</div>" +
          "</div>"
        );
      }).join("");

      var failedHtml = failedTraces.slice(0, 40).map(function (ft) {
        var chain = (ft.path || []).map(function (id, idx) { return resolveLabel(id, ft.path_labels && ft.path_labels[idx]); }).join(" \u2192 ");
        var dstId = ft.dest || ft.destId || "";
        var dstNode = dstId ? (nmap.get(dstId) || nmap.get(String(dstId).toLowerCase())) : null;
        var dstNum = ft.destNum || parseNodeNum(dstId, dstNode);
        var dstName = ft.dest_name || ft.destName || dstId || "Node";
        var isRetried = Boolean(dstId && state.retriedIds[String(dstId).toLowerCase()]);
        return (
          '<div class="mm-pt-row">' +
            '<div style="min-width:160px;flex:1;">' +
              '<div style="display:flex;align-items:center;gap:6px;min-width:0;">' +
                '<span style="width:8px;height:8px;border-radius:50%;background:#ef4444;flex-shrink:0;"></span>' +
                '<span style="font-weight:700;color:#f8fafc;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + escHtml(chain || dstName) + "</span>" +
              "</div>" +
              '<div class="mm-pt-fail-meta" style="font-family:ui-monospace,monospace;font-size:11px;color:' + (isRetried ? "#38bdf8" : "#ef4444") + ';margin-top:2px;">' +
                (isRetried ? ("Queued \u00B7 Probing " + escHtml(dstName)) : ("Failed \u00B7 " + escHtml(ft.reason || "Timeout") + " \u00B7 " + fmtShortTime(ft.ts))) +
              "</div>" +
            "</div>" +
            '<button type="button" class="mm-pt-btn-retry" data-retry-id="' + escHtml(dstId) + '" data-retry-num="' + (dstNum || "") + '" data-retry-name="' + escHtml(dstName) + '"' + (isRetried ? ' disabled style="border-color:#38bdf8;color:#38bdf8;"' : "") + ">" +
              (isRetried ? "Queued" : "Retry") +
            "</button>" +
          "</div>"
        );
      }).join("");

      listEl.innerHTML = backBar + sweepQuickRow + rowsHtml + failedHtml;
    }

    var backBtn = document.getElementById("mm-pt-sw-back");
    if (backBtn) backBtn.onclick = function () { state.selectedSweepId = null; renderModalContent(); };
    var mapAllBtn = document.getElementById("mm-pt-sw-mapall");
    if (mapAllBtn) mapAllBtn.onclick = function () {
      var swObj2 = sweeps.find(function (s) { return s.id === state.selectedSweepId; }) || null;
      highlightTracesOnMap("sw:" + state.selectedSweepId, okTraces, "Auto-Trace Sweep (" + okTraces.length + " routes)", swObj2);
    };

    listEl.querySelectorAll("[data-map-sw]").forEach(function (btn) {
      btn.onclick = function (ev) {
        ev.stopPropagation();
        var swid = this.getAttribute("data-map-sw");
        var swObj = sweeps.find(function (s) { return s.id === swid; }) || null;
        var swTraces = getTracesForSweep(swObj);
        highlightTracesOnMap("sw:" + swid, swTraces, "Auto-Trace Sweep (" + swTraces.length + " routes)", swObj);
      };
    });

    listEl.querySelectorAll("[data-open-sw]").forEach(function (rowEl) {
      rowEl.onclick = function () {
        state.selectedSweepId = this.getAttribute("data-open-sw");
        state.tab = "sweeps";
        document.querySelectorAll("#mm-pt-tabs [data-tab]").forEach(function (b) {
          var isA = b.getAttribute("data-tab") === "sweeps";
          b.classList.toggle("active", isA);
          b.setAttribute("aria-selected", isA ? "true" : "false");
        });
        renderModalContent();
      };
    });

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
        var tr = okTraces.find(function (x) { return x.id === id; });
        if (tr) {
          var chain = (tr.path || []).map(function (nid, idx) { return resolveLabel(nid, tr.path_labels && tr.path_labels[idx]); }).join(" \u2192 ");
          highlightTracesOnMap(tr.id, [tr], "Past Trace: " + chain);
        }
      };
    });

    listEl.querySelectorAll("[data-retry-id]").forEach(function (retryBtn) {
      retryBtn.onclick = function (ev) {
        ev.stopPropagation();
        var did = this.getAttribute("data-retry-id");
        var dnumRaw = this.getAttribute("data-retry-num");
        var dnum = dnumRaw ? parseInt(dnumRaw, 10) : null;
        var dname = this.getAttribute("data-retry-name") || did;
        var row = this.closest(".mm-pt-row");
        var metaEl = row ? row.querySelector(".mm-pt-fail-meta") : null;
        triggerRetryTrace(did, isFinite(dnum) ? dnum : null, dname, this, metaEl);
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
          syncSidebarSweepButton();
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

    try {
      var sr = await fetch("/api/v1/session?_=" + Date.now());
      if (sr.ok) {
        var sd = await sr.json();
        if (sd && (sd.active_short_name || sd.active_node_name)) {
          state.sessionRadioName = sd.active_short_name || sd.active_node_name;
        }
      }
    } catch (e3) {}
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
    getSweeps: function () {
      return (state.data && Array.isArray(state.data.sweeps)) ? state.data.sweeps : [];
    },
    plotLastSweep: plotLastSweepOnMap,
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
  window.addEventListener("mm-unit-changed", function () {
    if (state.open) renderModalContent();
  });
  setInterval(injectSidebarButtons, 2000);
  setInterval(fetchHistory, 6000);
})();
