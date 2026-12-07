import importlib.util
import io
import json
import os
import sys
import threading
import unittest
from types import ModuleType
from unittest.mock import patch

from meshtastic.protobuf import localonly_pb2, channel_pb2

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge_test_helper import load_bridge_modules

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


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
    def __init__(self):
        ch0 = channel_pb2.Channel()
        ch0.index = 0
        ch0.role = 1
        ch0.settings.name = "LongFast"
        ch0.settings.psk = b"\x01"
        self.channels = [ch0]
        self.localConfig = localonly_pb2.LocalConfig()
        self.localConfig.security.public_key = b"\x11" * 32
        self.localConfig.security.private_key = b"\x99" * 32
        self.moduleConfig = localonly_pb2.LocalModuleConfig()


class _FakeIface:
    def __init__(self):
        self.localNode = _FakeLocalNode()
        self.nodesByNum = {}
        self.isConnected = threading.Event()
        self.isConnected.set()

    def getMyNodeInfo(self):
        return {"num": 0x11223344}


def _parse_http_response(raw: bytes):
    head, _, body = raw.partition(b"\r\n\r\n")
    lines = head.decode("ascii", errors="replace").split("\r\n")
    status = int(lines[0].split(" ", 2)[1])
    headers = {}
    for ln in lines[1:]:
        if ":" in ln:
            k, v = ln.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    return status, headers, body


