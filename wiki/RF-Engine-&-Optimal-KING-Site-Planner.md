# 🏔️ RF Engine, Single-Node Viewshed & Optimal KING Site Planner

MeshMaps includes a physics-based propagation solver modeled for **US 906.875 MHz LoRa (LongFast Slot 20)**—running as a containerized Python/NumPy engine (`meshmaps-rf`) on Desktop & Raspberry Pi and as a native on-device **Web Worker SPLAT engine** on Android.

---

## 📡 906.875 MHz Smooth Iso-dBm Contours & Dynamic Live-Horizon RF

MeshMaps casts radial terrain profiles across Terrarium Digital Elevation Model (DEM) tiles using **2-edge Deygout knife-edge diffraction**, free-space + clutter path loss, and live SNR link calibration, rendering **smooth cartographic iso-dBm contours** draped cleanly across both **Dark Tactical** 2D maps and **3D Terrain**:

* **Strong (`> -105 dBm`):** Reliable handheld/indoor street-level margin.
* **Moderate (`-118 to -105 dBm`):** Solid outdoor / vehicle roof-mount coverage.
* **Fringe (`-126 to -118 dBm`):** Edge-of-sensitivity LoRa link budget; elevation or high-gain antenna recommended.
* **Deadspot (`< -126 dBm`):** Terrain-shadowed valleys or obstructions lacking viable signal.

### Dynamic Live-Horizon RF Calculation (`v3.9.0`)
* RF coverage emitters automatically filter to match your **Nodes tab live time horizon** (`1hr`, `2hrs Optimal` default, `6hrs`, `24hrs`, or `all cached`), while still preserving Guardrail #3 relay promotions for active multi-hop forwarders.
* Changing the live time horizon in the Nodes tab immediately invalidates stale RF cache state and auto-recomputes the map overlay without dropping concurrent solves.

### Single-Node `📡 Viewshed` Mode & Scope Controls
* Tap any node on the map and press **`📡 Viewshed`** on its Node Card to isolate **only that node's** 906.875 MHz terrain propagation footprint (ideal for auditing a specific repeater or portable spot). Tap **`✕ Full Mesh`** on the top status pill to return to full-mesh coverage.
* Under **`🗺️ Layers` → `RF Heatmap`**, switch view modes (**`dBm Signal`**, **`SNR Margin`**, **`Link Tier`**), toggle smooth iso-dBm contours, switch emitter scopes (**`Live Mesh`**, **`My Radio`**, **`All GPS`**), and adjust **Overlay Opacity** in real time.

### Node-to-Node Fresnel Cross-Sections
Click any node bar on the map to view an interactive **Terrain LOS & 1st Fresnel Zone SVG cross-section** showing ground elevation, terrain obstructions, distance (in your global **`Mi` / `Km`** unit), and clearance status (`Clear`, `Fresnel Graze`, or `Blocked`) from your active radio.

---

## 👑 Optimal KING Site Planner

Located in the **`👑 KING`** tab (Android) or left sidebar (Desktop), the **Optimal KING Site Planner** answers: *"If I deploy one new solar/rooftop relay, where does it rescue the most nodes and how high does the mast actually need to be?"*

### How It Works
1. Click **👑 Find Optimal KING Sites**.
2. The solver aligns its `live_nodes` count with your active **live time horizon** (`liveWindowSec`), evaluating **GPS Nodes** (weighting unreachable/fringe nodes higher), **Historical Auto-Trace Sweeps**, **RF Deadspots**, and **DEM Terrain Ridges**.
3. MeshMaps ranks and plots the **Top `#1–#5` Optimal Relay Sites** (`👑 #1` through `#5`) on the map with **Clear LOS (green)** and **Fresnel Graze (amber)** sightlines and distances in **`Mi` / `Km`**.

### Interactive Mast Height Scrubber (`3m` – `30m`) & Click-to-Audit
* Drag the **Mast Height** slider (`3m` to `30m`) to watch Clear LOS counts, Fresnel Graze links, Rescued Nodes, and **Estimated Mesh Connectedness Gain (`+Pts`)** update dynamically.
* **📍 Audit Pin:** Click **Audit Pin**, then tap/click anywhere on the map (a specific rooftop, water tower, or park ridge) to run the exact same 906.875 MHz terrain + mast-height audit on that coordinate.
* **🧭 Route Here:** Generate turn-by-turn **Car, Bike, or Foot** directions straight to any candidate or audited relay site.

---

**Next Step:** Configure offline `.pmtiles` basemaps, `Mi` / `Km` units, and DEM caches in **[[Offline Maps & Routing]]**.
