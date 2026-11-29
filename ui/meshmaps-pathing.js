(function () {
  "use strict";

  var uiState = { open: false, allowGraze: true, lastReport: null };
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function computeFromLiveSnapshot() {
    var api = window.MeshMapsTopologyAPI;
    if (!api || !api.getSnapshot) return null;
    var snap = api.getSnapshot();
    var dropped = snap.dropped || new Set();
    // Always score actual LIVE mesh nodes so switching "All Cached (Show Offline)" never corrupts mesh health
    var activeNodes = (snap.nodes || []).filter(function (n) {
      return n && !dropped.has(n._id) && Boolean(n._live || n.isLocalActive);
    });
    var N = activeNodes.length;
    if (N < 2) return null;

    var adj = {};
    activeNodes.forEach(function (n) { adj[n._id] = []; });
    var losCount = 0, grazeCount = 0, provenCount = 0;
    var seenPair = new Set();

    if (snap.routes) {
      snap.routes.forEach(function (rt) {
        if (!rt || rt.mode !== "traced") return;
        var p = rt.gpsPathIds || rt.pathIds || [];
        for (var i = 0; i < p.length - 1; i++) {
          var a = p[i], b = p[i + 1];
          if (!adj[a] || !adj[b] || a === b) continue;
          var pk = a < b ? (a + "|" + b) : (b + "|" + a);
          if (seenPair.has(pk)) continue;
          seenPair.add(pk);
          provenCount++;
          adj[a].push({ to: b, q: "proven" });
          adj[b].push({ to: a, q: "proven" });
        }
      });
    }

    for (var i = 0; i < activeNodes.length; i++) {
      for (var j = i + 1; j < activeNodes.length; j++) {
        var u = activeNodes[i], v = activeNodes[j];
        var pk2 = u._id < v._id ? (u._id + "|" + v._id) : (v._id + "|" + u._id);
        if (seenPair.has(pk2)) continue;
        var ev = snap.evalPair(u, v);
        if (ev.dKm > 28) continue;
        if (ev.status === "clear" || (ev.status === "unknown" && ev.dKm <= 10)) {
          losCount++;
          adj[u._id].push({ to: v._id, q: "los" });
          adj[v._id].push({ to: u._id, q: "los" });
        } else if (ev.status === "graze" && ev.dKm <= 18) {
          grazeCount++;
          adj[u._id].push({ to: v._id, q: "graze" });
          adj[v._id].push({ to: u._id, q: "graze" });
        }
      }
    }

    function components(allowG, extraDrop) {
      var seen = new Set(), comps = [];
      for (var idx = 0; idx < activeNodes.length; idx++) {
        var id = activeNodes[idx]._id;
        if ((extraDrop && extraDrop.has(id)) || seen.has(id)) continue;
        var comp = [], q = [id];
        seen.add(id);
        while (q.length) {
          var cur = q.shift();
          comp.push(cur);
          var nb = adj[cur] || [];
          for (var m = 0; m < nb.length; m++) {
            var e = nb[m];
            if ((extraDrop && extraDrop.has(e.to)) || seen.has(e.to)) continue;
            if (!allowG && e.q === "graze") continue;
            seen.add(e.to);
            q.push(e.to);
          }
        }
        comps.push(comp);
      }
      comps.sort(function (a, b) { return b.length - a.length; });
      return comps;
    }

    var comps = components(uiState.allowGraze, null);
    var giant = comps[0] || [];
    var giantSet = new Set(giant);
    var cMax = giant.length;

    var reachRatio = (cMax - 1) / Math.max(1, N - 1);
    var pReach = 30 * Math.pow(reachRatio, 1.2);

    var totalUsable = provenCount + losCount + (uiState.allowGraze ? grazeCount : 0);
    var clearShare = totalUsable ? ((provenCount + losCount) / totalUsable) : 0;
    var losOnlyComps = components(false, null);
    var losGiant = losOnlyComps[0] ? losOnlyComps[0].length : 0;
    var losReach = (losGiant - 1) / Math.max(1, N - 1);
    var pQual = totalUsable ? 20 * (0.60 * losReach + 0.40 * clearShare) : 0;

    var kingsArr = [];
    if (snap.kings) snap.kings.forEach(function (k) { kingsArr.push(k); });
    var activeKingIds = kingsArr.map(function (k) { return k.id; }).filter(function (id) { return giantSet.has(id); });
    var spofCands = activeKingIds.length ? activeKingIds : giant.slice(0, Math.min(8, giant.length));
    var sWorst = 1, sAvg = 1;
    if (cMax >= 3 && spofCands.length) {
      var survs = spofCands.map(function (cid) {
        var sub = components(uiState.allowGraze, new Set([cid]));
        return (sub[0] ? sub[0].length : 0) / Math.max(1, cMax - 1);
      }).sort(function (a, b) { return a - b; });
      sWorst = survs[0];
      var top3 = survs.slice(0, Math.min(3, survs.length));
      sAvg = top3.reduce(function (a, b) { return a + b; }, 0) / top3.length;
    }
    var deg2 = 0;
    giant.forEach(function (id) {
      var d = (adj[id] || []).filter(function (e) { return giantSet.has(e.to) && (uiState.allowGraze || e.q !== "graze"); }).length;
      if (d >= 2) deg2++;
    });
    var pSpof = 25 * (0.50 * sWorst + 0.25 * sAvg + 0.25 * (deg2 / Math.max(1, cMax)));

    var routeHops = [];
    if (snap.routes) {
      snap.routes.forEach(function (rt, id) {
        if (!dropped.has(id) && giantSet.has(id) && typeof rt.hops === "number" && (rt.mode === "traced" || rt.mode === "assumed")) {
          routeHops.push(Math.max(1, rt.hops + 1));
        }
      });
    }
    var meanHops = routeHops.length ? (routeHops.reduce(function (a, b) { return a + b; }, 0) / routeHops.length) : 2.0;
    var le4 = routeHops.length ? (routeHops.filter(function (h) { return h <= 4; }).length / routeHops.length) : 0.85;
    var pHops = 15 * (0.65 * le4 + 0.35 * clamp((6 - meanHops) / 4, 0, 1));

    var targetKings = cMax >= 4 ? Math.max(2, Math.min(5, Math.round(cMax / 10))) : 1;
    var kScore = clamp(activeKingIds.length / targetKings, 0, 1);
    var pKing = 10 * (activeKingIds.length >= 2 ? (0.6 * kScore + 0.4) : (0.5 * kScore));

    var raw = pReach + pQual + pSpof + pHops + pKing;
    if (cMax >= 5 && sWorst < 0.50) raw = Math.min(raw, 64);
    var score = Math.round(clamp(raw, 0, 100));
    var tier = score >= 85 ? "Fortress Mesh" : score >= 70 ? "Robust" : score >= 50 ? "Moderate" : score >= 30 ? "Fragile" : "Fragmented";
    var color = score >= 85 ? "#10b981" : score >= 70 ? "#22d3ee" : score >= 50 ? "#f59e0b" : score >= 30 ? "#f97316" : "#ef4444";

    return {
      score: score, tier: tier, color: color,
      nodeCount: N, giant: cMax,
      losLinks: provenCount + losCount, grazeLinks: grazeCount,
      kings: kingsArr, dropped: dropped,
      pillars: { reach: pReach.toFixed(1), qual: pQual.toFixed(1), spof: pSpof.toFixed(1), hops: pHops.toFixed(1), king: pKing.toFixed(1) }
    };
  }

  function isMapCanvasVisible() {
    var hit = document.elementFromPoint(Math.round(window.innerWidth * 0.65), Math.round(window.innerHeight * 0.5));
    if (!hit) return true;
    return hit.tagName !== "IFRAME";
  }

  function ensureDom() {
    if (document.getElementById("mm-conn-hud")) return;
    var st = document.createElement("style");
    st.textContent = [
      "#mm-conn-hud{position:fixed;bottom:16px;left:55%;transform:translateX(-50%);z-index:4500;font-family:system-ui,-apple-system,sans-serif;color:#e2e8f0;user-select:none;}",
      "#mm-conn-pill{display:flex;align-items:center;gap:9px;background:rgba(15,23,42,0.93);border:1px solid rgba(148,163,184,0.35);backdrop-filter:blur(10px);padding:7px 14px;border-radius:999px;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,0.5);font-size:12.5px;font-weight:600;}",
      "#mm-conn-pill:hover{border-color:#38bdf8;}",
      "#mm-conn-drawer{position:absolute;bottom:44px;left:50%;transform:translateX(-50%);width:355px;max-width:92vw;background:rgba(15,23,42,0.97);border:1px solid rgba(148,163,184,0.35);backdrop-filter:blur(14px);border-radius:13px;padding:14px;box-shadow:0 16px 40px rgba(0,0,0,0.68);display:none;font-size:12px;}",
      "#mm-conn-drawer.open{display:block;}",
      ".mm-p-row{margin:6px 0;}.mm-p-lbl{display:flex;justify-content:space-between;font-size:11px;color:#cbd5e1;margin-bottom:2px;}",
      ".mm-p-bg{height:5px;background:#1e293b;border-radius:4px;overflow:hidden;}.mm-p-fg{height:100%;border-radius:4px;}",
      ".mm-k-chip{display:inline-block;padding:3px 8px;margin:3px 4px 0 0;border-radius:999px;font-size:11px;font-weight:600;background:#1e293b;border:1px solid #854d0e;color:#fde68a;cursor:pointer;}",
      ".mm-k-chip.off{background:rgba(220,38,38,0.22);border-color:#ef4444;color:#fca5a5;text-decoration:line-through;}"
    ].join("\n");
    document.head.appendChild(st);

    var wrap = document.createElement("div");
    wrap.id = "mm-conn-hud";
    wrap.innerHTML = '<div id="mm-conn-drawer"></div><div id="mm-conn-pill" title="Click for 5-Pillar Mesh Connectedness Breakdown & King SPOF What-If"></div>';
    document.body.appendChild(wrap);

    document.getElementById("mm-conn-pill").onclick = function () {
      uiState.open = !uiState.open;
      document.getElementById("mm-conn-drawer").classList.toggle("open", uiState.open);
      render();
    };
  }

  function render() {
    ensureDom();
    var hud = document.getElementById("mm-conn-hud");
    if (!hud) return;
    hud.style.display = isMapCanvasVisible() ? "block" : "none";

    var rep = computeFromLiveSnapshot();
    if (!rep) {
      document.getElementById("mm-conn-pill").innerHTML = '<span style="color:#94a3b8;">Mesh Connectedness: Syncing live mesh...</span>';
      return;
    }
    uiState.lastReport = rep;
    var activeKCount = rep.kings.filter(function (k) { return !rep.dropped.has(k.id); }).length;

    document.getElementById("mm-conn-pill").innerHTML =
      '<span style="width:9px;height:9px;border-radius:50%;background:' + rep.color + ';box-shadow:0 0 8px ' + rep.color + ';"></span>' +
      '<span>Mesh Connectedness: <strong style="color:' + rep.color + ';">' + rep.score + '/100</strong></span>' +
      '<span style="color:#94a3b8;font-weight:500;">\u00B7 ' + rep.tier + ' \u00B7 \uD83D\uDC51 ' + activeKCount + ' King' + (activeKCount === 1 ? '' : 's') + '</span>';

    if (!uiState.open) return;
    var drawer = document.getElementById("mm-conn-drawer");
    function bar(lbl, val, max, col) {
      var w = clamp((Number(val) / max) * 100, 0, 100);
      return '<div class="mm-p-row"><div class="mm-p-lbl"><span>' + lbl + '</span><span>' + val + ' / ' + max + '</span></div><div class="mm-p-bg"><div class="mm-p-fg" style="width:' + w + '%;background:' + col + ';"></div></div></div>';
    }

    var kingChips = rep.kings.slice(0, 8).map(function (k) {
      var isOff = rep.dropped.has(k.id);
      return '<span class="mm-k-chip' + (isOff ? ' off' : '') + '" data-kid="' + k.id + '" title="Toggle SPOF What-If drop on ' + k.label + '">\uD83D\uDC51 ' + k.label + ' (' + k.sharePct + '%)</span>';
    }).join("");

    drawer.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">' +
        '<div><div style="font-size:14px;font-weight:700;color:' + rep.color + ';">' + rep.score + ' / 100 \u00B7 ' + rep.tier + '</div>' +
        '<div style="font-size:11px;color:#94a3b8;">Live Reachable: ' + rep.giant + '/' + rep.nodeCount + ' \u00B7 ' + rep.losLinks + ' LOS \u00B7 ' + rep.grazeLinks + ' Graze</div></div>' +
        '<button id="mm-c-x" style="background:none;border:none;color:#94a3b8;font-size:16px;cursor:pointer;">\u2715</button>' +
      '</div>' +
      bar("Giant Component Reachability", rep.pillars.reach, 30, "#38bdf8") +
      bar("Clear LOS vs. Fresnel Graze Quality", rep.pillars.qual, 20, "#34d399") +
      bar("SPOF Fault Tolerance & Redundancy", rep.pillars.spof, 25, "#a78bfa") +
      bar("Multi-Hop Budget Efficiency", rep.pillars.hops, 15, "#22d3ee") +
      bar("King Relay Backbone Redundancy", rep.pillars.king, 10, "#fbbf24") +
      '<div style="margin-top:9px;padding-top:8px;border-top:1px solid #1e293b;display:flex;justify-content:space-between;align-items:center;">' +
        '<label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:11.5px;"><input type="checkbox" id="mm-c-graze"' + (uiState.allowGraze ? ' checked' : '') + ' /> Count Fresnel Graze Links</label>' +
        (rep.dropped.size ? '<span class="mm-k-chip" id="mm-c-reset" style="border-color:#38bdf8;color:#38bdf8;margin:0;">Restore All</span>' : '') +
      '</div>' +
      (kingChips ? '<div style="margin-top:8px;padding-top:8px;border-top:1px solid #1e293b;"><div style="font-size:11px;color:#94a3b8;margin-bottom:3px;">Simulate Proven KING Drop:</div>' + kingChips + '</div>' : '');

    document.getElementById("mm-c-x").onclick = function () { uiState.open = false; drawer.classList.remove("open"); };
    document.getElementById("mm-c-graze").onchange = function (e) { uiState.allowGraze = e.target.checked; render(); };
    var rst = document.getElementById("mm-c-reset");
    if (rst) rst.onclick = function () { window.MeshMapsTopologyAPI.clearSpoF(); render(); };
    var chips = drawer.querySelectorAll("[data-kid]");
    for (var i = 0; i < chips.length; i++) {
      chips[i].onclick = function () {
        window.MeshMapsTopologyAPI.toggleSpoF(this.getAttribute("data-kid"));
        setTimeout(render, 50);
      };
    }
  }

  window.MeshMapsPathing = { onLiveTopologyUpdated: render, getScore: function () { return uiState.lastReport; } };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", render);
  else render();
  setInterval(render, 2500);
})();