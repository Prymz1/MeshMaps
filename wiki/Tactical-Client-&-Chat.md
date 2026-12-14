# 💬 Tactical Client & Chat (`v3.9.5`)

MeshMaps ships its own 100% offline **Native Tactical Client & Chat** (`mobile-chat.html`, introduced in `v3.9.0` and enhanced in `v3.9.1`–`v3.9.3`), completely replacing the legacy `@meshtastic/web` container/server (`:8450`) across Desktop, Raspberry Pi, and Standalone Android.

Open it anytime from **`☰` → Tactical Client & Chat** without dropping your active BLE, USB, or Wi-Fi/TCP radio link.

---

## 💬 Channels, DMs & Quote-Jump Replies

* **Unified Broadcast & Direct Messages:** Switch seamlessly between configured LoRa channels and per-node Direct Message (`DM`) threads with unread badges and strict per-radio DM isolation.
* **Broadcast vs. DM ACK States & Inline Retry (`v3.9.3`):** Channel broadcasts transition from `✓ Sent` → **`✓ Acknowledged`** (`ack`) or **`✕ Failed`** (`nak`), while Direct Messages distinguish intermediate relay acknowledgments (**`✓ Acked by mesh · not recipient`**, `mesh_ack`) from recipient acknowledgments (**`✓✓ Acked`**) and failures (**`✕ Failed`**). Failed outgoing messages include an inline **`↻ Retry`** button (`replaceId`) that replaces the failed bubble in-place.
* **Smart Multi-Radio Chat Combining (`v3.9.2`):** Automatically merges broadcast channel chat logs across connected and cached radios that share compatible channel names/PSKs and LoRa modem settings—preserving per-radio `outgoing`/`from_web` ownership and displaying `via <radio>` provenance badges while isolating mismatched channels and foreign DMs. On Android, `mm_combined_chats_v1` retains unified broadcast logs cleanly across radio switches.
* **Meshtastic Web-Style Replies (`reply_id`):** Reply directly to any incoming or peer message—rendering a reply banner above the composer and clickable quote blocks inside bubbles that jump and highlight the referenced message.
* **Self-Reply Protection:** Attempting to send a `reply_id` referencing your own local node's message is blocked consistently across the UI, Android BLE/TCP manager, and Python bridge.
* **Unicast Store-and-Forward `Sync History` (`POST /api/history/sync`, `v3.9.2`–`v3.9.3`):** Clicking **Sync History** merges compatible local radio caches cleanly offline and restricts `STORE_FORWARD_APP` (`CLIENT_HISTORY`) replay requests strictly to discovered unicast S&F router nodes (never `0xFFFFFFFF` / `^all`, with zero unsolicited post-connect S&F broadcasts). When an S&F router is present, requests use valid non-zero packet IDs and extend active BLE fast-drain windows so background NodeDB refreshes do not drop incoming bursts.
* **Reliable Mobile Past-Chat Loading:** On Android reconnects, multi-wave Store & Forward (`S&F`) history drains, `clampMeshTs` timestamp normalization, and `hydrationPromise` sequencing preserve past chats reliably across radio switches and app restarts.

---

## 🔔 Bell Radial Quick-Chat Menu

Tap or hold the **Bell** icon beside the message composer to launch the radial quick-chat palette:

* **Default Star Quick-Slot & `<260ms` Auto-Print:** A quick tap (`<260ms`) immediately prints/sends your starred quick-chat preset; holding or dragging opens the radial ring to select another slot.
* **Live Node Count Variable (`{{total_nodes}}`):** Include `{{total_nodes}}` in quick-chat templates (for example, the `+ Mesh Nodes` preset) to inject your current active node tally automatically.
* **Clean Non-Repeating Format:** Quick-chat broadcasts strip duplicate leading node-name prefixes so messages stay concise over LoRa airtime.

---

## 🔍 Simplified Node Cards & 5-Section Node Details Modal

The **Nodes** list keeps each row clean with only **`DM`** and **`Trace`** quick actions on the card, while tapping any node opens the full **Node Details** modal (`#mcNodeDetailModal`):

1. **Identity & PKI:** Long/short name, hex/decimal node ID, hardware model, role, firmware metadata, and public-key (`publicKey` / `PKI`) verification status.
2. **RF, Neighbors & Traces:** Live `SNR`, `RSSI`, hop count (`hopsAway`, preserving `0` Direct), neighbor links, and traceroute actions.
3. **GPS, Distance & Bearing:** Coordinates, altitude (preserving `0m` sea level), `precisionBits`, and bearing/distance rendered in your active global **`Mi` / `Km`** unit.
4. **Battery, Power Sparkline & Environment:** Battery `%` / external power indicator (`extPower` with automatic unlatching on battery-only `<= 100%` packets), voltage curve sparkline honoring **Solar ↔ Battery** mode (**`#38bdf8`** Battery blue even on actively charging/external-power nodes), channel/air utilization (`chUtil` / `airUtilTx`), uptime, and decoded `EnvironmentMetrics` (temperature including `0.0°C`, humidity, barometric pressure, `lux`, `uv_lux`, IAQ).
5. **Timestamps & State:** Last heard formatting showing seconds/minutes under 60 minutes and switching to **2-decimal `hrs ago`** at `>= 60` minutes (`1.25 hrs ago`), plus per-node admin actions (**Favorite / Unfavorite**, **Ignore / Unignore**, **Remove Node**, **Viewshed**, **Route**).

---

## ⚙️ Full Meshtastic Parity Config & Admin Stack

Manage your connected radio completely offline across both the Python bridge and standalone Android BLE/TCP:

* **User / Owner Config:** Long name, short name, licensed ham toggle, and unmessagable flag.
* **All 8 Radio Config Sections:** `Device`, `Position`, `Power`, `Network`, `Display`, `LoRa`, `Bluetooth`, and `Security` (`isManaged`, `adminChannelEnabled`, `serialEnabled`, `debugLogApiEnabled`, `privateKey` / `adminKeys` dirty-only patching with `hasPrivateKey` redaction on `GET /api/radio-config`).
* **All 13 Module Config Sections:** `MQTT`, `Serial`, `External Notification`, `Store & Forward`, `Range Test`, `Telemetry`, `Canned Message`, `Audio`, `Remote Hardware`, `Neighbor Info`, `Ambient Lighting`, `Detection Sensor`, and `Paxcounter`.
* **`SESSIONKEY_CONFIG` & Key Preservation:** Admin transactions automatically request and attach firmware `sessionPasskey` tokens (clearing on reboot, disconnect, or reconnect) and preserve existing private/admin keys unless explicitly modified.
* **17 `AdminMessage` Actions:** Reboot, Reboot OTA, Shutdown, Enter DFU, Set Fixed Position, Remove Fixed Position, Set Time, Favorite / Unfavorite Node, Ignore / Unignore Node, Remove Node, Set/Get Canned Messages, Factory Reset Config, Factory Reset Device, NodeDB Reset, and Refresh Config.
