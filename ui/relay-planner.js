(function () {
  "use strict";
  if (window.__mmRelayPlannerLoaded) return;
  window.__mmRelayPlannerLoaded = true;

  var state = {
    loading: false,
    auditClickMode: false,
    visibleOnMap: true,
    data: null,
    sites: [],
    customSite: null,
    selectedIdx: 0,
    selectedMastM: 12,
    kingDropdownOpen: false,
    selectedKingId: null,
    lastTopoSig: "",
    markers: []
  };

  var LAYER_IDS = ["mm-rp-los-glow", "mm-rp-los-clear", "mm-rp-los-graze", "mm-rp-target-ring"];

  var FALLBACK_ICONS = {
    crown: '<path d="M3 18h18l-1.5-9-4.5 4-3-6-3 6-4.5-4L3 18z"/><path d="M4 21h16"/>',
    warning: '<path d="M12 3L2 20h20L12 3z"/><path d="M12 10v4"/><circle cx="12" cy="17" r="1" fill="currentColor" stroke="none"/>',
    cell_tower: '<circle cx="12" cy="8" r="2" fill="currentColor" stroke="none"/><path d="M8.5 11.5a5 5 0 0 1 0-7M15.5 4.5a5 5 0 0 1 0 7M5.6 14.4a9 9 0 0 1 0-12.8M18.4 1.6a9 9 0 0 1 0 12.8M12 10l-4 11h8l-4-11zM9.2 17.5h5.6"/>',
    my_location: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="7"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
    expand_more: '<path d="M6 9l6 6 6-6"/>',
    directions: '<path d="M12 2l9.5 9.5a.7.7 0 0 1 0 1L12 22l-9.5-9.5a.7.7 0 0 1 0-1L12 2z"/><path d="M9 15v-3a1 1 0 0 1 1-1h5"/><path d="M13 8.5l2.5 2.5L13 13.5"/>',
    close: '<path d="M18 6L6 18M6 6l12 12"/>'
  };

  function ico(name, size) {
    if (typeof window.mmIcon === "function") return window.mmIcon(name, size);
    var s = Number(size) || 14;
    var p = FALLBACK_ICONS[name] || FALLBACK_ICONS.crown;
    return '<svg class="mm-ico" width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + p + "</svg>";
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function isMetric() {
    if (typeof window.mmDistUnit === "function") return window.mmDistUnit() === "km";
    try { return localStorage.getItem("mm_dist_unit") === "km"; } catch (_) { return false; }
  }

  function fmtMast(mVal, compact) {
    var n = Number(mVal) || 0;
    var sp = compact ? "" : " ";
    return isMetric() ? (Math.round(n) + sp + "m") : (Math.round(n * 3.28084) + sp + "ft");
  }

  function getTopoSnapshot() {
    var api = window.MeshMapsTopologyAPI;
    if (api && typeof api.getSnapshot === "function") {
      try {
        return api.getSnapshot() || null;
      } catch (e) {}
    }
    return null;
  }

  function getMap() {
    var api = window.MeshMapsTopologyAPI;
    return (api && typeof api.getMap === "function" ? api.getMap() : null) || window.__meshmapsMap || null;
  }

  function scoreCol(sc) {
    if (sc >= 80) return "#10b981";
    if (sc >= 65) return "#22d3ee";
    if (sc >= 48) return "#fbbf24";
    return "#f97316";
  }

  function activeSite() {
    if (state.selectedIdx === -1 && state.customSite) return state.customSite;
    if (state.sites && state.sites[state.selectedIdx]) return state.sites[state.selectedIdx];
    return null;
  }

  function computeSpofState(snap) {
    var dropped = (snap && snap.dropped instanceof Set) ? snap.dropped : new Set();
    var routes = (snap && snap.routes instanceof Map) ? snap.routes : new Map();
    var kings = (snap && snap.kings instanceof Map) ? snap.kings : new Map();
    var nodeMap = (snap && snap.nodeMap instanceof Map) ? snap.nodeMap : new Map();
    var originId = snap && snap.originId ? snap.originId : null;

    var tracedTotal = 0;
    var severedCount = 0;
    var relayCounts = new Map();

    routes.forEach(function (rt, dstId) {
      if (!rt || dstId === originId) return;
      if (rt.mode !== "traced" && rt.mode !== "severed") return;
      tracedTotal++;
      if (rt.mode === "severed") severedCount++;
      var path = rt.origPathIds || rt.origPath || rt.pathIds || [];
      if (path.length >= 3) {
        var seenInRoute = new Set();
        for (var i = 1; i < path.length - 1; i++) {
          var mid = path[i];
          if (!mid || mid === originId || mid === dstId || seenInRoute.has(mid)) continue;
          seenInRoute.add(mid);
          relayCounts.set(mid, (relayCounts.get(mid) || 0) + 1);
        }
      }
    });

    var worstSpof = null;
    kings.forEach(function (k, kId) {
      if (!k) return;
      var id = k.id || kId;
      var cnt = Math.max(Number(k.count || 0), relayCounts.get(id) || 0);
      if (cnt >= 2) {
        var nd = nodeMap.get(id) || nodeMap.get(String(id).toLowerCase());
        var lbl = (nd && (nd.shortName || nd.name)) || k.label || String(id).slice(-4);
        var pct = tracedTotal > 0 ? Math.round((cnt / tracedTotal) * 100) : Number(k.sharePct || 0);
        if (!worstSpof || cnt > worstSpof.count) {
          worstSpof = { id: id, label: lbl, count: cnt, dropPct: pct };
        }
      }
    });

    if (!worstSpof) {
      relayCounts.forEach(function (cnt, rid) {
        if (cnt >= 2) {
          var nd = nodeMap.get(rid) || nodeMap.get(String(rid).toLowerCase());
          var lbl = (nd && (nd.shortName || nd.name)) || String(rid).slice(-4);
          var pct = tracedTotal > 0 ? Math.round((cnt / tracedTotal) * 100) : 0;
          if (!worstSpof || cnt > worstSpof.count) {
            worstSpof = { id: rid, label: lbl, count: cnt, dropPct: pct };
          }
        }
      });
    }

    var dropReachPct = tracedTotal > 0 ? Math.round((severedCount / tracedTotal) * 100) : 0;
    return {
      dropped: dropped,
      tracedTotal: tracedTotal,
      severedCount: severedCount,
      dropReachPct: dropReachPct,
      worstSpof: worstSpof
    };
  }

  function collectKingSiteItems(snap) {
    var kings = (snap && snap.kings instanceof Map) ? snap.kings : new Map();
    var nodeMap = (snap && snap.nodeMap instanceof Map) ? snap.nodeMap : new Map();
    var dropped = (snap && snap.dropped instanceof Set) ? snap.dropped : new Set();

    var activeItems = [];
    kings.forEach(function (k, kId) {
      if (!k) return;
      var id = k.id || kId;
      var nd = nodeMap.get(id) || nodeMap.get(String(id).toLowerCase()) || null;
      var fullName = (nd && (nd.name || nd.shortName)) || k.label || String(id);
      var snrTxt = (nd && typeof nd.snr === "number") ? ((nd.snr > 0 ? "+" : "") + nd.snr.toFixed(1) + " dB") : null;
      activeItems.push({
        kind: "active",
        id: id,
        name: fullName,
        shortLabel: k.label || (nd && nd.shortName) || String(id).slice(-4),
        count: Number(k.count || 0),
        sharePct: Number(k.sharePct || 0),
        snrTxt: snrTxt,
        hasGps: Boolean(k.hasGps || (nd && typeof nd.lat === "number" && typeof nd.lon === "number")),
        isDropped: dropped.has(id)
      });
    });

    activeItems.sort(function (a, b) {
      return (b.count - a.count) || (b.sharePct - a.sharePct) || a.name.localeCompare(b.name);
    });

    var plannedItems = (state.sites || []).map(function (s, idx) {
      return {
        kind: "planned",
        idx: idx,
        id: "plan_" + idx,
        name: s.label || ("Candidate Site #" + (idx + 1)),
        mastM: s.optimal_mast_m,
        score: s.site_score,
        clearNodes: s.clear_nodes,
        grazeNodes: s.graze_nodes,
        site: s
      };
    });

    if (state.customSite) {
      plannedItems.push({
        kind: "planned",
        idx: -1,
        id: "plan_custom",
        name: state.customSite.label || "Audited Pin",
        mastM: state.customSite.optimal_mast_m,
        score: state.customSite.site_score,
        clearNodes: state.customSite.clear_nodes,
        grazeNodes: state.customSite.graze_nodes,
        site: state.customSite
      });
    }

    return { active: activeItems, planned: plannedItems };
  }

  function snapshotSig(snap) {
    if (!snap) return "";
    var kStr = "";
    if (snap.kings instanceof Map) {
      var kArr = [];
      snap.kings.forEach(function (k, id) { kArr.push(id + ":" + (k.count || 0) + ":" + (k.sharePct || 0)); });
      kArr.sort();
      kStr = kArr.join(",");
    }
    var dStr = "";
    if (snap.dropped instanceof Set) {
      dStr = Array.from(snap.dropped).sort().join(",");
    }
    var rSize = snap.routes instanceof Map ? snap.routes.size : 0;
    return (snap.originId || "") + "|" + rSize + "|" + kStr + "|" + dStr;
  }

  function ensureMapLayers(map) {
    if (!map || !map.getSource) return false;
    if (!map.getSource("mm-rp-src")) {
      map.addSource("mm-rp-src", {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] }
      });
      map.addLayer({
        id: "mm-rp-los-glow",
        type: "line",
        source: "mm-rp-src",
        filter: ["==", ["get", "kind"], "clear"],
        paint: { "line-color": "#10b981", "line-width": 7, "line-opacity": 0.22, "line-blur": 3 }
      });
      map.addLayer({
        id: "mm-rp-los-clear",
        type: "line",
        source: "mm-rp-src",
        filter: ["==", ["get", "kind"], "clear"],
        paint: { "line-color": "#34d399", "line-width": 2.4, "line-opacity": 0.92 }
      });
      map.addLayer({
        id: "mm-rp-los-graze",
        type: "line",
        source: "mm-rp-src",
        filter: ["==", ["get", "kind"], "graze"],
        paint: { "line-color": "#fbbf24", "line-width": 2.0, "line-dasharray": [3, 2], "line-opacity": 0.85 }
      });
      map.addLayer({
        id: "mm-rp-target-ring",
        type: "circle",
        source: "mm-rp-src",
        filter: ["==", ["get", "kind"], "rescued"],
        paint: {
          "circle-radius": 7.5,
          "circle-color": "rgba(16,185,129,0.18)",
          "circle-stroke-width": 2,
          "circle-stroke-color": "#34d399"
        }
      });
    }
    return true;
  }

  function clearMarkers() {
    state.markers.forEach(function (m) { try { m.remove(); } catch (e) {} });
    state.markers = [];
  }

  function renderMapOverlay(flyToActive) {
    var map = getMap();
    if (!map || !ensureMapLayers(map)) return;

    clearMarkers();
    var site = activeSite();
    if (!state.visibleOnMap || (!state.sites.length && !state.customSite)) {
      map.getSource("mm-rp-src").setData({ type: "FeatureCollection", features: [] });
      return;
    }

    var mh = (site && (state.selectedMastM || site.optimal_mast_m)) || 15;
    var links = (site && site.links_by_mast && site.links_by_mast[String(mh)]) || [];
    var feats = [];

    if (site) {
      links.forEach(function (lk) {
        feats.push({
          type: "Feature",
          properties: { kind: lk.quality, to: lk.short },
          geometry: { type: "LineString", coordinates: [[site.lon, site.lat], [lk.lon, lk.lat]] }
        });
        if (lk.rescued) {
          feats.push({
            type: "Feature",
            properties: { kind: "rescued", short: lk.short },
            geometry: { type: "Point", coordinates: [lk.lon, lk.lat] }
          });
        }
      });
    }
    map.getSource("mm-rp-src").setData({ type: "FeatureCollection", features: feats });
    LAYER_IDS.forEach(function (id) {
      if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", "visible");
    });

    var allPins = state.sites.map(function (s, idx) { return { site: s, idx: idx, isCustom: false }; });
    if (state.customSite) allPins.push({ site: state.customSite, idx: -1, isCustom: true });

    allPins.forEach(function (item) {
      if (!window.maplibregl) return;
      var s = item.site;
      var isSel = (item.idx === state.selectedIdx);
      var col = item.isCustom ? "#38bdf8" : (item.idx === 0 ? "#fbbf24" : "#cbd5e1");
      var el = document.createElement("div");
      el.className = "mm-rp-pin" + (isSel ? " active" : "");
      el.style.cssText =
        "cursor:pointer;padding:4px 8px;border-radius:999px;font-size:11px;font-weight:800;display:flex;align-items:center;gap:4px;" +
        "background:" + (isSel ? "#0f172a" : "rgba(15,23,42,0.88)") + ";" +
        "border:2px solid " + (isSel ? col : "rgba(148,163,184,0.55)") + ";" +
        "color:" + col + ";box-shadow:0 4px 14px rgba(0,0,0,0.65);z-index:" + (isSel ? "35" : "22") + ";";
      var dispMast = isSel && state.selectedMastM ? state.selectedMastM : s.optimal_mast_m;
      el.innerHTML =
        (item.isCustom ? "Audit" : ("KING #" + (item.idx + 1))) +
        ' <span style="color:#f8fafc;">' + fmtMast(dispMast, true) + "</span>" +
        ' <span style="color:' + scoreCol(s.site_score) + ';">(' + s.site_score + ")</span>";
      el.title = (item.isCustom ? "Audited Site" : ("Rank #" + (item.idx + 1))) + " - Click to inspect sightlines & mast height";
      el.onclick = function (ev) {
        ev.stopPropagation();
        state.selectedIdx = item.idx;
        state.selectedMastM = s.optimal_mast_m;
        renderCardBody();
        renderMapOverlay(false);
      };
      var mk = new window.maplibregl.Marker({ element: el, anchor: "bottom" })
        .setLngLat([s.lon, s.lat])
        .addTo(map);
      state.markers.push(mk);
    });

    if (flyToActive && site) {
      map.flyTo({ center: [site.lon, site.lat], zoom: Math.max(map.getZoom(), 11.6), duration: 750 });
    }
  }

  function clearAllPlannerOverlays() {
    state.visibleOnMap = false;
    state.auditClickMode = false;
    clearMarkers();
    var map = getMap();
    if (map && map.getSource && map.getSource("mm-rp-src")) {
      map.getSource("mm-rp-src").setData({ type: "FeatureCollection", features: [] });
    }
    if (map && map.getCanvas) map.getCanvas().style.cursor = "";
    renderCardBody();
  }

  async function runAutoPlanner(forceRefresh) {
    if (state.loading) return;
    state.loading = true;
    state.visibleOnMap = true;
    renderCardBody();
    try {
      var url = "/api/relay-planner?top=5" + (forceRefresh ? "&force=1" : "") + "&_=" + Date.now();
      var r = await fetch(url);
      var d = await r.json();
      if (d && d.ok && Array.isArray(d.sites)) {
        state.data = d;
        state.sites = d.sites;
        state.selectedIdx = 0;
        state.selectedMastM = d.sites[0] ? d.sites[0].optimal_mast_m : 15;
        var badge = document.getElementById("mmBadgePlanner");
        if (badge && d.sites[0]) {
          badge.textContent = "#1: " + fmtMast(d.sites[0].optimal_mast_m, true) + " (" + d.sites[0].site_score + "/100)";
        }
        renderCardBody();
        renderMapOverlay(true);
      } else {
        alert("Relay Planner: " + ((d && d.error) || "Unable to compute sites right now."));
      }
    } catch (e) {
      alert("Relay Planner service warming up - try again in 2 seconds.");
    } finally {
      state.loading = false;
      renderCardBody();
    }
  }

  async function runCustomSiteAudit(lat, lon) {
    if (state.loading) return;
    state.loading = true;
    state.auditClickMode = false;
    state.visibleOnMap = true;
    var map = getMap();
    if (map && map.getCanvas) map.getCanvas().style.cursor = "";
    renderCardBody();
    try {
      var url = "/api/relay-planner?lat=" + encodeURIComponent(lat) + "&lon=" + encodeURIComponent(lon) + "&_=" + Date.now();
      var r = await fetch(url);
      var d = await r.json();
      if (d && d.ok && d.custom_site) {
        if (!state.data) state.data = d;
        state.customSite = d.custom_site;
        state.selectedIdx = -1;
        state.selectedMastM = d.custom_site.optimal_mast_m;
        renderCardBody();
        renderMapOverlay(false);
      }
    } catch (e) {} finally {
      state.loading = false;
      renderCardBody();
    }
  }

  function routeToSite(site) {
    if (!site) return;
    if (typeof window.__mmRouteToPlannerSite === "function") {
      window.__mmRouteToPlannerSite(site.lat, site.lon, (site.label || "KING Relay Site") + " (" + fmtMast(site.optimal_mast_m, true) + " mast)");
    }
  }

  function snapMastToSiteCurve(site, targetM) {
    var curve = (site && Array.isArray(site.mast_curve)) ? site.mast_curve : [];
    if (!curve.length) return targetM;
    var best = curve.reduce(function (a, b) {
      return Math.abs(b.mast_m - targetM) < Math.abs(a.mast_m - targetM) ? b : a;
    }, curve[0]);
    return best.mast_m;
  }

  function renderCardBody() {
    var body = document.getElementById("mmRpBody");
    if (!body) return;

    var snap = getTopoSnapshot();
    state.lastTopoSig = snapshotSig(snap);
    var spof = computeSpofState(snap);
    var kingGroups = collectKingSiteItems(snap);
    var site = activeSite();
    var sum = (state.data && state.data.network_summary) || null;

    var badge = document.getElementById("mmBadgePlanner");
    if (badge) {
      if (site) {
        badge.textContent = (state.selectedIdx === -1 ? "Pin: " : ("#" + (state.selectedIdx + 1) + ": ")) + fmtMast(site.optimal_mast_m, true) + " (" + site.site_score + "/100)";
      } else if (kingGroups.active.length > 0) {
        badge.textContent = kingGroups.active.length + " KING" + (kingGroups.active.length === 1 ? "" : "s");
      } else {
        badge.textContent = "906 MHz";
      }
    }

    // 1. SPOF Warning Banner (renders when towers dropped OR any single relay anchors >= 2 traced routes)
    var spofBannerHtml = "";
    if (spof.dropped.size > 0) {
      var dropTxt = "SPOF What-If: " + spof.dropped.size + " tower" + (spof.dropped.size === 1 ? "" : "s") + " dropped" +
        (spof.dropReachPct > 0 ? (" (-" + spof.dropReachPct + "% reach)") : "");
      spofBannerHtml =
        '<div id="mmRpSpofBanner" style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 9px;border-radius:8px;background:#141b29;border:1px solid #f97316;color:#f97316;">' +
          '<div style="display:flex;align-items:center;gap:6px;min-width:0;font-size:11px;font-weight:700;">' +
            '<span style="display:inline-flex;flex-shrink:0;">' + ico("warning", 15) + "</span>" +
            '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(dropTxt) + "</span>" +
          "</div>" +
          '<button type="button" id="btnRpSpofRestore" style="background:none;border:none;color:#f97316;font-size:11px;font-weight:700;text-decoration:underline;cursor:pointer;padding:2px 4px;flex-shrink:0;">Restore</button>' +
        "</div>";
    } else if (spof.worstSpof && spof.worstSpof.count >= 2) {
      var riskTxt = "SPOF Alert: " + spof.worstSpof.label + " anchors " + spof.worstSpof.count + " routes (-" + spof.worstSpof.dropPct + "% reach)";
      spofBannerHtml =
        '<div id="mmRpSpofBanner" style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 9px;border-radius:8px;background:#141b29;border:1px solid #f97316;color:#f97316;">' +
          '<div style="display:flex;align-items:center;gap:6px;min-width:0;font-size:11px;font-weight:700;">' +
            '<span style="display:inline-flex;flex-shrink:0;">' + ico("warning", 15) + "</span>" +
            '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(riskTxt) + "</span>" +
          "</div>" +
          '<button type="button" id="btnRpSpofSim" data-spof-id="' + esc(spof.worstSpof.id) + '" style="background:none;border:none;color:#fbbf24;font-size:11px;font-weight:700;text-decoration:underline;cursor:pointer;padding:2px 4px;flex-shrink:0;">Sim Drop</button>' +
        "</div>";
    }

    // 2. Optimal KING Site Planner Card (with persistent 3m-30m Mast Height Slider + "Rec: 15m" pill)
    var mastCurveArr = (site && Array.isArray(site.mast_curve)) ? site.mast_curve : [];
    var minM = mastCurveArr.length ? mastCurveArr[0].mast_m : 3;
    var maxM = mastCurveArr.length ? mastCurveArr[mastCurveArr.length - 1].mast_m : 30;
    var recMast = (site && typeof site.optimal_mast_m === "number") ? site.optimal_mast_m : 15;
    var curMast = site ? (state.selectedMastM || site.optimal_mast_m) : (state.selectedMastM || 12);
    if (curMast < minM) curMast = minM;
    if (curMast > maxM) curMast = maxM;
    var recPct = maxM > minM ? Math.max(8, Math.min(92, ((recMast - minM) / (maxM - minM)) * 100)) : 44.4;

    var curCurve = null;
    if (site) {
      curCurve = mastCurveArr.find(function (m) { return m.mast_m === curMast; }) || {
        mast_m: curMast,
        mast_ft: Math.round(curMast * 3.28084),
        site_score: site.site_score,
        clear_nodes: site.clear_nodes,
        graze_nodes: site.graze_nodes,
        rescued_nodes: site.rescued_nodes,
        deadspots_lit: site.deadspots_lit
      };
    }

    var mastSliderHtml =
      '<div style="display:flex;flex-direction:column;gap:4px;">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
          '<label for="rngRpMast" style="font-size:11.5px;font-weight:700;color:#f8fafc;">Mast Height</label>' +
          '<span id="mastHeightVal" class="mm-mono" style="font-size:11.5px;font-weight:700;color:#38bdf8;">' + fmtMast(curMast, false) + "</span>" +
        "</div>" +
        '<div style="position:relative;padding-top:24px;">' +
          '<div style="position:absolute;top:0;left:' + recPct.toFixed(1) + '%;transform:translateX(-50%);display:flex;flex-direction:column;align-items:center;pointer-events:none;">' +
            '<span class="mm-mono" style="padding:1px 7px;border-radius:999px;background:#060911;border:1px solid #10b981;color:#34d399;font-size:10.5px;font-weight:700;white-space:nowrap;">Rec: ' + fmtMast(recMast, true) + "</span>" +
            '<span style="width:1px;height:6px;background:#10b981;"></span>' +
          "</div>" +
          '<input type="range" id="rngRpMast" aria-label="Mast Height" min="' + minM + '" max="' + maxM + '" value="' + curMast + '" style="width:100%;margin:0;accent-color:#38bdf8;cursor:pointer;" />' +
        "</div>" +
        '<div class="mm-mono" style="display:flex;justify-content:space-between;font-size:10.5px;color:#94a3b8;">' +
          "<span>" + fmtMast(minM, true) + "</span>" +
          "<span>" + fmtMast(Math.round((minM + maxM) / 2), true) + "</span>" +
          "<span>" + fmtMast(maxM, true) + "</span>" +
        "</div>" +
      "</div>";

    var plannerHeaderHtml =
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">' +
        '<span style="font-size:13px;font-weight:700;color:#f8fafc;">Optimal KING Site Planner</span>' +
        '<div style="display:flex;align-items:center;gap:5px;flex-shrink:0;">' +
          '<button type="button" id="btnRpCalc" style="min-height:34px;padding:5px 10px;border-radius:7px;background:#0369a1;border:1px solid #38bdf8;color:#f8fafc;font-size:11px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;gap:5px;">' +
            ico("cell_tower", 14) +
            '<span id="planKingSitesLabel">' + (state.loading ? "Analyzing..." : "Plan KING Sites") + "</span>" +
          "</button>" +
          '<button type="button" id="btnRpAuditPin" title="Click any point on the map to audit its exact KING score &amp; optimal mast height" style="min-height:34px;padding:5px 8px;border-radius:7px;background:' + (state.auditClickMode ? "#0369a1" : "#1e293b") + ";border:1px solid " + (state.auditClickMode ? "#38bdf8" : "#334155") + ';color:#f8fafc;font-size:11px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;gap:4px;">' +
            ico("my_location", 13) +
            "<span>" + (state.auditClickMode ? "Click Map" : "Audit Pin") + "</span>" +
          "</button>" +
          ((state.sites.length || state.customSite) && state.visibleOnMap
            ? '<button type="button" id="btnRpClear" title="Hide planner pins &amp; sightlines" style="min-height:34px;padding:5px 8px;border-radius:7px;background:#1e293b;border:1px solid #475569;color:#cbd5e1;cursor:pointer;display:inline-flex;align-items:center;">' + ico("close", 13) + "</button>"
            : "") +
        "</div>" +
      "</div>";

    var siteDetailsHtml = "";
    if (!site) {
      siteDetailsHtml =
        '<div style="font-size:11px;color:#94a3b8;line-height:1.4;">' +
          "Analyzes <b>Auto-Trace sweeps</b>, <b>GPS nodes</b>, <b>RF deadspots</b>, and <b>DEM + 3D buildings</b> to find the optimal KING relay site &amp; mast height." +
        "</div>";
    } else {
      var sumStrip = sum
        ? '<div style="font-size:10.5px;color:#94a3b8;background:#060911;border:1px solid #1e293b;border-radius:7px;padding:5px 8px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:4px;">' +
            "<span><b>" + sum.total_nodes + "</b> nodes (" + sum.unreachable_nodes + " untraced)</span>" +
            "<span><b>" + sum.sweeps_analyzed + "</b> sweeps &middot; <b>" + sum.deadspot_zones + "</b> deadspots</span>" +
          "</div>"
        : "";

      var rankTabs = "";
      if (state.sites.length > 0 || state.customSite) {
        var pills = state.sites.map(function (s, idx) {
          var isA = (idx === state.selectedIdx);
          return '<button type="button" data-rp-idx="' + idx + '" style="flex:1;min-width:48px;padding:4px 5px;border-radius:6px;font-size:10.5px;font-weight:700;cursor:pointer;background:' + (isA ? "rgba(251,191,36,0.16)" : "#0f141e") + ";border:1px solid " + (isA ? "#fbbf24" : "#334155") + ";color:" + (isA ? "#fde68a" : "#94a3b8") + ';">' +
            "#" + (idx + 1) + " (" + s.site_score + ")" +
          "</button>";
        });
        if (state.customSite) {
          var isC = (state.selectedIdx === -1);
          pills.push('<button type="button" data-rp-idx="-1" style="padding:4px 7px;border-radius:6px;font-size:10.5px;font-weight:700;cursor:pointer;background:' + (isC ? "#0369a1" : "#0f141e") + ";border:1px solid " + (isC ? "#38bdf8" : "#334155") + ";color:" + (isC ? "#f8fafc" : "#94a3b8") + ';">Pin (' + state.customSite.site_score + ")</button>");
        }
        rankTabs = '<div style="display:flex;gap:4px;flex-wrap:wrap;">' + pills.join("") + "</div>";
      }

      var mastBtns = mastCurveArr.map(function (m) {
        var isOpt = (m.mast_m === site.optimal_mast_m);
        var isCur = (m.mast_m === curMast);
        var bg = isCur ? (isOpt ? "#065f46" : "#0369a1") : "#0f141e";
        var brd = isOpt ? "#10b981" : (isCur ? "#38bdf8" : "#334155");
        return '<button type="button" data-rp-mast="' + m.mast_m + '" title="' + fmtMast(m.mast_m, false) + ": " + m.clear_nodes + " Clear LOS + " + m.graze_nodes + " Graze (Score " + m.site_score + '/100)" style="padding:4px 5px;border-radius:6px;font-size:10px;font-weight:700;cursor:pointer;background:' + bg + ";border:1px solid " + brd + ";color:" + (isOpt ? "#a7f3d0" : "#e2e8f0") + ';">' +
          fmtMast(m.mast_m, true) + (isOpt ? " *" : "") +
        "</button>";
      }).join("");

      var sCol = scoreCol(curCurve.site_score);
      siteDetailsHtml =
        sumStrip +
        rankTabs +
        '<div style="background:#0f141e;border:1px solid #334155;border-radius:9px;padding:8px 9px;display:flex;flex-direction:column;gap:7px;">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">' +
            '<span style="font-size:12px;font-weight:700;color:#fbbf24;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(site.label || "Candidate Site") + "</span>" +
            '<span class="mm-mono" style="font-size:11.5px;font-weight:800;color:' + sCol + ';flex-shrink:0;">' + curCurve.site_score + "/100 &middot; +" + site.est_connectedness_gain + " Pts</span>" +
          "</div>" +
          '<div style="display:grid;grid-template-columns:1fr 1fr;gap:5px;font-size:10.5px;">' +
            '<div style="background:#060911;border:1px solid #1e293b;border-radius:7px;padding:5px 7px;"><span style="color:#94a3b8;display:block;">Optimal Mast (Rec)</span><b class="mm-mono" style="color:#34d399;font-size:11px;">' + fmtMast(site.optimal_mast_m, false) + "</b></div>" +
            '<div style="background:#060911;border:1px solid #1e293b;border-radius:7px;padding:5px 7px;"><span style="color:#94a3b8;display:block;">Ground Elevation</span><b class="mm-mono" style="color:#e2e8f0;font-size:11px;">' + fmtMast(site.ground_elev_m, false) + (site.rooftop_m >= 4.5 ? (" (+" + fmtMast(site.rooftop_m, true) + " roof)") : "") + "</b></div>" +
            '<div style="background:#060911;border:1px solid #1e293b;border-radius:7px;padding:5px 7px;"><span style="color:#94a3b8;display:block;">LOS / Graze Links</span><b class="mm-mono" style="color:#38bdf8;">' + curCurve.clear_nodes + " Clear &middot; " + curCurve.graze_nodes + " Graze</b></div>" +
            '<div style="background:#060911;border:1px solid #1e293b;border-radius:7px;padding:5px 7px;"><span style="color:#94a3b8;display:block;">Deadspots Rescued</span><b class="mm-mono" style="color:#c084fc;">' + curCurve.rescued_nodes + " nodes &middot; " + curCurve.deadspots_lit + " zones</b></div>" +
          "</div>" +
          (mastBtns ? '<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:4px;">' + mastBtns + "</div>" : "") +
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding-top:2px;">' +
            '<span class="mm-mono" style="font-size:10.5px;color:#94a3b8;">' + site.lat.toFixed(5) + ", " + site.lon.toFixed(5) + "</span>" +
            '<div style="display:flex;gap:5px;">' +
              '<button type="button" id="btnRpCopyGps" style="background:#1e293b;border:1px solid #334155;color:#e2e8f0;border-radius:7px;padding:4px 8px;font-size:10.5px;font-weight:700;cursor:pointer;">Copy GPS</button>' +
              '<button type="button" id="btnRpRoute" style="background:#0369a1;border:1px solid #38bdf8;color:#fff;border-radius:7px;padding:4px 9px;font-size:10.5px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;gap:4px;">' + ico("directions", 12) + "<span>Route Here</span></button>" +
            "</div>" +
          "</div>" +
        "</div>";
    }

    var plannerCardHtml =
      '<div style="background:#141b29;border:1px solid #334155;border-radius:10px;padding:9px 10px;display:flex;flex-direction:column;gap:8px;">' +
        plannerHeaderHtml +
        mastSliderHtml +
        siteDetailsHtml +
      "</div>";

    // 3. KING Node Sites Collapsible Dropdown (Active KINGs from MeshMapsTopologyAPI + Planned Sites)
    var activeCnt = kingGroups.active.length;
    var plannedCnt = kingGroups.planned.length;
    var totalSites = activeCnt + plannedCnt;
    var selectedKingItem = kingGroups.active.find(function (it) { return it.id === state.selectedKingId; }) || kingGroups.active[0] || null;
    var kingSummaryLbl = "";
    if (activeCnt > 0 && plannedCnt > 0) {
      kingSummaryLbl = activeCnt + " Active \u00B7 " + plannedCnt + " Planned";
    } else if (activeCnt > 0) {
      kingSummaryLbl = activeCnt + " Site" + (activeCnt === 1 ? "" : "s") + (selectedKingItem ? (" \u00B7 " + selectedKingItem.shortLabel) : " \u00B7 Active");
    } else if (plannedCnt > 0) {
      kingSummaryLbl = plannedCnt + " Planned \u00B7 #1 " + fmtMast(kingGroups.planned[0].mastM, true);
    } else {
      kingSummaryLbl = "0 Sites \u00B7 Active/Planned";
    }

    var dropdownRowsHtml = "";
    if (totalSites === 0) {
      dropdownRowsHtml =
        '<div style="padding:10px 8px;text-align:center;font-size:11px;color:#94a3b8;">' +
          "No active KING relays or planned sites yet. Run <b>Auto-Trace</b> or press <b>Plan KING Sites</b>." +
        "</div>";
    } else {
      var activeRows = kingGroups.active.map(function (it) {
        var isSel = selectedKingItem && selectedKingItem.id === it.id;
        var rowBg = isSel ? "#141b29" : "transparent";
        var rowBrd = it.isDropped ? "1px solid rgba(249,115,22,0.55)" : (isSel ? "1px solid rgba(251,191,36,0.45)" : "1px solid transparent");
        var metaParts = [esc(it.id), it.sharePct + "% share", it.count + " route" + (it.count === 1 ? "" : "s")];
        if (it.snrTxt) metaParts.push(it.snrTxt);
        return (
          '<div class="mm-rp-king-row" data-king-fly="' + esc(it.id) + '" style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:7px 8px;border-radius:6px;background:' + rowBg + ";border:" + rowBrd + ';cursor:pointer;">' +
            '<div style="display:flex;flex-direction:column;min-width:0;flex:1;">' +
              '<div style="display:flex;align-items:center;gap:5px;min-width:0;">' +
                '<span style="font-size:12px;font-weight:700;color:' + (it.isDropped ? "#fb923c" : "#f8fafc") + ";text-decoration:" + (it.isDropped ? "line-through" : "none") + ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(it.name) + "</span>" +
                '<span style="font-size:9px;font-weight:800;padding:1px 5px;border-radius:4px;background:' + (it.isDropped ? "rgba(249,115,22,0.16)" : "rgba(16,185,129,0.16)") + ";color:" + (it.isDropped ? "#fb923c" : "#34d399") + ";border:1px solid " + (it.isDropped ? "rgba(249,115,22,0.45)" : "rgba(16,185,129,0.45)") + ';flex-shrink:0;">' + (it.isDropped ? "DROPPED" : "ACTIVE") + "</span>" +
              "</div>" +
              '<span class="mm-mono" style="font-size:10.5px;color:#94a3b8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + metaParts.join(" \u00B7 ") + "</span>" +
            "</div>" +
            '<div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">' +
              '<button type="button" data-king-spof="' + esc(it.id) + '" title="' + (it.isDropped ? "Restore KING relay" : "Simulate dropping this KING relay (SPOF)") + '" style="min-height:28px;padding:3px 7px;border-radius:6px;background:' + (it.isDropped ? "#7c2d12" : "#1e293b") + ";border:1px solid " + (it.isDropped ? "#f97316" : "#334155") + ";color:" + (it.isDropped ? "#fed7aa" : "#cbd5e1") + ';font-size:10px;font-weight:700;cursor:pointer;">' + (it.isDropped ? "Restore" : "Drop") + "</button>" +
              '<button type="button" data-king-fly-btn="' + esc(it.id) + '" title="Fly map to ' + esc(it.name) + '" style="min-height:28px;padding:3px 7px;border-radius:6px;background:#0f141e;border:1px solid #334155;color:#38bdf8;font-size:10.5px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;gap:3px;">' +
                "<span>Map</span>" + ico("my_location", 12) +
              "</button>" +
            "</div>" +
          "</div>"
        );
      }).join("");

      var plannedRows = kingGroups.planned.map(function (it) {
        var isSel = state.selectedIdx === it.idx;
        return (
          '<div class="mm-rp-king-row" data-plan-fly="' + it.idx + '" style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:7px 8px;border-radius:6px;background:' + (isSel ? "#141b29" : "transparent") + ";border:" + (isSel ? "1px solid rgba(56,189,248,0.45)" : "1px solid transparent") + ';cursor:pointer;">' +
            '<div style="display:flex;flex-direction:column;min-width:0;flex:1;">' +
              '<div style="display:flex;align-items:center;gap:5px;min-width:0;">' +
                '<span style="font-size:12px;font-weight:700;color:#fde68a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(it.name) + "</span>" +
                '<span style="font-size:9px;font-weight:800;padding:1px 5px;border-radius:4px;background:rgba(56,189,248,0.16);color:#38bdf8;border:1px solid rgba(56,189,248,0.45);flex-shrink:0;">PLANNED</span>' +
              "</div>" +
              '<span class="mm-mono" style="font-size:10.5px;color:#94a3b8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + fmtMast(it.mastM, true) + " mast \u00B7 " + it.score + "/100 \u00B7 " + it.clearNodes + " Clear / " + it.grazeNodes + " Graze</span>" +
            "</div>" +
            '<span style="display:inline-flex;align-items:center;gap:3px;font-size:10.5px;font-weight:700;color:#38bdf8;flex-shrink:0;"><span>Map</span>' + ico("my_location", 12) + "</span>" +
          "</div>"
        );
      }).join("");

      dropdownRowsHtml = activeRows + plannedRows;
    }

    var kingDropdownHtml =
      '<div style="display:flex;flex-direction:column;gap:4px;">' +
        '<button id="kingSitesDropdownBtn" type="button" aria-expanded="' + (state.kingDropdownOpen ? "true" : "false") + '" aria-controls="kingSitesDropdownList" style="width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:8px;background:#141b29;border:1px solid #fbbf24;color:#fbbf24;cursor:pointer;">' +
          '<span style="display:inline-flex;align-items:center;gap:6px;min-width:0;">' +
            '<span style="display:inline-flex;flex-shrink:0;">' + ico("crown", 15) + "</span>" +
            '<span style="font-size:11.5px;font-weight:700;white-space:nowrap;">KING Node Sites</span>' +
          "</span>" +
          '<span style="display:inline-flex;align-items:center;gap:4px;min-width:0;color:#f8fafc;">' +
            '<span id="kingSitesSelectedLabel" class="mm-mono" style="font-size:10.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(kingSummaryLbl) + "</span>" +
            '<span id="kingSitesChevron" style="display:inline-flex;color:#fbbf24;transition:transform 0.14s ease;transform:rotate(' + (state.kingDropdownOpen ? "180deg" : "0deg") + ');">' + ico("expand_more", 15) + "</span>" +
          "</span>" +
        "</button>" +
        '<div id="kingSitesDropdownList" role="listbox" aria-label="KING node sites" style="display:' + (state.kingDropdownOpen ? "flex" : "none") + ';flex-direction:column;gap:2px;background:#0f141e;border:1px solid #fbbf24;border-radius:10px;padding:4px;max-height:220px;overflow-y:auto;">' +
          dropdownRowsHtml +
        "</div>" +
      "</div>";

    body.innerHTML =
      '<div style="display:flex;flex-direction:column;gap:7px;">' +
        spofBannerHtml +
        plannerCardHtml +
        kingDropdownHtml +
      "</div>";

    bindButtons();
  }

  function bindButtons() {
    var bSpofRestore = document.getElementById("btnRpSpofRestore");
    if (bSpofRestore) {
      bSpofRestore.onclick = function (ev) {
        ev.stopPropagation();
        var api = window.MeshMapsTopologyAPI;
        if (api && typeof api.clearSpoF === "function") {
          api.clearSpoF();
        }
        setTimeout(renderCardBody, 30);
      };
    }

    var bSpofSim = document.getElementById("btnRpSpofSim");
    if (bSpofSim) {
      bSpofSim.onclick = function (ev) {
        ev.stopPropagation();
        var sid = this.getAttribute("data-spof-id");
        var api = window.MeshMapsTopologyAPI;
        if (sid && api && typeof api.toggleSpoF === "function") {
          api.toggleSpoF(sid);
        }
        setTimeout(renderCardBody, 30);
      };
    }

    var bCalc = document.getElementById("btnRpCalc");
    if (bCalc) bCalc.onclick = function () { runAutoPlanner(Boolean(state.sites.length)); };

    var bAudit = document.getElementById("btnRpAuditPin");
    if (bAudit) bAudit.onclick = function () {
      state.auditClickMode = !state.auditClickMode;
      var map = getMap();
      if (map && map.getCanvas) map.getCanvas().style.cursor = state.auditClickMode ? "crosshair" : "";
      renderCardBody();
    };

    var bClr = document.getElementById("btnRpClear");
    if (bClr) bClr.onclick = clearAllPlannerOverlays;

    var idxBtns = document.querySelectorAll("[data-rp-idx]");
    for (var i = 0; i < idxBtns.length; i++) {
      idxBtns[i].onclick = function () {
        state.selectedIdx = parseInt(this.getAttribute("data-rp-idx"), 10);
        var s = activeSite();
        state.selectedMastM = s ? s.optimal_mast_m : 15;
        state.visibleOnMap = true;
        renderCardBody();
        renderMapOverlay(true);
      };
    }

    var rngMast = document.getElementById("rngRpMast");
    var mastValEl = document.getElementById("mastHeightVal");
    if (rngMast) {
      rngMast.oninput = function () {
        var target = parseInt(this.value, 10);
        var s = activeSite();
        var nextM = s ? snapMastToSiteCurve(s, target) : target;
        state.selectedMastM = nextM;
        if (mastValEl) {
          mastValEl.textContent = fmtMast(nextM, false);
        }
      };
      rngMast.onchange = function () {
        var target = parseInt(this.value, 10);
        var s = activeSite();
        state.selectedMastM = s ? snapMastToSiteCurve(s, target) : target;
        if (s) {
          state.visibleOnMap = true;
          renderCardBody();
          renderMapOverlay(false);
        }
      };
    }

    var mastBtns = document.querySelectorAll("[data-rp-mast]");
    for (var m = 0; m < mastBtns.length; m++) {
      mastBtns[m].onclick = function () {
        state.selectedMastM = parseInt(this.getAttribute("data-rp-mast"), 10);
        state.visibleOnMap = true;
        renderCardBody();
        renderMapOverlay(false);
      };
    }

    var bCopy = document.getElementById("btnRpCopyGps");
    if (bCopy) bCopy.onclick = function () {
      var s = activeSite();
      if (s && navigator.clipboard) {
        navigator.clipboard.writeText(s.lat.toFixed(5) + ", " + s.lon.toFixed(5));
        bCopy.textContent = "Copied!";
        setTimeout(function () { bCopy.textContent = "Copy GPS"; }, 1200);
      }
    };

    var bRoute = document.getElementById("btnRpRoute");
    if (bRoute) bRoute.onclick = function () {
      var s = activeSite();
      if (s) routeToSite(s);
    };

    var ddBtn = document.getElementById("kingSitesDropdownBtn");
    if (ddBtn) {
      ddBtn.onclick = function (ev) {
        ev.stopPropagation();
        state.kingDropdownOpen = !state.kingDropdownOpen;
        var list = document.getElementById("kingSitesDropdownList");
        var chev = document.getElementById("kingSitesChevron");
        ddBtn.setAttribute("aria-expanded", state.kingDropdownOpen ? "true" : "false");
        if (list) list.style.display = state.kingDropdownOpen ? "flex" : "none";
        if (chev) chev.style.transform = state.kingDropdownOpen ? "rotate(180deg)" : "rotate(0deg)";
      };
    }

    var flyRows = document.querySelectorAll("[data-king-fly], [data-king-fly-btn]");
    for (var kf = 0; kf < flyRows.length; kf++) {
      flyRows[kf].onclick = function (ev) {
        if (ev.target && ev.target.closest && ev.target.closest("[data-king-spof]")) return;
        ev.stopPropagation();
        var kid = this.getAttribute("data-king-fly") || this.getAttribute("data-king-fly-btn");
        if (!kid) return;
        state.selectedKingId = kid;
        var api = window.MeshMapsTopologyAPI;
        if (api && typeof api.flyToNode === "function") {
          api.flyToNode(kid);
        }
        renderCardBody();
      };
    }

    var spofBtns = document.querySelectorAll("[data-king-spof]");
    for (var ks = 0; ks < spofBtns.length; ks++) {
      spofBtns[ks].onclick = function (ev) {
        ev.stopPropagation();
        var kid = this.getAttribute("data-king-spof");
        var api = window.MeshMapsTopologyAPI;
        if (kid && api && typeof api.toggleSpoF === "function") {
          api.toggleSpoF(kid);
        }
        setTimeout(renderCardBody, 30);
      };
    }

    var planRows = document.querySelectorAll("[data-plan-fly]");
    for (var pf = 0; pf < planRows.length; pf++) {
      planRows[pf].onclick = function (ev) {
        ev.stopPropagation();
        var pIdx = parseInt(this.getAttribute("data-plan-fly"), 10);
        if (isNaN(pIdx)) return;
        state.selectedIdx = pIdx;
        var s = activeSite();
        state.selectedMastM = s ? s.optimal_mast_m : 15;
        state.visibleOnMap = true;
        renderCardBody();
        renderMapOverlay(true);
      };
    }
  }

  function injectPlannerSubcard() {
    if (document.getElementById("mmSecPlanner")) return;
    var anchor = document.getElementById("mmSecTrace");
    if (!anchor || !anchor.parentNode) return;

    var card = document.createElement("div");
    card.id = "mmSecPlanner";
    card.className = "mm-subcard";
    card.setAttribute("data-mm-card", "planner");
    if (localStorage.getItem("mm_sc_planner") === "1") card.classList.add("collapsed");

    card.innerHTML =
      '<div class="mm-sc-hdr" id="mmRpHdr" title="Click to expand/collapse Optimal KING Relay Site &amp; Mast Height Planner">' +
        '<div class="mm-sc-lhs"><span style="color:#fbbf24;display:inline-flex;">' + ico("crown", 14) + "</span><span>Optimal KING Site Planner</span></div>" +
        '<div class="mm-sc-rhs">' +
          '<span id="mmBadgePlanner" class="mm-sc-badge">906 MHz</span>' +
          '<span class="mm-sc-chev">&#9662;</span>' +
        "</div>" +
      "</div>" +
      '<div class="mm-sc-body" id="mmRpBody"></div>';

    anchor.parentNode.insertBefore(card, anchor.nextSibling);
    document.getElementById("mmRpHdr").onclick = function () {
      card.classList.toggle("collapsed");
      localStorage.setItem("mm_sc_planner", card.classList.contains("collapsed") ? "1" : "0");
    };
    renderCardBody();
  }

  function hookMapAuditClick() {
    var map = getMap();
    if (!map || !map.getCanvas || map.__mmRpClickHooked) return;
    map.__mmRpClickHooked = true;
    map.getCanvas().addEventListener("click", function (ev) {
      if (!state.auditClickMode) return;
      ev.stopImmediatePropagation();
      ev.preventDefault();
      var rect = map.getCanvas().getBoundingClientRect();
      var lngLat = map.unproject([ev.clientX - rect.left, ev.clientY - rect.top]);
      runCustomSiteAudit(lngLat.lat, lngLat.lng);
    }, true);
  }

  function syncIfTopologyChanged() {
    var activeEl = document.activeElement;
    if (activeEl && activeEl.id === "rngRpMast") return;
    var snap = getTopoSnapshot();
    var sig = snapshotSig(snap);
    if (sig !== state.lastTopoSig) {
      renderCardBody();
    }
  }

  function boot() {
    injectPlannerSubcard();
    window.addEventListener("mm-unit-changed", function () {
      renderCardBody();
      if (state.visibleOnMap) renderMapOverlay(false);
    });
    setInterval(function () {
      injectPlannerSubcard();
      hookMapAuditClick();
      syncIfTopologyChanged();
    }, 1500);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
