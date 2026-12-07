# ⚡ Auto-Trace, Timeline, Spiderweb & Node Power

Standard Meshtastic node maps only show where nodes sit—not how LoRa packets actually hop across terrain. MeshMaps actively probes live nodes to map verified hop-by-hop RF paths, visualizes topology in an interactive sweeps timeline and spiderweb, models per-node battery/solar runtime, and scores mesh resilience.

---

## 🛰️ Running an Auto-Trace Sweep

Open the **Auto-Trace & Sweep** card (`📡 Trace` tab on Android or top-left panel on Desktop), or click the compact **top-left Node Status Bar dropdown** (`#mmHudRadioPill`) to quickly jump between radio stats and sweep controls:

1. **Select Sweep Mode:**
   * **Untraced Live:** Probes only live nodes within your active time window that do not yet have a verified route.
   * **All Live Nodes:** Re-verifies every online node from scratch for a fresh full-mesh snapshot.
   * **Continuous Monitor:** Periodically re-probes aging routes (`>30m`) in the background.
2. Click **▶ Auto-Trace**.
3. **Firmware Cooldown Compliance (`34s`):** Meshtastic firmware enforces a strict ~30-second rate limit on `TRACEROUTE_APP` requests. MeshMaps spaces probes automatically (`34s` cooldown), highlights the actively probed node in pulsing amber, prioritizes manual single-node **Traceroute** clicks in a priority queue, and (on Android) keeps sweeps running cleanly while the screen is off via a foreground service.
4. When the final target resolves, the probe indicator clears immediately, the completed sweep is archived, and you can tap **`Plot Last Sweep`** directly to overlay that sweep onto the map.

---

## 👑 KING Nodes & Multi-Hop Topology

* **Confirmed Traced Routes (Purple Dashed):** Verified end-to-end paths returned by `TRACEROUTE_APP`. Even if an intermediate infrastructure router hasn't broadcast its own `NODEINFO` recently, MeshMaps marks any relay that actively forwarded a live traceroute as RF-live so multi-hop chains render unbroken.
* **Assumed Routes (Subtle Slate/Blue):** For online nodes not yet traced, MeshMaps computes a terrain-LOS-weighted Dijkstra relay tree that prefers proven **KING** relays and neighbor telemetry.
* **👑 KING Relays:** Any intermediate node anchoring **2 or more** confirmed multi-hop destinations (or `>= 34%` of active multi-hop paths on smaller meshes) earns a **KING crown** on its map bar and appears in the **KING Leaderboard**.

---

## 📊 Past Node Tracing, `All(x)` Sweeps Timeline & Spiderweb

Click **`📊 Past Traces & Web`** in the Auto-Trace panel to open the analytics suite:

* **⏱️ `All(x)` Sweeps & Traceroute Hop Timeline:** Collision-free interactive SVG timeline plotting Direct (`0 Hop`), `1 Hop`, `2 Hops`, and `3+ Hops` routes alongside purple Auto-Trace Sweep bands and an **`All(x)` sweeps** selector. Switch between **`Fit`**, **`2×`**, **`4×`** zoom, or **`Spaced`** sequence mode to inspect dense multi-day trace bursts side-by-side. Tap any point to inspect directional per-hop SNR and isolate that route on the map.
* **🕸️ Node Connectedness Spiderweb & 5-Axis Radar:** Pinch-to-zoom and pan radial cobweb graph placing your active radio at the center and concentric `1-Hop`, `2-Hop`, and `3+ Hop` rings outward (`Live + Traced` or `Traced Only`), plus a **5-Axis Radar** view (`Reachability`, `KING Backbone`, `Multi-Hop Depth`, `SNR Margin`, `Web Density`).
* **1-Tap Map Isolation, `Mi` / `Km` Units & CSV Export:** Overlay any past single trace or entire Auto-Trace sweep onto the map (with **`Plot Last Sweep`**, **Isolate** toggle, and **`✕ Deselect Map`** strip), read distances in your chosen **`Mi` / `Km`** unit, or export filtered routes to `.csv` (native Share/Save sheet on Android, direct download on Desktop).

---

## 🔋 Node Power, Solar & Custom Battery Capacity (`mAh`)

Meshtastic firmware broadcasts battery percentage and voltage over the air, **not** physical battery pack capacity (`mAh`). Inside every **Node Card** under **Power & Solar**:

1. Tap the **`<N>mAh ✎`** pill button (available both when live telemetry is active and when a node is awaiting telemetry).
2. Pick a 1-tap preset (**`700`**, **`1200`**, **`2000`**, **`3200`**, **`5000`**, **`10Ah`**, **`20Ah`**) or type your exact custom pack size (**`100` – `500,000 mAh`**) and tap **Save**.
3. Toggle **`☀ Solar` ↔ `🔋 Battery`** for solar-assisted base stations/repeaters, or tap **`Auto`** anytime to revert to the hardware-inferred default capacity. Starting in `v3.9.2`, toggling **Solar → Battery** immediately switches curves and projections to Battery blue (`#38bdf8`) across Map Node cards, `#mmPowerModal`, and Tactical Client Node Details even on actively charging/external-power nodes, while sticky `extPower` / `solarV` flags automatically unlatch when battery-only (`<= 100%`) telemetry arrives.
4. Custom capacities (`remMah / effDrawMa`, with live `Stored: X / Y mAh` readout) are saved persistently per node ID and immediately scale `Reserve` and `+6h` discharge projections consistently across Map Node cards and `#mmPowerModal`—remaining invariant across chart zoom horizons (`6hrs`, `12hrs`, `24hrs`, `1 week`, `All time`). Node age badges display seconds/minutes under 60m and **2-decimal `hrs ago`** (`1.25 hrs ago`) at `>= 60` minutes.

---

## 💥 Single-Point-of-Failure (SPOF) Tower-Drop Simulator

Want to see what happens to your mesh if a key rooftop router loses power?
1. Click any **👑 KING** node on the map and tap **Sim Drop**.
2. MeshMaps marks downstream routes **Severed** unless the Dijkstra RF solver finds a viable multi-hop backup relay with clear/graze terrain sightlines.

---

**Next Step:** Model 3D propagation and find new relay sites in **[[RF Engine & Optimal KING Site Planner]]**.
