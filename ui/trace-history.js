(function () {
  "use strict";
  if (window.__mmTraceHistoryLoadedV2) return;
  window.__mmTraceHistoryLoadedV2 = true;

  var state = {
    open: false,
    tab: "all",
    winSec: 0,
    query: "",
    data: { stats: {}, traces: [], sweeps: [] },
    selectedTraceId: null,
    selectedSweepId: null,
    activeMapKey: null,     // id of currently mapped trace or sweep
    activeMapTraces: [],    // traces currently rendered on map
    activeMapTitle: "",
    activeSweepMeta: null,
    isolateRoute: true,
    hoveredDest: null
  };

  var PAST_LAYER_IDS = ["mm-past-trace-glow", "mm-past-trace-line", "mm-past-trace-bridged", "mm-past-trace-pts"];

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
    return d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" });
  }

  function fmtAxisTime(tsSec, spanSec) {
    var d = new Date(tsSec * 1000);
    if (spanSec > 86400 * 1.5) {
      return d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    }
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  function getMapInstance() {
    var api = window.MeshMapsTopologyAPI;
    return (api && typeof api.getMap === "function" ? api.getMap() : null) || window.__meshmapsMap || null;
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
          if (i === 0 && tr.origin_name) fullNm = tr.origin_name;
          else if (i === ids.length - 1 && tr.dest_name) fullNm = tr.dest_name;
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
      radio: (sweepMeta && sweepMeta.radio) || (tracesList[0] && tracesList[0].radio) || "",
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

      // Click empty map canvas -> deselect active past trace cleanly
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

    // Suppress/restore background live node paths when Isolate Route is active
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
      banner.style.display = hasActive ? "flex" : "none";
      var noteEl = document.getElementById("mm-pt-banner-hidden-note");
      if (noteEl) noteEl.style.display = (!pathsOn && hasActive) ? "inline" : "none";
    }
  }

  function highlightTracesOnMap(key, tracesList, titleText, sweepMeta) {
    // Clicking the same active trace/sweep toggles it OFF
    if (state.activeMapKey === key) {
      clearMapHighlight();
      if (state.open) renderModalContent();
      return;
    }

    var map = getMapInstance();
    if (!map || !ensureMapHighlightLayers(map)) return;

    // Ensure Node Paths checkbox is enabled so the user immediately sees the route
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
      map.fitBounds(b, { padding: 95, maxZoom: 13.8, duration: 800 });
    } else if (built.boundsPts.length === 1) {
      map.flyTo({ center: built.boundsPts[0], zoom: 13, duration: 700 });
    }

    state.open = false;
    document.getElementById("mm-pt-modal").classList.remove("open");
    document.getElementById("mm-pt-tip").style.display = "none";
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
    // Clean up any clipped old button inside narrow row if we need a clean sub-row
    var existingRow = document.getElementById("mm-past-traces-row");
    if (!existingRow) {
      // Locate Auto-Trace controls container via #selAutoTraceMode, #btnAutoTrace, or button text "Auto-Trace"/"Stop Trace"
      var anchorBtn = document.getElementById("btnAutoTrace");
      if (!anchorBtn) {
        var allBtns = Array.from(document.querySelectorAll("button"));
        anchorBtn = allBtns.find(function (b) { return /auto-trace|stop trace/i.test(b.textContent || ""); });
      }
      if (!anchorBtn || !anchorBtn.parentElement) return;

      // Remove any old inline btnPastTraces that might overflow horizontally
      var oldInline = document.getElementById("btnPastTraces");
      if (oldInline && oldInline.parentElement === anchorBtn.parentElement) {
        oldInline.remove();
      }

      var row = document.createElement("div");
      row.id = "mm-past-traces-row";
      row.style.cssText = "display:flex;gap:6px;align-items:center;margin-top:5px;width:100%;";
      row.innerHTML =
        '<button id="btnPastTraces" type="button" title="Open timeline chart &amp; log of past successful traceroutes" style="flex:1;justify-content:center;background:#172554;border:1px solid #38bdf8;color:#e0f2fe;border-radius:6px;padding:5px 8px;font-size:11.5px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:5px;">' +
          '\uD83D\uDCCA Past Traces <span id="mm-pt-cnt" style="color:#7dd3fc;font-size:11px;">(0)</span>' +
        '</button>' +
        '<button id="btnClearPastTrace" type="button" title="Deselect and clear past trace from map" style="display:none;background:#4a044e;border:1px solid #e879f9;color:#fae8ff;border-radius:6px;padding:5px 9px;font-size:11.5px;font-weight:700;cursor:pointer;align-items:center;gap:4px;white-space:nowrap;">' +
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

    // Bind #chkPaths once so toggling Node Paths hides/restores Past Traces immediately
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
      "#mm-pt-modal{position:fixed;inset:0;z-index:9800;background:rgba(2,6,23,0.78);backdrop-filter:blur(7px);display:none;align-items:center;justify-content:center;font-family:system-ui,-apple-system,sans-serif;color:#e2e8f0;}",
      "#mm-pt-modal.open{display:flex;}",
      ".mm-pt-card{width:960px;max-width:95vw;max-height:90vh;background:#0f172a;border:1px solid rgba(148,163,184,0.3);border-radius:14px;box-shadow:0 24px 60px rgba(0,0,0,0.72);display:flex;flex-direction:column;overflow:hidden;}",
      ".mm-pt-hdr{padding:13px 18px;background:#090f1d;border-bottom:1px solid #1e293b;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;}",
      ".mm-pt-bar{padding:9px 18px;background:#0b1324;border-bottom:1px solid #1e293b;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;}",
      ".mm-pt-pill{background:#1e293b;color:#cbd5e1;border:1px solid #334155;border-radius:999px;padding:4px 11px;font-size:11.5px;font-weight:600;cursor:pointer;}",
      ".mm-pt-pill.active{background:#0284c7;border-color:#38bdf8;color:#fff;}",
      ".mm-pt-body{padding:14px 18px;overflow-y:auto;display:flex;flex-direction:column;gap:12px;}",
      ".mm-pt-chart-box{background:#070d19;border:1px solid #1e293b;border-radius:10px;padding:10px 12px;position:relative;}",
      ".mm-pt-hop-box{background:#0b1324;border:1px solid #1e293b;border-radius:10px;padding:10px 13px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;}",
      ".mm-pt-node-chip{display:inline-flex;align-items:center;gap:4px;padding:4px 9px;border-radius:7px;background:#1e293b;border:1px solid #334155;font-size:12px;font-weight:700;color:#f8fafc;}",
      ".mm-pt-node-chip.king{border-color:#ca8a04;background:#1f1a0d;color:#fde68a;}",
      ".mm-pt-list{display:flex;flex-direction:column;gap:6px;}",
      ".mm-pt-row{background:#0b1324;border:1px solid #1e293b;border-radius:8px;padding:8px 11px;display:flex;justify-content:space-between;align-items:center;gap:10px;cursor:pointer;font-size:12px;}",
      ".mm-pt-row:hover{border-color:#475569;}",
      ".mm-pt-row.sel{border-color:#38bdf8;background:#0f1d35;}",
      ".mm-pt-row.mapped{border-color:#e879f9;background:#240d30;}",
      ".mm-pt-tag{display:inline-block;padding:1px 7px;border-radius:999px;font-size:10.5px;font-weight:700;}",
      ".mm-pt-tag.single{background:rgba(56,189,248,0.16);color:#38bdf8;border:1px solid rgba(56,189,248,0.35);}",
      ".mm-pt-tag.auto{background:rgba(168,85,247,0.18);color:#c084fc;border:1px solid rgba(168,85,247,0.38);}",
      ".mm-pt-btn-sm{background:#1e293b;color:#e2e8f0;border:1px solid #334155;border-radius:6px;padding:4px 9px;font-size:11px;font-weight:600;cursor:pointer;}",
      ".mm-pt-btn-sm:hover{border-color:#38bdf8;color:#fff;}",
      "#mm-pt-tip{position:fixed;z-index:9999;pointer-events:none;background:rgba(9,15,29,0.96);border:1px solid #38bdf8;border-radius:8px;padding:7px 10px;font-size:11.5px;color:#f8fafc;box-shadow:0 10px 25px rgba(0,0,0,0.65);display:none;max-width:320px;}",
      "#mm-pt-map-banner{position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:9600;background:rgba(15,23,42,0.96);border:1.5px solid #e879f9;border-radius:999px;padding:6px 14px;display:none;align-items:center;gap:10px;font-family:system-ui,-apple-system,sans-serif;font-size:12px;color:#fae8ff;box-shadow:0 12px 32px rgba(0,0,0,0.68);max-width:86vw;}"
    ].join("\n");
    document.head.appendChild(st);

    var modal = document.createElement("div");
    modal.id = "mm-pt-modal";
    modal.innerHTML =
      '<div class="mm-pt-card">' +
        '<div class="mm-pt-hdr">' +
          '<div>' +
            '<div style="font-size:15px;font-weight:700;color:#f8fafc;">\uD83D\uDCCA Past Successful Traceroutes</div>' +
            '<div id="mm-pt-sub" style="font-size:11.5px;color:#94a3b8;margin-top:2px;">Only confirmed multi-hop &amp; direct RF traceroutes are logged</div>' +
          '</div>' +
          '<div style="display:flex;align-items:center;gap:8px;">' +
            '<button id="mm-pt-unmap-hdr" class="mm-pt-btn-sm" style="display:none;background:#4a044e;border-color:#e879f9;color:#fae8ff;">\u2715 Deselect Map Route</button>' +
            '<button id="mm-pt-export" class="mm-pt-btn-sm">Export CSV</button>' +
            '<button id="mm-pt-clear" class="mm-pt-btn-sm" style="color:#fca5a5;border-color:#7f1d1d;">Clear Log</button>' +
            '<button id="mm-pt-close" style="background:none;border:none;color:#94a3b8;font-size:19px;cursor:pointer;padding:0 4px;">\u2715</button>' +
          '</div>' +
        '</div>' +
        '<div class="mm-pt-bar">' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;" id="mm-pt-tabs">' +
            '<button class="mm-pt-pill active" data-tab="all">All Successful</button>' +
            '<button class="mm-pt-pill" data-tab="single">Single Traces</button>' +
            '<button class="mm-pt-pill" data-tab="sweeps">Completed Auto-Traces</button>' +
          '</div>' +
          '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">' +
            '<button class="mm-pt-pill" data-win="86400">24h</button>' +
            '<button class="mm-pt-pill" data-win="604800">7d</button>' +
            '<button class="mm-pt-pill active" data-win="0">All Time</button>' +
            '<input id="mm-pt-q" type="text" placeholder="Filter node / hop..." style="background:#020617;color:#f8fafc;border:1px solid #334155;border-radius:7px;padding:4px 9px;font-size:11.5px;width:145px;" />' +
          '</div>' +
        '</div>' +
        '<div class="mm-pt-body">' +
          '<div class="mm-pt-chart-box" id="mm-pt-chart-wrap"></div>' +
          '<div class="mm-pt-hop-box" id="mm-pt-hop-detail" style="display:none;"></div>' +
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
      '<span style="width:9px;height:9px;border-radius:50%;background:#e879f9;box-shadow:0 0 8px #e879f9;flex-shrink:0;"></span>' +
      '<span id="mm-pt-banner-txt" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:44vw;font-weight:600;"></span>' +
      '<span id="mm-pt-banner-hidden-note" style="display:none;color:#fbbf24;font-size:11px;">(Hidden by Node Paths)</span>' +
      '<label style="display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#e2e8f0;cursor:pointer;white-space:nowrap;" title="Hide unrelated live paths while inspecting this past trace">' +
        '<input type="checkbox" id="mm-pt-isolate" checked /> Isolate' +
      '</label>' +
      '<button id="mm-pt-reopen" class="mm-pt-btn-sm" style="border-color:#38bdf8;color:#bae6fd;">Timeline</button>' +
      '<button id="mm-pt-clr-map" class="mm-pt-btn-sm" style="background:#701a75;border-color:#f0abfc;color:#fff;font-weight:700;">\u2715 Deselect</button>';
    document.body.appendChild(banner);

    document.getElementById("mm-pt-isolate").onchange = function (e) {
      state.isolateRoute = e.target.checked;
      syncLayerVisibility();
    };
    document.getElementById("mm-pt-reopen").onclick = function () { openModal(); };
    document.getElementById("mm-pt-clr-map").onclick = function () { clearMapHighlight(); };
    document.getElementById("mm-pt-unmap-hdr").onclick = function () { clearMapHighlight(); };
    document.getElementById("mm-pt-close").onclick = function () { state.open = false; modal.classList.remove("open"); tip.style.display = "none"; };
    modal.addEventListener("click", function (e) { if (e.target === modal) { state.open = false; modal.classList.remove("open"); tip.style.display = "none"; } });

    // Escape key closes modal or deselects active map past trace
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        if (state.open) {
          state.open = false;
          modal.classList.remove("open");
          tip.style.display = "none";
        } else if (state.activeMapKey) {
          clearMapHighlight();
        }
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

    document.getElementById("mm-pt-export").onclick = function () {
      var rows = ["timestamp_iso,kind,radio,origin,destination,hops,dist_km,path"];
      (state.data.traces || []).forEach(function (t) {
        var chain = (t.path_labels || t.path || []).join(" -> ");
        rows.push([
          new Date(t.ts * 1000).toISOString(),
          t.kind,
          '"' + String(t.radio || "").replace(/"/g, '""') + '"',
          '"' + String(t.origin_short || t.origin || "") + '"',
          '"' + String(t.dest_name || t.dest || "").replace(/"/g, '""') + '"',
          t.hops,
          t.dist_km || 0,
          '"' + chain.replace(/"/g, '""') + '"'
        ].join(","));
      });
      var blob = new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8" });
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "meshmaps-past-traces.csv";
      a.click();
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
      if (state.winSec > 0 && (nowSec - t.ts) > state.winSec) return false;
      if (state.tab === "single" && t.kind !== "single") return false;
      if (state.tab === "sweeps" && state.selectedSweepId && t.sweep_id !== state.selectedSweepId) return false;
      if (state.tab === "sweeps" && !state.selectedSweepId && t.kind !== "auto") return false;
      if (q) {
        var hay = [t.dest, t.dest_name, t.dest_short, t.origin, t.origin_short, t.radio].concat(t.path || [], t.path_labels || []).join(" ").toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
  }

  function renderTimelineSvg(traces, sweeps) {
    var wrap = document.getElementById("mm-pt-chart-wrap");
    if (!traces.length) {
      wrap.innerHTML = '<div style="padding:26px;text-align:center;color:#64748b;font-size:12.5px;">No successful traceroutes match the current filter yet.</div>';
      return;
    }

    var W = 900, H = 205, padL = 74, padR = 26, padT = 22, padB = 32;
    var plotW = W - padL - padR, plotH = H - padT - padB;

    var minTs = Math.min.apply(null, traces.map(function (t) { return t.ts; }));
    var maxTs = Math.max.apply(null, traces.map(function (t) { return t.ts; }));
    if (maxTs - minTs < 60) { minTs -= 60; maxTs += 60; }
    else { var padTsec = (maxTs - minTs) * 0.05; minTs -= padTsec; maxTs += padTsec; }
    var span = Math.max(1, maxTs - minTs);

    function xOf(ts) { return padL + ((ts - minTs) / span) * plotW; }
    function yOf(hops) {
      var clamped = Math.min(4, Math.max(0, Number(hops || 0)));
      return padT + plotH - (clamped / 4) * plotH;
    }

    var svg = [];
    svg.push('<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;font-size:11px;color:#94a3b8;">');
    svg.push('<span><b>Timeline by Hop Depth</b> (click point to inspect/deselect \u00B7 purple bands = Completed Auto-Trace Sweeps)</span>');
    svg.push('<span style="display:flex;gap:10px;">' +
      '<span><i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#10b981;margin-right:4px;"></i>0-Hop</span>' +
      '<span><i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#22d3ee;margin-right:4px;"></i>1 Hop</span>' +
      '<span><i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#60a5fa;margin-right:4px;"></i>2 Hops</span>' +
      '<span><i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#fbbf24;margin-right:4px;"></i>3+ Hops</span>' +
      '</span></div>');

    svg.push('<svg id="mm-pt-svg" viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block;overflow:visible;">');

    (sweeps || []).forEach(function (sw) {
      if (sw.ended_at < minTs || sw.started_at > maxTs) return;
      var sx1 = Math.max(padL, xOf(sw.started_at));
      var sx2 = Math.min(W - padR, Math.max(sx1 + 8, xOf(sw.ended_at)));
      var isSelSw = state.selectedSweepId === sw.id;
      svg.push('<rect data-swid="' + sw.id + '" x="' + sx1.toFixed(1) + '" y="' + padT + '" width="' + (sx2 - sx1).toFixed(1) + '" height="' + plotH + '" rx="4" fill="' + (isSelSw ? 'rgba(192,132,252,0.22)' : 'rgba(168,85,247,0.11)') + '" stroke="rgba(192,132,252,0.35)" stroke-dasharray="3,3" style="cursor:pointer;" />');
      svg.push('<text x="' + ((sx1 + sx2) / 2).toFixed(1) + '" y="' + (padT - 5) + '" fill="#c084fc" font-size="9.5" text-anchor="middle">Sweep (' + sw.success_count + ')</text>');
    });

    var yLabels = ["Direct (0)", "1 Hop", "2 Hops", "3 Hops", "4+ Hops"];
    for (var h = 0; h <= 4; h++) {
      var yy = yOf(h).toFixed(1);
      svg.push('<line x1="' + padL + '" y1="' + yy + '" x2="' + (W - padR) + '" y2="' + yy + '" stroke="#1e293b" stroke-width="1" />');
      svg.push('<text x="' + (padL - 8) + '" y="' + (Number(yy) + 3.5) + '" fill="#94a3b8" font-size="10.5" text-anchor="end">' + yLabels[h] + '</text>');
    }

    for (var ti = 0; ti <= 4; ti++) {
      var tVal = minTs + (span * ti) / 4;
      var xx = xOf(tVal).toFixed(1);
      svg.push('<line x1="' + xx + '" y1="' + (padT + plotH) + '" x2="' + xx + '" y2="' + (padT + plotH + 5) + '" stroke="#334155" />');
      svg.push('<text x="' + xx + '" y="' + (H - 7) + '" fill="#94a3b8" font-size="10" text-anchor="middle">' + fmtAxisTime(tVal, span) + '</text>');
    }

    var selTrace = traces.find(function (t) { return t.id === state.selectedTraceId; }) || null;
    var focusDest = selTrace ? selTrace.dest : null;
    if (focusDest) {
      var sameDest = traces.filter(function (t) { return t.dest === focusDest; }).sort(function (a, b) { return a.ts - b.ts; });
      if (sameDest.length >= 2) {
        var ptsStr = sameDest.map(function (t) { return xOf(t.ts).toFixed(1) + "," + yOf(t.hops).toFixed(1); }).join(" ");
        svg.push('<polyline points="' + ptsStr + '" fill="none" stroke="#38bdf8" stroke-width="1.8" stroke-dasharray="4,3" opacity="0.75" />');
      }
    }

    traces.slice().reverse().forEach(function (t) {
      var cx = xOf(t.ts), cy = yOf(t.hops);
      var col = hopColor(t.hops);
      var isSel = selTrace && selTrace.id === t.id;
      var isMapped = state.activeMapKey === t.id;
      var r = isSel ? 7.2 : 5.2;
      if (isSel || isMapped) {
        svg.push('<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="11.5" fill="none" stroke="' + (isMapped ? '#e879f9' : '#f8fafc') + '" stroke-width="1.8" />');
      }
      if (t.kind === "auto") {
        var d = r * 1.15;
        var poly = [cx + "," + (cy - d), (cx + d) + "," + cy, cx + "," + (cy + d), (cx - d) + "," + cy].map(function (p) {
          var sp = p.split(","); return Number(sp[0]).toFixed(1) + "," + Number(sp[1]).toFixed(1);
        }).join(" ");
        svg.push('<polygon data-trid="' + t.id + '" points="' + poly + '" fill="' + col + '" stroke="#0f172a" stroke-width="1.4" style="cursor:pointer;" />');
      } else {
        svg.push('<circle data-trid="' + t.id + '" cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="' + r + '" fill="' + col + '" stroke="#0f172a" stroke-width="1.4" style="cursor:pointer;" />');
      }
    });

    svg.push("</svg>");
    wrap.innerHTML = svg.join("");

    var tip = document.getElementById("mm-pt-tip");
    var byId = {};
    traces.forEach(function (t) { byId[t.id] = t; });

    var dotEls = wrap.querySelectorAll("[data-trid]");
    for (var k = 0; k < dotEls.length; k++) {
      dotEls[k].onmouseenter = function (ev) {
        var tr = byId[this.getAttribute("data-trid")];
        if (!tr) return;
        var chain = (tr.path || []).map(function (id, idx) { return resolveLabel(id, tr.path_labels && tr.path_labels[idx]); }).join(" \u2192 ");
        tip.innerHTML =
          '<div style="font-weight:700;color:' + hopColor(tr.hops) + ';">' + (tr.dest_name || tr.dest) + ' (' + (tr.hops === 0 ? 'Direct RF' : (tr.hops + ' hop' + (tr.hops === 1 ? '' : 's'))) + ')</div>' +
          '<div style="color:#cbd5e1;margin:2px 0;">' + chain + '</div>' +
          '<div style="color:#94a3b8;font-size:10.5px;">' + fmtDateTime(tr.ts) + ' \u00B7 ' + (tr.kind === 'auto' ? 'Auto-Trace' : 'Single Trace') + '</div>';
        tip.style.display = "block";
        tip.style.left = Math.min(window.innerWidth - 330, ev.clientX + 14) + "px";
        tip.style.top = Math.max(12, ev.clientY - 24) + "px";
      };
      dotEls[k].onmousemove = function (ev) {
        tip.style.left = Math.min(window.innerWidth - 330, ev.clientX + 14) + "px";
        tip.style.top = Math.max(12, ev.clientY - 24) + "px";
      };
      dotEls[k].onmouseleave = function () { tip.style.display = "none"; };
      dotEls[k].onclick = function () {
        var clickedId = this.getAttribute("data-trid");
        state.selectedTraceId = (state.selectedTraceId === clickedId) ? null : clickedId;
        tip.style.display = "none";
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

  function renderSelectedHopGraphic(selTrace) {
    var box = document.getElementById("mm-pt-hop-detail");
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
      var isK = kings && kings.has(nid);
      var chip = '<span class="mm-pt-node-chip' + (isK ? ' king' : '') + '" title="' + nid + '">' + (isK ? '\uD83D\uDC51 ' : '') + lbl + '</span>';
      if (idx === 0) return chip;
      var snrTxt = (selTrace.snrs && selTrace.snrs[idx - 1] !== undefined) ? (' <small style="color:#94a3b8;">(' + selTrace.snrs[idx - 1] + 'dB)</small>') : '';
      return '<span style="color:#64748b;margin:0 5px;">\u2500\u2500' + snrTxt + '\u25B6</span>' + chip;
    }).join("");

    box.innerHTML =
      '<div style="flex:1;min-width:240px;">' +
        '<div style="font-size:11px;color:#94a3b8;margin-bottom:5px;">' +
          'Selected Route \u00B7 <b style="color:#e2e8f0;">' + fmtDateTime(selTrace.ts) + '</b> \u00B7 ' +
          '<span class="mm-pt-tag ' + selTrace.kind + '">' + (selTrace.kind === 'auto' ? 'Auto-Trace' : 'Single Trace') + '</span>' +
          (selTrace.radio ? (' \u00B7 via <b>' + selTrace.radio + '</b>') : '') +
          (selTrace.dist_km ? (' \u00B7 ' + selTrace.dist_km + ' km') : '') +
        '</div>' +
        '<div style="display:flex;align-items:center;flex-wrap:wrap;gap:2px;">' + hopsHtml + '</div>' +
      '</div>' +
      '<div style="display:flex;gap:6px;">' +
        '<button id="mm-pt-desel-row" class="mm-pt-btn-sm">Unselect</button>' +
        '<button id="mm-pt-fly-sel" style="background:' + (isMapped ? '#701a75' : '#0284c7') + ';color:#fff;border:none;border-radius:8px;padding:7px 13px;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;">' +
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
    document.getElementById("mm-pt-sub").textContent =
      (stats.total_successful || 0) + " successful traces (" +
      (stats.single_traces || 0) + " single \u00B7 " +
      (stats.auto_trace_hits || 0) + " auto-trace) \u00B7 " +
      (stats.completed_sweeps || 0) + " completed sweeps \u00B7 " +
      (stats.unique_nodes || 0) + " unique nodes";

    var unmapHdr = document.getElementById("mm-pt-unmap-hdr");
    if (unmapHdr) unmapHdr.style.display = state.activeMapKey ? "inline-block" : "none";

    var traces = filteredTraces();
    var sweeps = state.data.sweeps || [];
    var selTrace = state.selectedTraceId ? (traces.find(function (t) { return t.id === state.selectedTraceId; }) || null) : null;

    renderTimelineSvg(traces, sweeps);
    renderSelectedHopGraphic(selTrace);

    var listEl = document.getElementById("mm-pt-list");

    if (state.tab === "sweeps" && !state.selectedSweepId) {
      if (!sweeps.length) {
        listEl.innerHTML = '<div style="padding:18px;text-align:center;color:#64748b;">No completed Auto-Trace sweeps with confirmed traceroutes recorded yet.</div>';
        return;
      }
      listEl.innerHTML = sweeps.map(function (sw) {
        var mins = Math.max(1, Math.round((sw.duration_sec || 60) / 60));
        var isSwMapped = state.activeMapKey === ("sw:" + sw.id);
        var conn = sw.connectedness || null;
        var scBadge = "";
        if (conn && typeof conn.score === "number") {
          var sCol = scoreColor(conn.score);
          var kBadge = conn.king_count > 0 ? (' \u00B7 <span style="color:#fde68a;">\uD83D\uDC51 ' + conn.king_count + ' King' + (conn.king_count === 1 ? '' : 's') + '</span>') : '';
          scBadge = ' \u00B7 <span style="display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:800;border:1px solid ' + sCol + '66;color:' + sCol + ';background:rgba(15,23,42,0.7);">' + conn.score + '/100 ' + (conn.tier || '') + '</span>' + kBadge;
        }
        return '<div class="mm-pt-row' + (isSwMapped ? ' mapped' : '') + '" data-open-sw="' + sw.id + '">' +
          '<div>' +
            '<div style="font-weight:700;color:#f8fafc;display:flex;align-items:center;gap:6px;flex-wrap:wrap;"><span>\uD83E\uDDED Completed Auto-Trace Sweep \u00B7 <span style="color:#34d399;">' + sw.success_count + ' Successful Route' + (sw.success_count === 1 ? '' : 's') + '</span></span>' + scBadge + '</div>' +
            '<div style="font-size:11px;color:#94a3b8;margin-top:2px;">' + fmtDateTime(sw.started_at) + ' (' + mins + 'm) \u00B7 Mode: ' + (sw.mode || 'untraced') + (sw.radio ? (' \u00B7 Radio: ' + sw.radio) : '') + (sw.probed_count ? (' \u00B7 Probed: ' + sw.probed_count) : '') + (conn && conn.avg_snr != null ? (' \u00B7 Avg SNR: ' + conn.avg_snr + ' dB') : '') + '</div>' +
          '</div>' +
          '<div style="display:flex;gap:6px;align-items:center;">' +
            '<button class="mm-pt-btn-sm" data-map-sw="' + sw.id + '">' + (isSwMapped ? '\u2715 Hide Sweep' : '\uD83D\uDDFA\uFE0F Map Sweep') + '</button>' +
            '<button class="mm-pt-btn-sm">Inspect \u2192</button>' +
          '</div>' +
        '</div>';
      }).join("");

      var mapSwBtns = listEl.querySelectorAll("[data-map-sw]");
      for (var m = 0; m < mapSwBtns.length; m++) {
        mapSwBtns[m].onclick = function (ev) {
          ev.stopPropagation();
          var swid = this.getAttribute("data-map-sw");
          var swObj = (state.data.sweeps || []).find(function (s) { return s.id === swid; }) || null;
          var swTraces = (state.data.traces || []).filter(function (t) { return t.sweep_id === swid; });
          highlightTracesOnMap("sw:" + swid, swTraces, "Auto-Trace Sweep (" + swTraces.length + " routes)", swObj);
        };
      }
      var openSwRows = listEl.querySelectorAll("[data-open-sw]");
      for (var o = 0; o < openSwRows.length; o++) {
        openSwRows[o].onclick = function () {
          state.selectedSweepId = this.getAttribute("data-open-sw");
          renderModalContent();
        };
      }
      return;
    }

    var backBar = "";
    if (state.tab === "sweeps" && state.selectedSweepId) {
      var swKey = "sw:" + state.selectedSweepId;
      var swMapped = state.activeMapKey === swKey;
      backBar = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">' +
        '<button id="mm-pt-sw-back" class="mm-pt-btn-sm">\u2190 All Completed Sweeps</button>' +
        '<button id="mm-pt-sw-mapall" class="mm-pt-btn-sm" style="border-color:#e879f9;color:#fae8ff;">' + (swMapped ? '\u2715 Remove Sweep from Map' : '\uD83D\uDDFA\uFE0F Map All Routes in Sweep') + '</button>' +
      '</div>';
    }

    var rowsHtml = traces.slice(0, 150).map(function (t) {
      var chain = (t.path || []).map(function (id, idx) { return resolveLabel(id, t.path_labels && t.path_labels[idx]); }).join(" \u2192 ");
      var col = hopColor(t.hops);
      var isSel = selTrace && selTrace.id === t.id;
      var isMap = state.activeMapKey === t.id;
      return '<div class="mm-pt-row' + (isMap ? ' mapped' : (isSel ? ' sel' : '')) + '" data-row-tr="' + t.id + '">' +
        '<div style="min-width:0;flex:1;">' +
          '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">' +
            '<span style="font-weight:700;color:#f8fafc;">' + (t.dest_name || t.dest) + '</span>' +
            '<span style="font-size:11px;font-weight:700;color:' + col + ';">' + (t.hops === 0 ? 'Direct (0 Hops)' : (t.hops + ' Hop' + (t.hops === 1 ? '' : 's'))) + '</span>' +
            '<span class="mm-pt-tag ' + t.kind + '">' + (t.kind === 'auto' ? 'Auto-Trace' : 'Single') + '</span>' +
            (t.dist_km ? ('<span style="font-size:11px;color:#94a3b8;">' + t.dist_km + ' km</span>') : '') +
          '</div>' +
          '<div style="font-size:11.5px;color:#cbd5e1;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + chain + '</div>' +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:8px;white-space:nowrap;">' +
          '<span style="font-size:11px;color:#94a3b8;">' + fmtDateTime(t.ts) + '</span>' +
          '<button class="mm-pt-btn-sm" data-fly-tr="' + t.id + '" style="' + (isMap ? 'background:#701a75;border-color:#f0abfc;color:#fff;' : '') + '">' + (isMap ? '\u2715 Hide' : 'Map') + '</button>' +
        '</div>' +
      '</div>';
    }).join("");

    listEl.innerHTML = backBar + rowsHtml;

    var backBtn = document.getElementById("mm-pt-sw-back");
    if (backBtn) backBtn.onclick = function () { state.selectedSweepId = null; renderModalContent(); };
    var mapAllBtn = document.getElementById("mm-pt-sw-mapall");
    if (mapAllBtn) mapAllBtn.onclick = function () {
      var swObj2 = (state.data.sweeps || []).find(function (s) { return s.id === state.selectedSweepId; }) || null;
      highlightTracesOnMap("sw:" + state.selectedSweepId, traces, "Auto-Trace Sweep (" + traces.length + " routes)", swObj2);
    };

    var rowEls = listEl.querySelectorAll("[data-row-tr]");
    for (var r = 0; r < rowEls.length; r++) {
      rowEls[r].onclick = function () {
        var id = this.getAttribute("data-row-tr");
        state.selectedTraceId = (state.selectedTraceId === id) ? null : id;
        renderModalContent();
      };
    }
    var flyBtns = listEl.querySelectorAll("[data-fly-tr]");
    for (var f = 0; f < flyBtns.length; f++) {
      flyBtns[f].onclick = function (ev) {
        ev.stopPropagation();
        var id = this.getAttribute("data-fly-tr");
        var tr = traces.find(function (x) { return x.id === id; });
        if (tr) {
          var chain = (tr.path || []).map(function (nid, idx) { return resolveLabel(nid, tr.path_labels && tr.path_labels[idx]); }).join(" \u2192 ");
          highlightTracesOnMap(tr.id, [tr], "Past Trace: " + chain);
        }
      };
    }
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
          if (badge) badge.textContent = "(" + ((d.stats && d.stats.total_successful) || d.traces.length) + ")";
        }
      }
    } catch (e) {}
  }

  async function openModal() {
    ensureModalDom();
    await fetchHistory();
    if (!state.selectedTraceId && state.data.traces && state.data.traces.length) {
      state.selectedTraceId = state.data.traces[0].id;
    }
    state.open = true;
    document.getElementById("mm-pt-modal").classList.add("open");
    renderModalContent();
  }

  // Event-driven hook called by ui/index.html whenever traceroute data changes (no idle polling spam)
  window.MeshMapsTraceHistory = {
    notifyTracesUpdated: function () {
      fetchHistory().then(function () { if (state.open) renderModalContent(); });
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