# 🚀 Installation & Quick Start

MeshMaps is packaged cleanly across **Android**, **Raspberry Pi / Linux Docker**, and **Windows / macOS Desktop** so you only download the files for the platform you want to run—compiled `.apk` binaries live exclusively on GitHub Releases and never bloat `git clone` or `git pull`.

---

## 📱 Option 1: Android Standalone App (`.apk` — Zero PC or Server Needed)

Run the complete MeshMaps stack natively on Android 7.0+ phones, tablets, and foldables:

1. Download **[`MeshMaps-Android.apk`](https://github.com/Prymz1/MeshMaps/releases/latest/download/MeshMaps-Android.apk)** from **[GitHub Releases](https://github.com/Prymz1/MeshMaps/releases/latest)**.
2. Open the `.apk` on your Android device to install and launch **MeshMaps**.
3. Grant **Nearby Devices (Bluetooth)**, **Location**, and **Notifications** permissions when prompted.
4. Tap **`☰` → Radio Switcher** to connect over **Bluetooth LE** or **Wi-Fi / TCP**, and **`☰` → Tactical Client & Chat** for messaging and full radio configuration.

👉 See **[[Android Standalone App]]** for full details on screen-off Auto-Trace sweeps, foldable/split-screen support, offline DEM/`.pmtiles` caching, and building from source.

---

## 🍓 Option 2: Raspberry Pi / CasaOS / Portainer (`ghcr.io` — Zero Repo Clone Needed)

Prebuilt multi-arch container images (`linux/arm64` for Raspberry Pi 4/5 and `linux/amd64` for x86 servers) are published automatically to GitHub Container Registry:

```bash
curl -fsSL https://raw.githubusercontent.com/Prymz1/MeshMaps/main/docker-compose.ghcr.yml -o docker-compose.yml
docker compose up -d
```

* Open **`http://<HOST_IP>:8513`** in any browser on your LAN or Tailscale network.
* **Portainer / CasaOS / Unraid:** Paste the contents of [`docker-compose.ghcr.yml`](https://raw.githubusercontent.com/Prymz1/MeshMaps/main/docker-compose.ghcr.yml) into a new Stack and deploy.
* **USB Serial Radios on Linux / Pi:** Uncomment the `devices:` block (`/dev/ttyACM0` or `/dev/ttyUSB0`) under `meshmaps-bridge` in `docker-compose.ghcr.yml`.
* **Bluetooth LE on Linux / Pi:** Starting in `v3.9.3`, `/var/run/dbus:/var/run/dbus`, `MESHMAPS_BLE_ADAPTER`, and `cap_add: [NET_ADMIN, NET_RAW]` are enabled out of the box under `meshmaps-bridge` in `docker-compose.ghcr.yml` (with an `18s` Linux BlueZ GATT connect timeout and paired/bonded `org.bluez.Device1` fallback if an advertisement window is missed; or use `docker-compose.linux-ble.yml` on source checkouts). Container `SIGTERM` cleanly releases BlueZ GATT links, and clicking **Disconnect** persists `mode: "disconnected"` so another host (Windows or Android) can claim the radio without contention.

---

## 🪟 Option 3: One-Click Windows Desktop Setup (`Start-MeshMaps.bat`)

Because Docker Desktop on Windows runs inside a WSL2 Linux VM without native Bluetooth LE pass-through, MeshMaps includes a native Windows bootstrapper and background host daemon (`meshmaps-daemon.ps1`) that bridges Windows BLE and USB Serial radios directly into the UI.

### Prerequisites
* **[Docker Desktop](https://www.docker.com/products/docker-desktop/)** installed and running (**Engine running**).
* *(Python is configured automatically in a local `.venv` by `Start-MeshMaps.bat`.)*

### Steps
1. Clone the repository (or click **Code → Download ZIP** on GitHub):
   ```powershell
   git clone https://github.com/Prymz1/MeshMaps.git
   cd MeshMaps
   ```
2. Launch MeshMaps:
   ```powershell
   .\Start-MeshMaps.bat
   ```
3. **What `Start-MeshMaps.bat` handles automatically:**
   * Creates and populates the local `.venv` Python environment (`bridge/requirements.txt`) for Windows BLE (`bleak` + `meshtastic`).
   * Builds and starts the streamlined 3-container Docker stack (`meshmaps-ui`, `meshmaps-bridge`, and `meshmaps-rf`).
   * Starts the background `meshmaps-daemon.ps1` watchdog on `127.0.0.1:8651` to manage radio sessions.
   * Opens the MeshMaps dashboard automatically at **`http://127.0.0.1:8513/`**.
4. **To stop MeshMaps cleanly:** Double-click **`Stop-MeshMaps.bat`**.

---

## 🐧 Option 4: Linux & macOS Desktop (Build from Source)

```bash
git clone https://github.com/Prymz1/MeshMaps.git
cd MeshMaps
chmod +x start-meshmaps.sh
./start-meshmaps.sh
```

*(On Linux hosts with BlueZ D-Bus `/var/run/dbus/system_bus_socket`, `start-meshmaps.sh` automatically layers `docker-compose.linux-ble.yml` for direct Bluetooth LE scanning, `SIGTERM` disconnect cleanup, and D-Bus orphan release.)*

Then open **`http://127.0.0.1:8513`** in your browser.

---

## ⚙️ Customizing Desktop Ports (`.env`)

If port `8513` conflicts with another local service, copy `.env.example` to `.env` and set your preferred port:

```ini
MESHMAPS_PORT=8613
```

Then recreate the UI container:

```powershell
docker compose up -d --force-recreate meshmaps-ui
```

---

## 🔄 Updating MeshMaps

* **Android:** Download the latest [`MeshMaps-Android.apk`](https://github.com/Prymz1/MeshMaps/releases/latest/download/MeshMaps-Android.apk) and install directly over your existing app (signed with the persistent release key so your cached nodes, chats, custom `mAh` values, and `.pmtiles` stay intact).
* **Raspberry Pi / `ghcr.io`:**
  ```bash
  docker compose pull && docker compose up -d
  ```
* **Desktop Source Checkout:** Click **Update & Restart** when the in-app **New Version Available** badge appears, or run manually:
  ```powershell
  git pull --rebase --autostash origin main
  docker compose up -d --build --force-recreate --remove-orphans meshmaps-ui meshmaps-bridge meshmaps-rf
  ```

---

**Next Step:** Connect your first node in **[[Radio Connection & Switcher]]**, explore **[[Tactical Client & Chat]]**, or set up **[[Android Standalone App]]**.
