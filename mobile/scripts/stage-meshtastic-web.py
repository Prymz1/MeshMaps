import gzip
import hashlib
import pathlib
import re
import shutil
import tarfile
import time
import urllib.request

RELEASE_URL = "https://github.com/meshtastic/web/releases/download/v2.8.1/build.tar"
EXPECTED_TAR_SHA256 = "e889475c79e94d5bef2d3fc679ac3bbbc1d59158e15a48f1a33840361134aee6"
SQLITE_WASM_NAME = "sqlite3-DGXXSD5r.wasm"
SQLITE_WASM_URL = f"https://client.meshtastic.org/{SQLITE_WASM_NAME}"
EXPECTED_WASM_SHA256 = "2d8049756d9d3765f3afac6eb4766457152fb5f417d2febe2836ee3c2223b3e2"

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
MOBILE_ROOT = SCRIPT_DIR.parent
REPO_ROOT = MOBILE_ROOT.parent
CACHE_DIR = MOBILE_ROOT / ".cache"
TAR_PATH = CACHE_DIR / "meshtastic-web-v2.8.1.tar"
WASM_CACHE_PATH = CACHE_DIR / SQLITE_WASM_NAME
WEBROOT = MOBILE_ROOT / "android" / "app" / "src" / "main" / "assets" / "meshweb"
AUTOCONNECT_SRC = REPO_ROOT / "meshtastic-web" / "meshmaps-autoconnect.js"


