# 📡 MeshMaps Wiki (`v3.9.5`)

Welcome to the official **MeshMaps** documentation! MeshMaps is an offline-capable Meshtastic LoRa topology mapper, live traceroute & spiderweb analyzer, **906.875 MHz 3D Terrain RF engine**, **Optimal KING Relay Site Planner**, and native **Tactical Client & Chat** available across **Android (Standalone `.apk`)**, **Raspberry Pi (`arm64`)**, and **Windows / Linux / macOS Desktop**.

---

## 🚀 Quick Navigation

* **[[Installation & Quick Start]]** — Independent setup for **Android Standalone (`.apk`)**, **Raspberry Pi / CasaOS / Portainer (`ghcr.io`)**, **1-Click Windows (`Start-MeshMaps.bat`)**, and **Linux/macOS** (pull only the platform you need).
* **[[Android Standalone App]]** — On-device 906.875 MHz RF Web Worker, BLE & TCP radio manager, screen-off 34s Auto-Trace foreground service, foldable & split-screen UX, and offline DEM/`.pmtiles` caching.
* **[[Radio Connection & Switcher]]** — Connecting Meshtastic nodes over Bluetooth LE (BLE), USB Serial, or Wi-Fi/TCP, multi-host BLE discovery & sticky disconnect, live multi-radio hot-swapping, and optional local `:4403` TCP relay.
* **[[Tactical Client & Chat]]** — Native offline channels & DMs, **smart multi-radio chat combining**, Store-and-Forward **`Sync History`**, quote-jump replies, Bell radial quick-chat, 5-section **Node Details** modal, and full Meshtastic config/admin parity (**8** Radio + **13** Module + **17** Admin actions).
* **[[Auto-Trace & Mesh Connectedness]]** — Running 34s firmware-safe sweeps, **Past Node Tracing `All(x)` sweeps timeline** & **`Plot Last Sweep`**, **Node Connectedness Spiderweb**, **`Solar` ↔ `Battery` chart mode**, timeframe-invariant **`mAh`** runtime scaling, and SPOF tower-drop simulation.
* **[[RF Engine & Optimal KING Site Planner]]** — **Dark Tactical** default 3D map, **smooth iso-dBm RF contours**, **dynamic live-horizon RF auto-updates**, single-node **`📡 Viewshed`** mode, Fresnel cross-sections, mast height optimization (`3m`–`30m`), and Click-to-Audit pins.
* **[[Offline Maps & Routing]]** — Regional Protomaps `.pmtiles` basemaps, Terrarium DEM elevation caching (`~35km` 1-tap cache on Android), global **`Mi` / `Km`** unit toggle + dynamic `ScaleControl`, and Car / Bike / Foot turn-by-turn routing.
* **[[Architecture & Ports]]** — Streamlined 3-container Desktop/Pi layout, Android standalone runtime architecture, API endpoints, security hardening, and diagnostic logs.
* **[[Community & Support]]** — Discussions board, bug report checklist, and troubleshooting guides.

---

## ✨ Core Capabilities at a Glance

