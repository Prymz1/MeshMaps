# MeshMaps — Off-Grid LoRa Mesh & 906.875 MHz RF Mapper

MeshMaps is an offline-capable all-in-one topology mapper, **906.875 MHz 3D Terrain RF & Fresnel coverage engine**, **multi-radio switcher** (Bluetooth LE, USB Serial, and Wi-Fi/TCP), **Optimal KING Relay Site Planner**, and native **Tactical Client & Chat** for **Meshtastic** networks.

📖 **Full Documentation:** **[MeshMaps Wiki](https://github.com/Prymz1/MeshMaps/wiki)** · 📦 **Latest Downloads:** **[GitHub Releases (`v3.9.5`)](https://github.com/Prymz1/MeshMaps/releases/latest)**

[![License: UFL-3.8 Noncommercial](https://img.shields.io/badge/license-UFL--3.8%20Noncommercial-blue)](LICENSE) [![Scope: UFL-N-1a](https://img.shields.io/badge/scope-UFL--N--1a-informational)](LICENSE) [![SPDX: LicenseRef-UFL-3.8-N](https://img.shields.io/badge/SPDX-LicenseRef--UFL--3.8--N-lightgrey)](LICENSE)

---

## Choose Your Edition (Pull Only What You Need)

Each platform is packaged independently so you never have to download binaries or containers for platforms you don't use:

| Platform | Download / Install Method | Footprint | Radio Transports |
| :--- | :--- | :--- | :--- |
| **📱 Android Standalone (`.apk`)**<br>*(Phones, Tablets & Foldables)* | Direct download from **[GitHub Releases](https://github.com/Prymz1/MeshMaps/releases/latest/download/MeshMaps-Android.apk)** — no PC, Docker, or Git clone needed | **Compact signed `.apk`** | Bluetooth LE (BLE), Wi-Fi/TCP & opt-in `127.0.0.1:4403` TCP relay |
| **🍓 Raspberry Pi & Docker (`ghcr.io`)**<br>*(`linux/arm64` & `linux/amd64`, CasaOS, Portainer)* | Single [`docker-compose.ghcr.yml`](docker-compose.ghcr.yml) — pulls prebuilt multi-arch images with no repo clone or Android files | **`~2 KB`** compose + GHCR layers | Linux BlueZ BLE, USB Serial & Wi-Fi/TCP |
| **🖥️ Windows / Linux / macOS Desktop**<br>*(Local Host BLE + Docker Stack)* | `git clone` or **Download ZIP** + `Start-MeshMaps.bat` / `start-meshmaps.sh` *(zero `.apk` binaries in Git)* | Source repo only | Bluetooth LE (Windows), USB Serial & Wi-Fi/TCP |

---

## Highlights (`v3.9.5`)

* **Cross-Platform `LoRa Region = UNSET` Detection, 1-Tap Recovery & Clear NAK Reasons:** Preserves proto3 zero defaults in `/api/status` (`lora_region`, `lora_tx_enabled`, `lora_region_unset`), `/api/radio-config`, and Android protobuf decoding, surfaces 1-tap **`Set US (902–928 MHz)`** recovery banners across Desktop, Raspberry Pi, and Android Mobile Radio Switchers + Tactical Client & Chat, and replaces generic failure labels with explicit NAK reasons (`LoRa Region UNSET (RF off)`, `No mesh ACK`, `PKI failed`, etc.).
* **Smooth Cross-Platform BLE PIN Pairing UX:** Extends the Android BLE bonding/notification timeout to `65s` during interactive PIN entry with automatic post-bond GATT recovery, inline notice banners & Bluetooth Settings shortcut, and extends Linux BlueZ `Device1.Pair()` outer timeout to `50s` so PIN prompts never expire prematurely during discovery.

## Previous Highlights (`v3.9.4`)

* **Security-Hardened In-App GitHub Releases Self-Updater (Android `.apk`):** Enables 1-tap phone updates directly from GitHub Releases (startup check + **`☰` → Check Update**, silent when off-grid) with strict HTTPS host/redirect allowlisting, dual-source SHA-256 verification (`update-manifest.json` / `SHA256SUMS.txt` + GitHub asset digest), private-cache `FileProvider` staging, `PackageManager` anti-downgrade & X.509 signing-certificate pinning, and TOCTOU-safe re-hashing on Android 8+ install-permission resume.
* **Dual-Channel Signed Android Release CI (`v*` Stable & `rolling-main` Preview):** Upgrades `.github/workflows/android-release.yml` to publish production-signed APKs, `update-manifest.json`, and `SHA256SUMS.txt` on both tagged stable releases and `main` branch app/UI updates (`rolling-main` pre-release).

## Previous Highlights (`v3.9.3`)

* **Broadcast vs. Direct Message ACK States & Failed Message Retry:** Distinguishes channel broadcast `✓ Acknowledged` from Direct Message `✓ Acked by mesh · not recipient` (`mesh_ack` relay acknowledgment) vs. `✓✓ Acked` (direct recipient acknowledgment) and `✕ Failed` (`nak`), with inline `↻ Retry` replacing failed outgoing bubbles in-place across Web/Bridge and Standalone Android.
* **Unicast-Only Store & Forward (`CLIENT_HISTORY`) Hardening:** Disables unsolicited post-connect `STORE_FORWARD_APP` RF transmissions and restricts `Sync History` RF requests strictly to discovered unicast S&F router nodes—eliminating public Channel `0` (`^all`) history-request broadcasts while still merging local multi-radio chat caches offline.
* **Out-of-the-Box Raspberry Pi & Linux BlueZ BLE:** Enables `/var/run/dbus` and `NET_ADMIN`/`NET_RAW` by default in `docker-compose.ghcr.yml`, surfaces explicit missing-D-Bus diagnostics, extends Linux BlueZ GATT connect timeout to `18s`, and falls back to paired/bonded `org.bluez.Device1` entries when an advertisement window is missed.

## Previous Highlights (`v3.9.2`)

* **Multi-Host BLE Discovery, Weak Roof Link & Radio Switcher Hardening:** Added Linux `SIGTERM` clean shutdown + BlueZ D-Bus orphan detection/release, `pywinrt` cached GATT UUID enrichment for weak roof advertisements, Random Static MAC address-type hints & Meshtastic-only GATT discovery, fast off-air fail-out (eliminating 122s hardware-lock scan stalls), Nginx non-idempotent POST replay removal, and Android `SCAN_MODE_LOW_LATENCY` scanning with 15s scan-assisted retry, `<1s` connect cancellation, and `OFFLINE` / `NEARBY` / `OS LINK` badges.
* **Smart Multi-Radio Chat Combining & Store-and-Forward Sync History:** Combines broadcast chat logs automatically across connected and cached radios sharing compatible channel & LoRa configs (while keeping incompatible channels and foreign DMs isolated with per-radio provenance badges), upgrades `Sync History` to send valid non-zero packet IDs, preserve active BLE drain windows during background NodeDB refreshes, capture initial USB/TCP queues, decode/report `StoreAndForward` router status, and retain unified history across Android radio switches.
* **Cross-Platform Solar → Battery Chart Colors & `extPower` Unlatching:** Toggling **Solar → Battery** now updates power graph colors to blue (`#38bdf8`) immediately across Map Node cards, `#mmPowerModal`, and Tactical Client Node Details even on actively charging/external-power nodes, while unlatching sticky `extPower` / `solarV` flags when battery-only telemetry arrives.

## Previous Highlights (`v3.9.1` & `v3.9.0`)

* **Node Power Tab mAh Runtime Scaling & Timeframe-Invariant Reserve:** Battery life (`Reserve` and `+6h` discharge projection) separates radio average current draw from user-configured battery pack capacity (`remMah / effDrawMa`), so editing mAh scales runtime cleanly across both the Node popup card and `#mmPowerModal` (with live `Stored: X / Y mAh` readout), and switching chart zoom horizons (`6hrs`, `12hrs`, `24hrs`, `1 week`, `All time`) never shifts estimated hours left.
* **Self-Updater & Startup Polish:** Removed hardcoded container service names from `scripts/self_update.ps1` / `scripts/self_update.sh` (`--remove-orphans`), added monotonic TTL expiration (`6h` online / `5m` offline) in `bridge/updater.py`, and hardened TCP target validation in `bridge/meshweb_hub.py`.

* **Native Tactical Client & Full Meshtastic Config Parity:** Replaces the legacy embedded `@meshtastic/web` proxy (`:8450`) with a unified, offline-native Tactical Client & Chat (`mobile-chat.html`) featuring all **8 Radio Config** sections, **User/Owner** config, **13 Module Config** sections, `SESSIONKEY_CONFIG` passkey & key preservation, and **17 `AdminMessage` actions** across Web/Bridge and standalone Android BLE/TCP (while preserving the opt-in `127.0.0.1:4403` TCP relay server for external apps).
* **Replies, Bell Radial Quick-Chat & Click-to-View Node Details:** Quote-jump chat replies (`reply_id` with self-reply blocking), a radial Bell quick-chat launcher (with default Star slot, `<260ms` single-click auto-print, and `{{total_nodes}}` template substitution), and a 5-section **Node Details** modal (Identity/PKI, RF/Neighbors/Traces, GPS/Distance/Bearing, Battery/Power sparkline & Environment telemetry, and Timestamps/State) with decimal `hrs ago` formatting (`1.25 hrs ago`).
* **Dark Tactical Basemap, Smooth Iso-dBm Contours & Global `Mi`/`Km` Units:** Opens on **Dark Tactical (`ofm:dark`)** with 3D terrain & buildings, renders smooth cartographic iso-dBm RF contours, provides a single dynamic `ScaleControl` + global **`Mi` / `Km`** toggle across Map, Past Node Tracing, Relay Planner, Mobile/Foldable UX, and Tactical Client, and includes a clickable top-left node status pill dropdown.
* **Dynamic Live-Horizon RF Calculation & Past Node Tracing Sweeps:** RF coverage and Optimal KING Relay Site Planner live-node counts dynamically track the Nodes tab live time horizon (`1hr` … `all cached`, default `2hrs Optimal`) and auto-recompute immediately on horizon changes; Past Node Tracing adds an **`All(x)` sweeps timeline** and Auto-Trace **`Plot Last Sweep`**.
* **906.875 MHz 3D Terrain RF, Viewshed & Optimal KING Site Planner:** Solves 2-edge Deygout knife-edge diffraction and Fresnel clearance over Terrarium DEM elevation tiles in both **2D** and **3D Terrain**, grades 5-pillar mesh resilience (`0–100`), simulates **SPOF** drops, and ranks top `#1–#5` relay candidates (`3m–30m` mast heights).
* **Reliable Mobile Chat Sync & Security Hardening:** Multi-wave S&F history drains, per-radio cache isolation, `Sec-Fetch-Site` cross-site & simple-POST guards, private-key redaction (`hasPrivateKey`), SSRF/self-loop target validation on TCP connect, and WebView hardening.
* **True Off-Grid Operation:** Supports on-device **`⛰ Cache ~35km DEM`**, local `.pmtiles` regional vector basemap imports, and Car / Bike / Foot turn-by-turn routing.

---

## Quick Start by Platform

### 📱 Option A: Android Standalone Offline App (`.apk`)

Run the entire 906.875 MHz RF Web Worker, BLE/TCP radio bridge, screen-off Auto-Trace foreground service, offline tile cache, and Tactical Client & Chat natively on Android 7.0+ (optimized for standard phones, tablets, foldables, and Android OS split-screen):

1. Download **[`MeshMaps-Android.apk`](https://github.com/Prymz1/MeshMaps/releases/latest/download/MeshMaps-Android.apk)** from **[GitHub Releases](https://github.com/Prymz1/MeshMaps/releases/latest)**.
2. Open **`MeshMaps-Android.apk`** on your device to install, launch **MeshMaps**, and grant **Nearby Devices (Bluetooth)**, **Location**, and **Notifications** when prompted.
3. Tap **`☰`** (top-right) → **Radio Switcher** → **Scan BLE Radios** (wake your radio's screen and disconnect other apps holding GATT) or add a **Wi-Fi / TCP** node.
4. *(Optional Off-Grid Prep):* Open the **🗺️ Layers** tab → **Offline Maps & DEM Cache** → tap **`⛰ Cache ~35km DEM`** and/or **`📥 Import .pmtiles`** before heading off-grid.

---

### 🍓 Option B: Raspberry Pi / CasaOS / Portainer / Unraid (`ghcr.io` — No Clone Needed)

Prebuilt multi-arch images (`linux/arm64` for Raspberry Pi 4/5 and `linux/amd64` for x86 servers) are published to GitHub Container Registry:

```bash
curl -fsSL https://raw.githubusercontent.com/Prymz1/MeshMaps/main/docker-compose.ghcr.yml -o docker-compose.yml
docker compose up -d
```

* **Portainer / CasaOS / Unraid:** Paste [`docker-compose.ghcr.yml`](docker-compose.ghcr.yml) into a new Stack, deploy, and open **`http://<HOST_IP>:8513`**.
* **Radio Support:** **Wi-Fi / TCP (`:4403`)** works out of the box; for **Linux / Raspberry Pi USB Serial**, uncomment `devices:` (`/dev/ttyACM0` or `/dev/ttyUSB0`) in `docker-compose.ghcr.yml`.

---

### 🪟 Option C: Windows Desktop (1-Click Setup with Native Host BLE)

1. Install **[Docker Desktop](https://www.docker.com/products/docker-desktop/)** and wait until the bottom-left status bar says **Engine running**.
   * *Note: Python is handled automatically — `Start-MeshMaps.bat` sets up a local `.venv` and launches the Windows Bluetooth/USB host bridge in the background.*
2. Download the repository (**Code → Download ZIP**, or clone via PowerShell):
   ```powershell
   git clone https://github.com/Prymz1/MeshMaps.git
   cd MeshMaps
   ```
3. Double-click **`Start-MeshMaps.bat`**.
   * First launch takes 1–3 minutes to build containers; **MeshMaps opens automatically in your browser** (`http://127.0.0.1:8513`).
4. **To stop MeshMaps later:** Double-click **`Stop-MeshMaps.bat`**.

---

### 🐧 Option D: Linux & macOS Desktop (Build from Source)

```bash
git clone https://github.com/Prymz1/MeshMaps.git
cd MeshMaps
chmod +x start-meshmaps.sh
./start-meshmaps.sh
```

Then open **`http://127.0.0.1:8513`** in your browser.

---

## Connecting Your Meshtastic Radio

Open the top-right menu (**`☰`**) → **Radio Switcher**:

* **Bluetooth LE (Android & Windows):** Wake your radio's screen, ensure no other app holds an active BLE connection to it, and tap **Scan**. On Windows first-time pairing, click **`🔑 PIN`** and enter the 6-digit code shown on your radio's OLED screen.
* **USB Serial (Windows, Linux & Raspberry Pi):** Plug in a **data-capable USB cable**, click **Scan Radios**, and connect to `COMx` or `/dev/ttyACM0` / `/dev/ttyUSB0`.
* **Wi-Fi / TCP (All Platforms, LAN or Tailscale):** Enter your node's IP (e.g., `192.168.1.50` or `192.168.1.50:4403`), assign a label, and click **Connect TCP**.
* **Messaging & Radio Settings:** Open **`☰` → Tactical Client & Chat** to send/read broadcast & direct messages, view node hardware telemetry, and configure LoRa channels/modules.

---

## Custom Ports, Offline `.pmtiles` & Building Android from Source

### Changing Default Desktop Ports
Copy `.env.example` to `.env` to override any local port before running `Start-MeshMaps.bat`:

| Service | `.env` Variable | Default Port | Local URL |
| :--- | :--- | :--- | :--- |
| **MeshMaps Main UI** | `MESHMAPS_PORT` | `8513` | `http://127.0.0.1:8513` |
| **Windows Host BLE/USB Bridge** | `MESHMAPS_BRIDGE_PORT` | `8651` | Managed automatically |

### Offline Vector Basemaps (`.pmtiles`)
* **Android:** In **🗺️ Layers → Offline Maps & DEM Cache**, tap **`📥 Import .pmtiles`**, select your regional `.pmtiles` file, and pick `Offline PMTiles (<name>)` in the **Basemap** selector.
* **Desktop / Raspberry Pi:** Drop regional `.pmtiles` archive(s) into `data/pmtiles/` and launch with `docker compose --profile offline-tiles up -d --build`.

### Building the Standalone Android APK from Source
Requires **Node.js 20+**, **Python 3.10+**, **JDK 21**, and **Android SDK**:
```bash
cd mobile
npm ci
npm run apk:debug     # Debug APK -> mobile/android/app/build/outputs/apk/debug/
npm run apk:release   # R8-minified Release APK (set MESHMAPS_KEYSTORE_* env vars to sign)
```

---

## Project Layout

```text
MeshMaps/
├── LICENSE                   # Usufruct License v3.8 (Operational Scope: Noncommercial)
├── LICENSE.pdf               # Official read-only UFL-3.8 Noncommercial reference PDF
├── THIRD_PARTY_NOTICES.md    # Upstream open-source component attributions & licenses
├── Start-MeshMaps.bat        # 1-click Windows launcher (Host BLE + Docker stack)
├── Stop-MeshMaps.bat         # Cleanly stops Docker containers & Windows host bridge
├── start-meshmaps.sh         # Linux / macOS launcher
├── docker-compose.yml        # Local build stack definition
├── docker-compose.ghcr.yml   # Standalone prebuilt GHCR stack (Raspberry Pi / CasaOS / Portainer)
├── bridge/                   # BLE/USB/TCP radio switcher, PIN pairing & RAM cache
├── rf-engine/                # Desktop/Pi 906.875 MHz DEM terrain & Fresnel LOS solver
├── ui/                       # Shared MapLibre 3D RF map, Timeline/Spiderweb, tactical CSS/icons & workspace shell
├── nginx/                    # Reverse proxy, mobile-chat route & local elevation tile cache config
├── mobile/                   # Standalone Offline Android app (Capacitor + BLE/TCP + RF Web Worker + Tactical Client)
├── tests/                    # Automated Python unittest & Node.js verification suites
└── data/                     # Local runtime caches (git-ignored) & .pmtiles folder
```

---

## Troubleshooting

| Symptom | Fix |
| :--- | :--- |
| **Bluetooth radio not found during scan** | Wake the radio's screen, close/disconnect any other phone or browser app holding a BLE GATT connection to the node, and scan again. |
| **Windows BLE asks to re-pair** | Click **`🔑 PIN`** next to the node in Radio Switcher to renew the Windows Bluetooth bond and enter the 6-digit PIN. |
| **`Start-MeshMaps.bat` fails on `docker compose`** | Open **Docker Desktop**, wait until it says **Engine running**, and re-run `Start-MeshMaps.bat`. |
| **Stale UI in desktop browser after updating** | Press **`Ctrl + Shift + R`** to hard-refresh cached assets. |
| **Reset a radio's saved NodeDB cache** | Open **Radio Switcher** and click **Clear Cache** next to that radio. |

---

## License & Community Spins

* **Ruling License:** **`UFL 3.8, Operational Scope: Noncommercial (LicenseRef-UFL-3.8-N)`** · Repo tag: **`UFL-N-1a`**
* **License Files:** [`LICENSE`](LICENSE) · [`LICENSE.pdf`](LICENSE.pdf) · [Canonical UFL Specification](https://github.com/estejosh/UFL-Usufruct-License)

MeshMaps is built for the community under the **Usufruct License (UFL) v3.8** (`Noncommercial` scope):

* **Free Community Use:** Free at any scale for personal, hobbyist, amateur radio, SAR/emergency volunteer, and non-commercial community mesh use.
* **No Commercial Monetization (Sections 1A & 8):** No `Published Price` is offered for commercial use — commercial use, paid hosting, or bundling MeshMaps into commercial hardware or products is not licensed without a separate written agreement from [`@Prymz1`](https://github.com/Prymz1).
* **Community Spins & Forks (Section 2A):** Community members are welcome to create and share their own non-commercial spins and forks of MeshMaps for decentralized/P2P mesh networks under Section 2A, provided any distributed spin **(1)** prominently credits **MeshMaps (`https://github.com/Prymz1/MeshMaps`)** as its origin in its `README` or primary documentation and **(2)** keeps [`LICENSE`](LICENSE) (`UFL-3.8 Noncommercial`) and the canonical UFL notice intact.
* **Third-Party Open-Source Notices:** Upstream libraries and map/font assets remain under their own respective licenses — see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
