import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request

_LOCK = threading.Lock()
_DONE_EVENT = threading.Event()
_CACHE = None
_CACHE_TS = 0.0
_CHECKING = False


def _env_float(name: str, default: float, min_val: float) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        val = float(raw)
        return val if val >= min_val else min_val
    except Exception:
        return default


_CACHE_TTL_SEC = _env_float("MESHMAPS_UPDATE_CHECK_TTL_SEC", 21600.0, 60.0)
_OFFLINE_RETRY_TTL_SEC = min(_CACHE_TTL_SEC, _env_float("MESHMAPS_UPDATE_OFFLINE_TTL_SEC", 300.0, 30.0))

_BRIDGE_DIR = os.path.dirname(os.path.abspath(__file__))
_REPO_ROOT = os.path.abspath(os.path.join(_BRIDGE_DIR, ".."))
_DATA_DIR = os.path.abspath(os.environ.get("MESHMAPS_DATA_DIR") or os.path.join(_REPO_ROOT, "data", "ui"))
_PROGRESS_PATH = os.path.join(_DATA_DIR, "update-progress.json")
_DEFAULT_REPO = os.environ.get("MESHMAPS_GITHUB_REPO", "Prymz1/MeshMaps")
_SEMVER_RX = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$")


def _parse_ver(tag_str: str):
    m = _SEMVER_RX.match(str(tag_str or "").strip())
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def _fmt_tag(ver_str: str) -> str:
    s = str(ver_str or "").strip()
    if not s:
        return "v0.0.0"
    return s if s.startswith("v") else f"v{s}"


def get_current_version() -> str:
    for cand in (
        os.path.join(_REPO_ROOT, "VERSION"),
        os.path.join(_BRIDGE_DIR, "VERSION"),
        "/app/VERSION",
    ):
        if os.path.exists(cand):
            try:
                with open(cand, "r", encoding="utf-8") as f:
                    raw = f.read().strip()
                if _parse_ver(raw):
                    return _fmt_tag(raw)
            except Exception:
                pass
    env_v = os.environ.get("APP_VERSION", "").strip()
    if _parse_ver(env_v):
        return _fmt_tag(env_v)
    return "v3.6.0"


def can_host_auto_update() -> bool:
    is_docker = os.environ.get("MESHMAPS_RUNTIME") == "docker" or os.path.exists("/.dockerenv")
    if is_docker:
        return False
    return os.path.isdir(os.path.join(_REPO_ROOT, ".git"))


def _fetch_latest_via_git():
    if not os.path.isdir(os.path.join(_REPO_ROOT, ".git")) or not shutil.which("git"):
        return None
    try:
        res = subprocess.run(
            ["git", "ls-remote", "--tags", "origin"],
            cwd=_REPO_ROOT,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
            capture_output=True,
            text=True,
            timeout=3.5,
        )
        if res.returncode != 0:
            return None
        tag_map = {}
        for line in (res.stdout or "").splitlines():
            parts = line.strip().split()
            if len(parts) < 2:
                continue
            sha, ref = parts[0], parts[1]
            if not ref.startswith("refs/tags/"):
                continue
            tname = ref[len("refs/tags/"):]
            peeled = tname.endswith("^{}")
            if peeled:
                tname = tname[:-3]
            sv = _parse_ver(tname)
            if not sv:
                continue
            ftag = _fmt_tag(tname)
            if ftag not in tag_map or peeled:
                tag_map[ftag] = (sv, ftag, sha)

        if not tag_map:
            return None
        tags = sorted(tag_map.values(), key=lambda x: x[0], reverse=True)
        best_sv, best_tag, sha = tags[0]

        notes = ""
        pub_date = ""
        cur_sv = _parse_ver(get_current_version()) or (0, 0, 0)
        if best_sv > cur_sv:
            subprocess.run(
                ["git", "fetch", "--tags", "--force", "--quiet", "origin"],
                cwd=_REPO_ROOT,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
                capture_output=True,
                text=True,
                timeout=4.0,
            )
        tag_meta = subprocess.run(
            [
                "git",
                "for-each-ref",
                f"refs/tags/{best_tag}",
                "--format=%(contents)\n---DATE---\n%(creatordate:short)",
            ],
            cwd=_REPO_ROOT,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
            capture_output=True,
            text=True,
            timeout=2.0,
        )
        if tag_meta.returncode == 0 and tag_meta.stdout.strip():
            raw_m = tag_meta.stdout.strip()
            if "---DATE---" in raw_m:
                n_part, d_part = raw_m.split("---DATE---", 1)
                notes = n_part.split("-----BEGIN PGP SIGNATURE-----")[0].strip()
                pub_date = d_part.strip()
            else:
                notes = raw_m.split("-----BEGIN PGP SIGNATURE-----")[0].strip()
        return {"tag": best_tag, "tuple": best_sv, "sha": sha[:8], "notes": notes, "publishedAt": pub_date}
    except Exception:
        return None


