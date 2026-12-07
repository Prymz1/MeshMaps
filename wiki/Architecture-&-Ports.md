# 🏗️ Architecture & Ports

MeshMaps shares a unified MapLibre GL JS + topology frontend (`ui/`) across two streamlined runtime architectures: a **3-container Docker + Host Bridge stack** for Desktop & Raspberry Pi, and a **100% self-contained Capacitor + Web Worker + Native BLE/TCP engine** for Standalone Android.

---

## 🖥️ Desktop & Raspberry Pi Service Layout

| Component | Default Port | Role |
| :--- | :--- | :--- |
| **`meshmaps-ui`** *(Nginx)* | `8513` -> `80` *(or `.env` `MESHMAPS_PORT`)* | Serves `ui/`, `mobile-chat.html`, `.pmtiles` & cached Terrarium DEM tiles, and reverse-proxies `/api/*` and `/bridge/*` routes. |
| **Host BLE Daemon** *(`bridge/mesh_talker.py`)* | `127.0.0.1:8651` *(Windows Host)* | Native Python process managing Windows BLE GATT (`bleak`), USB Serial, TCP sessions, 34s Auto-Trace sweeps, Tactical Client APIs, and self-updates. |
| **`meshmaps-bridge`** | `8451` *(Internal Docker)* | Containerized Python bridge for Raspberry Pi (`linux/arm64`) and Linux/macOS (`linux/amd64`) BlueZ BLE (`docker-compose.linux-ble.yml`), USB Serial & TCP deployments. |
| **`meshmaps-rf`** *(`rf_engine.py` + `relay_planner.py`)* | `8460` *(Internal Docker)* | Continuous 906.875 MHz DSM propagation solver + Optimal KING Relay Site Planner API (`/api/relay-planner`). |

*(Note: The legacy `:8450` `meshmaps-meshtastic-web` container was decommissioned in `v3.9.0` in favor of the built-in native **Tactical Client & Chat**.)*

---

## 📱 Android Standalone Architecture (`com.prymz.meshmaps`)

Inside the standalone `.apk`, zero external servers or containers are used:

| Component | Endpoint / Thread | Role |
| :--- | :--- | :--- |
| **Capacitor WebView Shell** | `https://localhost` | Hardened WebView (`MIXED_CONTENT_NEVER_ALLOW`, third-party cookies disabled) hosting shared `ui/`, `mobile-chat.html`, `mobile-switcher.html`, and responsive foldable UX (`foldable-ux.ts`), intercepting `/api/*` in-process (`native-entry.ts`). |
| **BLE & TCP Radio Engine** | `ble-radio-manager.ts` + `MeshMapsSweepPlugin` | Direct Meshtastic Protobuf encoding/decoding (`meshtastic-proto.ts`) over Capacitor BLE GATT and native Java TCP sockets, with per-radio `switch_epoch` cache isolation and multi-wave S&F chat drains. |
| **906.875 MHz RF Worker** | Dedicated Web Worker (`rf-worker.ts`) | Off-main-thread 2-edge Deygout diffraction + smooth iso-dBm contours + KING Site Planner projecting Mercator quads onto 2D & 3D Terrain. |
| **`MeshMapsTcpRelayServer`** | `127.0.0.1:4403` *(Opt-in, loopback only)* | Optional local TCP stream relay (`0x94 0xC3` magic verified) allowing external on-device Meshtastic apps to share MeshMaps' active BLE link. |
| **`MeshMapsSweepService`** | Android Foreground Service | `connectedDevice` foreground service holding a renewable partial WakeLock so BLE keepalives and 34s Auto-Trace sweeps continue cleanly with the screen off. |
| **Service Worker + IndexedDB** | `sw.js` + `offline-tiles.ts` | Caches Terrarium DEM tiles (`meshmaps-dem-v1`), OpenFreeMap styles/sprites, and imported `.pmtiles` blobs offline. |

---

## 🔒 Security & Proxy Hardening (`v3.9.0` – `v3.9.2`)

