import io
import json
import os
import sys
import threading
import time
import unittest
from types import SimpleNamespace

from meshtastic.protobuf import (
    channel_pb2,
    localonly_pb2,
    mesh_pb2,
    portnums_pb2,
    storeforward_pb2,
)

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge_test_helper import REPO_ROOT, load_bridge_modules


def _run_coro_sync(coro):
    try:
        while True:
            coro.send(None)
    except StopIteration as stop:
        return stop.value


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


class _MockLocalNode:
    def __init__(self, sf_enabled=False):
        ch0 = channel_pb2.Channel()
        ch0.index = 0
        ch0.role = 1
        ch0.settings.name = "LongFast"
        ch0.settings.psk = b"\x01"
        self.channels = [ch0]
        self.localConfig = localonly_pb2.LocalConfig()
        self.moduleConfig = localonly_pb2.LocalModuleConfig()
        if hasattr(self.moduleConfig, "store_forward"):
            self.moduleConfig.store_forward.enabled = bool(sf_enabled)


class _MockTxIface:
    def __init__(self, my_num=0x15BD0C0B, sf_enabled=False):
        self._my_num = int(my_num)
        self.myInfo = mesh_pb2.MyNodeInfo()
        self.myInfo.my_node_num = self._my_num
        self.localNode = _MockLocalNode(sf_enabled=sf_enabled)
        self.nodesByNum = {
            self._my_num: {
                "num": self._my_num,
                "user": {"id": f"!{self._my_num:08x}", "shortName": "8B2A", "longName": "Roof_8b2a"},
            },
            0x55667788: {
                "num": 0x55667788,
                "user": {"id": "!55667788", "shortName": "PEER", "longName": "Personal Peer"},
            },
        }
        self._closing = False
        self._fast_until = 0.0
        self._history_sync_until = 0.0
        self.should_read = False
        self._wake_rx = threading.Event()
        self.sent_texts = []
        self.sent_data = []
        self._next_id = 510000

    def getMyNodeInfo(self):
        return {"num": self._my_num, "user": {"id": f"!{self._my_num:08x}"}}

    def sendText(self, text, destinationId="^all", wantAck=True, channelIndex=0, **kwargs):
        self._next_id += 1
        pid = self._next_id
        self.sent_texts.append({
            "id": pid,
            "text": text,
            "dest": destinationId,
            "wantAck": wantAck,
            "channel": channelIndex,
            "kwargs": dict(kwargs),
        })
        mp = mesh_pb2.MeshPacket()
        mp.id = pid
        setattr(mp, "from", self._my_num)
        mp.to = 0xFFFFFFFF if destinationId == "^all" else int(destinationId)
        mp.channel = int(channelIndex)
        mp.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
        mp.decoded.payload = text.encode("utf-8")
        return mp

    def sendData(self, payload, destinationId="^all", portNum=0, wantAck=False, wantResponse=False, channelIndex=0, hopLimit=3):
        self._next_id += 1
        pid = self._next_id
        self.sent_data.append({
            "id": pid,
            "dest": destinationId,
            "portNum": portNum,
            "channel": channelIndex,
            "payload": bytes(payload),
        })
        mp = mesh_pb2.MeshPacket()
        mp.id = pid
        return mp

    def close(self):
        self._closing = True


