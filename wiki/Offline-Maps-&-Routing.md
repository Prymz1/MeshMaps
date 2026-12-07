# 🗺️ Offline Maps, Units, DEM Caching & Routing

MeshMaps renders vector basemaps and 3D terrain via **MapLibre GL JS** and **Protomaps (`.pmtiles`)**—opening by default on **Dark Tactical (`ofm:dark`)** with 3D terrain & buildings and delivering fast street, light, satellite, and offline views across Android, Windows, Raspberry Pi, Linux, and macOS with zero proprietary map API keys.

---

## 🧱 Basemaps, Global `Mi`/`Km` Toggle & Offline `.pmtiles`

Under **`🗺️ Layers` → `Basemap`**, switch seamlessly between online **OpenFreeMap** styles (**`Dark Tactical`** default, `Global Streets & 3D`, `Light Clean`) and local **Offline `.pmtiles`** vector archives:

* **Single Dynamic `ScaleControl` & Global `Mi` / `Km` Unit Toggle:** Toggle **`Mi`** or **`Km`** once to update the map scale bar, node distances, Fresnel LOS profiles, Past Node Tracing, Relay Planner, Mobile/Foldable UX, and Tactical Client Node Details simultaneously.
* **Android Standalone App:**
  1. Open **`🗺️ Layers` → `💾 Offline Maps & DEM Cache`** and tap **`📥 Import .pmtiles`**.
  2. Pick your regional `.pmtiles` archive; MeshMaps copies it into persistent on-device IndexedDB storage and registers it under the `pmtiles://` protocol.
  3. Select **`Offline PMTiles (<name>)`** in the **Basemap** dropdown (bundled offline Noto Sans PBF glyphs and sprites are included inside the APK). Use **`✕ Clear .pmtiles`** anytime to free storage.
* **Desktop & Raspberry Pi (Docker):**
  1. Drop regional `.pmtiles` archive(s) into `data/pmtiles/`.
  2. Start with the `offline-tiles` profile:
     ```bash
     docker compose --profile offline-tiles up -d --build
     ```

---

## ⛰️ Terrarium DEM Elevation Tiles (3D Terrain + RF Engine)

High-resolution Terrarium RGB elevation tiles power three MeshMaps systems simultaneously:
1. **3D Terrain Extrusion & Hillshade** (`Map Layers → Terrain` & `Contours`)
2. **Live Node Card Fresnel LOS Cross-Sections**
3. **906.875 MHz RF Propagation Heatmap & Optimal KING Site Planner**

* **Android 1-Tap Field Pre-Cache:** Pan over your operating area, open **`🗺️ Layers` → `💾 Offline Maps & DEM Cache`**, and tap **`⛰ Cache ~35km DEM`** to store `z=10` & `z=11` elevation tiles locally before going off-grid.
* **Desktop / Raspberry Pi:** Nginx automatically caches fetched Terrarium DEM tiles on disk for instant offline reuse.

---

## 🧭 GPS Navigation & Turn-by-Turn Routing (`Car` / `Bike` / `Foot`)

Open the **`🧭 Route`** tab (Android) or **GPS Navigation & Routing** panel (Desktop) to navigate directly to nodes or candidate relay sites:

* **Travel Profiles:** Switch between **Car**, **Bike**, and **Foot** profiles whether driving to a rooftop site or hiking a solar repeater up a trail ridge.
* **1-Tap Destinations:** Tap **Start** / **End** on any Node Card, tap **Route Here** on any **👑 Optimal KING Site** or **📍 Audited Pin**, and manage active pins from the compact top map status pill (`🧭 Steps` / `✕ Clear`).
* **Trail & Building Overlays:** Toggle **Hiking Trails**, **Bike Paths**, **Contours**, and **Buildings** under **Map Layers** when scouting access routes.

---

**Next Step:** Review system services, ports, security hardening, and logs in **[[Architecture & Ports]]**.