* **Origin & Request Guards:** Python HTTP endpoints omit wildcard CORS / Private Network Access headers, block `Sec-Fetch-Site: cross-site` (`403`), reject simple-POST `Content-Type` (`415`), and enforce a `256 KB` `Content-Length` ceiling (`413`).
* **Key Redaction & SSRF Guards:** `GET /api/radio-config` redacts raw 32-byte `privateKey` behind `hasPrivateKey`, and `POST /api/connect` validates TCP targets (`_validate_tcp_target`) against self-loops, internal service ports, and link-local metadata endpoints while permitting `127.0.0.1:4403` and LAN/Tailscale radios.
* **Nginx Non-Idempotent Proxy Safety (`v3.9.2`):** `/api/` and `/bridge/` configure `proxy_next_upstream error timeout;` and `proxy_next_upstream_tries 1;` (with `65s` read timeout) so non-idempotent `POST` calls (`/api/connect`, `/api/disconnect`, `/api/history/sync`, `/api/chat/send`) never auto-replay on transient timeouts.
* **Linux BlueZ Lifecycle (`v3.9.2`):** `docker-compose.linux-ble.yml` layers BlueZ D-Bus access onto `meshmaps-bridge`, cleanly tearing down active GATT connections on `SIGTERM` and releasing stale OS links before scans or connects.

---

## 🔗 Core Internal API Routes

* `GET /api/status` — Bridge health, active radio metadata, and `autoTrace` state (`idle`, `probing`, `cooldown`, `complete`).
* `GET /api/v1/session` — Active radio address, node ID, and `switch_epoch` for instant multi-frame sync.
* `POST /api/connect` & `POST /api/disconnect` — Connect BLE/Serial/TCP radios or persist sticky `mode: "disconnected"` (releasing Linux BlueZ OS links).
* `GET /api/v1/chats`, `POST /api/chat/send` & `POST /api/history/sync` — Normalized broadcast/DM history with smart multi-radio combining, `replyId` quotes, self-reply protection, and Store-and-Forward (`CLIENT_HISTORY`) multi-session history sync.
* `GET /api/radio-config`, `POST /api/radio-config`, `POST /api/channels/save`, `POST /api/node-admin` — Full 8+13+17 Meshtastic config & admin parity.
* `GET /api/v1/connectedness` — 5-pillar Mesh Connectedness score breakdown (`0–100`), KING count, and link tallies.
* `GET /api/trace-history` & `POST /api/trace-history/clear` — Historical Auto-Trace sweeps and confirmed single-trace log.
* `GET /api/relay-planner` & `POST /api/relay-planner/audit` — Optimal KING Site ranking and custom coordinate mast-height audit.
* `GET /api/update-status` & `POST /api/apply-update` — Monotonic-TTL release check and 1-click self-update trigger.

---

## 🧪 Automated Verification & GitHub Wiki Sync

* **Regression Suite (`R1–R15`):** Automated Python `unittest` and Node.js `--test` suites in `tests/` verify BLE discovery/switcher state machines, smart multi-radio chat combining, Store-and-Forward sync, power telemetry math, HTTP/WebView security hardening, and wiki sync integrity.
* **Automated Wiki Sync:** Repo-tracked wiki sources live under `wiki/` and are kept in sync with `VERSION` and `README.md` via `scripts/sync_wiki.py` (invoked by `scripts/git-hooks/pre-commit`, `scripts/tag_release.ps1`, and `.github/workflows/wiki-sync.yml` on `main` pushes and `v*` tags).

---

## 📂 Diagnostic Logs

* **Android:** Open **`☰` → Radio Switcher** to inspect the live on-device bridge & traceroute event log (or run `adb logcat -s MeshTcp4403 MeshSweep Capacitor`).
* **Windows Host BLE Daemon:** `data/ui/host_ble_daemon.log` & `data/ui/host_ble_daemon.log.err`.
* **Docker Containers (Desktop / Raspberry Pi):**
  ```bash
  docker logs --tail 60 meshmaps-ui
  docker logs --tail 60 meshmaps-rf
  docker logs --tail 60 meshmaps-bridge
  ```