def _fetch_latest_via_github_api():
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "MeshMaps-Updater"}
    try:
        req = urllib.request.Request(
            f"https://api.github.com/repos/{_DEFAULT_REPO}/releases/latest",
            headers=headers,
        )
        with urllib.request.urlopen(req, timeout=3.5) as r:
            if r.status == 200:
                d = json.loads(r.read().decode("utf-8", errors="replace"))
                tname = d.get("tag_name") or ""
                sv = _parse_ver(tname)
                if sv:
                    return {
                        "tag": _fmt_tag(tname),
                        "tuple": sv,
                        "sha": "",
                        "notes": str(d.get("body") or d.get("name") or "").strip(),
                        "publishedAt": str(d.get("published_at") or "")[:10],
                    }
    except Exception:
        pass

    try:
        req2 = urllib.request.Request(
            f"https://api.github.com/repos/{_DEFAULT_REPO}/tags?per_page=30",
            headers=headers,
        )
        with urllib.request.urlopen(req2, timeout=3.5) as r2:
            if r2.status == 200:
                arr = json.loads(r2.read().decode("utf-8", errors="replace"))
                found = []
                for item in (arr or []):
                    tname = item.get("name") or ""
                    sv = _parse_ver(tname)
                    if sv:
                        sha = ((item.get("commit") or {}).get("sha") or "")[:8]
                        found.append((sv, _fmt_tag(tname), sha))
                if found:
                    found.sort(key=lambda x: x[0], reverse=True)
                    best_sv, best_tag, sha = found[0]
                    return {"tag": best_tag, "tuple": best_sv, "sha": sha, "notes": "", "publishedAt": ""}
    except Exception:
        pass
    return None


def check_startup_update(force: bool = False) -> dict:
    global _CACHE, _CACHE_TS
    cur_tag = get_current_version()
    cur_sv = _parse_ver(cur_tag) or (0, 0, 0)
    auto_ok = can_host_auto_update()

    # Wait briefly if background startup check is already in-flight
    if not force:
        with _LOCK:
            in_flight = _CHECKING and _CACHE is None
        if in_flight:
            _DONE_EVENT.wait(timeout=4.0)

    now_mono = time.monotonic()
    with _LOCK:
        if _CACHE is not None and not force:
            ttl = _OFFLINE_RETRY_TTL_SEC if _CACHE.get("offline") else _CACHE_TTL_SEC
            if (now_mono - _CACHE_TS) < ttl:
                snap = dict(_CACHE)
                snap["currentVersion"] = cur_tag
                snap["canAutoUpdate"] = auto_ok
                lat_sv = _parse_ver(snap.get("latestVersion") or cur_tag) or cur_sv
                snap["updateAvailable"] = bool(lat_sv > cur_sv)
                return snap

    remote = _fetch_latest_via_git() or _fetch_latest_via_github_api()
    if remote is None:
        res = {
            "ok": True,
            "offline": True,
            "currentVersion": cur_tag,
            "latestVersion": cur_tag,
            "updateAvailable": False,
            "canAutoUpdate": auto_ok,
            "releaseNotes": "",
            "publishedAt": "",
            "checkedAt": int(time.time()),
        }
    else:
        lat_tag = remote["tag"]
        lat_sv = remote["tuple"]
        notes = remote.get("notes") or f"MeshMaps {lat_tag} is available on GitHub."
        res = {
            "ok": True,
            "offline": False,
            "currentVersion": cur_tag,
            "latestVersion": lat_tag,
            "updateAvailable": bool(lat_sv > cur_sv),
            "canAutoUpdate": auto_ok,
            "releaseNotes": notes,
            "publishedAt": remote.get("publishedAt") or "",
            "manualCommand": "git pull --rebase --autostash origin main && docker compose up -d --build --remove-orphans",
            "checkedAt": int(time.time()),
        }

    with _LOCK:
        _CACHE = dict(res)
        _CACHE_TS = time.monotonic()
    _DONE_EVENT.set()
    return res


