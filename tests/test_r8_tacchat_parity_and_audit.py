import ast
import base64
import io
import json
import os
import re
import sys
import tempfile
import threading
import time
import unittest
from types import ModuleType, SimpleNamespace

from meshtastic.protobuf import (
    channel_pb2,
    config_pb2,
    localonly_pb2,
    mesh_pb2,
    module_config_pb2,
    portnums_pb2,
)

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge_test_helper import REPO_ROOT, load_bridge_modules

BRIDGE_DIR = os.path.join(REPO_ROOT, "bridge")
RF_ENGINE_DIR = os.path.join(REPO_ROOT, "rf-engine")


def _read(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


class _MockLocalNode:
    def __init__(self, fail_write_exc=None):
        ch0 = channel_pb2.Channel()
        ch0.index = 0
        ch0.role = 1
        ch0.settings.name = "LongFast"
        ch0.settings.psk = b"\x01"
        self.channels = [ch0]
        self.localConfig = localonly_pb2.LocalConfig()
        self.moduleConfig = localonly_pb2.LocalModuleConfig()
        self.fail_write_exc = fail_write_exc
        self.written_configs = []
        self.owner_calls = []
        self.admin_calls = []
        self.canned_messages = "Copy|Ack"
        self.in_tx = False
        self.tx_commits = 0

    def beginSettingsTransaction(self):
        self.in_tx = True

    def commitSettingsTransaction(self):
        self.in_tx = False
        self.tx_commits += 1

    def writeChannel(self, idx):
        self.admin_calls.append(("writeChannel", idx))

    def writeConfig(self, section):
        if self.fail_write_exc is not None:
            raise self.fail_write_exc
        self.written_configs.append(section)

    def setOwner(self, long_name=None, short_name=None, is_licensed=False, is_unmessagable=None):
        self.owner_calls.append((long_name, short_name, is_licensed, is_unmessagable))

    def set_canned_message(self, message):
        self.canned_messages = str(message)

    def get_canned_message(self):
        return self.canned_messages


class _MockIface:
    _NEXT_ID = 910000100

    def __init__(self, my_num=0x11223344, local_node=None):
        self._my_num = my_num
        self.localNode = local_node if local_node is not None else _MockLocalNode()
        self.sent_texts = []
        self.nodesByNum = {
            my_num: {
                "num": my_num,
                "user": {"id": f"!{my_num:08x}", "shortName": "BASE", "longName": "Base Node", "role": "ROUTER"},
                "position": {"latitude": 43.15, "longitude": -77.61},
                "lastHeard": int(time.time()),
            },
            0x55667788: {
                "num": 0x55667788,
                "user": {"id": "!55667788", "shortName": "PEER", "longName": "Peer Node", "role": "CLIENT"},
                "position": {"latitude": 43.16, "longitude": -77.62},
                "lastHeard": int(time.time()),
            },
        }

    def getMyNodeInfo(self):
        return {"num": self._my_num}

    def sendText(self, text, destinationId="^all", wantAck=True, channelIndex=0, **kwargs):
        self.sent_texts.append({"text": text, "dest": destinationId, "ch": channelIndex, "kwargs": dict(kwargs)})
        _MockIface._NEXT_ID += 1
        mp = mesh_pb2.MeshPacket()
        mp.id = _MockIface._NEXT_ID
        setattr(mp, "from", self._my_num)
        mp.to = 0xFFFFFFFF if destinationId == "^all" else int(destinationId)
        mp.channel = int(channelIndex)
        mp.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
        mp.decoded.payload = text.encode("utf-8")
        if "replyId" in kwargs and kwargs["replyId"]:
            mp.decoded.reply_id = int(kwargs["replyId"])
        return mp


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


def _load_rf_modules():
    """Import rf_engine & relay_planner in-process, stubbing container-only libs if absent."""
    added_stubs = []
    if RF_ENGINE_DIR not in sys.path:
        sys.path.insert(0, RF_ENGINE_DIR)

    for pkg in ("contourpy", "numpy", "PIL", "PIL.Image", "PIL.ImageDraw"):
        try:
            __import__(pkg)
        except ImportError:
            stub = ModuleType(pkg)
            if pkg == "PIL":
                stub.Image = ModuleType("PIL.Image")
                stub.ImageDraw = ModuleType("PIL.ImageDraw")
            elif pkg == "numpy":
                stub.ndarray = object
            sys.modules[pkg] = stub
            added_stubs.append(pkg)

    import rf_engine
    import relay_planner

    return rf_engine, relay_planner, added_stubs


class TestR8TacChatParityAndAudit(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mt, cls.hub = load_bridge_modules()
        cls.hub.wrap_http_handler(cls.mt.MeshMapsHandler)

    def setUp(self):
        with self.mt.lock:
            self.mt.sessions.clear()
            self.mt.active_addr = None
        with self.mt.CACHE._lock:
            self.mt.CACHE.data.clear()
            self.mt.CACHE._dirty = True
        self.mt.CACHE.flush_disk()
        with self.hub._lock:
            self.hub._chat_store.clear()
            self.hub._raw_cfg_by_addr.clear()
            self.hub._ifaces_by_addr.clear()
            self.hub._status_hint.clear()
            self.hub._mm_chat_ram_cache_v6["key"] = None
            self.hub._mm_chat_ram_cache_v6["chats"] = []
            self.hub._mm_rc_mtime_cache_v6["mtime"] = 0
            self.hub._mm_rc_mtime_cache_v6["data"] = {}
        data_dir = getattr(self.mt, "_DATA_DIR", os.environ.get("MESHMAPS_DATA_DIR", ""))
        chat_log = os.path.join(data_dir, "mesh-chat-log.json") if data_dir else ""
        if chat_log and os.path.exists(chat_log):
            try:
                os.remove(chat_log)
            except OSError:
                pass

    def _request(self, handler_cls, method, path, body=None, port=8651):
        data = json.dumps(body).encode("utf-8") if body is not None else b""
        hdrs = f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n"
        if data:
            hdrs += f"Content-Type: application/json\r\nContent-Length: {len(data)}\r\n"
        hdrs += "Connection: close\r\n\r\n"
        sock = _InProcessSock(hdrs.encode("ascii") + data)
        cls_srv = type("Srv", (), {"server_name": "127.0.0.1", "server_port": port})()
        handler_cls(sock, ("127.0.0.1", 55555), cls_srv)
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

    def _attach_session(self, iface=None, addr="AA:BB:CC:DD:EE:81", name="MockR8"):
        if iface is None:
            iface = _MockIface()
        with self.mt.lock:
            self.mt.active_addr = addr
            self.mt.sessions[addr] = {
                "iface": iface,
                "info": {"name": name, "address": addr, "type": "ble"},
                "started": time.time(),
            }
        with self.hub._lock:
            self.hub._status_hint["connected"] = True
            self.hub._status_hint["active_addr"] = addr
            self.hub._ifaces_by_addr[addr] = iface
        self._orig_alive = self.mt._iface_alive
        self.mt._iface_alive = lambda ifc: ifc is iface
        return addr, iface

    def _detach_session(self):
        if hasattr(self, "_orig_alive"):
            self.mt._iface_alive = self._orig_alive
        with self.mt.lock:
            self.mt.sessions.clear()
            self.mt.active_addr = None
        with self.hub._lock:
            self.hub._status_hint.clear()
            self.hub._ifaces_by_addr.clear()

    # ------------------------------------------------------------------
    # 1. Self-reply blocking in bridge/mesh_talker.py POST /api/chat/send
    # ------------------------------------------------------------------
    def test_bridge_chat_send_blocks_self_reply_with_400(self):
        addr, iface = self._attach_session()
        try:
            # A. Send own message -> 200
            code, ok_res = self._request(self.mt.MeshMapsHandler, "POST", "/api/chat/send", {
                "text": "My base broadcast",
                "channel": 0,
                "destId": "^all",
            })
            self.assertEqual(code, 200)
            own_id = int((ok_res.get("msg") or {}).get("id") or 0)
            self.assertGreater(own_id, 0)
            tx_count_before = len(iface.sent_texts)

            # B. Attempt to reply to own sent message -> HTTP 400 before sendText
            code_self, err_self = self._request(self.mt.MeshMapsHandler, "POST", "/api/chat/send", {
                "text": "Self reply should fail",
                "channel": 0,
                "destId": "^all",
                "replyId": own_id,
            })
            self.assertEqual(code_self, 400, f"Expected 400 on self-reply, got {code_self}: {err_self}")
            self.assertFalse(err_self.get("ok"))
            self.assertRegex(str(err_self.get("error") or ""), r"own message|self", re.I)
            self.assertEqual(len(iface.sent_texts), tx_count_before, "Self-reply must not call iface.sendText")

            # C. Cached FromRadio packet authored by local my_num -> also HTTP 400
            self_fr = mesh_pb2.FromRadio()
            setattr(self_fr.packet, "from", iface._my_num)
            self_fr.packet.to = 0xFFFFFFFF
            self_fr.packet.id = 55443322
            self_fr.packet.rx_time = int(time.time())
            self_fr.packet.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
            self_fr.packet.decoded.payload = b"Cached self packet"
            self.mt.CACHE.ingest(addr, self_fr.SerializeToString())
            self.mt.CACHE.flush_disk()
            with self.hub._lock:
                self.hub._mm_chat_ram_cache_v6["key"] = None
                self.hub._mm_rc_mtime_cache_v6["mtime"] = 0

            code_cached, err_cached = self._request(self.mt.MeshMapsHandler, "POST", "/api/chat/send", {
                "text": "Self reply to cached packet",
                "channel": 0,
                "destId": "^all",
                "replyId": 55443322,
            })
            self.assertEqual(code_cached, 400, f"Expected 400 for cached self packet reply, got {code_cached}: {err_cached}")
            self.assertEqual(len(iface.sent_texts), tx_count_before)

            # D. Peer packet reply -> HTTP 200
            peer_fr = mesh_pb2.FromRadio()
            setattr(peer_fr.packet, "from", 0x55667788)
            peer_fr.packet.to = 0xFFFFFFFF
            peer_fr.packet.id = 66554433
            peer_fr.packet.rx_time = int(time.time())
            peer_fr.packet.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
            peer_fr.packet.decoded.payload = b"Peer packet"
            self.mt.CACHE.ingest(addr, peer_fr.SerializeToString())
            self.mt.CACHE.flush_disk()

            code_peer, ok_peer = self._request(self.mt.MeshMapsHandler, "POST", "/api/chat/send", {
                "text": "Valid reply to peer",
                "channel": 0,
                "destId": "^all",
                "replyId": 66554433,
            })
            self.assertEqual(code_peer, 200)
            self.assertTrue(ok_peer.get("ok"))
        finally:
            self._detach_session()

    # ------------------------------------------------------------------
    # 2. commitSettingsTransaction try/finally & config parity with hasattr guards
    # ------------------------------------------------------------------
    def test_bridge_config_transaction_try_finally_and_parity_hasattr_guards(self):
        # A. SystemExit inside writeConfig must still execute commitSettingsTransaction in finally
        failing_ln = _MockLocalNode(fail_write_exc=SystemExit(1))
        failing_iface = _MockIface(local_node=failing_ln)
        self._attach_session(iface=failing_iface)
        try:
            code, res = self._request(self.mt.MeshMapsHandler, "POST", "/api/radio-config", {
                "lora": {"hopLimit": 4},
            })
            self.assertIn(code, (400, 501))
            self.assertFalse(res.get("ok"))
            self.assertFalse(failing_ln.in_tx, "commitSettingsTransaction() must run in finally after writeConfig SystemExit")
            self.assertGreaterEqual(failing_ln.tx_commits, 1)
        finally:
            self._detach_session()

        # B. Parity fields & hasattr compatibility guards on older protobuf schemas
        ln = _MockLocalNode()
        iface = _MockIface(local_node=ln)
        self._attach_session(iface=iface)
        try:
            code_get, res_get = self._request(self.mt.MeshMapsHandler, "GET", "/api/radio-config")
            self.assertEqual(code_get, 200)
            cfg = res_get.get("config") or {}
            self.assertIn("gpsFormat", cfg.get("display") or {})

            # Post full parity payload (including fields that may or may not exist in older meshtastic pb2)
            parity_patch = {
                "display": {"gpsFormat": 2, "screenOnSecs": 60},
                "lora": {
                    "hopLimit": 4,
                    "ignoreIncoming": [0x11223344],
                    "femLnaMode": 1,
                    "serialHalOnly": True,
                },
                "network": {"enabledProtocols": 1, "addressMode": 0},
                "telemetry": {
                    "healthMeasurementEnabled": True,
                    "healthUpdateInterval": 300,
                    "healthScreenEnabled": True,
                    "airQualityScreenEnabled": True,
                },
                "mqtt": {
                    "enabled": True,
                    "mapReportingEnabled": True,
                    "mapReportSettings": {
                        "publishIntervalSecs": 1800,
                        "positionPrecision": 12,
                        "shouldReportLocation": True,
                    },
                },
                "cannedMessage": {
                    "enabled": True,
                    "inputbrokerEventCw": 2,
                    "inputbrokerEventCcw": 3,
                    "inputbrokerEventPress": 1,
                },
                "remoteHardware": {
                    "enabled": True,
                    "availablePins": [{"gpioPin": 12, "name": "Pin12", "type": 1}],
                },
            }
            code_post, res_post = self._request(self.mt.MeshMapsHandler, "POST", "/api/radio-config", parity_patch)
            self.assertEqual(code_post, 200, f"Parity config save must succeed cleanly with hasattr guards: {res_post}")
            self.assertTrue(res_post.get("ok"))
            self.assertEqual(ln.localConfig.display.gps_format, 2)
            if hasattr(ln.localConfig.lora, "ignore_incoming"):
                self.assertEqual(list(ln.localConfig.lora.ignore_incoming), [0x11223344])
            if hasattr(ln.localConfig.lora, "fem_lna_mode"):
                self.assertEqual(ln.localConfig.lora.fem_lna_mode, 1)
            if hasattr(ln.localConfig.lora, "serial_hal_only"):
                self.assertTrue(ln.localConfig.lora.serial_hal_only)
            if hasattr(ln.moduleConfig.mqtt, "map_report_settings"):
                self.assertEqual(ln.moduleConfig.mqtt.map_report_settings.publish_interval_secs, 1800)

            # Channel moduleSettings.isMuted save & read
            code_ch, res_ch = self._request(self.mt.MeshMapsHandler, "POST", "/api/channels/save", {
                "index": 0,
                "role": 1,
                "name": "LongFast",
                "pskBase64": "AQ==",
                "uplinkEnabled": False,
                "downlinkEnabled": False,
                "positionPrecision": 32,
                "isMuted": True,
                "moduleSettings": {"positionPrecision": 32, "isMuted": True},
            })
            self.assertEqual(code_ch, 200, f"Channel save with isMuted failed: {res_ch}")
            if hasattr(ln.channels[0].settings.module_settings, "is_muted"):
                self.assertTrue(ln.channels[0].settings.module_settings.is_muted)
                code_ch_get, res_ch_get = self._request(self.mt.MeshMapsHandler, "GET", "/api/channels")
                self.assertEqual(code_ch_get, 200)
                ch0_out = (res_ch_get.get("channels") or [{}])[0]
                self.assertTrue(ch0_out.get("isMuted") or (ch0_out.get("moduleSettings") or {}).get("isMuted"))
        finally:
            self._detach_session()

    # ------------------------------------------------------------------
    # 3. Cross-radio isolation, standby DM preservation & USB+BLE history sync
    # ------------------------------------------------------------------
    def test_cross_radio_isolation_standby_dm_preservation_and_usb_ble_history_sync(self):
        addr_a = "AA:BB:CC:DD:EE:0A"
        addr_b = "AA:BB:CC:DD:EE:0B"
        num_a = 0xAAAAAAAA
        num_b = 0xBBBBBBBB
        now_s = int(time.time())

        # Seed radio A & radio B caches in CACHE (including MyInfo + channels so smart combining / isolation resolves in standby)
        for ad, nm_num in ((addr_a, num_a), (addr_b, num_b)):
            mi = mesh_pb2.FromRadio()
            mi.my_info.my_node_num = nm_num
            ch0_fr = mesh_pb2.FromRadio()
            ch0_fr.channel.index = 0
            ch0_fr.channel.role = 1
            ch0_fr.channel.settings.name = "LongFast"
            ch0_fr.channel.settings.psk = b"\x01"
            with self.mt.CACHE._lock:
                ce = self.mt.CACHE._ensure(ad)
                ce["my_info"] = base64.b64encode(mi.SerializeToString()).decode("ascii")
                ce.setdefault("channels", {})["0"] = base64.b64encode(ch0_fr.SerializeToString()).decode("ascii")
                self.mt.CACHE._dirty = True

        # Seed a mismatched Ch 2 private channel (Radio A private PSK vs Radio B disabled / different PSK)
        ch2_a_fr = mesh_pb2.FromRadio()
        ch2_a_fr.channel.index = 2
        ch2_a_fr.channel.role = 2
        ch2_a_fr.channel.settings.name = "OpsPriv"
        ch2_a_fr.channel.settings.psk = b"\x22" * 16
        ch2_b_fr = mesh_pb2.FromRadio()
        ch2_b_fr.channel.index = 2
        ch2_b_fr.channel.role = 0
        ch2_b_fr.channel.settings.name = "OtherNet"
        ch2_b_fr.channel.settings.psk = b"\x33" * 16
        with self.mt.CACHE._lock:
            self.mt.CACHE._ensure(addr_a).setdefault("channels", {})["2"] = base64.b64encode(ch2_a_fr.SerializeToString()).decode("ascii")
            self.mt.CACHE._ensure(addr_b).setdefault("channels", {})["2"] = base64.b64encode(ch2_b_fr.SerializeToString()).decode("ascii")
            self.mt.CACHE._dirty = True

        # Record a compatible Ch 0 broadcast, a mismatched Ch 2 broadcast, AND a DM on radio A
        self.hub.record_api_sent_chat(addr_a, num_a, "Radio A Ch0 Broadcast", ch_idx=0, dest_num=0xFFFFFFFF, pkt_id=71001, sender_name="RadioA")
        ch2_pkt = mesh_pb2.FromRadio()
        setattr(ch2_pkt.packet, "from", 0x55667788)
        ch2_pkt.packet.to = 0xFFFFFFFF
        ch2_pkt.packet.channel = 2
        ch2_pkt.packet.id = 71003
        ch2_pkt.packet.rx_time = now_s
        ch2_pkt.packet.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
        ch2_pkt.packet.decoded.payload = b"Radio A Ch2 Private Broadcast"
        self.mt.CACHE.ingest(addr_a, ch2_pkt.SerializeToString())

        dm_fr = mesh_pb2.FromRadio()
        setattr(dm_fr.packet, "from", 0x55667788)
        dm_fr.packet.to = num_a
        dm_fr.packet.id = 71002
        dm_fr.packet.rx_time = now_s
        dm_fr.packet.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
        dm_fr.packet.decoded.payload = b"Standby DM for Radio A"
        self.mt.CACHE.ingest(addr_a, dm_fr.SerializeToString())
        self.mt.CACHE.flush_disk()

        # Check Radio B combines compatible Ch 0 broadcast from Radio A (tagged to Radio A, outgoing=False),
        # while isolating mismatched Ch 2 private broadcast AND Radio A's foreign DM
        iface_b = _MockIface(my_num=num_b)
        self._attach_session(iface=iface_b, addr=addr_b, name="RadioB")
        try:
            with self.hub._lock:
                self.hub._mm_chat_ram_cache_v6["key"] = None
                self.hub._mm_rc_mtime_cache_v6["mtime"] = 0
            code_b, chats_b = self._request(self.mt.MeshMapsHandler, "GET", "/api/v1/chats")
            self.assertEqual(code_b, 200)
            chat_list_b = chats_b.get("chats") or []
            texts_b = [c.get("text") for c in chat_list_b]
            self.assertIn(
                "Radio A Ch0 Broadcast",
                texts_b,
                "Compatible Ch 0 broadcasts from Radio A must smartly combine into Radio B",
            )
            ch0_entry = next(c for c in chat_list_b if c.get("text") == "Radio A Ch0 Broadcast")
            self.assertFalse(ch0_entry.get("outgoing"), "Combined broadcast sent by Radio A must not appear outgoing on Radio B")
            self.assertEqual(ch0_entry.get("radioAddr"), addr_a)
            self.assertEqual((ch0_entry.get("radioId") or "").lower(), f"!{num_a:08x}")
            self.assertNotIn(
                "Radio A Ch2 Private Broadcast",
                texts_b,
                "Mismatched Ch 2 private broadcasts from Radio A must NOT cross-leak into Radio B",
            )
            self.assertNotIn(
                "Standby DM for Radio A",
                texts_b,
                "Foreign DMs for Radio A must NOT cross-leak into Radio B",
            )
        finally:
            self._detach_session()

        # Check Standby mode for Radio A preserves DM even without live session or when my_num comes from cache
        with self.mt.lock:
            self.mt.active_addr = addr_a
        with self.hub._lock:
            self.hub._status_hint["connected"] = False
            self.hub._status_hint["active_addr"] = addr_a
            self.hub._mm_chat_ram_cache_v6["key"] = None
            self.hub._mm_rc_mtime_cache_v6["mtime"] = 0
        code_a, chats_a = self._request(self.mt.MeshMapsHandler, "GET", "/api/v1/chats")
        self.assertEqual(code_a, 200)
        texts_a = [c.get("text") for c in (chats_a.get("chats") or [])]
        self.assertIn(
            "Standby DM for Radio A",
            texts_a,
            "Standby mode must preserve cached DMs for Radio A",
        )

        # USB + BLE shared history sync trigger parity in bridge/mesh_talker.py
        timers_started = []
        orig_timer = self.mt.threading.Timer
        orig_serial = self.mt.ms.SerialInterface
        orig_req_hist = self.mt.request_radio_history
        orig_save_known = self.mt.save_known
        try:
            class _FakeTimer:
                def __init__(self, interval, fn, *a, **kw):
                    timers_started.append((interval, fn))
                def start(self):
                    pass

            class _FakeSerial:
                def __init__(self, devPath=""):
                    self.devPath = devPath
                    self.localNode = _MockLocalNode()
                def _handleFromRadio(self, b):
                    pass
                def getMyNodeInfo(self):
                    return {"num": 0x33445566}

            self.mt.threading.Timer = _FakeTimer
            self.mt.ms.SerialInterface = _FakeSerial
            self.mt.save_known = lambda *a, **kw: None
            self.mt.request_radio_history = lambda *a, **kw: True

            iface_u, info_u = self.mt.connect_candidate({"type": "usb", "address": "COM99", "name": "USBTest"})
            self.assertEqual(info_u["type"], "usb")
            self.assertGreaterEqual(
                len(timers_started),
                1,
                "USB connect_candidate must schedule shared post-connect S&F history sync just like BLE",
            )
        finally:
            self.mt.threading.Timer = orig_timer
            self.mt.ms.SerialInterface = orig_serial
            self.mt.request_radio_history = orig_req_hist
            self.mt.save_known = orig_save_known

    # ------------------------------------------------------------------
    # 4. rf_engine find_vec_base retry, relay_planner 400 validation, os.replace guard
    # ------------------------------------------------------------------
    def test_rf_engine_vec_retry_relay_planner_400_and_os_replace_guard(self):
        rf_engine, relay_planner, added_stubs = _load_rf_modules()
        try:
            # A. find_vec_base must NOT poison active_vec_base = "" on transient failure
            orig_vec = rf_engine.active_vec_base
            orig_urlopen = rf_engine.urllib.request.urlopen
            rf_engine.active_vec_base = None
            calls = {"n": 0}

            def _flaky_urlopen(url, timeout=3):
                calls["n"] += 1
                if calls["n"] <= len(rf_engine.VEC_BASES):
                    raise OSError("tiles container starting up")

                class _Resp:
                    status = 200
                    def __enter__(self):
                        return self
                    def __exit__(self, *a):
                        return False
                    def read(self):
                        return b"MVT_TILE_" * 10

                return _Resp()

            try:
                rf_engine.urllib.request.urlopen = _flaky_urlopen
                first = rf_engine.find_vec_base()
                self.assertIsNone(first)
                self.assertIsNone(
                    rf_engine.active_vec_base,
                    "find_vec_base() must NOT permanently set active_vec_base = '' on transient failure",
                )
                second = rf_engine.find_vec_base()
                self.assertIsNotNone(second, "find_vec_base() must recover on subsequent call when tiles respond 200")
            finally:
                rf_engine.urllib.request.urlopen = orig_urlopen
                rf_engine.active_vec_base = orig_vec
                rf_engine._vec_last_probe_fail = 0.0

            # B. relay_planner.py returns HTTP 400 (not 500) on malformed query params
            for bad_qs in ("/?top=abc", "/?lat=notfloat&lon=-77.6", "/?lat=43.1&lon=bad"):
                code, err = self._request(relay_planner._PlannerHandler, "GET", bad_qs, port=8460)
                self.assertEqual(code, 400, f"Expected HTTP 400 for malformed query {bad_qs}, got {code}: {err}")
                self.assertFalse(err.get("ok"))

            # C. Idempotent os.replace guard between bridge/mesh_talker.py and bridge/trace_history.py
            import trace_history
            self.assertTrue(
                getattr(os.replace, "_mm_safe_replace", False),
                "os.replace wrapper must expose _mm_safe_replace idempotency marker",
            )
            with tempfile.TemporaryDirectory() as td:
                src_f = os.path.join(td, "a.tmp")
                dst_f = os.path.join(td, "b.json")
                with open(src_f, "w", encoding="utf-8") as f:
                    f.write("ok")
                os.replace(src_f, dst_f)
                self.assertEqual(_read(dst_f), "ok")
        finally:
            for mod in added_stubs:
                sys.modules.pop(mod, None)

    # ------------------------------------------------------------------
    # 5. AST check: zero unclosed bare open(...) leaks across bridge/ & rf-engine/
    # ------------------------------------------------------------------
    def test_ast_zero_unclosed_open_calls_in_bridge_and_rf_engine(self):
        target_dirs = [BRIDGE_DIR, RF_ENGINE_DIR]
        leaks = []

        for d in target_dirs:
            for fn in sorted(os.listdir(d)):
                if not fn.endswith(".py"):
                    continue
                fp = os.path.join(d, fn)
                src = _read(fp)
                tree = ast.parse(src, filename=fp)

                # Build parent map to inspect context of every open(...) call
                parents = {}
                for node in ast.walk(tree):
                    for child in ast.iter_child_nodes(node):
                        parents[child] = node

                # Pre-collect functions that have var.close() calls
                closed_vars_by_scope = {}
                for node in ast.walk(tree):
                    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        closed = set()
                        for sub in ast.walk(node):
                            if (
                                isinstance(sub, ast.Call)
                                and isinstance(sub.func, ast.Attribute)
                                and sub.func.attr == "close"
                                and isinstance(sub.func.value, ast.Name)
                            ):
                                closed.add(sub.func.value.id)
                        closed_vars_by_scope[node] = closed

                def _enclosing_func(n):
                    cur = n
                    while cur in parents:
                        cur = parents[cur]
                        if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef)):
                            return cur
                    return None

                for node in ast.walk(tree):
                    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "open":
                        p = parents.get(node)
                        # Allowed 1: `with open(...) as f:` (direct context_expr of ast.withitem)
                        if isinstance(p, ast.withitem) and p.context_expr is node:
                            continue
                        # Allowed 2: `var = open(...)` where `var.close()` exists in the enclosing function
                        if (
                            isinstance(p, ast.Assign)
                            and len(p.targets) == 1
                            and isinstance(p.targets[0], ast.Name)
                        ):
                            var_name = p.targets[0].id
                            ef = _enclosing_func(node)
                            if ef is not None and var_name in closed_vars_by_scope.get(ef, set()):
                                continue
                        # Allowed 3: process-lifetime sys.stdout/sys.stderr devnull redirect or _Tee log stream
                        if isinstance(p, ast.Assign) and len(p.targets) == 1 and isinstance(p.targets[0], ast.Attribute):
                            tgt = p.targets[0]
                            if isinstance(tgt.value, ast.Name) and tgt.value.id in ("sys", "_mm_sys") and tgt.attr in ("stdout", "stderr"):
                                continue
                            ef = _enclosing_func(node)
                            if (
                                ef is not None
                                and ef.name == "__init__"
                                and isinstance(tgt.value, ast.Name)
                                and tgt.value.id == "self"
                                and tgt.attr == "_f"
                                and os.path.basename(fp) == "mesh_talker.py"
                            ):
                                continue
                        seg = ast.get_source_segment(src, node) or "open(...)"
                        leaks.append(f"{os.path.relpath(fp, REPO_ROOT)}:{node.lineno}: {seg}")

        self.assertEqual(leaks, [], f"Unclosed bare open() calls detected:\n" + "\n".join(leaks))

    # ------------------------------------------------------------------
    # 6. AGENTS.md Guardrails check (BOM, LF/CRLF, CDN, COOLDOWN_SEC=34, CWE-113)
    # ------------------------------------------------------------------
    def test_agents_guardrails_bom_lf_cdn_cooldown_and_cwe113(self):
        scan_roots = ["ui", "bridge", "mobile/src", "mobile/static", "nginx", "rf-engine", "scripts", "tests"]
        text_exts = {".py", ".js", ".mjs", ".ts", ".html", ".css", ".yml", ".yaml", ".sh", ".template", ".ps1", ".bat", ".json", ".md"}
        skip_dirs = {"__pycache__", "node_modules", ".venv", "lib", "assets"}
        cdn_re = re.compile(
            r"https?://(?:cdn\.|unpkg\.com|cdn\.jsdelivr\.net|fonts\.googleapis\.com|fonts\.gstatic\.com|cdnjs\.cloudflare\.com)",
            re.I,
        )
        forbidden_hdr = re.compile(r"headers\.get|self\.path|urllib\.parse|req\.get|query")

        bom_bad, lf_bad, crlf_bad, cdn_bad, cwe113_bad = [], [], [], [], []
        for root in scan_roots:
            base = os.path.join(REPO_ROOT, root)
            if not os.path.isdir(base):
                continue
            for dp, dns, fns in os.walk(base):
                dns[:] = [d for d in dns if d not in skip_dirs]
                for fn in fns:
                    ext = os.path.splitext(fn)[1].lower()
                    if ext not in text_exts and fn != "Dockerfile":
                        continue
                    fp = os.path.join(dp, fn)
                    rel = os.path.relpath(fp, REPO_ROOT).replace("\\", "/")
                    with open(fp, "rb") as fb:
                        raw = fb.read()
                    if raw.startswith(b"\xef\xbb\xbf"):
                        bom_bad.append(rel)
                    if ext in (".ps1", ".bat"):
                        if b"\n" in raw and b"\r\n" not in raw:
                            crlf_bad.append(rel)
                    else:
                        if b"\r\n" in raw:
                            lf_bad.append(rel)
                    if rel.startswith(("ui/", "mobile/src/", "mobile/static/", "bridge/")):
                        txt = raw.decode("utf-8", errors="replace")
                        m = cdn_re.search(txt)
                        if m:
                            cdn_bad.append(f"{rel}: {m.group(0)}")
                    if ext == ".py" and rel.startswith(("bridge/", "rf-engine/")):
                        src = raw.decode("utf-8", errors="replace")
                        tree = ast.parse(src, filename=fp)
                        for n in ast.walk(tree):
                            if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == "send_header":
                                seg = ast.get_source_segment(src, n) or ""
                                if forbidden_hdr.search(seg):
                                    cwe113_bad.append(f"{rel}:{n.lineno}: {seg}")

        self.assertEqual(bom_bad, [], f"UTF-8 BOM found: {bom_bad}")
        self.assertEqual(lf_bad, [], f"CRLF found in non-.ps1/.bat: {lf_bad}")
        self.assertEqual(crlf_bad, [], f"Missing CRLF in .ps1/.bat: {crlf_bad}")
        self.assertEqual(cdn_bad, [], f"External CDN URLs found: {cdn_bad}")
        self.assertEqual(cwe113_bad, [], f"Potential CWE-113 header reflection: {cwe113_bad}")

        mt_src = _read(os.path.join(REPO_ROOT, "bridge", "mesh_talker.py"))
        ble_src = _read(os.path.join(REPO_ROOT, "mobile", "src", "ble-radio-manager.ts"))
        self.assertRegex(mt_src, r"COOLDOWN_SEC\s*=\s*34(?:\.0)?\b")
        self.assertRegex(ble_src, r"COOLDOWN_SEC\s*=\s*34\b")

    def test_rf_engine_fetch_bldg_tile_probe_cooldown_and_recovery(self):
        rf_engine, _, added_stubs = _load_rf_modules()
        orig_np = getattr(rf_engine, "np", None)
        if not hasattr(orig_np, "zeros"):
            class _FakeArr:
                def __init__(self, shape, dtype=None):
                    self.shape = shape
            fake_np = ModuleType("numpy")
            fake_np.zeros = lambda shape, dtype=None: _FakeArr(shape, dtype)
            fake_np.float32 = float
            fake_np.uint8 = int
            rf_engine.np = fake_np
        orig_vec = rf_engine.active_vec_base
        orig_urlopen = rf_engine.urllib.request.urlopen
        orig_dec = rf_engine.decode_mvt_tile_raster
        rf_engine.active_vec_base = None
        rf_engine._vec_last_probe_fail = 0.0
        rf_engine.bldg_cache.clear()
        probe_state = {"ok": False, "calls": 0}

        def _urlopen(url, timeout=1.5):
            probe_state["calls"] += 1
            if not probe_state["ok"]:
                raise OSError("404 Not Found")

            class _Resp:
                status = 200
                def __enter__(self):
                    return self
                def __exit__(self, *a):
                    return False
                def read(self):
                    return b"MVT_TILE_" * 10

            return _Resp()

        try:
            rf_engine.urllib.request.urlopen = _urlopen
            rf_engine.decode_mvt_tile_raster = lambda raw, out_px=256: ("B", "W", 23)

            for i in range(50):
                _, _, cnt = rf_engine.fetch_bldg_tile(14, 100 + i, 200 + i)
                self.assertEqual(cnt, 0)

            self.assertLessEqual(
                probe_state["calls"],
                len(rf_engine.VEC_BASES),
                f"50 consecutive fetch_bldg_tile misses must invoke probe at most once per cooldown window, got {probe_state['calls']} urlopen calls",
            )
            self.assertEqual(len(rf_engine.bldg_cache), 0, "bldg_cache must not be poisoned during probe failure")

            probe_state["ok"] = True
            self.assertIsNotNone(rf_engine.find_vec_base())
            self.assertEqual(rf_engine._vec_last_probe_fail, 0.0)
            _, _, cnt_after = rf_engine.fetch_bldg_tile(14, 100, 200)
            self.assertEqual(cnt_after, 23)
        finally:
            rf_engine.np = orig_np
            rf_engine.urllib.request.urlopen = orig_urlopen
            rf_engine.decode_mvt_tile_raster = orig_dec
            rf_engine.active_vec_base = orig_vec
            rf_engine._vec_last_probe_fail = 0.0
            rf_engine.bldg_cache.clear()
            for mod in added_stubs:
                sys.modules.pop(mod, None)


if __name__ == "__main__":
    unittest.main(verbosity=2)
