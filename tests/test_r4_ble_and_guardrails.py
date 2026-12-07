import ast
import os
import re
import sys
import unittest
from types import SimpleNamespace

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge_test_helper import REPO_ROOT, load_bridge_modules


class TestR4PiBleScanRetention(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mt, cls.hub = load_bridge_modules()

    def setUp(self):
        self._orig_has_ble = self.mt._HAS_BLE_ADAPTER
        self._orig_ble_reason = self.mt._BLE_REASON
        self._orig_adapter = self.mt.BLE_ADAPTER
        self._orig_scanner = self.mt._OrigBleakScanner
        self._orig_sys = self.mt.sys
        self._orig_find_ports = self.mt.findPorts
        self._orig_winrt_enrich = self.mt._winrt_enrich_and_connected
        self._orig_new_loop = self.mt.asyncio.new_event_loop
        self._orig_set_loop = self.mt.asyncio.set_event_loop
        self._orig_sleep = self.mt.asyncio.sleep
        self.mt._DISCOVERED_BLE_CACHE.clear()
        self.mt._LAST_BLE_SCAN_TS = 0.0
        self.mt.findPorts = lambda *a, **kw: []

        async def _noop_winrt(*a, **kw):
            return None

        async def _noop_sleep(*a, **kw):
            return None

        class _SyncCoroLoop:
            def run_until_complete(self, coro):
                try:
                    while True:
                        coro.send(None)
                except StopIteration as stop:
                    return stop.value

            def close(self):
                pass

        self.mt._winrt_enrich_and_connected = _noop_winrt
        self.mt.asyncio.new_event_loop = lambda: _SyncCoroLoop()
        self.mt.asyncio.set_event_loop = lambda lp: None
        self.mt.asyncio.sleep = _noop_sleep

    def tearDown(self):
        self.mt._HAS_BLE_ADAPTER = self._orig_has_ble
        self.mt._BLE_REASON = self._orig_ble_reason
        self.mt.BLE_ADAPTER = self._orig_adapter
        self.mt._OrigBleakScanner = self._orig_scanner
        self.mt.sys = self._orig_sys
        self.mt.findPorts = self._orig_find_ports
        self.mt._winrt_enrich_and_connected = self._orig_winrt_enrich
        self.mt.asyncio.new_event_loop = self._orig_new_loop
        self.mt.asyncio.set_event_loop = self._orig_set_loop
        self.mt.asyncio.sleep = self._orig_sleep
        self.mt._DISCOVERED_BLE_CACHE.clear()

    def test_scan_all_retains_nameless_uuid_matched_meshtastic_ble_on_linux(self):
        self.mt._HAS_BLE_ADAPTER = True
        self.mt.BLE_ADAPTER = None
        self.mt.sys = SimpleNamespace(platform="linux")
        mesh_uuid = self.mt._MESH_SERVICE_UUID

        class _FakeScanner:
            def __init__(self, detection_callback=None, **kwargs):
                self._cb = detection_callback

            async def start(self):
                dev = SimpleNamespace(address="DE:AD:BE:EF:12:34", name="")
                adv = SimpleNamespace(
                    local_name="",
                    rssi=-63,
                    manufacturer_data={},
                    service_uuids=[mesh_uuid],
                    service_data={},
                )
                self._cb(dev, adv)

            async def stop(self):
                pass

        self.mt._OrigBleakScanner = _FakeScanner
        radios = self.mt.scan_all(timeout=0.02, force=True)
        addrs = {r.get("address"): r for r in radios}
        self.assertIn(
            "DE:AD:BE:EF:12:34",
            addrs,
            "scan_all() must retain newly discovered UUID-matched 'Meshtastic (XX:XX)' BLE radios on Linux",
        )
        self.assertTrue(
            addrs["DE:AD:BE:EF:12:34"]["name"].startswith("Meshtastic ("),
            f"Expected fallback 'Meshtastic (12:34)' label, got {addrs['DE:AD:BE:EF:12:34']['name']}",
        )

    def test_bleak_scanner_retries_without_adapter_on_failure(self):
        self.mt._HAS_BLE_ADAPTER = True
        self.mt.BLE_ADAPTER = "hci9"
        self.mt.sys = SimpleNamespace(platform="linux")
        mesh_uuid = self.mt._MESH_SERVICE_UUID
        seen_kwargs = []

        class _RetryScanner:
            def __init__(self, detection_callback=None, **kwargs):
                seen_kwargs.append(dict(kwargs))
                if "adapter" in kwargs:
                    raise RuntimeError("Adapter hci9 not found")
                self._cb = detection_callback

            async def start(self):
                dev = SimpleNamespace(address="DE:AD:BE:EF:56:78", name="ThinkNode_5678")
                adv = SimpleNamespace(
                    local_name="ThinkNode_5678",
                    rssi=-58,
                    manufacturer_data={},
                    service_uuids=[mesh_uuid],
                    service_data={},
                )
                self._cb(dev, adv)

            async def stop(self):
                pass

        self.mt._OrigBleakScanner = _RetryScanner
        radios = self.mt.scan_all(timeout=0.02, force=True)
        self.assertTrue(any("adapter" in k for k in seen_kwargs), "First BleakScanner attempt should pass configured adapter")
        self.assertTrue(any("adapter" not in k for k in seen_kwargs), "BleakScanner must retry without adapter= on failure")
        addrs = {r.get("address") for r in radios}
        self.assertIn("DE:AD:BE:EF:56:78", addrs, "Retry without adapter= must discover BLE radio")

    def test_status_exposes_ble_available_and_ble_reason(self):
        self.mt._HAS_BLE_ADAPTER = False
        self.mt._BLE_REASON = "Linux D-Bus socket not mounted"
        payload = self.mt.build_ui_payload()
        self.assertIn("ble_available", payload)
        self.assertFalse(payload["ble_available"])
        self.assertIn("ble_reason", payload)
        self.assertTrue(isinstance(payload["ble_reason"], str) and len(payload["ble_reason"]) > 0)

        self.mt._HAS_BLE_ADAPTER = True
        self.mt._BLE_REASON = ""
        payload_ok = self.mt.build_ui_payload()
        self.assertIn("ble_available", payload_ok)
        self.assertTrue(payload_ok["ble_available"])
        self.assertIn("ble_reason", payload_ok)

    def test_linux_bluez_paired_lookup_and_needs_pin(self):
        import ble_pin_pair as bpp

        mac_unpaired = "AA:BB:CC:DD:EE:01"
        mac_paired = "AA:BB:CC:DD:EE:02"
        orig_load = bpp._load_winrt_ble
        orig_has_bz = bpp._has_bluez_dbus
        orig_query = bpp._query_is_paired_bluez_async
        orig_loop = bpp._ensure_pair_loop

        class _ImmediateLoop:
            pass

        orig_rc_ts = bpp.asyncio.run_coroutine_threadsafe
        try:
            bpp._bluez_paired_cache.clear()
            bpp._recently_paired.pop(mac_unpaired, None)
            bpp._recently_paired.pop(mac_paired, None)
            bpp.clear_auth_failed(mac_unpaired)
            bpp.clear_auth_failed(mac_paired)
            bpp._load_winrt_ble = lambda: (None, None, None)
            bpp._has_bluez_dbus = lambda: True
            bpp._ensure_pair_loop = lambda: _ImmediateLoop()

            async def _fake_query(m):
                return m == mac_paired

            def _fake_rc_ts(coro, lp):
                try:
                    while True:
                        coro.send(None)
                except StopIteration as stop:
                    val = stop.value
                class _Fut:
                    def result(self, timeout=None):
                        return val
                return _Fut()

            bpp._query_is_paired_bluez_async = _fake_query
            bpp.asyncio.run_coroutine_threadsafe = _fake_rc_ts

            self.assertFalse(bpp.is_device_paired_windows(mac_unpaired))
            self.assertTrue(bpp.needs_pin_before_connect(mac_unpaired))
            self.assertTrue(bpp.is_device_paired_windows(mac_paired))
            self.assertFalse(bpp.needs_pin_before_connect(mac_paired))

            bpp.mark_auth_failed(mac_paired)
            self.assertFalse(bpp.is_device_paired_windows(mac_paired))
            self.assertTrue(bpp.needs_pin_before_connect(mac_paired))
        finally:
            bpp._load_winrt_ble = orig_load
            bpp._has_bluez_dbus = orig_has_bz
            bpp._query_is_paired_bluez_async = orig_query
            bpp._ensure_pair_loop = orig_loop
            bpp.asyncio.run_coroutine_threadsafe = orig_rc_ts
            bpp._bluez_paired_cache.clear()
            bpp.clear_auth_failed(mac_paired)

    def test_clean_ble_cancelled_vs_remote_close_and_auth_error(self):
        fake = self.mt.CleanBLE.__new__(self.mt.CleanBLE)
        fake._aborted_by_user = False
        fake._closing = True
        fake._epoch = self.mt.cancel_epoch
        fake.heartbeatTimer = None
        fake.client = None
        orig_mode = self.mt.mode
        try:
            self.mt.mode = "manual"
            self.assertFalse(
                fake._cancelled(),
                "_closing from a remote GATT disconnect must NOT mark CleanBLE._cancelled() as user switch",
            )
            self.mt.safe_close_iface(fake)
            self.assertTrue(
                fake._cancelled(),
                "safe_close_iface() must set _aborted_by_user=True so _cancelled() returns True",
            )
        finally:
            self.mt.mode = orig_mode

        self.assertTrue(self.mt._is_ble_auth_error("[org.bluez.Error.NotPermitted] Not paired"))
        self.assertTrue(self.mt._is_ble_auth_error("Insufficient Authentication"))
        self.assertFalse(self.mt._is_ble_auth_error("Device with address E7:97:8E:46:8B:2A was not found"))


class TestR4AgentsGuardrails(unittest.TestCase):
    TEXT_EXTS = {
        ".py", ".js", ".mjs", ".ts", ".html", ".css", ".yml", ".yaml",
        ".sh", ".template", ".ps1", ".bat", ".json", ".md",
    }
    SCAN_ROOTS = [
        "ui",
        "bridge",
        "mobile/src",
        "mobile/static",
        "nginx",
        "rf-engine",
        "scripts",
        "tests",
    ]
    TOP_FILES = [
        "docker-compose.yml",
        "docker-compose.linux-ble.yml",
        "docker-compose.ghcr.yml",
        ".dockerignore",
    ]
    SKIP_DIRS = {"__pycache__", "node_modules", ".venv", "lib", "assets"}

    def _iter_repo_text_files(self):
        for rel in self.TOP_FILES:
            p = os.path.join(REPO_ROOT, rel)
            if os.path.isfile(p):
                yield p
        for rel_root in self.SCAN_ROOTS:
            base = os.path.join(REPO_ROOT, rel_root)
            if not os.path.isdir(base):
                continue
            for dirpath, dirnames, filenames in os.walk(base):
                dirnames[:] = [d for d in dirnames if d not in self.SKIP_DIRS]
                for fn in filenames:
                    ext = os.path.splitext(fn)[1].lower()
                    if ext in self.TEXT_EXTS or fn in ("Dockerfile", ".dockerignore"):
                        yield os.path.join(dirpath, fn)

    def test_zero_bom_and_correct_line_endings(self):
        bom_failures = []
        lf_failures = []
        crlf_failures = []
        for p in self._iter_repo_text_files():
            rel = os.path.relpath(p, REPO_ROOT)
            with open(p, "rb") as f:
                raw = f.read()
            if raw.startswith(b"\xef\xbb\xbf"):
                bom_failures.append(rel)
            ext = os.path.splitext(p)[1].lower()
            if ext in (".ps1", ".bat"):
                # Windows batch/PowerShell scripts require CRLF when multiline
                if b"\n" in raw and b"\r\n" not in raw:
                    crlf_failures.append(rel)
            else:
                if b"\r\n" in raw:
                    lf_failures.append(rel)

        self.assertEqual(bom_failures, [], f"UTF-8 BOM found in: {bom_failures}")
        self.assertEqual(lf_failures, [], f"CRLF found in non-.ps1/.bat files: {lf_failures}")
        self.assertEqual(crlf_failures, [], f"Missing CRLF in .ps1/.bat files: {crlf_failures}")

    def test_zero_external_cdn_urls_in_runtime_assets(self):
        cdn_re = re.compile(
            r"https?://(?:cdn\.|unpkg\.com|cdn\.jsdelivr\.net|fonts\.googleapis\.com|fonts\.gstatic\.com|cdnjs\.cloudflare\.com)",
            re.I,
        )
        hits = []
        for p in self._iter_repo_text_files():
            rel = os.path.relpath(p, REPO_ROOT).replace("\\", "/")
            if rel.startswith("tests/"):
                continue
            if not rel.startswith(("ui/", "mobile/src/", "mobile/static/", "bridge/")):
                continue
            with open(p, "r", encoding="utf-8", errors="replace") as f:
                txt = f.read()
            m = cdn_re.search(txt)
            if m:
                hits.append(f"{rel}: {m.group(0)}")
        self.assertEqual(hits, [], f"External CDN URLs forbidden (offline-first): {hits}")

    def test_zero_cwe113_header_reflection_in_python_handlers(self):
        py_files = [
            os.path.join(REPO_ROOT, "bridge", fn)
            for fn in os.listdir(os.path.join(REPO_ROOT, "bridge"))
            if fn.endswith(".py")
        ] + [
            os.path.join(REPO_ROOT, "rf-engine", fn)
            for fn in os.listdir(os.path.join(REPO_ROOT, "rf-engine"))
            if fn.endswith(".py")
        ]

        # Static allowlist for send_header(name, val):
        # val may be a string literal, str(len(...)), numeric constant, or static module constant,
        # NEVER self.headers.get(...), self.path, query params, or request dict values.
        forbidden_header_expr = re.compile(r"headers\.get|self\.path|urllib\.parse|req\.get|query")
        violations = []
        for p in py_files:
            with open(p, "r", encoding="utf-8") as f:
                src = f.read()
            tree = ast.parse(src, filename=p)
            for node in ast.walk(tree):
                if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "send_header":
                    seg = ast.get_source_segment(src, node) or ""
                    if forbidden_header_expr.search(seg):
                        violations.append(f"{os.path.relpath(p, REPO_ROOT)}:{node.lineno}: {seg}")
        self.assertEqual(violations, [], f"Potential CWE-113 header reflection in send_header: {violations}")

    def test_34s_autotrace_cooldown_preserved(self):
        with open(os.path.join(REPO_ROOT, "bridge", "mesh_talker.py"), "r", encoding="utf-8") as f:
            mt_src = f.read()
        with open(os.path.join(REPO_ROOT, "mobile", "src", "ble-radio-manager.ts"), "r", encoding="utf-8") as f:
            ble_src = f.read()
        self.assertRegex(mt_src, r"COOLDOWN_SEC\s*=\s*34(?:\.0)?\b", "bridge/mesh_talker.py must preserve 34s Auto-Trace cooldown")
        self.assertRegex(ble_src, r"COOLDOWN_SEC\s*=\s*34\b", "mobile/src/ble-radio-manager.ts must preserve 34s Auto-Trace cooldown")

    def test_zero_ssh_credentials_in_repo(self):
        cred_re = re.compile(r"BEGIN (?:RSA|OPENSSH|EC|DSA) PRIVATE KEY|sshpass\s+-p", re.I)
        hits = []
        for p in self._iter_repo_text_files():
            rel = os.path.relpath(p, REPO_ROOT).replace("\\", "/")
            if rel.endswith("test_r4_ble_and_guardrails.py"):
                continue
            with open(p, "r", encoding="utf-8", errors="replace") as f:
                txt = f.read()
            if cred_re.search(txt):
                hits.append(rel)
        self.assertEqual(hits, [], f"SSH credentials/private keys found in repo: {hits}")

    def test_meshtastic_web_decommissioned(self):
        for rel_path in (
            "meshtastic-web",
            os.path.join("mobile", "scripts", "stage-meshtastic-web.py"),
            os.path.join("mobile", "android", "app", "src", "main", "assets", "meshweb"),
            os.path.join("mobile", "android", "app", "src", "main", "java", "com", "prymz", "meshmaps", "MeshMapsLocalWebServer.java"),
        ):
            self.assertFalse(os.path.exists(os.path.join(REPO_ROOT, rel_path)), f"Legacy path must be removed: {rel_path}")
        self.assertTrue(
            os.path.exists(os.path.join(REPO_ROOT, "mobile", "android", "app", "src", "main", "java", "com", "prymz", "meshmaps", "MeshMapsTcpRelayServer.java")),
            "TCP :4403 relay server must be preserved in MeshMapsTcpRelayServer.java",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
