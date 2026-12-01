# AGENTS.md — MeshMaps Autonomous Engineering Handoff

You are taking over as the primary autonomous engineering agent for **MeshMaps** (`https://github.com/Prymz1/MeshMaps`), a local-first Meshtastic LoRa mapping, automated traceroute topology, 906.875 MHz RF propagation, and relay site-planning suite.

---

## 1. Host Environment, Hardware & Network Context

* **Workstation OS:** Windows 10/11 (`C:\Users\prymz\MeshMaps`) running Docker Desktop (WSL2 backend) + Windows PowerShell 5.1.
* **Workstation Hardware:** ASUS TUF GAMING X570-PLUS (WI-FI), NVIDIA GeForce RTX 3080 (10 GB VRAM, local Ollama available), Python `.venv` at `.\.venv\Scripts\python.exe`, Node.js / npm.
* **Network & Test Devices:** Connected to a private Tailscale mesh alongside a Samsung Galaxy Z Fold 7 (`SM-F966U`, primary standalone Android test device), a Raspberry Pi 5 (8 GB, Docker/CasaOS), and a remote Synology NAS (`Flaherty_NAS4TB`).
* **Active Radio Hardware (ROCMesh / US 906.875 MHz LongFast Slot 20):** Roof-mounted Elecrow ThinkNode M6 solar base station + portable Elecrow ThinkNode M5 handheld node.
* **Communication Preference:** Keep responses concise, concrete, and straight to the point—no fluff.

---

## 2. Current Repository State (As of v3.7.2+)

* **Latest Release Tag:** `v3.7.2` on `origin/main` (plus 1 post-tag commit on `main` fixing CodeQL `py/http-response-splitting` CWE-113 in `bridge/mesh_talker.py` and `bridge/.mesh_talker_base.py` via a static `Access-Control-Allow-Headers` allowlist).
* **Community & Docs:** GitHub Discussions, `.github/SUPPORT.md`, and the 6-page GitHub Wiki (`Installation & Quick Start`, `Radio Connection & Switcher`, `Auto-Trace & Mesh Connectedness`, `RF Engine & Optimal KING Site Planner`, `Offline Maps & Routing`, `Architecture & Ports`) are written and structured.

---

## 3. Architecture, Services & Ports

MeshMaps splits work across four Docker containers plus a native Windows Host BLE daemon (required because Docker Desktop WSL2 lacks native Windows Bluetooth LE pass-through):

| Service / Process | Port | Source Path | Responsibilities |
| :--- | :--- | :--- | :--- |
| **`meshmaps-ui`** *(Nginx)* | `8513` -> `80` *(or `.env` `MESHMAPS_PORT`, e.g. `8613`)* | `ui/` | Serves MapLibre GL JS frontend, offline Protomaps `.pmtiles`, US Terrarium RGB DEM tiles (`/tiles/terrain-us/{z}/{x}/{y}`), and reverse-proxies `/api/*`. |
| **`meshmaps-meshtastic-web`** | `8650` -> `8080` | Docker image / `bridge/meshweb_hub.py` | Embedded Meshtastic Web UI synced with MeshMaps radio switching. |
| **Windows Host BLE Daemon** | `127.0.0.1:8651` *(Host)* | `bridge/mesh_talker.py`, `bridge/trace_history.py`, `bridge/usb_guard.py` | Supervised by `scripts/meshmaps-daemon.ps1` (started via `Start-MeshMaps.bat`, mutex `Local\MeshMapsHostDaemonV5`). Manages Windows BLE GATT (`bleak`), USB Serial, TCP (`:4403`), fast cached NodeDB delta sync, 34s Auto-Trace queue, chat history, and 1-click GitHub self-updates. |
| **`meshmaps-bridge`** | `8451` *(Internal Docker)* | `bridge/` | Containerized fallback bridge for Linux / Docker-only TCP & USB Serial deployments. |
| **`meshmaps-rf`** | `8460` *(Internal Docker)* | `rf-engine/rf_engine.py`, `rf-engine/relay_planner.py` | Python/NumPy 906.875 MHz propagation solver (`300x300` DSM = DEM + 3D buildings, `56-step` rays, 2-edge Deygout knife-edge diffraction) + Optimal KING Site Planner (`/api/relay-planner`, `POST /api/relay-planner/audit`, `3m–30m` mast scrubber). |

