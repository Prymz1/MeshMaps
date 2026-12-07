import concurrent.futures
import inspect
import io
import json
import os
import re
import sys
import threading
import time
import types
import unittest
from types import SimpleNamespace

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge_test_helper import REPO_ROOT, load_bridge_modules


def _run_coro_sync(coro):
    """Run an async coroutine synchronously without asyncio.new_event_loop() socketpair()."""
    try:
        while True:
            coro.send(None)
    except StopIteration as stop:
        return stop.value


class _SyncCoroLoop:
    def __init__(self):
        self.closed = False

    def is_closed(self):
        return self.closed

    def run_until_complete(self, coro):
        return _run_coro_sync(coro)

    def close(self):
        self.closed = True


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


class _DummyIface:
    def __init__(self, close_delay=0.0):
        self.closed = False
        self._aborted_by_user = False
        self._closing = False
        self._want_receive = True
        self.heartbeatTimer = None
        self.client = None
        self.isConnected = threading.Event()
        self.isConnected.set()
        self.nodesByNum = {}
        self._close_delay = close_delay
        self._close_thread_id = None

    def close(self):
        self._close_thread_id = threading.get_ident()
        if self._close_delay:
            time.sleep(self._close_delay)
        self.closed = True


class TestR13BleDiscoveryAndSwitcher(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mt, cls.hub = load_bridge_modules()
        cls.hub.wrap_http_handler(cls.mt.MeshMapsHandler)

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

    def setUp(self):
        with self.mt.lock:
            self.mt.sessions.clear()
            self.mt.manually_dropped.clear()
            self.mt.active_addr = None
            self.mt.preferred_addr = None
            self.mt.manual_request_addr = None
            self.mt._manual_reconnect_budget = 0
            self.mt.mode = "auto"
            self.mt._last_connect_error = ""
            self.mt._last_connect_error_addr = None
            self.mt.syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
            self.mt.last_scan = []
        self.mt._DISCOVERED_BLE_CACHE.clear()
        self.mt._LIVE_BLE_DEVICES.clear()
        self.mt._LAST_BLE_SCAN_TS = 0.0
        self.mt._LAST_SCAN_ERROR = ""
        with self.hub._lock:
            self.hub._ifaces_by_addr.clear()
        self.hub._last_connect_attempt["addr"] = ""
        self.hub._last_connect_attempt["ts"] = 0.0
        if os.path.exists(self.mt.KNOWN_FILE):
            os.remove(self.mt.KNOWN_FILE)
        if os.path.exists(self.mt.STATE_FILE):
            os.remove(self.mt.STATE_FILE)

    def tearDown(self):
        with self.mt.lock:
            self.mt.sessions.clear()
            self.mt.manually_dropped.clear()
            self.mt.active_addr = None
            self.mt.preferred_addr = None
            self.mt.manual_request_addr = None
            self.mt._manual_reconnect_budget = 0
            self.mt.mode = "auto"
            self.mt._last_connect_error = ""
            self.mt._last_connect_error_addr = None
            self.mt.syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
            self.mt.last_scan = []
        self.mt._DISCOVERED_BLE_CACHE.clear()
        self.mt._LIVE_BLE_DEVICES.clear()
        with self.hub._lock:
            self.hub._ifaces_by_addr.clear()

    def test_sigterm_guard_and_shutdown_join_timeout(self):
        sig = inspect.signature(self.mt.safe_close_iface)
        self.assertGreaterEqual(
            sig.parameters["join_timeout"].default,
            6.0,
            "safe_close_iface() must allow >= 6.0s join timeout for BLEInterface.close() + disconnect",
        )

        # Verify _shutdown_all closes open sessions and clears state
        iface = _DummyIface(close_delay=0.1)
        with self.mt.lock:
            self.mt.sessions["E7:97:8E:46:8B:2A"] = {
                "iface": iface,
                "info": {"type": "ble", "name": "Roof_8b2a", "address": "E7:97:8E:46:8B:2A"},
                "connected_at": time.time(),
            }
            self.mt.active_addr = "E7:97:8E:46:8B:2A"
            ep_before = self.mt.cancel_epoch
        self.mt._shutdown_all()
        self.assertTrue(iface.closed, "_shutdown_all() must close active BLE interfaces")
        self.assertTrue(iface._aborted_by_user)
        self.assertEqual(self.mt.mode, "disconnected")
        self.assertGreater(self.mt.cancel_epoch, ep_before)
        self.assertEqual(len(self.mt.sessions), 0)

        # Verify _sigterm_handler raises SystemExit(0) and marks disconnected without deadlock
        self.mt.mode = "auto"
        self.mt.manager_wake.clear()
        ep_sig = self.mt.cancel_epoch
        with self.assertRaises(SystemExit) as cm:
            self.mt._sigterm_handler(15, None)
        self.assertEqual(cm.exception.code, 0)
        self.assertEqual(self.mt.mode, "disconnected")
        self.assertGreater(self.mt.cancel_epoch, ep_sig)
        self.assertTrue(self.mt.manager_wake.is_set())

        # Verify SIGTERM registration is guarded by `os.name != "nt"` in source
        with open(os.path.join(REPO_ROOT, "bridge", "mesh_talker.py"), "r", encoding="utf-8") as f:
            src = f.read()
        self.assertRegex(
            src,
            r'if\s+os\.name\s*!=\s*"nt"\s+and\s+hasattr\(signal,\s*"SIGTERM"\):[\s\S]{0,200}signal\.signal\(signal\.SIGTERM,\s*_sigterm_handler\)',
            "SIGTERM handler must be guarded with os.name != 'nt' to avoid WinError 10038 on Windows",
        )

    def test_linux_bluez_enrich_orphan_discovery_and_bus_cleanup(self):
        orig_linux = self.mt._IS_LINUX_HOST
        orig_dbus = self.mt._DBUS_SOCKET_EXISTS
        orig_get_managed = self.mt._get_bluez_managed_objects
        orig_disc_paths = self.mt._bluez_disconnect_paths_async
        orig_new_loop = self.mt.asyncio.new_event_loop
        orig_set_loop = self.mt.asyncio.set_event_loop
        orig_get_running = self.mt.asyncio.get_running_loop
        orig_wait_for = self.mt.asyncio.wait_for
        orig_gather = self.mt.asyncio.gather
        mesh_uuid = self.mt._MESH_SERVICE_UUID
        try:
            self.mt._IS_LINUX_HOST = True
            self.mt._DBUS_SOCKET_EXISTS = True
            self.mt.asyncio.new_event_loop = lambda: _SyncCoroLoop()
            self.mt.asyncio.set_event_loop = lambda _lp: None

            managed_fixture = {
                # 1. Partial advertisement on-air -> enriched with BlueZ Name & Meshtastic UUID
                "/org/bluez/hci0/dev_11_22_33_44_55_66": {
                    "org.bluez.Device1": {
                        "Address": "11:22:33:44:55:66",
                        "Name": "ThinkNode_5566",
                        "UUIDs": [mesh_uuid],
                        "Connected": False,
                    }
                },
                # 2. Orphaned OS-connected Meshtastic node (silent on-air!) -> surfaced as os_connected=True
                "/org/bluez/hci0/dev_E7_97_8E_46_8B_2A": {
                    "org.bluez.Device1": {
                        "Address": "E7:97:8E:46:8B:2A",
                        "Name": "Roof_8b2a",
                        "UUIDs": [mesh_uuid],
                        "Connected": True,
                        "RSSI": -64,
                    }
                },
                # 3. Unrelated connected smartwatch -> must be ignored
                "/org/bluez/hci0/dev_AA_BB_CC_DD_EE_99": {
                    "org.bluez.Device1": {
                        "Address": "AA:BB:CC:DD:EE:99",
                        "Name": "Galaxy Watch6",
                        "UUIDs": ["0000180d-0000-1000-8000-00805f9b34fb"],
                        "Connected": True,
                    }
                },
            }

            async def _fake_managed():
                return managed_fixture

            self.mt._get_bluez_managed_objects = _fake_managed

            seen = {
                "11:22:33:44:55:66": {
                    "name": None,
                    "rssi": -82,
                    "is_mesh": False,
                    "ignored": False,
                    "os_connected": False,
                }
            }
            _run_coro_sync(self.mt._bluez_enrich_and_connected(seen, set()))

            self.assertTrue(seen["11:22:33:44:55:66"]["is_mesh"])
            self.assertEqual(seen["11:22:33:44:55:66"]["name"], "ThinkNode_5566")
            self.assertFalse(seen["11:22:33:44:55:66"]["os_connected"])

            self.assertIn("E7:97:8E:46:8B:2A", seen)
            self.assertTrue(seen["E7:97:8E:46:8B:2A"]["is_mesh"])
            self.assertTrue(seen["E7:97:8E:46:8B:2A"]["os_connected"])
            self.assertEqual(seen["E7:97:8E:46:8B:2A"]["name"], "Roof_8b2a")

            self.assertNotIn("AA:BB:CC:DD:EE:99", seen, "Non-Meshtastic connected Bluetooth device must not be surfaced")

            # Verify _bluez_release_os_links disconnects ONLY Meshtastic orphans, NOT Galaxy Watch6
            disconnected_paths = []

            async def _fake_disc(paths):
                disconnected_paths.extend(paths)
                return len(paths)

            self.mt._bluez_disconnect_paths_async = _fake_disc
            self.mt._DISCOVERED_BLE_CACHE["E7:97:8E:46:8B:2A"] = {
                "name": "Roof_8b2a",
                "rssi": -64,
                "seen_ts": time.time(),
                "os_connected": True,
            }
            with self.mt.lock:
                self.mt.last_scan = [
                    {"type": "ble", "address": "E7:97:8E:46:8B:2A", "name": "Roof_8b2a", "os_connected": True}
                ]
            released = self.mt._bluez_release_os_links(target_addrs=None)
            self.assertTrue(released)
            self.assertEqual(disconnected_paths, ["/org/bluez/hci0/dev_E7_97_8E_46_8B:2A".replace(":", "_")])
            self.assertFalse(self.mt._DISCOVERED_BLE_CACHE["E7:97:8E:46:8B:2A"]["os_connected"])
            self.assertFalse(self.mt.last_scan[0]["os_connected"])

            # Verify _cleanup_bluez_manager_on_loop pops loop, cancels watcher task, and disconnects bus
            fake_bmgr = types.ModuleType("bleak.backends.bluezdbus.manager")
            fake_bmgr._global_instances = {}
            fake_pkg_bz = types.ModuleType("bleak.backends.bluezdbus")
            fake_pkg_bz.manager = fake_bmgr
            orig_mod_mgr = sys.modules.get("bleak.backends.bluezdbus.manager")
            orig_mod_bz = sys.modules.get("bleak.backends.bluezdbus")
            sys.modules["bleak.backends.bluezdbus"] = fake_pkg_bz
            sys.modules["bleak.backends.bluezdbus.manager"] = fake_bmgr
            bus_disconnected = []
            watcher_cancelled = []
            try:
                fake_lp = _SyncCoroLoop()
                fake_task = SimpleNamespace(
                    done=lambda: False,
                    cancel=lambda: watcher_cancelled.append(True),
                )
                fake_bus = SimpleNamespace(disconnect=lambda: bus_disconnected.append(True))
                fake_bmgr._global_instances[fake_lp] = SimpleNamespace(_bus=fake_bus, _bus_watcher_task=fake_task)

                async def _noop_wait_for(aw, timeout=None):
                    return await aw

                async def _noop_gather(*args, **kwargs):
                    return []

                self.mt.asyncio.get_running_loop = lambda: fake_lp
                self.mt.asyncio.wait_for = _noop_wait_for
                self.mt.asyncio.gather = _noop_gather

                _run_coro_sync(self.mt._cleanup_bluez_manager_on_loop())
                self.assertNotIn(fake_lp, fake_bmgr._global_instances)
                self.assertEqual(len(watcher_cancelled), 1, "BlueZManager._bus_watcher_task must be cancelled")
                self.assertEqual(len(bus_disconnected), 1, "BlueZManager._bus must be disconnected")
            finally:
                if orig_mod_mgr is not None:
                    sys.modules["bleak.backends.bluezdbus.manager"] = orig_mod_mgr
                else:
                    sys.modules.pop("bleak.backends.bluezdbus.manager", None)
                if orig_mod_bz is not None:
                    sys.modules["bleak.backends.bluezdbus"] = orig_mod_bz
                else:
                    sys.modules.pop("bleak.backends.bluezdbus", None)
        finally:
            self.mt._IS_LINUX_HOST = orig_linux
            self.mt._DBUS_SOCKET_EXISTS = orig_dbus
            self.mt._get_bluez_managed_objects = orig_get_managed
            self.mt._bluez_disconnect_paths_async = orig_disc_paths
            self.mt.asyncio.new_event_loop = orig_new_loop
            self.mt.asyncio.set_event_loop = orig_set_loop
            self.mt.asyncio.get_running_loop = orig_get_running
            self.mt.asyncio.wait_for = orig_wait_for
            self.mt.asyncio.gather = orig_gather

    def test_os_connected_first_and_no_fake_offair_fallback(self):
        orig_has_ble = self.mt._HAS_BLE_ADAPTER
        orig_linux = self.mt._IS_LINUX_HOST
        orig_dbus = self.mt._DBUS_SOCKET_EXISTS
        orig_scanner = self.mt._OrigBleakScanner
        orig_get_managed = self.mt._get_bluez_managed_objects
        try:
            self.mt._HAS_BLE_ADAPTER = True
            self.mt._open_ble_window(30.0)
            self.mt._IS_LINUX_HOST = True
            self.mt._DBUS_SOCKET_EXISTS = True

            scan_calls = []

            class _SpyScanner:
                @classmethod
                async def find_device_by_address(cls, addr, *a, **kw):
                    scan_calls.append((addr, dict(kw)))
                    return None

            self.mt._OrigBleakScanner = _SpyScanner

            # Case 1: BlueZ Connected==True -> attaches IMMEDIATELY without scanning!
            async def _managed_conn():
                return {
                    "/org/bluez/hci0/dev_E7_97_8E_46_8B_2A": {
                        "org.bluez.Device1": {
                            "Address": "E7:97:8E:46:8B:2A",
                            "Name": "Roof_8b2a",
                            "Connected": True,
                        }
                    }
                }

            self.mt._get_bluez_managed_objects = _managed_conn
            dev = _run_coro_sync(
                self.mt._WifiSafeBleScanner.find_device_by_address("E7:97:8E:46:8B:2A", timeout=30.0)
            )
            self.assertIsNotNone(dev)
            self.assertEqual(dev.address, "E7:97:8E:46:8B:2A")
            self.assertEqual(len(scan_calls), 0, "OS-connected device must attach BEFORE running BleakScanner!")

            # Case 2: BlueZ Connected==False (off-air cached device) -> scan runs with bounded timeout<=10.0 & returns None!
            async def _managed_offair():
                return {
                    "/org/bluez/hci0/dev_E7_97_8E_46_8B_2A": {
                        "org.bluez.Device1": {
                            "Address": "E7:97:8E:46:8B:2A",
                            "Name": "Roof_8b2a",
                            "Connected": False,
                        }
                    }
                }

            self.mt._get_bluez_managed_objects = _managed_offair
            dev_off = _run_coro_sync(
                self.mt._WifiSafeBleScanner.find_device_by_address("E7:97:8E:46:8B:2A", timeout=30.0)
            )
            self.assertIsNone(dev_off, "Off-air device (Connected==False) must NOT fabricate a fake BLEDevice!")
            self.assertEqual(len(scan_calls), 1)
            self.assertLessEqual(scan_calls[0][1].get("timeout", 99), 10.0, "Scan timeout must be bounded <= 10.0s")

            # Case 3: Cached live BLEDevice reused within TTL without scanning
            fake_ble_dev = self.mt._mm_BLEDevice(
                "E7:97:8E:46:8B:2A",
                "Roof_8b2a",
                {"path": "/org/bluez/hci0/dev_E7_97_8E_46_8B_2A", "props": {}},
            )
            self.mt._cache_live_ble_device("E7:97:8E:46:8B:2A", fake_ble_dev)
            dev_cached = _run_coro_sync(
                self.mt._WifiSafeBleScanner.find_device_by_address("E7:97:8E:46:8B:2A")
            )
            self.assertIs(dev_cached, fake_ble_dev)
            self.assertEqual(len(scan_calls), 1, "Fresh cached BLEDevice must skip redundant BleakScanner call")
        finally:
            self.mt._HAS_BLE_ADAPTER = orig_has_ble
            self.mt._IS_LINUX_HOST = orig_linux
            self.mt._DBUS_SOCKET_EXISTS = orig_dbus
            self.mt._OrigBleakScanner = orig_scanner
            self.mt._get_bluez_managed_objects = orig_get_managed

    def test_clean_ble_client_kwargs_blank_timeout_fail_fast_and_cancel(self):
        orig_ble_client = self.mt.mb.BLEClient
        orig_linux = self.mt._IS_LINUX_HOST
        orig_sys = self.mt.sys
        orig_disc = self.mt._ble_discover_map
        try:
            self.mt._IS_LINUX_HOST = False
            self.mt.sys = SimpleNamespace(platform="win32")

            # 1. Verify timeout=10.0, services=[SERVICE_UUID], winrt address_type random vs public
            recorded_calls = []

            class _FakeBLEClient:
                def __init__(self, target, **kw):
                    recorded_calls.append((target, dict(kw)))
                    self.bleak_client = None

                def connect(self):
                    return None

                def disconnect(self):
                    pass

                def close(self):
                    pass

            self.mt.mb.BLEClient = _FakeBLEClient
            for mac, expected_type in (("E7:97:8E:46:8B:2A", "random"), ("12:34:56:78:9A:BC", "public")):
                inst = self.mt.CleanBLE.__new__(self.mt.CleanBLE)
                inst._aborted_by_user = False
                inst._closing = False
                inst._gatt_ready = threading.Event()
                inst._wake_rx = threading.Event()
                inst._addr = mac
                inst._label = f"Node_{mac[-5:]}"
                inst._epoch = self.mt.cancel_epoch
                inst._allow_scan = True
                inst._use_fast_cache = False
                c = inst.connect(mac)
                self.assertIsNotNone(c)
                _, kw = recorded_calls[-1]
                self.assertEqual(kw.get("timeout"), 10.0)
                self.assertEqual(kw.get("services"), [self.mt.mb.SERVICE_UUID])
                self.assertEqual(kw.get("winrt"), {"address_type": expected_type})

            # 2. Verify blank TimeoutError() formats cleanly (never empty string)
            err_msg = self.mt._format_ble_error(TimeoutError(), "Roof_8b2a", "E7:97:8E:46:8B:2A")
            self.assertTrue(len(err_msg) > 15 and "timed out" in err_msg.lower())

            # 3. Verify off-air "not found" without cached BLEDevice fails fast (1 attempt, NO _ble_discover_map!)
            disc_calls = []
            self.mt._ble_discover_map = lambda *a, **kw: disc_calls.append(1)
            attempts = []

            class _NotFoundClient:
                def __init__(self, target, **kw):
                    attempts.append(target)
                    self.bleak_client = None

                def connect(self):
                    raise RuntimeError("Device with address E7:97:8E:46:8B:2A was not found.")

                def disconnect(self):
                    pass

                def close(self):
                    pass

            self.mt.mb.BLEClient = _NotFoundClient
            inst_nf = self.mt.CleanBLE.__new__(self.mt.CleanBLE)
            inst_nf._aborted_by_user = False
            inst_nf._closing = False
            inst_nf._gatt_ready = threading.Event()
            inst_nf._wake_rx = threading.Event()
            inst_nf._addr = "E7:97:8E:46:8B:2A"
            inst_nf._label = "Roof_8b2a"
            inst_nf._epoch = self.mt.cancel_epoch
            inst_nf._allow_scan = True
            inst_nf._use_fast_cache = False
            with self.assertRaises(RuntimeError) as nf_cm:
                inst_nf.connect("E7:97:8E:46:8B:2A")
            self.assertIn("not found", str(nf_cm.exception).lower())
            self.assertEqual(len(attempts), 1, "Off-air not-found must fail fast without a redundant second connect attempt")
            self.assertEqual(len(disc_calls), 0, "Off-air not-found must NOT trigger redundant 4.5s _ble_discover_map()")

            # 4. Verify cancel_epoch change cancels an in-flight BLEClient future promptly (< 1.5s)
            pending_futs = []

            class _SlowAsyncBleak:
                async def connect(self):
                    return None

            class _HangingBLEClient:
                def __init__(self, target, **kw):
                    self.bleak_client = _SlowAsyncBleak()
                    self._eventLoop = None

                def async_run(self, coro):
                    coro.close()
                    fut = concurrent.futures.Future()
                    pending_futs.append(fut)
                    return fut

                def disconnect(self):
                    pass

                def close(self):
                    pass

            self.mt.mb.BLEClient = _HangingBLEClient
            inst_c = self.mt.CleanBLE.__new__(self.mt.CleanBLE)
            inst_c._aborted_by_user = False
            inst_c._closing = False
            inst_c._gatt_ready = threading.Event()
            inst_c._wake_rx = threading.Event()
            inst_c._addr = "E7:97:8E:46:8B:2A"
            inst_c._label = "Roof_8b2a"
            inst_c._epoch = self.mt.cancel_epoch
            inst_c._allow_scan = True
            inst_c._use_fast_cache = False

            def _bump_cancel():
                time.sleep(0.25)
                self.mt.cancel_epoch += 1

            threading.Thread(target=_bump_cancel, daemon=True).start()
            t0 = time.monotonic()
            with self.assertRaises(InterruptedError):
                inst_c.connect("E7:97:8E:46:8B:2A")
            elapsed = time.monotonic() - t0
            self.assertLess(elapsed, 1.8, f"Cancelled BLEClient connect took too long: {elapsed:.2f}s")
            self.assertEqual(len(pending_futs), 1)
            self.assertTrue(pending_futs[0].cancelled(), "In-flight BLEClient future must be cancelled on cancel_epoch bump")
        finally:
            self.mt.mb.BLEClient = orig_ble_client
            self.mt._IS_LINUX_HOST = orig_linux
            self.mt.sys = orig_sys
            self.mt._ble_discover_map = orig_disc

    def test_meshweb_hub_enforce_single_ble_calls_disconnect_radio(self):
        old_mac = "AA:BB:CC:DD:EE:01"
        new_mac = "E7:97:8E:46:8B:2A"
        old_iface = _DummyIface()
        caller_tid = threading.get_ident()
        with self.mt.lock:
            self.mt.sessions[old_mac] = {
                "iface": old_iface,
                "info": {"type": "ble", "name": "Handheld_ee01", "address": old_mac},
                "connected_at": time.time(),
            }
            self.mt.active_addr = old_mac
        with self.hub._lock:
            self.hub._ifaces_by_addr[old_mac] = old_iface

        orig_sleep = self.hub.time.sleep
        try:
            self.hub.time.sleep = lambda _s: None
            self.hub._enforce_single_ble_before_connect(new_mac)
        finally:
            self.hub.time.sleep = orig_sleep

        self.assertNotIn(old_mac, self.mt.sessions, "disconnect_radio must pop old_mac from sessions")
        self.assertIn(old_mac, self.mt.manually_dropped, "disconnect_radio must add old_mac to manually_dropped")
        self.assertNotIn(old_mac, self.hub._ifaces_by_addr)
        self.assertTrue(old_iface.closed, "old_iface must be closed via safe_close_iface")
        self.assertTrue(old_iface._aborted_by_user)
        self.assertNotEqual(old_iface._close_thread_id, caller_tid, "safe_close_iface must close off the HTTP thread")

    def test_stale_os_connected_clearing_live_now_and_saved_name_upgrade(self):
        orig_find_ports = self.mt.findPorts
        orig_ble_disc = self.mt._ble_discover_map
        try:
            self.mt.findPorts = lambda *a, **kw: []
            self.mt._ble_discover_map = lambda *a, **kw: {}

            # Seed stale os_connected=True entry from 120s ago
            stale_mac = "E7:97:8E:46:8B:2A"
            self.mt._DISCOVERED_BLE_CACHE[stale_mac] = {
                "name": "Roof_8b2a",
                "rssi": -55,
                "seen_ts": time.time() - 120.0,
                "os_connected": True,
            }
            out = self.mt.scan_all(timeout=0.01, force=True)
            entry = next((x for x in out if x["address"] == stale_mac), None)
            self.assertIsNotNone(entry)
            self.assertFalse(entry["os_connected"], "Stale os_connected=True must be cleared when absent from fresh adv_map")
            self.assertFalse(entry["live_now"], "120s-old entry absent from fresh scan must have live_now=False")

            # Verify build_ui_payload exposes live_now & upgrades MAC-only saved_radios name from live session
            live_mac = "AA:BB:CC:DD:EE:44"
            self.mt.save_known([{"type": "ble", "name": live_mac, "address": live_mac}], overwrite_names=True)
            with self.mt.lock:
                self.mt.sessions[live_mac] = {
                    "iface": _DummyIface(),
                    "info": {"type": "ble", "name": "ThinkNode_ee44", "address": live_mac},
                    "connected_at": time.time(),
                }
                self.mt.active_addr = live_mac
            payload = self.mt.build_ui_payload()
            avail_by_addr = {x["address"]: x for x in payload["available_radios"]}
            self.assertIn(stale_mac, avail_by_addr)
            self.assertIn("live_now", avail_by_addr[stale_mac])
            self.assertFalse(avail_by_addr[stale_mac]["live_now"])
            self.assertFalse(avail_by_addr[stale_mac]["os_connected"])

            saved_by_addr = {x["address"]: x for x in payload["saved_radios"]}
            self.assertEqual(
                saved_by_addr[live_mac]["name"],
                "ThinkNode_ee44",
                "MAC-only saved_radios entry must upgrade from live session name",
            )

            # Verify UI_HTML renders OS-appropriate link ready label
            self.assertIn("BlueZ BLE Link Ready", self.mt.UI_HTML)
            self.assertIn("Windows BLE Link Ready", self.mt.UI_HTML)
        finally:
            self.mt.findPorts = orig_find_ports
            self.mt._ble_discover_map = orig_ble_disc

    def test_sticky_manual_and_disconnected_modes_and_cancel_epoch_http(self):
        import ble_pin_pair as bpp

        orig_needs_pin = bpp.needs_pin_before_connect
        orig_sleep = self.hub.time.sleep
        try:
            bpp.needs_pin_before_connect = lambda _a: False
            self.hub.time.sleep = lambda _s: None

            # Put an active session + another radio syncing, then POST /api/connect for a 3rd radio
            other_mac = "AA:BB:CC:DD:EE:01"
            syncing_mac = "AA:BB:CC:DD:EE:02"
            target_mac = "E7:97:8E:46:8B:2A"
            with self.mt.lock:
                self.mt.sessions[other_mac] = {
                    "iface": _DummyIface(),
                    "info": {"type": "ble", "name": "NodeA", "address": other_mac},
                    "connected_at": time.time(),
                }
                self.mt.active_addr = other_mac
                self.mt.syncing.update({"addr": syncing_mac, "name": "NodeB", "packets": 0, "phase": "Opening GATT", "cached": False})
                ep_before = self.mt.cancel_epoch

            body = json.dumps({"type": "ble", "address": target_mac, "name": "Roof_8b2a"}).encode("utf-8")
            status, _, raw = self._raw_request("POST", "/api/connect", body=body, headers={"Content-Type": "application/json"})
            self.assertEqual(status, 200, raw)
            self.assertEqual(self.mt.mode, "manual", "POST /api/connect with specific address must keep mode='manual'")
            self.assertEqual(self.mt.preferred_addr, target_mac)
            self.assertEqual(self.mt.manual_request_addr, target_mac)
            self.assertGreater(self.mt.cancel_epoch, ep_before, "POST /api/connect must bump cancel_epoch even when sessions was non-empty")
            self.assertEqual(self.mt.load_state(), ("manual", target_mac))

            # Verify manual failure status hint surfaces cleanly without overwriting mode
            with self.mt.lock:
                self.mt._last_connect_error = self.mt._build_connect_error_hint("Roof_8b2a", target_mac, "not found")
                self.mt.syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
            payload = self.mt.build_ui_payload()
            self.assertEqual(payload["mode"], "manual")
            self.assertIn("Roof_8b2a", payload["status"])
            self.assertIn("another host/phone", payload["status"])

            # POST /api/disconnect {} -> sticky disconnected mode
            status2, _, raw2 = self._raw_request("POST", "/api/disconnect", body=b"{}", headers={"Content-Type": "application/json"})
            self.assertEqual(status2, 200, raw2)
            self.assertEqual(self.mt.mode, "disconnected")
            self.assertEqual(self.mt.load_state(), ("disconnected", None))
        finally:
            bpp.needs_pin_before_connect = orig_needs_pin
            self.hub.time.sleep = orig_sleep

    def test_winrt_fallback_rejects_offair_and_attaches_connected(self):
        # Verify _winrt_fallback_find_device rejects connection_status==0 and returns BLEDevice when connection_status==1
        orig_mod = sys.modules.get("winrt.windows.devices.bluetooth")
        orig_pkg1 = sys.modules.get("winrt.windows.devices")
        orig_pkg2 = sys.modules.get("winrt.windows")
        orig_pkg3 = sys.modules.get("winrt")
        status_box = {"val": 0, "closed": 0}

        class _FakeWinRTDev:
            def __init__(self, st):
                self.connection_status = st
                self.name = "Roof_8b2a"
                self.bluetooth_address_type = 1

            def close(self):
                status_box["closed"] += 1

        class _FakeBluetoothLEDevice:
            @classmethod
            async def from_bluetooth_address_async(cls, mac_int):
                return _FakeWinRTDev(status_box["val"])

        fake_bt = types.ModuleType("winrt.windows.devices.bluetooth")
        fake_bt.BluetoothLEDevice = _FakeBluetoothLEDevice
        fake_bt.BluetoothAddressType = SimpleNamespace(PUBLIC=0, RANDOM=1)
        fake_dev_pkg = types.ModuleType("winrt.windows.devices")
        fake_dev_pkg.bluetooth = fake_bt
        fake_win_pkg = types.ModuleType("winrt.windows")
        fake_win_pkg.devices = fake_dev_pkg
        fake_root = types.ModuleType("winrt")
        fake_root.windows = fake_win_pkg
        try:
            sys.modules["winrt"] = fake_root
            sys.modules["winrt.windows"] = fake_win_pkg
            sys.modules["winrt.windows.devices"] = fake_dev_pkg
            sys.modules["winrt.windows.devices.bluetooth"] = fake_bt

            # connection_status == 0 (off-air cached WinRT device) -> MUST return None!
            status_box["val"] = 0
            res_off = _run_coro_sync(self.mt._winrt_fallback_find_device("E7:97:8E:46:8B:2A", require_connected=True))
            self.assertIsNone(res_off, "WinRT fallback must NOT fabricate BLEDevice when connection_status == 0")
            self.assertEqual(status_box["closed"], 1)

            # connection_status == 1 (OS-connected) -> MUST return BLEDevice!
            status_box["val"] = 1
            res_on = _run_coro_sync(self.mt._winrt_fallback_find_device("E7:97:8E:46:8B:2A", require_connected=True))
            self.assertIsNotNone(res_on)
            self.assertEqual(res_on.address, "E7:97:8E:46:8B:2A")
            self.assertEqual(status_box["closed"], 2)
        finally:
            for k, orig in (
                ("winrt.windows.devices.bluetooth", orig_mod),
                ("winrt.windows.devices", orig_pkg1),
                ("winrt.windows", orig_pkg2),
                ("winrt", orig_pkg3),
            ):
                if orig is not None:
                    sys.modules[k] = orig
                else:
                    sys.modules.pop(k, None)

    def test_failed_manual_connect_does_not_grab_other_saved_radio(self):
        # Verify manager_loop in manual mode fails cleanly on target without auto-grabbing another saved radio
        orig_open = self.mt._open_candidate
        orig_scan = self.mt.scan_all
        orig_wait = self.mt.manager_wake.wait
        orig_boot = self.mt._BOOT_SCAN_DONE
        opened_addrs = []
        wait_count = {"n": 0}
        try:
            target_mac = "E7:97:8E:46:8B:2A"
            other_mac = "AA:BB:CC:DD:EE:11"
            self.mt.save_known([
                {"type": "ble", "name": "Roof_8b2a", "address": target_mac},
                {"type": "ble", "name": "Handheld_ee11", "address": other_mac},
            ])
            with self.mt.lock:
                self.mt.mode = "manual"
                self.mt.preferred_addr = target_mac
                self.mt.manual_request_addr = target_mac
            self.mt._BOOT_SCAN_DONE = True

            def _fake_open(cand, ep, allow_scan=True):
                opened_addrs.append(cand["address"])
                raise RuntimeError(f"Radio {cand['name']} ({cand['address']}) not found on-air")

            def _fake_scan(*a, **kw):
                return [{"type": "ble", "name": "Handheld_ee11", "address": other_mac, "live_now": True}]

            def _stop_after_two_waits(_t=None):
                wait_count["n"] += 1
                if wait_count["n"] >= 2:
                    raise KeyboardInterrupt()
                return False

            self.mt._open_candidate = _fake_open
            self.mt.scan_all = _fake_scan
            self.mt.manager_wake.wait = _stop_after_two_waits

            with self.assertRaises(KeyboardInterrupt):
                self.mt.manager_loop()

            self.assertEqual(opened_addrs, [target_mac], "Failed manual connect must NOT silently grab another saved radio!")
            self.assertEqual(self.mt.mode, "manual")
            self.assertIn("Roof_8b2a", self.mt._last_connect_error)
            self.assertEqual(len(self.mt.sessions), 0)
        finally:
            self.mt._open_candidate = orig_open
            self.mt.scan_all = orig_scan
            self.mt.manager_wake.wait = orig_wait
            self.mt._BOOT_SCAN_DONE = orig_boot

    def test_nginx_no_duplicate_upstream_or_non_idempotent_replay(self):
        with open(os.path.join(REPO_ROOT, "nginx", "05-check-pmtiles.sh"), "r", encoding="utf-8") as f:
            sh_src = f.read()
        host_server_lines = re.findall(r"server\s+\$\{HOST_GW_IPV4\}:\$\{HOST_BRIDGE_PORT\}", sh_src)
        self.assertEqual(
            len(host_server_lines),
            1,
            f"nginx/05-check-pmtiles.sh must define exactly 1 host bridge server (found {len(host_server_lines)})",
        )

        with open(os.path.join(REPO_ROOT, "nginx", "default.conf.template"), "r", encoding="utf-8") as f:
            conf_src = f.read()
        self.assertNotIn(
            "non_idempotent",
            conf_src,
            "nginx/default.conf.template must not replay non_idempotent POST requests",
        )

    def test_failed_clean_ble_does_not_leak_hub_iface_and_reconnect_not_dedup_swallowed(self):
        import ble_pin_pair as bpp

        orig_conn = self.mt.CleanBLE.connect
        orig_needs_pin = bpp.needs_pin_before_connect
        orig_sleep = self.hub.time.sleep
        try:
            def _fail_connect(_inst, address=None):
                raise RuntimeError("Radio Roof_8b2a (E7:97:8E:46:8B:2A) not found on-air")

            self.mt.CleanBLE.connect = _fail_connect
            with self.assertRaises(RuntimeError):
                self.mt.CleanBLE("E7:97:8E:46:8B:2A", label="Roof_8b2a")

            self.assertNotIn(
                "E7:97:8E:46:8B:2A",
                self.hub._ifaces_by_addr,
                "Failed CleanBLE.__init__ must NOT leak a dead BLEInterface into meshweb_hub._ifaces_by_addr",
            )
            meta = self.hub.get_session_meta()
            self.assertFalse(meta["connected"], f"get_session_meta() must report connected=False after failed connect: {meta}")

            # Verify POST /api/connect -> POST /api/disconnect -> immediate POST /api/connect (<3.5s) is NOT swallowed by dedup
            bpp.needs_pin_before_connect = lambda _a: False
            self.hub.time.sleep = lambda _s: None
            body = json.dumps({"type": "ble", "address": "E7:97:8E:46:8B:2A", "name": "Roof_8b2a"}).encode("utf-8")
            st1, _, _ = self._raw_request("POST", "/api/connect", body=body, headers={"Content-Type": "application/json"})
            self.assertEqual(st1, 200)
            st2, _, _ = self._raw_request("POST", "/api/disconnect", body=b"{}", headers={"Content-Type": "application/json"})
            self.assertEqual(st2, 200)
            self.assertEqual(self.mt.mode, "disconnected")
            ep_disc = self.mt.cancel_epoch
            st3, _, raw3 = self._raw_request("POST", "/api/connect", body=body, headers={"Content-Type": "application/json"})
            self.assertEqual(st3, 200)
            resp3 = json.loads(raw3.decode("utf-8"))
            self.assertFalse(resp3.get("dedup", False), "Reconnect after /api/disconnect must not be swallowed by 3.5s dedup")
            self.assertEqual(self.mt.mode, "manual")
            self.assertEqual(self.mt.manual_request_addr, "E7:97:8E:46:8B:2A")
            self.assertGreater(self.mt.cancel_epoch, ep_disc, "POST /api/connect must bump cancel_epoch even when syncing['addr'] is None")
        finally:
            self.mt.CleanBLE.connect = orig_conn
            bpp.needs_pin_before_connect = orig_needs_pin
            self.hub.time.sleep = orig_sleep

    def test_pywinrt_cached_gatt_uuid_lookup_and_enriched_ble_device_cache(self):
        orig_mod_bt = sys.modules.get("winrt.windows.devices.bluetooth")
        orig_mod_en = sys.modules.get("winrt.windows.devices.enumeration")
        orig_pkg1 = sys.modules.get("winrt.windows.devices")
        orig_pkg2 = sys.modules.get("winrt.windows")
        orig_pkg3 = sys.modules.get("winrt")

        class _StrictPyWinRTDev:
            name = ""
            connection_status = 0

            async def get_gatt_services_for_uuid_async(self, uuid_only):
                raise TypeError("1-arg uncached method should not be called with cache_mode")

            async def get_gatt_services_for_uuid_with_cache_mode_async(self, guid, cache_mode):
                return SimpleNamespace(services=[object()])

            def close(self):
                pass

        class _FakeBLEDevCls:
            @classmethod
            async def from_bluetooth_address_async(cls, _mac_int):
                return _StrictPyWinRTDev()

        fake_bt = types.ModuleType("winrt.windows.devices.bluetooth")
        fake_bt.BluetoothLEDevice = _FakeBLEDevCls
        fake_bt.BluetoothCacheMode = SimpleNamespace(CACHED=0)
        fake_bt.BluetoothConnectionStatus = SimpleNamespace(CONNECTED=1)
        fake_en = types.ModuleType("winrt.windows.devices.enumeration")
        fake_en.DeviceInformation = SimpleNamespace()
        fake_dev_pkg = types.ModuleType("winrt.windows.devices")
        fake_dev_pkg.bluetooth = fake_bt
        fake_dev_pkg.enumeration = fake_en
        fake_win_pkg = types.ModuleType("winrt.windows")
        fake_win_pkg.devices = fake_dev_pkg
        fake_root = types.ModuleType("winrt")
        fake_root.windows = fake_win_pkg
        try:
            sys.modules["winrt"] = fake_root
            sys.modules["winrt.windows"] = fake_win_pkg
            sys.modules["winrt.windows.devices"] = fake_dev_pkg
            sys.modules["winrt.windows.devices.bluetooth"] = fake_bt
            sys.modules["winrt.windows.devices.enumeration"] = fake_en

            seen = {
                "E7:97:8E:46:8B:2A": {
                    "name": None,
                    "rssi": -89,
                    "is_mesh": False,
                    "ignored": False,
                    "os_connected": False,
                }
            }
            _run_coro_sync(self.mt._winrt_enrich_and_connected(seen, set()))
            self.assertTrue(
                seen["E7:97:8E:46:8B:2A"]["is_mesh"],
                "pywinrt get_gatt_services_for_uuid_with_cache_mode_async must detect cached Meshtastic GATT service",
            )
        finally:
            for k, orig in (
                ("winrt.windows.devices.bluetooth", orig_mod_bt),
                ("winrt.windows.devices.enumeration", orig_mod_en),
                ("winrt.windows.devices", orig_pkg1),
                ("winrt.windows", orig_pkg2),
                ("winrt", orig_pkg3),
            ):
                if orig is not None:
                    sys.modules[k] = orig
                else:
                    sys.modules.pop(k, None)


if __name__ == "__main__":
    unittest.main(verbosity=2)
