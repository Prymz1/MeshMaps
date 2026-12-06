(function () {
  "use strict";
  if (window.__meshmapsAutoConnectV9) return;
  window.__meshmapsAutoConnectV9 = true;

  // 0. Heal cached regional English i18nextLng ('en-US' -> 'en') BEFORE index-*.js initializes i18next
  try {
    var curLng = localStorage.getItem("i18nextLng") || "";
    if (/^en[-_]/i.test(curLng) || !curLng) {
      localStorage.setItem("i18nextLng", "en");
    }
  } catch (e) {}

  // 1. Synchronous pre-boot heal: remove ONLY V6's corrupted device-store key BEFORE index-*.js executes
  try {
    if (localStorage.getItem("mm_heal_v7") !== "1") {
      for (var i = localStorage.length - 1; i >= 0; i--) {
        var k = localStorage.key(i);
        if (k && (k.indexOf("device-store") !== -1 || k.indexOf("mm_") === 0)) {
          localStorage.removeItem(k);
        }
      }
      localStorage.setItem("mm_heal_v7", "1");
    }
  } catch (e) {}

  // 2. Pre-router /config -> /settings URL rewrite
  if (/^\/config(\/|$)/i.test(window.location.pathname || "")) {
    var mapped = (window.location.pathname || "").replace(/^\/config/i, "/settings");
    window.history.replaceState(window.history.state, "", mapped + (window.location.search || "") + (window.location.hash || ""));
  }

  // Unregister any old service workers
  try {
    if (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
      navigator.serviceWorker.getRegistrations().then(function (regs) {
        (regs || []).forEach(function (reg) { reg.unregister(); });
      }).catch(function () {});
      if (window.caches && window.caches.keys) {
        window.caches.keys().then(function (ks) {
          (ks || []).forEach(function (k) { window.caches.delete(k); });
        }).catch(function () {});
      }
    }
  } catch (e) {}

  // 3. Scrollbars for sidebars & settings panels
  function ensureScrollStyleTag() {
    if (document.getElementById("mm-meshtastic-scroll-css") || !document.head) return;
    var st = document.createElement("style");
    st.id = "mm-meshtastic-scroll-css";
    st.textContent =
      ".mm-vscroll { overflow-y: auto !important; overflow-x: hidden !important; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: rgba(148,163,184,0.48) transparent; }\n" +
      ".mm-vscroll::-webkit-scrollbar { width: 6px; height: 6px; }\n" +
      ".mm-vscroll::-webkit-scrollbar-track { background: transparent; }\n" +
      ".mm-vscroll::-webkit-scrollbar-thumb { background: rgba(148,163,184,0.45); border-radius: 999px; }\n";
    document.head.appendChild(st);
  }

  function applySafeScroll(el, vh) {
    if (!el || el.nodeType !== 1) return;
    var r = el.getBoundingClientRect();
    var avail = Math.floor(vh - Math.max(0, r.top) - 4);
    if (avail < 100) return;
    el.style.maxHeight = avail + "px";
    el.style.paddingBottom = "32px";
    el.classList.add("mm-vscroll");
    var cs = window.getComputedStyle(el);
    if (cs.display === "flex" || cs.display === "inline-flex") {
      var kids = el.children || [];
      for (var i = 0; i < kids.length; i++) {
        var k = kids[i];
        if (!k || k.nodeType !== 1) continue;
        var kcs = window.getComputedStyle(k);
        if (kcs.position === "absolute" || kcs.position === "fixed") {
          var rightPx = parseFloat(kcs.right);
          if (!isNaN(rightPx) && rightPx < 0) {
            k.style.right = "4px";
            k.style.zIndex = "30";
          }
        } else {
          k.style.flexShrink = "0";
        }
      }
    }
  }

  var scrollRaf = 0;
  function enableSidebarAndSettingsScroll() {
    return;
    var vh = window.innerHeight || 0, vw = window.innerWidth || 0;
    if (vh < 120 || vw < 120) return;
    ensureScrollStyleTag();
    var rootEl = document.getElementById("root");
    if (!rootEl) return;

    var radixViewports = rootEl.querySelectorAll("[data-radix-scroll-area-viewport]");
    for (var i = 0; i < radixViewports.length; i++) {
      var vp = radixViewports[i];
      var vr = vp.getBoundingClientRect();
      if (vr.width < 48 || vr.height <= 0) continue;
      var vpAvail = Math.floor(vh - Math.max(0, vr.top) - 4);
      if (vpAvail >= 100 && (vr.bottom > vh + 2 || vp.scrollHeight > vpAvail + 4 || vp.scrollHeight > vp.clientHeight + 4)) {
        if (vp.parentElement && vp.parentElement.hasAttribute("data-radix-scroll-area-root")) {
          vp.parentElement.style.minHeight = "0px";
          vp.parentElement.style.maxHeight = vpAvail + "px";
        }
        vp.style.maxHeight = vpAvail + "px";
        vp.style.paddingBottom = "28px";
        vp.classList.add("mm-vscroll");
      }
    }

    var allNodes = rootEl.querySelectorAll("aside, nav, [data-sidebar='sidebar'], [role='navigation'], [role='tablist'], div");
    var tallLeftCols = [];
    for (var j = 0; j < allNodes.length; j++) {
      var el = allNodes[j];
      if (!el || el.id === "mm-chat-drawer" || el.id === "mm-web-radio-pill") continue;
      if (el.closest("[role='dialog'], [data-radix-popper-content-wrapper], .maplibregl-map, #mm-chat-drawer")) continue;
      var r = el.getBoundingClientRect();
      if (r.width < 48 || r.width > 420 || r.left < -5 || r.left > 420) continue;
      if (r.top < 0 || r.top > vh * 0.45 || r.height < 100) continue;
      var cs = window.getComputedStyle(el);
      var isNavTag = el.tagName === "ASIDE" || el.tagName === "NAV" || el.getAttribute("role") === "tablist" || el.getAttribute("data-sidebar") === "sidebar";
      var isFlexCol = (cs.display === "flex" || cs.display === "inline-flex") && cs.flexDirection === "column";
      if (!isNavTag && !isFlexCol) continue;
      if (el.querySelectorAll("button, a, [role='tab'], [role='menuitem'], li").length < 3) continue;
      var avail = Math.floor(vh - Math.max(0, r.top) - 4);
      if (((cs.overflowY === "hidden" || cs.overflow === "hidden") && el.scrollHeight > el.clientHeight + 4) || r.bottom > vh + 2 || el.scrollHeight > avail + 6) {
        tallLeftCols.push(el);
      }
    }
    for (var k = 0; k < tallLeftCols.length; k++) {
      var cand = tallLeftCols[k], cr = cand.getBoundingClientRect();
      var hasInner = tallLeftCols.some(function (o) {
        return o !== cand && cand.contains(o) && Math.abs(o.getBoundingClientRect().left - cr.left) < 36 && o.querySelectorAll("button, a, [role='tab']").length >= 4;
      });
      if (!hasInner) applySafeScroll(cand, vh);
      else cand.style.minHeight = "0px";
    }

    var rightPanels = rootEl.querySelectorAll("main, [role='tabpanel'], form");
    for (var m = 0; m < rightPanels.length; m++) {
      var rp = rightPanels[m];
      if (rp.closest("[role='dialog'], .maplibregl-map, #mm-chat-drawer")) continue;
      var rr = rp.getBoundingClientRect();
      if (rr.left < 48 || rr.width < 240 || rr.top < 0 || rr.top > vh * 0.45) continue;
      var target = (rp.tagName === "FORM" && rp.parentElement && rp.parentElement !== rootEl) ? rp.parentElement : rp;
      var tr = target.getBoundingClientRect();
      var tAvail = Math.floor(vh - Math.max(0, tr.top) - 4);
      if (tAvail >= 120 && (tr.bottom > vh + 4 || target.scrollHeight > tAvail + 8)) {
        target.style.maxHeight = tAvail + "px";
        target.style.paddingBottom = "48px";
        target.classList.add("mm-vscroll");
      }
    }
  }

  function scheduleScrollCheck() {
    if (scrollRaf) return;
    scrollRaf = window.requestAnimationFrame(function () {
      scrollRaf = 0;
      try { enableSidebarAndSettingsScroll(); } catch (e) {}
    });
  }

  // 4. Client ID & Per-Boot Auth Token tagging on /api/v1/*
  var cid = "mm_" + Math.random().toString(36).slice(2, 10) + "_" + Date.now().toString(36);
  var bridgeTok = "";
  try {
    var initParams = new URLSearchParams(window.location.search || "");
    var urlTok = initParams.get("mm_token");
    if (urlTok) {
      bridgeTok = urlTok;
      sessionStorage.setItem("meshmaps_bridge_tok", urlTok);
      initParams.delete("mm_token");
      initParams.delete("recover");
      var cleanSearch = initParams.toString();
      window.history.replaceState(
        window.history.state,
        "",
        (window.location.pathname || "/") + (cleanSearch ? "?" + cleanSearch : "") + (window.location.hash || "")
      );
    } else {
      bridgeTok = sessionStorage.getItem("meshmaps_bridge_tok") || "";
    }
  } catch (e) {}
  var switchingNow = false;
  var userPaused = sessionStorage.getItem("mm_user_paused") === "1";
  var clickedExistingThisLoad = false;
  var wizard = { opened: false, tested: false, saved: false, startedAt: 0 };

  var hasOpfsPersistence = Boolean(window.crossOriginIsolated) ? "1" : "0";
  var bootedOnStandby = null;

  function appendCid(u) {
    if (typeof u !== "string") return u;
    if (u.indexOf("/api/v1/fromradio") !== -1) {
      window.__mmLiveFromRadioTs = Date.now();
    }
    var isRadioPipe = u.indexOf("/api/v1/fromradio") !== -1 || u.indexOf("/api/v1/toradio") !== -1;
    var isApiCall = isRadioPipe || u.indexOf("/api/v1/") !== -1 || u.indexOf("/api/active-session") !== -1;
    if (!isApiCall) return u;
    var out = u;
    if (isRadioPipe && out.indexOf("cid=") === -1) {
      out += (out.indexOf("?") === -1 ? "?" : "&") + "cid=" + encodeURIComponent(cid) + "&opfs=" + hasOpfsPersistence;
    }
    if (bridgeTok && out.indexOf("t=") === -1) {
      out += (out.indexOf("?") === -1 ? "?" : "&") + "t=" + encodeURIComponent(bridgeTok);
    }
    return out;
  }

  var rawWinFetch = window.fetch;
  var origFetch = typeof rawWinFetch === "function" ? rawWinFetch.bind(window) : null;
  if (origFetch) {
    window.fetch = function (input, init) {
      if (typeof input === "string") {
        input = appendCid(input);
      } else if (typeof URL !== "undefined" && input instanceof URL) {
        input = appendCid(input.href);
      } else if (input && typeof input.url === "string") {
        var nu = appendCid(input.url);
        if (nu !== input.url) input = new Request(nu, input);
      }
      return origFetch(input, init);
    };
  }

  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var args = Array.prototype.slice.call(arguments);
    if (typeof url === "string") args[1] = appendCid(url);
    return origOpen.apply(this, args);
  };

  function radixClick(el) {
    if (!el) return;
    ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach(function (t) {
      try {
        var Ctor = t.indexOf("pointer") === 0 ? window.PointerEvent : window.MouseEvent;
        if (Ctor) {
          el.dispatchEvent(new Ctor(t, { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, isPrimary: true }));
        }
      } catch (e) {}
    });
  }

  function setNativeInputValue(inp, val) {
    if (!inp) return;
    var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
    if (setter && setter.set) setter.set.call(inp, val);
    else inp.value = val;
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    inp.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // 5. User Override Guard: clicking X, Cancel, Escape, Disconnect, or + Connect New Node stops auto-clicking immediately
  document.addEventListener("pointerdown", function (ev) {
    if (!ev || !ev.isTrusted) return;
    var t = ev.target;
    if (!t || !t.closest) return;
    var dlg = document.querySelector("[role='dialog']");
    if (dlg && !dlg.contains(t)) {
      userPaused = true;
      sessionStorage.setItem("mm_user_paused", "1");
      return;
    }
    var btn = t.closest("button, a, [role='button'], [role='menuitem'], [cmdk-item]");
    if (!btn) return;
    var txt = (btn.textContent || "").trim();
    var aria = (btn.getAttribute("aria-label") || "").trim();
    if (dlg && dlg.contains(btn)) {
      var r = btn.getBoundingClientRect(), dr = dlg.getBoundingClientRect();
      var isCloseX = (txt === "" || txt === "\u00D7" || /^close$/i.test(txt)) && (r.top - dr.top < 72) && (dr.right - r.right < 72);
      if (isCloseX || /^close|cancel$/i.test(txt) || /^close$/i.test(aria)) {
        userPaused = true;
        sessionStorage.setItem("mm_user_paused", "1");
        return;
      }
    }
    if (/^disconnect$/i.test(txt) || /connect new node/i.test(txt) || /^add connection$/i.test(txt)) {
      userPaused = true;
      sessionStorage.setItem("mm_user_paused", "1");
    }
  }, true);

  document.addEventListener("keydown", function (ev) {
    if (ev && ev.isTrusted && ev.key === "Escape" && document.querySelector("[role='dialog']")) {
      userPaused = true;
      sessionStorage.setItem("mm_user_paused", "1");
    }
  }, true);

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // 6. Bottom-Right Status Pill & Chat Drawer
  async function toggleChatDrawer() {
    var dr = document.getElementById("mm-chat-drawer");
    if (dr && dr.style.display !== "none") {
      dr.style.display = "none";
      return;
    }
    if (!dr) {
      dr = document.createElement("div");
      dr.id = "mm-chat-drawer";
      dr.style.cssText = "position:fixed;bottom:44px;right:12px;width:360px;max-width:calc(100vw - 24px);max-height:min(420px,calc(100vh - 70px));z-index:9999;background:#0f172a;border:1px solid rgba(56,189,248,0.45);border-radius:12px;box-shadow:0 14px 34px rgba(0,0,0,0.65);display:flex;flex-direction:column;font-family:system-ui,-apple-system,sans-serif;color:#e2e8f0;overflow:hidden;";
      document.body.appendChild(dr);
    }
    dr.style.display = "flex";
    dr.innerHTML = '<div style="padding:9px 12px;background:#1e2330;border-bottom:1px solid #334155;display:flex;justify-content:space-between;align-items:center;font-size:12px;font-weight:600;">' +
      '<span>Cached & Live Node Chats</span><button id="mm-close-cd" style="background:none;border:none;color:#94a3b8;cursor:pointer;font-size:15px;">\u00D7</button></div>' +
      '<div id="mm-cd-body" style="padding:10px;overflow-y:auto;max-height:360px;font-size:12px;display:flex;flex-direction:column;gap:7px;">Loading...</div>';
    document.getElementById("mm-close-cd").onclick = function () { dr.style.display = "none"; };
    try {
      var res = await origFetch("/api/v1/chats?_=" + Date.now(), { cache: "no-store" });
      var d = await res.json();
      var body = document.getElementById("mm-cd-body");
      if (!d.chats || !d.chats.length) {
        body.innerHTML = '<div style="color:#94a3b8;padding:12px;text-align:center;">No text messages received from mesh nodes yet.</div>';
        return;
      }
      body.innerHTML = d.chats.slice(-80).map(function (c) {
        var dt = escHtml(new Date((c.ts || 0) * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
        var who = escHtml(c.sender_name || c.from || "Node");
        var fromSafe = escHtml(c.from || "");
        var badge = c.to === "^all" ? ("Ch " + escHtml(c.ch || 0)) : ("DM \u2192 " + escHtml(c.to || ""));
        var esc = escHtml(c.text || "");
        return '<div style="background:#1e293b;border:1px solid #334155;border-radius:8px;padding:7px 9px;">' +
          '<div style="display:flex;justify-content:space-between;font-size:10.5px;color:#38bdf8;margin-bottom:3px;"><b>' + who + ' (' + fromSafe + ')</b><span style="color:#94a3b8;">' + badge + ' \u00B7 ' + dt + '</span></div>' +
          '<div style="color:#f1f5f9;word-break:break-word;line-height:1.35;">' + esc + '</div></div>';
      }).join("");
      body.scrollTop = body.scrollHeight;
    } catch (e) {}
  }

  function ensureRadioBadge() {
    var el = document.getElementById("mm-web-radio-pill");
    if (el) return el;
    el = document.createElement("div");
    el.id = "mm-web-radio-pill";
    el.title = "Click to view all cached & live node chats";
    el.style.cssText = "position:fixed;bottom:10px;right:12px;z-index:9999;background:rgba(15,23,42,0.94);border:1px solid rgba(56,189,248,0.45);border-radius:999px;padding:4px 12px;font-family:system-ui,-apple-system,sans-serif;font-size:11.5px;color:#e2e8f0;display:flex;align-items:center;gap:6px;cursor:pointer;user-select:none;box-shadow:0 6px 18px rgba(0,0,0,0.45);";
    el.onclick = toggleChatDrawer;
    document.body.appendChild(el);
    return el;
  }

  // 7. Inspect saved connection cards on the "Connect to a Meshtastic device" screen
  function inspectHostCards() {
    var host = (window.location.host || "").toLowerCase();
    var port = (window.location.port || "").toLowerCase();
    var res = { onConnectScreen: false, hasOurCard: false, anyConnected: false, connectBtn: null };
    if (!document.body) return res;

    var bodyTxt = document.body.innerText || "";
    res.onConnectScreen = bodyTxt.indexOf("Connect to a Meshtastic device") !== -1;
    if (!res.onConnectScreen) return res;

    var btns = Array.from(document.querySelectorAll("button"));
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      if (b.closest("[role='dialog'], nav, aside, #mm-chat-drawer, #mm-web-radio-pill")) continue;
      var bt = (b.textContent || "").trim();
      if (!/^(connect|disconnect|connecting\.*|configuring\.*)$/i.test(bt)) continue;

      var el = b.parentElement, card = null;
      for (var up = 0; up < 6 && el && el !== document.body; up++) {
        var cBtns = Array.from(el.querySelectorAll("button")).filter(function (x) {
          return /^(connect|disconnect)$/i.test((x.textContent || "").trim());
        }).length;
        if (cBtns > 1) break;
        var ct = (el.textContent || "").toLowerCase();
        if ((host && ct.indexOf(host) !== -1) || (port && ct.indexOf(":" + port) !== -1)) {
          card = el;
          break;
        }
        el = el.parentElement;
      }
      if (card) {
        res.hasOurCard = true;
        if (/^disconnect|connecting|configuring/i.test(bt) || /\bconnected\b/i.test((card.textContent || "").replace(/disconnected/ig, ""))) {
          res.anyConnected = true;
        } else if (/^connect$/i.test(bt) && !b.disabled && !res.connectBtn) {
          res.connectBtn = b;
        }
      }
    }
    return res;
  }

  function stepAddConnectionWizard() {
    var dlg = document.querySelector("[role='dialog']");
    if (!dlg) {
      if (wizard.opened) return;
      var addBtn = Array.from(document.querySelectorAll("button")).find(function (b) {
        return /^(add connection|new connection|\+\s*connect)$/i.test((b.textContent || "").trim());
      });
      if (addBtn) {
        wizard.opened = true;
        wizard.startedAt = Date.now();
        radixClick(addBtn);
      }
      return;
    }

    var httpTab = Array.from(dlg.querySelectorAll("button, [role='tab']")).find(function (b) {
      return /^http$/i.test((b.textContent || "").trim());
    });
    if (httpTab && httpTab.getAttribute("aria-selected") === "false") {
      radixClick(httpTab);
      return;
    }

    var inputs = Array.from(dlg.querySelectorAll("input"));
    for (var i = 0; i < inputs.length; i++) {
      var inp = inputs[i];
      if (inp.type === "checkbox" || inp.type === "radio") continue;
      var ph = ((inp.placeholder || "") + " " + (inp.name || "") + " " + (inp.id || "")).toLowerCase();
      if (ph.indexOf("192.168") !== -1 || ph.indexOf("meshtastic.local") !== -1 || ph.indexOf("url") !== -1 || ph.indexOf("ip") !== -1) {
        if (inp.value !== window.location.host) setNativeInputValue(inp, window.location.host);
      } else if (ph.indexOf("http node") !== -1 && !inp.value) {
        setNativeInputValue(inp, "MeshMaps Bridge");
      }
    }

    if (window.location.protocol === "http:") {
      var tlsSw = Array.from(dlg.querySelectorAll("[role='switch']")).find(function (sw) {
        return sw.getAttribute("aria-checked") === "true";
      });
      if (tlsSw) radixClick(tlsSw);
    }

    var saveBtn = Array.from(dlg.querySelectorAll("button")).find(function (b) {
      return /^(save connection|save|connect)$/i.test((b.textContent || "").trim());
    });
    if (saveBtn && !saveBtn.disabled && !wizard.saved) {
      wizard.saved = true;
      radixClick(saveBtn);
      return;
    }

    var testBtn = Array.from(dlg.querySelectorAll("button")).find(function (b) {
      return /^test connection$/i.test((b.textContent || "").trim());
    });
    if (testBtn && !testBtn.disabled && !wizard.tested) {
      wizard.tested = true;
      radixClick(testBtn);
    }
  }

  function maybeDriveConnection(cacheKey) {
    if ((window.innerHeight || 0) < 80) return;
    if (!cacheKey || switchingNow || userPaused) return;

    // Never touch explicit /connections management route
    var pathClean = (window.location.pathname || "").replace(/\/+$/, "");
    if (pathClean === "/connections") return;

    // Already mounted inside Meshtastic UI
    if (document.querySelector("aside, [data-sidebar='sidebar']")) return;

    var state = inspectHostCards();
    if (!state.onConnectScreen || state.anyConnected) return;

    // 1. Saved card for 127.0.0.1:8650 already exists -> NEVER open Add Connection modal!
    //    Click Connect on that single existing card once per page load.
    if (state.hasOurCard) {
      try { localStorage.setItem("mm_prompted_cache_key", cacheKey); } catch (e) {}
      if (!clickedExistingThisLoad && state.connectBtn && !document.querySelector("[role='dialog']")) {
        clickedExistingThisLoad = true;
        radixClick(state.connectBtn);
      }
      return;
    }

    // 2. Zero saved cards -> auto-prompt Add Connection AT MOST ONCE while Radio Switcher has a cached radio
    var prevPrompted = "";
    try { prevPrompted = localStorage.getItem("mm_prompted_cache_key") || ""; } catch (e) {}
    if (prevPrompted === cacheKey && !wizard.opened) return;

    try { localStorage.setItem("mm_prompted_cache_key", cacheKey); } catch (e) {}
    if (wizard.startedAt && (Date.now() - wizard.startedAt) > 15000) return;
    stepAddConnectionWizard();
  }

  async function checkActiveRadioSession() {
    if (switchingNow) return;
    try {
      var r = await origFetch("/api/v1/session?_=" + Date.now(), { cache: "no-store" });
      if (!r.ok) return;
      var s = await r.json();
      if (!s || !s.ok) return;

      if (document.body) {
        var pill = ensureRadioBadge();
        if (s.connected && s.active_addr) {
          pill.innerHTML = '<span style="width:7px;height:7px;border-radius:50%;background:#10b981;box-shadow:0 0 6px #10b981;"></span>' +
            '<span><b>' + escHtml(s.active_name || s.active_addr) + '</b>' + (s.active_node_id ? (' (' + escHtml(s.active_node_id) + ')') : '') + ' \u00B7 <u>' + escHtml(s.chat_count || 0) + ' chat' + (s.chat_count === 1 ? '' : 's') + '</u></span>';
        } else if (s.has_cached_radio && s.cached_addr) {
          pill.innerHTML = '<span style="width:7px;height:7px;border-radius:50%;background:#38bdf8;"></span><span>Standby Cache: <b>' + escHtml(s.active_name || s.cached_addr) + '</b> \u00B7 <u>' + escHtml(s.chat_count || 0) + ' chats</u></span>';
        } else {
          pill.innerHTML = '<span style="width:7px;height:7px;border-radius:50%;background:#f59e0b;"></span><span>Waiting for radio in Switcher...</span>';
        }
      }

      var cacheKey = String(s.switcher_cache_key || "").trim();
      var pureAddr = String(s.active_addr || s.cached_addr || "").trim().toUpperCase();
      if (bootedOnStandby === null) {
        bootedOnStandby = Boolean(!s.has_cached_radio && !pureAddr);
      }

      if (!s.has_cached_radio || !cacheKey) {
        sessionStorage.removeItem("mm_bound_cache_key");
        try {
          localStorage.removeItem("mm_prompted_cache_key");
          localStorage.removeItem("mm_bound_radio_addr");
        } catch (e) {}
        return;
      }
      if (!pureAddr) return;

      var prevAddr = "";
      try { prevAddr = localStorage.getItem("mm_bound_radio_addr") || ""; } catch (e) {}

      // Reload ONLY when user genuinely switches to a DIFFERENT radio MAC, or first radio pairs after empty boot
      var switchedRadioMac = Boolean(prevAddr && prevAddr !== pureAddr);
      var firstRadioAfterEmptyBoot = Boolean(!prevAddr && bootedOnStandby && s.connected);
      if (s.connected && (switchedRadioMac || firstRadioAfterEmptyBoot)) {
        switchingNow = true;
        bootedOnStandby = false;
        sessionStorage.removeItem("mm_user_paused");
        try { localStorage.setItem("mm_bound_radio_addr", pureAddr); } catch (e) {}
        window.location.replace("/");
        return;
      }

      if (pureAddr) {
        try { localStorage.setItem("mm_bound_radio_addr", pureAddr); } catch (e) {}
      }
      sessionStorage.setItem("mm_bound_cache_key", cacheKey);
      maybeDriveConnection(cacheKey);
    } catch (e) {}
  }

  window.addEventListener("message", function (ev) {
    if (!ev || !(ev.origin === window.location.origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(ev.origin || ""))) return;
    if (ev.data && ev.data.type === "meshmaps-radio-switched") {
      sessionStorage.removeItem("mm_user_paused");
      userPaused = false;
      clickedExistingThisLoad = false;
      setTimeout(checkActiveRadioSession, 250);
      setTimeout(checkActiveRadioSession, 1400);
    }
  });

  window.addEventListener("resize", scheduleScrollCheck);
  document.addEventListener("click", function () {
    setTimeout(scheduleScrollCheck, 50);
    setTimeout(scheduleScrollCheck, 280);
  }, true);

  function boot() {
    scheduleScrollCheck();
    checkActiveRadioSession();
    try {
      /* MutationObserver disabled on v2.8.1 native scroll layout */
    } catch (e) {}
  }

  setInterval(function () {
    var ck = sessionStorage.getItem("mm_bound_cache_key") || "";
    if (ck && !switchingNow && !userPaused) {
      maybeDriveConnection(ck);
    }
  }, 600);

  setInterval(function () {
    scheduleScrollCheck();
    checkActiveRadioSession();
  }, 1800);

  if (document.readyState !== "loading") boot();
  else document.addEventListener("DOMContentLoaded", boot);
})();
