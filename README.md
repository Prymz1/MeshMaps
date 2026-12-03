# MeshMaps — Off-Grid LoRa Mesh & RF Coverage Mapper

MeshMaps is a local all-in-one dashboard for **Meshtastic** networks. It combines a terrain-aware **906.875 MHz RF Line-of-Sight (LOS) & Fresnel mapper**, a **Wi-Fi-safe multi-radio switcher** (Bluetooth LE, USB Serial, and Wi-Fi/TCP), and an embedded **Meshtastic Web Client** for messaging and node configuration.

---

## Highlights

* **Terrain-Aware RF & LOS Mapping:** Computes real-world line-of-sight and Fresnel zone clearance from elevation tiles, highlights **King** backbone relays, and simulates single-point-of-failure (SPOF) node drops.
* **5-Pillar Mesh Connectedness Score:** Combines terrain RF modeling with live multi-hop traceroutes into a live `0–100` network health score.
* **Unified 3-in-1 Workspace:** Toggle between the **Interactive Map**, **Radio Switcher**, and **Meshtastic Web** (messages, node list, channels, and radio settings) from the top-right `☰` menu without dropping your connection.
* **Wi-Fi Safe Bluetooth Bridge:** Eliminates background 2.4 GHz BLE scan interference, caches your NodeDB, channels, and chat history in RAM for fast reconnects, and includes built-in **`🔑 PIN`** pairing on Windows.
* **Offline-Ready:** Caches terrain DEM tiles locally and supports regional `.pmtiles` vector basemaps for off-grid use.

---

## Step 1: Choose Your Platform

MeshMaps runs across **Android (Standalone Offline APK)**, **Windows Desktop**, **Raspberry Pi (`arm64`)**, and **Linux / macOS**:

* **Android Phones, Tablets & Foldables:** No PC, server, or Docker needed — jump straight to **[Android Standalone App (`.apk`)](#android-standalone-offline-app-apk)** below.
* **Desktop & Raspberry Pi:** Install **[Docker Desktop](https://www.docker.com/products/docker-desktop/)** (Windows/macOS) or Docker Engine (Linux/Raspberry Pi) and wait until the engine is running.

> **Windows Users:** You do **not** need to install Python or Bluetooth libraries manually. `Start-MeshMaps.bat` automatically creates a local `.venv` and launches the Windows Bluetooth/USB bridge in the background.

---

## Step 2: Download & Start MeshMaps

### Android Standalone Offline App (`.apk`)

Run the full 906.875 MHz 3D Terrain RF solver, BLE & Wi-Fi/TCP multi-radio switcher, screen-off 34s Auto-Trace service, offline DEM & `.pmtiles` cache, and embedded `@meshtastic/web` client directly on your Android phone, tablet, or foldable:

1. **Download the latest standalone `.apk`** from **[GitHub Releases](https://github.com/Prymz1/MeshMaps/releases/latest)** (direct link: **[`MeshMaps-Android.apk`](https://github.com/Prymz1/MeshMaps/releases/latest/download/MeshMaps-Android.apk)**).
   * *Note: Compiled `.apk` binaries are published exclusively on GitHub Releases so `git clone` and `git pull` remain fast and lightweight.*
2. Open **`MeshMaps-Android.apk`** on your Android device to install, then launch **MeshMaps** and grant Bluetooth & Location/Notification permissions when prompted.
3. Tap **`☰`** (top-right) → **Radio Switcher** → **Scan BLE Radios** (or add a Wi-Fi/TCP node) to connect.
4. *(Optional — Build from source):* `cd mobile && npm ci && npm run apk:release`

---

### Windows (1-Click Setup — Easiest)

1. **Get the files:**
   * **No command line needed:** Click the green **Code** button on GitHub → **Download ZIP**, then extract the `MeshMaps` folder anywhere on your `C:` drive.
   * **Or clone with Git** in PowerShell:
     ```powershell
     git clone https://github.com/Prymz1/MeshMaps.git
     cd MeshMaps
     ```
2. Make sure **Docker Desktop** is open and running.
3. Double-click **`Start-MeshMaps.bat`** inside the `MeshMaps` folder.
   * *First launch takes 1–3 minutes* while Docker builds the local containers and sets up the Python bridge.
   * When everything is ready, **MeshMaps opens automatically in your browser**.
4. **To stop MeshMaps later:** Double-click **`Stop-MeshMaps.bat`** to cleanly shut down all containers and the background Windows bridge.

---

### Quick Deploy via Prebuilt `ghcr.io` Image (Docker / Portainer / CasaOS)

Prebuilt multi-arch images (`linux/amd64` and `linux/arm64` / Raspberry Pi) are published to GitHub Container Registry—no repo clone or local build required:

```bash
curl -fsSL https://raw.githubusercontent.com/Prymz1/MeshMaps/main/docker-compose.ghcr.yml -o docker-compose.yml
docker compose up -d
```

* **Portainer / CasaOS / Unraid:** Paste the contents of [`docker-compose.ghcr.yml`](docker-compose.ghcr.yml) directly into a new Stack and deploy, then open **`http://<HOST_IP>:8513`**.
* **Radio Support in Standalone Docker:** **Wi-Fi / TCP (`:4403`)** works out of the box; for **Linux USB Serial**, uncomment `devices:` (`/dev/ttyACM0` or `/dev/ttyUSB0`) in `docker-compose.ghcr.yml`; for **Windows Bluetooth LE**, use the `Start-MeshMaps.bat` setup above (Docker Desktop WSL2 lacks native Windows BLE passthrough).

---

### Linux & macOS (Build from Source)

1. Clone the repository and enter the folder:
   ```bash
   git clone https://github.com/Prymz1/MeshMaps.git
   cd MeshMaps
   ```
2. Run the launcher script:
   ```bash
   chmod +x start-meshmaps.sh
   ./start-meshmaps.sh
   ```
3. Open **`http://127.0.0.1:8513`** in your browser.

---

## Step 3: Connect Your Meshtastic Radio

Click the **top-right menu (`☰`)** in MeshMaps and choose **Radio Switcher**:

### Bluetooth LE (BLE) — Windows
1. Press the button on your Meshtastic node so its screen is awake, and disconnect your phone's Meshtastic app if it is currently connected to the node.
2. Click **Scan Radios**.
3. **First-time pairing:** Click **`🔑 PIN`** next to your radio, read the 6-digit code shown on your radio's screen, and enter it in the popup.
4. **Already paired:** Click **Connect**. Future reconnects hydrate from local cache in seconds.

### USB Serial Cable
1. Plug your radio into your computer with a **data-capable USB cable**.
2. Click **Scan Radios**, then click **Connect** next to your `USB · COMx` (or `/dev/tty*`) port.

### Wi-Fi / TCP Node
1. At the top of Radio Switcher under **Add Wi-Fi / TCP Node**, enter your radio's IP address (e.g., `192.168.1.50` or `192.168.1.50:4403`) and a label (e.g., `Roof Node`).
2. Click **Save & Connect TCP**.

---

## Step 4: Messaging, Channels & Radio Config

1. Click the **top-right menu (`☰`)** → **Meshtastic Web**.
2. On your first visit after connecting a radio, MeshMaps automatically tests and saves the `MeshMaps Bridge` connection for you.
3. Use the left sidebar (or press **`Ctrl + K`** for the Command Menu) to:
   * Send and read **Primary** broadcast messages and **Direct Messages**.
   * Browse live & cached **Nodes** with SNR, hop counts, and hardware models.
   * Edit **Radio**, **Device**, **Channel**, and **Module** settings under **Settings**.

---

## Custom Ports & Offline Maps (Optional)

### Changing Default Ports
MeshMaps works with zero configuration. If a port is already in use on your machine, copy `.env.example` to `.env` and edit the port numbers before running `Start-MeshMaps.bat`:

```powershell
Copy-Item .env.example .env
notepad .env
```

| Service | `.env` Variable | Default Port | Local URL |
| :--- | :--- | :--- | :--- |
| **MeshMaps Main UI** | `MESHMAPS_PORT` | `8513` | `http://127.0.0.1:8513` |
| **Embedded Meshtastic Web** | `MESHTASTIC_WEB_PORT` | `8450` | `http://127.0.0.1:8450` |
| **Windows Host BLE/USB Bridge** | `MESHMAPS_BRIDGE_PORT` | `8651` | Managed automatically |

### Offline Vector Basemaps (`.pmtiles`)
To run completely off-grid without internet map tiles:
1. Drop your regional `.pmtiles` file(s) into `data/pmtiles/`.
2. Launch with the `offline-tiles` profile enabled:
   ```powershell
   docker compose --profile offline-tiles up -d --build
   ```

---

## Project Layout

```text
MeshMaps/
├── Start-MeshMaps.bat        # 1-click Windows launcher (Host BLE + Docker stack)
├── Stop-MeshMaps.bat         # Cleanly stops Docker containers & Windows host bridge
├── start-meshmaps.sh         # Linux / macOS launcher
├── docker-compose.yml        # Local build stack definition
├── docker-compose.ghcr.yml   # Standalone prebuilt GHCR stack (Portainer / CasaOS / Pi)
├── bridge/                   # BLE/USB/TCP radio switcher, PIN pairing & RAM cache
├── rf-engine/                # 906.875 MHz DEM terrain & Fresnel LOS solver
├── ui/                       # MapLibre RF map, Connectedness HUD & workspace shell
├── meshtastic-web/           # Patched @meshtastic/web client & auto-connect script
├── nginx/                    # Reverse proxy & local elevation tile cache config
├── mobile/                   # Standalone Offline Android app (Capacitor + BLE + RF Web Worker)
└── data/                     # Local runtime caches (git-ignored) & .pmtiles folder
```

---

## Troubleshooting

| Symptom | Fix |
| :--- | :--- |
| **`Start-MeshMaps.bat` fails during `docker compose`** | Open **Docker Desktop**, wait until it says **Engine running**, and run `Start-MeshMaps.bat` again. |
| **Bluetooth radio does not appear when scanning** | Wake the radio's screen, close/disconnect the Meshtastic mobile app on your phone, and click **Scan Radios**. |
| **BLE fails to connect or asks to re-pair** | Click **`🔑 PIN`** next to the node in Radio Switcher to renew the Windows Bluetooth bond and enter the 6-digit PIN. |
| **Old UI cached in browser after an update** | Press **`Ctrl + Shift + R`** in your browser to force a clean refresh. |
| **Want to reset a radio's saved NodeDB cache** | Open **Radio Switcher** and click **Clear Cache** next to that radio. |