import base64
import concurrent.futures
import io
import json
import os
import sys
import threading
import time
import unittest
from types import SimpleNamespace

import meshtastic.node as mn
from meshtastic.protobuf import (
    channel_pb2,
    localonly_pb2,
    mesh_pb2,
    portnums_pb2,
    storeforward_pb2,
)

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge_test_helper import load_bridge_modules


class _ChallengerLocalNode:
    def __init__(self):
        ch0 = channel_pb2.Channel()
        ch0.index = 0
        ch0.role = 1
        ch0.settings.name = "LongFast"
        ch0.settings.psk = b"\x01"
        self.channels = [ch0]
        self.localConfig = localonly_pb2.LocalConfig()
        self.moduleConfig = localonly_pb2.LocalModuleConfig()
        self.localConfig.security.public_key = b"\x11" * 32
        self.localConfig.security.private_key = b"\x22" * 32
        self.localConfig.security.admin_key.append(b"\x33" * 32)
        self.canned_messages = "OK|Hold"
        self._lock = threading.Lock()
        self.calls = []

    def beginSettingsTransaction(self):
        with self._lock:
            self.calls.append(("beginTx",))

    def commitSettingsTransaction(self):
        with self._lock:
            self.calls.append(("commitTx",))

    def writeChannel(self, idx):
        with self._lock:
            self.calls.append(("writeChannel", idx))

    def writeConfig(self, section):
        if self.localConfig is None or self.moduleConfig is None:
            raise SystemExit(1)
        with self._lock:
            self.calls.append(("writeConfig", section))

    def setOwner(self, long_name=None, short_name=None, is_licensed=False, is_unmessagable=None):
        if long_name is not None and not str(long_name).strip():
            raise SystemExit(1)
        if short_name is not None and not str(short_name).strip():
            raise SystemExit(1)
        with self._lock:
            self.calls.append(("setOwner", long_name, short_name, is_licensed, is_unmessagable))

    def set_canned_message(self, msg):
        if len(str(msg)) > 200 or len(str(msg).encode("utf-8")) > 200:
            raise SystemExit(1)
        self.canned_messages = str(msg)
        with self._lock:
            self.calls.append(("set_canned_message", msg))

    def setFixedPosition(self, lat, lon, alt=0):
        with self._lock:
            self.calls.append(("setFixedPosition", lat, lon, alt))

    def removeFixedPosition(self):
        with self._lock:
            self.calls.append(("removeFixedPosition",))

    def setTime(self, t=0):
        with self._lock:
            self.calls.append(("setTime", t))

    def reboot(self, secs=2):
        with self._lock:
            self.calls.append(("reboot", secs))

    def _sendAdmin(self, p, wantResponse=True, onResponse=None, adminIndex=0):
        with self._lock:
            self.calls.append(("_sendAdmin", p.WhichOneof("payload_variant")))


class _ChallengerIface:
    def __init__(self, my_num=0x11223344):
        self._my_num = my_num
        self.localNode = _ChallengerLocalNode()
        self.myInfo = mesh_pb2.MyNodeInfo(my_node_num=my_num)
        self.metadata = mesh_pb2.DeviceMetadata(firmware_version="2.7.11.probe", canShutdown=True, hasPKC=True)
        self.nodesByNum = {
            my_num: {
                "num": my_num,
                "user": {"id": f"!{my_num:08x}", "shortName": "PRBE", "longName": "Probe Radio"},
                "position": {"latitude": 43.15, "longitude": -77.61, "altitude": 120},
                "lastHeard": int(time.time()),
            },
            0x55667788: {
                "num": 0x55667788,
                "user": {"id": "!55667788", "shortName": "PEER", "longName": "Peer Radio"},
                "lastHeard": int(time.time()),
            },
        }
        self._lock = threading.Lock()
        self._pkt_seq = 200000
        self.sent_toradio = []

    def getMyNodeInfo(self):
        return {"num": self._my_num}

    def sendText(self, text, destinationId="^all", wantAck=True, channelIndex=0, **kwargs):
        with self._lock:
            self._pkt_seq += 1
            pid = self._pkt_seq
        mp = mesh_pb2.MeshPacket()
        mp.id = pid
        setattr(mp, "from", self._my_num)
        mp.to = 0xFFFFFFFF if destinationId == "^all" else int(destinationId)
        mp.channel = int(channelIndex)
        mp.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
        mp.decoded.payload = text.encode("utf-8")
        if kwargs.get("replyId"):
            mp.decoded.reply_id = int(kwargs["replyId"])
        return mp

    def _sendToRadio(self, tr):
        with self._lock:
            self.sent_toradio.append(tr.SerializeToString())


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


