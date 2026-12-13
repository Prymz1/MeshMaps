import base64
import io
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import unittest

from meshtastic.protobuf import (
    channel_pb2,
    config_pb2,
    localonly_pb2,
    mesh_pb2,
    module_config_pb2,
    portnums_pb2,
    storeforward_pb2,
    telemetry_pb2,
)

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge_test_helper import REPO_ROOT, load_bridge_modules


class _InProcessSock:
    def __init__(self, raw_req: bytes):
        self._rfile = io.BytesIO(raw_req)
        self.wfile = io.BytesIO()

    def settimeout(self, timeout):
        pass

    def makefile(self, mode, *args, **kwargs):
        return self._rfile if "r" in mode else self.wfile

    def sendall(self, data):
        self.wfile.write(data)

    def close(self):
        pass


class _FakeLocalNode:
    def __init__(self, channels=None, modem_preset=0, region=1, sf_enabled=False, sf_is_server=False):
        if channels is None:
            ch0 = channel_pb2.Channel()
            ch0.index = 0
            ch0.role = 1
            ch0.settings.name = "LongFast"
            ch0.settings.psk = b"\x01"
            self.channels = [ch0]
        else:
            self.channels = list(channels)
        self.localConfig = localonly_pb2.LocalConfig()
        self.localConfig.lora.use_preset = True
        self.localConfig.lora.modem_preset = modem_preset
        self.localConfig.lora.region = region
        self.moduleConfig = localonly_pb2.LocalModuleConfig()
        if hasattr(self.moduleConfig, "store_forward"):
            self.moduleConfig.store_forward.enabled = bool(sf_enabled)
            self.moduleConfig.store_forward.is_server = bool(sf_is_server)


class _FakeRadioIface:
    def __init__(self, my_num=0x15BD0C0B, short_name="8B2A", long_name="Node8B2A", local_node=None):
        self._my_num = int(my_num)
        self.myInfo = mesh_pb2.MyNodeInfo()
        self.myInfo.my_node_num = self._my_num
        self.localNode = local_node if local_node is not None else _FakeLocalNode()
        self.nodesByNum = {
            self._my_num: {
                "num": self._my_num,
                "user": {
                    "id": f"!{self._my_num:08x}",
                    "longName": long_name,
                    "shortName": short_name,
                },
                "deviceMetrics": {},
            }
        }
        self._closing = False
        self._fast_until = 0.0
        self._history_sync_until = 0.0
        self.should_read = False
        self._wake_rx = threading.Event()
        self.sent_data = []
        self._next_pkt_id = 9001

    def getMyNodeInfo(self):
        return {"num": self._my_num, "user": {"id": f"!{self._my_num:08x}"}}

    def sendData(self, payload, destinationId="^all", portNum=0, wantAck=False, wantResponse=False, channelIndex=0, hopLimit=3):
        pid = self._next_pkt_id
        self._next_pkt_id += 1
        self.sent_data.append({
            "id": pid,
            "payload": bytes(payload),
            "destinationId": destinationId,
            "portNum": portNum,
            "wantAck": wantAck,
            "wantResponse": wantResponse,
            "channelIndex": channelIndex,
            "hopLimit": hopLimit,
        })
        pkt = mesh_pb2.MeshPacket()
        pkt.id = pid
        return pkt

    def close(self):
        self._closing = True


