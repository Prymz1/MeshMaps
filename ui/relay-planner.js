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
    selectedMastM: null,
    markers: []
  };

  var LAYER_IDS = ["mm-rp-los-glow", "mm-rp-los-clear", "mm-rp-los-graze", "mm-rp-target-ring"];

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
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

    var mh = (site && (state.selectedMastM || site.optimal_mast_m)) || 9;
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
        (item.isCustom ? "\uD83D\uDCCD Audit" : ("\uD83D\uDC51 #" + (item.idx + 1))) +
        ' <span style="color:#f8fafc;">' + dispMast + "m</span>" +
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
        state.selectedMastM = d.sites[0] ? d.sites[0].optimal_mast_m : 9;
        var badge = document.getElementById("mmBadgePlanner");
        if (badge && d.sites[0]) {
          badge.textContent = "#1: " + d.sites[0].optimal_mast_m + "m (" + d.sites[0].site_score + "/100)";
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
      window.__mmRouteToPlannerSite(site.lat, site.lon, (site.label || "KING Relay Site") + " (" + site.optimal_mast_m + "m mast)");
    }
  }

  function renderCardBody() {
    var body = document.getElementById("mmRpBody");
    if (!body) return;

    var site = activeSite();
    var sum = (state.data && state.data.network_summary) || null;

    var topControls =
      '<div style="display:flex;gap:5px;align-items:center;">' +
        '<button type="button" id="btnRpCalc" style="flex:1.35;background:#422006;border:1px solid #f59e0b;color:#fef3c7;font-weight:700;padding:6px 8px;border-radius:6px;cursor:pointer;font-size:11.5px;">' +
          (state.loading ? "\u23F3 Analyzing Terrain &amp; Sweeps..." : "\uD83D\uDC51 Find Optimal KING Sites") +
        "</button>" +
        '<button type="button" id="btnRpAuditPin" title="Click any point on the map to audit its exact KING score &amp; optimal mast height" style="background:' + (state.auditClickMode ? "#0284c7" : "#1e293b") + ";border:1px solid " + (state.auditClickMode ? "#7dd3fc" : "#334155") + ';color:#f8fafc;padding:6px 8px;border-radius:6px;cursor:pointer;font-size:11.5px;font-weight:600;">' +
          (state.auditClickMode ? "\uD83C\uDFAF Click Map..." : "\uD83D\uDCCD Audit Pin") +
        "</button>" +
        ((state.sites.length || state.customSite) && state.visibleOnMap
          ? '<button type="button" id="btnRpClear" title="Hide planner pins &amp; sightlines" style="background:#1e293b;border:1px solid #475569;color:#cbd5e1;padding:6px 7px;border-radius:6px;cursor:pointer;font-size:11px;">\u2715</button>'
          : "") +
      "</div>";

    if (!site) {
      body.innerHTML =
        topControls +
        '<div style="font-size:11px;color:#94a3b8;line-height:1.4;margin-top:5px;">' +
          "Analyzes <b>all historical Auto-Trace sweeps</b>, <b>all GPS nodes</b>, <b>RF deadspots</b>, and <b>DEM + 3D buildings</b> to find the #1 site &amp; optimal mast height for a new always-on KING relay." +
        "</div>";
      bindButtons();
      return;
    }

    var curMast = state.selectedMastM || site.optimal_mast_m;
    var curCurve = (site.mast_curve || []).find(function (m) { return m.mast_m === curMast; }) || {
      mast_m: curMast,
      mast_ft: Math.round(curMast * 3.28084),
      site_score: site.site_score,
      clear_nodes: site.clear_nodes,
      graze_nodes: site.graze_nodes,
      rescued_nodes: site.rescued_nodes,
      deadspots_lit: site.deadspots_lit
    };

    var sumStrip = sum
      ? '<div style="font-size:10.5px;color:#94a3b8;background:#0b101b;border:1px solid #1e293b;border-radius:6px;padding:4px 7px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:4px;">' +
          "<span><b>" + sum.total_nodes + "</b> nodes (" + sum.unreachable_nodes + " untraced/failed)</span>" +
          "<span><b>" + sum.sweeps_analyzed + "</b> sweeps &middot; <b>" + sum.deadspot_zones + "</b> deadspots</span>" +
        "</div>"
      : "";

    var rankTabs = "";
    if (state.sites.length > 0 || state.customSite) {
      var pills = state.sites.map(function (s, idx) {
        var isA = (idx === state.selectedIdx);
        return '<button type="button" data-rp-idx="' + idx + '" style="flex:1;min-width:48px;padding:3px 5px;border-radius:5px;font-size:10.5px;font-weight:700;cursor:pointer;background:' + (isA ? "#422006" : "#0f172a") + ";border:1px solid " + (isA ? "#f59e0b" : "#283548") + ";color:" + (isA ? "#fde68a" : "#94a3b8") + ';">' +
          (idx === 0 ? "\uD83D\uDC51 #1" : ("#" + (idx + 1))) + " (" + s.site_score + ")" +
        "</button>";
      });
      if (state.customSite) {
        var isC = (state.selectedIdx === -1);
        pills.push('<button type="button" data-rp-idx="-1" style="padding:3px 6px;border-radius:5px;font-size:10.5px;font-weight:700;cursor:pointer;background:' + (isC ? "#0c4a6e" : "#0f172a") + ";border:1px solid " + (isC ? "#38bdf8" : "#283548") + ";color:" + (isC ? "#bae6fd" : "#94a3b8") + ';">\uD83D\uDCCD Pin (' + state.customSite.site_score + ")</button>");
      }
      rankTabs = '<div style="display:flex;gap:4px;flex-wrap:wrap;">' + pills.join("") + "</div>";
    }

    var mastBtns = (site.mast_curve || []).map(function (m) {
      var isOpt = (m.mast_m === site.optimal_mast_m);
      var isCur = (m.mast_m === curMast);
      var bg = isCur ? (isOpt ? "#065f46" : "#1e3a8a") : "#0f1522";
      var brd = isOpt ? "#10b981" : (isCur ? "#60a5fa" : "#233044");
      return '<button type="button" data-rp-mast="' + m.mast_m + '" title="' + m.mast_m + "m (" + m.mast_ft + "ft): " + m.clear_nodes + " Clear LOS + " + m.graze_nodes + " Graze (Score " + m.site_score + '/100)" style="padding:3px 5px;border-radius:5px;font-size:10px;font-weight:700;cursor:pointer;background:' + bg + ";border:1px solid " + brd + ";color:" + (isOpt ? "#a7f3d0" : "#e2e8f0") + ';">' +
        m.mast_m + "m" + (isOpt ? "\u2605" : "") +
      "</button>";
    }).join("");

    var sCol = scoreCol(curCurve.site_score);
    var detailBox =
      '<div style="background:#0f1522;border:1px solid #283548;border-radius:7px;padding:7px 8px;display:flex;flex-direction:column;gap:6px;">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">' +
          '<span style="font-size:11.5px;font-weight:800;color:#fde68a;">' + esc(site.label || "Candidate Site") + "</span>" +
          '<span style="font-size:11.5px;font-weight:800;color:' + sCol + ';">' + curCurve.site_score + "/100 &middot; +" + site.est_connectedness_gain + " Mesh Pts</span>" +
        "</div>" +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:5px;font-size:10.5px;">' +
          '<div style="background:#090e17;border:1px solid #1e293b;border-radius:5px;padding:4px 6px;"><span style="color:#94a3b8;display:block;">Optimal Mast (\u2605)</span><b style="color:#34d399;font-size:11.5px;">' + site.optimal_mast_m + "m / " + site.optimal_mast_ft + "ft</b></div>" +
          '<div style="background:#090e17;border:1px solid #1e293b;border-radius:5px;padding:4px 6px;"><span style="color:#94a3b8;display:block;">Ground Elevation</span><b style="color:#e2e8f0;font-size:11.5px;">' + site.ground_elev_m + "m (" + site.ground_elev_ft + "ft)" + (site.rooftop_m >= 4.5 ? (" +" + Math.round(site.rooftop_m) + "m roof") : "") + "</b></div>" +
          '<div style="background:#090e17;border:1px solid #1e293b;border-radius:5px;padding:4px 6px;"><span style="color:#94a3b8;display:block;">LOS / Graze Links</span><b style="color:#38bdf8;">' + curCurve.clear_nodes + " Clear &middot; " + curCurve.graze_nodes + " Graze</b></div>" +
          '<div style="background:#090e17;border:1px solid #1e293b;border-radius:5px;padding:4px 6px;"><span style="color:#94a3b8;display:block;">Deadspots Rescued</span><b style="color:#c084fc;">' + curCurve.rescued_nodes + " nodes &middot; " + curCurve.deadspots_lit + " zones</b></div>" +
        "</div>" +
        '<div>' +
          '<div style="display:flex;justify-content:space-between;font-size:10px;color:#94a3b8;margin-bottom:3px;"><span>Mast Height Curve (\u2605 = knee-of-curve optimal)</span><span>Viewing: <b style="color:#f8fafc;">' + curMast + "m (" + Math.round(curMast * 3.28084) + "ft)</b></span></div>" +
          '<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:4px;">' + mastBtns + "</div>" +
        "</div>" +
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding-top:2px;">' +
          '<span style="font-size:10.5px;color:#94a3b8;font-family:monospace;">' + site.lat.toFixed(5) + ", " + site.lon.toFixed(5) + "</span>" +
          '<div style="display:flex;gap:5px;">' +
            '<button type="button" id="btnRpCopyGps" style="background:#1e293b;border:1px solid #334155;color:#e2e8f0;border-radius:5px;padding:3px 7px;font-size:10.5px;cursor:pointer;">Copy GPS</button>' +
            '<button type="button" id="btnRpRoute" style="background:#1d4ed8;border:1px solid #60a5fa;color:#fff;border-radius:5px;padding:3px 8px;font-size:10.5px;font-weight:700;cursor:pointer;">\uD83E\uDDED Route Here</button>' +
          "</div>" +
        "</div>" +
      "</div>";

    body.innerHTML =
      '<div style="display:flex;flex-direction:column;gap:6px;">' +
        topControls +
        sumStrip +
        rankTabs +
        detailBox +
      "</div>";

    bindButtons();
  }

  function bindButtons() {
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
        state.selectedMastM = s ? s.optimal_mast_m : 9;
        state.visibleOnMap = true;
        renderCardBody();
        renderMapOverlay(true);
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
        '<div class="mm-sc-lhs"><span>\uD83D\uDC51 Optimal KING Site Planner</span></div>' +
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

  function boot() {
    injectPlannerSubcard();
    setInterval(function () {
      injectPlannerSubcard();
      hookMapAuditClick();
    }, 1500);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
