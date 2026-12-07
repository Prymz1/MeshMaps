# 💬 MeshMaps Community & Support

Need help setting up **MeshMaps** on Android, Raspberry Pi, or Desktop, troubleshooting a Bluetooth LE radio connection, or planning a new LoRa relay site? Use the channels below so your question or report lands in the right place.

---

## 🧭 Where to Go

| Need | Best Place | What to Include |
| :--- | :--- | :--- |
| **Setup Help, Ideas & Show & Tell** | [MeshMaps Discussions](https://github.com/Prymz1/MeshMaps/discussions) | Platform (Android `.apk`, Raspberry Pi `ghcr.io`, Windows/Linux), connection type (BLE / USB / TCP), radio hardware, or screenshots |
| **Documentation & Guides** | [MeshMaps Wiki](https://github.com/Prymz1/MeshMaps/wiki) | Step-by-step setup, Android off-grid prep, Tactical Client & Chat, `.pmtiles` maps, Auto-Trace, and RF solver docs |
| **Downloads & Checksums** | [GitHub Releases](https://github.com/Prymz1/MeshMaps/releases) | Latest signed `MeshMaps-Android.apk` and `SHA256SUMS.txt` |
| **Reproducible Bugs** | [GitHub Issues](https://github.com/Prymz1/MeshMaps/issues) | Installed version (`v3.9.2`), platform, steps to reproduce, and relevant log output |

---

## 🛠️ Quick Self-Checks Before Posting

### 1. Bluetooth LE Radio Not Appearing or Refusing Connection
* Confirm your Meshtastic node's screen is awake and **not** actively connected to another phone app, host, or Web Bluetooth tab (BLE nodes only accept one GATT client at a time). If another MeshMaps host (such as a Raspberry Pi or Desktop) was connected earlier, click **Disconnect** there first so it persists `mode: "disconnected"` and releases the BlueZ/Windows link.
* **On Android:** Ensure **Nearby Devices** permission is granted in Android Settings → Apps → MeshMaps → Permissions. Watch Radio Switcher's live **`NEARBY` / `OFFLINE` / `OS LINK`** badges during scans.
* **On Windows / Linux:** Click **`🔑 PIN`** next to the node in Radio Switcher to renew the Bluetooth bond and enter the 6-digit PIN shown on your radio.

### 2. Updating to the Latest Version
* **Android:** Install the latest [`MeshMaps-Android.apk`](https://github.com/Prymz1/MeshMaps/releases/latest/download/MeshMaps-Android.apk) directly over your current installation.
* **Raspberry Pi / `ghcr.io`:** Run `docker compose pull && docker compose up -d`.
* **Windows / Linux Source Checkout:**
  ```powershell
  git pull --rebase --autostash origin main
  docker compose up -d --build --force-recreate --remove-orphans meshmaps-ui meshmaps-bridge meshmaps-rf
  ```

### 3. Windows Host BLE Bridge (`:8651`) Not Responding / `502 Bad Gateway`
* Re-run `Start-MeshMaps.bat` to ensure `meshmaps-daemon.ps1` is active on `http://127.0.0.1:8651/api/status`.
* Remove any stale `data/ui/.updating_lock` file if an earlier update was interrupted.

---

## 📋 Diagnostic Logs for Bug Reports

Attaching the relevant log tail speeds up fixes significantly (strip personal GPS coordinates if you prefer privacy):

* **Android Standalone App:** Copy recent lines from the live log viewer inside **`☰` → Radio Switcher** (or `adb logcat -d -t 120 *:E`).
* **Windows Host BLE & Traceroute Daemon:** `data/ui/host_ble_daemon.log` (and `data/ui/host_ble_daemon.log.err`).
* **Docker Containers (Desktop / Raspberry Pi):**
  ```bash
  docker logs --tail 60 meshmaps-ui
  docker logs --tail 60 meshmaps-bridge
  docker logs --tail 60 meshmaps-rf
  ```

---

## 🤝 Community Guidelines

* **Protect Node Privacy:** Avoid posting someone else's exact residential coordinates without permission—crop screenshots or use Meshtastic's position precision settings when sharing public maps.
* **Share Hardware Context:** Mentioning your radio model, firmware version, battery/solar setup, antenna/mast height, and terrain type helps others give accurate LoRa and RF advice.
* **Keep Issues Focused on Code Bugs:** General configuration questions and RF planning discussions belong in [Discussions](https://github.com/Prymz1/MeshMaps/discussions) so the issue tracker stays clean and actionable.
