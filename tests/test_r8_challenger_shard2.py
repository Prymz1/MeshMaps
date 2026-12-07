import io
import json
import os
import sys
import time
import unittest
from types import ModuleType

from meshtastic.protobuf import mesh_pb2

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge_test_helper import REPO_ROOT, load_bridge_modules

RF_ENGINE_DIR = os.path.join(REPO_ROOT, "rf-engine")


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


class _TempNoneIface:
    def __init__(self, my_num=None):
        self._my_num = my_num
        self.myInfo = mesh_pb2.MyNodeInfo(my_node_num=my_num) if my_num else None
        self.nodesByNum = {}

    def getMyNodeInfo(self):
        return {"num": self._my_num} if self._my_num else {}

    def sendText(self, text, destinationId="^all", wantAck=True, channelIndex=0, **kwargs):
        mp = mesh_pb2.MeshPacket()
        mp.id = 810001
        if self._my_num:
            setattr(mp, "from", self._my_num)
        mp.to = 0xFFFFFFFF if destinationId == "^all" else int(destinationId)
        mp.channel = int(channelIndex)
        mp.decoded.payload = text.encode("utf-8")
        return mp


class TestR8ChallengerShard2Bugs(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mt, cls.hub = load_bridge_modules()
        import trace_history
        cls.trace_history = trace_history
        trace_history.wrap_http_handler(cls.mt.MeshMapsHandler)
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

    def _request(self, method, path, body=None, raw_headers_extra=""):
        data = json.dumps(body).encode("utf-8") if body is not None else b""
        hdrs = f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n{raw_headers_extra}"
        if data or method == "POST":
            hdrs += f"Content-Type: application/json\r\nContent-Length: {len(data)}\r\n"
        hdrs += "Connection: close\r\n\r\n"
        sock = _InProcessSock(hdrs.encode("ascii") + data)
        srv = type("Srv", (), {"server_name": "127.0.0.1", "server_port": 8651})()
        self.mt.MeshMapsHandler(sock, ("127.0.0.1", 55555), srv)
        raw_resp = sock.wfile.getvalue()
        head_b, _, body_b = raw_resp.partition(b"\r\n\r\n")
        code = int(head_b.split(b"\r\n", 1)[0].split()[1])
        return code, json.loads(body_b.decode("utf-8"))

    def _attach(self, addr, iface):
        with self.mt.lock:
            self.mt.active_addr = addr
            self.mt.sessions[addr] = {
                "iface": iface,
                "info": {"name": addr, "address": addr, "type": "ble"},
                "started": time.time(),
            }
        with self.hub._lock:
            self.hub._status_hint["connected"] = True
            self.hub._status_hint["active_addr"] = addr
            self.hub._ifaces_by_addr[addr] = iface
        self._orig_alive = self.mt._iface_alive
        self.mt._iface_alive = lambda x: x is iface

    def _detach(self):
        if hasattr(self, "_orig_alive"):
            self.mt._iface_alive = self._orig_alive
        with self.mt.lock:
            self.mt.sessions.clear()
            self.mt.active_addr = None
        with self.hub._lock:
            self.hub._status_hint.clear()
            self.hub._ifaces_by_addr.clear()

    def test_bug_chat_send_when_my_num_none_must_not_stamp_hardcoded_node_id_or_drop_msg(self):
        addr = "AA:BB:CC:DD:EE:02"
        iface = _TempNoneIface(my_num=None)
        self._attach(addr, iface)
        try:
            code, res = self._request("POST", "/api/chat/send", {"text": "Radio B before my_num"})
            self.assertEqual(code, 200)
            msg = res.get("msg") or {}
            self.assertNotEqual(
                msg.get("from"),
                "!15bd0c0b",
                "record_api_sent_chat must not attribute unknown my_num=None sends to hardcoded !15bd0c0b",
            )

            # Once Radio B learns its real my_num, its own sent message must still appear in /api/v1/chats
            iface._my_num = 0x22222222
            iface.myInfo = mesh_pb2.MyNodeInfo(my_node_num=0x22222222)
            with self.hub._lock:
                self.hub._mm_chat_ram_cache_v6["key"] = None
            c_ch, ch_res = self._request("GET", "/api/v1/chats")
            self.assertEqual(c_ch, 200)
            texts = [m.get("text") for m in (ch_res.get("chats") or [])]
            self.assertIn("Radio B before my_num", texts)
        finally:
            self._detach()

    def test_bug_disconnect_must_clear_session_connected_status_hint(self):
        addr = "AA:BB:CC:DD:EE:02"
        iface = _TempNoneIface(my_num=0x22222222)
        self._attach(addr, iface)
        try:
            code_d, _ = self._request("POST", "/api/disconnect", {})
            self.assertEqual(code_d, 200)
            code_s, sess_res = self._request("GET", "/api/v1/session")
            self.assertEqual(code_s, 200)
            self.assertFalse(
                sess_res.get("connected"),
                f"/api/v1/session must report connected=False immediately after POST /api/disconnect: {sess_res}",
            )
        finally:
            self._detach()

    def test_bug_rf_engine_tile_cache_must_not_poison_on_startup_503(self):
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
                    class _FakeArr:
                        def __init__(self, shape, dtype=None):
                            self.shape = shape
                    stub.zeros = lambda shape, dtype=None: _FakeArr(shape, dtype)
                    stub.float32 = float
                    stub.uint8 = int
                    stub.ndarray = object
                sys.modules[pkg] = stub
                added_stubs.append(pkg)

        import rf_engine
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
        orig_dem = rf_engine.active_dem_base
        orig_u = rf_engine.urllib.request.urlopen
        orig_dec = rf_engine.decode_mvt_tile_raster
        rf_engine.active_vec_base = None
        rf_engine.active_dem_base = None
        rf_engine.bldg_cache.clear()
        rf_engine.dem_cache.clear()
        up_state = {"ok": False}

        def _flaky_urlopen(url, timeout=3):
            if not up_state["ok"]:
                raise OSError("503 Service Unavailable")
            class _R:
                status = 200
                def __enter__(self):
                    return self
                def __exit__(self, *a):
                    return False
                def read(self):
                    return b"MVT_TILE_" * 12
            return _R()

        try:
            rf_engine.urllib.request.urlopen = _flaky_urlopen
            rf_engine.decode_mvt_tile_raster = lambda raw, sz=256: ("B", "W", 17)
            _, _, cnt_before = rf_engine.fetch_bldg_tile(14, 123, 456)
            self.assertEqual(cnt_before, 0)

            up_state["ok"] = True
            self.assertIsNotNone(rf_engine.find_vec_base())
            _, _, cnt_after = rf_engine.fetch_bldg_tile(14, 123, 456)
            self.assertEqual(
                cnt_after,
                17,
                "fetch_bldg_tile must not poison bldg_cache when find_vec_base() failed with 503",
            )
        finally:
            rf_engine.np = orig_np
            rf_engine.urllib.request.urlopen = orig_u
            rf_engine.decode_mvt_tile_raster = orig_dec
            rf_engine.active_vec_base = orig_vec
            rf_engine.active_dem_base = orig_dem
            rf_engine.bldg_cache.clear()
            rf_engine.dem_cache.clear()
            for mod in added_stubs:
                sys.modules.pop(mod, None)

    def test_bug_trace_history_post_preserves_http_keepalive_rfile(self):
        body = b'{"dest":"!55667788"}'
        raw_ka = (
            f"POST /api/traceroute HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {len(body)}\r\n\r\n".encode("ascii")
            + body
            + b"GET /api/ping HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
        )
        sock = _InProcessSock(raw_ka)
        srv = type("Srv", (), {"server_name": "127.0.0.1", "server_port": 8651})()
        self.mt.MeshMapsHandler(sock, ("127.0.0.1", 55555), srv)
        resp = sock.wfile.getvalue().decode("ascii", errors="replace")
        self.assertEqual(
            resp.count("HTTP/1."),
            2,
            f"POST /api/traceroute must restore self.rfile so HTTP/1.1 keep-alive continues: {resp}",
        )

    def test_bug_standby_radio_switch_must_not_leak_previous_radio_chats(self):
        now = int(time.time())
        addr_a = "AA:BB:CC:DD:EE:01"
        addr_b = "AA:BB:CC:DD:EE:02"
        iface_a = _TempNoneIface(my_num=0x11111111)
        orig_mode = self.mt.mode
        orig_pref = self.mt.preferred_addr
        orig_last_sel = self.hub._mm_last_selected_addr_v6
        orig_hub_chat = None
        if os.path.exists(self.hub._HUB_CHAT_PATH):
            with open(self.hub._HUB_CHAT_PATH, "r", encoding="utf-8") as f:
                orig_hub_chat = f.read()

        try:
            with self.mt.CACHE._lock:
                self.mt.CACHE.data[addr_a] = {"nodes": {"1": "a"}, "channels": {}, "configs": {}, "messages": [], "updated": now - 10}
                self.mt.CACHE.data[addr_b] = {"nodes": {"2": "b"}, "channels": {}, "configs": {}, "messages": [], "updated": now - 5}
                self.mt.CACHE._dirty = True
            self.mt.CACHE.flush_disk()

            self.hub._append_chat_entry(addr_a, {
                "id": 1101, "from": "!33333333", "to": "!11111111", "ch": 0,
                "text": "Radio A secret DM", "ts": now - 20, "radioAddr": addr_a,
            }, save_disk=False)
            self.hub._append_chat_entry(addr_b, {
                "id": 2201, "from": "!44444444", "to": "!22222222", "ch": 0,
                "text": "Radio B standby DM", "ts": now - 10, "radioAddr": addr_b,
            }, save_disk=False)

            # Connect Radio A in active mode so _mm_last_selected_addr_v6 remembers Radio A
            with self.mt.lock:
                self.mt.mode = "auto"
            self._attach(addr_a, iface_a)
            c_a, r_a = self._request("GET", "/api/v1/chats")
            self.assertEqual(c_a, 200)
            self.assertIn("Radio A secret DM", [m.get("text") for m in (r_a.get("chats") or [])])

            # Disconnect Radio A and switch preferred_addr / radio-state.json to Radio B in standby
            self._detach()
            with self.mt.lock:
                self.mt.mode = "disconnected"
                self.mt.preferred_addr = addr_b
            self.mt.save_state("disconnected", addr_b)
            with self.hub._lock:
                self.hub._mm_chat_ram_cache_v6["key"] = None

            c_s, r_s = self._request("GET", "/api/v1/session")
            self.assertEqual(c_s, 200)
            self.assertEqual(
                r_s.get("active_addr"),
                addr_b,
                f"Standby /api/v1/session must switch to preferred radio {addr_b}, got {r_s}",
            )

            c_b, r_b = self._request("GET", "/api/v1/chats")
            self.assertEqual(c_b, 200)
            texts_b = [m.get("text") for m in (r_b.get("chats") or [])]
            self.assertIn("Radio B standby DM", texts_b)
            self.assertNotIn("Radio A secret DM", texts_b)
        finally:
            self._detach()
            with self.mt.lock:
                self.mt.mode = orig_mode
                self.mt.preferred_addr = orig_pref
            self.mt.save_state(orig_mode, orig_pref)
            with self.hub._lock:
                self.hub._mm_last_selected_addr_v6 = orig_last_sel
            if orig_hub_chat is None:
                if os.path.exists(self.hub._HUB_CHAT_PATH):
                    os.remove(self.hub._HUB_CHAT_PATH)
            else:
                with open(self.hub._HUB_CHAT_PATH, "w", encoding="utf-8") as f:
                    f.write(orig_hub_chat)

    def test_bug_self_reply_blocked_for_cached_self_msg_when_iface_my_num_none(self):
        import base64
        from meshtastic.protobuf import portnums_pb2

        now = int(time.time())
        addr = "AA:BB:CC:DD:EE:02"
        mi = mesh_pb2.FromRadio()
        mi.my_info.my_node_num = 0x22222222

        fr_self = mesh_pb2.FromRadio()
        fr_self.packet.id = 5000
        setattr(fr_self.packet, "from", 0x22222222)
        fr_self.packet.to = 0xFFFFFFFF
        fr_self.packet.rx_time = now - 600
        fr_self.packet.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
        fr_self.packet.decoded.payload = b"Older self message in CACHE"

        with self.mt.CACHE._lock:
            self.mt.CACHE.data[addr] = {
                "my_info": base64.b64encode(mi.SerializeToString()).decode("ascii"),
                "nodes": {},
                "channels": {},
                "configs": {},
                "messages": [{
                    "id": 5000,
                    "ts": now - 600,
                    "b64": base64.b64encode(fr_self.SerializeToString()).decode("ascii"),
                }],
                "sent_ids": [],
                "updated": now,
            }
            self.mt.CACHE._dirty = True
        self.mt.CACHE.flush_disk()

        # Push > 250 newer incoming entries into _chat_store so msg 5000 is truncated from _build_normalized_chats_v6[-250:]
        for idx in range(255):
            self.hub._append_chat_entry(addr, {
                "id": 6000 + idx,
                "from": "!99999999",
                "to": "^all",
                "ch": 0,
                "text": f"Newer incoming {idx}",
                "ts": now - 300 + idx,
                "radioAddr": addr,
            }, save_disk=False)

        iface = _TempNoneIface(my_num=None)
        self._attach(addr, iface)
        try:
            code, res = self._request("POST", "/api/chat/send", {
                "text": "Attempting self reply while iface.my_num is None",
                "replyId": 5000,
            })
            self.assertEqual(
                code,
                400,
                f"Self-reply to CACHE message from cached my_info node must be blocked even when iface my_num is None: {code} {res}",
            )
            self.assertFalse(res.get("ok"))
        finally:
            self._detach()


if __name__ == "__main__":
    unittest.main(verbosity=2)
