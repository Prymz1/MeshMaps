# 📱 Android Standalone App (`v3.9.4`)

The **MeshMaps Standalone Android App** (`com.prymz.meshmaps`) packages the entire MeshMaps ecosystem into a single **offline-capable `.apk`**—requiring zero external servers, Docker containers, or internet connectivity in the field.

📦 **Direct Download:** **[`MeshMaps-Android.apk`](https://github.com/Prymz1/MeshMaps/releases/latest/download/MeshMaps-Android.apk)** *(Android 7.0+, `minSdk 24` / `targetSdk 36`)*

---

## ✨ What Runs On-Device

* **906.875 MHz RF SPLAT Web Worker:** Computes 2-edge Deygout knife-edge terrain diffraction on a dedicated background Web Worker with **smooth cartographic iso-dBm contours**, **dynamic live-horizon auto-updates** (matching the Nodes tab live time horizon), and non-power-of-two Mercator quad draping across both **Dark Tactical** 2D and **3D Terrain**.
* **Single-Node `📡 Viewshed` Mode:** Tap any node on the map and press **`📡 Viewshed`** to isolate that specific node's 906.875 MHz terrain propagation footprint; tap **`✕ Full Mesh`** on the top status pill to return to multi-emitter mesh coverage.
* **Native Bluetooth LE & Wi-Fi/TCP Radio Manager (`v3.9.2` Hardened):** Uses `SCAN_MODE_LOW_LATENCY` discovery with 15-second scan-assisted retry for weak signals, `<1s` instant connect cancellation when switching targets, and live **`NEARBY` / `OFFLINE` / `OS LINK`** status badges in Radio Switcher. Caches each radio's NodeDB, channels, traces, and chat history locally per `switch_epoch` and auto-reconnects cleanly.
* **Screen-Off `34s` Auto-Trace Foreground Service:** Keeps your BLE LoRa connection and automated 34-second traceroute sweeps running reliably with the phone screen off, displaying live battery %, online node count, and GNSS satellites in a compact monochrome status notification.
* **100% Offline Native Tactical Client & Smart Chat Sync:** Ships MeshMaps' native `mobile-chat.html` + TypeScript Protobuf/BLE stack directly inside the APK—supporting broadcast/DM threads, **smart multi-radio chat combining (`mm_combined_chats_v1`)** across compatible channels/LoRa settings while keeping mismatched channels & foreign DMs isolated, **`Sync History`** Store-and-Forward drains, quote-jump replies, Bell radial quick-chat, 5-section **Node Details** modal (with **`Solar` → `Battery`** sparkline color parity & `#mmPowerModal` `mAh` scaling), and full **8 Radio + 13 Module + 17 Admin** Meshtastic config parity without needing `@meshtastic/web` or `:8450`.
* **Foldable, Multi-Window & Global `Mi`/`Km` UX:** Auto-expands edge-to-edge when unfolding devices like the Samsung Galaxy Z Fold series (switching smoothly between a thumb-friendly 5-tab bottom sheet on cover screens and a floating side-docked card on wide/landscape displays), works in Android OS Split-Screen, and keeps **`Mi` / `Km`** units synchronized everywhere.

---

## 📲 Installation & Permissions

1. Download **[`MeshMaps-Android.apk`](https://github.com/Prymz1/MeshMaps/releases/latest/download/MeshMaps-Android.apk)** from **[GitHub Releases](https://github.com/Prymz1/MeshMaps/releases/latest)** and open it to install.
2. On first launch, allow:
   * **Nearby Devices (`BLUETOOTH_SCAN` / `BLUETOOTH_CONNECT`):** Required to scan and connect to Meshtastic BLE radios (`neverForLocation` flag enabled).
   * **Location (`ACCESS_FINE_LOCATION`):** Optional — used only when placing your local field GPS marker or computing Car/Bike/Foot routes from your phone's position.
   * **Notifications (`POST_NOTIFICATIONS`):** Displays the live radio status notification during screen-off Auto-Trace sweeps and background incoming LoRa messages (redacted automatically on the lockscreen for privacy).

---

## 🗺️ Preparing for 100% Off-Grid Field Use

Before heading into an area without cellular coverage:

1. Pan the map over your operating area while on Wi-Fi or cellular.
2. Tap the **`🗺️ Layers`** tab → **`💾 Offline Maps & DEM Cache`**.
3. Tap **`⛰ Cache ~35km DEM`** to pre-download `z=10` & `z=11` Terrarium elevation tiles into on-device storage (powering 3D Terrain, Fresnel LOS profiles, and the 906.875 MHz RF heatmap offline).
4. *(Optional)* Tap **`📥 Import .pmtiles`** to import a regional Protomaps `.pmtiles` vector basemap archive directly into IndexedDB, then select `Offline PMTiles (<name>)` under **Basemap**.

---

## 🔗 Optional `:4403` Local TCP Relay (Companion App Sharing)

Inside **`☰` → Radio Switcher**, you can toggle the opt-in **`127.0.0.1:4403` Local TCP Relay** (`MeshMapsTcpRelayServer`, disabled by default for security). When enabled, external Meshtastic clients on the same phone can connect via `127.0.0.1:4403` (validating Meshtastic `0x94 0xC3` stream magic) while MeshMaps holds the primary BLE link.

---

## 🛠️ Building from Source

To compile the Android app locally from a clean clone (**Node.js 20+**, **Python 3.10+**, **JDK 21**, and **Android SDK**):

```bash
cd mobile
npm ci
npm run apk:debug     # Debug APK -> mobile/android/app/build/outputs/apk/debug/app-debug.apk
npm run apk:release   # R8-minified Release APK
npm run aab:release   # Play Store Android App Bundle (.aab)
```

---

## 🔒 Security-Hardened In-App Self-Updater (GitHub Releases)

The standalone Android app can download and install updates straight from **GitHub Releases** on any phone with zero Tailscale or home-server dependency:

1. **Direct First-Time Download:** Grab **[`MeshMaps-Android.apk`](https://github.com/Prymz1/MeshMaps/releases/latest/download/MeshMaps-Android.apk)** from GitHub Releases on any Android phone (`minSdk 24`+).
2. **Automatic Startup & Manual Checks:** Open **`☰` → Check Update** (or tap an available release banner) to query official GitHub Releases via `https://api.github.com/repos/Prymz1/MeshMaps/releases/latest`. When off-grid with no internet, the check stays silent and never disrupts field operations.
3. **Defence-in-Depth Verification:**
   * **HTTPS & Pinned Origins:** Enforces `cleartextTrafficPermitted="false"` and restricts initial/redirect connections strictly to pinned GitHub HTTPS hosts (`api.github.com`, `github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`).
   * **Dual SHA-256 Digest Verification:** Cross-checks GitHub's asset digest against `update-manifest.json` / `SHA256SUMS.txt` and verifies the streamed APK bytes incrementally inside app-private cache (`cacheDir/apk_updates/`).
   * **Signing-Certificate Pinning & Anti-Downgrade:** Inspects `PackageManager.getPackageArchiveInfo` prior to launching Android's package installer—rejecting mismatched package names, lower `versionCode` downgrades, or any APK not signed with the installed release signing key, and re-hashing on resume if Android requests *Install unknown apps* permission.