class R11SecurityHardeningTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mt, cls.hub = load_bridge_modules()

    def _raw_request(self, method: str, path: str, body: bytes = b"", headers=None):
        hdrs = {"Host": "127.0.0.1:8651", "Connection": "close"}
        if headers:
            hdrs.update(headers)
        if body or method in ("POST", "PUT"):
            if "Content-Length" not in hdrs:
                hdrs["Content-Length"] = str(len(body))
        head = f"{method} {path} HTTP/1.1\r\n" + "".join(f"{k}: {v}\r\n" for k, v in hdrs.items()) + "\r\n"
        sock = _InProcessSock(head.encode("ascii") + body)
        srv = type("Srv", (), {"server_name": "127.0.0.1", "server_port": 8651})()
        self.mt.MeshMapsHandler(sock, ("127.0.0.1", 54321), srv)
        return _parse_http_response(sock.wfile.getvalue())

    def test_no_wildcard_cors_or_pna_headers_on_bridge_or_planner(self):
        for ep in ("/api/status", "/api/radio-config", "/api/trace-history", "/api/update-progress"):
            st, hdrs, _ = self._raw_request("GET", ep)
            self.assertEqual(st, 200, f"{ep} returned {st}")
            self.assertNotIn("access-control-allow-origin", hdrs, f"{ep} must not expose ACAO *")
            self.assertNotIn("access-control-allow-private-network", hdrs, f"{ep} must not expose PNA")
            self.assertEqual(hdrs.get("x-content-type-options"), "nosniff")

        st_opt, opt_hdrs, _ = self._raw_request("OPTIONS", "/api/radio-config")
        self.assertEqual(st_opt, 204)
        self.assertNotIn("access-control-allow-origin", opt_hdrs)
        self.assertNotIn("access-control-allow-private-network", opt_hdrs)

        # Verify relay_planner HTTP handler also omits ACAO * and blocks cross-site
        added = []
        for mod_name in ("numpy", "contourpy"):
            if mod_name not in sys.modules:
                stub = ModuleType(mod_name)
                if mod_name == "numpy":
                    stub.float32 = float
                    stub.int32 = int
                    stub.uint8 = int
                sys.modules[mod_name] = stub
                added.append(mod_name)
        try:
            rp_path = os.path.join(REPO_ROOT, "rf-engine", "relay_planner.py")
            spec = importlib.util.spec_from_file_location("r11_relay_planner", rp_path)
            rp = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(rp)
            rp._rf_mod = type("RfStub", (), {})()
            with patch.object(rp, "compute_optimal_relay_sites", return_value={"ok": True, "sites": []}):
                sock = _InProcessSock(b"GET /api/relay-planner?top=3 HTTP/1.1\r\nHost: 127.0.0.1:8460\r\nConnection: close\r\n\r\n")
                srv = type("Srv", (), {"server_name": "127.0.0.1", "server_port": 8460})()
                rp._PlannerHandler(sock, ("127.0.0.1", 54322), srv)
                st_p, hdrs_p, _ = _parse_http_response(sock.wfile.getvalue())
                self.assertEqual(st_p, 200)
                self.assertNotIn("access-control-allow-origin", hdrs_p)
                self.assertEqual(hdrs_p.get("x-content-type-options"), "nosniff")

                sock_xs = _InProcessSock(b"GET /api/relay-planner?top=3 HTTP/1.1\r\nHost: 127.0.0.1:8460\r\nSec-Fetch-Site: cross-site\r\nConnection: close\r\n\r\n")
                rp._PlannerHandler(sock_xs, ("127.0.0.1", 54323), srv)
                st_xs, _, _ = _parse_http_response(sock_xs.wfile.getvalue())
                self.assertEqual(st_xs, 403)
        finally:
            for m in added:
                sys.modules.pop(m, None)

    def test_cross_site_and_simple_post_content_type_blocked(self):
        for m, ep in (
            ("GET", "/api/radio-config"),
            ("GET", "/api/trace-history"),
            ("GET", "/api/status"),
            ("POST", "/api/node-admin"),
            ("POST", "/api/apply-update"),
            ("POST", "/api/trace-history/clear"),
            ("POST", "/api/connect"),
        ):
            st, _, _ = self._raw_request(m, ep, b"{}", {"Sec-Fetch-Site": "cross-site", "Content-Type": "application/json"})
            self.assertEqual(st, 403, f"Cross-site {m} {ep} must return 403, got {st}")

        for ctype in ("text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=abc"):
            st, _, _ = self._raw_request("POST", "/api/node-admin", b'{"action":"reboot"}', {"Content-Type": ctype})
            self.assertEqual(st, 415, f"Simple POST {ctype} must return 415, got {st}")

    def test_oversized_content_length_returns_413_without_oom_read(self):
        for ep in ("/api/radio-config", "/api/connect", "/api/apply-update", "/api/traceroute"):
            st, _, body = self._raw_request(
                "POST",
                ep,
                b"",
                {"Content-Length": "1000000", "Content-Type": "application/json"},
            )
            self.assertEqual(st, 413, f"{ep} oversized Content-Length must return 413, got {st}: {body!r}")

    def test_get_radio_config_redacts_private_key_with_hasPrivateKey_flag(self):
        addr = "AA:BB:CC:DD:EE:99"
        iface = _FakeIface()
        with self.mt.lock:
            orig_active = self.mt.active_addr
            self.mt.sessions[addr] = {
                "iface": iface,
                "info": {"name": "SecNode", "address": addr, "type": "ble"},
                "started": 0,
            }
            self.mt.active_addr = addr
        try:
            st, _, body = self._raw_request("GET", "/api/radio-config")
            self.assertEqual(st, 200)
            data = json.loads(body.decode("utf-8"))
            self.assertTrue(data["ok"])
            sec = data["config"]["security"]
            self.assertEqual(sec["privateKey"], "", "GET /api/radio-config must NEVER return raw 32-byte privateKey")
            self.assertTrue(sec["hasPrivateKey"], "hasPrivateKey should reflect key presence on radio")
        finally:
            with self.mt.lock:
                self.mt.sessions.pop(addr, None)
                self.mt.active_addr = orig_active

    def test_connect_blocks_unsafe_tcp_targets_and_allows_adb_relay_and_lan(self):
        for bad_target in (
            "tcp:127.0.0.1:8651",
            "tcp:127.0.0.1:8513",
            "/dev/tcp/localhost:8451",
            "tcp:169.254.169.254:80",
            "tcp:meshmaps-rf:8460",
            "tcp:0.0.0.0:4403",
        ):
            payload = json.dumps({"type": "tcp", "address": bad_target}).encode("utf-8")
            st, _, body = self._raw_request("POST", "/api/connect", payload, {"Content-Type": "application/json"})
            self.assertEqual(st, 400, f"Unsafe TCP target {bad_target} should return 400, got {st}: {body!r}")
            ok_v, _ = self.mt._validate_tcp_target(bad_target)
            self.assertFalse(ok_tcp := ok_v)

        # Ensure meshweb_hub-wrapped MeshMapsHandler (production path) enforces the same guard without NameError
        self.hub.wrap_http_handler(self.mt.MeshMapsHandler)
        st_w, _, body_w = self._raw_request(
            "POST",
            "/api/connect",
            json.dumps({"type": "tcp", "address": "tcp:127.0.0.1:8651"}).encode("utf-8"),
            {"Content-Type": "application/json"},
        )
        self.assertEqual(st_w, 400, f"Wrapped MeshMapsHandler must block unsafe tcp target: {body_w!r}")

        for good_target in ("tcp:127.0.0.1:4403", "tcp:192.168.1.50:4403", "/dev/tcp/192.168.4.1:4403"):
            ok_v, err = self.mt._validate_tcp_target(good_target)
            self.assertTrue(ok_v, f"Valid TCP target {good_target} rejected unexpectedly: {err}")

    def test_repo_hygiene_agents_workflow_and_android_webview(self):
        with open(os.path.join(REPO_ROOT, "AGENTS.md"), "r", encoding="utf-8") as f:
            agents_txt = f.read()
        for leak in ("100.91.10.91", "KylesRaspberryPi", "Flaherty_NAS", "prymz@100", r"C:\Users\prymz"):
            self.assertNotIn(leak, agents_txt, f"AGENTS.md must not contain personal infrastructure token: {leak}")

        with open(os.path.join(REPO_ROOT, ".github", "workflows", "docker-publish.yml"), "r", encoding="utf-8") as f:
            wf_txt = f.read()
        self.assertNotIn('      - "mobile/**"', wf_txt, "docker-publish.yml must not ignore mobile/static/mobile-chat.html")
        self.assertIn('      - "mobile/android/**"', wf_txt)

        ma_path = os.path.join(REPO_ROOT, "mobile", "android", "app", "src", "main", "java", "com", "prymz", "meshmaps", "MainActivity.java")
        with open(ma_path, "r", encoding="utf-8") as f:
            ma_txt = f.read()
        self.assertIn("MIXED_CONTENT_NEVER_ALLOW", ma_txt)
        self.assertIn("setAcceptThirdPartyCookies(wv, false)", ma_txt)

        # Release version consistency across VERSION, bridge/VERSION, mobile, ui/index.html, and native-entry.ts
        with open(os.path.join(REPO_ROOT, "VERSION"), "r", encoding="utf-8") as f:
            root_ver = f.read().strip().lstrip("v")
        with open(os.path.join(REPO_ROOT, "bridge", "VERSION"), "r", encoding="utf-8") as f:
            self.assertEqual(f.read().strip().lstrip("v"), root_ver, "bridge/VERSION must match VERSION")
        with open(os.path.join(REPO_ROOT, "mobile", "package.json"), "r", encoding="utf-8") as f:
            self.assertEqual(json.load(f).get("version"), root_ver, "mobile/package.json version must match VERSION")
        with open(os.path.join(REPO_ROOT, "mobile", "android", "app", "build.gradle"), "r", encoding="utf-8") as f:
            self.assertIn(f'versionName "{root_ver}"', f.read(), "build.gradle versionName must match VERSION")
        with open(os.path.join(REPO_ROOT, "ui", "index.html"), "r", encoding="utf-8") as f:
            self.assertIn(f'id="mmVersionBadge"', f.read())
        with open(os.path.join(REPO_ROOT, "ui", "index.html"), "r", encoding="utf-8") as f:
            ui_html = f.read()
            self.assertIn(f'>v{root_ver}</span>', ui_html, "ui/index.html mmVersionBadge must match VERSION")
        with open(os.path.join(REPO_ROOT, "mobile", "src", "native-entry.ts"), "r", encoding="utf-8") as f:
            self.assertIn(f'"v{root_ver}"', f.read(), "native-entry.ts APP_VERSION fallback must match VERSION")