### Key Internal Endpoints & Runtime Files
* **Core Endpoints:** `GET /api/status`, `GET /api/map-state`, `GET /api/v1/session` (`switch_epoch` multi-radio sync), `GET /api/v1/connectedness` (5-pillar `0–100` score), `GET /api/trace-history`, `GET /api/relay-planner?top=5`, `POST /api/relay-planner/audit`, `GET /api/update-status`, `POST /api/apply-update`.
* **Runtime State (`data/ui/` — Git-Ignored, NEVER Commit or Wipe):**
  * `mesh-nodes.json`, `mesh-traces.json`, `rf-coverage.geojson`
  * `host_ble_daemon.log`, `host_ble_daemon.log.err`
  * `self_update.log`, `update-progress.json`
  * `.updating_lock` (respected by `meshmaps-daemon.ps1` during updates) and `.last_opened_boot` (prevents browser tab spam on restarts).

---

## 4. Technical Invariants & Hard Guardrails (NEVER Break These)

1. **Security (CodeQL `py/http-response-splitting` / CWE-113):** NEVER reflect request headers (`self.headers.get(...)`), query params, or user input into `send_header(...)` across any Python HTTP handler (`mesh_talker.py`, `meshweb_hub.py`, `trace_history.py`, `usb_guard.py`, `relay_planner.py`). Keep CORS headers strictly static constants.
2. **Meshtastic Firmware Cooldown:** Firmware enforces a ~30s rate limit on `TRACEROUTE_APP`. Preserve the `34s` Auto-Trace probe spacing, manual single-node priority queue, and automatic probe indicator clear on completion.
3. **KING & Multi-Hop Live Promotion:** Intermediate infrastructure relays that actively forward a confirmed `TRACEROUTE_APP` packet must be treated as RF-live even if their own `NODEINFO` broadcast is older than the time window. Nodes anchoring `>= 2` multi-hop destinations (or `>= 34%` on small meshes) earn KING status.
4. **Multi-Radio Switching:** Changing radios must increment `switch_epoch`, isolate per-radio NodeDB/chat caches under `data/ui/`, clear stale per-origin route caches, and notify the embedded Meshtastic Web client.
5. **Windows PowerShell 5.1 Compatibility:**
   * Guard command outputs against `$null` before calling `.Trim()` (use `(((cmd) -join "").Trim())`).
   * Write UTF-8 **without BOM** (`New-Object System.Text.UTF8Encoding($false)`) and normalize CRLF -> LF (`Replace("`r`n", "`n")`) when patching Python, shell, or Docker files.
   * Avoid brittle nested quote-escaping across PowerShell-to-Python one-liners; write clean standalone scripts or direct file edits.
   * Recycle `:8651` cleanly by stopping the owning listener PID and letting `meshmaps-daemon.ps1` respawn `mesh_talker.py`—never spawn duplicate unmanaged `mesh_talker.py` daemons.

---

## 5. Mandatory Engineering Workflow

### For Interactive Tasks on `main` (Strict 5-Stage Gate)
1. **Stage 1 — Problem Identification:** Inspect exact source files, logs (`data/ui/host_ble_daemon.log`, `docker logs`), and live HTTP endpoints read-only first. Never guess line numbers or unseen code.
2. **Stage 2 — Code Production:** Write modular, minimal-diff code preserving `.env` (`MESHMAPS_PORT`), runtime locks, and `data/ui/` user state.
3. **Stage 3 — Code Review & Syntax Check:** Always compile/syntax-check before finishing (`.\.venv\Scripts\python.exe -m py_compile <file>` for Python, `node --check` or `npx tsc --noEmit` for JS/TS). **NEVER** bundle `git commit`, `git tag`, or `git push` into `main` prior to explicit user approval.
4. **Stage 4 — Local Verification:** Verify HTTP health (`http://127.0.0.1:8651/api/status`, UI port) and summarize what changed for user testing.
5. **Stage 5 — Git Push (After Approval):** Stage only intended files (`git status -sb`, `git diff --cached --stat`), commit cleanly, and push.

### For Unattended / Autonomous Mobile Builds (`mobile-autofix` Branch / Worktree)
* Operate inside an isolated Git worktree or dedicated branch (`mobile-autofix`), keeping `main` untouched until promoted.
* Every automated fix must pass syntax checks (`tsc` / `py_compile`) + headless Android build (`.\gradlew.bat assembleDebug`) before publishing an OTA bundle or `.apk`.

---

## 6. Active Roadmap Priorities (Next Up)

### Priority 1: Automated Multi-Arch `ghcr.io` Publishing
* Inspect `docker-compose.yml`, all `Dockerfile*` files, and `.dockerignore` first.
* Add `.github/workflows/docker-publish.yml` using `docker/build-push-action` + QEMU/Buildx to publish `linux/amd64` and `linux/arm64` images (`ghcr.io/prymz1/meshmaps-ui`, `meshmaps-bridge`, `meshmaps-rf`) automatically on `v*` version tags and `main` pushes using `GITHUB_TOKEN`.
* Provide a standalone `docker-compose.ghcr.yml` (ensuring no repo-only host bind mounts break Portainer / CasaOS / Raspberry Pi users).

### Priority 2: Standalone Android App (100% Offline-Capable, Shared Repo)
* **Goal:** Run 100% standalone on Android (starting with Galaxy Z Fold 7) with **zero dependency** on the home server or Tailscale in the field, while keeping one unified `ui/` codebase.
* **Transport Abstraction (`DataTransport`):**
  * `HttpTransport` (Desktop mode): Continues calling `/api/*` on `:8651` and `meshmaps-rf`.
  * `NativeStandaloneTransport` (`Capacitor.isNativePlatform()`): Routes calls to `@capacitor-community/bluetooth-le` + `@meshtastic/js` (plus optional USB-C OTG serial), local SQLite / `@capacitor/preferences` state, `@capacitor/filesystem` byte-range `.pmtiles` + Terrarium DEM readers, and an Android Foreground Service so 34s Auto-Trace sweeps stay alive with the screen off.
* **On-Device RF Web Worker:** Port the 906.875 MHz 2-edge Deygout DSM solver and Optimal KING Site Planner (`rf-engine/rf_engine.py` + `relay_planner.py`) to a TypeScript `Float32Array` Web Worker (or Rust/WASM) with a mobile-tuned grid (`180x180`) so contours solve in ~2–4s on phone hardware.
* **Responsive Mobile/Foldable UX:** Add touch-friendly bottom-sheet drawers and split/unfolded layout support for the Z Fold 7.

### Priority 3: Zero-Touch Closed-Loop Telemetry, AI Repair & OTA Delivery (`:8655`)
* **Phone -> Desktop Auto-Telemetry:** Capture `window.onerror`, `unhandledrejection`, BLE GATT disconnects, and RF Worker exceptions in the Android app; queue offline on-device and auto-`POST` JSON batches over Tailscale to a desktop listener (`http://<DESKTOP_TAILSCALE_IP>:8655/api/mobile-logs` -> `mobile/telemetry/crash_inbox.jsonl`).
* **Hands-Free Fix & Build Loop:** Desktop watcher deduplicates stack traces in `crash_inbox.jsonl`, invokes `agy` headlessly on `mobile-autofix` to patch the root cause, verifies via `gradlew.bat assembleDebug`, and publishes:
  1. Self-hosted JS/UI live OTA bundles (`:8655/api/mobile-ota` via `@capgo/capacitor-updater`) for zero-prompt reload on next app open, and
  2. Signed native `.apk` builds (`:8655/apk/latest.apk` + optional Wireless ADB push over Tailscale) when native Android plugins/permissions change.