def sha256_file(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest().lower()


def verify_sha256(path: pathlib.Path, expected: str, label: str) -> None:
    actual = sha256_file(path)
    if actual != expected.lower():
        path.unlink(missing_ok=True)
        raise RuntimeError(f"[stage-meshweb] SHA-256 mismatch for {label}: expected {expected}, got {actual}")


def ensure_tarball() -> None:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    if TAR_PATH.exists() and TAR_PATH.stat().st_size > 1_000_000 and sha256_file(TAR_PATH) == EXPECTED_TAR_SHA256:
        print(f"[stage-meshweb] Verified cached tarball: {TAR_PATH} ({TAR_PATH.stat().st_size} bytes)")
    else:
        print(f"[stage-meshweb] Downloading official @meshtastic/web v2.8.1 from {RELEASE_URL}...")
        req = urllib.request.Request(RELEASE_URL, headers={"User-Agent": "MeshMaps-Mobile-Builder/3.8"})
        with urllib.request.urlopen(req, timeout=45) as resp:
            data = resp.read()
        TAR_PATH.write_bytes(data)
        verify_sha256(TAR_PATH, EXPECTED_TAR_SHA256, "meshtastic-web-v2.8.1.tar")
        print(f"[stage-meshweb] Verified & saved {len(data)} bytes -> {TAR_PATH}")

    if WASM_CACHE_PATH.exists() and WASM_CACHE_PATH.stat().st_size > 500_000 and sha256_file(WASM_CACHE_PATH) == EXPECTED_WASM_SHA256:
        print(f"[stage-meshweb] Verified cached SQLite WASM: {WASM_CACHE_PATH} ({WASM_CACHE_PATH.stat().st_size} bytes)")
    else:
        print(f"[stage-meshweb] Downloading missing SQLite 3.52.0 WASM from {SQLITE_WASM_URL}...")
        req = urllib.request.Request(SQLITE_WASM_URL, headers={"User-Agent": "MeshMaps-Mobile-Builder/3.8"})
        with urllib.request.urlopen(req, timeout=45) as resp:
            wasm_bytes = resp.read()
        WASM_CACHE_PATH.write_bytes(wasm_bytes)
        verify_sha256(WASM_CACHE_PATH, EXPECTED_WASM_SHA256, SQLITE_WASM_NAME)
        print(f"[stage-meshweb] Verified & saved {len(wasm_bytes)} bytes -> {WASM_CACHE_PATH}")


def stage_and_patch() -> None:
    ensure_tarball()

    if WEBROOT.exists():
        shutil.rmtree(WEBROOT)
    WEBROOT.mkdir(parents=True, exist_ok=True)

    with tarfile.open(TAR_PATH, "r:*") as tf:
        for member in tf.getmembers():
            # Strip any leading ./ and prevent path traversal
            rel = member.name.lstrip("./")
            if not rel or ".." in pathlib.PurePosixPath(rel).parts:
                continue
            if rel.endswith((".br", ".zst")):
                continue
            is_gz = rel.endswith(".gz")
            out_rel = rel[:-3] if is_gz else rel
            dest = WEBROOT / out_rel
            if member.isdir():
                dest.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                dest.parent.mkdir(parents=True, exist_ok=True)
                fobj = tf.extractfile(member)
                if fobj is not None:
                    raw_bytes = fobj.read()
                    if is_gz:
                        raw_bytes = gzip.decompress(raw_bytes)
                    dest.write_bytes(raw_bytes)

    # Stage SQLite 3.52.0 WASM omitted from upstream v2.8.1 build.tar so SQLocal OPFS message storage works 100% offline!
    if WASM_CACHE_PATH.exists():
        shutil.copy2(WASM_CACHE_PATH, WEBROOT / SQLITE_WASM_NAME)
        shutil.copy2(WASM_CACHE_PATH, WEBROOT / "sqlite3.wasm")

    # Copy & adapt meshmaps-autoconnect.js (mobile viewport clamp + direct v2.8.1 KMP store auto-connect)
    ac_src = AUTOCONNECT_SRC.read_text(encoding="utf-8")
    ac_src = ac_src.replace(
        "width:360px;max-height:420px;",
        "width:360px;max-width:calc(100vw - 24px);max-height:min(420px,calc(100vh - 70px));",
    )
    # Disable v2.6 DOM-mutating scroll hack in v2.8.1 (fixes duplicate right-hand scrollbar in chat windows & MutationObserver layout thrash!)
    ac_src = ac_src.replace(
        "function enableSidebarAndSettingsScroll() {",
        "function enableSidebarAndSettingsScroll() {\n    return;",
    )
    ac_src = ac_src.replace(
        "var obs = new MutationObserver(scheduleScrollCheck);\n      obs.observe(document.body, { childList: true, subtree: true });",
        "/* MutationObserver disabled on v2.8.1 native scroll layout */",
    )
    kmp_autoconnect_patch = """
  // Forward uncaught errors & diagnostics to native MeshWeb8450 logcat + parent health monitor
  function mmPostAlive() {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: "mm-meshweb-alive", ts: Date.now() }, "https://localhost");
      }
    } catch (e) {}
  }
  mmPostAlive();
  window.addEventListener("message", function (ev) {
    if (!ev || !(ev.origin === "https://localhost" || /^https?:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?$/i.test(ev.origin || ""))) return;
    if (ev.data && ev.data.type === "mm-meshweb-ping") {
      mmPostAlive();
    }
  });
  setInterval(mmPostAlive, 2000);

  function mmDiag(msg) {
    try {
      if (origFetch) origFetch("/api/v1/diag?m=" + encodeURIComponent(String(msg).slice(0, 260)), { cache: "no-store" }).catch(function () {});
    } catch (e) {}
  }
  window.addEventListener("error", function (ev) {
    mmDiag("ERR:" + (ev && (ev.message || (ev.error && ev.error.message)) || "unknown") + "@" + (ev && ev.lineno || 0));
  });
  window.addEventListener("unhandledrejection", function (ev) {
    var r = ev && ev.reason;
    mmDiag("REJ:" + (r && (r.message || String(r)) || "unknown"));
  });

  // Auto-recover if React ErrorBoundary ever catches a transient render exception inside Meshtastic Web
  var mmHadMountedUi = false;
  setInterval(function () {
    try {
      var rootEl = document.getElementById("root");
      if (!rootEl) return;
      var txt = (rootEl.textContent || "").trim();
      if (rootEl.children.length > 0 && !/something went wrong|unexpected application error/i.test(txt)) {
        mmHadMountedUi = true;
        return;
      }
      if ((mmHadMountedUi && rootEl.children.length === 0) || /something went wrong|unexpected application error/i.test(txt)) {
        var lastRec = Number(sessionStorage.getItem("mm_last_err_recover") || "0");
        if (Date.now() - lastRec > 15000) {
          sessionStorage.setItem("mm_last_err_recover", String(Date.now()));
          mmDiag("AUTO_RECOVER_ERR_BOUNDARY");
          var retryBtn = Array.from(rootEl.querySelectorAll("button")).find(function (b) {
            return /try again|reload|reset/i.test(b.textContent || "");
          });
          if (retryBtn) retryBtn.click();
          else window.location.replace("/");
        }
      }
    } catch (e) {}
  }, 2500);

  // Pre-dismiss @meshtastic/web v2.8.1 /welcome onboarding gate BEFORE index-*.js router initializes!
  try {
    localStorage.setItem("meshtastic.welcomeDismissed", "1");
    if (/^\\/welcome(\\/|$)/i.test(window.location.pathname || "")) {
      window.history.replaceState(null, "", "/");
    }
  } catch (e) {}

  // Direct @meshtastic/web v2.8.1 (sdk-kmp) store auto-connect to Radio Switcher (:8450)
  var mmExplicitDisconnect = false;
  document.addEventListener("pointerdown", function (ev) {
    if (!ev || !ev.isTrusted || !ev.target || !ev.target.closest) return;
    var btn = ev.target.closest("button, [role='menuitem']");
    if (btn && /^disconnect$/i.test((btn.textContent || "").trim())) {
      mmExplicitDisconnect = true;
    } else if (btn && /^(connect|reconnect)/i.test((btn.textContent || "").trim())) {
      mmExplicitDisconnect = false;
    }
  }, true);

    function parseActiveNodeNum(s) {
      var nid = s && String(s.active_node_id || "").trim().toLowerCase();
      if (!nid) return 0;
      if (nid.charAt(0) === "!") nid = nid.slice(1);
      var n = parseInt(nid, 16);
      return isFinite(n) && n > 0 ? (n >>> 0) : 0;
    }

    function wipeStaleDeviceStoreAndReload(pureAddr) {
      if (switchingNow) return;
      switchingNow = true;
      bootedOnStandby = false;
      sessionStorage.removeItem("mm_user_paused");
      var mgr = window.__mmConnMgr;
      try {
        if (pureAddr) localStorage.setItem("mm_bound_radio_addr", pureAddr);
        localStorage.removeItem("meshtastic-device-store");
      } catch (e) {}
      var discProm = Promise.resolve();
      try {
        if (mgr && mgr.store && mgr.api) {
          var stNow = mgr.store.getState();
          var savedConns = (stNow && stNow.savedConnections) || [];
          discProm = Promise.all(savedConns.map(function (c) {
            return Promise.resolve(mgr.api.disconnect(c.id)).catch(function () {});
          })).then(function () {});
        }
      } catch (e) {}
      discProm.then(function () {
        if (mgr && mgr.store && mgr.store.persist && typeof mgr.store.persist.clearStorage === "function") {
          return Promise.resolve(mgr.store.persist.clearStorage()).catch(function () {});
        }
      }).then(function () {
        return new Promise(function (resolve) {
          try {
            if (!window.indexedDB || !indexedDB.deleteDatabase) return resolve();
            var req = indexedDB.deleteDatabase("keyval-store");
            var timer = setTimeout(resolve, 450);
            req.onsuccess = req.onerror = req.onblocked = function () {
              clearTimeout(timer);
              resolve();
            };
          } catch (e) {
            resolve();
          }
        });
      }).finally(function () {
        setTimeout(function () { window.location.replace("/"); }, 100);
      });
    }

  function driveV28KmpAutoConnect(s) {
    if (switchingNow || mmExplicitDisconnect) return false;
    if (!s || !(s.connected || s.has_cached_radio)) return false;
    try { localStorage.setItem("meshtastic.welcomeDismissed", "1"); } catch (e) {}
    var mgr = window.__mmConnMgr;
    if (!mgr || !mgr.store || !mgr.api) {
      return false;
    }
    try {
      if (mgr.store.persist && typeof mgr.store.persist.hasHydrated === "function" && !mgr.store.persist.hasHydrated()) {
        return false;
      }
    } catch (e) {}
    var st = mgr.store.getState();
    if (!st) return false;
    var expectedNum = parseActiveNodeNum(s);
    var targetUrl = window.location.origin;
    var saved = st.savedConnections || [];
    var ourConn = null;
    for (var i = 0; i < saved.length; i++) {
      var c = saved[i];
      if (c && c.type === "http" && (c.url === targetUrl || c.url === targetUrl + "/" || c.url === window.location.host)) {
        ourConn = c;
        break;
      }
    }

    // SELF-HEAL STALE NODE IDENTITY: If Meshtastic Web's savedConnection or DeviceStore still holds a previous radio's nodeNum (e.g. Base Station vs 3cf0),
    // disconnect, remove the stale connection & device entries immediately, and bind fresh to the active Radio Switcher node!
    if (s.connected && expectedNum > 0 && ourConn && ourConn.nodeNum && (ourConn.nodeNum >>> 0) !== expectedNum) {
      if (window.__mmHealingMismatch) return true;
      window.__mmHealingMismatch = true;
      mmDiag("mismatchHeal:our=" + ourConn.nodeNum + ":want=" + expectedNum);
      Promise.resolve(
        typeof mgr.api.removeConnection === "function"
          ? mgr.api.removeConnection(ourConn.id)
          : mgr.api.disconnect(ourConn.id)
      ).catch(function () {}).finally(function () {
        try {
          // Prune any leftover ghost devices in KR.getState().devices that don't match expectedNum
          var curSt = mgr.store.getState();
          if (curSt && curSt.devices && typeof curSt.removeDevice === "function") {
            Array.from(curSt.devices.entries()).forEach(function (pair) {
              var devId = pair[0], devObj = pair[1];
              var dn = devObj && (devObj.myNodeNum || (devObj.hardware && devObj.hardware.myNodeNum));
              if (dn && (dn >>> 0) !== expectedNum) {
                try { curSt.removeDevice(devId); } catch (e) {}
              }
            });
          }
        } catch (e) {}
        window.__mmKmpConnecting = false;
        window.__mmAutoConnAttempts = 0;
        window.__mmLastConnTryMs = 0;
        setTimeout(function () { window.__mmHealingMismatch = false; }, 1200);
      });
      return true;
    }

    // Also prune any stale non-active devices from KR.devices so the sidebar header ALWAYS displays the active radio!
    if (s.connected && expectedNum > 0 && st.devices && typeof st.removeDevice === "function") {
      try {
        Array.from(st.devices.entries()).forEach(function (pair) {
          var devId = pair[0], devObj = pair[1];
          var dn = devObj && (devObj.myNodeNum || (devObj.hardware && devObj.hardware.myNodeNum));
          if (dn && (dn >>> 0) !== expectedNum && (!ourConn || ourConn.meshDeviceId !== devId)) {
            st.removeDevice(devId);
          }
        });
      } catch (e) {}
    }
    var desiredName = (s && (s.active_name || s.active_addr)) || "MeshMaps Radio";
    if (!ourConn) {
      if (window.__mmKmpConnecting) return true;
      window.__mmKmpConnecting = true;
      mmDiag("addConnectionAndConnect:" + targetUrl + ":" + desiredName);
      try {
        var added = mgr.api.addConnection({ type: "http", name: desiredName, url: targetUrl });
        var connId = added && added.id;
        if (connId !== undefined && typeof st.updateSavedConnection === "function") {
          st.updateSavedConnection(connId, { isDefault: true, name: desiredName });
        }
        Promise.resolve(mgr.api.connect(connId, { allowPrompt: true })).then(function (ok) {
          mmDiag("connectResult_new:" + ok);
          if (ok && /^\\/welcome(\\/|$)/i.test(window.location.pathname || "")) {
            window.location.replace("/");
          }
        }).catch(function (err) {
          mmDiag("connectErr_new:" + (err && err.message || String(err)));
        }).finally(function () {
          setTimeout(function () { window.__mmKmpConnecting = false; }, 1800);
        });
      } catch (err) {
        mmDiag("addSyncErr:" + (err && err.message || String(err)));
        window.__mmKmpConnecting = false;
      }
      return true;
    }
    if (desiredName && ourConn.name !== desiredName && typeof st.updateSavedConnection === "function") {
      try { st.updateSavedConnection(ourConn.id, { name: desiredName, isDefault: true }); } catch (e) {}
    }
    var stStr = String(ourConn.status || "");
    if (stStr === "connected" || stStr === "configured" || stStr === "connecting" || stStr === "configuring") {
      window.__mmAutoConnAttempts = 0;
      if (/^\\/welcome(\\/|$)/i.test(window.location.pathname || "")) {
        window.location.replace("/");
      }
      return true;
    }
    if (window.__mmKmpConnecting) return true;
    var nowMs = Date.now();
    if (window.__mmLastConnTryMs && (nowMs - window.__mmLastConnTryMs) < 6000) return true;
    if ((window.__mmAutoConnAttempts || 0) >= 4) return true;
    window.__mmAutoConnAttempts = (window.__mmAutoConnAttempts || 0) + 1;
    window.__mmLastConnTryMs = nowMs;
    window.__mmKmpConnecting = true;
    mmDiag("reconnectExisting:" + ourConn.id + ":prev=" + stStr);
    Promise.resolve(mgr.api.connect(ourConn.id, { allowPrompt: true })).then(function (ok) {
      mmDiag("connectResult_existing:" + ok);
      if (ok && /^\\/welcome(\\/|$)/i.test(window.location.pathname || "")) {
        window.location.replace("/");
      }
    }).catch(function (err) {
      mmDiag("connectErr_existing:" + (err && err.message || String(err)));
    }).finally(function () {
      setTimeout(function () { window.__mmKmpConnecting = false; }, 3500);
    });
    return true;
  }
  setInterval(function () {
    if (window.__mmLastSessionObj && !switchingNow && !mmExplicitDisconnect) {
      driveV28KmpAutoConnect(window.__mmLastSessionObj);
    }
  }, 1500);
"""
    def must_replace(text: str, old: str, new: str, label: str) -> str:
        if old not in text:
            raise RuntimeError(f"stage-meshtastic-web.py: expected anchor missing for '{label}'")
        return text.replace(old, new)

    ac_src = must_replace(
        ac_src,
        "function maybeDriveConnection(cacheKey) {",
        kmp_autoconnect_patch + "\n  function maybeDriveConnection(cacheKey) {\n    if (driveV28KmpAutoConnect(window.__mmLastSessionObj)) return;",
        "maybeDriveConnection",
    )
    ac_src = must_replace(
        ac_src,
        "if (!s || !s.ok) return;",
        "if (!s || !s.ok) return;\n      window.__mmLastSessionObj = s;\n      driveV28KmpAutoConnect(s);",
        "checkActiveRadioSession_drive",
    )
    ac_src = must_replace(
        ac_src,
        'sessionStorage.removeItem("mm_user_paused");\n      userPaused = false;',
        'sessionStorage.removeItem("mm_user_paused");\n      userPaused = false;\n      mmExplicitDisconnect = false;\n      window.__mmShownChatsPillKey = "";\n      window.__mmAutoConnAttempts = 0;\n      window.__mmLastConnTryMs = 0;',
        "resume_reset_flags",
    )
    ac_src = must_replace(
        ac_src,
        'switchingNow = true;\n        bootedOnStandby = false;\n        sessionStorage.removeItem("mm_user_paused");\n        try { localStorage.setItem("mm_bound_radio_addr", pureAddr); } catch (e) {}\n        window.location.replace("/");',
        'wipeStaleDeviceStoreAndReload(pureAddr);',
        "wipeStaleDeviceStoreAndReload",
    )
    ac_src = must_replace(
        ac_src,
        "bottom:44px;right:12px;width:360px;",
        "bottom:46px;left:12px;width:360px;",
        "drawer_pos",
    )
    ac_src = must_replace(
        ac_src,
        'el.style.cssText = "position:fixed;bottom:10px;right:12px;z-index:9999;background:rgba(15,23,42,0.94);border:1px solid rgba(56,189,248,0.45);border-radius:999px;padding:4px 12px;font-family:system-ui,-apple-system,sans-serif;font-size:11.5px;color:#e2e8f0;display:flex;align-items:center;gap:6px;cursor:pointer;user-select:none;box-shadow:0 6px 18px rgba(0,0,0,0.45);";',
        'el.style.cssText = "position:fixed;bottom:12px;left:12px;z-index:9999;background:rgba(15,23,42,0.95);border:1px solid rgba(16,185,129,0.55);border-radius:999px;padding:5px 13px;font-family:system-ui,-apple-system,sans-serif;font-size:11.5px;color:#e2e8f0;display:none;align-items:center;gap:7px;cursor:pointer;user-select:none;box-shadow:0 6px 18px rgba(0,0,0,0.52);transition:opacity 0.45s ease,transform 0.45s ease;";',
        "pill_initial_style",
    )
    ac_src = must_replace(
        ac_src,
        """      if (document.body) {
        var pill = ensureRadioBadge();
        if (s.connected && s.active_addr) {
          pill.innerHTML = '<span style="width:7px;height:7px;border-radius:50%;background:#10b981;box-shadow:0 0 6px #10b981;"></span>' +
            '<span><b>' + escHtml(s.active_name || s.active_addr) + '</b>' + (s.active_node_id ? (' (' + escHtml(s.active_node_id) + ')') : '') + ' \\u00B7 <u>' + escHtml(s.chat_count || 0) + ' chat' + (s.chat_count === 1 ? '' : 's') + '</u></span>';
        } else if (s.has_cached_radio && s.cached_addr) {
          pill.innerHTML = '<span style="width:7px;height:7px;border-radius:50%;background:#38bdf8;"></span><span>Standby Cache: <b>' + escHtml(s.active_name || s.cached_addr) + '</b> \\u00B7 <u>' + escHtml(s.chat_count || 0) + ' chats</u></span>';
        } else {
          pill.innerHTML = '<span style="width:7px;height:7px;border-radius:50%;background:#f59e0b;"></span><span>Waiting for radio in Switcher...</span>';
        }
      }""",
        """      if (document.body) {
        var pill = ensureRadioBadge();
        var connBadgeKey = (s.connected && s.active_addr)
          ? ("live|" + s.active_addr + "|" + (s.switch_epoch || 1))
          : (s.has_cached_radio && s.cached_addr ? ("cache|" + s.cached_addr + "|" + (s.switch_epoch || 1)) : "");
        if (!connBadgeKey) {
          window.__mmShownChatsPillKey = "";
          pill.style.display = "none";
        } else if (window.__mmShownChatsPillKey !== connBadgeKey) {
          window.__mmShownChatsPillKey = connBadgeKey;
          clearTimeout(window.__mmChatsPillFadeT);
          clearTimeout(window.__mmChatsPillHideT);
          var chatCnt = Number(s.chat_count || 0) || 0;
          if (s.connected && s.active_addr) {
            pill.innerHTML = '<span style="width:7px;height:7px;border-radius:50%;background:#10b981;box-shadow:0 0 6px #10b981;"></span>' +
              '<span><b>' + escHtml(s.active_name || s.active_addr) + '</b>' + (s.active_node_id ? (' (' + escHtml(s.active_node_id) + ')') : '') +
              ' \\u00B7 \\u2713 ' + escHtml(chatCnt) + ' chat' + (chatCnt === 1 ? '' : 's') + ' loaded</span>';
          } else {
            pill.innerHTML = '<span style="width:7px;height:7px;border-radius:50%;background:#38bdf8;"></span>' +
              '<span><b>' + escHtml(s.active_name || s.cached_addr) + '</b> \\u00B7 \\u2713 ' + escHtml(chatCnt) + ' cached chat' + (chatCnt === 1 ? '' : 's') + ' loaded</span>';
          }
          pill.style.display = "flex";
          pill.style.opacity = "1";
          pill.style.transform = "translateY(0)";
          pill.style.pointerEvents = "auto";
          window.__mmChatsPillFadeT = setTimeout(function () {
            pill.style.opacity = "0";
            pill.style.transform = "translateY(8px)";
            pill.style.pointerEvents = "none";
            window.__mmChatsPillHideT = setTimeout(function () {
              pill.style.display = "none";
            }, 480);
          }, 4200);
        }
      }""",
        "pill_render_escaped",
    )
    (WEBROOT / "meshmaps-autoconnect.js").write_text(ac_src, encoding="utf-8", newline="\n")

    sw_kill = (
        "self.addEventListener('install', () => self.skipWaiting());\n"
        "self.addEventListener('activate', (e) => {\n"
        "  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.map((k) => caches.delete(k)))).then(() => self.registration.unregister()));\n"
        "});\n"
    )
    (WEBROOT / "sw.js").write_text(sw_kill, encoding="utf-8", newline="\n")

    # 1. Ensure regional English browser locales (en-US, en-GB, etc.) resolve directly
    locales_dir = WEBROOT / "i18n" / "locales"
    en_dir = locales_dir / "en"
    if en_dir.is_dir():
        for extra_ns in ("deviceConfig.json", "dashboard.json"):
            ns_file = en_dir / extra_ns
            if not ns_file.exists():
                ns_file.write_text("{}\n", encoding="utf-8", newline="\n")
        for alias in ("en-US", "en-GB", "en-CA", "en-AU"):
            alias_dir = locales_dir / alias
            if alias_dir.exists():
                shutil.rmtree(alias_dir)
            shutil.copytree(en_dir, alias_dir)

    stamp = str(int(time.time()))

    # 2. Patch entry JS bundle in-place (i18next languageOnly + /config -> /settings route aliases)
    for js_file in sorted(WEBROOT.rglob("index-*.js")):
        src = js_file.read_text(encoding="utf-8")
        for q in ("`", '"', "'"):
            needle = ".init({backend:{loadPath:" + q + "/i18n/locales/{{lng}}/{{ns}}.json" + q + "}"
            replacement = (
                ".init({load:"
                + q
                + "languageOnly"
                + q
                + ",backend:{loadPath:"
                + q
                + f"/i18n/locales/{{{{lng}}}}/{{{{ns}}}}.json?v={stamp}"
                + q
                + "}"
            )
            if needle in src:
                src = src.replace(needle, replacement, 1)

        for q in ("`", '"', "'"):
            src = src.replace("to:" + q + "/config" + q, "to:" + q + "/settings" + q)

        m_root = re.search(
            r"([A-Za-z0-9_$]+)\(\{getParentRoute:\(\)=>([A-Za-z0-9_$]+),path:`/`,component:[A-Za-z0-9_$]+,loader:\(\)=>([A-Za-z0-9_$]+)\(\{to:`/messages/broadcast/0`,replace:!0\}\)\}\)",
            src,
        )
        m_set = re.search(
            r"([A-Za-z0-9_$]+)=[A-Za-z0-9_$]+\(\{getParentRoute:\(\)=>[A-Za-z0-9_$]+,path:`/settings`,component:([A-Za-z0-9_$]+)\}\)",
            src,
        )
        if m_root and m_set:
            fn_route, var_parent, fn_redir = m_root.groups()
            var_set, comp_set = m_set.groups()
            m_children = re.search(re.escape(var_set) + r"\.addChildren\(\[[^\]]+\]\)", src)
            if m_children:
                orig_expr = m_children.group(0)
                alias_routes = (
                    orig_expr
                    + f",{fn_route}({{getParentRoute:()=>{var_parent},path:`/config`,component:{comp_set},beforeLoad:()=>{{throw {fn_redir}({{to:`/settings`,replace:!0}})}}}})"
                    + f",{fn_route}({{getParentRoute:()=>{var_parent},path:`/config/$tab`,component:{comp_set},beforeLoad:()=>{{throw {fn_redir}({{to:`/settings`,replace:!0}})}}}})"
                )
                src = src[: m_children.start()] + alias_routes + src[m_children.end() :]

        # Expose s$() connection controller & DeviceStore (KR) on window.__mmConnMgr for zero-click Radio Switcher sync
        m_store = re.search(r"([A-Za-z0-9_$]+)\([A-Za-z0-9_$]+=>[A-Za-z0-9_$]+\.savedConnections\)", src)
        m_ret = re.search(
            r"return(\{connections:[A-Za-z0-9_$]+,addConnection:[\s\S]{200,1400}?syncConnectionStatuses:\(0,[A-Za-z0-9_$]+\.useCallback\)\([\s\S]{50,350}?\[[A-Za-z0-9_$,]+\]\)\})",
            src,
        )
        if m_store and m_ret:
            store_var = m_store.group(1)
            obj_expr = m_ret.group(1)
            hook_ret = (
                f"let __mmApi={obj_expr};"
                f"try{{window.__mmConnMgr={{store:{store_var},api:__mmApi}}}}catch{{}}"
                f"return __mmApi"
            )
            src = src[: m_ret.start()] + hook_ret + src[m_ret.end() :]
            print(f"[stage-meshweb] Hooked window.__mmConnMgr (store={store_var}) in {js_file.name}")

        js_file.write_text(src, encoding="utf-8", newline="\n")

    # 3. Cap Emscripten SQLite WASM WebAssembly.Memory reservation from 2 GiB (32768 pages) to 64 MiB (1024 pages)
    #    so Android WebView's sandboxed OOPiF renderer never gets OOM-killed alongside MapLibre WebGL + SPLAT!
    patched_wasm_mem = 0
    for worker_js in sorted(WEBROOT.rglob("*.js")):
        wsrc = worker_js.read_text(encoding="utf-8", errors="ignore")
        if "maximum:32768" in wsrc:
            wsrc = wsrc.replace("maximum:32768", "maximum:1024")
            worker_js.write_text(wsrc, encoding="utf-8", newline="\n")
            patched_wasm_mem += 1
    if patched_wasm_mem:
        print(f"[stage-meshweb] Capped SQLite WASM Memory maximum (2 GiB -> 64 MiB) in {patched_wasm_mem} bundles")

    scroll_css = """<style id="mm-meshtastic-scroll-css">
  html, body, #root {
    height: 100% !important;
    max-width: 100vw !important;
    overflow-x: hidden !important;
  }
  /* Reserve a clean top-right notch for MeshMaps ☰ floating menu button so nothing gets covered! */
  header, [data-slot="header"] {
    padding-right: 52px !important;
  }
  #mm-web-radio-pill { max-width: calc(100vw - 24px); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>"""

    idx_p = WEBROOT / "index.html"
    html = idx_p.read_text(encoding="utf-8")
    html = re.sub(r'<style id="mm-meshtastic-[^"]*">[\s\S]*?</style>\s*', "", html)
    html = re.sub(r"<script[^>]*meshmaps-autoconnect\.js[^>]*></script>\s*", "", html)
    html = re.sub(r"<script[^>]*registerSW\.js[^>]*></script>\s*", "", html)

    inject_block = f'  {scroll_css}\n  <script src="/meshmaps-autoconnect.js?v={stamp}"></script>\n'
    if "<head>" in html:
        html = html.replace("<head>", "<head>\n" + inject_block, 1)
    else:
        html = inject_block + html
    idx_p.write_text(html, encoding="utf-8", newline="\n")

    total_files = sum(1 for _ in WEBROOT.rglob("*") if _.is_file())
    total_bytes = sum(_.stat().st_size for _ in WEBROOT.rglob("*") if _.is_file())
    print(f"[stage-meshweb] Staged {total_files} files ({total_bytes / (1024 * 1024):.2f} MB) -> {WEBROOT}")


if __name__ == "__main__":
    stage_and_patch()