class TestR16AckRetrySfAndPiBle(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mt, cls.hub = load_bridge_modules()
        cls.hub.wrap_http_handler(cls.mt.MeshMapsHandler)

    def _reset(self):
        with self.mt.lock:
            self.mt.sessions.clear()
            self.mt.active_addr = None
            self.mt.mode = "disconnected"
        with self.mt.CACHE._lock:
            self.mt.CACHE.data.clear()
            self.mt.CACHE._dirty = True
        self.mt.CACHE.flush_disk()
        self.mt._LAST_HISTORY_SYNC.clear()
        with self.hub._lock:
            self.hub._chat_store.clear()
            self.hub._raw_cfg_by_addr.clear()
            self.hub._ifaces_by_addr.clear()
            self.hub._status_hint.clear()
            self.hub._mm_chat_ram_cache_v6["key"] = None
            self.hub._mm_chat_ram_cache_v6["chats"] = []
        with self.hub._mm_sf_lock_v6:
            self.hub._mm_sf_state_v6["servers"].clear()
            self.hub._mm_sf_state_v6["by_radio"].clear()
            self.hub._mm_sf_state_v6.pop("seen_text_keys", None)

    def setUp(self):
        self._orig_alive = self.mt._iface_alive
        self._reset()

    def tearDown(self):
        self.mt._iface_alive = self._orig_alive
        self._reset()

    def _attach(self, addr="E7:97:8E:46:8B:2A", iface=None):
        ifc = iface or _MockTxIface()
        ifc._addr = addr
        with self.mt.lock:
            self.mt.mode = "connected"
            self.mt.active_addr = addr
            self.mt.sessions[addr] = {
                "iface": ifc,
                "info": {"name": "Roof_8b2a", "address": addr, "type": "ble"},
                "started": time.time(),
            }
        with self.hub._lock:
            self.hub._status_hint["connected"] = True
            self.hub._status_hint["active_addr"] = addr
            self.hub._ifaces_by_addr[addr.upper()] = ifc
        self.mt._iface_alive = lambda obj: obj is ifc
        return addr, ifc

    def _req(self, method, path, body=None):
        data = json.dumps(body).encode("utf-8") if body is not None else b""
        hdrs = f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n"
        if data:
            hdrs += f"Content-Type: application/json\r\nContent-Length: {len(data)}\r\n"
        hdrs += "Connection: close\r\n\r\n"
        sock = _InProcessSock(hdrs.encode("ascii") + data)
        srv = type("Srv", (), {"server_name": "127.0.0.1", "server_port": 8651})()
        self.mt.MeshMapsHandler(sock, ("127.0.0.1", 55901), srv)
        raw = sock.wfile.getvalue()
        head_b, _, body_b = raw.partition(b"\r\n\r\n")
        code = int(head_b.split(b"\r\n", 1)[0].decode("ascii").split()[1])
        return code, json.loads(body_b.decode("utf-8"))

    @staticmethod
    def _make_routing_fr(from_num, req_id, err_reason):
        fr = mesh_pb2.FromRadio()
        setattr(fr.packet, "from", int(from_num))
        fr.packet.id = int(req_id) + 999
        fr.packet.decoded.portnum = portnums_pb2.PortNum.ROUTING_APP
        fr.packet.decoded.request_id = int(req_id)
        rt = mesh_pb2.Routing()
        rt.error_reason = int(err_reason)
        fr.packet.decoded.payload = rt.SerializeToString()
        return fr.SerializeToString()

    def test_zero_unsolicited_store_forward_broadcasts(self):
        addr = "E7:97:8E:46:8B:2A"
        ifc = _MockTxIface(sf_enabled=True)
        self.assertFalse(
            self.mt._should_sync_history_on_connect(ifc, addr, min_age_sec=0.0),
            "_should_sync_history_on_connect must never transmit unsolicited S&F RF packets on connect",
        )
        res = self.mt._request_radio_history_detailed(ifc, label="Roof_8b2a", addr=addr)
        self.assertFalse(res["ok"])
        self.assertTrue(res.get("localOnly"))
        self.assertEqual(ifc.sent_data, [], "Must send 0 S&F RF packets when no S&F server is registered")

    def test_broadcast_vs_dm_routing_ack_mesh_ack_and_in_place_retry(self):
        addr, ifc = self._attach()
        peer_num = 0x55667788
        my_num = ifc._my_num

        # 1. Broadcast TX -> wantAck=True, initial delivery="sent"
        code, res_b = self._req("POST", "/api/chat/send", {"text": "Broadcast ping", "channel": 0, "destId": "^all"})
        self.assertEqual(code, 200)
        self.assertTrue(ifc.sent_texts[-1]["wantAck"], "Broadcasts must request firmware implicit mesh ACK")
        bcast_id = int(res_b["msg"]["id"])
        self.assertEqual(res_b["msg"]["delivery"], "sent")

        # Implicit mesh ACK (err=0) -> broadcast becomes "ack"
        self.mt.CACHE.ingest(addr, self._make_routing_fr(my_num, bcast_id, 0))
        _, chats = self._req("GET", "/api/v1/chats")
        bcast_row = next(c for c in chats["chats"] if c["id"] == bcast_id)
        self.assertEqual(bcast_row["delivery"], "ack")

        # 2. Direct Message TX -> mesh relay ACK vs recipient ACK vs failed retry
        code, res_dm = self._req("POST", "/api/chat/send", {"text": "Hello personal node", "channel": 0, "destId": "!55667788"})
        self.assertEqual(code, 200)
        dm_id = int(res_dm["msg"]["id"])
        self.assertEqual(res_dm["msg"]["delivery"], "sent")

        # Local/relay implicit ACK (from != target) -> "mesh_ack", NOT "ack"!
        self.mt.CACHE.ingest(addr, self._make_routing_fr(my_num, dm_id, 0))
        _, chats2 = self._req("GET", "/api/v1/chats")
        dm_row = next(c for c in chats2["chats"] if c["id"] == dm_id)
        self.assertEqual(dm_row["delivery"], "mesh_ack", "Implicit relay ACK must report mesh_ack, not direct ack")

        # Subsequent timeout/MAX_RETRANSMIT (err=5) must preserve "mesh_ack" (mesh DID relay it)
        self.mt.CACHE.ingest(addr, self._make_routing_fr(my_num, dm_id, 5))
        _, chats3 = self._req("GET", "/api/v1/chats")
        dm_row3 = next(c for c in chats3["chats"] if c["id"] == dm_id)
        self.assertEqual(dm_row3["delivery"], "mesh_ack")

        # Direct ACK from recipient (from == peer_num, err=0) upgrades "mesh_ack" -> "ack"
        self.mt.CACHE.ingest(addr, self._make_routing_fr(peer_num, dm_id, 0))
        _, chats4 = self._req("GET", "/api/v1/chats")
        dm_row4 = next(c for c in chats4["chats"] if c["id"] == dm_id)
        self.assertEqual(dm_row4["delivery"], "ack")

        # 3. Unacked DM failure -> "nak", then retry with replaceId removes old bubble in-place
        code, res_fail = self._req("POST", "/api/chat/send", {"text": "Retryable DM", "channel": 0, "destId": "!55667788"})
        self.assertEqual(code, 200)
        fail_id = int(res_fail["msg"]["id"])
        self.mt.CACHE.ingest(addr, self._make_routing_fr(my_num, fail_id, 5))
        _, chats5 = self._req("GET", "/api/v1/chats")
        fail_row = next(c for c in chats5["chats"] if c["id"] == fail_id)
        self.assertEqual(fail_row["delivery"], "nak")

        # Bad replaceId rejected
        bad_code, _ = self._req("POST", "/api/chat/send", {"text": "Retryable DM", "channel": 0, "destId": "!55667788", "replaceId": "bad"})
        self.assertEqual(bad_code, 400)

        # Valid retry with same text & replaceId replaces failed entry cleanly without duplicate or dedup reuse
        code_r, res_r = self._req("POST", "/api/chat/send", {"text": "Retryable DM", "channel": 0, "destId": "!55667788", "replaceId": fail_id})
        self.assertEqual(code_r, 200)
        new_id = int(res_r["msg"]["id"])
        self.assertNotEqual(new_id, fail_id)
        self.assertEqual(res_r["msg"]["delivery"], "sent")

        _, chats6 = self._req("GET", "/api/v1/chats")
        retry_rows = [c for c in chats6["chats"] if c["text"] == "Retryable DM"]
        self.assertEqual([c["id"] for c in retry_rows], [new_id], "Retrying failed message must replace old ID in-place")
        cached_ids = [m["id"] for m in (self.mt.CACHE.data.get(addr, {}).get("messages") or [])]
        self.assertNotIn(fail_id, cached_ids)
        self.assertIn(new_id, cached_ids)

    def test_linux_bluez_bonded_fallback_timeout_and_missing_dbus(self):
        orig_linux = self.mt._IS_LINUX_HOST
        orig_dbus = self.mt._DBUS_SOCKET_EXISTS
        orig_has_ble = self.mt._HAS_BLE_ADAPTER
        orig_sys = self.mt.sys
        orig_scanner = self.mt._OrigBleakScanner
        orig_managed = self.mt._get_bluez_managed_objects
        orig_client = self.mt.mb.BLEClient
        try:
            self.mt._IS_LINUX_HOST = True
            self.mt.sys = SimpleNamespace(platform="linux")
            self.mt._DBUS_SOCKET_EXISTS = True
            self.mt._HAS_BLE_ADAPTER = True
            self.mt._open_ble_window(30.0)
            self.mt._invalidate_live_ble_device("E7:97:8E:46:8B:2A")
            self.mt._invalidate_live_ble_device("11:22:33:44:55:66")

            scan_calls = []

            class _SpyScanner:
                @classmethod
                async def find_device_by_address(cls, addr, *a, **kw):
                    scan_calls.append(addr)
                    return None

            self.mt._OrigBleakScanner = _SpyScanner

            async def _managed_objs():
                return {
                    "/org/bluez/hci0/dev_E7_97_8E_46_8B_2A": {
                        "org.bluez.Device1": {
                            "Address": "E7:97:8E:46:8B:2A",
                            "Name": "🗿_8b2a",
                            "Connected": False,
                            "Paired": True,
                            "Bonded": True,
                        }
                    },
                    "/org/bluez/hci0/dev_11_22_33_44_55_66": {
                        "org.bluez.Device1": {
                            "Address": "11:22:33:44:55:66",
                            "Name": "UnbondedNode",
                            "Connected": False,
                            "Paired": False,
                            "Bonded": False,
                        }
                    },
                }

            self.mt._get_bluez_managed_objects = _managed_objs

            # Bonded device resolves after scan miss via BlueZ Device1 fallback
            dev_bonded = _run_coro_sync(
                self.mt._WifiSafeBleScanner.find_device_by_address("E7:97:8E:46:8B:2A", timeout=10.0)
            )
            self.assertIsNotNone(dev_bonded, "Paired/bonded BlueZ Device1 must resolve in Step 4 fallback")
            self.assertEqual(dev_bonded.address, "E7:97:8E:46:8B:2A")
            self.assertEqual(dev_bonded.details.get("path"), "/org/bluez/hci0/dev_E7_97_8E_46_8B_2A")
            self.assertEqual(len(scan_calls), 1, "Step 1 must scan first before bonded fallback when Connected=False")

            # Unbonded off-air device still returns None
            dev_unbonded = _run_coro_sync(
                self.mt._WifiSafeBleScanner.find_device_by_address("11:22:33:44:55:66", timeout=10.0)
            )
            self.assertIsNone(dev_unbonded, "Unbonded off-air BlueZ Device1 must return None")

            # CleanBLE.connect uses >= 18.0s timeout on Linux BlueZ
            captured_kw = []

            class _FakeLinuxClient:
                def __init__(self, target, **kw):
                    captured_kw.append(dict(kw))
                    self.bleak_client = None

                def connect(self):
                    return None

                def disconnect(self):
                    pass

                def close(self):
                    pass

            self.mt.mb.BLEClient = _FakeLinuxClient
            self.mt.mode = "manual"
            inst = self.mt.CleanBLE.__new__(self.mt.CleanBLE)
            inst._aborted_by_user = False
            inst._closing = False
            inst._gatt_ready = threading.Event()
            inst._wake_rx = threading.Event()
            inst._addr = "E7:97:8E:46:8B:2A"
            inst._label = "🗿_8b2a"
            inst._epoch = self.mt.cancel_epoch
            inst._allow_scan = True
            inst._use_fast_cache = False
            inst.connect("E7:97:8E:46:8B:2A")
            self.assertGreaterEqual(captured_kw[-1]["timeout"], 18.0)

            # Missing D-Bus socket raises clear error immediately (not misleading off-air error)
            self.mt._HAS_BLE_ADAPTER = False
            with self.assertRaises(RuntimeError) as cm:
                inst.connect("E7:97:8E:46:8B:2A")
            self.assertIn("D-Bus", str(cm.exception))

            # Verify standalone GHCR compose mounts D-Bus + NET_ADMIN/NET_RAW for Pi BLE
            with open(os.path.join(REPO_ROOT, "docker-compose.ghcr.yml"), "r", encoding="utf-8") as cf:
                ghcr_src = cf.read()
            self.assertRegex(ghcr_src, r"(?m)^\s*-\s*/var/run/dbus:/var/run/dbus\s*$")
            self.assertRegex(ghcr_src, r"(?m)^\s*-\s*NET_ADMIN\s*$")
            self.assertRegex(ghcr_src, r"(?m)^\s*-\s*NET_RAW\s*$")
        finally:
            self.mt._IS_LINUX_HOST = orig_linux
            self.mt._DBUS_SOCKET_EXISTS = orig_dbus
            self.mt._HAS_BLE_ADAPTER = orig_has_ble
            self.mt.sys = orig_sys
            self.mt._OrigBleakScanner = orig_scanner
            self.mt._get_bluez_managed_objects = orig_managed
            self.mt.mb.BLEClient = orig_client
            self.mt._invalidate_live_ble_device("E7:97:8E:46:8B:2A")
            self.mt._invalidate_live_ble_device("11:22:33:44:55:66")


if __name__ == "__main__":
    unittest.main(verbosity=2)
