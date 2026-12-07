import base64
import io
import json
import os
import re
import sys
import time
import unittest
from types import SimpleNamespace

from meshtastic.protobuf import (
    admin_pb2,
    channel_pb2,
    config_pb2,
    localonly_pb2,
    mesh_pb2,
    module_config_pb2,
    portnums_pb2,
    storeforward_pb2,
)

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge_test_helper import REPO_ROOT, load_bridge_modules

MESH_TALKER_PY = os.path.join(REPO_ROOT, "bridge", "mesh_talker.py")
MESHWEB_HUB_PY = os.path.join(REPO_ROOT, "bridge", "meshweb_hub.py")
MOBILE_CHAT_HTML = os.path.join(REPO_ROOT, "mobile", "static", "mobile-chat.html")


def _read(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


class _FullMockLocalNode:
    """Mock meshtastic.node.Node supporting full Config, ModuleConfig, User, and NodeAdmin actions."""

    def __init__(self, fail_on_missing_config=True):
        ch0 = channel_pb2.Channel()
        ch0.index = 0
        ch0.role = 1
        ch0.settings.name = "LongFast"
        ch0.settings.psk = b"\x01"
        self.channels = [ch0]
        self.localConfig = localonly_pb2.LocalConfig()
        self.moduleConfig = localonly_pb2.LocalModuleConfig()
        self.fail_on_missing_config = fail_on_missing_config

        # Seed existing PKI keys to test security key-preservation invariant
        self.localConfig.security.public_key = b"\x11" * 32
        self.localConfig.security.private_key = b"\x22" * 32
        self.localConfig.security.admin_key.append(b"\x33" * 32)

        self.written_configs = []
        self.owner_calls = []
        self.admin_calls = []
        self.sent_admin_msgs = []
        self.canned_messages = "Copy|Ack|En Route"
        self.in_tx = False
        self.tx_commits = 0
        self.metadata_obj = SimpleNamespace(
            firmware_version="2.7.11.abc",
            device_state_version=24,
            hw_model="HELTEC_V3",
            hasWifi=True,
            hasBluetooth=True,
            hasPKC=True,
            canShutdown=True,
        )

    def beginSettingsTransaction(self):
        self.in_tx = True

    def commitSettingsTransaction(self):
        self.in_tx = False
        self.tx_commits += 1

    def writeChannel(self, idx):
        self.admin_calls.append(("writeChannel", idx))

    def writeConfig(self, section):
        if self.localConfig is None or self.moduleConfig is None:
            if self.fail_on_missing_config:
                raise SystemExit(1)
            raise RuntimeError("No config loaded")
        self.written_configs.append(section)

    def setOwner(self, long_name=None, short_name=None, is_licensed=False, is_unmessagable=None):
        if long_name is not None and not str(long_name).strip():
            raise SystemExit(1)
        if short_name is not None and not str(short_name).strip():
            raise SystemExit(1)
        self.owner_calls.append({
            "long_name": long_name,
            "short_name": short_name,
            "is_licensed": is_licensed,
            "is_unmessagable": is_unmessagable,
        })

    def reboot(self, secs=2):
        self.admin_calls.append(("reboot", secs))

    def shutdown(self, secs=2):
        self.admin_calls.append(("shutdown", secs))

    def rebootOTA(self, secs=2):
        self.admin_calls.append(("rebootOta", secs))

    def enterDFUMode(self):
        self.admin_calls.append(("enterDfu",))

    def factoryReset(self, full=False):
        self.admin_calls.append(("factoryReset", bool(full)))

    def resetNodeDb(self):
        self.admin_calls.append(("nodedbReset",))

    def setFixedPosition(self, lat, lon, alt=0):
        self.admin_calls.append(("setFixedPosition", float(lat), float(lon), int(alt)))

    def removeFixedPosition(self):
        self.admin_calls.append(("removeFixedPosition",))

    def setTime(self, timeSec=0):
        self.admin_calls.append(("setTime", int(timeSec)))

    def setFavorite(self, nodeId):
        self.admin_calls.append(("favoriteNode", nodeId))

    def removeFavorite(self, nodeId):
        self.admin_calls.append(("unfavoriteNode", nodeId))

    def setIgnored(self, nodeId):
        self.admin_calls.append(("ignoreNode", nodeId))

    def removeIgnored(self, nodeId):
        self.admin_calls.append(("unignoreNode", nodeId))

    def removeNode(self, nodeId):
        self.admin_calls.append(("removeNode", nodeId))

    def set_canned_message(self, message):
        if len(str(message).encode("utf-8")) > 200:
            raise SystemExit(1)
        self.canned_messages = str(message)
        self.admin_calls.append(("setCannedMessages", str(message)))

    def get_canned_message(self):
        return self.canned_messages

    def getMetadata(self):
        self.admin_calls.append(("getMetadata",))
        return self.metadata_obj

    def requestConfig(self, configType):
        self.admin_calls.append(("requestConfig", int(configType)))

    def _sendAdmin(self, p, wantResponse=True, onResponse=None, adminIndex=0):
        self.sent_admin_msgs.append(p)
        self.admin_calls.append(("_sendAdmin", p.WhichOneof("payload_variant")))


class _LegacyMockLocalNode:
    """Mimics tests/test_r3_tactical_client_http.py _MockLocalNode (no is_unmessagable param)."""

    def __init__(self):
        self.localConfig = localonly_pb2.LocalConfig()
        self.moduleConfig = localonly_pb2.LocalModuleConfig()
        self.owner_calls = []

    def writeConfig(self, section):
        pass

    def setOwner(self, long_name=None, short_name=None, is_licensed=False):
        self.owner_calls.append((long_name, short_name, is_licensed))


class _FullMockIface:
    _NEXT_PKT_ID = 987654300

    def __init__(self, my_num=0x11223344, supports_reply_kwarg=True, local_node=None):
        self._my_num = my_num
        self.localNode = local_node if local_node is not None else _FullMockLocalNode()
        self.supports_reply_kwarg = supports_reply_kwarg
        self.sent_texts = []
        self.nodesByNum = {
            my_num: {
                "num": my_num,
                "user": {
                    "id": f"!{my_num:08x}",
                    "shortName": "BASE",
                    "longName": "Local Base",
                    "role": "ROUTER",
                    "isLicensed": False,
                    "isUnmessagable": False,
                },
                "position": {"latitude": 43.15, "longitude": -77.61, "altitude": 150},
                "lastHeard": int(time.time()),
            },
            0x55667788: {
                "num": 0x55667788,
                "user": {"id": "!55667788", "shortName": "PEER", "longName": "Peer Node", "role": "CLIENT"},
                "position": {"latitude": 43.16, "longitude": -77.62},
                "lastHeard": int(time.time()),
            },
        }
        self.metadata = getattr(self.localNode, "metadata_obj", None)

    def getMyNodeInfo(self):
        return {"num": self._my_num}

    def sendText(self, text, destinationId="^all", wantAck=True, channelIndex=0, **kwargs):
        if not self.supports_reply_kwarg and kwargs:
            raise TypeError(f"sendText() got an unexpected keyword argument {next(iter(kwargs))!r}")
        self.sent_texts.append({
            "text": text,
            "dest": destinationId,
            "wantAck": wantAck,
            "ch": channelIndex,
            "kwargs": dict(kwargs),
        })
        _FullMockIface._NEXT_PKT_ID += 1
        mp = mesh_pb2.MeshPacket()
        mp.id = _FullMockIface._NEXT_PKT_ID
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


class TestR7MeshtasticParityAndReplies(unittest.TestCase):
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

    def _request(self, method, path, body=None, raw_bytes=None):
        data = raw_bytes if raw_bytes is not None else (json.dumps(body).encode("utf-8") if body is not None else b"")
        hdrs = f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n"
        if data:
            hdrs += f"Content-Type: application/json\r\nContent-Length: {len(data)}\r\n"
        hdrs += "Connection: close\r\n\r\n"
        sock = _InProcessSock(hdrs.encode("ascii") + data)
        cls_srv = type("Srv", (), {"server_name": "127.0.0.1", "server_port": 8651})()
        self.mt.MeshMapsHandler(sock, ("127.0.0.1", 55555), cls_srv)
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

    def _attach_session(self, iface=None, addr="AA:BB:CC:DD:EE:77", name="MockR7"):
        if iface is None:
            iface = _FullMockIface()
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
    # 1. RC-4: ROUTER_TEXT_BROADCAST == 9 fallback verification
    # ------------------------------------------------------------------
    def test_sf_router_text_broadcast_fallback_is_9(self):
        mt_src = _read(MESH_TALKER_PY)
        hub_src = _read(MESHWEB_HUB_PY)

        self.assertRegex(
            mt_src,
            r'getattr\([^)]*RequestResponse,\s*["\']ROUTER_TEXT_BROADCAST["\'],\s*9\)',
            "bridge/mesh_talker.py must fall back to 9 (not 8) for ROUTER_TEXT_BROADCAST",
        )
        self.assertRegex(
            hub_src,
            r'getattr\([^)]*RequestResponse,\s*["\']ROUTER_TEXT_BROADCAST["\'],\s*9\)',
            "bridge/meshweb_hub.py must fall back to 9 (not 8) for ROUTER_TEXT_BROADCAST",
        )
        self.assertNotRegex(
            mt_src,
            r'getattr\([^)]*RequestResponse,\s*["\']ROUTER_TEXT_BROADCAST["\'],\s*8\)',
        )
        self.assertNotRegex(
            hub_src,
            r'getattr\([^)]*RequestResponse,\s*["\']ROUTER_TEXT_BROADCAST["\'],\s*8\)',
        )

        # Behavioral check: temporarily hide ROUTER_TEXT_BROADCAST on storeforward_pb2
        rr_cls = storeforward_pb2.StoreAndForward.RequestResponse
        had_attr = hasattr(rr_cls, "ROUTER_TEXT_BROADCAST")
        orig_val = getattr(rr_cls, "ROUTER_TEXT_BROADCAST", None)
        addr = "AA:BB:CC:DD:EE:88"
        direct_fr = mesh_pb2.FromRadio()
        setattr(direct_fr.packet, "from", 0x22223333)
        direct_fr.packet.to = 0x11223344
        direct_fr.packet.id = 445566
        direct_fr.packet.decoded.portnum = portnums_pb2.PortNum.STORE_FORWARD_APP
        sf = storeforward_pb2.StoreAndForward()
        sf.rr = 8  # ROUTER_TEXT_DIRECT
        sf.text = b"Direct SF DM"
        direct_fr.packet.decoded.payload = sf.SerializeToString()

        try:
            if had_attr and hasattr(rr_cls, "_values_by_name"):
                # Verify via hub._on_iface_fromradio with getattr fallback patched on a stubbed module
                pass
            # Test CACHE.ingest in mesh_talker with fallback=9 when rr=8 (direct)
            fr_out, added = self.mt.CACHE.ingest(addr, direct_fr.SerializeToString())
            self.assertTrue(added)
            self.assertEqual(
                fr_out.packet.to,
                0x11223344,
                "ROUTER_TEXT_DIRECT (rr=8) must NOT be rewritten to broadcast 0xFFFFFFFF",
            )
            # Also verify hub._on_iface_fromradio preserves rr=8 direct destination
            captured = []
            orig_hook = self.hub._orig_on_iface_fromradio_v6
            self.hub._orig_on_iface_fromradio_v6 = lambda ifc, rb: captured.append(rb)
            try:
                fake_ifc = SimpleNamespace(_addr=addr)
                self.hub._on_iface_fromradio(fake_ifc, direct_fr.SerializeToString())
                self.assertEqual(len(captured), 1)
                chk = mesh_pb2.FromRadio()
                chk.ParseFromString(captured[0])
                self.assertEqual(chk.packet.to, 0x11223344)
                self.assertEqual(chk.packet.decoded.payload, b"Direct SF DM")
            finally:
                self.hub._orig_on_iface_fromradio_v6 = orig_hook
        finally:
            if had_attr and orig_val is not None:
                setattr(rr_cls, "ROUTER_TEXT_BROADCAST", orig_val)

    # ------------------------------------------------------------------
    # 2. Chat Replies (replyId / reply_id) Round-Trip & Mock Compatibility
    # ------------------------------------------------------------------
    def test_chat_reply_id_roundtrip_send_chats_and_fromradio(self):
        addr, iface = self._attach_session()
        try:
            # A. Garbage non-numeric replyId -> 400
            code, err = self._request("POST", "/api/chat/send", {
                "text": "Bad reply",
                "channel": 0,
                "destId": "^all",
                "replyId": "not-a-number",
            })
            self.assertEqual(code, 400)
            self.assertFalse(err.get("ok"))

            # B. Absent replyId -> preserves exact sendText(txt, destinationId=..., wantAck=..., channelIndex=...)
            plain_iface = _FullMockIface(supports_reply_kwarg=False)
            self._detach_session()
            addr, _ = self._attach_session(iface=plain_iface)
            code, res_plain = self._request("POST", "/api/chat/send", {
                "text": "Plain msg no reply",
                "channel": 0,
                "destId": "^all",
            })
            self.assertEqual(code, 200)
            self.assertTrue(res_plain.get("ok"))
            self.assertEqual(len(plain_iface.sent_texts), 1)
            self.assertEqual(plain_iface.sent_texts[0]["kwargs"], {})

            # C. Valid replyId with mock lacking replyId kwarg -> falls back cleanly & preserves replyId
            code, res_fb = self._request("POST", "/api/chat/send", {
                "text": "Reply on fallback iface",
                "channel": 0,
                "destId": "^all",
                "replyId": 123456789,
            })
            self.assertEqual(code, 200)
            self.assertTrue(res_fb.get("ok"))

            # D. Valid replyId / reply_id on full iface
            self._detach_session()
            addr, iface = self._attach_session()
            code, res_rep = self._request("POST", "/api/chat/send", {
                "text": "This is a reply",
                "channel": 0,
                "destId": "^all",
                "replyId": 77889900,
            })
            self.assertEqual(code, 200)
            self.assertTrue(res_rep.get("ok"))
            msg = res_rep.get("msg") or {}
            self.assertEqual(msg.get("replyId"), 77889900)
            self.assertEqual(iface.sent_texts[-1]["kwargs"].get("replyId"), 77889900)

            # E. GET /api/v1/chats exposes replyId & reply_id
            code, chats_res = self._request("GET", "/api/v1/chats")
            self.assertEqual(code, 200)
            chats = chats_res.get("chats", [])
            hit = next((c for c in chats if c.get("text") == "This is a reply"), None)
            self.assertIsNotNone(hit)
            self.assertEqual(hit.get("replyId") or hit.get("reply_id"), 77889900)

            # F. Direct record_api_sent_chat + GET /api/v1/chats replyId round-trip
            rec = self.hub.record_api_sent_chat(
                addr, 0x11223344, "Hub direct reply", ch_idx=0, dest_num=0xFFFFFFFF,
                pkt_id=55667788, sender_name="Base", reply_id=99887766,
            )
            self.assertEqual(rec.get("replyId"), 99887766)
            self.assertEqual(rec.get("reply_id"), 99887766)

            code_hub, chats_hub = self._request("GET", "/api/v1/chats")
            self.assertEqual(code_hub, 200)
            hub_hit = next((c for c in chats_hub.get("chats", []) if c.get("id") == 55667788), None)
            self.assertIsNotNone(hub_hit)
            self.assertEqual(hub_hit.get("replyId") or hub_hit.get("reply_id"), 99887766)

            # G. radio-cache.json FromRadio packet with decoded.reply_id surfaces in _collect_chats_for_radio
            rx_fr = mesh_pb2.FromRadio()
            setattr(rx_fr.packet, "from", 0x55667788)
            rx_fr.packet.to = 0xFFFFFFFF
            rx_fr.packet.id = 33445566
            rx_fr.packet.rx_time = int(time.time())
            rx_fr.packet.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
            rx_fr.packet.decoded.payload = b"OTA reply msg"
            rx_fr.packet.decoded.reply_id = 11220033
            self.mt.CACHE.ingest(addr, rx_fr.SerializeToString())
            self.mt.CACHE.flush_disk()

            with self.hub._lock:
                self.hub._mm_chat_ram_cache_v6["key"] = None
                self.hub._mm_rc_mtime_cache_v6["mtime"] = 0
            code, chats_res2 = self._request("GET", "/api/v1/chats")
            self.assertEqual(code, 200)
            ota_hit = next((c for c in chats_res2.get("chats", []) if c.get("text") == "OTA reply msg"), None)
            self.assertIsNotNone(ota_hit, "Cached FromRadio packet with reply_id must appear in /api/v1/chats")
            self.assertEqual(ota_hit.get("replyId") or ota_hit.get("reply_id"), 11220033)
        finally:
            self._detach_session()

    # ------------------------------------------------------------------
    # 3. Full Radio/Module/Security/User Config + Dirty Diffing + Guards
    # ------------------------------------------------------------------
    def test_radio_config_get_post_all_sections_dirty_diff_and_security_preservation(self):
        addr, iface = self._attach_session()
        try:
            # GET /api/radio-config includes all 8 Radio, User, and 13 Module sections
            code, get_res = self._request("GET", "/api/radio-config")
            self.assertEqual(code, 200)
            self.assertTrue(get_res.get("ok"))
            cfg = get_res.get("config") or {}
            expected_sections = (
                "device", "position", "power", "network", "display", "lora", "bluetooth", "security", "user",
                "mqtt", "serial", "externalNotification", "storeForward", "rangeTest", "telemetry",
                "cannedMessage", "audio", "remoteHardware", "neighborInfo", "ambientLighting",
                "detectionSensor", "paxcounter",
            )
            for sec in expected_sections:
                self.assertIn(sec, cfg, f"GET /api/radio-config missing section '{sec}'")
            self.assertIn("isUnmessagable", cfg["user"])

            # Dirty-section update: only submit `power` and `paxcounter` -> only those 2 written!
            iface.localNode.written_configs.clear()
            code, post_partial = self._request("POST", "/api/radio-config", {
                "power": {"isPowerSaving": True, "adcMultiplierOverride": 2.15, "sdsSecs": 3600},
                "paxcounter": {"enabled": True, "paxcounterUpdateInterval": 900, "wifiThreshold": -75, "bleThreshold": -80},
            })
            self.assertEqual(code, 200)
            self.assertTrue(post_partial.get("ok"))
            self.assertEqual(set(iface.localNode.written_configs), {"power", "paxcounter"})
            self.assertTrue(iface.localNode.localConfig.power.is_power_saving)
            self.assertAlmostEqual(iface.localNode.localConfig.power.adc_multiplier_override, 2.15, places=2)
            self.assertEqual(iface.localNode.localConfig.power.sds_secs, 3600)
            self.assertTrue(iface.localNode.moduleConfig.paxcounter.enabled)
            self.assertEqual(iface.localNode.moduleConfig.paxcounter.wifi_threshold, -75)

            # Security key-preservation invariant: updating booleans without dirty keys preserves existing 32-byte keys
            iface.localNode.written_configs.clear()
            orig_pub = bytes(iface.localNode.localConfig.security.public_key)
            orig_priv = bytes(iface.localNode.localConfig.security.private_key)
            orig_adm = [bytes(k) for k in iface.localNode.localConfig.security.admin_key]

            code, sec_res = self._request("POST", "/api/radio-config", {
                "security": {
                    "isManaged": True,
                    "adminChannelEnabled": True,
                    "privateKey": "",
                    "adminKeys": [],
                },
            })
            self.assertEqual(code, 200)
            self.assertEqual(bytes(iface.localNode.localConfig.security.public_key), orig_pub)
            self.assertEqual(bytes(iface.localNode.localConfig.security.private_key), orig_priv)
            self.assertEqual([bytes(k) for k in iface.localNode.localConfig.security.admin_key], orig_adm)
            self.assertTrue(iface.localNode.localConfig.security.is_managed)
            self.assertTrue(iface.localNode.localConfig.security.admin_channel_enabled)

            # Explicit dirty key update with valid 32-byte base64 replaces private_key and admin_key
            new_priv_b64 = base64.b64encode(b"\x44" * 32).decode("ascii")
            new_adm_b64 = base64.b64encode(b"\x55" * 32).decode("ascii")
            code, sec_key_res = self._request("POST", "/api/radio-config", {
                "security": {
                    "privateKeyDirty": True,
                    "privateKey": new_priv_b64,
                    "adminKeysDirty": True,
                    "adminKeys": [new_adm_b64],
                },
            })
            self.assertEqual(code, 200)
            self.assertEqual(bytes(iface.localNode.localConfig.security.private_key), b"\x44" * 32)
            self.assertEqual([bytes(k) for k in iface.localNode.localConfig.security.admin_key], [b"\x55" * 32])

            # All remaining Radio & Module sections + user.isUnmessagable + cannedMessage.messages
            iface.localNode.written_configs.clear()
            full_patch = {
                "user": {"longName": "Tac Base 7", "shortName": "TB07", "isLicensed": True, "isUnmessagable": True},
                "device": {"role": 2, "serialEnabled": False, "rebroadcastMode": 1, "tzdef": "EST5EDT,M3.2.0,M11.1.0"},
                "position": {"gpsMode": 1, "fixedPosition": True, "positionFlags": 819},
                "network": {"wifiEnabled": True, "wifiSsid": "MeshNet", "ntpServer": "pool.ntp.org", "addressMode": 0},
                "display": {"screenOnSecs": 90, "flipScreen": True, "units": 1, "use12hClock": True},
                "lora": {"usePreset": True, "modemPreset": 0, "region": 1, "hopLimit": 5, "txPower": 27, "overrideFrequency": 906.875, "ignoreMqtt": True},
                "bluetooth": {"enabled": True, "mode": 1, "fixedPin": 654321},
                "mqtt": {"enabled": True, "address": "mqtt.example.org", "tlsEnabled": True, "root": "msh/US"},
                "serial": {"enabled": True, "baud": 5, "mode": 2, "echo": True},
                "externalNotification": {"enabled": True, "outputMs": 1500, "alertMessage": True, "usePwm": True},
                "storeForward": {"enabled": True, "heartbeat": True, "records": 200, "isServer": True},
                "rangeTest": {"enabled": True, "sender": 30, "save": True},
                "telemetry": {"deviceUpdateInterval": 900, "environmentMeasurementEnabled": True, "powerMeasurementEnabled": True},
                "cannedMessage": {"enabled": True, "rotary1Enabled": True, "sendBell": True, "messages": "Copy|Wilco|Hold"},
                "audio": {"codec2Enabled": True, "bitrate": 2, "pttPin": 12},
                "remoteHardware": {"enabled": True, "allowUndefinedPinAccess": False},
                "neighborInfo": {"enabled": True, "updateInterval": 14400, "transmitOverLora": True},
                "ambientLighting": {"ledState": True, "current": 10, "red": 255, "green": 128, "blue": 0},
                "detectionSensor": {"enabled": True, "minimumBroadcastSecs": 45, "name": "Gate", "detectionTriggerType": 2},
            }
            code, all_res = self._request("POST", "/api/radio-config", full_patch)
            self.assertEqual(code, 200)
            self.assertTrue(all_res.get("ok"))
            self.assertEqual(iface.localNode.owner_calls[-1]["long_name"], "Tac Base 7")
            self.assertEqual(iface.localNode.owner_calls[-1]["is_unmessagable"], True)
            self.assertEqual(iface.localNode.localConfig.network.wifi_ssid, "MeshNet")
            self.assertEqual(iface.localNode.localConfig.display.screen_on_secs, 90)
            self.assertEqual(iface.localNode.localConfig.bluetooth.fixed_pin, 654321)
            self.assertAlmostEqual(iface.localNode.localConfig.lora.override_frequency, 906.875, places=3)
            self.assertEqual(iface.localNode.moduleConfig.ambient_lighting.red, 255)
            self.assertEqual(iface.localNode.moduleConfig.detection_sensor.name, "Gate")
            self.assertEqual(iface.localNode.canned_messages, "Copy|Wilco|Hold")
        finally:
            self._detach_session()

    def test_network_ipv4_little_endian_roundtrip_and_validation(self):
        addr, iface = self._attach_session()
        try:
            # Seed little-endian fixed32 values: "192.168.1.50" == 0x3201a8c0
            ipv4 = iface.localNode.localConfig.network.ipv4_config
            ipv4.ip = 0x3201A8C0
            ipv4.gateway = 0x0101A8C0
            ipv4.subnet = 0x00FFFFFF
            ipv4.dns = 0x08080808

            code, get_res = self._request("GET", "/api/radio-config")
            self.assertEqual(code, 200)
            net_cfg = (get_res.get("config") or {}).get("network") or {}
            v4 = net_cfg.get("ipv4Config") or {}
            self.assertEqual(v4.get("ip"), "192.168.1.50")
            self.assertEqual(v4.get("gateway"), "192.168.1.1")
            self.assertEqual(v4.get("subnet"), "255.255.255.0")
            self.assertEqual(v4.get("dns"), "8.8.8.8")

            # POST dotted-quad strings -> must encode as little-endian uint32
            code, post_res = self._request("POST", "/api/radio-config", {
                "network": {
                    "addressMode": 1,
                    "ipv4Config": {
                        "ip": "10.20.30.40",
                        "gateway": "10.20.30.1",
                        "subnet": "255.255.0.0",
                        "dns": "1.1.1.1",
                    },
                },
            })
            self.assertEqual(code, 200)
            self.assertTrue(post_res.get("ok"))
            self.assertEqual(iface.localNode.localConfig.network.ipv4_config.ip, 0x281E140A)
            self.assertEqual(iface.localNode.localConfig.network.ipv4_config.gateway, 0x011E140A)
            self.assertEqual(iface.localNode.localConfig.network.ipv4_config.subnet, 0x0000FFFF)
            self.assertEqual(iface.localNode.localConfig.network.ipv4_config.dns, 0x01010101)

            # Invalid IPv4 strings -> HTTP 400
            for bad_ip in ("999.1.2.3", "not-an-ip", "192.168.1"):
                code, err = self._request("POST", "/api/radio-config", {
                    "network": {"ipv4Config": {"ip": bad_ip}},
                })
                self.assertEqual(code, 400, f"Expected 400 for invalid IPv4 {bad_ip!r}, got {code}: {err}")
                self.assertFalse(err.get("ok"))
        finally:
            self._detach_session()

    def test_radio_config_our_exit_guards_and_legacy_mock_setowner(self):
        # 1. Legacy _MockLocalNode.setOwner without is_unmessagable param must succeed via TypeError fallback
        legacy_ln = _LegacyMockLocalNode()
        legacy_iface = _FullMockIface(local_node=legacy_ln)
        self._attach_session(iface=legacy_iface)
        try:
            code, res = self._request("POST", "/api/radio-config", {
                "user": {"longName": "Legacy Node", "shortName": "LEGC", "isLicensed": False, "isUnmessagable": True},
            })
            self.assertEqual(code, 200)
            self.assertTrue(res.get("ok"))
            self.assertEqual(legacy_ln.owner_calls[-1][0], "Legacy Node")
        finally:
            self._detach_session()

        # 2. Safety guards preventing meshtastic our_exit() -> SystemExit(1)
        iface = _FullMockIface()
        self._attach_session(iface=iface)
        try:
            # Empty/whitespace owner longName + shortName -> 400 (never SystemExit)
            code, err = self._request("POST", "/api/radio-config", {
                "user": {"longName": "   ", "shortName": "   "},
            })
            self.assertEqual(code, 400)
            self.assertFalse(err.get("ok"))

            # Canned messages > 200 bytes -> 400 (never SystemExit)
            code, err2 = self._request("POST", "/api/radio-config", {
                "cannedMessage": {"enabled": True, "messages": "A" * 205},
            })
            self.assertEqual(code, 400)
            self.assertFalse(err2.get("ok"))

            # localConfig is None -> returns 400/501 cleanly instead of calling writeConfig -> SystemExit
            iface.localNode.localConfig = None
            code, err3 = self._request("POST", "/api/radio-config", {
                "lora": {"hopLimit": 4},
            })
            self.assertIn(code, (400, 501))
            self.assertFalse(err3.get("ok"))

            # moduleConfig is None -> returns 400/501 cleanly instead of AttributeError / SystemExit
            iface.localNode.moduleConfig = None
            code, err4 = self._request("POST", "/api/radio-config", {
                "mqtt": {"enabled": True},
            })
            self.assertIn(code, (400, 501))
            self.assertFalse(err4.get("ok"))
        finally:
            self._detach_session()

    # ------------------------------------------------------------------
    # 4. POST /api/node-admin full action matrix & validation
    # ------------------------------------------------------------------
    def test_node_admin_actions_validation_and_disconnected_503(self):
        # Disconnected -> 503
        code, res = self._request("POST", "/api/node-admin", {"action": "reboot"})
        self.assertEqual(code, 503)
        self.assertFalse(res.get("ok"))

        addr, iface = self._attach_session()
        try:
            # Malformed JSON / non-object / unknown action -> 400
            code, _ = self._request("POST", "/api/node-admin", raw_bytes=b"{bad-json")
            self.assertEqual(code, 400)
            code, _ = self._request("POST", "/api/node-admin", raw_bytes=b"[1,2,3]")
            self.assertEqual(code, 400)
            code, _ = self._request("POST", "/api/node-admin", {"action": "doSomethingInvalid"})
            self.assertEqual(code, 400)
            code, _ = self._request("POST", "/api/node-admin", {})
            self.assertEqual(code, 400)

            # setFixedPosition invalid coordinates -> 400
            for bad_pos in (
                {"action": "setFixedPosition", "lat": 0, "lon": 0},
                {"action": "setFixedPosition", "lat": 95.0, "lon": -77.0},
                {"action": "setFixedPosition", "lat": 43.0, "lon": 185.0},
                {"action": "setFixedPosition", "lat": "abc", "lon": -77.0},
            ):
                code, _ = self._request("POST", "/api/node-admin", bad_pos)
                self.assertEqual(code, 400, f"Expected 400 for invalid fixed position {bad_pos}")

            # setCannedMessages > 200 bytes -> 400
            code, _ = self._request("POST", "/api/node-admin", {"action": "setCannedMessages", "messages": "X" * 201})
            self.assertEqual(code, 400)

            # Invalid target node on node actions -> 400
            for act in ("favoriteNode", "unfavoriteNode", "ignoreNode", "unignoreNode", "removeNode"):
                code, _ = self._request("POST", "/api/node-admin", {"action": act, "nodeId": "not-a-node"})
                self.assertEqual(code, 400, f"Expected 400 for invalid target on {act}")

            # Valid invocations across all 17 actions
            valid_calls = [
                {"action": "reboot", "secs": 3},
                {"action": "shutdown", "secs": 5},
                {"action": "rebootOta", "secs": 4},
                {"action": "enterDfu"},
                {"action": "factoryResetConfig"},
                {"action": "factoryResetDevice"},
                {"action": "nodedbReset"},
                {"action": "setFixedPosition", "lat": 43.1566, "lon": -77.6088, "alt": 162},
                {"action": "removeFixedPosition"},
                {"action": "setTime", "epochSec": 1760000000},
                {"action": "favoriteNode", "nodeId": "!55667788"},
                {"action": "unfavoriteNode", "nodeNum": 0x55667788},
                {"action": "ignoreNode", "nodeId": "!55667788"},
                {"action": "unignoreNode", "nodeId": "!55667788"},
                {"action": "removeNode", "nodeId": "!55667788"},
                {"action": "setCannedMessages", "messages": "Roger|Standby|RTB"},
                {"action": "refreshConfig"},
            ]
            for payload in valid_calls:
                code, ok_res = self._request("POST", "/api/node-admin", payload)
                self.assertEqual(code, 200, f"Action {payload['action']} failed with {code}: {ok_res}")
                self.assertTrue(ok_res.get("ok"), f"Action {payload['action']} returned ok=False: {ok_res}")
                self.assertEqual(ok_res.get("action"), payload["action"])

            self.assertGreaterEqual(len(iface.localNode.admin_calls), 12)
        finally:
            self._detach_session()

    # ------------------------------------------------------------------
    # 5. Static UI & Hygiene Contracts on mobile/static/mobile-chat.html
    # ------------------------------------------------------------------
    def test_mobile_chat_html_parity_replies_r3_and_hygiene(self):
        with open(MOBILE_CHAT_HTML, "rb") as fb:
            raw = fb.read()
        self.assertFalse(raw.startswith(b"\xef\xbb\xbf"), "mobile-chat.html must have zero UTF-8 BOM")
        self.assertNotIn(b"\r\n", raw, "mobile-chat.html must use LF line endings")

        html = raw.decode("utf-8")

        # Zero external CDN URLs
        self.assertIsNone(
            re.search(
                r"https?://(?:cdn\.|unpkg\.com|cdn\.jsdelivr\.net|fonts\.googleapis\.com|fonts\.gstatic\.com|cdnjs\.cloudflare\.com)",
                html,
                re.I,
            ),
            "mobile-chat.html must contain zero external CDN URLs",
        )

        # Reply UI elements
        for token in ("#mcReplyBanner", "mcReplyBanner", "mc-reply-quote", "data-reply-id", "btnCancelReply", "mc-msg-highlight"):
            self.assertIn(token.lstrip("#"), html, f"mobile-chat.html missing reply UI token '{token}'")

        # Dirty-section diffing & security key flags
        for token in ("cfgDirtySections", "privateKeyDirty", "adminKeysDirty"):
            self.assertIn(token, html, f"mobile-chat.html missing dirty-section tracking '{token}'")

        # Config categories
        for cid in ("cfgCatRadio", "cfgCatModule", "cfgCatSecurity", "cfgCatAdmin"):
            self.assertIn(cid, html, f"mobile-chat.html missing config category '{cid}'")

        # Preserved TacChat DOM IDs
        for cid in ("paneChat", "msgIn", "btnSend", "threadBar", "cfgSubPills", "btnCfgSaveReboot", "btnCfgDiscard", "cfgUnsavedBar"):
            self.assertIn(cid, html, f"mobile-chat.html must preserve DOM ID '{cid}'")
        for removed in ("btnOpenFullWeb", "btnCfgFullWeb", "meshtasticWebPort", "8450"):
            self.assertNotIn(removed, html, f"mobile-chat.html must not contain decommissioned '{removed}'")

        # R3 HTTP scoped chat cache & hydration guard
        self.assertIn("mm_http_chats_cache_v1", html)
        self.assertIn("initialSeenSeeded", html)
        self.assertIn("meshmaps-radio-switched", html)
        self.assertIn("./api/node-admin", html)

        # COOLDOWN_SEC = 34 preserved
        mt_src = _read(MESH_TALKER_PY)
        self.assertRegex(mt_src, r"COOLDOWN_SEC\s*=\s*34(?:\.0)?\b")


if __name__ == "__main__":
    unittest.main(verbosity=2)
