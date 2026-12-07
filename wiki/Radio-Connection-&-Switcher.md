# 📻 Radio Connection & Switcher

MeshMaps supports connecting to Meshtastic radios over **Bluetooth LE (BLE)**, **Wi-Fi / TCP**, and **USB Serial**, and lets you hot-swap between multiple local or remote radios without restarting the app or Docker.

---

## 🔌 Opening the Radio Switcher

Click the top-right **`☰`** menu in MeshMaps and choose **Radio Switcher** (or **Tactical Client & Chat** to jump straight into channels, replies, quick chats, Node Details, and full radio/module configuration).

---

## 🔵 Connecting via Bluetooth LE (Android, Windows & Linux/Pi)

1. Wake your Meshtastic radio's screen and make sure **no other phone app, host, or Web Bluetooth browser tab** is currently holding an active GATT connection to that node (Meshtastic BLE peripherals—including both nRF52840 and ESP32-S3 hardware—stop advertising while connected to any central).
2. Open **`☰` → Radio Switcher** and click **Scan BLE Radios**.
3. Select your node from the discovered list:
   * **Android Standalone App (`v3.9.2`):** Uses `SCAN_MODE_LOW_LATENCY` scanning, 15s scan-assisted retry for weak signals, `<1s` instant connect cancellation if you switch targets mid-attempt, live **`NEARBY` / `OFFLINE` / `OS LINK`** status badges, and automatic system BLE bonding on first connect.
   * **Windows Host BLE (`v3.9.2`):** Uses `pywinrt` cached GATT service UUID enrichment to surface weak outdoor/roof advertisements that omit 128-bit UUIDs from scan responses, Random Static MAC address-type hints, Meshtastic-only GATT discovery, and fast off-air fail-out (preventing 122s hardware-lock stalls). Click **`🔑 PIN`** on first-time pairing to enter the 6-digit code shown on your radio's screen.
   * **Linux / Raspberry Pi BlueZ (`docker-compose.linux-ble.yml`):** Includes BlueZ D-Bus orphan detection and pre-scan/pre-connect link release plus clean `SIGTERM` container shutdown so orphaned OS links never block discovery or reconnects.

### Single-Central BLE Contention & Sticky Disconnect (`v3.9.2`)
* When operating multiple MeshMaps hosts (such as a Raspberry Pi, a Windows desktop, and an Android phone) near the same radio, clicking **Disconnect** persists `mode: "disconnected"` inside `radio-state.json` (and releases any BlueZ OS-level connection on Linux/Pi). That host stays parked cleanly without auto-grabbing the radio in the background until you explicitly click **Connect** again.

---

## 🌐 Connecting via Wi-Fi / TCP (or Tailscale)

For Wi-Fi-enabled ESP32/Linux nodes, remote base stations reachable over Tailscale (IPv4 or `[IPv6]:port`), or an on-device `127.0.0.1:4403` TCP relay:

1. Open **`☰` → Radio Switcher**.
2. Under **Add Wi-Fi / TCP Node**, enter `<NODE_IP>:4403` (or just `<NODE_IP>`) and an optional friendly label, then click **Connect TCP**.
3. MeshMaps validates TCP targets against loopback internal ports/metadata endpoints (`127.0.0.1:4403` is explicitly allowed for relay/ADB sharing) and automatically reconnects if the radio reboots.

---

## 🔌 Connecting via USB Serial (Windows, Linux & Raspberry Pi)

1. Plug your Meshtastic radio in with a **data-capable USB cable**.
2. In **Radio Switcher**, click **Scan Radios**, choose the detected serial port (`COMx` on Windows or `/dev/ttyACM0` / `/dev/ttyUSB0` on Linux/Raspberry Pi), and click **Connect**.

---

## 🔄 Live Multi-Radio Switching & Cache Isolation

If you operate multiple radios—such as a rooftop solar base station alongside a handheld field node:

* Switching radios increments the session `switch_epoch`, isolates per-radio NodeDB, DM threads, and route/trace caches so topologies and private DMs never bleed across nodes, re-centers origin LOS rays on the newly active radio, and syncs the native **Tactical Client & Chat** automatically.
* **Smart Multi-Radio Chat Combining (`v3.9.2`):** Broadcast channel logs from compatible connected and cached radios (matching channel name/PSK and LoRa modem config) merge automatically with `via <radio>` provenance badges while keeping mismatched channels and foreign DMs isolated. See **[[Tactical Client & Chat]]** for details.
* You can clear any individual radio's cached NodeDB/history at any time via **Clear Cache** in Radio Switcher.

---

## 📍 Origin GPS Fallback

If your active portable or indoor node does not have a satellite GPS lock (`sats=0`) or fixed coordinates programmed:
* MeshMaps falls back seamlessly to **Device / Browser GPS** (or a saved local coordinate) so distance rings, Fresnel LOS cross-sections, RF heatmaps, and traceroute origin lines still render accurately from your real location.

---

**Next Step:** Explore messaging and radio configuration in **[[Tactical Client & Chat]]** or verified topology in **[[Auto-Trace & Mesh Connectedness]]**.
