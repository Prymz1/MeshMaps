# MeshMaps — Off-Grid LoRa Mesh & 906.875 MHz RF Mapper

MeshMaps is an offline-capable all-in-one topology mapper, **906.875 MHz 3D Terrain RF & Fresnel coverage engine**, **multi-radio switcher** (Bluetooth LE, USB Serial, and Wi-Fi/TCP), **Optimal KING Relay Site Planner**, and embedded **Meshtastic Web Client** for **Meshtastic** networks.

📖 **Full Documentation:** **[MeshMaps Wiki](https://github.com/Prymz1/MeshMaps/wiki)** · 📦 **Latest Downloads:** **[GitHub Releases (`v3.8.0`)](https://github.com/Prymz1/MeshMaps/releases/latest)**

[![License: UFL-3.8 Noncommercial](https://img.shields.io/badge/license-UFL--3.8%20Noncommercial-blue)](LICENSE) [![Scope: UFL-N-1a](https://img.shields.io/badge/scope-UFL--N--1a-informational)](LICENSE) [![SPDX: LicenseRef-UFL-3.8-N](https://img.shields.io/badge/SPDX-LicenseRef--UFL--3.8--N-lightgrey)](LICENSE)

---

## Choose Your Edition (Pull Only What You Need)

Each platform is packaged independently so you never have to download binaries or containers for platforms you don't use:

| Platform | Download / Install Method | Footprint | Radio Transports |
| :--- | :--- | :--- | :--- |
| **📱 Android Standalone (`.apk`)**<br>*(Phones, Tablets & Foldables)* | Direct download from **[GitHub Releases](https://github.com/Prymz1/MeshMaps/releases/latest/download/MeshMaps-Android.apk)** — no PC, Docker, or Git clone needed | **`15.3 MB`** signed `.apk` | Bluetooth LE (BLE) & Wi-Fi/TCP |
| **🍓 Raspberry Pi & Docker (`ghcr.io`)**<br>*(`linux/arm64` & `linux/amd64`, CasaOS, Portainer)* | Single [`docker-compose.ghcr.yml`](docker-compose.ghcr.yml) — pulls prebuilt multi-arch images with no repo clone or Android files | **`~2 KB`** compose + GHCR layers | USB Serial & Wi-Fi/TCP |
| **🖥️ Windows / Linux / macOS Desktop**<br>*(Local Host BLE + Docker Stack)* | `git clone` or **Download ZIP** + `Start-MeshMaps.bat` / `start-meshmaps.sh` *(zero `.apk` binaries in Git)* | Source repo only | Bluetooth LE (Windows), USB Serial & Wi-Fi/TCP |

---

## Highlights (`v3.8.0`)

* **906.875 MHz 3D Terrain RF & Single-Node Viewshed:** Solves 2-edge Deygout knife-edge diffraction and Fresnel clearance over Terrarium DEM elevation tiles in both flat **2D** and **3D Terrain**, with 1-tap single-node **`📡 Viewshed`** isolation on any node card.
* **Auto-Trace Sweeps, Hop Timeline & Node Spiderweb:** Spaces `TRACEROUTE_APP` probes automatically (`34s` firmware-safe cooldown — including screen-off background sweeps on Android), crowns **👑 KING** backbone relays, and visualizes routes in an interactive **Traceroute Hop Timeline** (`Fit | 2× | 4× | Spaced`) and **Node Connectedness Spiderweb**.
* **5-Pillar Mesh Connectedness & Optimal KING Site Planner:** Grades live mesh resilience (`0–100`), simulates **Single-Point-of-Failure (SPOF)** tower drops, and ranks the top `#1–#5` candidate relay coordinates and mast heights (`3m–30m`).
* **Node Power, Solar & Custom `mAh` Estimator:** Tracks battery voltage/percentage curves, supports toggling solar charging, and lets you set a **custom battery pack capacity (`100`–`500,000 mAh`)** or quick preset per node (`<N>mAh ✎`).
* **Unified 3-in-1 Workspace:** Switch seamlessly between the **Live Mesh Map**, **Radio Switcher**, and embedded **Meshtastic Web** (`@meshtastic/web` — channels, DMs, node config) from the top-right **`☰`** menu without dropping your radio link.
* **True Off-Grid Operation:** Supports on-device **`⛰ Cache ~35km DEM`**, local `.pmtiles` regional vector basemap imports, and Car / Bike / Foot turn-by-turn routing.

---

## Quick Start by Platform

### 📱 Option A: Android Standalone Offline App (`.apk`)

Run the entire 906.875 MHz RF Web Worker, BLE/TCP radio bridge, screen-off Auto-Trace foreground service, offline tile cache, and embedded `@meshtastic/web` client natively on Android 7.0+ (optimized for standard phones, tablets, foldables, and Android OS split-screen):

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
* **Messaging & Radio Settings:** Open **`☰` → Meshtastic Web** to send/read broadcast & direct messages, view node hardware telemetry, and configure LoRa channels/modules.

---

## Custom Ports, Offline `.pmtiles` & Building Android from Source

### Changing Default Desktop Ports
Copy `.env.example` to `.env` to override any local port before running `Start-MeshMaps.bat`:

| Service | `.env` Variable | Default Port | Local URL |
| :--- | :--- | :--- | :--- |
| **MeshMaps Main UI** | `MESHMAPS_PORT` | `8513` | `http://127.0.0.1:8513` |
| **Embedded Meshtastic Web** | `MESHTASTIC_WEB_PORT` | `8450` | `http://127.0.0.1:8450` |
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
├── ui/                       # Shared MapLibre 3D RF map, Timeline/Spiderweb & workspace shell
├── meshtastic-web/           # Patched @meshtastic/web bridge & auto-connect script
├── nginx/                    # Reverse proxy & local elevation tile cache config
├── mobile/                   # Standalone Offline Android app (Capacitor + BLE + RF Web Worker)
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