def warm_startup_check_async():
    global _CHECKING
    with _LOCK:
        if _CHECKING or _CACHE is not None:
            return
        _CHECKING = True
        _DONE_EVENT.clear()

    def _worker():
        global _CHECKING
        try:
            info = check_startup_update(force=True)
            if info.get("updateAvailable"):
                print(f"[UPDATER] New release detected on origin: {info['currentVersion']} -> {info['latestVersion']}", flush=True)
        except Exception:
            pass
        finally:
            with _LOCK:
                _CHECKING = False
            _DONE_EVENT.set()

    threading.Thread(target=_worker, daemon=True).start()


def get_update_progress() -> dict:
    if os.path.exists(_PROGRESS_PATH):
        try:
            with open(_PROGRESS_PATH, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            pass
    return {"state": "idle", "step": 0, "totalSteps": 3, "message": ""}


def trigger_self_update(target_tag: str = "") -> dict:
    if not can_host_auto_update():
        return {
            "ok": False,
            "error": "Host auto-updater requires host git checkout. Run: git pull && docker compose up -d --build --remove-orphans",
        }

    clean_tag = _fmt_tag(target_tag) if (target_tag and _parse_ver(target_tag)) else ""
    os.makedirs(_DATA_DIR, exist_ok=True)
    init_prog = {
        "state": "running",
        "step": 1,
        "totalSteps": 3,
        "targetVersion": clean_tag or "latest",
        "message": f"Pulling {clean_tag or 'latest release'} from GitHub...",
        "updatedAt": int(time.time()),
    }
    with open(_PROGRESS_PATH, "w", encoding="utf-8") as f:
        json.dump(init_prog, f)

    try:
        upd_log_path = os.path.join(_DATA_DIR, "self_update.log")
        if sys.platform.startswith("win"):
            ps1 = os.path.join(_REPO_ROOT, "scripts", "self_update.ps1")
            if not os.path.exists(ps1):
                return {"ok": False, "error": "scripts/self_update.ps1 not found."}
            sys_root = os.environ.get("SystemRoot", r"C:\Windows")
            ps_exe = os.path.join(sys_root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
            if not os.path.exists(ps_exe):
                ps_exe = "powershell.exe"
            cmd = [
                ps_exe,
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                ps1,
            ]
            if clean_tag:
                cmd.extend(["-TargetTag", clean_tag])
            # Win32: NEVER combine DETACHED_PROCESS (0x8) with CREATE_NO_WINDOW (0x08000000);
            # use CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB Fallback
            with open(upd_log_path, "w", encoding="utf-8", errors="replace") as log_fh:
                subprocess.Popen(
                    cmd,
                    cwd=_REPO_ROOT,
                    env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
                    stdin=subprocess.DEVNULL,
                    stdout=log_fh,
                    stderr=subprocess.STDOUT,
                    creationflags=0x00000200 | 0x08000000,
                    close_fds=False,
                )
        else:
            sh = os.path.join(_REPO_ROOT, "scripts", "self_update.sh")
            if not os.path.exists(sh):
                return {"ok": False, "error": "scripts/self_update.sh not found."}
            cmd = ["/bin/bash", sh]
            if clean_tag:
                cmd.append(clean_tag)
            subprocess.Popen(
                cmd,
                cwd=_REPO_ROOT,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
                close_fds=True,
            )
        print(f"[UPDATER] Spawned detached self-update -> {clean_tag or 'origin/main'}", flush=True)
        return {"ok": True, "started": True, "targetVersion": clean_tag or "latest"}
    except Exception as e:
        err_prog = {
            "state": "error",
            "step": 1,
            "totalSteps": 3,
            "message": f"Failed to launch updater: {e}",
            "updatedAt": int(time.time()),
        }
        try:
            with open(_PROGRESS_PATH, "w", encoding="utf-8") as f:
                json.dump(err_prog, f)
        except Exception:
            pass
        return {"ok": False, "error": str(e)}