class TestR7ChallengerBridge(unittest.TestCase):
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

    def _request(self, method, path, body=None, raw_bytes=None, content_type="application/json"):
        data = raw_bytes if raw_bytes is not None else (json.dumps(body).encode("utf-8") if body is not None else b"")
        lines = [f"{method} {path} HTTP/1.1", "Host: 127.0.0.1", "Connection: close"]
        if data or method in ("POST", "PUT"):
            lines.append(f"Content-Type: {content_type}")
            lines.append(f"Content-Length: {len(data)}")
        sock = _InProcessSock(("\r\n".join(lines) + "\r\n\r\n").encode("ascii") + data)
        srv = type("Srv", (), {"server_name": "127.0.0.1", "server_port": 8651})()
        self.mt.MeshMapsHandler(sock, ("127.0.0.1", 55555), srv)
        raw_resp = sock.wfile.getvalue()
        head_b, _, body_b = raw_resp.partition(b"\r\n\r\n")
        status_line = head_b.split(b"\r\n", 1)[0].decode("ascii", errors="replace")
        code = int(status_line.split()[1])
        try:
            parsed = json.loads(body_b.decode("utf-8"))
        except Exception:
            parsed = body_b
        return code, parsed

    def _attach(self, iface=None, addr="AA:BB:CC:DD:EE:99"):
        if iface is None:
            iface = _ChallengerIface()
        with self.mt.lock:
            self.mt.active_addr = addr
            self.mt.sessions[addr] = {
                "iface": iface,
                "info": {"name": "Probe Radio", "address": addr, "type": "ble"},
                "started": time.time(),
            }
        with self.hub._lock:
            self.hub._status_hint["connected"] = True
            self.hub._status_hint["active_addr"] = addr
            self.hub._ifaces_by_addr[addr] = iface
        self._orig_alive = self.mt._iface_alive
        self.mt._iface_alive = lambda ifc: ifc is iface
        return addr, iface

    def _detach(self):
        if hasattr(self, "_orig_alive"):
            self.mt._iface_alive = self._orig_alive
        with self.mt.lock:
            self.mt.sessions.clear()
            self.mt.active_addr = None
        with self.hub._lock:
            self.hub._status_hint.clear()
            self.hub._ifaces_by_addr.clear()

    def test_fuzz_json_boundaries_canned_utf8_security_and_our_exit_guards(self):
        addr, iface = self._attach()
        try:
            for ep in ("/api/radio-config", "/api/node-admin", "/api/chat/send"):
                for raw in (b"{bad", b"[]", b'"str"', b"123", b"null"):
                    code, js = self._request("POST", ep, raw_bytes=raw)
                    self.assertEqual(code, 400)
                    self.assertFalse(js.get("ok"))

            for raw in (
                b'{"action":"setFixedPosition","lat":NaN,"lon":-77.0}',
                b'{"action":"setFixedPosition","lat":Infinity,"lon":-77.0}',
                b'{"action":"setFixedPosition","lat":0,"lon":0}',
                b'{"action":"setFixedPosition","lat":90.001,"lon":-77.0}',
                b'{"action":"setFixedPosition","lat":43.0,"lon":-180.001}',
            ):
                code, js = self._request("POST", "/api/node-admin", raw_bytes=raw)
                self.assertEqual(code, 400)

            emoji_51 = "\U0001F680" * 51  # 51 chars, 204 UTF-8 bytes
            emoji_50 = "\U0001F680" * 50  # 50 chars, 200 UTF-8 bytes
            code, _ = self._request("POST", "/api/node-admin", {"action": "setCannedMessages", "messages": emoji_51})
            self.assertEqual(code, 400)
            code, js = self._request("POST", "/api/node-admin", {"action": "setCannedMessages", "messages": emoji_50})
            self.assertEqual(code, 200)
            self.assertEqual(js.get("length"), 200)
            code, _ = self._request("POST", "/api/radio-config", {"cannedMessage": {"messages": emoji_51}})
            self.assertEqual(code, 400)

            b31 = base64.b64encode(b"\xaa" * 31).decode("ascii")
            b33 = base64.b64encode(b"\xaa" * 33).decode("ascii")
            b32 = base64.b64encode(b"\xaa" * 32).decode("ascii")
            for sec_pay in (
                {"privateKeyDirty": True, "privateKey": "bad!b64"},
                {"privateKeyDirty": True, "privateKey": b31},
                {"privateKeyDirty": True, "privateKey": b33},
                {"adminKeysDirty": True, "adminKeys": [b32, b32, b32, b32]},
                {"adminKeysDirty": True, "adminKeys": [b31]},
            ):
                code, _ = self._request("POST", "/api/radio-config", {"security": sec_pay})
                self.assertEqual(code, 400)

            # Real meshtastic.node.Node.writeConfig our_exit() cannot kill server when localConfig is None
            real_node = mn.Node.__new__(mn.Node)
            real_node.iface = iface
            real_node.nodeNum = iface._my_num
            real_node.noProto = True
            real_node.localConfig = None
            real_node.moduleConfig = localonly_pb2.LocalModuleConfig()
            real_node.channels = iface.localNode.channels
            iface.localNode = real_node
            code, js = self._request("POST", "/api/radio-config", {"mqtt": {"enabled": True}})
            self.assertIn(code, (400, 501))
            self.assertFalse(js.get("ok"))
        finally:
            self._detach()

    def test_reply_id_boundaries_stubbed_sf_and_r2_preservation(self):
        addr, iface = self._attach()
        try:
            for rval, exp_st in ((0, 200), (-1, 400), ("abc", 400), (2**32, 400), (2**32 - 1, 200)):
                code, js = self._request("POST", "/api/chat/send", {"text": f"r={rval}", "replyId": rval})
                self.assertEqual(code, exp_st)
                if rval == 2**32 - 1:
                    self.assertEqual(js["msg"]["replyId"], 2**32 - 1)
                    st_c, js_c = self._request("GET", "/api/v1/chats")
                    self.assertEqual(st_c, 200)
                    hit_c = next((c for c in js_c.get("chats", []) if c.get("id") == js["msg"]["id"]), None)
                    self.assertIsNotNone(hit_c)
                    self.assertEqual(hit_c.get("replyId"), 2**32 - 1)

            # Stubbed storeforward_pb2 without ROUTER_TEXT_BROADCAST / ROUTER_TEXT_DIRECT attributes
            real_sf_cls = storeforward_pb2.StoreAndForward

            class StubReqResp:
                pass

            class StubSF:
                RequestResponse = StubReqResp

                def __init__(self):
                    self.rr = 0
                    self.text = b""

                def ParseFromString(self, b):
                    r = real_sf_cls()
                    r.ParseFromString(b)
                    self.rr = r.rr
                    self.text = r.text

                def HasField(self, name):
                    return name == "text" and bool(self.text)

            class StubMod:
                StoreAndForward = StubSF

            orig_mt_sf = self.mt.storeforward_pb2
            self.mt.storeforward_pb2 = StubMod
            storeforward_pb2.StoreAndForward = StubSF
            try:
                for rr_val, exp_to in ((8, 0x11223344), (9, 0xFFFFFFFF)):
                    sf_msg = real_sf_cls()
                    sf_msg.rr = rr_val
                    sf_msg.text = f"sf {rr_val}".encode("utf-8")
                    fr_sf = mesh_pb2.FromRadio()
                    setattr(fr_sf.packet, "from", 0x55667788)
                    fr_sf.packet.to = 0x11223344
                    fr_sf.packet.id = 99000 + rr_val
                    fr_sf.packet.decoded.portnum = portnums_pb2.PortNum.STORE_FORWARD_APP
                    fr_sf.packet.decoded.payload = sf_msg.SerializeToString()

                    fr_out, added = self.mt.CACHE.ingest("AA:BB:CC:DD:EE:88", fr_sf.SerializeToString())
                    self.assertTrue(added)
                    self.assertEqual(fr_out.packet.to, exp_to)
            finally:
                self.mt.storeforward_pb2 = orig_mt_sf
                storeforward_pb2.StoreAndForward = real_sf_cls

            # TacChat session & chats endpoints preserved; :8450 web simulation removed
            st_s, js_s = self._request("GET", "/api/v1/session")
            self.assertEqual(st_s, 200)
            self.assertEqual(js_s.get("active_node_id"), "!11223344")
            st_ch, js_ch = self._request("GET", "/api/v1/chats")
            self.assertEqual(st_ch, 200)
            self.assertTrue(isinstance(js_ch.get("chats"), list))
        finally:
            self._detach()

    def test_concurrency_threads_chats_and_config(self):
        addr, iface = self._attach()
        try:
            errors = []

            def worker(tid):
                try:
                    for i in range(15):
                        c1, _ = self._request("POST", "/api/chat/send", {"text": f"t{tid}-{i}", "replyId": 50 + i})
                        c2, _ = self._request("GET", "/api/v1/chats")
                        c3, _ = self._request("GET", "/api/radio-config")
                        c4, _ = self._request("POST", "/api/radio-config", {"lora": {"hopLimit": (i % 5) + 2}})
                        if not (c1 == c2 == c3 == c4 == 200):
                            errors.append((c1, c2, c3, c4))
                except Exception as ex:
                    errors.append(repr(ex))

            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
                for f in [ex.submit(worker, tid) for tid in range(8)]:
                    f.result()
            self.assertEqual(errors, [])
        finally:
            self._detach()

    # ------------------------------------------------------------------
    # Reproducers for Genuine Bugs Discovered in Challenger Shard 2
    # ------------------------------------------------------------------
    def test_bug_radio_config_inf_and_u32_overflow_must_return_400_atomically(self):
        addr, iface = self._attach()
        try:
            # 1. Infinity in int field must return 400 (currently 500 OverflowError)
            code, js = self._request("POST", "/api/radio-config", raw_bytes=b'{"lora":{"txPower":Infinity}}')
            self.assertEqual(code, 400, f"Expected 400 for Infinity txPower, got {code}: {js}")

            # 2. uint32 overflow in batch must fail pre-validation with 400 WITHOUT calling setOwner
            iface.localNode.calls.clear()
            code2, js2 = self._request("POST", "/api/radio-config", {
                "user": {"longName": "ShouldNotCommit"},
                "lora": {"bandwidth": 2**32},
            })
            self.assertEqual(code2, 400, f"Expected 400 for uint32 overflow, got {code2}: {js2}")
            self.assertFalse(any(c[0] == "setOwner" for c in iface.localNode.calls), "Partial write occurred before validation failure")
        finally:
            self._detach()

    def test_bug_canned_messages_only_must_not_fail_when_local_config_none(self):
        addr, iface = self._attach()
        try:
            iface.localNode.localConfig = None
            code, js = self._request("POST", "/api/radio-config", {"cannedMessage": {"messages": "Copy|Ack"}})
            self.assertEqual(code, 200, f"Expected 200 when saving only cannedMessage.messages, got {code}: {js}")
        finally:
            self._detach()

    def test_bug_node_admin_set_time_u32_overflow_must_return_400(self):
        addr, iface = self._attach()
        try:
            real_node = mn.Node.__new__(mn.Node)
            real_node.iface = iface
            real_node.nodeNum = iface._my_num
            real_node.noProto = True
            iface.localNode = real_node
            code, js = self._request("POST", "/api/node-admin", {"action": "setTime", "epochSec": 2**32})
            self.assertEqual(code, 400, f"Expected 400 for setTime epochSec >= 2**32, got {code}: {js}")
        finally:
            self._detach()

    def test_bug_telemetry_request_invalid_destnum_must_return_400(self):
        addr, iface = self._attach()
        try:
            code, js = self._request("POST", "/api/telemetry/request", {"destNum": "bad"})
            self.assertEqual(code, 400, f"Expected 400 for invalid destNum, got {code}: {js}")
        finally:
            self._detach()


if __name__ == "__main__":
    unittest.main(verbosity=2)