class TestR14SyncHistoryAndPowerExt(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mt, cls.hub = load_bridge_modules()
        cls.hub.wrap_http_handler(cls.mt.MeshMapsHandler)

    def _reset_state(self):
        with self.mt.lock:
            self.mt.sessions.clear()
            self.mt.active_addr = None
            self.mt.mode = "disconnected"
        with self.mt.CACHE._lock:
            self.mt.CACHE.data.clear()
            self.mt.CACHE._dirty = True
        self.mt.CACHE.flush_disk()
        self.mt.POWER_METRICS_LIVE.clear()
        self.mt.ENV_METRICS_LIVE.clear()
        self.mt.LIVE_PACKET_META.clear()
        self.mt.NEIGHBOR_LINKS.clear()
        self.mt._LAST_HISTORY_SYNC.clear()
        with self.mt._PWR_LOCK:
            self.mt._POWER_HISTORY_DATA = {}
            self.mt._POWER_HISTORY_DIRTY = False
            self.mt._POWER_HISTORY_LOADED = True
        with self.hub._lock:
            self.hub._chat_store.clear()
            self.hub._raw_cfg_by_addr.clear()
            self.hub._ifaces_by_addr.clear()
            self.hub._status_hint.clear()
            self.hub._mm_chat_ram_cache_v6["key"] = None
            self.hub._mm_chat_ram_cache_v6["chats"] = []
            self.hub._mm_rc_mtime_cache_v6["mtime"] = 0
            self.hub._mm_rc_mtime_cache_v6["data"] = {}
            self.hub._mm_sender_cache_v6["ts"] = 0.0
        with self.hub._mm_sf_lock_v6:
            self.hub._mm_sf_state_v6["servers"].clear()
            self.hub._mm_sf_state_v6["by_radio"].clear()
            self.hub._mm_sf_state_v6.pop("seen_text_keys", None)
        data_dir = getattr(self.mt, "_DATA_DIR", os.environ.get("MESHMAPS_DATA_DIR", ""))
        for fn in ("mesh-chat-log.json", "power-history.json", "radio-cache.json", "mesh-nodes.json", "known-nodes.json"):
            fp = os.path.join(data_dir, fn) if data_dir else ""
            if fp and os.path.exists(fp):
                try:
                    os.remove(fp)
                except OSError:
                    pass

    def setUp(self):
        self._orig_alive = self.mt._iface_alive
        self._reset_state()

    def tearDown(self):
        self.mt._iface_alive = self._orig_alive
        self._reset_state()

    def _request(self, method, path, body=None, port=8651):
        data = json.dumps(body).encode("utf-8") if body is not None else b""
        hdrs = f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n"
        if data:
            hdrs += f"Content-Type: application/json\r\nContent-Length: {len(data)}\r\n"
        hdrs += "Connection: close\r\n\r\n"
        sock = _InProcessSock(hdrs.encode("ascii") + data)
        cls_srv = type("Srv", (), {"server_name": "127.0.0.1", "server_port": port})()
        self.mt.MeshMapsHandler(sock, ("127.0.0.1", 55561), cls_srv)
        raw_resp = sock.wfile.getvalue()
        head_b, _, body_b = raw_resp.partition(b"\r\n\r\n")
        status_line = head_b.split(b"\r\n", 1)[0].decode("ascii", errors="replace")
        code = int(status_line.split()[1])
        txt = body_b.decode("utf-8", errors="replace")
        try:
            parsed = json.loads(txt)
        except Exception:
            parsed = txt
        return code, parsed

    def _attach_sessions(self, specs):
        alive_set = set()
        with self.mt.lock:
            self.mt.mode = "connected"
            self.mt.active_addr = specs[0][0]
            for ad, nm, rtype, ifc in specs:
                self.mt.sessions[ad] = {
                    "iface": ifc,
                    "info": {"name": nm, "address": ad, "type": rtype},
                    "started": time.time(),
                }
                alive_set.add(id(ifc))
        with self.hub._lock:
            self.hub._status_hint["connected"] = True
            self.hub._status_hint["active_addr"] = specs[0][0]
            for ad, _, _, ifc in specs:
                self.hub._ifaces_by_addr[ad.upper()] = ifc
        self.mt._iface_alive = lambda ifc: id(ifc) in alive_set

    @staticmethod
    def _make_channel_fr(idx, role, name, psk):
        fr = mesh_pb2.FromRadio()
        fr.channel.index = idx
        fr.channel.role = role
        fr.channel.settings.name = name
        fr.channel.settings.psk = psk
        return fr.SerializeToString()

    @staticmethod
    def _make_text_fr(from_num, to_num, ch, pkt_id, text, ts_val, snr=None, rssi=None, hops_away=None):
        fr = mesh_pb2.FromRadio()
        setattr(fr.packet, "from", int(from_num))
        fr.packet.to = int(to_num)
        fr.packet.channel = int(ch)
        fr.packet.id = int(pkt_id)
        fr.packet.rx_time = int(ts_val)
        if snr is not None:
            fr.packet.rx_snr = float(snr)
        if rssi is not None:
            fr.packet.rx_rssi = int(rssi)
        if hops_away is not None:
            fr.packet.hop_start = 3
            fr.packet.hop_limit = max(0, 3 - int(hops_away))
        fr.packet.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
        fr.packet.decoded.payload = text.encode("utf-8")
        return fr.SerializeToString()

    def test_cross_radio_smart_combining_compatible_disjoint_and_isolation(self):
        addr_8b = "E7:97:8E:46:8B:2A"
        addr_3c = "44:B1:76:BF:3C:F1"
        addr_bad_lora = "55:66:77:88:99:AA"
        num_8b = 0x15BD0C0B
        num_3c = 0x76BF3CF0
        num_bad = 0x99887766
        now_s = int(time.time()) - 120

        # Seed radio caches with identical ch 0..1 ("", "roc") and conflicting ch 2 + mismatched LoRa on third radio
        for ad, nm_num, ch2_psk, ch2_name, preset in (
            (addr_8b, num_8b, b"\x22" * 16, "Ops8B", 0),
            (addr_3c, num_3c, b"\x33" * 16, "Ops3C", 0),
            (addr_bad_lora, num_bad, b"\x44" * 16, "Other", 4),
        ):
            mi = mesh_pb2.FromRadio()
            mi.my_info.my_node_num = nm_num
            lora_fr = mesh_pb2.FromRadio()
            lora_fr.config.lora.region = 1
            lora_fr.config.lora.use_preset = True
            lora_fr.config.lora.modem_preset = preset
            self.mt.CACHE.ingest(ad, mi.SerializeToString())
            self.mt.CACHE.ingest(ad, lora_fr.SerializeToString())
            self.mt.CACHE.ingest(ad, self._make_channel_fr(0, 1, "", b"\x01"))
            self.mt.CACHE.ingest(ad, self._make_channel_fr(1, 2, "roc", b"\x01"))
            self.mt.CACHE.ingest(ad, self._make_channel_fr(2, 2, ch2_name, ch2_psk))

        # Disjoint Ch 0 & Ch 1 broadcasts on standby radio 8B2A + foreign DM on 8B2A + mismatched Ch 2 on 8B2A
        self.mt.CACHE.ingest(addr_8b, self._make_text_fr(0x11223344, 0xFFFFFFFF, 0, 81001, "Disjoint 8B Ch0 Msg", now_s, snr=7.25, rssi=-81, hops_away=1))
        self.mt.CACHE.ingest(addr_8b, self._make_text_fr(0x11223344, 0xFFFFFFFF, 1, 81002, "Disjoint 8B Roc Ch1", now_s + 5))
        self.mt.CACHE.ingest(addr_8b, self._make_text_fr(0x11223344, 0xFFFFFFFF, 2, 81003, "Conflicting 8B Ch2 Secret", now_s + 10))
        self.mt.CACHE.ingest(addr_8b, self._make_text_fr(0x11223344, num_8b, 0, 81004, "Foreign DM for 8B2A", now_s + 15))

        # Overlapping pkt heard on BOTH radios (3cf0 lacks snr/rssi, 8b2a has snr/rssi -> merged into combined item!)
        self.mt.CACHE.ingest(addr_8b, self._make_text_fr(0x22334455, 0xFFFFFFFF, 0, 81005, "Overlap Mesh Msg", now_s + 20, snr=6.5, rssi=-84, hops_away=2))
        self.mt.CACHE.ingest(addr_3c, self._make_text_fr(0x22334455, 0xFFFFFFFF, 0, 81005, "Overlap Mesh Msg", now_s + 20))

        # Outgoing broadcast recorded by 8B2A + Own broadcast on active 3CF0 + Bad-LoRa radio msg
        self.hub.record_api_sent_chat(addr_8b, num_8b, "Sent Via 8B2A Web", ch_idx=0, dest_num=0xFFFFFFFF, pkt_id=81006, sender_name="Node8B2A")
        self.mt.CACHE.ingest(addr_3c, self._make_text_fr(0x33445566, 0xFFFFFFFF, 0, 81007, "Native 3CF0 Ch0 Msg", now_s + 30))
        self.mt.CACHE.ingest(addr_bad_lora, self._make_text_fr(0x44556677, 0xFFFFFFFF, 0, 81008, "ShortFast LoRa Isolated", now_s + 35))
        self.mt.CACHE.flush_disk()

        # Attach 3CF0 as active radio
        ln_3c = _FakeLocalNode(
            channels=[
                channel_pb2.Channel(index=0, role=1, settings=channel_pb2.ChannelSettings(name="", psk=b"\x01")),
                channel_pb2.Channel(index=1, role=2, settings=channel_pb2.ChannelSettings(name="roc", psk=b"\x01")),
                channel_pb2.Channel(index=2, role=2, settings=channel_pb2.ChannelSettings(name="Ops3C", psk=b"\x33" * 16)),
            ],
            modem_preset=0,
            region=1,
        )
        iface_3c = _FakeRadioIface(my_num=num_3c, short_name="3CF0", long_name="Node3CF0", local_node=ln_3c)
        self._attach_sessions([(addr_3c, "Node3CF0", "ble", iface_3c)])

        code, body = self._request("GET", "/api/v1/chats")
        self.assertEqual(code, 200)
        chats = body.get("chats") or []
        by_text = {c.get("text"): c for c in chats}

        self.assertIn("Disjoint 8B Ch0 Msg", by_text)
        self.assertIn("Disjoint 8B Roc Ch1", by_text)
        self.assertIn("Native 3CF0 Ch0 Msg", by_text)
        self.assertIn("Sent Via 8B2A Web", by_text)
        self.assertIn("Overlap Mesh Msg", by_text)

        # Peer metadata preserved & outgoing/from_web scoped strictly to active radio
        c_dis = by_text["Disjoint 8B Ch0 Msg"]
        self.assertEqual(c_dis.get("radioAddr"), addr_8b)
        self.assertEqual((c_dis.get("radioId") or "").lower(), f"!{num_8b:08x}")
        self.assertFalse(c_dis.get("outgoing"))

        c_sent_8b = by_text["Sent Via 8B2A Web"]
        self.assertFalse(c_sent_8b.get("outgoing"))
        self.assertFalse(c_sent_8b.get("from_web"))

        # Dedup merge pulls snr/rssi/hopsAway from peer radio while keeping single message entry
        self.assertEqual(sum(1 for c in chats if c.get("text") == "Overlap Mesh Msg"), 1)
        c_ov = by_text["Overlap Mesh Msg"]
        self.assertEqual(c_ov.get("snr"), 6.5)
        self.assertEqual(c_ov.get("rssi"), -84)
        self.assertEqual(c_ov.get("hopsAway"), 2)

        # Conflict & privacy isolation
        self.assertNotIn("Conflicting 8B Ch2 Secret", by_text)
        self.assertNotIn("Foreign DM for 8B2A", by_text)
        self.assertNotIn("ShortFast LoRa Isolated", by_text)

        # RAM cache signature must auto-invalidate when a peer cache ingests a newer message
        self.mt.CACHE.ingest(addr_8b, self._make_text_fr(0x11223344, 0xFFFFFFFF, 0, 81009, "Fresh Peer Ingest Msg", now_s + 45))
        code2, body2 = self._request("GET", "/api/v1/chats")
        self.assertEqual(code2, 200)
        self.assertIn("Fresh Peer Ingest Msg", [c.get("text") for c in (body2.get("chats") or [])])

        # Same node switched across USB -> BLE must keep DMs addressed to my_num
        dm_usb_fr = mesh_pb2.FromRadio()
        setattr(dm_usb_fr.packet, "from", 0x55667788)
        dm_usb_fr.packet.to = num_3c
        dm_usb_fr.packet.channel = 0
        dm_usb_fr.packet.id = 81010
        dm_usb_fr.packet.rx_time = now_s + 50
        dm_usb_fr.packet.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
        dm_usb_fr.packet.decoded.payload = b"DM Received On USB For 3CF0"
        self.mt.CACHE.ingest("COM9", self._make_channel_fr(0, 1, "", b"\x01"))
        mi_usb = mesh_pb2.FromRadio()
        mi_usb.my_info.my_node_num = num_3c
        self.mt.CACHE.ingest("COM9", mi_usb.SerializeToString())
        self.mt.CACHE.ingest("COM9", dm_usb_fr.SerializeToString())
        self.mt.CACHE.flush_disk()
        code3, body3 = self._request("GET", "/api/v1/chats")
        self.assertEqual(code3, 200)
        self.assertIn("DM Received On USB For 3CF0", [c.get("text") for c in (body3.get("chats") or [])])

        # Custom non-preset LoRa params (use_preset=False, different spread_factor) must NOT combine
        addr_custom = "66:77:88:99:AA:BB"
        mi_c = mesh_pb2.FromRadio()
        mi_c.my_info.my_node_num = 0x66778899
        lora_c = mesh_pb2.FromRadio()
        lora_c.config.lora.region = 1
        lora_c.config.lora.use_preset = False
        lora_c.config.lora.bandwidth = 250
        lora_c.config.lora.spread_factor = 7
        lora_c.config.lora.coding_rate = 5
        self.mt.CACHE.ingest(addr_custom, mi_c.SerializeToString())
        self.mt.CACHE.ingest(addr_custom, lora_c.SerializeToString())
        self.mt.CACHE.ingest(addr_custom, self._make_channel_fr(0, 1, "", b"\x01"))
        self.mt.CACHE.ingest(addr_custom, self._make_text_fr(0x66778899, 0xFFFFFFFF, 0, 81011, "Custom SF7 Isolated", now_s + 55))
        code4, body4 = self._request("GET", "/api/v1/chats")
        self.assertEqual(code4, 200)
        self.assertNotIn("Custom SF7 Isolated", [c.get("text") for c in (body4.get("chats") or [])])

    def test_request_radio_history_send_data_nonzero_id_and_sf_targets(self):
        # Without any discovered S&F router, must send 0 RF packets (never broadcast ^all!)
        iface_empty = _FakeRadioIface(my_num=0x15BD0C0B)
        res_empty = self.mt._request_radio_history_detailed(
            iface_empty,
            label="NoSF",
            window_min=720,
            max_msgs=42,
            channel=1,
            addr="AA:BB:CC:DD:EE:01",
        )
        self.assertFalse(res_empty["ok"])
        self.assertTrue(res_empty.get("localOnly"))
        self.assertEqual(iface_empty.sent_data, [], "Must NEVER transmit STORE_FORWARD_APP to ^all when no S&F server is discovered")

        # Register discovered S&F router nodes in hub S&F state
        sf_pkt = mesh_pb2.MeshPacket()
        setattr(sf_pkt, "from", 0xCAFEBABE)
        sf_obj = storeforward_pb2.StoreAndForward()
        sf_obj.rr = storeforward_pb2.StoreAndForward.RequestResponse.ROUTER_HEARTBEAT
        self.hub._note_sf_packet_v6("AA:BB:CC:DD:EE:01", sf_pkt, sf_obj)

        iface = _FakeRadioIface(my_num=0x15BD0C0B)
        res = self.mt._request_radio_history_detailed(
            iface,
            label="Node8B2A",
            window_min=720,
            max_msgs=42,
            channel=1,
            addr="AA:BB:CC:DD:EE:01",
        )
        self.assertTrue(res["ok"])
        self.assertNotIn("^all", res["targets"])
        self.assertEqual(res["targets"], ["!cafebabe"])
        self.assertEqual(len(iface.sent_data), 1)
        self.assertTrue(all(pid > 0 for pid in res["packetIds"]))
        for sd in iface.sent_data:
            self.assertEqual(sd["portNum"], portnums_pb2.PortNum.STORE_FORWARD_APP)
            self.assertEqual(sd["channelIndex"], 1)
            self.assertEqual(sd["destinationId"], 0xCAFEBABE)
            decoded_sf = storeforward_pb2.StoreAndForward()
            decoded_sf.ParseFromString(sd["payload"])
            self.assertEqual(decoded_sf.rr, storeforward_pb2.StoreAndForward.RequestResponse.CLIENT_HISTORY)
            self.assertEqual(decoded_sf.history.window, 720)
            got_max = getattr(decoded_sf.history, "history_messages", 0) or getattr(decoded_sf.history, "max_messages", 0)
            self.assertEqual(got_max, 42)
        self.assertGreater(iface._history_sync_until, time.time())
        self.assertGreater(iface._fast_until, time.time())
        self.assertTrue(iface.should_read)
        self.assertTrue(iface._wake_rx.is_set())

        # _sendToRadio fallback without sendData must still produce non-zero packet.id (unicast target)
        sent_to_radio = []
        class _SendToRadioOnly:
            def getMyNodeInfo(self):
                return {"num": 0x15BD0C0B}
            def _sendToRadio(self, tr):
                sent_to_radio.append(tr)

        ok_fb = self.mt.request_radio_history(_SendToRadioOnly(), label="Fallback", window_min=60, max_msgs=10, addr="AA:BB:CC:DD:EE:01")
        self.assertTrue(ok_fb)
        self.assertGreaterEqual(len(sent_to_radio), 1)
        self.assertGreater(sent_to_radio[0].packet.id, 0)
        self.assertEqual(sent_to_radio[0].packet.to, 0xCAFEBABE)

        # Register second S&F server; partial target failure must not negate successful unicast S&F request
        sf_pkt2 = mesh_pb2.MeshPacket()
        setattr(sf_pkt2, "from", 0xBEEFCAFE)
        self.hub._note_sf_packet_v6("AA:BB:CC:DD:EE:01", sf_pkt2, sf_obj)

        class _FailSecondSendIface(_FakeRadioIface):
            def sendData(self, payload, destinationId="^all", **kw):
                if destinationId != 0xCAFEBABE:
                    raise RuntimeError("Target node unreachable")
                return super().sendData(payload, destinationId=destinationId, **kw)

        iface_p = _FailSecondSendIface(my_num=0x15BD0C0B)
        res_p = self.mt._request_radio_history_detailed(iface_p, label="Partial", addr="AA:BB:CC:DD:EE:01")
        self.assertTrue(res_p["ok"])
        self.assertEqual(res_p["targets"], ["!cafebabe"])
        self.assertTrue(res_p.get("warnings"))

    def test_post_api_history_sync_multi_radio_sf_status_and_404(self):
        # Disconnected -> 404 structured JSON
        code_404, body_404 = self._request("POST", "/api/history/sync", {})
        self.assertEqual(code_404, 404)
        self.assertFalse(body_404["ok"])
        self.assertIn("combinedChats", body_404)
        self.assertIn("warning", body_404)

        # Attach active BLE + standby USB with cached chats
        addr_ble = "E7:97:8E:46:8B:2A"
        addr_usb = "COM7"
        now_s = int(time.time()) - 60
        self.mt.CACHE.ingest(addr_ble, self._make_channel_fr(0, 1, "LongFast", b"\x01"))
        self.mt.CACHE.ingest(addr_usb, self._make_channel_fr(0, 1, "LongFast", b"\x01"))
        self.mt.CACHE.ingest(addr_ble, self._make_text_fr(0x11112222, 0xFFFFFFFF, 0, 82001, "BLE Log Entry", now_s))
        self.mt.CACHE.ingest(addr_usb, self._make_text_fr(0x22223333, 0xFFFFFFFF, 0, 82002, "USB Log Entry", now_s + 5))

        iface_ble = _FakeRadioIface(my_num=0x15BD0C0B, short_name="8B2A", long_name="Node8B2A")
        iface_usb = _FakeRadioIface(my_num=0x76BF3CF0, short_name="3CF0", long_name="Node3CF0")
        self._attach_sessions([
            (addr_ble, "Node8B2A", "ble", iface_ble),
            (addr_usb, "Node3CF0", "usb", iface_usb),
        ])

        orig_waves = self.mt._schedule_ble_rx_waves
        waves_seen = []
        self.mt._schedule_ble_rx_waves = lambda ifc, delays=(1.2, 3.2): waves_seen.append((ifc, delays))
        try:
            # First sync with no S&F server detected -> structured warning explaining 0 RF packets sent
            code_ok, body_ok = self._request("POST", "/api/history/sync", {"windowMin": 360, "maxMessages": 50, "channel": 0})
            self.assertEqual(code_ok, 200)
            self.assertTrue(body_ok["ok"])
            self.assertEqual(len(body_ok["syncedRadios"]), 2)
            self.assertFalse(body_ok["sfAvailable"])
            self.assertGreaterEqual(body_ok["combinedChats"], 2)
            self.assertIn("No Store & Forward router", body_ok["warning"])
            self.assertIn("0 RF packets", body_ok["warning"])
            self.assertEqual(len(waves_seen), 2)
            self.assertEqual(len(iface_ble.sent_data), 0, "Must never transmit ^all S&F packet when no S&F router exists")
            self.assertEqual(len(iface_usb.sent_data), 0, "Must never transmit ^all S&F packet when no S&F router exists")

            # Inject S&F ROUTER_BUSY + ROUTER_TEXT_BROADCAST through CACHE.ingest and _on_iface_fromradio
            sf_fr_text = mesh_pb2.FromRadio()
            setattr(sf_fr_text.packet, "from", 0xCAFEBABE)
            sf_fr_text.packet.to = 0xFFFFFFFF
            sf_fr_text.packet.id = 82003
            sf_fr_text.packet.rx_time = now_s + 20
            sf_msg = storeforward_pb2.StoreAndForward()
            sf_msg.rr = storeforward_pb2.StoreAndForward.RequestResponse.ROUTER_TEXT_BROADCAST
            sf_msg.text = b"Recovered S&F Broadcast"
            sf_fr_text.packet.decoded.portnum = portnums_pb2.PortNum.STORE_FORWARD_APP
            sf_fr_text.packet.decoded.payload = sf_msg.SerializeToString()

            syn_fr, added_sf = self.mt.CACHE.ingest(addr_ble, sf_fr_text.SerializeToString())
            self.assertTrue(added_sf)
            self.assertEqual(syn_fr.packet.decoded.portnum, portnums_pb2.PortNum.TEXT_MESSAGE_APP)

            # Target single address while S&F server is available and clean
            code_one, body_one = self._request("POST", "/api/history/sync", {"address": addr_usb, "windowMin": 120})
            self.assertEqual(code_one, 200)
            self.assertTrue(body_one["ok"])
            self.assertEqual([r["address"] for r in body_one["syncedRadios"]], [addr_usb])
            self.assertTrue(body_one["sfAvailable"])
            self.assertIsNone(body_one["warning"])
            self.assertGreaterEqual(body_one["combinedChats"], 3)

            # Verify ROUTER_BUSY & ROUTER_ERROR scope to targeted radio and don't leak across radios
            sf_busy_pkt = mesh_pb2.MeshPacket()
            setattr(sf_busy_pkt, "from", 0xCAFEBABE)
            sf_busy = storeforward_pb2.StoreAndForward()
            sf_busy.rr = storeforward_pb2.StoreAndForward.RequestResponse.ROUTER_BUSY
            self.hub._note_sf_packet_v6(addr_ble, sf_busy_pkt, sf_busy)
            _, body_usb_clean = self._request("POST", "/api/history/sync", {"address": addr_usb})
            self.assertIsNone(body_usb_clean.get("warning"), "ROUTER_BUSY on BLE radio must not leak into USB-only sync")
            _, body_busy = self._request("POST", "/api/history/sync", {"address": addr_ble})
            self.assertIn("busy", (body_busy.get("warning") or "").lower())

            sf_err = storeforward_pb2.StoreAndForward()
            sf_err.rr = storeforward_pb2.StoreAndForward.RequestResponse.ROUTER_ERROR
            self.hub._note_sf_packet_v6(addr_ble, sf_busy_pkt, sf_err)
            _, body_err = self._request("POST", "/api/history/sync", {"address": addr_ble})
            self.assertIn("ROUTER_ERROR", body_err.get("warning") or "")

            # _note_sf_packet_v6 must not double-count identical recovered text packet ID
            before_cnt = int(((self.hub.get_sf_status_v6(addr_ble).get("radio") or {}).get("recoveredCount")) or 0)
            sf_dup_pkt = mesh_pb2.MeshPacket()
            setattr(sf_dup_pkt, "from", 0xCAFEBABE)
            sf_dup_pkt.id = 82999
            sf_dup_obj = storeforward_pb2.StoreAndForward()
            sf_dup_obj.rr = storeforward_pb2.StoreAndForward.RequestResponse.ROUTER_TEXT_BROADCAST
            sf_dup_obj.text = b"Dedup S&F Count"
            self.hub._note_sf_packet_v6(addr_ble, sf_dup_pkt, sf_dup_obj)
            self.hub._note_sf_packet_v6(addr_ble, sf_dup_pkt, sf_dup_obj)
            sf_st_after = self.hub.get_sf_status_v6(addr_ble)
            self.assertEqual(sf_st_after["radio"]["recoveredCount"], before_cnt + 1)

            # Missing explicit address -> 404
            code_miss, _ = self._request("POST", "/api/history/sync", {"address": "00:11:22:33:44:55"})
            self.assertEqual(code_miss, 404)
        finally:
            self.mt._schedule_ble_rx_waves = orig_waves

    def test_clean_ble_wait_connected_drain_and_bg_nodedb_preserves_history_window(self):
        addr = "E7:97:8E:46:8B:2A"
        b_inst = object.__new__(self.mt.CleanBLE)
        b_inst._addr = addr
        b_inst._label = "Node8B2A"
        b_inst._epoch = self.mt.cancel_epoch
        b_inst._rx_count = 0
        b_inst._last_rx = time.time()
        b_inst._last_cfg_rx = time.time()
        b_inst._use_fast_cache = False
        b_inst._hydrated = False
        b_inst._bg_sync_active = False
        b_inst._fast_until = 0.0
        b_inst._history_sync_until = 0.0
        b_inst._gatt_ready = threading.Event()
        b_inst.isConnected = threading.Event()
        b_inst.failure = None
        b_inst.nodesByNum = {}

        # 1. _waitConnected sets brief ~6s post-handshake drain window instead of clearing _fast_until
        self.mt.mode = "auto"
        b_inst.isConnected.set()
        t_before = time.time()
        b_inst._waitConnected()
        self.assertGreaterEqual(b_inst._fast_until, t_before + 5.0)

        # 2. BG_NODEDB_CONFIG_ID completion must NOT truncate active _history_sync_until window
        orig_super_hfr = self.mt.mb.BLEInterface._handleFromRadio
        orig_flush = self.mt.CACHE.flush_disk
        flush_calls = []
        self.mt.mb.BLEInterface._handleFromRadio = lambda s, b: None
        self.mt.CACHE.flush_disk = lambda *a, **kw: flush_calls.append(True)
        try:
            b_inst._bg_sync_active = True
            hist_deadline = time.time() + 22.0
            b_inst._history_sync_until = hist_deadline
            b_inst._fast_until = time.time() + 66.0

            bg_done = mesh_pb2.FromRadio()
            bg_done.config_complete_id = self.mt.BG_NODEDB_CONFIG_ID
            b_inst._handleFromRadio(bg_done.SerializeToString())

            self.assertFalse(b_inst._bg_sync_active)
            self.assertAlmostEqual(b_inst._fast_until, hist_deadline, delta=0.2)

            # When no history window is active, BG_NODEDB_CONFIG_ID resets _fast_until to 0.0
            b_inst._bg_sync_active = True
            b_inst._history_sync_until = 0.0
            b_inst._fast_until = time.time() + 10.0
            b_inst._handleFromRadio(bg_done.SerializeToString())
            self.assertEqual(b_inst._fast_until, 0.0)

            # 3. Incoming new TEXT_MESSAGE_APP packet triggers prompt CACHE.flush_disk()
            n_flushes_before = len(flush_calls)
            raw_txt = self._make_text_fr(0x11223344, 0xFFFFFFFF, 0, 83001, "BLE Fast Flush Msg", int(time.time()))
            b_inst._handleFromRadio(raw_txt)
            self.assertGreater(len(flush_calls), n_flushes_before)
        finally:
            self.mt.mb.BLEInterface._handleFromRadio = orig_super_hfr
            self.mt.CACHE.flush_disk = orig_flush

    def test_serial_interface_hook_tcp_validation_usb_backfill_and_live_hook(self):
        self.assertTrue(getattr(self.mt.ms.SerialInterface, "_mm_wrapped", False))

        # SSRF / unsafe TCP targets must still be blocked cleanly
        with self.assertRaises(ValueError):
            self.mt.ms.SerialInterface(devPath="/dev/tcp/127.0.0.1:80")
        with self.assertRaises(ValueError):
            self.mt.ms.SerialInterface(devPath="tcp:169.254.169.254:4403")

        events = []
        class _FakeTCP:
            def __init__(self, hostname="", portNumber=4403, connectNow=True, **kwargs):
                events.append(("tcp_init", hostname, portNumber, connectNow))
                self.localNode = _FakeLocalNode()
                self._my = 0x33445566
            def _handleFromRadio(self, b):
                events.append(("tcp_hfr", len(b)))
            def connect(self):
                events.append(("tcp_connect", self._mm_usb_hooked))
            def waitForConfig(self):
                events.append(("tcp_wait", self._mm_usb_hooked))
                fr_pkt = TestR14SyncHistoryAndPowerExt._make_text_fr(0x11111111, 0xFFFFFFFF, 0, 84001, "Initial Queued TCP Msg", int(time.time()))
                self._handleFromRadio(fr_pkt)
            def getMyNodeInfo(self):
                return {"num": self._my}
            def close(self):
                pass

        class _FakeUsbRaw:
            def __init__(self, devPath=None, connectNow=True, **kwargs):
                events.append(("usb_init", devPath, connectNow))
                self.devPath = devPath
                self.localNode = _FakeLocalNode()
                self._my = 0x778899AA
            def _handleFromRadio(self, b):
                events.append(("usb_hfr", len(b)))
            def connect(self):
                events.append(("usb_connect", getattr(self, "_mm_usb_hooked", False)))
            def waitForConfig(self):
                events.append(("usb_wait", getattr(self, "_mm_usb_hooked", False)))
                fr_pkt = TestR14SyncHistoryAndPowerExt._make_text_fr(0x22222222, 0xFFFFFFFF, 0, 84002, "Initial Queued USB Msg", int(time.time()))
                self._handleFromRadio(fr_pkt)
            def getMyNodeInfo(self):
                return {"num": self._my}
            def close(self):
                pass

        orig_tcp = self.mt.TCPInterface
        orig_orig_serial = self.mt._OrigSerialInterface
        orig_timer = self.mt.threading.Timer
        orig_save = self.mt.save_known
        self.mt.TCPInterface = _FakeTCP
        self.mt._OrigSerialInterface = _FakeUsbRaw
        self.mt.threading.Timer = lambda *a, **kw: type("_NoopT", (), {"start": lambda s: None})()
        self.mt.save_known = lambda *a, **kw: None
        try:
            tcp_iface = self.mt.ms.SerialInterface(devPath="/dev/tcp/192.168.1.50:4403")
            self.assertTrue(tcp_iface._mm_usb_hooked)
            self.assertEqual(events[0], ("tcp_init", "192.168.1.50", 4403, False))
            self.assertIn(("tcp_wait", True), events)
            ce_tcp = self.mt.CACHE.data.get("/dev/tcp/192.168.1.50:4403") or {}
            self.assertEqual(len(ce_tcp.get("messages") or []), 1)

            # _on_iface_fromradio must prefer iface._addr (/DEV/TCP/...) over raw IP key in _ifaces_by_addr
            with self.hub._lock:
                self.hub._ifaces_by_addr["192.168.1.50"] = tcp_iface
                self.hub._ifaces_by_addr["/DEV/TCP/192.168.1.50:4403"] = tcp_iface
            tcp_pkt = self._make_text_fr(0x11111111, 0xFFFFFFFF, 0, 84003, "TCP Scope Priority Msg", int(time.time()))
            self.hub._on_iface_fromradio(tcp_iface, tcp_pkt)
            with self.hub._lock:
                tcp_saved = [
                    m for arr in self.hub._chat_store.values() for m in arr
                    if m.get("text") == "TCP Scope Priority Msg"
                ]
            self.assertEqual(len(tcp_saved), 1)
            self.assertEqual(tcp_saved[0].get("radioAddr"), "/DEV/TCP/192.168.1.50:4403")

            usb_iface, usb_info = self.mt._open_candidate({"type": "usb", "address": "COM77", "name": "USB77"}, epoch_snap=0)
            self.assertEqual(usb_info["type"], "usb")
            self.assertIn(("usb_connect", True), events)
            self.assertIn(("usb_wait", True), events)
            ce_usb = self.mt.CACHE.data.get("COM77") or {}
            self.assertTrue(ce_usb.get("my_info"))
            self.assertIn("0", ce_usb.get("channels") or {})
            self.assertIn("lora", ce_usb.get("configs") or {})
            self.assertEqual(len(ce_usb.get("messages") or []), 1)
        finally:
            self.mt.TCPInterface = orig_tcp
            self.mt._OrigSerialInterface = orig_orig_serial
            self.mt.threading.Timer = orig_timer
            self.mt.save_known = orig_save

    def test_sticky_ext_power_and_solar_v_unlatching_and_no_timestamp_flapping(self):
        node_num = 0x15BD0C0B
        node_id = "!15bd0c0b"
        addr = "E7:97:8E:46:8B:2A"
        t0 = int(time.time()) - 2400

        # Step 1: Radio starts plugged in / solar (two packets per Meshtastic oneof: device_metrics batt=101 + power_metrics solarV=5.85)
        pkt1_dm = mesh_pb2.MeshPacket()
        setattr(pkt1_dm, "from", node_num)
        pkt1_dm.rx_time = t0
        tel1_dm = telemetry_pb2.Telemetry()
        tel1_dm.device_metrics.battery_level = 101
        tel1_dm.device_metrics.voltage = 4.26
        pkt1_dm.decoded.portnum = portnums_pb2.PortNum.TELEMETRY_APP
        pkt1_dm.decoded.payload = tel1_dm.SerializeToString()

        pkt1_pm = mesh_pb2.MeshPacket()
        setattr(pkt1_pm, "from", node_num)
        pkt1_pm.rx_time = t0 + 1
        tel1_pm = telemetry_pb2.Telemetry()
        tel1_pm.power_metrics.ch1_voltage = 5.85
        pkt1_pm.decoded.portnum = portnums_pb2.PortNum.TELEMETRY_APP
        pkt1_pm.decoded.payload = tel1_pm.SerializeToString()

        with self.mt.CACHE._lock:
            e = self.mt.CACHE._ensure(addr)
            self.mt.CACHE._update_node_from_packet_locked(e, pkt1_dm, addr=addr)
            self.mt.CACHE._update_node_from_packet_locked(e, pkt1_pm, addr=addr)

        self.assertTrue(self.mt.POWER_METRICS_LIVE[node_num]["extPower"])
        self.assertAlmostEqual(self.mt.POWER_METRICS_LIVE[node_num]["solarV"], 5.85, places=2)

        # Step 2: Radio is unplugged -> newer battery-only packet arrives (battery=100, voltage=4.165)
        pkt2 = mesh_pb2.MeshPacket()
        setattr(pkt2, "from", node_num)
        pkt2.rx_time = t0 + 1800
        tel2 = telemetry_pb2.Telemetry()
        tel2.device_metrics.battery_level = 100
        tel2.device_metrics.voltage = 4.165
        pkt2.decoded.portnum = portnums_pb2.PortNum.TELEMETRY_APP
        pkt2.decoded.payload = tel2.SerializeToString()

        with self.mt.CACHE._lock:
            e = self.mt.CACHE._ensure(addr)
            self.mt.CACHE._update_node_from_packet_locked(e, pkt2, addr=addr)

        pm_after = self.mt.POWER_METRICS_LIVE[node_num]
        self.assertFalse(pm_after["extPower"])
        self.assertIsNone(pm_after.get("solarV"))

        # _radio_summary must also reflect unplugged extPower=False even if iface node entry had stale batt=101
        iface = _FakeRadioIface(my_num=node_num)
        iface.nodesByNum[node_num]["lastHeard"] = t0
        iface.nodesByNum[node_num]["deviceMetrics"] = {"batteryLevel": 101, "voltage": 4.25}
        summ = self.mt._radio_summary(addr, {"iface": iface, "info": {"name": "8B2A", "type": "ble"}})
        self.assertFalse(summ["extPower"])
        self.assertEqual(summ["battery"], 100)
        self.assertAlmostEqual(summ["voltage"], 4.165, places=3)

        # dump_maps + build_all_nodes_payload must clear stale prev_d["extPower"] / prev_d["solarV"] in mesh-nodes.json
        iface.nodesByNum[node_num]["position"] = {"latitudeI": 400000000, "longitudeI": -740000000}
        self._attach_sessions([(addr, "Node8B2A", "ble", iface)])
        self.mt.write_json(self.mt.NODES_OUT, {
            "updated": t0,
            "nodes": [{
                "id": node_id,
                "num": node_num,
                "name": "Node8B2A",
                "shortName": "8B2A",
                "lat": 40.0,
                "lon": -74.0,
                "battery": 100,
                "voltage": 4.24,
                "extPower": True,
                "solarV": 5.85,
                "_pwr_ts": t0,
                "lastHeard": t0,
            }],
        })
        self.mt.dump_maps(iface)

        with open(self.mt.NODES_OUT, "r", encoding="utf-8") as nf:
            nodes_out = json.load(nf)
        by_nid = {n["id"]: n for n in (nodes_out.get("nodes") or [])}
        self.assertIn(node_id, by_nid)
        self.assertFalse(by_nid[node_id]["extPower"])
        self.assertIsNone(by_nid[node_id].get("solarV"))

        all_payload = self.mt.build_all_nodes_payload()
        by_nid_all = {n["id"]: n for n in (all_payload.get("nodes") or [])}
        self.assertFalse(by_nid_all[node_id]["extPower"])
        self.assertIsNone(by_nid_all[node_id].get("solarV"))

        # _record_power_sample & _sanitize_power_samples must prevent timestamp flapping
        nid_hist = "!99aabbcc"
        self.mt._record_power_sample(addr, nid_hist, t0, pct=100, v=4.17, ext_power=False)
        self.mt._record_power_sample(addr, nid_hist, t0 - 300, pct=95, v=4.12, ext_power=False)
        self.mt._record_power_sample(addr, nid_hist, t0 + 60, pct=100, v=4.17, ext_power=False)
        hist_arr = self.mt._POWER_HISTORY_DATA[addr][nid_hist]
        self.assertEqual(len(hist_arr), 1)
        self.assertEqual(hist_arr[0]["ts"], t0)
        repaired_arr = self.mt._sanitize_power_samples([
            {"ts": t0 + 99999999, "pct": 50},
            {"ts": 1000, "pct": 50},
            {"ts": t0, "pct": 100, "v": 4.25, "solarV": 5.8, "extPower": True},
            {"ts": t0, "pct": 100, "v": 4.165, "extPower": False},
        ])
        self.assertEqual(len(repaired_arr), 1)
        self.assertFalse(repaired_arr[0]["extPower"])
        self.assertIsNone(repaired_arr[0].get("solarV"))

        # Unplugging 101 -> 100 within < 900s (small voltage drop < 0.015V) must unlatch solarV/extPower
        # AND non-telemetry TEXT packet must NOT let stale peer cache overwrite fresh battery telemetry
        node_num_u = 0x76BF3CF0
        node_id_u = "!76bf3cf0"
        addr_act = "44:B1:76:BF:3C:F1"
        addr_peer = "AA:BB:CC:DD:EE:99"
        t_u = int(time.time()) - 1200

        # Peer cache holds STALE battery=101, voltage=4.25 at t_u - 3600
        ni_stale = mesh_pb2.FromRadio()
        ni_stale.node_info.num = node_num_u
        ni_stale.node_info.user.id = node_id_u
        ni_stale.node_info.user.short_name = "3CF0"
        ni_stale.node_info.position.latitude_i = 431751170
        ni_stale.node_info.position.longitude_i = -775684100
        ni_stale.node_info.last_heard = t_u - 3600
        ni_stale.node_info.device_metrics.battery_level = 101
        ni_stale.node_info.device_metrics.voltage = 4.25
        self.mt.CACHE.ingest(addr_peer, ni_stale.SerializeToString())

        # Active node receives batt=101 (4.19V) + solarV=5.85, then 120s later batt=100 (4.18V)
        with self.mt.CACHE._lock:
            e_act = self.mt.CACHE._ensure(addr_act)
            p_dm1 = mesh_pb2.MeshPacket()
            setattr(p_dm1, "from", node_num_u)
            p_dm1.rx_time = t_u
            t_dm1 = telemetry_pb2.Telemetry()
            t_dm1.device_metrics.battery_level = 101
            t_dm1.device_metrics.voltage = 4.19
            p_dm1.decoded.portnum = portnums_pb2.PortNum.TELEMETRY_APP
            p_dm1.decoded.payload = t_dm1.SerializeToString()
            self.mt.CACHE._update_node_from_packet_locked(e_act, p_dm1, addr=addr_act)

            p_pm1 = mesh_pb2.MeshPacket()
            setattr(p_pm1, "from", node_num_u)
            p_pm1.rx_time = t_u + 1
            t_pm1 = telemetry_pb2.Telemetry()
            t_pm1.power_metrics.ch1_voltage = 5.85
            p_pm1.decoded.portnum = portnums_pb2.PortNum.TELEMETRY_APP
            p_pm1.decoded.payload = t_pm1.SerializeToString()
            self.mt.CACHE._update_node_from_packet_locked(e_act, p_pm1, addr=addr_act)

            p_dm2 = mesh_pb2.MeshPacket()
            setattr(p_dm2, "from", node_num_u)
            p_dm2.rx_time = t_u + 120
            t_dm2 = telemetry_pb2.Telemetry()
            t_dm2.device_metrics.battery_level = 100
            t_dm2.device_metrics.voltage = 4.18
            p_dm2.decoded.portnum = portnums_pb2.PortNum.TELEMETRY_APP
            p_dm2.decoded.payload = t_dm2.SerializeToString()
            self.mt.CACHE._update_node_from_packet_locked(e_act, p_dm2, addr=addr_act)

        lpm_u = self.mt.POWER_METRICS_LIVE[node_num_u]
        self.assertFalse(lpm_u["extPower"], "Transitioning 101->100 within <900s must clear extPower")
        self.assertIsNone(lpm_u.get("solarV"), "Transitioning 101->100 within <900s must clear stale solarV")

        # Now clear POWER_METRICS_LIVE (simulating restart) and emit a TEXT packet so LIVE_PACKET_META[node_num_u]['ts'] is newer
        # Active cache has fresh t_u+120 (100%, 4.18V), peer cache has stale t_u-3600 (101%, 4.25V)
        self.mt.CACHE.ingest(addr_act, self._make_text_fr(node_num_u, 0xFFFFFFFF, 0, 85001, "Text Ping", t_u + 300))
        ni_fresh = mesh_pb2.FromRadio()
        ni_fresh.node_info.num = node_num_u
        ni_fresh.node_info.user.id = node_id_u
        ni_fresh.node_info.user.short_name = "3CF0"
        ni_fresh.node_info.position.latitude_i = 431751170
        ni_fresh.node_info.position.longitude_i = -775684100
        ni_fresh.node_info.last_heard = t_u + 120
        ni_fresh.node_info.device_metrics.battery_level = 100
        ni_fresh.node_info.device_metrics.voltage = 4.18
        self.mt.CACHE.ingest(addr_act, ni_fresh.SerializeToString())
        self.mt.POWER_METRICS_LIVE.clear()

        # Seed stale mesh-nodes.json at same timestamp with extPower=True -> must heal to False
        self.mt.write_json(self.mt.NODES_OUT, {
            "updated": t_u + 120,
            "nodes": [{
                "id": node_id_u,
                "num": node_num_u,
                "name": "Node3CF0",
                "shortName": "3CF0",
                "lat": 43.175117,
                "lon": -77.56841,
                "battery": 100,
                "voltage": 4.18,
                "extPower": True,
                "solarV": None,
                "lastHeard": t_u + 120,
            }],
        })
        all_p2 = self.mt.build_all_nodes_payload()
        u_rec = next(n for n in all_p2["nodes"] if n["id"] == node_id_u)
        self.assertFalse(u_rec["extPower"], "Stale peer cache + text LIVE_PACKET_META must not revert fresh 4.18V to extPower=True")
        self.assertAlmostEqual(u_rec["voltage"], 4.18, places=2)

    def test_ui_power_chart_colors_switcher_sync_button_and_postmessage_bridge(self):
        with open(os.path.join(REPO_ROOT, "ui", "index.html"), "r", encoding="utf-8") as f:
            ui_html = f.read()

        # Switcher UI_HTML checks
        self.assertIn("id=\"syncHistMsg\"", self.mt.UI_HTML)
        self.assertIn("async function syncHist(addr,btn)", self.mt.UI_HTML)
        self.assertIn("syncHist(window._usb[", self.mt.UI_HTML)
        self.assertIn("syncHist(window._tcp[", self.mt.UI_HTML)
        self.assertIn("syncHist(window._cn[", self.mt.UI_HTML)
        self.assertIn("meshmaps-chats-updated", self.mt.UI_HTML)

        # Desktop index.html safe postMessage forwarding to #mmFrameChat
        self.assertIn("ev.data.type === 'meshmaps-chats-updated'", ui_html)
        self.assertIn("mmFrameChat", ui_html)

        # Power chart stroke parity checks on projPath and vNormLine
        m_accent = re.search(r"const accentHex = info\.isSolar \? '#fbbf24' : \(info\.pct <= 20 \? '#ef4444' : '#38bdf8'\);", ui_html)
        self.assertIsNotNone(m_accent)
        m_proj = re.search(r"const projPath = isIndefinite\s*\n\s*\? `([^`]+)`\s*\n\s*: `([^`]+)`;", ui_html)
        self.assertIsNotNone(m_proj)
        self.assertNotIn("#38bdf8", m_proj.group(0))
        self.assertIn("${accentHex}", m_proj.group(1))
        self.assertIn("${accentHex}", m_proj.group(2))

        m_vnorm = re.search(r"const vNormLine = \(isFlat100 \|\| histVolts\.length >= 2\)\s*\n\s*\? ([^\n]+)", ui_html)
        self.assertIsNotNone(m_vnorm)
        self.assertNotIn("#fbbf24", m_vnorm.group(1))
        self.assertIn("stroke=\"${accentHex}\"", m_vnorm.group(1))

        m_btail = re.search(r"const battTail = info\.isSolar\s*\n\s*\? `([^`]+)`\s*\n\s*: `([^`]+)`;", ui_html)
        self.assertIsNotNone(m_btail)
        self.assertNotIn("#38bdf8", m_btail.group(0))
        self.assertIn("stroke=\"${accentHex}\"", m_btail.group(2))

        # Execute the extracted accentHex + projPath + vNormLine expressions in Node VM if node is installed
        node_bin = shutil.which("node")
        if node_bin:
            script = (
                "const vm = require('vm'), assert = require('assert');\n"
                "function evalSnippet(info, isIndefinite) {\n"
                "  const curX = 180, curY = 25, endX = 240, padL = 24, isFlat100 = true;\n"
                "  const yForV = (v) => 30, projEndV = 4.1, vNormCoords = [[30,20],[180,25]];\n"
                f"  const accentExpr = {json.dumps(m_accent.group(0))};\n"
                f"  const projExpr = {json.dumps(m_proj.group(0))};\n"
                f"  const vnormExpr = {json.dumps('const vNormLine = ' + m_vnorm.group(1) + ';')};\n"
                "  const ctx = { info, isIndefinite, curX, curY, endX, padL, isFlat100, yForV, projEndV, vNormCoords };\n"
                "  vm.runInNewContext(accentExpr + '\\n' + projExpr + '\\n' + vnormExpr + '\\n__res = { accentHex, projPath, vNormLine };', ctx);\n"
                "  return ctx.__res;\n"
                "}\n"
                "const rSolar = evalSnippet({ isSolar: true, pct: 95, volts: 4.18 }, true);\n"
                "assert.strictEqual(rSolar.accentHex, '#fbbf24');\n"
                "assert(rSolar.projPath.includes('stroke=\"#fbbf24\"'));\n"
                "assert(!rSolar.projPath.includes('stroke=\"#38bdf8\"'));\n"
                "assert(rSolar.vNormLine.includes('stroke=\"#fbbf24\"'));\n"
                "const rBatt = evalSnippet({ isSolar: false, pct: 78, volts: 4.02 }, false);\n"
                "assert.strictEqual(rBatt.accentHex, '#38bdf8');\n"
                "assert(rBatt.projPath.includes('stroke=\"#38bdf8\"'));\n"
                "assert(rBatt.vNormLine.includes('stroke=\"#38bdf8\"'));\n"
                "const rLow = evalSnippet({ isSolar: false, pct: 15, volts: 3.55 }, false);\n"
                "assert.strictEqual(rLow.accentHex, '#ef4444');\n"
                "assert(rLow.projPath.includes('stroke=\"#ef4444\"'));\n"
                "assert(rLow.vNormLine.includes('stroke=\"#ef4444\"'));\n"
            )
            proc = subprocess.run([node_bin, "-e", script], capture_output=True, text=True, timeout=10)
            self.assertEqual(proc.returncode, 0, msg=f"Node VM check failed:\n{proc.stderr}\n{proc.stdout}")


if __name__ == "__main__":
    unittest.main()