class TestUpdaterHardening(unittest.TestCase):
    def test_self_update_scripts_omit_hardcoded_service_names(self):
        ps1_path = os.path.join(REPO_ROOT, "scripts", "self_update.ps1")
        sh_path = os.path.join(REPO_ROOT, "scripts", "self_update.sh")
        with open(ps1_path, "r", encoding="utf-8") as f:
            ps1_lines = [ln for ln in f.read().splitlines() if "compose" in ln and '"up"' in ln]
        with open(sh_path, "r", encoding="utf-8") as f:
            sh_lines = [ln for ln in f.read().splitlines() if "docker compose" in ln and " up " in ln]

        self.assertEqual(len(ps1_lines), 1, "Expected one docker compose up invocation in self_update.ps1")
        self.assertEqual(len(sh_lines), 1, "Expected one docker compose up invocation in self_update.sh")
        for line in ps1_lines + sh_lines:
            self.assertIn("--remove-orphans", line)
            self.assertIn("--force-recreate", line)
            self.assertIn("--build", line)
            for svc in ("meshmaps-ui", "meshmaps-bridge", "meshmaps-rf", "meshmaps-meshtastic-web"):
                self.assertNotIn(svc, line, f"self-update script must not hardcode service name {svc}: {line}")

    def test_updater_cache_ttl_online_and_offline_expiration(self):
        upd_path = os.path.join(REPO_ROOT, "bridge", "updater.py")
        spec = importlib.util.spec_from_file_location("mm_updater_ttl_test", upd_path)
        upd = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(upd)

        now_box = [1000.0]
        responses = [
            {"tag": "v3.9.0", "tuple": (3, 9, 0), "sha": "aaa1111", "notes": "n1", "publishedAt": "2026-12-06"},
            {"tag": "v3.9.1", "tuple": (3, 9, 1), "sha": "bbb2222", "notes": "n2", "publishedAt": "2026-12-07"},
            {"tag": "v3.9.2", "tuple": (3, 9, 2), "sha": "ccc3333", "notes": "n3", "publishedAt": "2026-12-08"},
            None,
            {"tag": "v3.9.3", "tuple": (3, 9, 3), "sha": "ddd4444", "notes": "n4", "publishedAt": "2026-12-09"},
        ]
        fetch_count = [0]

        def fake_fetch():
            idx = fetch_count[0]
            fetch_count[0] += 1
            return responses[idx]

        with (
            patch.object(upd.time, "monotonic", side_effect=lambda: now_box[0]),
            patch.object(upd, "get_current_version", return_value="v3.9.0"),
            patch.object(upd, "_fetch_latest_via_git", side_effect=fake_fetch),
            patch.object(upd, "_fetch_latest_via_github_api", return_value=None),
        ):
            r1 = upd.check_startup_update()
            self.assertFalse(r1["offline"])
            self.assertEqual(r1["latestVersion"], "v3.9.0")
            self.assertIn("--remove-orphans", r1["manualCommand"])
            self.assertEqual(fetch_count[0], 1)

            now_box[0] += 3600.0
            r2 = upd.check_startup_update()
            self.assertEqual(r2["latestVersion"], "v3.9.0")
            self.assertEqual(fetch_count[0], 1)

            now_box[0] += upd._CACHE_TTL_SEC
            r3 = upd.check_startup_update()
            self.assertEqual(r3["latestVersion"], "v3.9.1")
            self.assertTrue(r3["updateAvailable"])
            self.assertEqual(fetch_count[0], 2)

            r4 = upd.check_startup_update(force=True)
            self.assertEqual(r4["latestVersion"], "v3.9.2")
            self.assertEqual(fetch_count[0], 3)

            now_box[0] += upd._CACHE_TTL_SEC + 1.0
            r5 = upd.check_startup_update()
            self.assertTrue(r5["offline"])
            self.assertEqual(fetch_count[0], 4)

            now_box[0] += 60.0
            r6 = upd.check_startup_update()
            self.assertTrue(r6["offline"])
            self.assertEqual(fetch_count[0], 4)

            now_box[0] += upd._OFFLINE_RETRY_TTL_SEC
            r7 = upd.check_startup_update()
            self.assertFalse(r7["offline"])
            self.assertEqual(r7["latestVersion"], "v3.9.3")
            self.assertEqual(fetch_count[0], 5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