| Module | What It Does |
| :--- | :--- |
| **3 Independent Editions** | Run natively on **Android** ([`MeshMaps-Android.apk`](https://github.com/Prymz1/MeshMaps/releases/latest/download/MeshMaps-Android.apk)), deploy prebuilt **`arm64`/`amd64` GHCR containers** on Raspberry Pi / CasaOS, or run the **1-Click Windows / Linux Desktop** stack — with zero cross-platform bloat. |
| **Multi-Host BLE & Sticky Disconnect** | Windows `pywinrt` cached GATT UUID enrichment for weak roof ads, Linux BlueZ `SIGTERM` cleanup & D-Bus orphan release, Android `SCAN_MODE_LOW_LATENCY` with `<1s` switch cancellation & `NEARBY` / `OFFLINE` / `OS LINK` badges, and persistent `mode: "disconnected"` when sharing radios across hosts. |
| **Native Tactical Client & Smart Chat Sync** | Replaces `:8450` `@meshtastic/web` with an offline native client featuring **smart multi-radio chat combining**, **Store-and-Forward `Sync History`**, quote-jump replies, Bell radial quick-chat, a 5-section **Node Details** modal, and full **8 Radio + 13 Module + 17 Admin** config parity. |
| **Live Topology & 👑 KING Relays** | Maps verified multi-hop traceroutes alongside Dijkstra RF-weighted assumed paths, crowns high-centrality **KING** backbone relays, and surfaces a clickable top-left node status bar dropdown. |
| **Traceroute Timeline & Spiderweb** | Collision-free **Hop Timeline** (`Fit`, `2×`, `4×`, `Spaced`) with **`All(x)` sweeps** & **`Plot Last Sweep`**, interactive **Node Connectedness Spiderweb**, **5-Axis Radar**, and 1-tap CSV export/share. |
| **906.875 MHz 3D RF & Dynamic Horizon** | Opens on **Dark Tactical** with 3D buildings/terrain, renders **smooth iso-dBm contours**, dynamically updates RF coverage when the Nodes live time horizon (`1hr`…`all cached`, default `2hrs Optimal`) changes, and supports 1-tap **`📡 Viewshed`** isolation. |
| **Global `Mi` / `Km` & Power Estimator** | Single dynamic `ScaleControl` + global **`Mi` / `Km`** toggle across Map, Traces, Relay Planner, Mobile UX, and Tactical Client, **`Solar` ↔ `Battery`** immediate color parity (`#38bdf8`), `extPower` unlatching, and timeframe-invariant **`<N>mAh ✎`** scaling (`100`–`500,000 mAh`). |
| **Optimal KING Site Planner** | Evaluates terrain ridges, historical sweeps, live-horizon nodes, and RF deadspots to rank the top `#1–#5` relay coordinates and optimal mast heights (`3m–30m`). |

---

<!-- AUTO-RELEASE-HIGHLIGHTS:START -->
## ✨ Release Highlights (`v3.9.5` & Recent)

### Highlights (`v3.9.5`)
* **Cross-Platform `LoRa Region = UNSET` Detection, 1-Tap Recovery & Clear NAK Reasons:** Preserves proto3 zero defaults in `/api/status` (`lora_region`, `lora_tx_enabled`, `lora_region_unset`), `/api/radio-config`, and Android protobuf decoding, surfaces 1-tap **`Set US (902–928 MHz)`** recovery banners across Desktop, Raspberry Pi, and Android Mobile Radio Switchers + Tactical Client & Chat, and replaces generic failure labels with explicit NAK reasons (`LoRa Region UNSET (RF off)`, `No mesh ACK`, `PKI failed`, etc.).
* **Smooth Cross-Platform BLE PIN Pairing UX:** Extends the Android BLE bonding/notification timeout to `65s` during interactive PIN entry with automatic post-bond GATT recovery, inline notice banners & Bluetooth Settings shortcut, and extends Linux BlueZ `Device1.Pair()` outer timeout to `50s` so PIN prompts never expire prematurely during discovery.

### Previous Highlights (`v3.9.4`)
* **Security-Hardened In-App GitHub Releases Self-Updater (Android `.apk`):** Enables 1-tap phone updates directly from GitHub Releases (startup check + **`☰` → Check Update**, silent when off-grid) with strict HTTPS host/redirect allowlisting, dual-source SHA-256 verification (`update-manifest.json` / `SHA256SUMS.txt` + GitHub asset digest), private-cache `FileProvider` staging, `PackageManager` anti-downgrade & X.509 signing-certificate pinning, and TOCTOU-safe re-hashing on Android 8+ install-permission resume.
* **Dual-Channel Signed Android Release CI (`v*` Stable & `rolling-main` Preview):** Upgrades `.github/workflows/android-release.yml` to publish production-signed APKs, `update-manifest.json`, and `SHA256SUMS.txt` on both tagged stable releases and `main` branch app/UI updates (`rolling-main` pre-release).

### Previous Highlights (`v3.9.3`)
* **Broadcast vs. Direct Message ACK States & Failed Message Retry:** Distinguishes channel broadcast `✓ Acknowledged` from Direct Message `✓ Acked by mesh · not recipient` (`mesh_ack` relay acknowledgment) vs. `✓✓ Acked` (direct recipient acknowledgment) and `✕ Failed` (`nak`), with inline `↻ Retry` replacing failed outgoing bubbles in-place across Web/Bridge and Standalone Android.
* **Unicast-Only Store & Forward (`CLIENT_HISTORY`) Hardening:** Disables unsolicited post-connect `STORE_FORWARD_APP` RF transmissions and restricts `Sync History` RF requests strictly to discovered unicast S&F router nodes—eliminating public Channel `0` (`^all`) history-request broadcasts while still merging local multi-radio chat caches offline.
* **Out-of-the-Box Raspberry Pi & Linux BlueZ BLE:** Enables `/var/run/dbus` and `NET_ADMIN`/`NET_RAW` by default in `docker-compose.ghcr.yml`, surfaces explicit missing-D-Bus diagnostics, extends Linux BlueZ GATT connect timeout to `18s`, and falls back to paired/bonded `org.bluez.Device1` entries when an advertisement window is missed.

### Previous Highlights (`v3.9.2`)
* **Multi-Host BLE Discovery, Weak Roof Link & Radio Switcher Hardening:** Added Linux `SIGTERM` clean shutdown + BlueZ D-Bus orphan detection/release, `pywinrt` cached GATT UUID enrichment for weak roof advertisements, Random Static MAC address-type hints & Meshtastic-only GATT discovery, fast off-air fail-out (eliminating 122s hardware-lock scan stalls), Nginx non-idempotent POST replay removal, and Android `SCAN_MODE_LOW_LATENCY` scanning with 15s scan-assisted retry, `<1s` connect cancellation, and `OFFLINE` / `NEARBY` / `OS LINK` badges.
* **Smart Multi-Radio Chat Combining & Store-and-Forward Sync History:** Combines broadcast chat logs automatically across connected and cached radios sharing compatible channel & LoRa configs (while keeping incompatible channels and foreign DMs isolated with per-radio provenance badges), upgrades `Sync History` to send valid non-zero packet IDs, preserve active BLE drain windows during background NodeDB refreshes, capture initial USB/TCP queues, decode/report `StoreAndForward` router status, and retain unified history across Android radio switches.
* **Cross-Platform Solar → Battery Chart Colors & `extPower` Unlatching:** Toggling **Solar → Battery** now updates power graph colors to blue (`#38bdf8`) immediately across Map Node cards, `#mmPowerModal`, and Tactical Client Node Details even on actively charging/external-power nodes, while unlatching sticky `extPower` / `solarV` flags when battery-only telemetry arrives.

### Previous Highlights (`v3.9.1` & `v3.9.0`)
* **Node Power Tab mAh Runtime Scaling & Timeframe-Invariant Reserve:** Battery life (`Reserve` and `+6h` discharge projection) separates radio average current draw from user-configured battery pack capacity (`remMah / effDrawMa`), so editing mAh scales runtime cleanly across both the Node popup card and `#mmPowerModal` (with live `Stored: X / Y mAh` readout), and switching chart zoom horizons (`6hrs`, `12hrs`, `24hrs`, `1 week`, `All time`) never shifts estimated hours left.
* **Self-Updater & Startup Polish:** Removed hardcoded container service names from `scripts/self_update.ps1` / `scripts/self_update.sh` (`--remove-orphans`), added monotonic TTL expiration (`6h` online / `5m` offline) in `bridge/updater.py`, and hardened TCP target validation in `bridge/meshweb_hub.py`.
* **Native Tactical Client & Full Meshtastic Config Parity:** Replaces the legacy embedded `@meshtastic/web` proxy (`:8450`) with a unified, offline-native Tactical Client & Chat (`mobile-chat.html`) featuring all **8 Radio Config** sections, **User/Owner** config, **13 Module Config** sections, `SESSIONKEY_CONFIG` passkey & key preservation, and **17 `AdminMessage` actions** across Web/Bridge and standalone Android BLE/TCP (while preserving the opt-in `127.0.0.1:4403` TCP relay server for external apps).
* **Replies, Bell Radial Quick-Chat & Click-to-View Node Details:** Quote-jump chat replies (`reply_id` with self-reply blocking), a radial Bell quick-chat launcher (with default Star slot, `<260ms` single-click auto-print, and `{{total_nodes}}` template substitution), and a 5-section **Node Details** modal (Identity/PKI, RF/Neighbors/Traces, GPS/Distance/Bearing, Battery/Power sparkline & Environment telemetry, and Timestamps/State) with decimal `hrs ago` formatting (`1.25 hrs ago`).
* **Dark Tactical Basemap, Smooth Iso-dBm Contours & Global `Mi`/`Km` Units:** Opens on **Dark Tactical (`ofm:dark`)** with 3D terrain & buildings, renders smooth cartographic iso-dBm RF contours, provides a single dynamic `ScaleControl` + global **`Mi` / `Km`** toggle across Map, Past Node Tracing, Relay Planner, Mobile/Foldable UX, and Tactical Client, and includes a clickable top-left node status pill dropdown.
* **Dynamic Live-Horizon RF Calculation & Past Node Tracing Sweeps:** RF coverage and Optimal KING Relay Site Planner live-node counts dynamically track the Nodes tab live time horizon (`1hr` … `all cached`, default `2hrs Optimal`) and auto-recompute immediately on horizon changes; Past Node Tracing adds an **`All(x)` sweeps timeline** and Auto-Trace **`Plot Last Sweep`**.
* **906.875 MHz 3D Terrain RF, Viewshed & Optimal KING Site Planner:** Solves 2-edge Deygout knife-edge diffraction and Fresnel clearance over Terrarium DEM elevation tiles in both **2D** and **3D Terrain**, grades 5-pillar mesh resilience (`0–100`), simulates **SPOF** drops, and ranks top `#1–#5` relay candidates (`3m–30m` mast heights).
* **Reliable Mobile Chat Sync & Security Hardening:** Multi-wave S&F history drains, per-radio cache isolation, `Sec-Fetch-Site` cross-site & simple-POST guards, private-key redaction (`hasPrivateKey`), SSRF/self-loop target validation on TCP connect, and WebView hardening.
* **True Off-Grid Operation:** Supports on-device **`⛰ Cache ~35km DEM`**, local `.pmtiles` regional vector basemap imports, and Car / Bike / Foot turn-by-turn routing.
<!-- AUTO-RELEASE-HIGHLIGHTS:END -->

---

## ⚡ Fast Start by Platform

* **📱 Android (Phones, Tablets & Foldables):** Download **[`MeshMaps-Android.apk`](https://github.com/Prymz1/MeshMaps/releases/latest/download/MeshMaps-Android.apk)** from [GitHub Releases](https://github.com/Prymz1/MeshMaps/releases/latest) and install directly.
* **🍓 Raspberry Pi / Docker (`ghcr.io`):**
  ```bash
  curl -fsSL https://raw.githubusercontent.com/Prymz1/MeshMaps/main/docker-compose.ghcr.yml -o docker-compose.yml
  docker compose up -d
  ```
* **🪟 Windows Desktop (1-Click):**
  ```powershell
  git clone https://github.com/Prymz1/MeshMaps.git
  cd MeshMaps
  .\Start-MeshMaps.bat
  ```
