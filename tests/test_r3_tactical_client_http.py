import io
import json
import os
import re
import sys
import time
import unittest
from meshtastic.protobuf import channel_pb2

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge_test_helper import REPO_ROOT, load_bridge_modules

DOCKERIGNORE = os.path.join(REPO_ROOT, ".dockerignore")
NGINX_DOCKERFILE = os.path.join(REPO_ROOT, "nginx", "Dockerfile")
DOCKER_COMPOSE = os.path.join(REPO_ROOT, "docker-compose.yml")
UI_INDEX = os.path.join(REPO_ROOT, "ui", "index.html")
MOBILE_CHAT = os.path.join(REPO_ROOT, "mobile", "static", "mobile-chat.html")


def _read(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


def _dockerignore_allows(rel_path):
    """Evaluate Docker-style .dockerignore rules (last matching rule wins, parents must allow traversal)."""
    import fnmatch

    rules = []
    for raw in _read(DOCKERIGNORE).splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        rules.append(line)

    parts = rel_path.strip("/").split("/")
    # Verify each ancestor path prefix and the file path itself
    for depth in range(1, len(parts) + 1):
        prefix = "/".join(parts[:depth])
        ignored = False
        for pat in rules:
            neg = pat.startswith("!")
            p = pat[1:] if neg else pat
            p = p.rstrip("/")
            if fnmatch.fnmatch(prefix, p) or fnmatch.fnmatch(parts[depth - 1], p):
                ignored = not neg
        # If a directory prefix is ignored without a deeper !mobile/... rule, Docker skips subtree;
        # we allow continuing only if later rules un-ignore children under this prefix.
        if ignored and depth < len(parts):
            has_child_neg = any(
                r.startswith("!") and r[1:].strip("/").startswith(prefix + "/")
                for r in rules
            )
            if not has_child_neg:
                return False
        if depth == len(parts):
            return not ignored
    return True


class TestR3TacticalClientStaticContracts(unittest.TestCase):
    def test_docker_and_nginx_serve_mobile_chat(self):
        self.assertTrue(
            _dockerignore_allows("mobile/static/mobile-chat.html"),
            ".dockerignore must un-ignore mobile/static/mobile-chat.html via nested negations",
        )
        # Ensure other heavy mobile artifacts (e.g. mobile/android) remain excluded
        self.assertFalse(
            _dockerignore_allows("mobile/android/app/build.gradle"),
            ".dockerignore should still exclude mobile/android/**",
        )

        dockerfile = _read(NGINX_DOCKERFILE)
        self.assertIn(
            "mobile/static/mobile-chat.html",
            dockerfile,
            "nginx/Dockerfile must COPY mobile/static/mobile-chat.html to /usr/share/nginx/html/mobile-chat.html",
        )

        compose = _read(DOCKER_COMPOSE)
        self.assertRegex(
            compose,
            r"\./mobile/static/mobile-chat\.html:/usr/share/nginx/(?:html|mobile)/mobile-chat\.html",
            "docker-compose.yml meshmaps-ui must mount mobile/static/mobile-chat.html",
        )
        nginx_conf = _read(os.path.join(REPO_ROOT, "nginx", "default.conf.template"))
        if "/usr/share/nginx/mobile/mobile-chat.html" in compose:
            self.assertIn(
                "location = /mobile-chat.html",
                nginx_conf,
                "nginx/default.conf.template must route /mobile-chat.html when mounted under /usr/share/nginx/mobile/",
            )

    def test_ui_index_does_not_redirect_or_hide_chat_view(self):
        html = _read(UI_INDEX)
        self.assertIsNone(
            re.search(
                r"currentView\s*===\s*['\"]chat['\"][\s\S]{0,160}!\s*window\.MeshMapsNative[\s\S]{0,160}openMeshMapsView\s*\(\s*['\"]meshtastic['\"]",
                html,
            ),
            "ui/index.html must not redirect chat view to meshtastic when !window.MeshMapsNative",
        )
        self.assertIsNone(
            re.search(
                r"!\s*window\.MeshMapsNative[\s\S]{0,180}data-mm-view=\"chat\"[\s\S]{0,180}display\s*=\s*['\"]none['\"]",
                html,
            ),
            "ui/index.html must not hide [data-mm-view='chat'] / [data-mm-tab='chat'] when !window.MeshMapsNative",
        )

    def test_mobile_chat_dual_transport_and_decommissioned_web_proxy(self):
        chat_html = _read(MOBILE_CHAT)
        # Decommissioned legacy @meshtastic/web links/ports must be absent
        for forbidden in ("127.0.0.1:8650", "127.0.0.1:8450", "meshtasticWebPort", "btnOpenFullWeb", "btnCfgFullWeb"):
            self.assertNotIn(forbidden, chat_html, f"mobile-chat.html must not reference decommissioned '{forbidden}'")

        compose = _read(DOCKER_COMPOSE)
        nginx_conf = _read(os.path.join(REPO_ROOT, "nginx", "default.conf.template"))
        dockerfile = _read(NGINX_DOCKERFILE)
        self.assertNotIn("meshmaps-meshtastic-web", compose)
        self.assertNotIn("8450", compose)
        self.assertNotIn("meshweb_backend", nginx_conf)
        self.assertNotIn("8080", nginx_conf)
        self.assertNotIn("8450", dockerfile)
        self.assertNotIn("8080", dockerfile)

        # Dual transport: Native + HTTP ./api/* endpoints
        self.assertIn("MeshMapsNative", chat_html)
        for endpoint in ("./api/status", "./api/nodes", "./api/v1/chats", "./api/chat/send", "./api/channels", "./api/radio-config"):
            self.assertIn(endpoint, chat_html, f"mobile-chat.html HTTP fallback must use '{endpoint}'")

        # Traceroute poll loop >= 23 attempts (46s) to exceed 34s firmware cooldown
        m = re.search(r"tries\s*<\s*(\d+)", chat_html)
        self.assertIsNotNone(m, "Expected traceroute poll attempts check (tries < N) in mobile-chat.html")
        self.assertGreaterEqual(int(m.group(1)), 23, f"Traceroute poll attempts ({m.group(1)}) must be >= 23 (46s)")

        # Sync History button present
        self.assertIn("Sync History", chat_html, "mobile-chat.html must provide a Sync History button")


class _MockLocalNode:
    def __init__(self, mt):
        ch0 = channel_pb2.Channel()
        ch0.index = 0
        ch0.role = 1
        ch0.settings.name = "LongFast"
        ch0.settings.psk = b"\x01"
        self.channels = [ch0]
        self.localConfig = mt.config_pb2.Config() if hasattr(mt, "config_pb2") else None
        self.saved_channels = []
        self.reboot_called = False

    def writeChannel(self, idx):
        self.saved_channels.append(idx)

    def writeConfig(self, section):
        pass

    def setOwner(self, long_name=None, short_name=None, is_licensed=False):
        pass

    def reboot(self, secs=2):
        self.reboot_called = True


class _MockIface:
    def __init__(self, mt, my_num=0x11223344):
        self._my_num = my_num
        self.localNode = _MockLocalNode(mt)
        self.sent_texts = []
        self.telemetry_requests = []
        self.nodesByNum = {
            my_num: {
                "num": my_num,
                "user": {"id": f"!{my_num:08x}", "shortName": "BASE", "longName": "Local Base", "role": "ROUTER"},
                "position": {"latitude": 43.15, "longitude": -77.61, "altitude": 150},
                "deviceMetrics": {"batteryLevel": 100, "voltage": 4.18, "channelUtilization": 10.5, "airUtilTx": 1.2},
                "lastHeard": int(time.time()),
            },
            0x55667788: {
                "num": 0x55667788,
                "user": {"id": "!55667788", "shortName": "NGPS", "longName": "No-GPS Handheld", "role": "CLIENT"},
                "position": {},  # GPS-less node!
                "deviceMetrics": {"batteryLevel": 77, "voltage": 3.95},
                "lastHeard": int(time.time()),
            },
        }

    def getMyNodeInfo(self):
        return {"num": self._my_num}

    def sendText(self, text, destinationId="^all", wantAck=True, channelIndex=0):
        self.sent_texts.append({"text": text, "dest": destinationId, "ch": channelIndex})
        pkt = type("Pkt", (), {"id": 987654321})()
        return pkt

    def sendTelemetry(self, destinationId="^all", wantResponse=True, channelIndex=0):
        self.telemetry_requests.append(destinationId)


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


class TestR3BridgeHttpEndpoints(unittest.TestCase):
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
        with self.hub._lock:
            self.hub._chat_store.clear()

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

    def _attach_mock_session(self):
        addr = "AA:BB:CC:DD:EE:10"
        iface = _MockIface(self.mt)
        with self.mt.lock:
            self.mt.active_addr = addr
            self.mt.sessions[addr] = {
                "iface": iface,
                "info": {"name": "MockRadio", "address": addr, "type": "ble"},
                "started": time.time(),
            }
        # Stub _iface_alive if needed
        self._orig_alive = self.mt._iface_alive
        self.mt._iface_alive = lambda ifc: ifc is iface
        return addr, iface

    def _detach_mock_session(self):
        if hasattr(self, "_orig_alive"):
            self.mt._iface_alive = self._orig_alive
        with self.mt.lock:
            self.mt.sessions.clear()
            self.mt.active_addr = None

    def test_malformed_json_returns_400(self):
        for ep in ("/api/chat/send", "/api/channels/save", "/api/radio-config", "/api/ping"):
            code, _ = self._request("POST", ep, raw_bytes=b"{not-valid-json")
            self.assertEqual(code, 400, f"Malformed JSON on POST {ep} must return HTTP 400, got {code}")

    def test_disconnected_endpoints_return_503(self):
        code, data = self._request("POST", "/api/chat/send", {"text": "hi", "channel": 0, "destId": "^all"})
        self.assertEqual(code, 503)
        self.assertEqual(data.get("ok"), False)

        for ep in ("/api/reboot", "/api/telemetry/request", "/api/radio-config", "/api/channels/save"):
            code, data = self._request("POST", ep, {"destId": "!55667788"})
            self.assertEqual(code, 503, f"POST {ep} when disconnected should return 503, got {code}")

    def test_api_nodes_includes_gpsless_nodes(self):
        addr, iface = self._attach_mock_session()
        try:
            code, payload = self._request("GET", "/api/nodes")
            self.assertEqual(code, 200)
            nodes = payload.get("nodes") if isinstance(payload, dict) else payload
            self.assertIsInstance(nodes, list)
            ids = {n.get("id") for n in nodes}
            self.assertIn("!55667788", ids, "/api/nodes must include GPS-less NodeDB entries")
            self.assertIn("!11223344", ids)
        finally:
            self._detach_mock_session()

    def test_chat_send_and_normalized_chats_schema(self):
        addr, iface = self._attach_mock_session()
        try:
            code, send_res = self._request("POST", "/api/chat/send", {"text": "Tactical check 123", "channel": 0, "destId": "^all"})
            self.assertEqual(code, 200)
            self.assertTrue(send_res.get("ok"))
            self.assertEqual(len(iface.sent_texts), 1)
            self.assertEqual(iface.sent_texts[0]["text"], "Tactical check 123")

            code, chats_res = self._request("GET", "/api/v1/chats")
            self.assertEqual(code, 200)
            msgs = chats_res.get("chats") if isinstance(chats_res, dict) else chats_res
            if msgs is None and isinstance(chats_res, dict):
                msgs = chats_res.get("messages")
            self.assertIsInstance(msgs, list)
            hit = next((m for m in msgs if m.get("text") == "Tactical check 123"), None)
            self.assertIsNotNone(hit, "Sent chat message must appear in GET /api/v1/chats")
            for k in ("id", "from", "fromName", "fromShort", "to", "channel", "threadKey", "text", "ts", "outgoing", "delivery"):
                self.assertIn(k, hit, f"/api/v1/chats entry missing normalized key '{k}'")
        finally:
            self._detach_mock_session()

    def test_channels_and_radio_config_get(self):
        addr, iface = self._attach_mock_session()
        try:
            code, ch_res = self._request("GET", "/api/channels")
            self.assertEqual(code, 200)
            chans = ch_res.get("channels") if isinstance(ch_res, dict) else ch_res
            self.assertIsInstance(chans, list)
            self.assertGreaterEqual(len(chans), 1)

            code, cfg_res = self._request("GET", "/api/radio-config")
            self.assertEqual(code, 200)
            self.assertIsInstance(cfg_res, dict)
        finally:
            self._detach_mock_session()


if __name__ == "__main__":
    unittest.main(verbosity=2)
