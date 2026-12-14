import time as _mm_time
_mm_last_bg_pull = {}
import trace_history
trace_history.install()
# MESHMAPS_TOP_BLE_GUARD
import os as _mm_os, sys as _mm_sys, time as _mm_time
class _NullStream:
    encoding = "utf-8"
    def write(self, _data): return 0
    def writelines(self, _lines): return None
    def flush(self): return None
    def isatty(self): return False
if _mm_sys.stdout is None:
    _mm_sys.stdout = _NullStream()
if _mm_sys.stderr is None:
    _mm_sys.stderr = _NullStream()

_RUNTIME_MODE = _mm_os.environ.get("MESHMAPS_RUNTIME", "host")
_IS_LINUX_HOST = _mm_sys.platform.startswith("linux")
_DBUS_SOCKET_EXISTS = (
    _mm_os.path.exists("/var/run/dbus/system_bus_socket")
    or _mm_os.path.exists("/run/dbus/system_bus_socket")
)
_HAS_BLE_ADAPTER = not (_IS_LINUX_HOST and not _DBUS_SOCKET_EXISTS)
_BLE_REASON = "" if _HAS_BLE_ADAPTER else "Linux D-Bus socket (/var/run/dbus/system_bus_socket) is not mounted in container"
_LAST_SCAN_ERROR = ""
BLE_ADAPTER = _mm_os.environ.get("MESHMAPS_BLE_ADAPTER", "").strip() or None
_ALLOW_BLE_SCAN_UNTIL = 0.0

def _open_ble_window(sec=5.0):
    global _ALLOW_BLE_SCAN_UNTIL
    _ALLOW_BLE_SCAN_UNTIL = max(_ALLOW_BLE_SCAN_UNTIL, _mm_time.time() + float(sec))

_LIVE_BLE_DEVICE_TTL = 20.0
_LIVE_BLE_DEVICES = {}  # MAC -> (BLEDevice, seen_ts)

def _cache_live_ble_device(addr, dev):
    s = str(addr or "").strip().upper()
    ble_dev_cls = globals().get("_mm_BLEDevice")
    if s and dev is not None and ble_dev_cls is not None and isinstance(dev, ble_dev_cls):
        _LIVE_BLE_DEVICES[s] = (dev, _mm_time.time())

def _get_cached_live_ble_device(addr):
    s = str(addr or "").strip().upper()
    entry = _LIVE_BLE_DEVICES.get(s)
    if not entry:
        return None
    dev, seen_ts = entry
    if (_mm_time.time() - float(seen_ts or 0.0)) <= _LIVE_BLE_DEVICE_TTL:
        return dev
    _LIVE_BLE_DEVICES.pop(s, None)
    return None

def _invalidate_live_ble_device(addr):
    s = str(addr or "").strip().upper()
    if s:
        _LIVE_BLE_DEVICES.pop(s, None)

def _ble_address_type_for_mac(addr, cached_dev=None):
    if cached_dev is not None:
        det = getattr(cached_dev, "details", None)
        for attr_nm in ("adv", "scan"):
            sub = getattr(det, attr_nm, None)
            atype = getattr(sub, "bluetooth_address_type", None) if sub is not None else None
            if atype is not None:
                try:
                    ai = int(atype)
                    if ai == 0:
                        return "public"
                    if ai == 1:
                        return "random"
                except Exception:
                    pass
    s = str(addr or "").strip().upper()
    if len(s) != 17 or s.count(":") != 5:
        return None
    try:
        first_byte = int(s.split(":", 1)[0], 16)
        return "random" if (first_byte & 0xC0) == 0xC0 else "public"
    except Exception:
        return None

def _is_linux_ble_platform():
    sys_mod = globals().get("sys", _mm_sys)
    return bool(_IS_LINUX_HOST or str(getattr(sys_mod, "platform", "")).startswith("linux"))

async def _get_bluez_managed_objects():
    bus = None
    try:
        from dbus_fast import BusType
        from dbus_fast.aio import MessageBus
        bus = await MessageBus(bus_type=BusType.SYSTEM).connect()
        intro = await bus.introspect("org.bluez", "/")
        om = bus.get_proxy_object("org.bluez", "/", intro).get_interface("org.freedesktop.DBus.ObjectManager")
        return await om.call_get_managed_objects()
    finally:
        if bus is not None:
            try:
                bus.disconnect()
            except Exception:
                pass

try:
    import inspect as _mm_inspect
    import warnings as _mm_warnings
    _mm_warnings.filterwarnings("ignore", message=".*'adapter' keyword argument is deprecated.*", category=DeprecationWarning)
    _mm_warnings.filterwarnings("ignore", message=".*from_bluetooth_address_with_bluetooth_address_type_async.*", category=DeprecationWarning)
    import bleak as _mm_bleak
    from bleak.backends.device import BLEDevice as _mm_BLEDevice
    _OrigBleakScanner = _mm_bleak.BleakScanner

    class _MockWinRTAdvArgs:
        def __init__(self, addr_u64, addr_type):
            self.bluetooth_address = addr_u64
            self.bluetooth_address_type = addr_type
            self.raw_signal_strength_in_dbm = -60
            self.advertisement = None
            self.adv = self
            self.scan = None

    def _make_winrt_ble_device(mac_str, name_str, addr_u64, addr_type):
        mock_args = _MockWinRTAdvArgs(addr_u64, addr_type)
        details_obj = mock_args
        try:
            from bleak.backends.winrt import scanner as _wsc
            raw_cls = getattr(_wsc, "RawAdvData", None) or getattr(_wsc, "_RawAdvData", None)
            if raw_cls is not None:
                details_obj = raw_cls(mock_args, None)
        except Exception:
            pass
        sig_params = _mm_inspect.signature(_mm_BLEDevice.__init__).parameters
        if "rssi" in sig_params:
            return _mm_BLEDevice(mac_str, name_str or mac_str, details_obj, rssi=-60)
        return _mm_BLEDevice(mac_str, name_str or mac_str, details_obj)

    async def _winrt_fallback_find_device(addr: str, require_connected: bool = True):
        s = str(addr or "").strip().upper()
        if len(s) != 17 or s.count(":") != 5:
            return None
        mac_int = int(s.replace(":", ""), 16)
        is_random = _ble_address_type_for_mac(s) == "random"
        for pkg in ("winrt.windows", "winsdk.windows", "bleak_winrt.windows"):
            try:
                wbt = __import__(f"{pkg}.devices.bluetooth", fromlist=["BluetoothLEDevice", "BluetoothAddressType"])
                BluetoothLEDevice = wbt.BluetoothLEDevice
                BluetoothAddressType = getattr(wbt, "BluetoothAddressType", None)
                dev = await BluetoothLEDevice.from_bluetooth_address_async(mac_int)
                if dev is None and BluetoothAddressType is not None and hasattr(BluetoothLEDevice, "from_bluetooth_address_with_bluetooth_address_type_async"):
                    atype_enum = (
                        getattr(BluetoothAddressType, "RANDOM", getattr(BluetoothAddressType, "Random", 1))
                        if is_random
                        else getattr(BluetoothAddressType, "PUBLIC", getattr(BluetoothAddressType, "Public", 0))
                    )
                    dev = await BluetoothLEDevice.from_bluetooth_address_with_bluetooth_address_type_async(mac_int, atype_enum)
                if dev is not None:
                    try:
                        c_stat = int(getattr(dev, "connection_status", 0) or 0)
                        nm = getattr(dev, "name", None) or s
                        atype = getattr(dev, "bluetooth_address_type", None)
                    finally:
                        try:
                            dev.close()
                        except Exception:
                            pass
                    if require_connected and c_stat != 1:
                        return None
                    return _make_winrt_ble_device(s, nm, mac_int, atype)
            except Exception:
                continue
        return None

    async def _bluez_fallback_find_device(addr: str, require_connected: bool = True, allow_bonded: bool = False):
        if not _is_linux_ble_platform() or not _DBUS_SOCKET_EXISTS:
            return None
        s = str(addr or "").strip().upper()
        if len(s) != 17 or s.count(":") != 5:
            return None
        try:
            managed = await _get_bluez_managed_objects()
            pref_prefix = f"/org/bluez/{BLE_ADAPTER}/" if BLE_ADAPTER else ""
            match_path = None
            match_props = None
            for path, ifaces in (managed or {}).items():
                d_raw = ifaces.get("org.bluez.Device1") if isinstance(ifaces, dict) else None
                if not d_raw:
                    continue
                unwrapped = {k: (v.value if hasattr(v, "value") else v) for k, v in d_raw.items()}
                if str(unwrapped.get("Address") or "").strip().upper() == s:
                    if pref_prefix and str(path).startswith(pref_prefix):
                        match_path, match_props = path, unwrapped
                        break
                    if match_path is None:
                        match_path, match_props = path, unwrapped
            if not match_path:
                return None
            is_conn = bool((match_props or {}).get("Connected"))
            is_bonded = bool((match_props or {}).get("Paired")) or bool((match_props or {}).get("Bonded"))
            if require_connected and not is_conn and not (allow_bonded and is_bonded):
                return None
            nm = str((match_props or {}).get("Name") or (match_props or {}).get("Alias") or s)
            rssi_v = (match_props or {}).get("RSSI", -60)
            details_obj = {"path": match_path, "props": match_props or {}}
            sig_params = _mm_inspect.signature(_mm_BLEDevice.__init__).parameters
            if "rssi" in sig_params:
                return _mm_BLEDevice(s, nm, details_obj, rssi=int(rssi_v) if rssi_v is not None else -60)
            return _mm_BLEDevice(s, nm, details_obj)
        except Exception:
            return None

    class _WifiSafeBleScanner(_OrigBleakScanner):
        def __init__(self, *a, **kw):
            if _mm_sys.platform.startswith("linux") and BLE_ADAPTER and "adapter" not in kw and "bluez" not in kw:
                kw["adapter"] = BLE_ADAPTER
            if _HAS_BLE_ADAPTER and _mm_time.time() <= _ALLOW_BLE_SCAN_UNTIL:
                try:
                    super().__init__(*a, **kw)
                except Exception:
                    if _mm_sys.platform.startswith("linux") and "adapter" in kw:
                        kw2 = dict(kw)
                        kw2.pop("adapter", None)
                        super().__init__(*a, **kw2)
                    else:
                        raise
        @classmethod
        async def discover(cls, *a, **kw):
            if not _HAS_BLE_ADAPTER or _mm_time.time() > _ALLOW_BLE_SCAN_UNTIL:
                return {} if kw.get("return_adv") else []
            if _mm_sys.platform.startswith("linux") and BLE_ADAPTER and "adapter" not in kw and "bluez" not in kw:
                kw["adapter"] = BLE_ADAPTER
            try:
                return await _OrigBleakScanner.discover(*a, **kw)
            except Exception:
                if _mm_sys.platform.startswith("linux") and "adapter" in kw:
                    kw2 = dict(kw)
                    kw2.pop("adapter", None)
                    return await _OrigBleakScanner.discover(*a, **kw2)
                raise
        @classmethod
        async def find_device_by_address(cls, addr, *a, **kw):
            if not _HAS_BLE_ADAPTER or _mm_time.time() > _ALLOW_BLE_SCAN_UNTIL:
                return None
            s = str(addr or "").strip().upper()
            # 1. Check OS-connected link FIRST (avoids wasting 10-30s scanning silent nRF52 nodes held by OS)
            if _is_linux_ble_platform():
                os_dev = await _bluez_fallback_find_device(s, require_connected=True)
            else:
                os_dev = await _winrt_fallback_find_device(s, require_connected=True)
            if os_dev is not None:
                return os_dev
            # 2. Reuse a fresh scanned BLEDevice (~20s TTL) to skip redundant re-scans
            cached = _get_cached_live_ble_device(s)
            if cached is not None:
                return cached
            # 3. Run a bounded on-air scan (never inherit bleak's 30s default)
            scan_kw = dict(kw)
            if not a:
                try:
                    req_t = float(scan_kw.get("timeout", 10.0))
                except Exception:
                    req_t = 10.0
                scan_kw["timeout"] = min(max(req_t, 1.0), 10.0)
            if _is_linux_ble_platform() and BLE_ADAPTER and "adapter" not in scan_kw and "bluez" not in scan_kw:
                scan_kw["adapter"] = BLE_ADAPTER
            try:
                found = await _OrigBleakScanner.find_device_by_address(addr, *a, **scan_kw)
            except Exception:
                if _is_linux_ble_platform() and "adapter" in scan_kw:
                    kw2 = dict(scan_kw)
                    kw2.pop("adapter", None)
                    found = await _OrigBleakScanner.find_device_by_address(addr, *a, **kw2)
                else:
                    raise
            if found is not None:
                _cache_live_ble_device(s, found)
                return found
            # 4. Re-check OS-connected or paired/bonded BlueZ Device1 (Pi BT 4.0 fallback); never fabricate off-air unbonded BLEDevice
            if _is_linux_ble_platform():
                return await _bluez_fallback_find_device(s, require_connected=True, allow_bonded=True)
            return await _winrt_fallback_find_device(s, require_connected=True)
    _mm_bleak.BleakScanner = _WifiSafeBleScanner

    _OrigBleakClient = _mm_bleak.BleakClient
    class _AdapterBleakClient(_OrigBleakClient):
        def __init__(self, *a, **kw):
            if _mm_sys.platform.startswith("linux") and BLE_ADAPTER and "adapter" not in kw and "bluez" not in kw:
                kw["adapter"] = BLE_ADAPTER
            super().__init__(*a, **kw)
    _mm_bleak.BleakClient = _AdapterBleakClient
except Exception as _bleak_imp_err:
    if _HAS_BLE_ADAPTER and "_OrigBleakScanner" not in globals():
        _HAS_BLE_ADAPTER = False
        _BLE_REASON = f"Bleak BLE library unavailable: {_bleak_imp_err}"
# END_MESHMAPS_TOP_BLE_GUARD
import random
import math
import asyncio, atexit, base64, collections, concurrent.futures, json, os, signal, sys, tempfile, threading, time, traceback

_DATA_DIR = os.path.abspath(os.environ.get("MESHMAPS_DATA_DIR") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "ui"))
os.makedirs(_DATA_DIR, exist_ok=True)
_IS_DOCKER_STANDBY = (os.name != "nt" and os.path.exists(os.path.join(_DATA_DIR, ".windows_host_ble")))
_LOG_PATH = os.environ.get("MESHMAPS_BRIDGE_LOG") or os.path.join(_DATA_DIR, "meshmaps_bridge_container.log" if _IS_DOCKER_STANDBY else "meshmaps_bridge.log")

_LOG_LOCK = threading.Lock()
_LOG_RING = collections.deque(maxlen=800)
_LOG_SEQ = 0
_LOG_PARTIAL = ""

def _seed_log_ring(path, max_lines=250):
    global _LOG_SEQ
    if not os.path.exists(path):
        return
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            tail = collections.deque(f, maxlen=max_lines)
        with _LOG_LOCK:
            for ln in tail:
                s = ln.rstrip("\r\n")
                if s:
                    _LOG_SEQ += 1
                    _LOG_RING.append((_LOG_SEQ, s))
    except Exception:
        pass

def _push_log_chunk(data):
    global _LOG_SEQ, _LOG_PARTIAL
    if not data:
        return
    with _LOG_LOCK:
        buf = _LOG_PARTIAL + data.replace("\r\n", "\n").replace("\r", "\n")
        parts = buf.split("\n")
        _LOG_PARTIAL = parts.pop()
        for ln in parts:
            if ln.strip():
                _LOG_SEQ += 1
                _LOG_RING.append((_LOG_SEQ, ln))

_seed_log_ring(_LOG_PATH)

_LOG_FILE_LOCK = threading.Lock()

class _Tee:
    def __init__(self, orig, path, capture=False):
        self._o = orig
        self._path = path
        self._cap = capture
        os.makedirs(os.path.dirname(path), exist_ok=True)
    def write(self, data):
        if self._cap:
            try:
                _push_log_chunk(data)
            except Exception:
                pass
        try:
            self._o.write(data)
            self._o.flush()
        except Exception:
            pass
        if data:
            try:
                with _LOG_FILE_LOCK:
                    with open(self._path, "a", encoding="utf-8", errors="replace") as lf:
                        lf.write(data)
            except Exception:
                pass
    def flush(self):
        try:
            self._o.flush()
        except Exception:
            pass

sys.stdout = _Tee(sys.stdout, _LOG_PATH, capture=True)
sys.stderr = _Tee(sys.stderr, _LOG_PATH, capture=True)

import meshweb_hub
meshweb_hub.install()
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
if os.name == "nt":
    import socket as _mm_excl_sock
    ThreadingHTTPServer.allow_reuse_address = False
    _mm_orig_server_bind = ThreadingHTTPServer.server_bind
    def _mm_exclusive_server_bind(self):
        if hasattr(_mm_excl_sock, "SO_EXCLUSIVEADDRUSE"):
            try:
                self.socket.setsockopt(_mm_excl_sock.SOL_SOCKET, _mm_excl_sock.SO_EXCLUSIVEADDRUSE, 1)
            except Exception:
                pass
        return _mm_orig_server_bind(self)
    ThreadingHTTPServer.server_bind = _mm_exclusive_server_bind
import meshtastic.ble_interface as mb
import meshtastic.serial_interface as ms
from meshtastic.protobuf import mesh_pb2, portnums_pb2, telemetry_pb2, storeforward_pb2, config_pb2, module_config_pb2, admin_pb2
from meshtastic.util import findPorts

try:
    from meshtastic.tcp_interface import TCPInterface
except Exception:
    TCPInterface = None

_OrigSerialInterface = getattr(ms, "SerialInterface", None)
if _OrigSerialInterface is not None and not getattr(_OrigSerialInterface, "_mm_wrapped", False):
    def SerialInterface(devPath=None, *args, **kwargs):
        s = str(devPath or "")
        if TCPInterface is not None and (s.lower().startswith("/dev/tcp/") or s.lower().startswith("tcp:")):
            ok_tcp, err_tcp = _validate_tcp_target(s)
            if not ok_tcp:
                raise ValueError(err_tcp or "Unsafe TCP target rejected")
            raw = s[9:] if s.lower().startswith("/dev/tcp/") else s[4:]
            hp = raw.rsplit(":", 1)
            host = hp[0]
            port = int(hp[1]) if len(hp) > 1 and hp[1].isdigit() else 4403
            want_conn = bool(kwargs.pop("connectNow", True))
            no_proto = bool(kwargs.get("noProto", False))
            try:
                iface = TCPInterface(hostname=host, portNumber=port, connectNow=False, *args, **kwargs)
            except TypeError:
                iface = TCPInterface(hostname=host, portNumber=port)
                if "_attach_usb_cache_hook" in globals():
                    _attach_usb_cache_hook(iface, s)
                return iface
            if "_attach_usb_cache_hook" in globals():
                _attach_usb_cache_hook(iface, s)
            if want_conn:
                try:
                    iface.connect()
                    if not no_proto:
                        iface.waitForConfig()
                except Exception:
                    try:
                        iface.close()
                    except Exception:
                        pass
                    raise
            return iface
        want_conn = bool(kwargs.pop("connectNow", True))
        no_proto = bool(kwargs.get("noProto", False))
        try:
            iface = _OrigSerialInterface(devPath=devPath, connectNow=False, *args, **kwargs)
        except TypeError:
            iface = _OrigSerialInterface(devPath=devPath, *args, **kwargs)
            eff_fb = devPath or getattr(iface, "devPath", "") or ""
            if eff_fb and "_attach_usb_cache_hook" in globals():
                _attach_usb_cache_hook(iface, eff_fb)
            return iface
        eff_path = devPath or getattr(iface, "devPath", "") or ""
        if eff_path and "_attach_usb_cache_hook" in globals():
            _attach_usb_cache_hook(iface, eff_path)
        if want_conn and eff_path:
            try:
                iface.connect()
                if not no_proto:
                    iface.waitForConfig()
            except Exception:
                try:
                    iface.close()
                except Exception:
                    pass
                raise
        return iface
    SerialInterface._mm_wrapped = True
    ms.SerialInterface = SerialInterface

MAX_HTTP_BODY_BYTES = 262144
_BLOCKED_LOOPBACK_PORTS = {80, 443, 3000, 8080, 8451, 8460, 8513, 8651}
_BLOCKED_INTERNAL_HOSTS = {"meshmaps-ui", "meshmaps-bridge", "meshmaps-rf", "meshmaps-tiles", "metadata.google.internal"}

def _validate_tcp_target(addr_str):
    s = str(addr_str or "").strip()
    low = s.lower()
    if low.startswith("/dev/tcp/"):
        raw = s[9:]
    elif low.startswith("tcp:"):
        raw = s[4:]
    else:
        return True, ""
    if not raw or any(c.isspace() for c in raw) or "://" in raw:
        return False, "Invalid TCP address syntax"
    if raw.startswith("["):
        end_br = raw.find("]")
        if end_br < 0:
            return False, "Invalid bracketed IPv6 host"
        host = raw[1:end_br].strip()
        rest = raw[end_br + 1:]
        if rest and not rest.startswith(":"):
            return False, "Invalid TCP host/port"
        port_s = rest[1:] if rest.startswith(":") else "4403"
    elif ":" in raw:
        host, port_s = raw.rsplit(":", 1)
        host = host.strip()
    else:
        host, port_s = raw, "4403"
    if not host or not port_s.isdigit():
        return False, "Valid TCP host and numeric port required"
    port = int(port_s)
    if port < 1 or port > 65535:
        return False, "TCP port out of range (1-65535)"
    hlow = host.lower().rstrip(".")
    if hlow in _BLOCKED_INTERNAL_HOSTS or hlow == "0.0.0.0":
        return False, f"Blocked internal host: {host}"
    if hlow.startswith("169.254.") or hlow.startswith("fe80:"):
        return False, f"Blocked link-local/metadata host: {host}"
    is_loop = hlow in ("localhost", "::1", "host.docker.internal") or hlow.startswith("127.")
    if is_loop:
        blocked = set(_BLOCKED_LOOPBACK_PORTS)
        blocked.add(int(globals().get("HTTP_PORT", 8451)))
        if port in blocked:
            return False, f"Loopback HTTP/service port {port} blocked (use Meshtastic TCP port 4403)"
    return True, ""

NODES_OUT = os.path.join(_DATA_DIR, "mesh-nodes.json")
GPS_OUT = os.path.join(_DATA_DIR, "local-gps.json")
CLIENT_GPS_FILE = os.path.join(_DATA_DIR, "client-gps.json")
HTTP_PORT = int(os.environ.get("MESHMAPS_BRIDGE_PORT", "8451"))
BIND_HOST = os.environ.get("MESHMAPS_BIND_HOST", "0.0.0.0")
DUMP_SECONDS = int(os.environ.get("MESHMAPS_DUMP_SECONDS", "20"))
UI_DIR = os.path.dirname(NODES_OUT)
STATE_FILE = os.path.join(UI_DIR, "radio-state.json")
KNOWN_FILE = os.path.join(UI_DIR, "known-nodes.json")
CACHE_FILE = os.path.join(UI_DIR, "radio-cache.json")
NODELESS_CONFIG_ID = 69420
BG_NODEDB_CONFIG_ID = 42100
_LAST_NODEDB_SYNC = {}
NEIGHBOR_LINKS = {}
_LATEST_MAP_STATE = {"updated": 0, "nodes": [], "localGps": {}}
TRACES_FILE = os.path.join(UI_DIR, "mesh-traces.json")
POWER_HISTORY_FILE = os.path.join(UI_DIR, "power-history.json")
LIVE_PACKET_META = {}  # node_num_int -> {"hops": int, "relay": int, "snr": float|None, "rssi": int|None, "ts": int}
POWER_METRICS_LIVE = {}  # node_num_int -> {"voltage": float|None, "solarV": float|None, "currentMa": float|None, "channelUtilization": float|None, "airUtilTx": float|None, "uptimeSeconds": int|None, "battery": int|None, "extPower": bool, "ts": int}
ENV_METRICS_LIVE = {}  # node_num_int -> {"ts": int, "temperature": float|None, "relativeHumidity": float|None, "barometricPressure": float|None, "gasResistance": float|None, "iaq": int|None, "lux": float|None, "windSpeed": float|None, "windDirection": int|None, "voltage": float|None, "current": float|None}
_PWR_LOCK = threading.Lock()
_POWER_HISTORY_MAX = 96
_POWER_HISTORY_DATA = {}  # radio_key -> { node_id_low -> [sample, ...] }
_POWER_HISTORY_LOADED = False
_POWER_HISTORY_DIRTY = False
_POWER_HISTORY_LAST_FLUSH = 0.0

ROLE_NAMES = {
    0: "CLIENT", 1: "CLIENT_MUTE", 2: "ROUTER", 3: "ROUTER_CLIENT",
    4: "REPEATER", 5: "TRACKER", 6: "SENSOR", 7: "TAK",
    8: "CLIENT_HIDDEN", 9: "LOST_AND_FOUND", 10: "TAK_TRACKER",
    11: "ROUTER_LATE", 12: "CLIENT_BASE",
}

def decode_role_name(val):
    if val is None or val == "":
        return "CLIENT"
    if isinstance(val, str):
        if val.isdigit():
            val = int(val)
        else:
            return val.strip().upper()
    if isinstance(val, int):
        try:
            return config_pb2.Config.DeviceConfig.Role.Name(val)
        except Exception:
            return ROLE_NAMES.get(val, "CLIENT")
    return "CLIENT"

def decode_hw_name(val):
    if val is None or val == "":
        return None
    if isinstance(val, str):
        if val.isdigit():
            val = int(val)
        else:
            return val
    if isinstance(val, int):
        if val == 0:
            return None
        try:
            return mesh_pb2.HardwareModel.Name(val)
        except Exception:
            return str(val)
    return None

class TraceStore:
    TIMEOUT_SEC = 42

    def __init__(self, path):
        self.path = path
        self._lock = threading.Lock()
        self.traces = {}
        self.pending = {}  # "origHex->destHex" -> {originNum, destNum, reqId, started}
        self._load()

    def _load(self):
        if os.path.exists(self.path):
            try:
                with open(self.path, "r", encoding="utf-8") as f:
                    d = json.load(f)
                if isinstance(d, dict) and isinstance(d.get("traces"), dict):
                    self.traces = {
                        k: v for k, v in d["traces"].items()
                        if isinstance(v, dict) and v.get("status") not in ("pending", "queued")
                    }
            except Exception:
                self.traces = {}

    def _flush_locked(self):
        snap = {"updated": int(time.time()), "traces": dict(self.traces)}
        write_json(self.path, snap)

    def clear_origin(self, origin_num=None):
        with self._lock:
            if origin_num:
                prefix = f"!{int(origin_num):08x}->"
                for k in [k for k in self.traces if k.startswith(prefix)]:
                    self.traces.pop(k, None)
                for k in [k for k in self.pending if k.startswith(prefix)]:
                    self.pending.pop(k, None)
            else:
                self.traces.clear()
                self.pending.clear()
            self._flush_locked()

    def mark_queued(self, origin_num, dest_num):
        if not origin_num or not dest_num or int(origin_num) == int(dest_num):
            return
        o_id, d_id = f"!{int(origin_num):08x}", f"!{int(dest_num):08x}"
        key = f"{o_id}->{d_id}"
        with self._lock:
            if key in self.pending:
                return
            self.traces[key] = {"key": key, "from": o_id, "to": d_id, "status": "pending", "updated": int(time.time())}
            self._flush_locked()

    def mark_pending(self, origin_num, dest_num, req_id=0):
        if not origin_num or not dest_num or int(origin_num) == int(dest_num):
            return
        o_id, d_id = f"!{int(origin_num):08x}", f"!{int(dest_num):08x}"
        key = f"{o_id}->{d_id}"
        now = time.time()
        with self._lock:
            self.pending[key] = {
                "originNum": int(origin_num),
                "destNum": int(dest_num),
                "reqId": int(req_id or 0),
                "started": now,
            }
            self.traces[key] = {"key": key, "from": o_id, "to": d_id, "status": "pending", "updated": int(now)}
            self._flush_locked()

    def is_in_flight(self, origin_num, dest_num):
        key = f"!{int(origin_num):08x}->!{int(dest_num):08x}"
        self.expire_pending()
        with self._lock:
            return key in self.pending

    def _mark_failed_locked(self, origin_num, dest_num, reason="NO_CONNECTION"):
        o_id, d_id = f"!{int(origin_num):08x}", f"!{int(dest_num):08x}"
        key = f"{o_id}->{d_id}"
        self.pending.pop(key, None)
        existing = self.traces.get(key)
        if existing and existing.get("status") == "traced" and (time.time() - existing.get("updated", 0)) < 5400:
            print(f"[{ts()}] [TRACEROUTE] Unicast {reason} to {d_id}, keeping verified route: {' -> '.join(existing.get('path', []))}", flush=True)
            if "AUTO_TRACER" in globals(): AUTO_TRACER._wake.set()
            return
        self.traces[key] = {
            "key": key,
            "from": o_id,
            "to": d_id,
            "status": "failed",
            "reason": reason,
            "path": [],
            "hops": None,
            "updated": int(time.time()),
        }
        self._flush_locked()
        if "AUTO_TRACER" in globals(): AUTO_TRACER._wake.set()
        print(f"[{ts()}] [TRACEROUTE] No Connection ({reason}): {o_id} -X-> {d_id}", flush=True)

    def on_routing_error(self, my_num, from_num, req_id=0, reason="MAX_RETRANSMIT"):
        with self._lock:
            matched = None
            if req_id:
                for p in self.pending.values():
                    if p.get("reqId") == int(req_id):
                        matched = p
                        break
            if not matched and my_num and from_num:
                key = f"!{int(my_num):08x}->!{int(from_num):08x}"
                matched = self.pending.get(key)
            if matched:
                self._mark_failed_locked(matched["originNum"], matched["destNum"], reason)

    def expire_pending(self):
        now = time.time()
        with self._lock:
            expired = [p for p in self.pending.values() if (now - p["started"]) >= self.TIMEOUT_SEC]
            for p in expired:
                self._mark_failed_locked(p["originNum"], p["destNum"], "TIMEOUT")

    def record(self, origin_num, dest_num, route_nums, snr_towards=None, route_back=None, req_id=0):
        now_i = int(time.time())
        with self._lock:
            if (not origin_num or int(origin_num) == 0xFFFFFFFF) and req_id:
                for p in self.pending.values():
                    if p.get("reqId") == int(req_id):
                        origin_num = p["originNum"]
                        break
            if not origin_num or not dest_num or int(origin_num) == int(dest_num):
                return
            o_id, d_id = f"!{int(origin_num):08x}", f"!{int(dest_num):08x}"
            r_list = list(route_nums or [])
            clean_mid = [f"!{int(x):08x}" for x in r_list if x and int(x) != 0xFFFFFFFF]
            raw_hops = len(r_list)
            full_ids = [o_id] + clean_mid + [d_id]
            snrs = [round(float(s) / 4.0, 2) for s in (snr_towards or [])]
            key = f"{o_id}->{d_id}"
            self.pending.pop(key, None)
            self.traces[key] = {
                "key": key,
                "from": o_id,
                "to": d_id,
                "status": "traced",
                "path": full_ids,
                "hops": raw_hops,
                "snrTowards": snrs,
                "backPath": [f"!{int(x):08x}" for x in (route_back or []) if x and int(x) != 0xFFFFFFFF],
                "updated": now_i,
            }
            # Also confirm intermediate relays traversed along this route!
            for idx, mid_raw in enumerate(r_list):
                mid_i = int(mid_raw or 0)
                if not mid_i or mid_i in (0xFFFFFFFF, int(origin_num), int(dest_num)):
                    continue
                mid_id = f"!{mid_i:08x}"
                sub_key = f"{o_id}->{mid_id}"
                existing = self.traces.get(sub_key)
                if existing and existing.get("status") == "traced" and (now_i - existing.get("updated", 0)) < 1800 and not existing.get("viaSubpath"):
                    continue
                sub_mid = [f"!{int(x):08x}" for x in r_list[:idx] if x and int(x) != 0xFFFFFFFF]
                self.pending.pop(sub_key, None)
                self.traces[sub_key] = {
                    "key": sub_key,
                    "from": o_id,
                    "to": mid_id,
                    "status": "traced",
                    "viaSubpath": True,
                    "path": [o_id] + sub_mid + [mid_id],
                    "hops": idx,
                    "snrTowards": snrs[: idx + 1],
                    "backPath": [],
                    "updated": now_i,
                }
            if len(self.traces) > 250:
                oldest = sorted(self.traces.items(), key=lambda kv: kv[1].get("updated", 0))[:-250]
                for k, _ in oldest:
                    self.traces.pop(k, None)
            self._flush_locked()
        if "AUTO_TRACER" in globals(): AUTO_TRACER._wake.set()
        print(f"[{ts()}] [TRACEROUTE] Captured traced path ({raw_hops} hops): {' -> '.join(full_ids)}", flush=True)

    def payload(self):
        self.expire_pending()
        names = {}
        try:
            with CACHE._lock:
                c_vals = list(CACHE.data.values())
            for e in c_vals:
                for b64 in (e.get("nodes") or {}).values():
                    try:
                        fr = mesh_pb2.FromRadio()
                        fr.ParseFromString(base64.b64decode(b64))
                        ni = fr.node_info
                        nid = ni.user.id or f"!{int(ni.num):08x}"
                        sn = (ni.user.short_name or ni.user.long_name or "").strip()
                        if sn:
                            names[nid] = sn
                    except Exception:
                        pass
        except Exception:
            pass
        with self._lock:
            return {"updated": int(time.time()), "traces": dict(self.traces), "nodeNames": names}

TRACES = TraceStore(TRACES_FILE)


def ts():
    return time.strftime("%H:%M:%S")

def norm_addr(addr, rtype="ble"):
    if not addr:
        return ""
    s = addr.strip()
    if s.lower().startswith("/dev/tcp/") or s.lower().startswith("tcp:"):
        return s
    return s.upper() if (rtype == "ble" or (rtype != "usb" and ":" in s)) else s

def write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".tmp_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except Exception:
                pass
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f)

def _normalize_battery(raw_b):
    if raw_b is None or isinstance(raw_b, bool):
        return None, False
    try:
        val = int(round(float(raw_b)))
    except Exception:
        return None, False
    if val < 0:
        return None, False
    return min(100, val), (val > 100)

def _extract_power_metrics_fields(pm):
    if pm is None:
        return None, None, None
    v_vals = []
    i_vals = []
    for ch_i in range(1, 9):
        if isinstance(pm, dict):
            vv = pm.get(f"ch{ch_i}Voltage", pm.get(f"ch{ch_i}_voltage"))
            ii = pm.get(f"ch{ch_i}Current", pm.get(f"ch{ch_i}_current"))
        else:
            vf = f"ch{ch_i}_voltage"
            cf = f"ch{ch_i}_current"
            vv = getattr(pm, vf, None) if hasattr(pm, vf) else None
            ii = getattr(pm, cf, None) if hasattr(pm, cf) else None
            try:
                if vv is not None and hasattr(pm, "HasField") and not pm.HasField(vf):
                    vv = None
            except Exception:
                pass
            try:
                if ii is not None and hasattr(pm, "HasField") and not pm.HasField(cf):
                    ii = None
            except Exception:
                pass
        if isinstance(vv, (int, float)) and math.isfinite(vv) and vv > 0.5:
            v_vals.append(float(vv))
        if isinstance(ii, (int, float)) and math.isfinite(ii) and abs(ii) > 0.05:
            i_vals.append(float(ii))
    solar_v = next((round(v, 2) for v in v_vals if v >= 4.45), None)
    batt_bus_v = next((round(v, 3) for v in v_vals if 2.7 <= v < 4.45), None)
    current_ma = round(i_vals[0], 1) if i_vals else None
    return solar_v, batt_bus_v, current_ma

_ENV_METRIC_SPEC = (
    ("temperature", "temperature", "float2"),
    ("relative_humidity", "relativeHumidity", "float2"),
    ("barometric_pressure", "barometricPressure", "float2"),
    ("gas_resistance", "gasResistance", "float2"),
    ("iaq", "iaq", "int"),
    ("lux", "lux", "float2"),
    ("wind_speed", "windSpeed", "float2"),
    ("wind_direction", "windDirection", "int"),
    ("voltage", "voltage", "float3"),
    ("current", "current", "float3"),
)

def _normalize_public_key(val):
    if val is None or val == "":
        return None
    if isinstance(val, (bytes, bytearray, memoryview)):
        raw_b = bytes(val)
        return base64.b64encode(raw_b).decode("ascii") if raw_b else None
    if isinstance(val, str):
        s = val.strip()
        return s or None
    return None

def _proto_has_field(msg, field_name):
    if msg is None or not hasattr(msg, field_name):
        return False
    desc = getattr(msg, "DESCRIPTOR", None)
    fields = getattr(desc, "fields_by_name", None) if desc is not None else None
    fd = fields.get(field_name) if fields is not None else None
    if fd is not None and getattr(fd, "has_presence", False):
        try:
            return bool(msg.HasField(field_name))
        except ValueError:
            pass
    val = getattr(msg, field_name, None)
    if val is None or isinstance(val, bool):
        return False
    return val != 0

def _normalize_env_dict(raw):
    if not isinstance(raw, dict) or not raw:
        return {}
    out = {}
    raw_ts = raw.get("ts")
    if raw_ts is not None and not isinstance(raw_ts, bool):
        try:
            ts_v = int(raw_ts)
            if ts_v > 0:
                out["ts"] = ts_v
        except Exception:
            pass
    for p_field, j_key, kind in _ENV_METRIC_SPEC:
        val = raw.get(j_key) if j_key in raw else raw.get(p_field)
        if val is None or isinstance(val, bool):
            continue
        if kind == "int":
            try:
                out[j_key] = int(val)
            except Exception:
                continue
        else:
            try:
                fv = float(val)
            except Exception:
                continue
            if not math.isfinite(fv):
                continue
            out[j_key] = round(fv, 3 if kind == "float3" else 2)
    return out

def _merge_env_metrics(prev_em, inc_em=None, live_em=None):
    merged = _normalize_env_dict(prev_em)
    inc_norm = _normalize_env_dict(inc_em)
    live_norm = _normalize_env_dict(live_em)
    inc_ts = int(inc_norm.get("ts") or 0)
    live_ts = int(live_norm.get("ts") or 0)
    if inc_ts > live_ts:
        merged.update(live_norm)
        merged.update(inc_norm)
    else:
        merged.update(inc_norm)
        merged.update(live_norm)
    has_metric = any(k != "ts" for k in merged)
    return merged if has_metric else None

def _sanitize_power_samples(arr):
    now_lim = int(time.time()) + 300
    valid = []
    for idx, s in enumerate(arr or ()):
        if not isinstance(s, dict):
            continue
        try:
            ts_v = int(s.get("ts") or 0)
        except Exception:
            ts_v = 0
        if ts_v <= 1500000000 or ts_v > now_lim:
            continue
        valid.append((ts_v, idx, s))
    valid.sort(key=lambda x: (x[0], x[1]))
    dedup = []
    for ts_v, _, s in valid:
        v_raw = s.get("v")
        pct_raw = s.get("pct")
        if v_raw is None and pct_raw is None:
            continue
        clean_s = {
            "ts": ts_v,
            "pct": pct_raw,
            "v": v_raw,
            "chUtil": s.get("chUtil"),
            "airUtilTx": s.get("airUtilTx"),
            "currentMa": s.get("currentMa"),
            "solarV": s.get("solarV"),
            "extPower": bool(s.get("extPower")),
        }
        if dedup and ts_v <= dedup[-1]["ts"]:
            prev = dedup[-1]
            for fk in ("pct", "v", "chUtil", "airUtilTx", "currentMa"):
                if clean_s[fk] is not None:
                    prev[fk] = clean_s[fk]
            if clean_s["solarV"] is not None:
                prev["solarV"] = clean_s["solarV"]
            elif not clean_s["extPower"] and (clean_s["v"] is None or clean_s["v"] < 4.21):
                prev["solarV"] = None
            prev["extPower"] = bool(
                clean_s["extPower"]
                or (prev.get("v") is not None and prev["v"] >= 4.21)
                or (prev.get("solarV") is not None and prev["solarV"] >= 4.45)
            )
        else:
            dedup.append(clean_s)
    if len(dedup) > _POWER_HISTORY_MAX:
        dedup = dedup[-_POWER_HISTORY_MAX:]
    return dedup

def _load_power_history_locked():
    global _POWER_HISTORY_LOADED, _POWER_HISTORY_DATA, _POWER_HISTORY_DIRTY
    if _POWER_HISTORY_LOADED:
        return
    _POWER_HISTORY_LOADED = True
    if os.path.exists(POWER_HISTORY_FILE):
        try:
            with open(POWER_HISTORY_FILE, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                clean = {}
                repaired = False
                for rkey, rmap in raw.items():
                    if isinstance(rmap, dict):
                        rk = str(rkey).strip().upper() or "GLOBAL"
                        rmap_clean = {}
                        for nid, arr in rmap.items():
                            if isinstance(arr, list):
                                san = _sanitize_power_samples(arr)
                                if len(san) != len(arr):
                                    repaired = True
                                rmap_clean[str(nid).strip().lower()] = san
                        clean[rk] = rmap_clean
                _POWER_HISTORY_DATA = clean
                if repaired:
                    _POWER_HISTORY_DIRTY = True
        except Exception:
            _POWER_HISTORY_DATA = {}

def _flush_power_history(force=False):
    global _POWER_HISTORY_DIRTY, _POWER_HISTORY_LAST_FLUSH
    with _PWR_LOCK:
        _load_power_history_locked()
        if not _POWER_HISTORY_DIRTY:
            return
        now = time.time()
        if not force and (now - _POWER_HISTORY_LAST_FLUSH) < 10.0:
            return
        snap = json.loads(json.dumps(_POWER_HISTORY_DATA))
        _POWER_HISTORY_DIRTY = False
        _POWER_HISTORY_LAST_FLUSH = now
    try:
        write_json(POWER_HISTORY_FILE, snap)
    except Exception:
        pass

def _record_power_sample(radio_key, node_id, raw_ts, pct=None, v=None, ch_util=None, air_util=None, current_ma=None, solar_v=None, ext_power=False):
    global _POWER_HISTORY_DIRTY
    if not node_id:
        return
    if pct is None and v is None:
        return
    id_low = str(node_id).strip().lower()
    rk = str(radio_key or "GLOBAL").strip().upper() or "GLOBAL"
    now_i = int(time.time())
    raw_ts_i = 0
    if raw_ts:
        try:
            cand_ts = int(raw_ts)
            if 1500000000 < cand_ts <= now_i + 300:
                raw_ts_i = cand_ts
        except Exception:
            raw_ts_i = 0
    ts_i = raw_ts_i or now_i
    v_clean = round(float(v), 3) if (isinstance(v, (int, float)) and math.isfinite(v) and 1.0 < v < 24.0) else None
    pct_clean = max(0, min(100, int(round(float(pct))))) if (isinstance(pct, (int, float)) and not isinstance(pct, bool) and math.isfinite(pct)) else None
    ch_clean = round(float(ch_util), 1) if (isinstance(ch_util, (int, float)) and math.isfinite(ch_util)) else None
    air_clean = round(float(air_util), 2) if (isinstance(air_util, (int, float)) and math.isfinite(air_util)) else None
    cur_clean = round(float(current_ma), 1) if (isinstance(current_ma, (int, float)) and math.isfinite(current_ma)) else None
    sol_clean = round(float(solar_v), 2) if (isinstance(solar_v, (int, float)) and math.isfinite(solar_v)) else None
    ext_b = bool(ext_power or (v_clean is not None and v_clean >= 4.21) or (sol_clean is not None and sol_clean >= 4.45))

    with _PWR_LOCK:
        _load_power_history_locked()
        rmap = _POWER_HISTORY_DATA.setdefault(rk, {})
        arr = rmap.setdefault(id_low, [])
        if arr:
            prev = arr[-1]
            prev_ts = int(prev.get("ts") or 0)
            if raw_ts_i and raw_ts_i < prev_ts:
                return
            dt = ts_i - prev_ts
            d_pct = abs((pct_clean if pct_clean is not None else (prev.get("pct") or 0)) - (prev.get("pct") if prev.get("pct") is not None else (pct_clean or 0)))
            d_v = abs((v_clean if v_clean is not None else (prev.get("v") or 0.0)) - (prev.get("v") if prev.get("v") is not None else (v_clean or 0.0)))
            meaningful_delta = (d_pct >= 1) or (d_v >= 0.015) or (bool(prev.get("extPower")) != ext_b) or ((prev.get("solarV") is not None) != (sol_clean is not None))
            if dt <= 0:
                if meaningful_delta and not raw_ts_i and now_i > prev_ts + 15:
                    ts_i = now_i
                    dt = ts_i - prev_ts
                else:
                    changed_p = False
                    if pct_clean is not None and prev.get("pct") != pct_clean:
                        prev["pct"] = pct_clean; changed_p = True
                    if v_clean is not None and prev.get("v") != v_clean:
                        prev["v"] = v_clean; changed_p = True
                    if ch_clean is not None and prev.get("chUtil") != ch_clean:
                        prev["chUtil"] = ch_clean; changed_p = True
                    if air_clean is not None and prev.get("airUtilTx") != air_clean:
                        prev["airUtilTx"] = air_clean; changed_p = True
                    if cur_clean is not None and prev.get("currentMa") != cur_clean:
                        prev["currentMa"] = cur_clean; changed_p = True
                    if sol_clean is not None and prev.get("solarV") != sol_clean:
                        prev["solarV"] = sol_clean; changed_p = True
                    elif sol_clean is None and not ext_b and prev.get("solarV") is not None:
                        prev["solarV"] = None; changed_p = True
                    if bool(prev.get("extPower")) != ext_b:
                        prev["extPower"] = ext_b; changed_p = True
                    if changed_p:
                        _POWER_HISTORY_DIRTY = True
                    return
            elif dt < 300 and not meaningful_delta:
                changed_p = False
                if pct_clean is not None and prev.get("pct") != pct_clean:
                    prev["pct"] = pct_clean; changed_p = True
                if v_clean is not None and prev.get("v") != v_clean:
                    prev["v"] = v_clean; changed_p = True
                if ch_clean is not None and prev.get("chUtil") != ch_clean:
                    prev["chUtil"] = ch_clean; changed_p = True
                if air_clean is not None and prev.get("airUtilTx") != air_clean:
                    prev["airUtilTx"] = air_clean; changed_p = True
                if cur_clean is not None and prev.get("currentMa") != cur_clean:
                    prev["currentMa"] = cur_clean; changed_p = True
                if sol_clean is not None and prev.get("solarV") != sol_clean:
                    prev["solarV"] = sol_clean; changed_p = True
                elif sol_clean is None and not ext_b and prev.get("solarV") is not None:
                    prev["solarV"] = None; changed_p = True
                if bool(prev.get("extPower")) != ext_b:
                    prev["extPower"] = ext_b; changed_p = True
                if changed_p:
                    _POWER_HISTORY_DIRTY = True
                return
        arr.append({
            "ts": ts_i,
            "pct": pct_clean,
            "v": v_clean,
            "chUtil": ch_clean,
            "airUtilTx": air_clean,
            "currentMa": cur_clean,
            "solarV": sol_clean,
            "extPower": ext_b,
        })
        if len(arr) > _POWER_HISTORY_MAX:
            del arr[:-_POWER_HISTORY_MAX]
        _POWER_HISTORY_DIRTY = True

def _get_power_history_for_node(radio_key, node_id):
    if not node_id:
        return []
    id_low = str(node_id).strip().lower()
    rk = str(radio_key or "").strip().upper()
    with _PWR_LOCK:
        _load_power_history_locked()
        if rk and rk in _POWER_HISTORY_DATA and id_low in _POWER_HISTORY_DATA[rk]:
            return list(_POWER_HISTORY_DATA[rk][id_low])
        if "GLOBAL" in _POWER_HISTORY_DATA and id_low in _POWER_HISTORY_DATA["GLOBAL"]:
            return list(_POWER_HISTORY_DATA["GLOBAL"][id_low])
        for rmap in _POWER_HISTORY_DATA.values():
            if id_low in rmap and rmap[id_low]:
                return list(rmap[id_low])
    return []

def load_state():
    if os.path.exists(STATE_FILE):
        try:
            with open(STATE_FILE, "r", encoding="utf-8") as f:
                d = json.load(f)
            raw_m = d.get("mode")
            if raw_m == "disconnected":
                return "disconnected", None
            pref = d.get("preferred") or (d.get("target") or {}).get("address")
            m = "manual" if raw_m == "manual" else "auto"
            return m, (norm_addr(pref) if pref else None)
        except Exception:
            pass
    return "auto", None

def save_state(m, pref):
    write_json(STATE_FILE, {"mode": m, "preferred": pref})

def load_known():
    if os.path.exists(KNOWN_FILE):
        try:
            with open(KNOWN_FILE, "r", encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, list):
                out = []
                for x in d:
                    if isinstance(x, dict) and x.get("address"):
                        rt = x.get("type") or ("ble" if ":" in x["address"] else "usb")
                        ad = norm_addr(x["address"], rt)
                        out.append({"type": rt, "name": x.get("name") or ad, "address": ad})
                return out
        except Exception:
            pass
    return []

def save_known(items, overwrite_names=False):
    cur = {norm_addr(x["address"], x.get("type", "ble")): x for x in load_known()}
    changed = False
    for x in items:
        raw_ad = x.get("address", "")
        rt = x.get("type") or ("ble" if ":" in raw_ad else "usb")
        ad = norm_addr(raw_ad, rt)
        if not ad:
            continue
        nm = (x.get("name") or "").strip() or ad
        prev = cur.get(ad)
        if not prev:
            cur[ad] = {"type": rt, "name": nm, "address": ad}
            changed = True
        elif overwrite_names or (nm not in (ad, "Meshtastic BLE") and prev.get("name") != nm):
            new_nm = nm if (overwrite_names or nm != "Meshtastic BLE") else prev["name"]
            if prev.get("name") != new_nm or prev.get("type") != rt:
                cur[ad] = {"type": rt, "name": new_nm, "address": ad}
                changed = True
    if changed:
        write_json(KNOWN_FILE, list(cur.values()))

def remove_known(addr):
    ad = norm_addr(addr)
    kept = [x for x in load_known() if norm_addr(x["address"], x.get("type", "ble")) != ad]
    write_json(KNOWN_FILE, kept)

class RadioCacheStore:
    MAX_MESSAGES = 200

    def __init__(self, path):
        self.path = path
        self._lock = threading.Lock()
        self.data = {}
        self._dirty = False
        self._load()

    def _load(self):
        if not os.path.exists(self.path):
            return
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                for ad, e in raw.items():
                    if isinstance(e, dict):
                        e.setdefault("messages", [])
                        if "complete" not in e:
                            e["complete"] = bool(
                                e.get("my_info")
                                and len(e.get("configs") or {}) >= 6
                                and len(e.get("channels") or {}) >= 8
                                and len(e.get("nodes") or {}) >= 50
                            )
                        self.data[ad] = e
                        if e.get("complete") and len(e.get("nodes") or {}) >= 5 and e.get("updated"):
                            _LAST_NODEDB_SYNC[norm_addr(ad)] = float(e["updated"])
        except Exception:
            self.data = {}

    def _ensure(self, addr):
        if addr not in self.data:
            self.data[addr] = {
                "updated": 0,
                "complete": False,
                "my_info": None,
                "metadata": None,
                "configs": {},
                "modules": {},
                "channels": {},
                "nodes": {},
                "messages": [],
            }
        else:
            self.data[addr].setdefault("messages", [])
        return self.data[addr]

    def has_warm_nodes(self, addr, min_nodes=5):
        with self._lock:
            e = self.data.get(norm_addr(addr))
            return bool(e and e.get("complete") and e.get("my_info") and len(e.get("nodes") or {}) >= min_nodes)

    def mark_complete(self, addr):
        with self._lock:
            e = self._ensure(norm_addr(addr))
            if e.get("my_info") and e.get("configs"):
                e["complete"] = True
                e["updated"] = int(time.time())
                self._dirty = True

    def summary(self, addr):
        with self._lock:
            e = self.data.get(norm_addr(addr))
            if not e or not e.get("complete"):
                return {"cached": False, "nodes": 0, "channels": 0, "configs": 0, "messages": len((e or {}).get("messages") or []), "updated": None}
            nc = len(e.get("nodes") or {})
            cc = len(e.get("channels") or {})
            cfg = len(e.get("configs") or {}) + len(e.get("modules") or {})
            mc = len(e.get("messages") or [])
            return {"cached": True, "nodes": nc, "channels": cc, "configs": cfg, "messages": mc, "updated": e.get("updated") or None}

    def all_addresses(self):
        with self._lock:
            return list(self.data.keys())

    def clear(self, addr=None):
        with self._lock:
            if addr:
                self.data.pop(norm_addr(addr), None)
            else:
                self.data.clear()
            snap = json.loads(json.dumps(self.data))
            self._dirty = False
        write_json(self.path, snap)

    def _touch_node_from_packet_locked(self, e, mp, now_ts):
        sender = int(getattr(mp, "from", 0) or 0)
        if not sender:
            return
        key = str(sender)
        if key not in e["nodes"]:
            return
        try:
            fr_n = mesh_pb2.FromRadio()
            fr_n.ParseFromString(base64.b64decode(e["nodes"][key]))
            fr_n.node_info.last_heard = int(now_ts)
            if mp.rx_snr:
                fr_n.node_info.snr = float(mp.rx_snr)
            hs = int(getattr(mp, "hop_start", 0) or 0)
            hl = int(getattr(mp, "hop_limit", 0) or 0)
            if hs > 0 and hs >= hl:
                fr_n.node_info.hops_away = hs - hl
            e["nodes"][key] = base64.b64encode(fr_n.SerializeToString()).decode("ascii")
            e["updated"] = int(now_ts)
            self._dirty = True
        except Exception:
            pass

    def _msg_sig(self, raw_fromradio):
        try:
            fr = mesh_pb2.FromRadio()
            fr.ParseFromString(raw_fromradio)
            mp = fr.packet
            sender = int(getattr(mp, "from", 0) or 0)
            dest = int(getattr(mp, "to", 0) or 0)
            ch = int(getattr(mp, "channel", 0) or 0)
            txt = mp.decoded.payload.decode("utf-8", errors="replace").strip() if mp.HasField("decoded") else ""
            return (sender, dest, ch, txt)
        except Exception:
            return None

    def _append_msg_locked(self, e, pkt_id, raw_fromradio, rx_ts=None):
        msgs = e.setdefault("messages", [])
        pid = int(pkt_id or 0)
        ts_val = int(rx_ts or time.time())
        sig = self._msg_sig(raw_fromradio)
        for m in msgs:
            if pid and m.get("id") == pid:
                return False
            if sig and sig[3]:
                msig = m.get("sig")
                if not msig and m.get("b64"):
                    try:
                        msig = list(self._msg_sig(base64.b64decode(m["b64"])) or [])
                        m["sig"] = msig
                    except Exception:
                        msig = None
                if msig and tuple(msig) == sig and abs(int(m.get("ts", 0)) - ts_val) <= 180:
                    return False
        msgs.append({
            "id": pid,
            "ts": ts_val,
            "sig": list(sig) if sig else None,
            "b64": base64.b64encode(raw_fromradio).decode("ascii"),
        })
        msgs.sort(key=lambda m: m.get("ts", 0))
        if len(msgs) > self.MAX_MESSAGES:
            del msgs[:-self.MAX_MESSAGES]
        e["updated"] = int(time.time())
        self._dirty = True
        return True

    def remove_message(self, addr, pkt_id):
        """Remove a replaced/retried outgoing message ID from cached protobuf messages and sent_ids."""
        pid = int(pkt_id or 0) & 0xFFFFFFFF
        if not pid:
            return False
        ad = norm_addr(addr)
        removed = False
        with self._lock:
            e = self.data.get(ad)
            if isinstance(e, dict):
                msgs = e.get("messages") or []
                kept = [m for m in msgs if (int(m.get("id") or 0) & 0xFFFFFFFF) != pid]
                if len(kept) != len(msgs):
                    e["messages"] = kept
                    removed = True
                sids = e.get("sent_ids") or []
                kept_s = [s for s in sids if (int(s or 0) & 0xFFFFFFFF) != pid]
                if len(kept_s) != len(sids):
                    e["sent_ids"] = kept_s
                    removed = True
                if removed:
                    e["updated"] = int(time.time())
                    self._dirty = True
        return removed

    def record_outgoing_toradio(self, addr, to_radio, my_num=None):
        """Persist outgoing text messages so refresh doesn't wipe your own sent messages."""
        if not to_radio or not to_radio.HasField("packet"):
            return
        mp = to_radio.packet
        if not mp.HasField("decoded"):
            return
        if mp.decoded.portnum != portnums_pb2.PortNum.TEXT_MESSAGE_APP:
            return
        # Cache both broadcast and direct outgoing text messages
        ad = norm_addr(addr)
        with self._lock:
            e = self._ensure(ad)
            if not my_num and e.get("my_info"):
                try:
                    mi = mesh_pb2.FromRadio()
                    mi.ParseFromString(base64.b64decode(e["my_info"]))
                    my_num = mi.my_info.my_node_num
                except Exception:
                    pass
            fr = mesh_pb2.FromRadio()
            fr.packet.CopyFrom(mp)
            if my_num and not getattr(fr.packet, "from", 0):
                setattr(fr.packet, "from", int(my_num))
            if not fr.packet.rx_time:
                fr.packet.rx_time = int(time.time())
            if not fr.packet.id:
                fr.packet.id = int(time.time() * 1000) & 0xFFFFFFFF
            sent_ids = e.setdefault("sent_ids", [])
            pid_u32 = int(fr.packet.id) & 0xFFFFFFFF
            if pid_u32 and pid_u32 not in sent_ids:
                sent_ids.append(pid_u32)
                if len(sent_ids) > 500:
                    del sent_ids[:-500]
            self._append_msg_locked(e, fr.packet.id, fr.SerializeToString())

    def _update_node_from_packet_locked(self, e, mp, addr=None):
        sender = getattr(mp, "from", 0)
        if not sender or not mp.HasField("decoded"):
            return
        port = mp.decoded.portnum
        payload = mp.decoded.payload
        if port not in (
            portnums_pb2.PortNum.POSITION_APP,
            portnums_pb2.PortNum.NODEINFO_APP,
            portnums_pb2.PortNum.TELEMETRY_APP,
        ):
            return
        key = str(sender)
        fr_node = mesh_pb2.FromRadio()
        if key in e["nodes"]:
            try:
                fr_node.ParseFromString(base64.b64decode(e["nodes"][key]))
            except Exception:
                fr_node = mesh_pb2.FromRadio()
                fr_node.node_info.num = sender
        else:
            fr_node.node_info.num = sender

        changed = False
        if port == portnums_pb2.PortNum.POSITION_APP:
            pos = mesh_pb2.Position()
            pos.ParseFromString(payload)
            if pos.latitude_i or pos.longitude_i:
                fr_node.node_info.position.CopyFrom(pos)
                changed = True
        elif port == portnums_pb2.PortNum.NODEINFO_APP:
            usr = mesh_pb2.User()
            usr.ParseFromString(payload)
            fr_node.node_info.user.CopyFrom(usr)
            changed = True
        elif port == portnums_pb2.PortNum.TELEMETRY_APP:
            tel = telemetry_pb2.Telemetry()
            tel.ParseFromString(payload)
            sender_i = int(sender)
            live_pm = dict(POWER_METRICS_LIVE.get(sender_i) or {})
            rx_ts = int(mp.rx_time) if mp.rx_time else int(time.time())
            prev_batt = live_pm.get("battery")
            prev_volt = live_pm.get("voltage")
            prev_dm_ext = bool(live_pm.get("_dm_ext"))
            pm_changed = False
            env_changed = False
            if tel.HasField("device_metrics"):
                dm = tel.device_metrics
                fr_node.node_info.device_metrics.CopyFrom(dm)
                pm_changed = True
                live_pm["_dm_ts"] = rx_ts
                if dm.HasField("battery_level"):
                    b_val, b_ext = _normalize_battery(dm.battery_level)
                    if b_val is not None:
                        live_pm["battery"] = b_val
                        live_pm["_dm_ext"] = bool(b_ext)
                if dm.HasField("voltage") and dm.voltage > 0:
                    live_pm["voltage"] = round(float(dm.voltage), 3)
                if dm.HasField("channel_utilization"):
                    live_pm["channelUtilization"] = round(float(dm.channel_utilization), 1)
                if dm.HasField("air_util_tx"):
                    live_pm["airUtilTx"] = round(float(dm.air_util_tx), 2)
                if dm.HasField("uptime_seconds"):
                    live_pm["uptimeSeconds"] = int(dm.uptime_seconds)
                if not tel.HasField("power_metrics"):
                    v_now = live_pm.get("voltage")
                    dm_ext_now = bool(live_pm.get("_dm_ext"))
                    if dm.HasField("battery_level") and not dm_ext_now and (v_now is None or v_now < 4.21):
                        pm_ts_prev = int(live_pm.get("_pm_ts") or 0)
                        dropped_pwr = (
                            (prev_dm_ext and not dm_ext_now)
                            or (prev_batt is not None and live_pm.get("battery") is not None and live_pm["battery"] < prev_batt)
                            or (prev_volt is not None and v_now is not None and v_now <= prev_volt - 0.015)
                        )
                        if (rx_ts - pm_ts_prev) > 900 or dropped_pwr:
                            live_pm.pop("solarV", None)
                    live_pm["extPower"] = bool(
                        dm_ext_now
                        or (v_now is not None and v_now >= 4.21)
                        or (live_pm.get("solarV") is not None and live_pm["solarV"] >= 4.45)
                    )
            if tel.HasField("power_metrics"):
                solar_v, batt_bus_v, current_ma = _extract_power_metrics_fields(tel.power_metrics)
                live_pm["_pm_ts"] = rx_ts
                if solar_v is not None:
                    live_pm["solarV"] = solar_v
                else:
                    live_pm.pop("solarV", None)
                if batt_bus_v is not None and (not tel.HasField("device_metrics") or not live_pm.get("voltage")):
                    live_pm["voltage"] = batt_bus_v
                if current_ma is not None:
                    live_pm["currentMa"] = current_ma
                else:
                    live_pm.pop("currentMa", None)
                v_now = live_pm.get("voltage")
                live_pm["extPower"] = bool(
                    live_pm.get("_dm_ext")
                    or (v_now is not None and v_now >= 4.21)
                    or (solar_v is not None and solar_v >= 4.45)
                )
                pm_changed = True
            if tel.HasField("environment_metrics"):
                em = tel.environment_metrics
                env_rec = dict(ENV_METRICS_LIVE.get(sender_i) or {})
                em_desc = getattr(em, "DESCRIPTOR", None)
                em_fields = getattr(em_desc, "fields_by_name", {}) if em_desc is not None else {}
                got_env_field = False
                for p_field, j_key, kind in _ENV_METRIC_SPEC:
                    if not hasattr(em, p_field):
                        continue
                    fd = em_fields.get(p_field)
                    has_pres = bool(getattr(fd, "has_presence", False)) if fd is not None else False
                    if has_pres:
                        try:
                            if not em.HasField(p_field):
                                continue
                        except ValueError:
                            pass
                    val = getattr(em, p_field, None)
                    if val is None or isinstance(val, bool):
                        continue
                    if kind == "int":
                        try:
                            iv = int(val)
                        except Exception:
                            continue
                        if not has_pres and iv == 0:
                            continue
                        env_rec[j_key] = iv
                        got_env_field = True
                    else:
                        try:
                            fv = float(val)
                        except Exception:
                            continue
                        if not math.isfinite(fv):
                            continue
                        if not has_pres and fv == 0.0:
                            continue
                        env_rec[j_key] = round(fv, 3 if kind == "float3" else 2)
                        got_env_field = True
                if got_env_field:
                    env_rec["ts"] = rx_ts
                    ENV_METRICS_LIVE[sender_i] = env_rec
                    env_changed = True
            changed = pm_changed or env_changed
            if pm_changed:
                live_pm["ts"] = rx_ts
                POWER_METRICS_LIVE[sender_i] = live_pm
                nid_s = fr_node.node_info.user.id or f"!{sender_i:08x}"
                _record_power_sample(
                    addr or active_addr or "GLOBAL",
                    nid_s,
                    rx_ts,
                    pct=live_pm.get("battery"),
                    v=live_pm.get("voltage"),
                    ch_util=live_pm.get("channelUtilization"),
                    air_util=live_pm.get("airUtilTx"),
                    current_ma=live_pm.get("currentMa"),
                    solar_v=live_pm.get("solarV"),
                    ext_power=bool(live_pm.get("extPower")),
                )

        if changed:
            if mp.rx_time:
                fr_node.node_info.last_heard = mp.rx_time
            if mp.rx_snr:
                fr_node.node_info.snr = mp.rx_snr
            e["nodes"][key] = base64.b64encode(fr_node.SerializeToString()).decode("ascii")
            e["updated"] = int(time.time())
            self._dirty = True

    def ingest(self, addr, raw_bytes):
        ad = norm_addr(addr)
        try:
            fr = mesh_pb2.FromRadio()
            fr.ParseFromString(raw_bytes)
        except Exception:
            return None, True
        variant = fr.WhichOneof("payload_variant")
        if not variant:
            return fr, True

        if variant == "packet":
            mp = fr.packet
            now_pkt = int(time.time())
            sender_num = int(getattr(mp, "from", 0) or 0)
            is_routing_err = False
            if mp.HasField("decoded") and mp.decoded.portnum == portnums_pb2.PortNum.ROUTING_APP:
                try:
                    _rt = mesh_pb2.Routing()
                    _rt.ParseFromString(mp.decoded.payload)
                    err_r = int(getattr(_rt, "error_reason", 0) or 0)
                    req_id_r = int(getattr(mp.decoded, "request_id", 0) or 0)
                    is_routing_err = bool(err_r)
                    if req_id_r and "meshweb_hub" in globals() and hasattr(meshweb_hub, "update_chat_delivery_v6"):
                        meshweb_hub.update_chat_delivery_v6(ad, req_id_r, sender_num, err_r)
                except Exception:
                    pass
            if sender_num and not is_routing_err:
                h_start = int(getattr(mp, "hop_start", 0) or 0)
                h_lim = int(getattr(mp, "hop_limit", 0) or 0)
                r_byte = int(getattr(mp, "relay_node", 0) or 0)
                calc_hops = (h_start - h_lim) if (h_start > 0 and h_start >= h_lim) else None
                prev_m = LIVE_PACKET_META.get(sender_num, {})
                try:
                    rx_rssi = int(getattr(mp, "rx_rssi", 0) or 0)
                except Exception:
                    rx_rssi = 0
                LIVE_PACKET_META[sender_num] = {
                    "hops": calc_hops if calc_hops is not None else prev_m.get("hops"),
                    "relay": r_byte if r_byte else prev_m.get("relay"),
                    "snr": round(float(mp.rx_snr), 2) if mp.rx_snr else prev_m.get("snr"),
                    "rssi": rx_rssi if rx_rssi != 0 else prev_m.get("rssi"),
                    "ts": now_pkt,
                }
                if hasattr(self, "_touch_node_from_packet_locked"):
                    with self._lock:
                        self._touch_node_from_packet_locked(self._ensure(ad), mp, now_pkt)

            if mp.HasField("decoded"):
                with self._lock:
                    e = self._ensure(ad)
                    pnum = mp.decoded.portnum
                    if pnum == portnums_pb2.PortNum.TEXT_MESSAGE_APP:
                        dest_num = int(getattr(mp, "to", 0) or 0)
                        txt_preview = mp.decoded.payload.decode("utf-8", errors="replace")[:60]
                        rx_t = int(mp.rx_time) if mp.rx_time else now_pkt
                        if abs(rx_t - now_pkt) > 86400 * 7:
                            rx_t = now_pkt
                        fr_copy = mesh_pb2.FromRadio()
                        fr_copy.CopyFrom(fr)
                        fr_copy.packet.rx_time = rx_t
                        raw_bytes = fr_copy.SerializeToString()
                        added = self._append_msg_locked(e, mp.id, raw_bytes, rx_ts=rx_t)
                        if dest_num != 0xFFFFFFFF:
                            if added:
                                print(f"[{ts()}] [DM] Saved DM on {ad} (!{getattr(mp, 'from', 0):08x} -> !{dest_num:08x}): {txt_preview}", flush=True)
                        elif added:
                            print(f"[{ts()}] [CHAT-LOG] Saved ch={mp.channel} broadcast on {ad} (from !{getattr(mp, 'from', 0):08x}): {txt_preview}", flush=True)
                        return fr, added
                    elif pnum == portnums_pb2.PortNum.STORE_FORWARD_APP:
                        try:
                            sf = storeforward_pb2.StoreAndForward()
                            sf.ParseFromString(mp.decoded.payload)
                            if "meshweb_hub" in globals() and hasattr(meshweb_hub, "_note_sf_packet_v6"):
                                meshweb_hub._note_sf_packet_v6(ad, mp, sf)
                            rr_val = int(getattr(sf, "rr", 0) or 0)
                            if sf.HasField("text") and sf.text:
                                syn_fr = mesh_pb2.FromRadio()
                                syn_fr.packet.CopyFrom(mp)
                                bcast_enum = int(getattr(storeforward_pb2.StoreAndForward.RequestResponse, "ROUTER_TEXT_BROADCAST", 9))
                                if rr_val == bcast_enum or int(getattr(mp, "to", 0) or 0) == 0xFFFFFFFF:
                                    syn_fr.packet.to = 0xFFFFFFFF
                                syn_fr.packet.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
                                syn_fr.packet.decoded.payload = bytes(sf.text)
                                rx_t = int(mp.rx_time) if mp.rx_time else now_pkt
                                if rx_t < 1577836800 or rx_t > now_pkt + 86400:
                                    rx_t = now_pkt
                                syn_fr.packet.rx_time = rx_t
                                syn_bytes = syn_fr.SerializeToString()
                                added_sf = self._append_msg_locked(e, mp.id, syn_bytes, rx_ts=rx_t)
                                if added_sf:
                                    txt_preview = bytes(sf.text).decode("utf-8", errors="replace")[:60]
                                    print(f"[{ts()}] [S&F-HISTORY] Recovered stored message on {ad}: {txt_preview}", flush=True)
                                return syn_fr, added_sf
                            elif rr_val in (1, 5, 6, 7):
                                sf_lbl = meshweb_hub._SF_RR_FALLBACK.get(rr_val, f"RR_{rr_val}") if "meshweb_hub" in globals() else f"RR_{rr_val}"
                                print(f"[{ts()}] [S&F] Received {sf_lbl} from !{getattr(mp, 'from', 0):08x} on {ad}", flush=True)
                        except Exception as sfe:
                            print(f"[{ts()}] [S&F] Parse note: {sfe}", flush=True)
                    elif pnum == getattr(portnums_pb2.PortNum, "NEIGHBORINFO_APP", 71):
                        try:
                            nb = mesh_pb2.NeighborInfo()
                            nb.ParseFromString(mp.decoded.payload)
                            orig_n = int(nb.node_id or getattr(mp, "from", 0) or 0)
                            if orig_n:
                                NEIGHBOR_LINKS[f"!{orig_n:08x}"] = [
                                    {"id": f"!{int(x.node_id):08x}", "snr": round(float(x.snr), 2)}
                                    for x in nb.neighbors if getattr(x, "node_id", 0)
                                ]
                        except Exception:
                            pass
                    elif pnum == portnums_pb2.PortNum.TRACEROUTE_APP:
                        try:
                            rd = mesh_pb2.RouteDiscovery()
                            rd.ParseFromString(mp.decoded.payload)
                            src_n = int(getattr(mp, "from", 0) or 0)
                            dst_n = int(getattr(mp, "to", 0) or 0)
                            req_id_tr = int(getattr(mp.decoded, "request_id", 0) or 0)
                            if src_n and (dst_n != 0xFFFFFFFF or req_id_tr):
                                r_list = list(rd.route) if req_id_tr else list(reversed(list(rd.route)))
                                TRACES.record(
                                    origin_num=dst_n,
                                    dest_num=src_n,
                                    route_nums=r_list,
                                    snr_towards=list(getattr(rd, "snr_towards", [])),
                                    route_back=list(getattr(rd, "route_back", [])),
                                    req_id=req_id_tr,
                                )
                        except Exception as tre:
                            print(f"[{ts()}] [TRACEROUTE] Parse warning: {tre}", flush=True)
                    elif pnum == portnums_pb2.PortNum.ROUTING_APP:
                        try:
                            rt_msg = mesh_pb2.Routing()
                            rt_msg.ParseFromString(mp.decoded.payload)
                            err_code = int(getattr(rt_msg, "error_reason", 0) or 0)
                            req_id_rt = int(getattr(mp.decoded, "request_id", 0) or 0)
                            src_n = int(getattr(mp, "from", 0) or 0)
                            if err_code != 0 and (req_id_rt or src_n):
                                my_n = None
                                if e.get("my_info"):
                                    try:
                                        mi = mesh_pb2.FromRadio()
                                        mi.ParseFromString(base64.b64decode(e["my_info"]))
                                        my_n = int(mi.my_info.my_node_num)
                                    except Exception:
                                        pass
                                try:
                                    err_name = mesh_pb2.Routing.Error.Name(err_code)
                                except Exception:
                                    err_name = f"ERR_{err_code}"
                                TRACES.on_routing_error(my_n, src_n, req_id_rt, err_name)
                        except Exception:
                            pass
                    else:
                        try:
                            self._update_node_from_packet_locked(e, mp, addr=ad)
                        except Exception:
                            pass
            return fr, True

        if variant in ("config_complete_id", "rebooted", "queueStatus", "mqttClientProxyMessage", "log_record"):
            return fr, True

        b64 = base64.b64encode(raw_bytes).decode("ascii")
        with self._lock:
            e = self._ensure(ad)
            if variant == "my_info":
                e["my_info"] = b64
            elif variant == "metadata":
                e["metadata"] = b64
            elif variant == "node_info":
                key = str(fr.node_info.num)
                if key in e["nodes"]:
                    try:
                        prev_fr = mesh_pb2.FromRadio()
                        prev_fr.ParseFromString(base64.b64decode(e["nodes"][key]))
                        changed_ni = False
                        if not (fr.node_info.position.latitude_i or fr.node_info.position.longitude_i):
                            if prev_fr.node_info.position.latitude_i or prev_fr.node_info.position.longitude_i:
                                fr.node_info.position.CopyFrom(prev_fr.node_info.position)
                                changed_ni = True
                        now_lim = int(time.time()) + 60
                        prev_lh = int(prev_fr.node_info.last_heard or 0)
                        cur_lh = int(fr.node_info.last_heard or 0)
                        if prev_lh <= now_lim and prev_lh > cur_lh:
                            fr.node_info.last_heard = prev_lh
                            if prev_fr.node_info.HasField("device_metrics"):
                                fr.node_info.device_metrics.CopyFrom(prev_fr.node_info.device_metrics)
                            changed_ni = True
                        if changed_ni:
                            b64 = base64.b64encode(fr.SerializeToString()).decode("ascii")
                    except Exception:
                        pass
                try:
                    ni_num_i = int(fr.node_info.num or 0)
                    ni_lh = int(fr.node_info.last_heard or 0)
                    if ni_num_i and ni_lh and ni_lh <= int(time.time()) + 60 and fr.node_info.HasField("device_metrics"):
                        lpm_prev = POWER_METRICS_LIVE.get(ni_num_i)
                        if isinstance(lpm_prev, dict) and ni_lh > int(lpm_prev.get("ts") or 0):
                            dm_ni = fr.node_info.device_metrics
                            b_ni, b_ext_ni = _normalize_battery(dm_ni.battery_level) if dm_ni.HasField("battery_level") else (lpm_prev.get("battery"), bool(lpm_prev.get("_dm_ext")))
                            v_ni = round(float(dm_ni.voltage), 3) if (dm_ni.HasField("voltage") and dm_ni.voltage > 0) else lpm_prev.get("voltage")
                            if b_ni is not None or v_ni is not None:
                                upd_lpm = dict(lpm_prev)
                                upd_lpm["ts"] = ni_lh
                                upd_lpm["_dm_ts"] = ni_lh
                                if b_ni is not None:
                                    upd_lpm["battery"] = b_ni
                                    upd_lpm["_dm_ext"] = bool(b_ext_ni)
                                if v_ni is not None:
                                    upd_lpm["voltage"] = v_ni
                                if dm_ni.HasField("battery_level") and not b_ext_ni and (v_ni is None or v_ni < 4.21):
                                    if (ni_lh - int(upd_lpm.get("_pm_ts") or 0)) > 900 or bool(lpm_prev.get("_dm_ext")):
                                        upd_lpm.pop("solarV", None)
                                upd_lpm["extPower"] = bool(
                                    bool(upd_lpm.get("_dm_ext"))
                                    or (v_ni is not None and v_ni >= 4.21)
                                    or (upd_lpm.get("solarV") is not None and upd_lpm["solarV"] >= 4.45)
                                )
                                POWER_METRICS_LIVE[ni_num_i] = upd_lpm
                except Exception:
                    pass
                e["nodes"][key] = b64
            elif variant == "channel":
                e["channels"][str(fr.channel.index)] = b64
            elif variant == "config":
                sub = fr.config.WhichOneof("payload_variant") or "default"
                e["configs"][sub] = b64
            elif variant == "moduleConfig":
                sub = fr.moduleConfig.WhichOneof("payload_variant") or "default"
                e["modules"][sub] = b64
            else:
                return fr, True
            e["updated"] = int(time.time())
            self._dirty = True
        return fr, True

    def enrich_positions_from_sources(self):
        """Cross-pollinates GPS coordinates across cached radios and NOMAD's mesh-nodes.json."""
        ext_gps = {}  # num_int -> (lat_i, lon_i, alt_or_None)
        if os.path.exists(NODES_OUT):
            try:
                with open(NODES_OUT, "r", encoding="utf-8") as f:
                    ext_nodes_list = json.load(f).get("nodes", [])
                for n in ext_nodes_list:
                    lat, lon = n.get("lat"), n.get("lon")
                    if lat is None or lon is None:
                        continue
                    num = n.get("num")
                    if num is None:
                        nid = str(n.get("id") or "")
                        if nid.startswith("!"):
                            try:
                                num = int(nid[1:], 16)
                            except Exception:
                                num = None
                    if num:
                        ext_gps[int(num)] = (int(round(float(lat) * 1e7)), int(round(float(lon) * 1e7)), n.get("alt"))
            except Exception:
                pass

        with self._lock:
            # First harvest GPS coordinates from all cached radios (e.g. 🥶_3cf0 -> 🗿_8b2a)
            for e in self.data.values():
                for num_str, b64 in (e.get("nodes") or {}).items():
                    try:
                        fr = mesh_pb2.FromRadio()
                        fr.ParseFromString(base64.b64decode(b64))
                        pos = fr.node_info.position
                        if pos.latitude_i or pos.longitude_i:
                            ext_gps[int(num_str)] = (pos.latitude_i, pos.longitude_i, pos.altitude or None)
                    except Exception:
                        pass

            if not ext_gps:
                return 0

            updated_count = 0
            for e in self.data.values():
                nodes = e.get("nodes") or {}
                for num_str, b64 in list(nodes.items()):
                    try:
                        num_i = int(num_str)
                    except Exception:
                        continue
                    if num_i not in ext_gps:
                        continue
                    try:
                        fr = mesh_pb2.FromRadio()
                        fr.ParseFromString(base64.b64decode(b64))
                        pos = fr.node_info.position
                        if not (pos.latitude_i or pos.longitude_i):
                            lat_i, lon_i, alt = ext_gps[num_i]
                            pos.latitude_i = lat_i
                            pos.longitude_i = lon_i
                            if alt is not None and not pos.altitude:
                                try:
                                    pos.altitude = int(round(float(alt)))
                                except Exception:
                                    pass
                            nodes[num_str] = base64.b64encode(fr.SerializeToString()).decode("ascii")
                            self._dirty = True
                            updated_count += 1
                    except Exception:
                        pass
            return updated_count

    def sync_from_live_iface(self, addr, iface):
        """Pulls any live-updated positions from meshtastic's in-memory nodesByNum into cache."""
        nodes_dict = getattr(iface, "nodesByNum", None) or {}
        if not nodes_dict:
            return
        ad = norm_addr(addr)
        with self._lock:
            e = self._ensure(ad)
            nodes = e.get("nodes") or {}
            for num, n in list(nodes_dict.items()):
                pos = (n or {}).get("position") or {}
                lat_i = pos.get("latitudeI")
                lon_i = pos.get("longitudeI")
                if lat_i is None and pos.get("latitude") is not None and math.isfinite(float(pos["latitude"])):
                    lat_i = int(round(float(pos["latitude"]) * 1e7))
                if lon_i is None and pos.get("longitude") is not None and math.isfinite(float(pos["longitude"])):
                    lon_i = int(round(float(pos["longitude"]) * 1e7))
                if not (lat_i or lon_i):
                    continue
                key = str(num)
                if key not in nodes:
                    continue
                try:
                    fr = mesh_pb2.FromRadio()
                    fr.ParseFromString(base64.b64decode(nodes[key]))
                    if fr.node_info.position.latitude_i != lat_i or fr.node_info.position.longitude_i != lon_i:
                        fr.node_info.position.latitude_i = int(lat_i)
                        fr.node_info.position.longitude_i = int(lon_i)
                        if pos.get("altitude") is not None:
                            fr.node_info.position.altitude = int(round(float(pos["altitude"])))
                        nodes[key] = base64.b64encode(fr.SerializeToString()).decode("ascii")
                        self._dirty = True
                except Exception:
                    pass

    def flush_disk(self):
        with self._lock:
            if not self._dirty:
                return
            snap = json.loads(json.dumps(self.data))
            self._dirty = False
        try:
            write_json(self.path, snap)
        except Exception as ex:
            print(f"[{ts()}] [CACHE] Disk save warning: {ex}", flush=True)

    def hydrate_missing_nodes(self, addr, existing_nums, feed_fn):
        self.enrich_positions_from_sources()
        with self._lock:
            e = self.data.get(norm_addr(addr))
            if not e or not e.get("complete"):
                return 0
            items = list((e.get("nodes") or {}).items())
        loaded = 0
        for num_str, b64 in items:
            try:
                if int(num_str) in existing_nums:
                    continue
                feed_fn(base64.b64decode(b64))
                loaded += 1
            except Exception:
                pass
        return loaded


CACHE = RadioCacheStore(CACHE_FILE)

lock = threading.RLock()
ble_hw_lock = threading.Lock()
manager_wake = threading.Event()

sessions = {}
manually_dropped = set()
syncing = {"addr": None, "name": None, "packets": 0, "phase": "", "cached": False}
active_addr = None
mode, preferred_addr = load_state()
manual_request_addr = None
_manual_reconnect_budget = 1 if (mode == "manual" and preferred_addr) else 0
cancel_epoch = 0
_last_connect_error = ""
_last_connect_error_addr = None
last_scan = []
st = {
    "mode": mode,
    "os": "linux" if _IS_LINUX_HOST else ("windows" if os.name == "nt" else sys.platform),
    "ble_available": bool(_HAS_BLE_ADAPTER),
    "ble_adapter": BLE_ADAPTER or "default",
    "ble_reason": _BLE_REASON,
    "last_scan_error": _LAST_SCAN_ERROR,
    "last_connect_error": _last_connect_error,
    "runtime": _RUNTIME_MODE,
    "connected": False,
    "status": "Starting...",
    "node": None,
    "held_count": 0,
    "stats": {},
}

def _best_radio_name(ad, *cands):
    for c in cands:
        s = str(c or "").strip()
        if s and s != ad and s != "Meshtastic BLE":
            return s
    for c in cands:
        s = str(c or "").strip()
        if s:
            return s
    return ad

def _radio_summary(addr, sess):
    iface = sess["iface"]
    info = sess["info"]
    nodes_dict = getattr(iface, "nodesByNum", None) or {}
    db_count = len(nodes_dict)
    live_gps = 0
    batt = None
    ext_pwr = False
    volt = None
    ch_util = None
    air_util = None
    sats = None
    my_num = (iface.getMyNodeInfo() or {}).get("num") if hasattr(iface, "getMyNodeInfo") else None
    dm_seen = False
    node_lh = 0
    for num, n in list(nodes_dict.items()):
        pos = (n or {}).get("position") or {}
        if pos.get("latitude") is not None or pos.get("latitudeI") is not None:
            live_gps += 1
        if my_num and num == my_num:
            dm = (n or {}).get("deviceMetrics") or {}
            batt, ext_pwr = _normalize_battery(dm.get("batteryLevel"))
            volt = dm.get("voltage")
            ch_util = dm.get("channelUtilization")
            air_util = dm.get("airUtilTx")
            sats = pos.get("satsInView")
            node_lh = int((n or {}).get("lastHeard") or 0)
            if batt is not None or (isinstance(volt, (int, float)) and volt > 0):
                dm_seen = True
            if isinstance(volt, (int, float)) and volt >= 4.21:
                ext_pwr = True
    if my_num and my_num in POWER_METRICS_LIVE:
        lpm = POWER_METRICS_LIVE.get(my_num) or {}
        lpm_ts = int(lpm.get("ts") or 0)
        lpm_fresher = (not dm_seen) or (lpm_ts >= node_lh)
        if lpm_fresher:
            if lpm.get("battery") is not None:
                batt = lpm.get("battery")
            if lpm.get("voltage") is not None:
                volt = lpm.get("voltage")
            ext_pwr = bool(
                lpm.get("extPower")
                or (isinstance(volt, (int, float)) and volt >= 4.21)
                or (lpm.get("solarV") is not None and lpm.get("solarV") >= 4.45)
            )
            if lpm.get("channelUtilization") is not None:
                ch_util = lpm.get("channelUtilization")
            if lpm.get("airUtilTx") is not None:
                air_util = lpm.get("airUtilTx")
        else:
            if batt is None and lpm.get("battery") is not None:
                batt = lpm.get("battery")
            if volt is None and lpm.get("voltage") is not None:
                volt = lpm.get("voltage")
            if ch_util is None and lpm.get("channelUtilization") is not None:
                ch_util = lpm.get("channelUtilization")
            if air_util is None and lpm.get("airUtilTx") is not None:
                air_util = lpm.get("airUtilTx")
    cs = CACHE.summary(addr)
    return {
        "address": addr,
        "name": info["name"],
        "type": info["type"],
        "role": "active" if addr == active_addr else "standby",
        "radioDb": db_count,
        "liveGps": live_gps,
        "battery": batt,
        "extPower": bool(ext_pwr),
        "voltage": round(float(volt), 3) if isinstance(volt, (int, float)) else None,
        "chUtil": round(float(ch_util), 1) if isinstance(ch_util, (int, float)) else None,
        "airUtilTx": round(float(air_util), 2) if isinstance(air_util, (int, float)) else None,
        "sats": sats,
        "fastCached": cs["cached"],
    }

def _proto_msg_has_submessage(container, pattr):
    if container is None or not hasattr(container, pattr):
        return False
    if hasattr(container, "HasField"):
        try:
            return bool(container.HasField(pattr))
        except ValueError:
            return True
    return True


def _get_active_lora_status_locked(ad, sess):
    has_lora = False
    lora_region = None
    lora_tx_enabled = None
    iface = (sess or {}).get("iface") if isinstance(sess, dict) else None
    if iface is not None:
        ln = getattr(iface, "localNode", None)
        lc = getattr(ln, "localConfig", None) if ln is not None else None
        if _proto_msg_has_submessage(lc, "lora"):
            lr = getattr(lc, "lora", None)
            if lr is not None:
                has_lora = True
                lora_region = int(getattr(lr, "region", 0) or 0)
                lora_tx_enabled = bool(getattr(lr, "tx_enabled", True))
    if not has_lora and ad:
        with CACHE._lock:
            ce = CACHE.data.get(norm_addr(ad)) or {}
            lora_b64 = (ce.get("configs") or {}).get("lora")
        if lora_b64:
            try:
                fr = mesh_pb2.FromRadio()
                fr.ParseFromString(base64.b64decode(lora_b64))
                if fr.HasField("config") and fr.config.HasField("lora"):
                    lr = fr.config.lora
                    has_lora = True
                    lora_region = int(getattr(lr, "region", 0) or 0)
                    lora_tx_enabled = bool(getattr(lr, "tx_enabled", True))
            except Exception:
                pass
    return has_lora, lora_region, lora_tx_enabled


def _warn_if_lora_region_unset(ad, name, sess):
    has_lora, lora_region, _tx_en = _get_active_lora_status_locked(ad, sess)
    if has_lora and lora_region == 0:
        print(
            f"[{ts()}] [WARN] LoRa Region is UNSET on {name or ad} ({ad}) — RF TX/RX is disabled until a region (e.g. US 902-928 MHz) is saved!",
            flush=True,
        )


def _refresh_status_locked():
    global active_addr
    if active_addr and active_addr not in sessions:
        active_addr = next(iter(sessions.keys()), None)
    if not active_addr and sessions:
        active_addr = next(iter(sessions.keys()))
    n_held = len(sessions)
    st["mode"] = mode
    st["held_count"] = n_held
    st["last_connect_error"] = _last_connect_error
    if mode == "disconnected":
        st.update({"connected": False, "status": "Disconnected", "node": None})
        return
    if active_addr and active_addr in sessions:
        info = sessions[active_addr]["info"]
        extra = f" ({n_held} radios connected)" if n_held > 1 else (f" — syncing {syncing['name']} ({syncing['packets']} pkts)" if syncing["addr"] else "")
        st.update({"connected": True, "status": f"Connected{extra}", "node": info})
    elif syncing["addr"]:
        pk = f" ({syncing['packets']} pkts)" if syncing["packets"] else ""
        tag = " [fast-cache]" if syncing.get("cached") else ""
        st.update({"connected": False, "status": f"{syncing['phase']} {syncing['name']}{pk}{tag}...", "node": None})
    elif mode == "manual" and _last_connect_error:
        st.update({"connected": False, "status": _last_connect_error, "node": None})
    elif mode == "manual":
        st.update({"connected": False, "status": "Manual standby — click Scan BLE or Connect a radio", "node": None})
    else:
        st.update({"connected": False, "status": "Searching for radios...", "node": None})

def build_ui_payload():
    with lock:
        _refresh_status_locked()
        known_items = load_known()
        known_by_addr = {x["address"]: x for x in known_items}
        now_ts = time.time()

        # 1. Connected Radios (Top Tile)
        connected_list = []
        for ad, sess in sessions.items():
            if ad in known_by_addr and known_by_addr[ad]["name"] not in (ad, "Meshtastic BLE"):
                sess["info"]["name"] = known_by_addr[ad]["name"]
            connected_list.append(_radio_summary(ad, sess))
        connected_list.sort(key=lambda x: (0 if x["role"] == "active" else 1, x["name"]))

        # 2. Available Radios (Middle Tile - excludes already-connected radios)
        avail_map = {}
        for item in last_scan:
            rt = item.get("type", "ble")
            ad = norm_addr(item.get("address", ""), rt)
            if ad and ad not in sessions:
                nm = _best_radio_name(ad, (known_by_addr.get(ad) or {}).get("name"), item.get("name"))
                seen_v = item.get("seen_ts")
                os_conn = bool(item.get("os_connected"))
                if seen_v is not None:
                    is_live = True if (rt == "usb" or os_conn) else ((now_ts - float(seen_v)) <= 30.0)
                else:
                    is_live = bool(item.get("live_now", rt == "usb" or os_conn))
                avail_map[ad] = {
                    "type": rt,
                    "name": nm,
                    "address": ad,
                    "state": "syncing" if syncing["addr"] == ad else ("available" if is_live else "offline"),
                    "packets": syncing["packets"] if syncing["addr"] == ad else 0,
                    "cached": CACHE.has_warm_nodes(ad),
                    "rssi": item.get("rssi"),
                    "seen_ts": seen_v,
                    "os_connected": os_conn,
                    "live_now": is_live,
                }
        if syncing["addr"] and syncing["addr"] not in sessions and syncing["addr"] not in avail_map:
            sad = syncing["addr"]
            avail_map[sad] = {
                "type": "ble" if ":" in sad else "usb",
                "name": syncing["name"] or sad,
                "address": sad,
                "state": "syncing",
                "packets": syncing["packets"],
                "cached": syncing["cached"],
                "live_now": True,
                "os_connected": False,
            }
        avail_list = sorted(avail_map.values(), key=lambda x: (0 if x["state"] == "syncing" else (1 if x.get("live_now") else 2), x["name"]))

        # 3. Previously Connected / Saved & Cached Radios (Bottom Cache Manager Tile)
        saved_addrs = {}
        for k in known_items:
            saved_addrs[k["address"]] = {"type": k["type"], "name": k["name"], "address": k["address"]}
        for cad in CACHE.all_addresses():
            if cad not in saved_addrs:
                saved_addrs[cad] = {"type": "ble" if ":" in cad else "usb", "name": cad, "address": cad}
        for ad, sess in sessions.items():
            sess_nm = (sess.get("info") or {}).get("name") or ""
            if ad not in saved_addrs:
                saved_addrs[ad] = dict(sess["info"])
            elif sess_nm and sess_nm not in (ad, "Meshtastic BLE") and saved_addrs[ad].get("name") in (ad, "Meshtastic BLE", ""):
                saved_addrs[ad]["name"] = sess_nm
        for ad, av in avail_map.items():
            av_nm = av.get("name") or ""
            if ad in saved_addrs and av_nm and av_nm not in (ad, "Meshtastic BLE") and not av_nm.startswith("Meshtastic (") and saved_addrs[ad].get("name") in (ad, "Meshtastic BLE", ""):
                saved_addrs[ad]["name"] = av_nm

        saved_list = []
        for ad, base in saved_addrs.items():
            cs = CACHE.summary(ad)
            state = "active" if (ad == active_addr and ad in sessions) else ("standby" if ad in sessions else ("syncing" if syncing["addr"] == ad else "offline"))
            saved_list.append({
                "address": ad,
                "name": base["name"],
                "type": base["type"],
                "state": state,
                "cached": cs["cached"],
                "cachedNodes": cs["nodes"],
                "cachedChannels": cs["channels"],
                "cachedConfigs": cs["configs"],
                "cachedMessages": cs.get("messages", 0),
                "cacheUpdated": cs["updated"],
            })
        saved_list.sort(key=lambda x: (0 if x["state"] in ("active", "standby") else 1, x["name"]))

        st["os"] = "linux" if _is_linux_ble_platform() else ("windows" if os.name == "nt" else sys.platform)
        st["ble_available"] = bool(_HAS_BLE_ADAPTER)
        st["ble_adapter"] = BLE_ADAPTER or "default"
        st["ble_reason"] = _BLE_REASON
        st["last_scan_error"] = _LAST_SCAN_ERROR
        st["last_connect_error"] = _last_connect_error
        st["last_connect_error_addr"] = _last_connect_error_addr or ""
        active_sess = sessions.get(active_addr) if active_addr else None
        has_lora, lora_region, lora_tx_enabled = _get_active_lora_status_locked(active_addr, active_sess)
        st["lora_region"] = lora_region if has_lora else None
        st["lora_tx_enabled"] = lora_tx_enabled if has_lora else None
        st["lora_region_unset"] = bool(st.get("connected") and has_lora and lora_region == 0)
        active_sum = next((c for c in connected_list if c.get("role") == "active"), None)
        stats_snap = st.get("stats") or {}
        local_gps_snap = _LATEST_MAP_STATE.get("localGps") or {}
        local_telem = None
        if active_sum:
            sats_val = active_sum.get("sats")
            if sats_val is None:
                sats_val = local_gps_snap.get("satsInView") if local_gps_snap.get("satsInView") is not None else stats_snap.get("localSats")
            live_val = stats_snap.get("live2h")
            if live_val is None:
                live_val = _LATEST_MAP_STATE.get("live2hCount")
            local_telem = {
                "satsInView": sats_val,
                "battery": active_sum.get("battery"),
                "voltage": active_sum.get("voltage"),
                "extPower": bool(active_sum.get("extPower")),
                "chUtil": active_sum.get("chUtil"),
                "airUtilTx": active_sum.get("airUtilTx"),
                "liveNodes": live_val,
                "totalNodes": active_sum.get("radioDb"),
            }
        return dict(st, connected_radios=connected_list, available_radios=avail_list, saved_radios=saved_list, syncing=dict(syncing), localTelemetry=local_telem)

async def _cleanup_bluez_manager_on_loop():
    if not _is_linux_ble_platform():
        return
    try:
        from bleak.backends.bluezdbus import manager as _bmgr
        cur_lp = asyncio.get_running_loop()
        mgr = getattr(_bmgr, "_global_instances", {}).pop(cur_lp, None)
        if mgr is not None:
            watcher = getattr(mgr, "_bus_watcher_task", None)
            mbus = getattr(mgr, "_bus", None)
            if watcher is not None and not watcher.done():
                watcher.cancel()
            if mbus is not None:
                try:
                    mbus.disconnect()
                except Exception:
                    pass
            if watcher is not None:
                try:
                    await asyncio.wait_for(asyncio.gather(watcher, return_exceptions=True), timeout=0.5)
                except Exception:
                    pass
            else:
                await asyncio.sleep(0.05)
    except Exception:
        pass

def _dispose_ble_client(c):
    if c is None or getattr(c, "_mm_disposed", False):
        return
    try:
        c._mm_disposed = True
    except Exception:
        pass
    lp = getattr(c, "_eventLoop", None)
    loop_open = (lp is None) or (not getattr(lp, "is_closed", lambda: False)())
    if loop_open:
        bc = getattr(c, "bleak_client", None)
        if bc is not None and callable(getattr(c, "async_run", None)) and callable(getattr(bc, "disconnect", None)):
            coro_disc = None
            try:
                coro_disc = bc.disconnect()
                fut_disc = c.async_run(coro_disc)
                coro_disc = None
                fut_disc.result(timeout=2.5)
            except Exception:
                if coro_disc is not None:
                    try:
                        coro_disc.close()
                    except Exception:
                        pass
        else:
            try:
                c.disconnect()
            except Exception:
                pass
    if _is_linux_ble_platform() and lp is not None and not getattr(lp, "is_closed", lambda: True)():
        coro_bz = None
        try:
            coro_bz = _cleanup_bluez_manager_on_loop()
            fut_bz = asyncio.run_coroutine_threadsafe(coro_bz, lp)
            coro_bz = None
            fut_bz.result(timeout=1.5)
        except Exception:
            if coro_bz is not None:
                try:
                    coro_bz.close()
                except Exception:
                    pass
    if loop_open:
        if lp is not None and callable(getattr(c, "async_run", None)) and callable(getattr(c, "_stop_event_loop", None)):
            coro_stop = None
            try:
                coro_stop = c._stop_event_loop()
                c.async_run(coro_stop)
                coro_stop = None
            except Exception:
                if coro_stop is not None:
                    try:
                        coro_stop.close()
                    except Exception:
                        pass
            et = getattr(c, "_eventThread", None)
            if et is not None and hasattr(et, "join"):
                try:
                    et.join(timeout=2.0)
                except Exception:
                    pass
        else:
            try:
                c.close()
            except Exception:
                pass

def safe_close_iface(iface, join_timeout=6.0):
    if iface is None:
        return
    try:
        iface._aborted_by_user = True
        iface._closing = True
        if not hasattr(iface, "_receiveThread"):
            iface._want_receive = False
        ht = getattr(iface, "heartbeatTimer", None)
        if ht is not None:
            try:
                ht.cancel()
            except Exception:
                pass
            iface.heartbeatTimer = None
        if hasattr(iface, "_gatt_ready"):
            iface._gatt_ready.set()
        if hasattr(iface, "_wake_rx"):
            iface._wake_rx.set()
    except Exception:
        pass
    client_ref = getattr(iface, "client", None)
    def _close():
        try:
            iface.close()
        except Exception:
            pass
        finally:
            try:
                iface._want_receive = False
            except Exception:
                pass
        rem_client = getattr(iface, "client", None) or client_ref
        if rem_client is not None:
            _dispose_ble_client(rem_client)
    t = threading.Thread(target=_close, daemon=True)
    t.start()
    t.join(float(join_timeout))

def disconnect_radio(addr, mark_dropped=True, release_os_link=True):
    """Thread-safe disconnect for a single radio address (BLE MAC, USB port, or TCP)."""
    global cancel_epoch
    ad = norm_addr(addr)
    if not ad:
        return False
    popped = None
    with lock:
        if mark_dropped:
            manually_dropped.add(ad)
        popped = sessions.pop(ad, None)
        if syncing.get("addr") == ad:
            cancel_epoch += 1
            syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
        _refresh_status_locked()
    if popped is not None:
        safe_close_iface(popped["iface"], join_timeout=6.0)
    released_os = False
    if release_os_link and ":" in ad and _is_linux_ble_platform() and _DBUS_SOCKET_EXISTS:
        released_os = _bluez_release_os_links({ad})
    if popped is not None or released_os:
        print(f"[{ts()}] [DROP] Disconnected single radio {ad}", flush=True)
        return True
    return False

import re as _mm_scan_re
import uuid as _mm_uuid

_MESH_SERVICE_UUID = "6ba1b218-15a8-461f-9fa8-5dcae273eafd"
_NORDIC_DFU_UUIDS = {
    "0000fe59-0000-1000-8000-00805f9b34fb",
    "00001530-1212-efde-1523-785feabcd123",
}
_MESH_BLE_NAME_RE = _mm_scan_re.compile(
    r"(?:meshtastic|thinknode|t-?beam|t-?echo|t-?deck|heltec|rak4631|wisblock|"
    r"sensecap|t1000|lilygo|xiao|station[-_ ]?g2|nano[-_ ]?g2|canary|muzi|nomad|"
    r"rocmesh|^[^\s_]{1,16}_[0-9a-fA-F]{4}$)",
    _mm_scan_re.I,
)
_IGNORE_BLE_NAME_RE = _mm_scan_re.compile(
    r"(?:bulb|govee|ihoment|led|lamp|strip|light|hue|wiz|lifx|nanoleaf|kasa|tapo|meross|shelly|tuya|"
    r"switchbot|qingping|thermopro|inkbird|goveelife|oral-?b|fitbit|garmin|whoop|oura|"
    r"buds|airpods|galaxy|z\s*fold|iphone|ipad|watch|\[tv\]|samsung|roku|lg\s*webos|vizio|bravia|"
    r"bluetti|^el\d+v|ecoflow|jackery|anker|mouse|keyboard|xbox|playstation|controller|"
    r"headphone|speaker|jbl|bose|sonos|soundcore|tile|airtag|printer|epson|canon|brother)",
    _mm_scan_re.I,
)
def _is_mesh_ble_name(name_str, mac_str=""):
    nm = str(name_str or "").strip()
    if not nm or _IGNORE_BLE_NAME_RE.search(nm):
        return False
    if _MESH_BLE_NAME_RE.search(nm):
        return True
    hex_mac = str(mac_str or "").replace(":", "").replace("-", "").strip().lower()
    if len(hex_mac) >= 4 and len(nm) >= 6 and nm.lower().endswith("_" + hex_mac[-4:]):
        return True
    return False
_NON_MESH_MFG_IDS = {0x004C, 0x0075, 0x0006, 0x00E0, 0x06A8, 0x4C42}  # Apple, Samsung, Microsoft, Google, Midea, Bluetti

_BOOT_SCAN_DONE = False
_AUTOCONNECT_ALL_ONCE = False
_BLE_SCAN_ACTIVE = threading.Event()
_SCAN_CACHE_FILE = os.path.join(_DATA_DIR, "ble-scan-cache.json")
_ROLLING_BLE_TTL = 600.0  # Keep discovered BLE radios visible for 10 minutes
_DISCOVERED_BLE_CACHE = {}  # mac -> {"name": str, "rssi": int|None, "seen_ts": float, "os_connected": bool}


def _load_rolling_ble_cache():
    if _DISCOVERED_BLE_CACHE or not os.path.exists(_SCAN_CACHE_FILE):
        return
    try:
        with open(_SCAN_CACHE_FILE, "r", encoding="utf-8") as f:
            raw = json.load(f)
        now = time.time()
        if isinstance(raw, dict):
            for mac, info in raw.items():
                if isinstance(info, dict) and (now - float(info.get("seen_ts") or 0)) <= _ROLLING_BLE_TTL:
                    _DISCOVERED_BLE_CACHE[norm_addr(mac, "ble")] = info
    except Exception:
        pass


def _save_rolling_ble_cache():
    try:
        now = time.time()
        clean = {
            k: v for k, v in _DISCOVERED_BLE_CACHE.items()
            if (now - float(v.get("seen_ts") or 0)) <= _ROLLING_BLE_TTL
        }
        write_json(_SCAN_CACHE_FILE, clean)
    except Exception:
        pass


async def _winrt_enrich_and_connected(seen_records: dict, trusted_macs: set):
    """
    1. Resolves cached WinRT device name & cached Meshtastic GATT service (6ba1b218-...)
       for weak/roof advertisements whose SCAN_RSP packet dropped.
    2. Detects Meshtastic BLE radios currently held CONNECTED at the Windows OS level
       (which stops nRF52 radios from sending BLE advertisements).
    """
    wbt = None
    wde = None
    for pkg in ("winrt.windows", "winsdk.windows", "bleak_winrt.windows"):
        try:
            wbt = __import__(f"{pkg}.devices.bluetooth", fromlist=["BluetoothLEDevice", "BluetoothCacheMode", "BluetoothConnectionStatus"])
            wde = __import__(f"{pkg}.devices.enumeration", fromlist=["DeviceInformation"])
            break
        except Exception:
            continue
    if wbt is None or wde is None:
        return

    BluetoothLEDevice = wbt.BluetoothLEDevice
    BluetoothCacheMode = getattr(wbt, "BluetoothCacheMode", None)
    BluetoothConnectionStatus = getattr(wbt, "BluetoothConnectionStatus", None)
    DeviceInformation = wde.DeviceInformation
    cached_mode = getattr(BluetoothCacheMode, "CACHED", getattr(BluetoothCacheMode, "Cached", 0)) if BluetoothCacheMode else 0
    mesh_guid = _mm_uuid.UUID(_MESH_SERVICE_UUID)

    async def _inspect_winrt_mac(mac_str: str):
        dev = None
        try:
            mac_int = int(mac_str.replace(":", ""), 16)
            dev = await BluetoothLEDevice.from_bluetooth_address_async(mac_int)
            if dev is None and hasattr(BluetoothLEDevice, "from_bluetooth_address_with_bluetooth_address_type_async"):
                BluetoothAddressType = getattr(wbt, "BluetoothAddressType", None)
                if BluetoothAddressType is not None:
                    is_rand = _ble_address_type_for_mac(mac_str) == "random"
                    atype_enum = (
                        getattr(BluetoothAddressType, "RANDOM", getattr(BluetoothAddressType, "Random", 1))
                        if is_rand
                        else getattr(BluetoothAddressType, "PUBLIC", getattr(BluetoothAddressType, "Public", 0))
                    )
                    dev = await BluetoothLEDevice.from_bluetooth_address_with_bluetooth_address_type_async(mac_int, atype_enum)
            if dev is None:
                return None, False, False
            w_name = (getattr(dev, "name", None) or "").strip()
            if w_name.upper().replace("-", ":") == mac_str or "?" in w_name:
                w_name = ""
            c_stat = getattr(dev, "connection_status", 0)
            is_conn = (int(c_stat) == 1)
            has_mesh_gatt = False
            if hasattr(dev, "get_gatt_services_for_uuid_with_cache_mode_async"):
                try:
                    srvs = await dev.get_gatt_services_for_uuid_with_cache_mode_async(mesh_guid, cached_mode)
                    if srvs and getattr(srvs, "services", None) and len(srvs.services) > 0:
                        has_mesh_gatt = True
                except Exception:
                    pass
            elif hasattr(dev, "get_gatt_services_for_uuid_async"):
                try:
                    srvs = await dev.get_gatt_services_for_uuid_async(mesh_guid, cached_mode)
                    if srvs and getattr(srvs, "services", None) and len(srvs.services) > 0:
                        has_mesh_gatt = True
                except TypeError:
                    if is_conn:
                        try:
                            srvs = await dev.get_gatt_services_for_uuid_async(mesh_guid)
                            if srvs and getattr(srvs, "services", None) and len(srvs.services) > 0:
                                has_mesh_gatt = True
                        except Exception:
                            pass
                except Exception:
                    pass
            return w_name, has_mesh_gatt, is_conn
        except Exception:
            return None, False, False
        finally:
            if dev is not None:
                try:
                    dev.close()
                except Exception:
                    pass

    # A. Enrich any unidentified on-air BLE devices using zero-airtime WinRT cache
    for mac, rec in list(seen_records.items()):
        if rec["ignored"]:
            continue
        if not rec["is_mesh"] or not rec["name"]:
            w_nm, has_gatt, is_conn = await _inspect_winrt_mac(mac)
            if w_nm and not rec["name"] and not _IGNORE_BLE_NAME_RE.search(w_nm):
                rec["name"] = w_nm
            if w_nm and _IGNORE_BLE_NAME_RE.search(w_nm):
                rec["ignored"] = True
                rec["is_mesh"] = False
                continue
            if has_gatt or _is_mesh_ble_name(w_nm, mac) or (mac in trusted_macs):
                rec["is_mesh"] = True
            if is_conn:
                rec["os_connected"] = True

    # B. Discover Meshtastic radios currently held CONNECTED by Windows OS (invisible to BleakScanner!)
    if BluetoothConnectionStatus is not None and hasattr(BluetoothLEDevice, "get_device_selector_from_connection_status"):
        try:
            conn_enum = getattr(BluetoothConnectionStatus, "CONNECTED", getattr(BluetoothConnectionStatus, "Connected", 1))
            sel = BluetoothLEDevice.get_device_selector_from_connection_status(conn_enum)
            devs = await DeviceInformation.find_all_async(sel)
            for dinfo in (devs or []):
                did = str(getattr(dinfo, "id", "") or "")
                m_mac = _mm_scan_re.search(r"([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5}|[0-9a-fA-F]{12})$", did)
                mac_c = ""
                if m_mac:
                    raw_h = m_mac.group(1).replace(":", "").upper()
                    if len(raw_h) == 12:
                        mac_c = ":".join(raw_h[i:i+2] for i in range(0, 12, 2))
                if not mac_c:
                    continue
                d_nm = (getattr(dinfo, "name", None) or "").strip()
                if d_nm and _IGNORE_BLE_NAME_RE.search(d_nm):
                    continue
                w_nm, has_gatt, is_conn = await _inspect_winrt_mac(mac_c)
                best_nm = w_nm or (d_nm if "?" not in d_nm else "")
                if best_nm and _IGNORE_BLE_NAME_RE.search(best_nm):
                    continue
                if has_gatt or _is_mesh_ble_name(best_nm, mac_c) or (mac_c in trusted_macs):
                    prev = seen_records.get(mac_c)
                    if prev is None:
                        seen_records[mac_c] = {
                            "name": best_nm or None,
                            "rssi": -55,
                            "is_mesh": True,
                            "ignored": False,
                            "os_connected": True,
                        }
                    else:
                        prev["is_mesh"] = True
                        prev["os_connected"] = True
                        if best_nm and not prev["name"]:
                            prev["name"] = best_nm
        except Exception:
            pass


async def _bluez_enrich_and_connected(seen_records: dict, trusted_macs: set):
    """
    Linux BlueZ counterpart to _winrt_enrich_and_connected():
    1. Enriches partial/weak advertisements with cached BlueZ Device1 Name/UUIDs.
    2. Surfaces Meshtastic BLE radios currently held Connected==True in BlueZ
       (which stops nRF52 radios from sending BLE advertisements).
    """
    if not _is_linux_ble_platform() or not _DBUS_SOCKET_EXISTS:
        return
    try:
        managed = await _get_bluez_managed_objects()
    except Exception:
        return
    pref_prefix = f"/org/bluez/{BLE_ADAPTER}/" if BLE_ADAPTER else ""
    by_mac = {}
    for path, ifaces in (managed or {}).items():
        d_raw = ifaces.get("org.bluez.Device1") if isinstance(ifaces, dict) else None
        if not d_raw:
            continue
        props = {k: (v.value if hasattr(v, "value") else v) for k, v in d_raw.items()}
        mac_u = norm_addr(str(props.get("Address") or ""), "ble")
        if not mac_u:
            continue
        if pref_prefix and str(path).startswith(pref_prefix):
            by_mac[mac_u] = (path, props)
        elif mac_u not in by_mac:
            by_mac[mac_u] = (path, props)

    def _clean_bz_name(mac_u, props):
        for k in ("Name", "Alias"):
            cand = str(props.get(k) or "").strip()
            if cand and cand.upper().replace("-", ":") != mac_u and "?" not in cand:
                return cand
        return ""

    # A. Enrich partial on-air advertisements using BlueZ ObjectManager cache
    for mac_u, rec in list(seen_records.items()):
        if rec["ignored"]:
            continue
        found_bz = by_mac.get(mac_u)
        if not found_bz:
            continue
        _, props = found_bz
        bz_nm = _clean_bz_name(mac_u, props)
        bz_uuids = {str(u).lower() for u in (props.get("UUIDs") or [])}
        has_mesh_uuid = _MESH_SERVICE_UUID in bz_uuids
        is_conn = bool(props.get("Connected"))
        if bz_nm and _IGNORE_BLE_NAME_RE.search(bz_nm) and mac_u not in trusted_macs and not has_mesh_uuid:
            rec["ignored"] = True
            rec["is_mesh"] = False
            continue
        if bz_nm and not rec["name"]:
            rec["name"] = bz_nm
        if has_mesh_uuid or _is_mesh_ble_name(bz_nm, mac_u) or (mac_u in trusted_macs):
            rec["is_mesh"] = True
        if is_conn:
            rec["os_connected"] = True

    # B. Surface Meshtastic radios currently held Connected==True in BlueZ
    for mac_u, (path, props) in by_mac.items():
        if not bool(props.get("Connected")):
            continue
        bz_nm = _clean_bz_name(mac_u, props)
        bz_uuids = {str(u).lower() for u in (props.get("UUIDs") or [])}
        has_mesh_uuid = _MESH_SERVICE_UUID in bz_uuids
        if bz_nm and _IGNORE_BLE_NAME_RE.search(bz_nm) and mac_u not in trusted_macs and not has_mesh_uuid:
            continue
        if has_mesh_uuid or _is_mesh_ble_name(bz_nm, mac_u) or (mac_u in trusted_macs):
            rssi_raw = props.get("RSSI")
            rssi_v = int(rssi_raw) if isinstance(rssi_raw, (int, float)) and -125 < rssi_raw < 0 else -55
            prev = seen_records.get(mac_u)
            if prev is None:
                seen_records[mac_u] = {
                    "name": bz_nm or None,
                    "rssi": rssi_v,
                    "is_mesh": True,
                    "ignored": False,
                    "os_connected": True,
                }
            else:
                prev["is_mesh"] = True
                prev["os_connected"] = True
                if bz_nm and not prev["name"]:
                    prev["name"] = bz_nm


async def _bluez_disconnect_paths_async(paths):
    if not paths:
        return 0
    bus = None
    count = 0
    try:
        from dbus_fast import BusType, Message
        from dbus_fast.aio import MessageBus
        bus = await MessageBus(bus_type=BusType.SYSTEM).connect()
        for dev_path in paths:
            try:
                await asyncio.wait_for(
                    bus.call(
                        Message(
                            destination="org.bluez",
                            path=str(dev_path),
                            interface="org.bluez.Device1",
                            member="Disconnect",
                        )
                    ),
                    timeout=2.5,
                )
                count += 1
            except Exception:
                pass
    except Exception:
        pass
    finally:
        if bus is not None:
            try:
                bus.disconnect()
            except Exception:
                pass
    return count


def _bluez_release_os_links(target_addrs=None):
    """Release orphaned BlueZ Connected==True Meshtastic links on Linux."""
    if not _is_linux_ble_platform() or not _DBUS_SOCKET_EXISTS:
        return False
    want_set = {norm_addr(a, "ble") for a in target_addrs if a} if target_addrs is not None else None
    known_items = load_known()
    trusted_macs = {x["address"] for x in known_items if x.get("type") == "ble"} | {
        a for a in CACHE.all_addresses() if ":" in str(a)
    }
    with lock:
        active_sess_macs = set(sessions.keys())

    async def _do_release():
        managed = await _get_bluez_managed_objects()
        to_disc_paths = []
        to_disc_macs = []
        for path, ifaces in (managed or {}).items():
            d_raw = ifaces.get("org.bluez.Device1") if isinstance(ifaces, dict) else None
            if not d_raw:
                continue
            props = {k: (v.value if hasattr(v, "value") else v) for k, v in d_raw.items()}
            if not bool(props.get("Connected")):
                continue
            mac_u = norm_addr(str(props.get("Address") or ""), "ble")
            if not mac_u:
                continue
            if want_set is not None:
                if mac_u in want_set:
                    to_disc_paths.append(path)
                    to_disc_macs.append(mac_u)
            else:
                if mac_u in active_sess_macs:
                    continue
                bz_uuids = {str(u).lower() for u in (props.get("UUIDs") or [])}
                bz_nm = str(props.get("Name") or props.get("Alias") or "").strip()
                if (
                    (_MESH_SERVICE_UUID in bz_uuids)
                    or (mac_u in trusted_macs)
                    or _is_mesh_ble_name(bz_nm, mac_u)
                ):
                    to_disc_paths.append(path)
                    to_disc_macs.append(mac_u)
        if not to_disc_paths:
            return []
        await _bluez_disconnect_paths_async(to_disc_paths)
        return to_disc_macs

    lp = asyncio.new_event_loop()
    released = []
    try:
        asyncio.set_event_loop(lp)
        released = lp.run_until_complete(_do_release()) or []
    except Exception:
        released = []
    finally:
        try:
            lp.close()
        except Exception:
            pass
    if released:
        released_set = set(released)
        for mac_u in released:
            _invalidate_live_ble_device(mac_u)
            c_ent = _DISCOVERED_BLE_CACHE.get(mac_u)
            if isinstance(c_ent, dict):
                c_ent["os_connected"] = False
        with lock:
            for item in last_scan:
                if norm_addr(item.get("address", ""), item.get("type", "ble")) in released_set:
                    item["os_connected"] = False
        print(f"[{ts()}] [BLE] Released orphaned BlueZ OS link(s): {', '.join(released)}", flush=True)
        return True
    return False


def _ble_discover_map(timeout=6.0, force=False, usb_seed=None, known_map=None, trusted_macs=None):
    global _LAST_BLE_SCAN_TS, _ALLOW_BLE_SCAN_UNTIL, last_scan, _LAST_SCAN_ERROR
    if not _HAS_BLE_ADAPTER:
        if force:
            print(f"[{ts()}] [SCAN] BLE scan skipped: {_BLE_REASON or 'BLE adapter unavailable'}", flush=True)
        return {}
    try:
        import ble_pin_pair as _bpp_scan
        if _bpp_scan.is_pairing_active():
            return None
    except Exception:
        pass

    now = time.time()
    if not force and WIFI_SAFE_BLE and _LAST_BLE_SCAN_TS > 0.0 and (now - _LAST_BLE_SCAN_TS) < 22.0:
        return None

    _LAST_BLE_SCAN_TS = now
    eff_timeout = float(timeout)
    _open_ble_window(eff_timeout + 12.0)
    if force:
        _BLE_SCAN_ACTIVE.set()
        time.sleep(0.2)

    known_map = known_map or {}
    trusted_macs = trusted_macs or set()
    seen_records = {}  # mac -> {"name": str|None, "rssi": int|None, "is_mesh": bool, "ignored": bool, "os_connected": bool}
    orig_scanner = globals().get("_OrigBleakScanner")
    loop = asyncio.new_event_loop()

    async def _stream_scan():
        def _on_adv(dev, adv):
            ad = norm_addr(getattr(dev, "address", ""), "ble")
            if not ad:
                return
            rec = seen_records.get(ad)
            if rec is None:
                rec = {"name": None, "rssi": None, "is_mesh": ad in trusted_macs, "ignored": False, "os_connected": False, "dev": dev}
                seen_records[ad] = rec
            elif dev is not None:
                rec["dev"] = dev

            adv_nm = (getattr(adv, "local_name", None) or "").strip() if adv is not None else ""
            dev_nm = (getattr(dev, "name", None) or "").strip()
            for cand_nm in (adv_nm, dev_nm):
                if cand_nm and cand_nm.upper().replace("-", ":") != ad and "?" not in cand_nm:
                    if not rec["name"] or len(cand_nm) > len(rec["name"]):
                        rec["name"] = cand_nm

            rssi_v = getattr(adv, "rssi", None) if adv is not None else None
            if isinstance(rssi_v, (int, float)) and -125 < rssi_v < 0:
                rec["rssi"] = int(rssi_v) if rec["rssi"] is None else max(rec["rssi"], int(rssi_v))

            mfg_keys = set((getattr(adv, "manufacturer_data", None) or {}).keys()) if adv is not None else set()
            if (rec["name"] and _IGNORE_BLE_NAME_RE.search(rec["name"])) or (mfg_keys & _NON_MESH_MFG_IDS):
                if ad not in trusted_macs:
                    rec["ignored"] = True
                    rec["is_mesh"] = False
                    _DISCOVERED_BLE_CACHE.pop(ad, None)
                    return

            uuids = {str(u).lower() for u in (getattr(adv, "service_uuids", None) or [])} if adv is not None else set()
            srv_keys = {str(k).lower() for k in (getattr(adv, "service_data", None) or {}).keys()} if adv is not None else set()
            has_dfu = bool((uuids | srv_keys) & _NORDIC_DFU_UUIDS)
            if (
                (_MESH_SERVICE_UUID in uuids)
                or (_MESH_SERVICE_UUID in srv_keys)
                or _is_mesh_ble_name(rec["name"], ad)
                or (ad in trusted_macs)
            ):
                rec["is_mesh"] = True
                _cache_live_ble_device(ad, dev)
                ts_now = time.time()
                best_lbl = rec["name"] or known_map.get(ad) or f"Meshtastic ({ad[-5:]})"
                _DISCOVERED_BLE_CACHE[ad] = {
                    "name": best_lbl,
                    "rssi": rec["rssi"],
                    "seen_ts": ts_now,
                    "os_connected": False,
                }
                if usb_seed is not None:
                    with lock:
                        cur_list = list(usb_seed)
                        for m_ad, m_info in _DISCOVERED_BLE_CACHE.items():
                            if (ts_now - float(m_info.get("seen_ts") or 0)) <= _ROLLING_BLE_TTL:
                                cur_list.append({
                                    "type": "ble",
                                    "name": _best_radio_name(m_ad, known_map.get(m_ad), m_info.get("name"), f"Meshtastic ({m_ad[-5:]})"),
                                    "address": m_ad,
                                    "rssi": m_info.get("rssi"),
                                    "seen_ts": int(m_info.get("seen_ts") or ts_now),
                                    "os_connected": bool(m_info.get("os_connected")),
                                    "live_now": (ts_now - float(m_info.get("seen_ts") or 0)) <= 30.0,
                                })
                        last_scan = cur_list

        async def _run_bleak_scanner(use_adapter=True):
            scan_kw = {"detection_callback": _on_adv, "scanning_mode": "active"}
            if use_adapter and sys.platform.startswith("linux") and BLE_ADAPTER:
                scan_kw["adapter"] = BLE_ADAPTER
            try:
                scanner = orig_scanner(**scan_kw)
            except TypeError:
                scan_kw.pop("scanning_mode", None)
                scanner = orig_scanner(**scan_kw)
            await scanner.start()
            try:
                await asyncio.sleep(eff_timeout)
            finally:
                try:
                    await scanner.stop()
                except Exception:
                    pass

        try:
            if orig_scanner is not None:
                try:
                    await _run_bleak_scanner(use_adapter=True)
                except Exception as ad_err:
                    if sys.platform.startswith("linux") and BLE_ADAPTER:
                        print(f"[{ts()}] [SCAN] BLE adapter '{BLE_ADAPTER}' scan failed ({ad_err}); retrying default adapter...", flush=True)
                        await _run_bleak_scanner(use_adapter=False)
                    else:
                        raise
            else:
                for d in mb.BLEInterface.scan():
                    _on_adv(d, None)

            if _is_linux_ble_platform():
                await _bluez_enrich_and_connected(seen_records, trusted_macs)
            else:
                await _winrt_enrich_and_connected(seen_records, trusted_macs)
        finally:
            await _cleanup_bluez_manager_on_loop()

    try:
        asyncio.set_event_loop(loop)
        loop.run_until_complete(_stream_scan())
        _LAST_SCAN_ERROR = ""
        mesh_hits = [ad for ad, r in seen_records.items() if r["is_mesh"] and not r["ignored"]]
        for _hit_ad in mesh_hits:
            _hit_dev = seen_records[_hit_ad].get("dev")
            if _hit_dev is not None:
                _cache_live_ble_device(_hit_ad, _hit_dev)
        if force or mesh_hits:
            hit_desc = ", ".join(
                f"{seen_records[a]['name'] or known_map.get(a) or a} ({a}{', OS-link' if seen_records[a]['os_connected'] else ''})"
                for a in mesh_hits
            ) or "none in this window"
            print(f"[{ts()}] [SCAN] BLE scan ({eff_timeout:.1f}s, adapter={BLE_ADAPTER or 'default'}): {len(mesh_hits)} Meshtastic node(s) [{hit_desc}] ({len(seen_records)} BLE total)", flush=True)
    except Exception as e:
        _LAST_SCAN_ERROR = str(e) or type(e).__name__
        print(f"[{ts()}] [SCAN] BLE scan failed (adapter={BLE_ADAPTER or 'default'}): {_LAST_SCAN_ERROR}", flush=True)
    finally:
        _BLE_SCAN_ACTIVE.clear()
        if _is_linux_ble_platform() and not getattr(loop, "is_closed", lambda: False)():
            try:
                loop.run_until_complete(_cleanup_bluez_manager_on_loop())
            except Exception:
                pass
        try:
            loop.close()
        except Exception:
            pass
        _ALLOW_BLE_SCAN_UNTIL = max(_ALLOW_BLE_SCAN_UNTIL, _mm_time.time() + 15.0)

    out_map = {}
    for ad, r in seen_records.items():
        if not r["ignored"]:
            out_map[ad] = (r["name"], r["is_mesh"], r["rssi"], r["os_connected"])
    return out_map


def scan_all(timeout=6.0, force=False):
    global last_scan, _LAST_SCAN_ERROR
    _load_rolling_ble_cache()
    try:
        usb_out = [{"type": "usb", "name": f"USB ({p})", "address": p, "live_now": True} for p in findPorts(True)]
    except Exception:
        usb_out = []

    known_items = load_known()
    known_map = {x["address"]: x["name"] for x in known_items if x.get("type") == "ble"}
    cached_ble = {a for a in CACHE.all_addresses() if ":" in str(a)}
    trusted_macs = set(known_map.keys()) | cached_ble

    adv_map = None
    acquired = ble_hw_lock.acquire(timeout=14.0 if force else 2.0)
    if acquired:
        try:
            adv_map = _ble_discover_map(
                timeout=timeout,
                force=force,
                usb_seed=usb_out,
                known_map=known_map,
                trusted_macs=trusted_macs,
            )
        finally:
            ble_hw_lock.release()
    elif force:
        _LAST_SCAN_ERROR = "BLE adapter busy (connect in progress); retry scan shortly"
        print(f"[{ts()}] [SCAN] BLE scan skipped: {_LAST_SCAN_ERROR}", flush=True)

    now = time.time()
    name_updates = []
    if adv_map is not None:
        # Clear stale os_connected=True flags on previously cached radios absent from this fresh scan
        for cached_ad, cached_info in list(_DISCOVERED_BLE_CACHE.items()):
            if cached_ad not in adv_map and isinstance(cached_info, dict) and cached_info.get("os_connected"):
                cached_info["os_connected"] = False
        for ad, tup in adv_map.items():
            nm, is_mesh, rssi_v, os_conn = tup
            if is_mesh or ad in trusted_macs:
                prev_c = _DISCOVERED_BLE_CACHE.get(ad) or {}
                best_nm = _best_radio_name(ad, nm, prev_c.get("name"), known_map.get(ad), f"Meshtastic ({ad[-5:]})")
                _DISCOVERED_BLE_CACHE[ad] = {
                    "name": best_nm,
                    "rssi": rssi_v if rssi_v is not None else prev_c.get("rssi"),
                    "seen_ts": now,
                    "os_connected": bool(os_conn),
                }
                if ad in known_map and nm and known_map[ad] in (ad, "Meshtastic BLE"):
                    name_updates.append({"type": "ble", "name": nm, "address": ad})
        _save_rolling_ble_cache()

    if name_updates:
        save_known(name_updates, overwrite_names=True)

    # Prune entries older than 10 minutes & build unified Available Radios list
    expired = [k for k, v in _DISCOVERED_BLE_CACHE.items() if (now - float(v.get("seen_ts") or 0)) > _ROLLING_BLE_TTL]
    for k in expired:
        _DISCOVERED_BLE_CACHE.pop(k, None)

    out = list(usb_out)
    for ad, info in sorted(
        list(_DISCOVERED_BLE_CACHE.items()),
        key=lambda kv: (-(kv[1].get("rssi") or -99), kv[0]),
    ):
        _cnm = str(info.get("name") or "")
        if (ad not in trusted_macs) and _IGNORE_BLE_NAME_RE.search(_cnm):
            _DISCOVERED_BLE_CACHE.pop(ad, None)
            continue
        seen_t = float(info.get("seen_ts") or 0)
        os_conn = bool(info.get("os_connected"))
        out.append({
            "type": "ble",
            "name": _best_radio_name(ad, known_map.get(ad), info.get("name"), f"Meshtastic ({ad[-5:]})"),
            "address": ad,
            "rssi": info.get("rssi"),
            "seen_ts": int(seen_t),
            "os_connected": os_conn,
            "live_now": os_conn or ((now - seen_t) <= 30.0),
        })

    with lock:
        last_scan = out
    if force and usb_out:
        print(f"[{ts()}] [SCAN] USB scan found {len(usb_out)} serial radio(s): {', '.join(x['address'] for x in usb_out)}", flush=True)
    return out

def _best_lh(now_i, *vals):
    best = None
    for v in vals:
        if v:
            try:
                iv = int(v)
                if 0 < iv <= now_i + 60 and (best is None or iv > best):
                    best = iv
            except Exception:
                pass
    return best

def _load_valid_client_gps():
    if not os.path.exists(CLIENT_GPS_FILE):
        return None
    try:
        with open(CLIENT_GPS_FILE, "r", encoding="utf-8") as f:
            d = json.load(f)
        lat = d.get("lat")
        lon = d.get("lon")
        if lat is None or lon is None:
            return None
        lat_f, lon_f = float(lat), float(lon)
        if not (math.isfinite(lat_f) and math.isfinite(lon_f)):
            return None
        if abs(lat_f) < 0.001 and abs(lon_f) < 0.001:
            return None
        return (round(lat_f, 6), round(lon_f, 6))
    except Exception:
        return None

def _collect_nodes_merged(iface=None, include_without_gps=False):
    now_i = int(time.time())
    merged = {}
    radio_key = active_addr or preferred_addr or "GLOBAL"
    if not include_without_gps and os.path.exists(NODES_OUT):
        try:
            with open(NODES_OUT, "r", encoding="utf-8") as f:
                disk_nodes = json.load(f).get("nodes", [])
            for o in disk_nodes:
                if o.get("id"):
                    o["isLocalActive"] = False
                    merged[o["id"]] = o
        except Exception:
            pass

    def _merge_power_fields(prev_d, num_i, nid_s, dm_batt_raw=None, dm_volt=None, dm_ch=None, dm_air=None, dm_up=None, pm_obj=None, last_h=None, prefer_live=False):
        lpm = POWER_METRICS_LIVE.get(num_i) or {}
        lpm_ts = int(lpm.get("ts") or 0)
        prev_ts = int(prev_d.get("_pwr_ts") or prev_d.get("lastHeard") or 0)
        inc_ts = int(last_h or 0)
        batt_norm, ext_from_b = _normalize_battery(dm_batt_raw)
        volt_inc = round(float(dm_volt), 3) if isinstance(dm_volt, (int, float)) and math.isfinite(dm_volt) and dm_volt > 0.5 else None
        pm_solar, pm_batt_bus, pm_cur = _extract_power_metrics_fields(pm_obj)
        inc_has_pwr = (batt_norm is not None) or (volt_inc is not None) or (pm_solar is not None) or (pm_batt_bus is not None)

        lpm_freshest = lpm_ts > 0 and lpm_ts >= max(prev_ts, inc_ts) - 5
        stale_prev_ext_heal = (
            inc_has_pwr
            and inc_ts >= prev_ts
            and bool(prev_d.get("extPower"))
            and not prev_d.get("solarV")
            and not ext_from_b
            and (volt_inc is None or volt_inc < 4.21)
            and (pm_solar is None or pm_solar < 4.45)
        )
        inc_wins = (
            (prev_d.get("battery") is None and prev_d.get("voltage") is None)
            or (inc_ts > prev_ts)
            or (prefer_live and inc_ts >= prev_ts)
            or stale_prev_ext_heal
        )

        if lpm_freshest:
            batt_out = lpm.get("battery") if lpm.get("battery") is not None else (batt_norm if batt_norm is not None else prev_d.get("battery"))
            volt_out = lpm.get("voltage") if lpm.get("voltage") is not None else (volt_inc if volt_inc is not None else (pm_batt_bus if pm_batt_bus is not None else prev_d.get("voltage")))
            solar_v = pm_solar if pm_solar is not None else lpm.get("solarV")
            cur_ma = pm_cur if pm_cur is not None else lpm.get("currentMa")
            ext_pwr = bool(
                lpm.get("extPower")
                or (ext_from_b and inc_ts >= lpm_ts)
                or (volt_out is not None and volt_out >= 4.21)
                or (solar_v is not None and solar_v >= 4.45)
            )
        elif inc_wins and inc_has_pwr:
            batt_out = batt_norm if batt_norm is not None else (lpm.get("battery") if lpm.get("battery") is not None else prev_d.get("battery"))
            volt_out = volt_inc if volt_inc is not None else (pm_batt_bus if pm_batt_bus is not None else (lpm.get("voltage") if lpm.get("voltage") is not None else prev_d.get("voltage")))
            lpm_solar_fresh = (
                lpm.get("solarV") is not None
                and lpm_ts > 0
                and lpm_ts >= inc_ts - 900
                and bool(lpm.get("extPower"))
            )
            solar_v = pm_solar if pm_solar is not None else (lpm.get("solarV") if lpm_solar_fresh else None)
            cur_ma = pm_cur if pm_cur is not None else (lpm.get("currentMa") if lpm_ts >= inc_ts - 900 else None)
            ext_pwr = bool(
                ext_from_b
                or (lpm_solar_fresh and solar_v is not None and solar_v >= 4.45)
                or (lpm_ts >= inc_ts - 5 and lpm.get("extPower"))
                or (volt_out is not None and volt_out >= 4.21)
                or (solar_v is not None and solar_v >= 4.45)
            )
        else:
            batt_out = prev_d.get("battery") if prev_d.get("battery") is not None else (lpm.get("battery") if lpm.get("battery") is not None else batt_norm)
            volt_out = prev_d.get("voltage") if prev_d.get("voltage") is not None else (lpm.get("voltage") if lpm.get("voltage") is not None else (volt_inc if volt_inc is not None else pm_batt_bus))
            solar_v = prev_d.get("solarV") if prev_d.get("solarV") is not None else (pm_solar if pm_solar is not None else lpm.get("solarV"))
            cur_ma = prev_d.get("currentMa") if prev_d.get("currentMa") is not None else (pm_cur if pm_cur is not None else lpm.get("currentMa"))
            ext_pwr = bool(
                prev_d.get("extPower")
                or (volt_out is not None and volt_out >= 4.21)
                or (solar_v is not None and solar_v >= 4.45)
            )

        ch_inc = round(float(dm_ch), 1) if isinstance(dm_ch, (int, float)) and math.isfinite(dm_ch) else None
        ch_u = (
            lpm.get("channelUtilization")
            if (lpm_freshest and lpm.get("channelUtilization") is not None)
            else (prev_d.get("channelUtilization") if (not inc_wins and prev_d.get("channelUtilization") is not None) else (ch_inc if ch_inc is not None else (lpm.get("channelUtilization") if lpm.get("channelUtilization") is not None else prev_d.get("channelUtilization"))))
        )
        air_inc = round(float(dm_air), 2) if isinstance(dm_air, (int, float)) and math.isfinite(dm_air) else None
        air_u = (
            lpm.get("airUtilTx")
            if (lpm_freshest and lpm.get("airUtilTx") is not None)
            else (prev_d.get("airUtilTx") if (not inc_wins and prev_d.get("airUtilTx") is not None) else (air_inc if air_inc is not None else (lpm.get("airUtilTx") if lpm.get("airUtilTx") is not None else prev_d.get("airUtilTx"))))
        )
        up_s = int(dm_up) if isinstance(dm_up, (int, float)) and dm_up >= 0 else (
            lpm.get("uptimeSeconds") if lpm.get("uptimeSeconds") is not None else prev_d.get("uptimeSeconds")
        )

        return {
            "_pwr_ts": max(prev_ts, inc_ts, lpm_ts),
            "battery": batt_out,
            "voltage": volt_out,
            "channelUtilization": ch_u,
            "chUtil": ch_u,
            "airUtilTx": air_u,
            "uptimeSeconds": up_s,
            "currentMa": cur_ma,
            "solarV": solar_v,
            "extPower": ext_pwr,
            "powerHistory": prev_d.get("powerHistory"),
        }

    try:
        with CACHE._lock:
            cache_snap = list(CACHE.data.values())
        for entry in cache_snap:
            for num_s, b64 in (entry.get("nodes") or {}).items():
                try:
                    fr = mesh_pb2.FromRadio()
                    fr.ParseFromString(base64.b64decode(b64))
                    ni = fr.node_info
                    pos = ni.position
                    has_pos = bool(pos.latitude_i or pos.longitude_i)
                    lat, lon = (pos.latitude_i * 1e-7, pos.longitude_i * 1e-7) if has_pos else (None, None)
                    if has_pos and lat == 0.0 and lon == 0.0:
                        has_pos = False
                        lat, lon = None, None
                    if not has_pos and not include_without_gps:
                        continue
                    num_i = int(ni.num)
                    nid = ni.user.id or f"!{num_i:08x}"
                    prev = merged.get(nid, {})
                    pmeta = LIVE_PACKET_META.get(num_i, {})
                    lh = _best_lh(now_i, prev.get("lastHeard"), ni.last_heard, pmeta.get("ts"))
                    h_away = pmeta.get("hops") if pmeta.get("hops") is not None else (int(ni.hops_away) if _proto_has_field(ni, "hops_away") else prev.get("hopsAway"))
                    alt_v = int(pos.altitude) if (_proto_has_field(pos, "altitude") and (has_pos or pos.altitude != 0)) else prev.get("alt")
                    snr_v = pmeta.get("snr") if pmeta.get("snr") is not None else (round(float(ni.snr), 2) if ni.snr else prev.get("snr"))
                    rssi_v = pmeta.get("rssi") if pmeta.get("rssi") is not None else prev.get("rssi")
                    sname = (ni.user.short_name or prev.get("shortName") or nid[-4:]).strip()
                    has_usr = ni.HasField("user")
                    pub_k = _normalize_public_key(getattr(ni.user, "public_key", b"")) if has_usr else None
                    if not pub_k:
                        pub_k = prev.get("publicKey")
                    sv_raw = getattr(pos, "sats_in_view", 0) or 0
                    sats_v = int(sv_raw) if sv_raw > 0 else prev.get("satsInView")
                    pb_raw = getattr(pos, "precision_bits", 0) or 0
                    prec_v = int(pb_raw) if pb_raw > 0 else prev.get("precisionBits")
                    is_lic = bool((bool(getattr(ni.user, "is_licensed", False)) if has_usr else False) or prev.get("isLicensed"))
                    is_unmsg = bool((bool(getattr(ni.user, "is_unmessagable", False)) if has_usr else False) or prev.get("isUnmessagable"))
                    is_fav = bool(getattr(ni, "is_favorite", False) or prev.get("isFavorite"))
                    via_mqtt = bool(getattr(ni, "via_mqtt", False) or prev.get("viaMqtt"))
                    is_ign = bool(getattr(ni, "is_ignored", False) or prev.get("isIgnored"))
                    is_kmv = bool(getattr(ni, "is_key_manually_verified", False) or prev.get("isKeyManuallyVerified"))
                    env_v = _merge_env_metrics(prev.get("environmentMetrics"), None, ENV_METRICS_LIVE.get(num_i))
                    dm_obj = ni.device_metrics if ni.HasField("device_metrics") else None
                    dm_batt = int(dm_obj.battery_level) if (dm_obj is not None and dm_obj.HasField("battery_level")) else None
                    dm_volt = float(dm_obj.voltage) if (dm_obj is not None and dm_obj.HasField("voltage")) else None
                    dm_ch = float(dm_obj.channel_utilization) if (dm_obj is not None and dm_obj.HasField("channel_utilization")) else None
                    dm_air = float(dm_obj.air_util_tx) if (dm_obj is not None and dm_obj.HasField("air_util_tx")) else None
                    dm_up = int(dm_obj.uptime_seconds) if (dm_obj is not None and dm_obj.HasField("uptime_seconds")) else None
                    pwr_lh_c = _best_lh(now_i, ni.last_heard)
                    pwr_fields = _merge_power_fields(prev, num_i, nid, dm_batt, dm_volt, dm_ch, dm_air, dm_up, None, pwr_lh_c or 0)
                    node_rec = {
                        "id": nid,
                        "num": num_i,
                        "name": ni.user.long_name or sname or prev.get("name") or nid,
                        "shortName": sname,
                        "lat": round(lat, 6) if has_pos else prev.get("lat"),
                        "lon": round(lon, 6) if has_pos else prev.get("lon"),
                        "alt": alt_v,
                        "snr": snr_v,
                        "rssi": rssi_v,
                        "lastHeard": lh,
                        "hopsAway": h_away,
                        "relayNode": pmeta.get("relay") or prev.get("relayNode"),
                        "role": decode_role_name(ni.user.role) if has_usr else (prev.get("role") or "CLIENT"),
                        "hwModel": decode_hw_name(ni.user.hw_model) or prev.get("hwModel"),
                        "publicKey": pub_k,
                        "isLicensed": is_lic,
                        "isUnmessagable": is_unmsg,
                        "satsInView": sats_v,
                        "precisionBits": prec_v,
                        "isFavorite": is_fav,
                        "viaMqtt": via_mqtt,
                        "isIgnored": is_ign,
                        "isKeyManuallyVerified": is_kmv,
                        "environmentMetrics": env_v,
                        "isLocalActive": False,
                        "source": "Meshtastic",
                    }
                    node_rec.update(pwr_fields)
                    merged[nid] = node_rec
                except Exception:
                    pass
    except Exception:
        pass

    my_num = (iface.getMyNodeInfo() or {}).get("num") if (iface is not None and hasattr(iface, "getMyNodeInfo")) else None
    local_dev_role = None
    try:
        lc = getattr(getattr(iface, "localNode", None), "localConfig", None) if iface is not None else None
        if lc and hasattr(lc, "device"):
            local_dev_role = decode_role_name(lc.device.role)
    except Exception:
        pass

    gps = {"updated": now_i, "nodeNum": my_num, "hasFix": False, "lat": None, "lon": None, "alt": None, "satsInView": None, "fixQuality": None}

    with lock:
        if iface is not None:
            peer_ifaces = [s["iface"] for s in sessions.values() if s["iface"] is not iface]
            live_ifaces = peer_ifaces + [iface]
        else:
            live_ifaces = [s["iface"] for s in sessions.values()]
    seen_nums = set()
    live = 0
    for lif in live_ifaces:
        is_primary = (lif is iface)
        lif_my = (lif.getMyNodeInfo() or {}).get("num") if hasattr(lif, "getMyNodeInfo") else None
        if my_num is None and lif_my is not None:
            my_num = lif_my
        lif_role = None
        try:
            llc = getattr(getattr(lif, "localNode", None), "localConfig", None)
            if llc and hasattr(llc, "device"):
                lif_role = decode_role_name(llc.device.role)
        except Exception:
            pass
        for num_k, n in list((getattr(lif, "nodesByNum", None) or {}).items()):
            pos, u, dev = n.get("position") or {}, n.get("user") or {}, n.get("deviceMetrics") or {}
            pm_dict = n.get("powerMetrics") or {}
            env_dict = n.get("environmentMetrics") or n.get("environment_metrics") or {}
            num = n.get("num") or num_k
            seen_nums.add(num)
            lat = pos.get("latitude") if pos.get("latitude") is not None else (pos["latitudeI"] * 1e-7 if pos.get("latitudeI") is not None else None)
            lon = pos.get("longitude") if pos.get("longitude") is not None else (pos["longitudeI"] * 1e-7 if pos.get("longitudeI") is not None else None)
            sats = pos.get("satsInView")
            ok = isinstance(lat, (int, float)) and isinstance(lon, (int, float)) and math.isfinite(lat) and math.isfinite(lon) and not (lat == 0.0 and lon == 0.0)
            if is_primary and num == my_num:
                gps.update({"name": u.get("longName") or u.get("shortName") or "Local Node", "shortName": u.get("shortName"), "hasFix": bool(ok and (sats is None or sats > 0)), "lat": lat if ok else None, "lon": lon if ok else None, "alt": pos.get("altitude"), "satsInView": sats, "fixQuality": pos.get("fixQuality")})
            nid = u.get("id") or (f"!{num:08x}" if isinstance(num, int) else "")
            if not ok and nid in merged and merged[nid].get("lat") is not None and merged[nid].get("lon") is not None:
                lat, lon, ok = merged[nid]["lat"], merged[nid]["lon"], True
            if nid and (ok or include_without_gps):
                if ok and is_primary:
                    live += 1
                prev = merged.get(nid, {})
                num_i = int(num) if isinstance(num, int) else (prev.get("num") or 0)
                pmeta = LIVE_PACKET_META.get(num_i, {}) if num_i else {}
                raw_hops = n.get("hopsAway")
                if num == my_num and (is_primary or iface is None):
                    hops_val = 0
                elif pmeta.get("hops") is not None and pmeta.get("ts", 0) >= (n.get("lastHeard") or 0):
                    hops_val = int(pmeta["hops"])
                elif raw_hops is not None:
                    hops_val = int(raw_hops)
                else:
                    hops_val = prev.get("hopsAway")

                pwr_lh = _best_lh(now_i, n.get("lastHeard"))
                lh = now_i if (num == lif_my) else _best_lh(now_i, prev.get("lastHeard"), n.get("lastHeard"), pmeta.get("ts"))
                snr_v = pmeta.get("snr") if pmeta.get("snr") is not None else (round(float(n["snr"]), 2) if n.get("snr") is not None else prev.get("snr"))
                raw_n_rssi = n.get("rssi")
                if pmeta.get("rssi") is not None:
                    rssi_v = pmeta.get("rssi")
                elif raw_n_rssi is not None and not isinstance(raw_n_rssi, bool) and int(raw_n_rssi) != 0:
                    rssi_v = int(raw_n_rssi)
                else:
                    rssi_v = prev.get("rssi")
                role_str = (lif_role if (num == lif_my and lif_role) else None) or (decode_role_name(u.get("role")) if u.get("role") is not None else prev.get("role")) or "CLIENT"
                sname = (u.get("shortName") or prev.get("shortName") or nid[-4:]).strip()
                pub_k = _normalize_public_key(u.get("publicKey")) or prev.get("publicKey")
                sats_v = int(sats) if (isinstance(sats, (int, float)) and not isinstance(sats, bool) and int(sats) > 0) else prev.get("satsInView")
                pb_raw = pos.get("precisionBits")
                prec_v = int(pb_raw) if (isinstance(pb_raw, (int, float)) and not isinstance(pb_raw, bool) and int(pb_raw) > 0) else prev.get("precisionBits")
                if is_primary:
                    is_fav = bool(n["isFavorite"]) if "isFavorite" in n else bool(prev.get("isFavorite"))
                    is_ign = bool(n["isIgnored"]) if "isIgnored" in n else bool(prev.get("isIgnored"))
                    via_mqtt = bool(n["viaMqtt"]) if "viaMqtt" in n else bool(prev.get("viaMqtt"))
                    is_kmv = bool(n["isKeyManuallyVerified"]) if "isKeyManuallyVerified" in n else bool(prev.get("isKeyManuallyVerified"))
                    is_lic = bool(u["isLicensed"]) if "isLicensed" in u else bool(prev.get("isLicensed"))
                    is_unmsg = bool(u["isUnmessagable"]) if "isUnmessagable" in u else bool(prev.get("isUnmessagable"))
                else:
                    is_fav = bool(n.get("isFavorite") or prev.get("isFavorite"))
                    is_ign = bool(n.get("isIgnored") or prev.get("isIgnored"))
                    via_mqtt = bool(n.get("viaMqtt") or prev.get("viaMqtt"))
                    is_kmv = bool(n.get("isKeyManuallyVerified") or prev.get("isKeyManuallyVerified"))
                    is_lic = bool(u.get("isLicensed") or prev.get("isLicensed"))
                    is_unmsg = bool(u.get("isUnmessagable") or prev.get("isUnmessagable"))
                env_v = _merge_env_metrics(prev.get("environmentMetrics"), env_dict, ENV_METRICS_LIVE.get(num_i))
                pwr_fields = _merge_power_fields(
                    prev,
                    num_i,
                    nid,
                    dev.get("batteryLevel"),
                    dev.get("voltage"),
                    dev.get("channelUtilization"),
                    dev.get("airUtilTx"),
                    dev.get("uptimeSeconds"),
                    pm_dict,
                    pwr_lh if pwr_lh is not None else 0,
                    prefer_live=is_primary,
                )
                node_rec = {
                    "id": nid,
                    "num": int(num) if isinstance(num, int) else prev.get("num"),
                    "name": u.get("longName") or sname or prev.get("name") or "Meshtastic Node",
                    "shortName": sname,
                    "lat": round(float(lat), 6) if ok else prev.get("lat"),
                    "lon": round(float(lon), 6) if ok else prev.get("lon"),
                    "alt": pos.get("altitude") if pos.get("altitude") is not None else prev.get("alt"),
                    "snr": snr_v,
                    "rssi": rssi_v,
                    "lastHeard": lh,
                    "hopsAway": hops_val,
                    "relayNode": pmeta.get("relay") or n.get("relayNode") or prev.get("relayNode"),
                    "role": role_str,
                    "hwModel": decode_hw_name(u.get("hwModel")) or prev.get("hwModel"),
                    "publicKey": pub_k,
                    "isLicensed": is_lic,
                    "isUnmessagable": is_unmsg,
                    "satsInView": sats_v,
                    "precisionBits": prec_v,
                    "isFavorite": is_fav,
                    "viaMqtt": via_mqtt,
                    "isIgnored": is_ign,
                    "isKeyManuallyVerified": is_kmv,
                    "environmentMetrics": env_v,
                    "isLocalActive": bool(my_num and num == my_num),
                    "source": "Meshtastic",
                }
                node_rec.update(pwr_fields)
                merged[nid] = node_rec

    act_id = f"!{my_num:08x}" if isinstance(my_num, int) else None
    if act_id and act_id not in merged:
        cgps = _load_valid_client_gps()
        if cgps or include_without_gps:
            fb_lat, fb_lon = cgps if cgps else (None, None)
            sname_fb = (gps.get("shortName") or act_id[-4:]).strip()
            my_num_i = int(my_num)
            my_pmeta = LIVE_PACKET_META.get(my_num_i, {})
            merged[act_id] = {
                "id": act_id,
                "num": my_num_i,
                "name": gps.get("name") or sname_fb or act_id,
                "shortName": sname_fb,
                "lat": fb_lat,
                "lon": fb_lon,
                "alt": None,
                "satsInView": gps.get("satsInView"),
                "precisionBits": None,
                "battery": None,
                "voltage": None,
                "channelUtilization": None,
                "chUtil": None,
                "airUtilTx": None,
                "uptimeSeconds": None,
                "currentMa": None,
                "solarV": None,
                "extPower": False,
                "powerHistory": _get_power_history_for_node(radio_key, act_id) or None,
                "environmentMetrics": _merge_env_metrics(None, None, ENV_METRICS_LIVE.get(my_num_i)),
                "snr": my_pmeta.get("snr"),
                "rssi": my_pmeta.get("rssi"),
                "lastHeard": now_i,
                "hopsAway": 0,
                "relayNode": None,
                "role": local_dev_role or "CLIENT",
                "hwModel": None,
                "publicKey": None,
                "isLicensed": False,
                "isUnmessagable": False,
                "isFavorite": False,
                "viaMqtt": False,
                "isIgnored": False,
                "isKeyManuallyVerified": False,
                "isLocalActive": True,
                "gpsFallback": bool(cgps),
                "source": "DeviceGPS" if cgps else "Meshtastic",
            }
            if cgps and (gps.get("lat") is None or gps.get("lon") is None):
                gps["lat"] = fb_lat
                gps["lon"] = fb_lon
                gps["approxFallback"] = True
    if act_id and act_id in merged:
        merged[act_id]["isLocalActive"] = True
        merged[act_id]["hopsAway"] = 0
        merged[act_id]["lastHeard"] = now_i
        if local_dev_role:
            merged[act_id]["role"] = local_dev_role

    for nid_s, rec in merged.items():
        pwr_ts = rec.pop("_pwr_ts", None) or rec.get("lastHeard") or now_i
        if rec.get("battery") is not None or rec.get("voltage") is not None:
            _record_power_sample(
                radio_key,
                nid_s,
                pwr_ts,
                pct=rec.get("battery"),
                v=rec.get("voltage"),
                ch_util=rec.get("chUtil"),
                air_util=rec.get("airUtilTx"),
                current_ma=rec.get("currentMa"),
                solar_v=rec.get("solarV"),
                ext_power=rec.get("extPower"),
            )
        phist = _get_power_history_for_node(radio_key, nid_s)
        if phist:
            rec["powerHistory"] = phist

    _flush_power_history(force=False)
    return merged, gps, my_num, act_id, seen_nums, live, now_i

def dump_maps(iface):
    merged, gps, my_num, act_id, seen_nums, live, now_i = _collect_nodes_merged(iface, include_without_gps=False)
    out = list(merged.values())
    live_2h = sum(1 for x in out if x.get("isLocalActive") or (x.get("lastHeard") and (now_i - x["lastHeard"]) <= 7200))
    payload_obj = {"updated": now_i, "activeNodeNum": my_num, "activeNodeId": act_id, "live2hCount": live_2h, "nodes": out}
    if out:
        write_json(NODES_OUT, payload_obj)
    write_json(GPS_OUT, gps)
    _flush_power_history(force=True)
    with lock:
        _LATEST_MAP_STATE.update(payload_obj, localGps=gps)
        st["stats"] = {"radioDb": len(seen_nums), "liveGps": live, "mapTotal": len(out), "live2h": live_2h, "localSats": gps["satsInView"]}
    print(f"[{time.strftime('%H:%M:%S')}] Radio DB={len(seen_nums)} | Live(2h)={live_2h}/{len(out)} | Local sats={gps['satsInView']}", flush=True)

def build_all_nodes_payload():
    with lock:
        act_s = sessions.get(active_addr)
        iface = act_s["iface"] if (act_s and _iface_alive(act_s["iface"])) else None
    merged, _, my_num, act_id, _, _, now_i = _collect_nodes_merged(iface, include_without_gps=True)
    nodes_out = list(merged.values())
    nodes_out.sort(key=lambda x: (0 if x.get("isLocalActive") else 1, -(x.get("lastHeard") or 0)))
    return {
        "ok": True,
        "updated": now_i,
        "activeNodeNum": my_num,
        "activeNodeId": act_id,
        "count": len(nodes_out),
        "nodes": nodes_out,
    }

_BLE_AUTH_ERR_TOKENS = (
    "insufficient authentication",
    "insufficient encryption",
    "not paired",
    "notpermitted",
    "not permitted",
    "notauthorized",
    "not authorized",
    "authenticationfailed",
    "authentication failed",
)


def _is_ble_auth_error(err) -> bool:
    err_low = str(err or "").lower()
    return any(tok in err_low for tok in _BLE_AUTH_ERR_TOKENS)


def _format_ble_error(err, label="", addr="") -> str:
    if err is None:
        return "Unknown BLE error"
    msg = str(err).strip()
    if msg:
        return msg
    ename = type(err).__name__
    if isinstance(err, (TimeoutError, concurrent.futures.TimeoutError, asyncio.TimeoutError)):
        target = f" for {label}" if label else (f" for {addr}" if addr else "")
        return f"BLE GATT timed out{target} (weak signal, asleep, or held by another host/phone)"
    return ename


def _build_connect_error_hint(label, addr, err_txt) -> str:
    nm = label or addr or "radio"
    low = str(err_txt or "").lower()
    if "not found" in low or "timed out" in low or "timeout" in low or "unreachable" in low:
        return f"Could not reach {nm} ({addr}) — off-air, weak signal, or held by another host/phone"
    clean_err = str(err_txt or "connection error").replace("Opening", "Starting").replace("opening", "starting")
    return f"Connect failed for {nm} ({addr}): {clean_err}"


class CleanBLE(mb.BLEInterface):
    _gatt_io_lock = threading.Lock()
    _CONNECT_TIMEOUT_SEC = 10.0

    def __init__(self, address, label=None, epoch_snap=0, allow_scan=True, *args, **kwargs):
        self._aborted_by_user = False
        self._closing = False
        self._gatt_ready = threading.Event()
        self._wake_rx = threading.Event()
        now = time.time()
        self._last_rx = now
        self._last_cfg_rx = now
        self._rx_count = 0
        self._fast_until = 0.0
        self._history_sync_until = 0.0
        self._intercept_nodeless = False
        self._hydrated = False
        self._bg_sync_active = False
        self._last_bg_nodedb = 0.0
        self._addr = norm_addr(address, "ble")
        self._label = label or self._addr
        self._epoch = epoch_snap
        self._allow_scan = allow_scan
        self._use_fast_cache = CACHE.has_warm_nodes(self._addr)
        try:
            super().__init__(self._addr, *args, **kwargs)
        except BaseException:
            self._closing = True
            self._want_receive = False
            ht = getattr(self, "heartbeatTimer", None)
            if ht is not None:
                try: ht.cancel()
                except Exception: pass
                self.heartbeatTimer = None
            self._gatt_ready.set()
            self._wake_rx.set()
            _dispose_ble_client(getattr(self, "client", None))
            raise

    def request_background_nodedb(self, force=False):
        now = time.time()
        if getattr(self, "_closing", False):
            return False
        if getattr(self, "_bg_sync_active", False):
            if (now - getattr(self, "_last_bg_nodedb", 0.0)) > 75.0:
                self._bg_sync_active = False
            else:
                return False
        if not force and (now - _LAST_NODEDB_SYNC.get(self._addr, 0.0)) < 2700.0:
            return False
        if not (getattr(self, "isConnected", None) and self.isConnected.is_set()):
            return False
        with lock:
            if syncing.get("addr"):
                return False
        try:
            self._bg_sync_active = True
            self._last_bg_nodedb = now
            _LAST_NODEDB_SYNC[self._addr] = now
            self._fast_until = now + 70.0
            tr = mesh_pb2.ToRadio()
            tr.want_config_id = BG_NODEDB_CONFIG_ID
            print(f"[{ts()}] [CACHE] Pulling fresh NodeDB (lastHeard/hops) in background from {self._label}...", flush=True)
            self._sendToRadio(tr)
            return True
        except Exception as e:
            self._bg_sync_active = False
            print(f"[{ts()}] [CACHE] Background NodeDB request skipped: {e}", flush=True)
            return False

    def _cancelled(self):
        return getattr(self, "_aborted_by_user", False) or (cancel_epoch != self._epoch) or (mode == "disconnected")

    def _startConfig(self):
        if self._use_fast_cache:
            self._intercept_nodeless = True
            self._hydrated = False
            try:
                return super()._startConfig()
            finally:
                self._intercept_nodeless = False
        return super()._startConfig()

    def _sendToRadio(self, toRadio):
        if getattr(self, "_closing", False):
            return
        if getattr(self, "_intercept_nodeless", False) and getattr(toRadio, "want_config_id", 0):
            self._intercept_nodeless = False
            self.configId = NODELESS_CONFIG_ID
            toRadio.want_config_id = NODELESS_CONFIG_ID
            print(f"[{ts()}] [CACHE] Requesting fast delta config (id={NODELESS_CONFIG_ID}) from {self._label}...", flush=True)
        return super()._sendToRadio(toRadio)

    def _sendToRadioImpl(self, toRadio):
        if getattr(self, "_closing", False):
            return
        c = getattr(self, "client", None)
        bc = getattr(c, "bleak_client", None) if c else None
        if c is None or (bc is not None and not bc.is_connected):
            self._on_ble_disconnect()
            return
        b = toRadio.SerializeToString()
        if not b:
            return
        try:
            with CleanBLE._gatt_io_lock:
                c.write_gatt_char(mb.TORADIO_UUID, b, response=True)
            self._wake_rx.set()
        except Exception as e:
            if not getattr(self, "_closing", False):
                if _is_ble_auth_error(e):
                    try:
                        import ble_pin_pair as _bpp_af
                        _bpp_af.mark_auth_failed(self._addr)
                    except Exception:
                        pass
                print(f"[{ts()}] [BLE] Write dropped on {self._label}: {e}", flush=True)
                self._on_ble_disconnect()

    def _on_ble_disconnect(self, *_):
        if getattr(self, "_closing", False):
            return
        self._closing = True
        ht = getattr(self, "heartbeatTimer", None)
        if ht is not None:
            try: ht.cancel()
            except Exception: pass
            self.heartbeatTimer = None
        print(f"[{ts()}] [BLE] Disconnected from {self._label} ({self._addr})", flush=True)
        self._gatt_ready.set()
        self._wake_rx.set()
        if getattr(self, "isConnected", None):
            self.isConnected.clear()
        def _evict():
            popped = None
            with lock:
                prev_act = active_addr
                if self._addr in sessions and sessions[self._addr]["iface"] is self:
                    popped = sessions.pop(self._addr, None)
                _refresh_status_locked()
                if active_addr and active_addr != prev_act and active_addr in sessions:
                    print(f"[{ts()}] [SWITCH] Auto-promoted standby radio: {sessions[active_addr]['info']['name']} ({active_addr})", flush=True)
            if popped:
                safe_close_iface(popped["iface"])
            manager_wake.set()
        threading.Thread(target=_evict, daemon=True).start()

    def _receiveFromRadioImpl(self):
        while not getattr(self, "_closing", False):
            if self._gatt_ready.wait(0.1):
                break
        empty_streak = 0
        while not getattr(self, "_closing", False) and getattr(self, "_want_receive", True):
            c = getattr(self, "client", None)
            if c is None:
                time.sleep(0.1)
                continue
            bc = getattr(c, "bleak_client", None)
            if bc is not None and not bc.is_connected:
                self._on_ble_disconnect()
                break

            if "_BLE_SCAN_ACTIVE" in globals() and _BLE_SCAN_ACTIVE.is_set():
                time.sleep(0.3)
                continue
            connected = bool(getattr(self, "isConnected", None) and self.isConnected.is_set())
            # Yield BLE airtime completely while a peer radio is syncing unless this radio explicitly notified FROMNUM
            if connected:
                with lock:
                    peer_syncing = bool(syncing["addr"] and syncing["addr"] != self._addr)
                if peer_syncing and not getattr(self, "should_read", False) and not self._wake_rx.is_set():
                    time.sleep(0.5)
                    continue

            try:
                with CleanBLE._gatt_io_lock:
                    raw = c.read_gatt_char(mb.FROMRADIO_UUID)
                b = bytes(raw) if raw else b""
            except Exception:
                if getattr(self, "_closing", False) or not getattr(self, "_want_receive", True):
                    break
                time.sleep(0.5)
                continue

            if b:
                empty_streak = 0
                self._last_rx = time.time()
                try:
                    self._handleFromRadio(b)
                except Exception as e:
                    print(f"[{ts()}] [BLE] Packet parse warning ({self._label}): {e}", flush=True)
                continue

            empty_streak += 1
            fast = (not connected) or (time.time() < getattr(self, "_fast_until", 0.0))
            target_sleep = (0.08 if empty_streak < 12 else 0.22) if fast else (0.35 if empty_streak < 2 else 8.0)
            slept = 0.0
            while slept < target_sleep and not getattr(self, "_closing", False):
                if getattr(self, "should_read", False):
                    self.should_read = False
                    break
                step = min(0.15, target_sleep - slept)
                if self._wake_rx.wait(step):
                    self._wake_rx.clear()
                    break
                slept += step

    def _handleFromRadio(self, b):
        now = time.time()
        self._last_rx = now
        self._rx_count += 1
        raw_bytes = bytes(b)
        fr, is_new_msg = CACHE.ingest(self._addr, raw_bytes)
        self._last_ingest_added_msg = is_new_msg
        variant = fr.WhichOneof("payload_variant") if fr is not None else ""
        if variant and variant != "packet":
            self._last_cfg_rx = now

        connected = bool(getattr(self, "isConnected", None) and self.isConnected.is_set())
        if not connected:
            if variant == "config_complete_id" and self._use_fast_cache and not self._hydrated:
                self._hydrated = True
                existing = set((getattr(self, "nodesByNum", None) or {}).keys())
                restored = CACHE.hydrate_missing_nodes(
                    self._addr, existing, lambda raw: mb.BLEInterface._handleFromRadio(self, raw)
                )
                print(f"[{ts()}] [CACHE] Hydrated {restored} cached nodes for {self._label}", flush=True)
            with lock:
                if syncing["addr"] == self._addr:
                    syncing["packets"] = self._rx_count
                    _refresh_status_locked()
            if self._rx_count % 20 == 0:
                print(f"[{ts()}] [BLE] Syncing {self._label}... ({self._rx_count} packets)", flush=True)
        else:
            if getattr(self, "_bg_sync_active", False) and variant != "packet":
                if variant == "config_complete_id" and fr is not None and fr.config_complete_id == BG_NODEDB_CONFIG_ID:
                    self._bg_sync_active = False
                    hist_until = float(getattr(self, "_history_sync_until", 0.0) or 0.0)
                    if now < hist_until:
                        self._fast_until = hist_until
                    else:
                        self._fast_until = 0.0
                    CACHE.flush_disk()
                    manager_wake.set()
                    print(f"[{ts()}] [CACHE] Fresh NodeDB sync complete for {self._label} ({len(getattr(self, 'nodesByNum', None) or {})} nodes)", flush=True)
                    return
                if variant == "node_info":
                    return super()._handleFromRadio(b)
                return
        if (
            is_new_msg
            and variant == "packet"
            and fr is not None
            and fr.packet.HasField("decoded")
            and fr.packet.decoded.portnum == portnums_pb2.PortNum.TEXT_MESSAGE_APP
        ):
            CACHE.flush_disk()
        return super()._handleFromRadio(b)

    def _await_ble_connect(self, client, timeout=13.0):
        if not (hasattr(client, "async_run") and getattr(client, "bleak_client", None) is not None):
            client.connect()
            return
        coro = client.bleak_client.connect()
        try:
            fut = client.async_run(coro)
            coro = None
        finally:
            if coro is not None:
                try:
                    coro.close()
                except Exception:
                    pass
        deadline = time.time() + float(timeout)
        while True:
            if self._cancelled():
                fut.cancel()
                try:
                    fut.result(timeout=0.25)
                except BaseException:
                    pass
                raise InterruptedError("Switched")
            rem = deadline - time.time()
            if rem <= 0.0:
                fut.cancel()
                try:
                    fut.result(timeout=0.25)
                except BaseException:
                    pass
                raise TimeoutError(_format_ble_error(TimeoutError(), self._label, self._addr))
            try:
                fut.result(timeout=min(0.25, rem))
                return
            except (TimeoutError, concurrent.futures.TimeoutError, asyncio.TimeoutError) as te:
                if not fut.done():
                    continue
                raise TimeoutError(_format_ble_error(te, self._label, self._addr)) from te

    def connect(self, address=None):
        if _is_linux_ble_platform() and not _HAS_BLE_ADAPTER:
            raise RuntimeError(_BLE_REASON or "Linux BlueZ D-Bus socket (/var/run/dbus/system_bus_socket) is not mounted in container")
        addr = norm_addr(address or self._addr, "ble")
        last_err = None
        for attempt in (1, 2):
            if self._cancelled():
                raise InterruptedError("Switched")
            _open_ble_window(25.0)
            with lock:
                syncing.update({"addr": addr, "name": self._label, "packets": 0, "phase": "Opening GATT", "cached": self._use_fast_cache})
                _refresh_status_locked()
            cached_dev = _get_cached_live_ble_device(addr) if attempt == 1 else None
            ble_dev_cls = globals().get("_mm_BLEDevice")
            if cached_dev is not None and (ble_dev_cls is None or not isinstance(cached_dev, ble_dev_cls)):
                cached_dev = None
            used_cached_dev = cached_dev is not None
            ble_target = cached_dev if used_cached_dev else addr
            connect_timeout = max(float(self._CONNECT_TIMEOUT_SEC), 18.0) if _is_linux_ble_platform() else float(self._CONNECT_TIMEOUT_SEC)
            client_kw = {
                "disconnected_callback": self._on_ble_disconnect,
                "timeout": connect_timeout,
                "services": [mb.SERVICE_UUID],
            }
            if not _is_linux_ble_platform():
                addr_type = _ble_address_type_for_mac(addr, cached_dev)
                if addr_type:
                    client_kw["winrt"] = {"address_type": addr_type}
            print(f"[{ts()}] [BLE] Opening GATT client for {self._label} ({addr})...", flush=True)
            c = None
            try:
                try:
                    c = mb.BLEClient(ble_target, **client_kw)
                except TypeError:
                    client_kw.pop("winrt", None)
                    try:
                        c = mb.BLEClient(ble_target, **client_kw)
                    except TypeError:
                        client_kw.pop("services", None)
                        c = mb.BLEClient(ble_target, **client_kw)
                if _is_linux_ble_platform() and c is not None and hasattr(c, "close") and not getattr(c, "_mm_bluez_close_wrapped", False):
                    _orig_c_close = c.close
                    def _wrapped_c_close(_orig=_orig_c_close, _cli=c):
                        lp = getattr(_cli, "_eventLoop", None)
                        if lp is not None and not getattr(lp, "is_closed", lambda: True)():
                            coro_bz = None
                            try:
                                coro_bz = _cleanup_bluez_manager_on_loop()
                                fut_bz = asyncio.run_coroutine_threadsafe(coro_bz, lp)
                                coro_bz = None
                                fut_bz.result(timeout=1.5)
                            except Exception:
                                if coro_bz is not None:
                                    try:
                                        coro_bz.close()
                                    except Exception:
                                        pass
                        res = _orig()
                        try:
                            _cli._mm_disposed = True
                        except Exception:
                            pass
                        return res
                    c.close = _wrapped_c_close
                    c._mm_bluez_close_wrapped = True
                with CleanBLE._gatt_io_lock:
                    outer_wait = (
                        float(self._CONNECT_TIMEOUT_SEC) + 3.0
                        if used_cached_dev
                        else (float(self._CONNECT_TIMEOUT_SEC) * 2.0 + 3.0)
                    )
                    self._await_ble_connect(c, timeout=outer_wait)
                self._fast_until = time.time() + 25.0
                self._gatt_ready.set()
                self._wake_rx.set()
                with lock:
                    syncing["phase"] = "Syncing"
                    _refresh_status_locked()
                mode_lbl = "fast cached sync" if self._use_fast_cache else "full initial sync"
                print(f"[{ts()}] [BLE] GATT connected to {self._label} ({mode_lbl})...", flush=True)
                return c
            except InterruptedError:
                _dispose_ble_client(c)
                raise
            except BaseException as e:
                _dispose_ble_client(c)
                _invalidate_live_ble_device(addr)
                if not isinstance(e, Exception):
                    raise
                err_txt = _format_ble_error(e, self._label, addr)
                if isinstance(e, (TimeoutError, concurrent.futures.TimeoutError, asyncio.TimeoutError)) and not str(e).strip():
                    last_err = TimeoutError(err_txt)
                else:
                    last_err = e
                if _is_ble_auth_error(e):
                    try:
                        import ble_pin_pair as _bpp_af
                        _bpp_af.mark_auth_failed(self._addr)
                    except Exception:
                        pass
                    raise last_err
                if self._cancelled():
                    raise InterruptedError("Switched")
                is_not_found = "not found" in err_txt.lower()
                if attempt == 1 and is_not_found and not used_cached_dev:
                    # find_device_by_address already checked OS-connected state + ran a full bounded on-air scan.
                    # Fail fast instead of stacking a redundant 4.5s scan + second scan timeout.
                    raise RuntimeError(f"Radio {self._label} ({addr}) not found on-air (asleep, out of range, or held by another host/phone)") from e
                if attempt == 1:
                    print(f"[{ts()}] [BLE] GATT attempt 1/2 failed for {self._label} ({err_txt}); retrying...", flush=True)
                    wait_end = time.time() + 1.2
                    while time.time() < wait_end:
                        if self._cancelled():
                            raise InterruptedError("Switched")
                        time.sleep(0.2)
        raise last_err

    def _waitConnected(self, timeout=60.0):
        self._gatt_ready.set()
        start_t = time.time()
        self._last_rx = start_t
        self._last_cfg_rx = start_t
        nudged = False
        while True:
            if self._cancelled():
                raise InterruptedError("Switched")
            if self.isConnected.wait(0.4):
                if getattr(self, "failure", None):
                    raise self.failure
                now_wc = time.time()
                self._fast_until = max(float(getattr(self, "_fast_until", 0.0) or 0.0), now_wc + 6.0)
                CACHE.mark_complete(self._addr)
                CACHE.flush_disk()
                return
            c = getattr(self, "client", None)
            bc = getattr(c, "bleak_client", None) if c else None
            if bc is not None and not bc.is_connected:
                raise RuntimeError("BLE disconnected during handshake")
            now = time.time()
            cfg_idle = now - self._last_cfg_rx
            if not nudged and cfg_idle > 18.0:
                nudged = True
                print(f"[{ts()}] [BLE] Config stream quiet ({int(cfg_idle)}s); nudging full config on {self._label}...", flush=True)
                try:
                    self._use_fast_cache = False
                    self._intercept_nodeless = False
                    super()._startConfig()
                    self._last_cfg_rx = now
                except Exception:
                    pass
                continue
            if cfg_idle > 35.0 or (now - start_t) > 300.0:
                raise RuntimeError(f"Handshake stalled after {self._rx_count} packets ({int(cfg_idle)}s without config data)")



def send_traceroute_probe(iface, dest_num, label="radio"):
    my_num = (iface.getMyNodeInfo() or {}).get("num") if hasattr(iface, "getMyNodeInfo") else None
    req_id = 0
    try:
        rd = mesh_pb2.RouteDiscovery()
        if hasattr(iface, "_fast_until"):
            iface._fast_until = time.time() + 45.0
        if hasattr(iface, "_wake_rx"):
            iface._wake_rx.set()
        try:
            pkt = iface.sendData(
                rd,
                destinationId=int(dest_num),
                portNum=portnums_pb2.PortNum.TRACEROUTE_APP,
                wantAck=False,
                wantResponse=True,
                hopLimit=7,
            )
        except TypeError:
            pkt = iface.sendData(
                rd,
                destinationId=int(dest_num),
                portNum=portnums_pb2.PortNum.TRACEROUTE_APP,
                wantAck=False,
                wantResponse=True,
            )
        req_id = int(getattr(pkt, "id", 0) or 0)
        if my_num:
            TRACES.mark_pending(my_num, int(dest_num), req_id=req_id)
        print(f"[{ts()}] [TRACEROUTE] Sent 7-hop probe (id={req_id}) via {label} -> !{int(dest_num):08x}", flush=True)
        return True
    except Exception as e:
        print(f"[{ts()}] [TRACEROUTE] Probe failed -> !{int(dest_num):08x}: {e}", flush=True)
        return False

class AutoTraceRunner:
    COOLDOWN_SEC = 34.0  # Clears Meshtastic firmware 30s TraceRouteModule rate limit

    def __init__(self):
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self.enabled = False
        self.mode = "untraced"  # "untraced" | "all" | "continuous"
        self.live_win = 7200
        self.sweep_epoch = 0
        self.manual_q = collections.deque()  # [(dest_num, dest_label)]
        self.last_tx_ts = 0.0
        self.cur_target = None  # {"num": int, "id": str, "name": str, "originNum": int, "txTs": float}
        self.state = "idle"
        self._started = False

    def start_worker(self):
        with self._lock:
            if self._started:
                return
            self._started = True
        threading.Thread(target=self._loop, daemon=True).start()

    def configure(self, action, mode=None, live_win=None):
        with self._lock:
            if live_win:
                self.live_win = max(900, int(live_win))
            if action == "start":
                self.mode = mode if mode in ("untraced", "all", "continuous") else "untraced"
                self.sweep_epoch = int(time.time())
                self.enabled = True
                self.state = "starting"
                print(f"[{ts()}] [AUTO-TRACE] Started sweep (mode={self.mode}, cutoff={self.live_win // 60}m)", flush=True)
            elif action == "stop":
                self.enabled = False
                self.state = "idle"
                print(f"[{ts()}] [AUTO-TRACE] Stopped by user", flush=True)
        self._wake.set()

    def enqueue_manual(self, dest_num, dest_name=None):
        d_num = int(dest_num)
        d_id = f"!{d_num:08x}"
        with lock:
            sess = sessions.get(active_addr)
            iface = sess["iface"] if sess else None
        my_num = (iface.getMyNodeInfo() or {}).get("num") if (iface and hasattr(iface, "getMyNodeInfo")) else None
        if my_num:
            TRACES.mark_queued(my_num, d_num)
        with self._lock:
            if not any(x[0] == d_num for x in self.manual_q):
                self.manual_q.append((d_num, dest_name or d_id))
        self._wake.set()
        return True

    def _live_candidates(self, my_num):
        now_i = int(time.time())
        with lock:
            nodes = list(_LATEST_MAP_STATE.get("nodes") or [])
        if not nodes and os.path.exists(NODES_OUT):
            try:
                with open(NODES_OUT, "r", encoding="utf-8") as f:
                    nodes = json.load(f).get("nodes", [])
            except Exception:
                nodes = []
        o_id = f"!{int(my_num):08x}"
        origin_node = next((n for n in nodes if n.get("id") == o_id or n.get("num") == my_num), None)
        olat = origin_node["lat"] if origin_node else 43.18
        olon = origin_node["lon"] if origin_node else -77.56

        live = []
        for n in nodes:
            num = n.get("num")
            nid = n.get("id") or (f"!{int(num):08x}" if num else "")
            if not num or int(num) == int(my_num) or n.get("isLocalActive"):
                continue
            lh = n.get("lastHeard") or 0
            if (now_i - lh) > self.live_win:
                continue
            lat, lon = n.get("lat"), n.get("lon")
            if not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)):
                continue
            live.append(n)

        def _sort_key(n):
            hops = n.get("hopsAway")
            hb = int(hops) if isinstance(hops, int) and hops >= 0 else 3
            role_s = str(n.get("role") or "").upper()
            rb = 0 if ("ROUTER" in role_s or "REPEAT" in role_s or "BASE" in role_s) else 1
            dist = math.hypot((n["lat"] - olat) * 111.0, (n["lon"] - olon) * 81.0)
            return (hb, rb, dist)

        live.sort(key=_sort_key)
        return live

    def _pick_next_auto(self, my_num):
        now_i = int(time.time())
        o_id = f"!{int(my_num):08x}"
        live = self._live_candidates(my_num)
        with TRACES._lock:
            tmap = dict(TRACES.traces)
        with self._lock:
            mode = self.mode
            epoch = self.sweep_epoch
            win = self.live_win

        for n in live:
            nid = n.get("id") or f"!{int(n['num']):08x}"
            rec = tmap.get(f"{o_id}->{nid}")
            st_val = (rec or {}).get("status")
            upd = int((rec or {}).get("updated") or 0)
            if st_val == "pending" and TRACES.is_in_flight(my_num, n["num"]):
                continue
            if mode == "all":
                if upd < epoch or st_val not in ("traced", "failed"):
                    return n, len(live)
            elif mode == "continuous":
                if st_val not in ("traced", "failed") or (now_i - upd) >= 1800:
                    return n, len(live)
            else:  # "untraced"
                if st_val not in ("traced", "failed") or (now_i - upd) > win:
                    return n, len(live)
        return None, len(live)

    def status(self):
        TRACES.expire_pending()
        with lock:
            sess = sessions.get(active_addr)
            iface = sess["iface"] if sess else None
        my_num = (iface.getMyNodeInfo() or {}).get("num") if (iface and hasattr(iface, "getMyNodeInfo")) else None
        live = self._live_candidates(my_num) if my_num else []
        o_id = f"!{int(my_num):08x}" if my_num else ""
        traced_ok = 0
        failed_cnt = 0
        done_cnt = 0
        with TRACES._lock:
            tmap = dict(TRACES.traces)
        with self._lock:
            en = self.enabled
            mode = self.mode
            epoch = self.sweep_epoch
            win = self.live_win
            cur = dict(self.cur_target) if self.cur_target else None
            st_lbl = self.state
            q_len = len(self.manual_q)
            last_tx = self.last_tx_ts

        now_f = time.time()
        now_i = int(now_f)
        for n in live:
            nid = n.get("id") or f"!{int(n['num']):08x}"
            rec = tmap.get(f"{o_id}->{nid}")
            if not rec:
                continue
            rst = rec.get("status")
            upd = int(rec.get("updated") or 0)
            if rst == "traced" and (now_i - upd) <= max(win, 7200):
                traced_ok += 1
            elif rst == "failed" and (now_i - upd) <= max(win, 7200):
                failed_cnt += 1
            if mode == "all" and en:
                if rst in ("traced", "failed") and upd >= epoch:
                    done_cnt += 1
            else:
                if rst in ("traced", "failed") and (now_i - upd) <= max(win, 7200):
                    done_cnt += 1

        wait_sec = 0
        if cur and my_num and TRACES.is_in_flight(cur["originNum"], cur["num"]):
            wait_sec = max(0, int(round(TraceStore.TIMEOUT_SEC - (now_f - cur["txTs"]))))
            st_lbl = "probing"
        elif (en or q_len > 0) and (now_f - last_tx) < self.COOLDOWN_SEC:
            wait_sec = max(0, int(round(self.COOLDOWN_SEC - (now_f - last_tx))))
            st_lbl = "cooldown"

        return {
            "enabled": en,
            "mode": mode,
            "state": st_lbl,
            "currentTargetId": cur["id"] if cur else None,
            "currentTargetName": cur["name"] if cur else None,
            "done": done_cnt,
            "total": len(live),
            "tracedOk": traced_ok,
            "failedCount": failed_cnt,
            "queuedManual": q_len,
            "waitSec": wait_sec,
        }

    def _loop(self):
        time.sleep(2.0)
        while True:
            self._wake.clear()
            TRACES.expire_pending()

            with self._lock:
                cur = self.cur_target
                en = self.enabled
                has_manual = len(self.manual_q) > 0

            # 1. If a probe is currently in flight over LoRa, wait until reply/NAK/timeout
            if cur:
                if TRACES.is_in_flight(cur["originNum"], cur["num"]):
                    self._wake.wait(1.0)
                    continue
                with self._lock:
                    self.cur_target = None
                # If this was the final target of an Auto-Trace sweep, mark complete immediately (skip 34s post-sweep cooldown!)
                if en and not has_manual and self.mode != "continuous":
                    with lock:
                        _s_fin = sessions.get(active_addr)
                        _if_fin = _s_fin["iface"] if _s_fin else None
                    _my_fin = (_if_fin.getMyNodeInfo() or {}).get("num") if (_if_fin and hasattr(_if_fin, "getMyNodeInfo")) else None
                    if _my_fin:
                        _nxt_cand, _tot_lv = self._pick_next_auto(_my_fin)
                        if _nxt_cand is None:
                            with self._lock:
                                self.enabled = False
                                self.state = "complete"
                            _st_fin = self.status()
                            print(f"[{ts()}] [AUTO-TRACE] Sweep complete! Reachable={_st_fin['tracedOk']} | No Connection={_st_fin['failedCount']} (of {_tot_lv} live nodes)", flush=True)
                            continue

            if not en and not has_manual:
                with self._lock:
                    if self.state not in ("idle", "complete"):
                        self.state = "idle"
                self._wake.wait(3.0)
                continue

            # 2. Check active radio availability (yield cleanly during background NodeDB pull)
            with lock:
                sess = sessions.get(active_addr)
                iface = sess["iface"] if sess else None
                r_name = sess["info"]["name"] if sess else "radio"
            if not iface or not _iface_alive(iface) or getattr(iface, "_bg_sync_active", False):
                with self._lock:
                    self.state = "waiting_radio"
                self._wake.wait(2.5)
                continue

            my_num = (iface.getMyNodeInfo() or {}).get("num") if hasattr(iface, "getMyNodeInfo") else None
            if not my_num:
                self._wake.wait(2.5)
                continue

            # 3. Enforce Meshtastic 34s firmware TRACEROUTE_APP cooldown BEFORE selecting/transmitting!
            since_tx = time.time() - self.last_tx_ts
            if since_tx < self.COOLDOWN_SEC:
                with self._lock:
                    self.state = "cooldown"
                self._wake.wait(min(1.0, self.COOLDOWN_SEC - since_tx))
                continue

            # 4. Priority 1: Manual click queue; Priority 2: Auto-Trace live sweep
            target_num = None
            target_name = None
            is_auto = False
            total_live = 0
            with self._lock:
                if self.manual_q:
                    target_num, target_name = self.manual_q.popleft()

            if target_num is None and en:
                cand, total_live = self._pick_next_auto(my_num)
                if cand is None:
                    with self._lock:
                        if self.mode == "continuous":
                            self.state = "monitoring"
                        else:
                            self.enabled = False
                            self.state = "complete"
                            st_done = True
                    if self.mode != "continuous":
                        st_snap = self.status()
                        print(f"[{ts()}] [AUTO-TRACE] Sweep complete! Reachable={st_snap['tracedOk']} | No Connection={st_snap['failedCount']} (of {total_live} live nodes)", flush=True)
                    self._wake.wait(10.0 if self.mode == "continuous" else 3.0)
                    continue
                target_num = int(cand["num"])
                target_name = cand.get("shortName") or cand.get("name") or f"!{target_num:08x}"
                is_auto = True

            if target_num is not None:
                t_id = f"!{int(target_num):08x}"
                if is_auto:
                    st_pre = self.status()
                    print(f"[{ts()}] [AUTO-TRACE] ({st_pre['done'] + 1}/{max(total_live, 1)}) Probing {target_name} ({t_id})...", flush=True)
                ok = send_traceroute_probe(iface, int(target_num), r_name)
                now_tx = time.time()
                with self._lock:
                    self.last_tx_ts = now_tx
                    if ok:
                        self.state = "probing"
                        self.cur_target = {"num": int(target_num), "id": t_id, "name": target_name or t_id, "originNum": int(my_num), "txTs": now_tx}
                self._wake.wait(1.0)

AUTO_TRACER = AutoTraceRunner()

def _request_radio_history_detailed(iface, label="radio", window_min=1440, max_msgs=100, channel=0, addr=""):
    """Requests offline chat history via sendData (non-zero packet ID) from discovered unicast S&F servers only (never broadcast ^all)."""
    out = {"ok": False, "packetIds": [], "targets": [], "sfServers": []}
    try:
        my_num = (iface.getMyNodeInfo() or {}).get("num") if hasattr(iface, "getMyNodeInfo") else None
        if not my_num and getattr(iface, "myInfo", None) is not None:
            my_num = getattr(iface.myInfo, "my_node_num", None)
        if not my_num:
            return out
        my_num_i = int(my_num) & 0xFFFFFFFF
        win_v = max(1, min(10080, int(window_min or 1440)))
        max_v = max(1, min(500, int(max_msgs or 100)))
        ch_idx = max(0, min(7, int(channel or 0)))

        targets = []
        sf_stat = meshweb_hub.get_sf_status_v6(addr) if ("meshweb_hub" in globals() and hasattr(meshweb_hub, "get_sf_status_v6")) else {}
        for srv in (sf_stat.get("servers") or []):
            s_num = srv.get("nodeNum")
            if s_num:
                s_u32 = int(s_num) & 0xFFFFFFFF
                if s_u32 not in (0, my_num_i, 0xFFFFFFFF) and s_u32 not in targets:
                    targets.append(s_u32)
                    out["sfServers"].append(f"!{s_u32:08x}")
            if len(targets) >= 3:
                break

        if not targets:
            out["localOnly"] = True
            return out

        sf = storeforward_pb2.StoreAndForward()
        sf.rr = storeforward_pb2.StoreAndForward.RequestResponse.CLIENT_HISTORY
        sf.history.window = win_v
        if hasattr(sf.history, "history_messages"):
            sf.history.history_messages = max_v
        elif hasattr(sf.history, "max_messages"):
            sf.history.max_messages = max_v
        sf_payload = sf.SerializeToString()

        sync_until = time.time() + 25.0
        try:
            iface._history_sync_until = max(float(getattr(iface, "_history_sync_until", 0.0) or 0.0), sync_until)
        except Exception:
            pass
        if hasattr(iface, "_fast_until"):
            iface._fast_until = max(float(getattr(iface, "_fast_until", 0.0) or 0.0), sync_until)
        if hasattr(iface, "should_read"):
            iface.should_read = True
        if hasattr(iface, "_wake_rx"):
            iface._wake_rx.set()

        for dest_n in targets:
            dest_u32 = int(dest_n) & 0xFFFFFFFF
            if dest_u32 in (0, 0xFFFFFFFF):
                continue
            dest_arg = int(dest_u32)
            pkt_id = 0
            try:
                if hasattr(iface, "sendData"):
                    try:
                        pkt = iface.sendData(
                            sf_payload,
                            destinationId=dest_arg,
                            portNum=portnums_pb2.PortNum.STORE_FORWARD_APP,
                            wantAck=False,
                            wantResponse=False,
                            channelIndex=ch_idx,
                            hopLimit=3,
                        )
                    except TypeError:
                        try:
                            pkt = iface.sendData(
                                sf_payload,
                                destinationId=dest_arg,
                                portNum=portnums_pb2.PortNum.STORE_FORWARD_APP,
                                wantAck=False,
                                wantResponse=False,
                            )
                        except TypeError:
                            pkt = iface.sendData(sf_payload, destinationId=dest_arg, portNum=portnums_pb2.PortNum.STORE_FORWARD_APP)
                    pkt_id = int(getattr(pkt, "id", 0) or 0) & 0xFFFFFFFF
                    if pkt_id == 0:
                        pkt_id = (int(time.time() * 1000) & 0x7FFFFFFF) or 1
                elif hasattr(iface, "_sendToRadio"):
                    mp = mesh_pb2.MeshPacket()
                    pkt_id = (int(time.time() * 1000) & 0x7FFFFFFF) or 1
                    mp.id = pkt_id
                    setattr(mp, "from", my_num_i)
                    mp.to = int(dest_u32)
                    mp.channel = ch_idx
                    mp.hop_limit = 3
                    mp.decoded.portnum = portnums_pb2.PortNum.STORE_FORWARD_APP
                    mp.decoded.payload = sf_payload
                    mp.decoded.want_response = False
                    tr = mesh_pb2.ToRadio()
                    tr.packet.CopyFrom(mp)
                    iface._sendToRadio(tr)
                else:
                    continue
                out["packetIds"].append(pkt_id)
                out["targets"].append(f"!{int(dest_u32):08x}")
            except Exception as tgt_err:
                out.setdefault("warnings", []).append(str(tgt_err))

        out["ok"] = len(out["packetIds"]) > 0
        if out["ok"]:
            tgt_desc = ", ".join(out["targets"])
            print(f"[{ts()}] [HISTORY] Requested offline S&F chat history ({win_v}m, max={max_v}, ch={ch_idx}) on {label} -> [{tgt_desc}]", flush=True)
        return out
    except Exception as e:
        out["error"] = str(e)
        print(f"[{ts()}] [HISTORY] S&F request skipped on {label}: {e}", flush=True)
        return out


def request_radio_history(iface, label="radio", window_min=1440, max_msgs=100, channel=0, addr=""):
    """Requests offline chat history from any Store & Forward router on the mesh."""
    res = _request_radio_history_detailed(iface, label=label, window_min=window_min, max_msgs=max_msgs, channel=channel, addr=addr)
    return bool(res.get("ok"))

_LAST_HISTORY_SYNC = {}


def _attach_usb_cache_hook(iface, addr):
    if iface is None or not addr:
        return
    ad = norm_addr(addr, "usb")
    try:
        iface._addr = ad
    except Exception:
        pass
    try:
        if "meshweb_hub" in globals():
            with meshweb_hub._lock:
                meshweb_hub._ifaces_by_addr[meshweb_hub._norm_str(ad)] = iface
    except Exception:
        pass
    if getattr(iface, "_mm_usb_hooked", False):
        return
    orig = getattr(iface, "_handleFromRadio", None)
    if not callable(orig):
        return
    def _usb_hook(b):
        raw_bytes = bytes(b)
        fr, is_new_msg = CACHE.ingest(ad, raw_bytes)
        res = orig(b)
        if (
            is_new_msg
            and fr is not None
            and fr.WhichOneof("payload_variant") == "packet"
            and fr.packet.HasField("decoded")
            and fr.packet.decoded.portnum == portnums_pb2.PortNum.TEXT_MESSAGE_APP
        ):
            CACHE.flush_disk()
        return res
    try:
        iface._handleFromRadio = _usb_hook
        iface._mm_usb_hooked = True
    except Exception:
        pass


def _backfill_cache_from_iface(addr, iface):
    if iface is None or not addr:
        return
    ad = norm_addr(addr, "usb")
    mod_attr = "moduleConfig" if hasattr(mesh_pb2.FromRadio(), "moduleConfig") else "module_config"
    with CACHE._lock:
        e = CACHE._ensure(ad)
        if not e.get("my_info"):
            mi = getattr(iface, "myInfo", None)
            try:
                if mi is not None and getattr(mi, "my_node_num", 0):
                    fr_mi = mesh_pb2.FromRadio()
                    fr_mi.my_info.CopyFrom(mi)
                    e["my_info"] = base64.b64encode(fr_mi.SerializeToString()).decode("ascii")
                    CACHE._dirty = True
                elif hasattr(iface, "getMyNodeInfo"):
                    gmi = iface.getMyNodeInfo() or {}
                    if gmi.get("num"):
                        fr_mi = mesh_pb2.FromRadio()
                        fr_mi.my_info.my_node_num = int(gmi["num"]) & 0xFFFFFFFF
                        e["my_info"] = base64.b64encode(fr_mi.SerializeToString()).decode("ascii")
                        CACHE._dirty = True
            except Exception:
                pass
        if not e.get("metadata") and getattr(iface, "metadata", None) is not None:
            try:
                fr_md = mesh_pb2.FromRadio()
                fr_md.metadata.CopyFrom(iface.metadata)
                e["metadata"] = base64.b64encode(fr_md.SerializeToString()).decode("ascii")
                CACHE._dirty = True
            except Exception:
                pass
        ln = getattr(iface, "localNode", None)
        if ln is not None:
            for idx_pos, ch_p in enumerate(getattr(ln, "channels", None) or []):
                try:
                    c_idx = int(getattr(ch_p, "index", idx_pos) or idx_pos)
                    if 0 <= c_idx <= 7 and str(c_idx) not in (e.get("channels") or {}):
                        fr_ch = mesh_pb2.FromRadio()
                        fr_ch.channel.CopyFrom(ch_p)
                        raw_c = fr_ch.SerializeToString()
                        e.setdefault("channels", {})[str(c_idx)] = base64.b64encode(raw_c).decode("ascii")
                        CACHE._dirty = True
                        if "meshweb_hub" in globals():
                            with meshweb_hub._lock:
                                rc = meshweb_hub._raw_cfg_by_addr.setdefault(meshweb_hub._norm_str(ad), {"channels": {}})
                                rc.setdefault("channels", {})[c_idx] = raw_c
                except Exception:
                    pass
            lc = getattr(ln, "localConfig", None)
            if lc is not None:
                for _jsec, (pattr, _spec) in _RADIO_CONFIG_SCHEMAS.items():
                    if pattr not in (e.get("configs") or {}) and _proto_msg_has_submessage(lc, pattr):
                        try:
                            fr_cf = mesh_pb2.FromRadio()
                            getattr(fr_cf.config, pattr).CopyFrom(getattr(lc, pattr))
                            e.setdefault("configs", {})[pattr] = base64.b64encode(fr_cf.SerializeToString()).decode("ascii")
                            CACHE._dirty = True
                        except Exception:
                            pass
            mc = getattr(ln, "moduleConfig", None)
            if mc is not None:
                for _jsec, (pattr, _spec) in _MODULE_CONFIG_SCHEMAS.items():
                    if pattr not in (e.get("modules") or {}) and _proto_msg_has_submessage(mc, pattr):
                        try:
                            fr_mc = mesh_pb2.FromRadio()
                            getattr(getattr(fr_mc, mod_attr), pattr).CopyFrom(getattr(mc, pattr))
                            e.setdefault("modules", {})[pattr] = base64.b64encode(fr_mc.SerializeToString()).decode("ascii")
                            CACHE._dirty = True
                        except Exception:
                            pass
        for n_k, n_d in list((getattr(iface, "nodesByNum", None) or {}).items()):
            try:
                num_i = int(n_d.get("num") or n_k)
                key_s = str(num_i)
                if num_i and key_s not in (e.get("nodes") or {}):
                    fr_n = mesh_pb2.FromRadio()
                    fr_n.node_info.num = num_i
                    u = n_d.get("user") or {}
                    fr_n.node_info.user.id = str(u.get("id") or f"!{num_i:08x}")
                    if u.get("longName"):
                        fr_n.node_info.user.long_name = str(u["longName"])
                    if u.get("shortName"):
                        fr_n.node_info.user.short_name = str(u["shortName"])
                    pos = n_d.get("position") or {}
                    if pos.get("latitudeI") or pos.get("longitudeI"):
                        fr_n.node_info.position.latitude_i = int(pos.get("latitudeI") or 0)
                        fr_n.node_info.position.longitude_i = int(pos.get("longitudeI") or 0)
                    elif isinstance(pos.get("latitude"), (int, float)) and isinstance(pos.get("longitude"), (int, float)):
                        fr_n.node_info.position.latitude_i = int(round(float(pos["latitude"]) * 1e7))
                        fr_n.node_info.position.longitude_i = int(round(float(pos["longitude"]) * 1e7))
                    if n_d.get("lastHeard"):
                        fr_n.node_info.last_heard = int(n_d["lastHeard"])
                    e.setdefault("nodes", {})[key_s] = base64.b64encode(fr_n.SerializeToString()).decode("ascii")
                    CACHE._dirty = True
            except Exception:
                pass
        if e.get("my_info") and (e.get("channels") or e.get("configs") or e.get("nodes")):
            e["complete"] = True
            e["updated"] = int(time.time())
            CACHE._dirty = True


def _schedule_ble_rx_waves(iface, delays=(1.2, 3.2)):
    if iface is None:
        return
    for d in delays:
        def _wake(_ifc=iface):
            try:
                if _iface_alive(_ifc):
                    if hasattr(_ifc, "should_read"):
                        _ifc.should_read = True
                    if hasattr(_ifc, "_wake_rx"):
                        _ifc._wake_rx.set()
            except Exception:
                pass
        t = threading.Timer(float(d), _wake)
        t.daemon = True
        t.start()


def _should_sync_history_on_connect(iface, addr, min_age_sec=900.0):
    # Never transmit unsolicited STORE_FORWARD_APP over RF on connect/reconnect; S&F RF requests are strictly user-initiated.
    return False


def _schedule_post_connect_history_sync(iface, addr, label="radio", delay_sec=5.5, min_age_sec=900.0):
    try:
        ad_norm = norm_addr(addr)
        if not _should_sync_history_on_connect(iface, ad_norm, min_age_sec=min_age_sec):
            return False

        def _run_sync():
            if not _iface_alive(iface):
                return
            if request_radio_history(iface, label, addr=ad_norm):
                _LAST_HISTORY_SYNC[ad_norm] = time.time()

        t = threading.Timer(float(delay_sec), _run_sync)
        t.daemon = True
        t.start()
        return True
    except Exception:
        return False


def _open_candidate(cand, epoch_snap, allow_scan=True):
    rt = cand.get("type", "ble")
    ad = norm_addr(cand["address"], rt)
    known_map = {x["address"]: x["name"] for x in load_known()}
    nm = known_map.get(ad) or cand.get("name") or ad
    if nm == "Meshtastic BLE" and ad in known_map:
        nm = known_map[ad]
    if rt == "usb":
        print(f"[{ts()}] [USB] Connecting to {ad}...", flush=True)
        iface = ms.SerialInterface(devPath=ad)
        _attach_usb_cache_hook(iface, ad)
        _backfill_cache_from_iface(ad, iface)
        CACHE.flush_disk()
        info = {"type": "usb", "name": nm, "address": ad}
        save_known([info])
        _schedule_post_connect_history_sync(iface, ad, nm)
        return iface, info
    last_err = None
    for outer in (1, 2):
        try:
            with ble_hw_lock:
                iface = CleanBLE(ad, label=nm, epoch_snap=epoch_snap, allow_scan=(allow_scan and outer == 1))
            break
        except InterruptedError:
            raise
        except Exception as e:
            last_err = e
            if outer == 1 and "disconnected" in str(e).lower():
                if cancel_epoch != epoch_snap or mode == "disconnected":
                    raise InterruptedError("Switched")
                print(f"[{ts()}] [BLE] Transient GATT drop on {nm}; retrying in 2s...", flush=True)
                time.sleep(2.0)
                continue
            raise
    else:
        raise last_err
    try:
        my_num = (iface.getMyNodeInfo() or {}).get("num")
        node_entry = (iface.nodesByNum or {}).get(my_num) or {}
        u = node_entry.get("user") or {}
        resolved_nm = u.get("longName") or u.get("shortName")
        if resolved_nm and nm in (ad, "Meshtastic BLE"):
            nm = resolved_nm
    except Exception:
        pass
    info = {"type": "ble", "name": nm, "address": ad}
    save_known([info])
    CACHE.flush_disk()
    if getattr(iface, "_use_fast_cache", False) and hasattr(iface, "request_background_nodedb"):
        threading.Timer(4.0, iface.request_background_nodedb).start()
    _schedule_post_connect_history_sync(iface, ad, nm)
    return iface, info

def connect_candidate(cand, epoch_snap=0, allow_scan=True):
    return _open_candidate(cand, epoch_snap, allow_scan=allow_scan)

def _iface_alive(iface):
    if getattr(iface, "_closing", False):
        return False
    if getattr(iface, "isConnected", None) and not iface.isConnected.is_set():
        return False
    c = getattr(iface, "client", None)
    bc = getattr(c, "bleak_client", None) if c else None
    if bc is not None and not bc.is_connected:
        return False
    return True

WIFI_SAFE_BLE = os.environ.get("NOMAD_DUAL_BLE", "0") != "1"
_LAST_BLE_SCAN_TS = 0.0

def _coex_release_other_ble(keep_addr=None):
    if not WIFI_SAFE_BLE:
        return
    to_close = []
    with lock:
        for ad, sess in list(sessions.items()):
            if ad != keep_addr:
                to_close.append((ad, sess["iface"]))
                sessions.pop(ad, None)
        if to_close:
            _refresh_status_locked()
    for _, dif in to_close:
        safe_close_iface(dif)
    if to_close:
        time.sleep(1.0)

def manager_loop():
    global active_addr, manual_request_addr, _manual_reconnect_budget, _last_connect_error, _last_connect_error_addr
    last_dump = 0.0
    last_bg_check = 0.0
    backoff_until = {}
    while True:
        manager_wake.clear()
        if os.name != "nt" and os.path.exists(os.path.join(_DATA_DIR, ".windows_host_ble")):
            with lock:
                st.update({"connected": False, "status": "Standby (Windows Host BLE active)", "node": None})
            manager_wake.wait(15.0)
            continue
        with lock:
            cur_mode = mode
            pref = preferred_addr
            req_addr = manual_request_addr
            ep = cancel_epoch

        dead = []
        with lock:
            for ad, sess in list(sessions.items()):
                if cur_mode == "disconnected" or not _iface_alive(sess["iface"]):
                    dead.append((ad, sess["iface"]))
                    sessions.pop(ad, None)
            if dead:
                prev_active = active_addr
                _refresh_status_locked()
                if active_addr and active_addr != prev_active and active_addr in sessions:
                    print(f"[{ts()}] [SWITCH] Promoted standby radio: {sessions[active_addr]['info']['name']} ({active_addr})", flush=True)
        for _, diface in dead:
            safe_close_iface(diface)

        if cur_mode == "disconnected":
            with lock:
                syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
                _refresh_status_locked()
            manager_wake.wait(5.0)
            continue

        if req_addr:
            backoff_until.pop(req_addr, None)
            with lock:
                manually_dropped.discard(req_addr)
                already = req_addr in sessions and _iface_alive(sessions[req_addr]["iface"])
                if already:
                    active_addr = req_addr
                    manual_request_addr = None
                    _last_connect_error = ""
                    _last_connect_error_addr = None
                    _refresh_status_locked()
            if not already:
                if WIFI_SAFE_BLE and ":" in req_addr:
                    _coex_release_other_ble(keep_addr=req_addr)
                known_lookup = {x["address"]: x for x in last_scan + load_known()}
                cand = known_lookup.get(req_addr, {"type": "ble" if ":" in req_addr else "usb", "name": req_addr, "address": req_addr})
                try:
                    iface, info = _open_candidate(cand, ep, allow_scan=True)
                    aborted_open = False
                    with lock:
                        if cancel_epoch != ep or mode == "disconnected":
                            aborted_open = True
                        else:
                            sessions[info["address"]] = {"iface": iface, "info": info, "connected_at": time.time()}
                            active_addr = info["address"]
                            if manual_request_addr == req_addr:
                                manual_request_addr = None
                            if mode == "manual":
                                _manual_reconnect_budget = 2
                            _last_connect_error = ""
                            _last_connect_error_addr = None
                            syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
                            _refresh_status_locked()
                    if aborted_open:
                        safe_close_iface(iface)
                        raise InterruptedError("Switched")
                    print(f"[{ts()}] [{info['type'].upper()}] Connected & ACTIVE: {info['name']} ({info['address']})", flush=True)
                    _warn_if_lora_region_unset(info["address"], info.get("name"), {"iface": iface, "info": info})
                    last_dump = 0.0
                except InterruptedError:
                    with lock:
                        if manual_request_addr == req_addr and cancel_epoch == ep:
                            manual_request_addr = None
                        syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
                        _refresh_status_locked()
                    continue
                except Exception as e:
                    err_txt = _format_ble_error(e, cand.get("name") or req_addr, req_addr)
                    print(f"[{ts()}] [WARN] Connect failed for {cand.get('name')} ({req_addr}): {err_txt}", flush=True)
                    backoff_until[req_addr] = time.time() + 45.0
                    with lock:
                        if manual_request_addr == req_addr:
                            manual_request_addr = None
                        _last_connect_error = _build_connect_error_hint(cand.get("name") or req_addr, req_addr, err_txt)
                        _last_connect_error_addr = req_addr
                        syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
                        _refresh_status_locked()
                    if mode == "manual":
                        manager_wake.wait(5.0)
                        continue

        with lock:
            have_any = len(sessions) > 0
            cur_mode_after = mode
            pref_after = preferred_addr
        if not have_any:
            global _BOOT_SCAN_DONE, _AUTOCONNECT_ALL_ONCE
            # In manual mode, never silently auto-grab a different saved radio.
            # Only attempt reconnects to preferred_addr when budget > 0 (boot from saved state or transient drop of a live manual session).
            force_manual_heal = False
            if cur_mode_after == "manual":
                can_boot_try = (not _BOOT_SCAN_DONE) and bool(pref_after)
                can_heal_try = (_manual_reconnect_budget > 0) and bool(pref_after)
                if (not can_boot_try and not can_heal_try) or pref_after in manually_dropped or time.time() < backoff_until.get(pref_after, 0.0):
                    manager_wake.wait(5.0)
                    continue
                if _manual_reconnect_budget > 0:
                    _manual_reconnect_budget -= 1
                force_manual_heal = True
            force_scan_now = (not _BOOT_SCAN_DONE) or _AUTOCONNECT_ALL_ONCE or force_manual_heal
            _BOOT_SCAN_DONE = True
            try_all_ble = _AUTOCONNECT_ALL_ONCE
            _AUTOCONNECT_ALL_ONCE = False

            found = scan_all(timeout=4.5, force=force_scan_now)
            with lock:
                if cancel_epoch != ep or mode == "disconnected" or manual_request_addr:
                    continue
            found_addrs = {norm_addr(x["address"], x["type"]) for x in found}
            known_list = load_known()
            trusted_addrs = {norm_addr(k["address"], k.get("type", "ble")) for k in known_list} | set(CACHE.all_addresses())
            if pref_after:
                trusted_addrs.add(pref_after)

            cands = []
            try:
                import ble_pin_pair as _bpp_chk
                if _bpp_chk.is_pairing_active():
                    manager_wake.wait(3.0)
                    continue
            except Exception:
                pass
            now_cand = time.time()
            live_elig_addrs = set()
            for x in found:
                ad_c = norm_addr(x["address"], x["type"])
                if ad_c in manually_dropped or now_cand < backoff_until.get(ad_c, 0.0):
                    continue
                if not x.get("live_now", True) and not try_all_ble:
                    continue
                if x["type"] == "ble":
                    try:
                        import ble_pin_pair as _bpp
                        if _bpp.needs_pin_before_connect(ad_c):
                            continue
                    except Exception:
                        pass
                live_elig_addrs.add(ad_c)
                if x["type"] == "usb" or try_all_ble or ad_c in trusted_addrs:
                    cands.append(x)

            for k in known_list:
                if k["address"] in live_elig_addrs and k["address"] not in manually_dropped and not any(norm_addr(c["address"], c["type"]) == k["address"] for c in cands):
                    cands.append(k)
            if cur_mode_after == "manual":
                cands = [c for c in cands if norm_addr(c["address"], c["type"]) == pref_after]
                if not cands and pref_after:
                    pref_nm = next((k["name"] for k in known_list if k["address"] == pref_after), pref_after)
                    with lock:
                        _last_connect_error = _build_connect_error_hint(pref_nm, pref_after, "not found")
                        _last_connect_error_addr = pref_after
                        _refresh_status_locked()
            elif pref_after:
                cands.sort(key=lambda c: 0 if norm_addr(c["address"], c["type"]) == pref_after else 1)
            connected_one = False
            for cand in cands:
                if cancel_epoch != ep or mode == "disconnected":
                    break
                try:
                    time.sleep(0.5)
                    if cand.get("type") == "ble":
                        _open_ble_window(25.0)
                    iface, info = _open_candidate(cand, ep, allow_scan=True)
                    aborted_cand = False
                    with lock:
                        if cancel_epoch != ep or mode == "disconnected":
                            aborted_cand = True
                        else:
                            sessions[info["address"]] = {"iface": iface, "info": info, "connected_at": time.time()}
                            active_addr = info["address"]
                            if mode == "manual":
                                _manual_reconnect_budget = 2
                            _last_connect_error = ""
                            _last_connect_error_addr = None
                            syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
                            _refresh_status_locked()
                    if aborted_cand:
                        safe_close_iface(iface)
                        break
                    print(f"[{ts()}] [{info['type'].upper()}] Connected & ACTIVE: {info['name']} ({info['address']})", flush=True)
                    _warn_if_lora_region_unset(info["address"], info.get("name"), {"iface": iface, "info": info})
                    connected_one = True
                    last_dump = 0.0
                    last_bg_check = time.time() - 52.0
                    break
                except InterruptedError:
                    break
                except Exception as e:
                    err_txt = _format_ble_error(e, cand.get("name"), cand.get("address"))
                    backoff_until[norm_addr(cand.get("address", ""), cand.get("type", "ble"))] = time.time() + 45.0
                    print(f"[{ts()}] [WARN] Could not open {cand.get('name')} ({cand.get('address')}): {err_txt}", flush=True)
                    if cur_mode_after == "manual":
                        with lock:
                            _last_connect_error = _build_connect_error_hint(cand.get("name") or pref_after, cand.get("address") or pref_after, err_txt)
                            _last_connect_error_addr = norm_addr(cand.get("address", ""), cand.get("type", "ble"))
            with lock:
                syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
                _refresh_status_locked()
            if not connected_one:
                manager_wake.wait(8.0)
                continue

        # Connect standby radios directly without running disruptive BLE scans while active radio is live
        now = time.time()
        if not WIFI_SAFE_BLE and cur_mode_after != "manual":
            if now - last_bg_check >= 60.0:
                last_bg_check = now
                with lock:
                    held_set = set(sessions.keys()) | set(manually_dropped)
                    scan_seen = {norm_addr(x["address"], x.get("type", "ble")) for x in last_scan if x.get("live_now", True)}
                pool = {}
                for item in last_scan + load_known():
                    rt = item.get("type", "ble")
                    ad = norm_addr(item["address"], rt)
                    if ad and ad not in held_set and now >= backoff_until.get(ad, 0.0):
                        if rt == "usb" or ad in scan_seen:
                            pool[ad] = {"type": rt, "name": item.get("name") or ad, "address": ad}
                for port in findPorts(True):
                    if port not in held_set:
                        pool[port] = {"type": "usb", "name": f"USB ({port})", "address": port}
                for ad, cand in pool.items():
                    if cancel_epoch != ep or mode == "disconnected" or manual_request_addr:
                        break
                    try:
                        time.sleep(2.0)
                        iface, info = _open_candidate(cand, ep, allow_scan=False)
                        backoff_until.pop(ad, None)
                        aborted_bg = False
                        with lock:
                            if cancel_epoch != ep or mode == "disconnected":
                                aborted_bg = True
                            else:
                                sessions[info["address"]] = {"iface": iface, "info": info, "connected_at": time.time()}
                                if pref and info["address"] == pref and active_addr != pref:
                                    active_addr = pref
                                syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
                                _refresh_status_locked()
                        if aborted_bg:
                            safe_close_iface(iface)
                            break
                        role = "ACTIVE" if active_addr == info["address"] else "STANDBY"
                        print(f"[{ts()}] [{info['type'].upper()}] Held multi-node link [{role}]: {info['name']} ({info['address']})", flush=True)
                    except InterruptedError:
                        break
                    except Exception as e:
                        backoff_until[ad] = time.time() + 120.0
                        print(f"[{ts()}] [WARN] Standby connect skipped for {cand['name']} ({ad}): {e}", flush=True)
                    finally:
                        with lock:
                            syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
                            _refresh_status_locked()

        now = time.time()
        if now - last_dump >= DUMP_SECONDS:
            last_dump = now
            try:
                with lock:
                    for _ad, _s in list(sessions.items()):
                        CACHE.sync_from_live_iface(_ad, _s['iface'])
                CACHE.enrich_positions_from_sources()
                CACHE.flush_disk()
            except Exception as ce:
                print(f"[{ts()}] [CACHE] Sync warning: {ce}", flush=True)
            with lock:
                act_sess = sessions.get(active_addr)
                peers = [s["iface"] for a, s in sessions.items() if a != active_addr]
            if act_sess and _iface_alive(act_sess["iface"]):
                p_iface = act_sess["iface"]
                try:
                    if getattr(p_iface, "nodesByNum", None) is not None:
                        for peer in peers:
                            for k_num, v_node in list((getattr(peer, "nodesByNum", None) or {}).items()):
                                if k_num not in p_iface.nodesByNum:
                                    p_iface.nodesByNum[k_num] = v_node
                    if getattr(p_iface, "_bg_sync_active", False) and (time.time() - getattr(p_iface, "_last_bg_nodedb", 0.0)) > 75.0:
                        p_iface._bg_sync_active = False
                    dump_maps(p_iface)
                except Exception as e:
                    print(f"[{ts()}] [MAP] dump_maps warning: {e}", flush=True)

        manager_wake.wait(3.0)

UI_HTML = r"""<!doctype html><html lang="en" class="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>MeshMaps Radio Switcher</title><style>
*{box-sizing:border-box}
:root{
  --bg:#0b101a;--surf:#0f141e;--card:#141b29;--hi:#1e293b;--term:#060911;
  --pri:#0369a1;--out:#334155;--out-sub:rgba(51,65,85,.55);
  --txt:#f8fafc;--sub:#94a3b8;--cy:#22d3ee;--sky:#38bdf8;
  --em:#10b981;--em-txt:#34d399;--amb:#fbbf24;--red:#ef4444;--pur:#a855f7
}
html,body{margin:0;padding:0;background:var(--bg);color:var(--txt);font-family:"Inter","Segoe UI",system-ui,-apple-system,sans-serif;-webkit-font-smoothing:antialiased}
body{
  background-color:var(--bg);
  background-image:linear-gradient(to right,rgba(30,41,59,.35) 1px,transparent 1px),linear-gradient(to bottom,rgba(30,41,59,.35) 1px,transparent 1px);
  background-size:24px 24px;min-height:100vh
}
.mono{font-family:"JetBrains Mono","Cascadia Mono",Consolas,ui-monospace,monospace;font-variant-numeric:tabular-nums}
.sw-hdr{
  position:sticky;top:0;z-index:25;background:rgba(15,20,30,.94);backdrop-filter:blur(10px);
  border-bottom:1px solid var(--out-sub);padding:10px 16px
}
body.is-embed .sw-hdr{padding-right:16px}
.sw-hdr-in{max-width:1360px;margin:0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.sw-hdr-l{display:flex;align-items:center;gap:10px;min-width:0}
.sw-hdr-back{
  display:none;align-items:center;justify-content:center;width:36px;height:36px;border-radius:8px;
  background:var(--card);border:1px solid var(--out);color:var(--txt);cursor:pointer;padding:0;flex-shrink:0
}
.sw-hdr-back:hover{background:var(--hi);border-color:var(--sky)}
body.is-embed .sw-hdr-back{display:inline-flex}
.sw-logo{
  width:34px;height:34px;border-radius:9px;background:rgba(3,105,161,.2);border:1px solid rgba(56,189,248,.45);
  display:inline-flex;align-items:center;justify-content:center;flex-shrink:0
}
.sw-hdr-title{margin:0;font-size:16px;font-weight:800;letter-spacing:-.01em;color:var(--txt);line-height:1.2}
.sw-hdr-sub{font-size:11.5px;color:var(--sub)}
.sw-hdr-r{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.sw-pill{
  display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;
  font-size:11px;font-weight:700;background:var(--card);border:1px solid var(--out);color:var(--sub);white-space:nowrap
}
.sw-pill.live{border-color:var(--em);color:var(--em-txt);background:rgba(16,185,129,.12)}
.sw-pill.sync{border-color:var(--sky);color:var(--sky);background:rgba(56,189,248,.14)}
.sw-pill.warn{border-color:var(--amb);color:#fde68a;background:rgba(251,191,36,.12)}
.sw-pill.off{border-color:var(--red);color:#fca5a5;background:rgba(239,68,68,.12)}
.sw-dot{width:8px;height:8px;border-radius:50%;background:var(--sub);flex-shrink:0}
.sw-pill.live .sw-dot{background:var(--em);box-shadow:0 0 8px var(--em)}
.sw-pill.sync .sw-dot{background:var(--sky);box-shadow:0 0 8px var(--sky);animation:swPulse 1.2s ease-in-out infinite}
.sw-pill.warn .sw-dot{background:var(--amb)}
.sw-pill.off .sw-dot{background:var(--red)}
@keyframes swPulse{0%,100%{opacity:1}50%{opacity:.35}}

.sw-main{max-width:1360px;margin:14px auto;padding:0 16px 24px}
body.is-embed .sw-main{margin:10px auto;padding:0 12px 18px}
.layout{display:grid;grid-template-columns:minmax(0,1.08fr) minmax(0,.92fr);gap:14px;align-items:start}
.col-left{display:flex;flex-direction:column;gap:12px;min-width:0}
.col-right{position:sticky;top:68px;height:calc(100vh - 86px);min-height:460px;max-height:860px;display:flex;flex-direction:column;min-width:0}
.log-card{flex:1;min-height:0;display:flex;flex-direction:column;margin:0}
@media(max-width:980px){.layout{grid-template-columns:1fr}.col-right{position:static;height:460px;max-height:none}}

.c{background:var(--card);border:1px solid var(--out);border-radius:12px;padding:14px;box-shadow:0 10px 28px rgba(0,0,0,.4)}
.sync-card{border-color:var(--out);transition:border-color .2s ease}
.sync-card.is-syncing{border-color:var(--sky);box-shadow:0 0 0 1px rgba(56,189,248,.18),0 10px 28px rgba(0,0,0,.45)}
.sync-card.is-live{border-color:rgba(16,185,129,.75)}
.sync-card.is-off{border-color:rgba(239,68,68,.55)}

.sw-ch{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.sw-ct{margin:0;font-size:14.5px;font-weight:800;color:var(--txt);display:inline-flex;align-items:center;gap:8px}
.sw-sec-lbl{font-size:10.5px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--sub);margin:12px 0 6px}
.m{color:var(--sub);font-size:12px;line-height:1.4}

.sw-prog-track{height:7px;width:100%;background:var(--term);border:1px solid var(--out);border-radius:999px;overflow:hidden;margin-top:8px}
.sw-prog-bar{height:100%;width:0%;background:linear-gradient(90deg,#0284c7,#38bdf8);border-radius:999px;transition:width .35s ease}
.sw-prog-bar.live{background:linear-gradient(90deg,#059669,#34d399)}
.sw-prog-bar.idle{background:#334155}
.sw-mini-track{height:4px;width:100%;background:var(--term);border-radius:999px;overflow:hidden;margin-top:7px}
.sw-mini-bar{height:100%;background:linear-gradient(90deg,#0284c7,#38bdf8);border-radius:999px;transition:width .35s ease}

.sw-notice{
  display:flex;align-items:flex-start;gap:8px;background:rgba(16,185,129,.09);border:1px solid rgba(16,185,129,.4);
  color:#d1fae5;padding:8px 11px;border-radius:8px;font-size:11.5px;line-height:1.38;margin-bottom:10px
}
.sw-region-card{
  display:none;flex-direction:column;gap:8px;background:rgba(245,158,11,.12);
  border:1px solid rgba(251,191,36,.58);border-radius:12px;padding:12px 14px;color:#fef3c7
}
.sw-region-title{font-size:13px;font-weight:800;color:#fde68a}
.sw-region-desc{font-size:11.5px;color:#fcd34d;line-height:1.4}
.sw-err-card{
  display:none;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;
  background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.5);border-radius:10px;
  padding:10px 12px;color:#fecaca;font-size:12px;line-height:1.4
}
.sw-err-card.info{
  background:rgba(16,185,129,.12);border-color:rgba(16,185,129,.5);color:#d1fae5
}
.act-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-bottom:6px}
@media(max-width:540px){.act-grid{grid-template-columns:1fr}}

.sw-row{
  background:var(--surf);border:1px solid var(--out-sub);border-radius:9px;padding:10px 11px;margin-top:7px;
  display:flex;flex-direction:column;gap:4px
}
.sw-row.active-row{border-color:rgba(16,185,129,.7)}
.sw-row.sync-row{border-color:var(--sky);background:rgba(15,23,42,.95)}
.sw-row.standby-row{border-color:rgba(56,189,248,.45)}
.sw-row-top{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
.sw-row-info{min-width:0;flex:1 1 220px}
.sw-row-name{font-size:13.5px;font-weight:800;color:var(--txt);display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.sw-row-meta{font-size:11.5px;color:var(--sub);margin-top:3px;word-break:break-word}

.btns{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
button{
  background:var(--pri);color:#fff;border:1px solid rgba(56,189,248,.5);border-radius:8px;padding:7px 12px;
  cursor:pointer;font-weight:700;font-size:12px;display:inline-flex;align-items:center;justify-content:center;gap:6px;
  min-height:34px;transition:filter .15s ease,background .15s ease
}
button:hover{filter:brightness(1.12)}
button:disabled{opacity:.52;cursor:default;filter:none}
button.s{background:var(--hi);border-color:var(--out);color:#e2e8f0}
button.d{background:rgba(239,68,68,.15);border-color:var(--red);color:#fca5a5}
button.g{background:rgba(16,185,129,.18);border-color:var(--em);color:var(--em-txt)}
button.w{background:rgba(251,191,36,.14);border-color:var(--amb);color:#fde68a}
button.sky-outline{background:var(--surf);border-color:var(--sky);color:var(--sky)}

input,select{
  background:var(--term);color:var(--txt);border:1px solid var(--out);border-radius:8px;
  padding:8px 10px;font-size:12.5px;outline:none;min-height:36px
}
input:focus,select:focus{border-color:var(--sky)}
.form-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px}

.b{display:inline-flex;align-items:center;font-size:10px;font-weight:800;padding:2px 7px;border-radius:999px;letter-spacing:.03em;vertical-align:middle}
.b-act{background:rgba(16,185,129,.18);border:1px solid var(--em);color:var(--em-txt)}
.b-stb{background:rgba(3,105,161,.26);border:1px solid var(--sky);color:#7dd3fc}
.b-syn{background:rgba(56,189,248,.18);border:1px solid var(--sky);color:var(--sky)}
.b-cac{background:rgba(168,85,247,.18);border:1px solid var(--pur);color:#e9d5ff}
.b-off{background:var(--hi);border:1px solid var(--out);color:#cbd5e1}

.fbar{display:inline-flex;background:var(--term);border:1px solid var(--out);border-radius:999px;padding:3px;gap:4px;margin-bottom:8px;flex-wrap:wrap}
.fpill{border:1px solid transparent;background:transparent;color:var(--sub);font-size:11px;font-weight:700;padding:4px 11px;min-height:26px;border-radius:999px;cursor:pointer}
.fpill:hover{color:var(--txt);filter:none}
.fpill.active{background:var(--pri);border-color:var(--sky);color:#fff}

#logOut,#modalLogOut{
  flex:1;min-height:0;overflow-y:auto;background:var(--term);border:1px solid var(--out);border-radius:9px;
  padding:10px 12px;font:11.5px/1.55 "JetBrains Mono",ui-monospace,SFMono-Regular,Consolas,monospace;
  color:#cbd5e1;white-space:pre-wrap;word-break:break-word
}
.ln{padding:1.5px 0;border-bottom:1px solid rgba(51,65,85,.2)}
.ln-warn{color:#fbbf24}.ln-err{color:#f87171}.ln-ok{color:#34d399}.ln-cache{color:#c084fc}.ln-chat{color:#38bdf8}.ln-dim{color:#94a3b8}

.mdl-bg{position:fixed;inset:0;z-index:999;background:rgba(6,9,17,.86);backdrop-filter:blur(8px);display:none;align-items:center;justify-content:center;padding:16px}
.mdl-bg.open{display:flex}
.mdl-dlg{width:100%;max-width:920px;height:86vh;background:var(--card);border:1px solid var(--out);border-radius:14px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 24px 60px rgba(0,0,0,.7)}
.mdl-hdr{padding:12px 16px;background:var(--surf);border-bottom:1px solid var(--out);display:flex;justify-content:space-between;align-items:center;gap:10px}
.mdl-body{flex:1;min-height:0;padding:12px 16px;display:flex;flex-direction:column;gap:8px}
.mdl-ftr{padding:10px 16px;background:var(--surf);border-top:1px solid var(--out);display:flex;justify-content:space-between;align-items:center;gap:8px}
</style></head><body>
<header class="sw-hdr">
  <div class="sw-hdr-in">
    <div class="sw-hdr-l">
      <button id="btnBack" type="button" class="sw-hdr-back" aria-label="Back to Live Mesh Map" title="Back to Live Mesh Map">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5M12 19l-7-7 7-7"/></svg>
      </button>
      <div class="sw-logo">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#22d3ee" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="2" fill="#22d3ee"/><path d="M8.5 11.5a5 5 0 0 1 0-7M15.5 4.5a5 5 0 0 1 0 7M12 10l-4 11h8l-4-11zM9.2 17.5h5.6"/></svg>
      </div>
      <div>
        <h1 class="sw-hdr-title">Radio Switcher</h1>
        <div class="sw-hdr-sub">BLE GATT, USB-C OTG &amp; Wi-Fi TCP Bridge</div>
      </div>
    </div>
    <div class="sw-hdr-r">
      <span id="rtPill" class="sw-pill"><span class="sw-dot"></span><span id="rtTxt">Checking Bridge...</span></span>
      <span id="connPill" class="sw-pill" role="status"><span class="sw-dot"></span><span id="connTxt">Loading...</span></span>
    </div>
  </div>
</header>

<main class="sw-main">
  <div class="layout">
    <div class="col-left">
      <article id="syncCard" class="c sync-card">
        <div class="sw-ch" style="margin-bottom:4px">
          <div style="display:flex;align-items:center;gap:8px;min-width:0">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
            <h2 id="syncTitle" class="sw-ct">Loading bridge status...</h2>
          </div>
          <span id="syncPct" class="mono" style="font-size:12.5px;font-weight:800;color:var(--sky)">0%</span>
        </div>
        <div id="syncSub" class="m">Waiting for telemetry frames from host daemon...</div>
        <div class="sw-prog-track"><div id="syncBar" class="sw-prog-bar idle" style="width:0%"></div></div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px;padding-top:8px;border-top:1px solid var(--out-sub)">
          <div id="st" class="m">Loading...</div>
          <div id="stat" class="m mono"></div>
        </div>
      </article>

      <article id="swRegionCard" class="sw-region-card" role="alert">
        <div>
          <div class="sw-region-title">&#9888;&#65039; LoRa Region is UNSET &mdash; RF Disabled</div>
          <div class="sw-region-desc">Meshtastic disables all LoRa transmit &amp; receive until a region is set, so messages will fail with No ACK.</div>
        </div>
        <div class="btns">
          <button id="btnSwSetRegionUs" type="button" class="w" onclick="setRegionUs(this)">Set US (902&ndash;928 MHz) &amp; Reboot</button>
          <button id="btnSwOpenLoraCfg" type="button" class="s" onclick="openLoraCfg()">Open LoRa Config</button>
        </div>
      </article>

      <div id="swNoticeCard" class="sw-err-card" role="status" aria-live="polite">
        <div id="swNoticeMsg" style="flex:1 1 200px"></div>
        <div class="btns">
          <button id="btnSwNoticePair" type="button" style="display:none">Pair PIN</button>
          <button id="btnSwNoticeDismiss" type="button" class="s" onclick="dismissSwNotice()">Dismiss</button>
        </div>
      </div>

      <section class="c">
        <div class="sw-ch">
          <h2 class="sw-ct">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#22d3ee" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 6.5l11 11L12 23V1l5.5 5.5-11 11"/></svg>
            Bluetooth LE &amp; Active Radios
          </h2>
          <span class="b b-stb mono">MTU 512</span>
        </div>
        <div class="sw-notice">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#34d399" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;margin-top:1px"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
          <div><b>Wi-Fi Coexistence Protection Active:</b> Background BLE polling is muted (0% 2.4 GHz interference). Click <b>Scan BLE</b> to discover nearby nodes.</div>
        </div>
        <div class="act-grid">
          <button id="sb" type="button" onclick="scan()">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <span>Scan BLE</span>
          </button>
          <button type="button" class="s" onclick="conn({type:'auto'})">Auto-Connect All</button>
          <button type="button" class="d" onclick="discAll()">Disconnect All</button>
        </div>

        <div class="sw-sec-lbl">Connected Sessions</div>
        <div id="connBox" class="m">Loading...</div>
        <div id="syncHistMsg" class="m" style="display:none;margin-top:7px;padding:7px 10px;border-radius:8px;background:var(--surf);border:1px solid var(--out)"></div>

        <div class="sw-sec-lbl">Discovered Radios (BLE &amp; USB-C OTG)</div>
        <div id="ls" class="m">Loading...</div>
      </section>

      <section class="c">
        <div class="sw-ch" style="margin-bottom:4px">
          <h2 class="sw-ct">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/></svg>
            Wi-Fi / TCP Node (:4403)
          </h2>
          <span class="b b-off mono">LAN / Hotspot</span>
        </div>
        <div class="m">Connect to a LAN, station-mode, or hotspot ESP32 radio over TCP port 4403.</div>
        <div class="form-row">
          <input id="mmTcpHost" class="mono" placeholder="192.168.4.1:4403" style="flex:1.2;min-width:170px">
          <input id="mmTcpName" placeholder="Label (e.g. Roof Node)" style="flex:1;min-width:130px">
          <button id="btnTcpConn" type="button" onclick="connectTcpNode()">Connect TCP</button>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:8px;padding-top:8px;border-top:1px solid var(--out-sub)">
          <span class="m">Phone USB / BLE Relay Preset: <span class="mono" style="color:var(--sky)">127.0.0.1:4403</span></span>
          <button id="btnTcpPhoneRelay" type="button" class="s" onclick="connectPhoneRelay()">Use 127.0.0.1:4403</button>
        </div>
        <div id="tcpBox" style="margin-top:4px"></div>
      </section>

      <section class="c">
        <div class="sw-ch" style="margin-bottom:4px">
          <h2 class="sw-ct">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#fbbf24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v16"/><path d="M7 7l5-5 5 5"/><circle cx="12" cy="20" r="2"/><path d="M18 11v-1h2v3l-3 2h-5"/><path d="M6 12a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/><path d="M6 12v-1l3-1h3"/></svg>
            USB-C OTG &amp; Serial
          </h2>
          <div style="display:flex;align-items:center;gap:6px">
            <span id="usbBadge" class="sw-pill">Standby</span>
            <button id="btnConnectUsb" type="button" class="s" onclick="connectUsbAuto()">Connect USB</button>
          </div>
        </div>
        <div id="usbBody" class="m">Checking local serial ports...</div>
      </section>

      <section class="c">
        <div class="sw-ch">
          <h2 class="sw-ct">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#a855f7" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>
            Saved Radios &amp; Offline Cache
          </h2>
          <button type="button" class="w" onclick="clearCache('')">Clear All Caches</button>
        </div>
        <div class="m">Cached radios serve config, nodes &amp; chats to <b>Tactical Client</b> instantly from RAM and skip full downloads on reconnect.</div>
        <div class="form-row" style="padding:10px 0 4px;border-top:1px solid var(--out-sub)">
          <input id="inName" placeholder="Label (e.g. Roof M6)" style="flex:1;min-width:120px">
          <select id="inType"><option value="ble">BLE</option><option value="usb">USB</option><option value="tcp">TCP</option></select>
          <input id="inAddr" class="mono" placeholder="AA:BB:CC:DD:EE:FF, COM3, or 192.168.4.1" style="flex:1.4;min-width:185px">
          <button type="button" onclick="saveManual()">Add / Update</button>
        </div>
        <div id="savedBox" class="m">Loading...</div>
      </section>
    </div>

    <div class="col-right">
      <div class="c log-card">
        <div class="sw-ch">
          <div>
            <h2 class="sw-ct">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
              CMD Bridge Live Log
            </h2>
            <div id="logMeta" class="m" style="font-size:11px;margin-top:2px">Streaming BLE, NodeDB, Trace &amp; RF events...</div>
          </div>
          <div class="btns">
            <label class="m" style="display:flex;align-items:center;gap:5px;cursor:pointer;user-select:none">
              <input type="checkbox" id="chkFollow" checked style="margin:0;min-height:0"> Auto-scroll
            </label>
            <button type="button" class="sky-outline" onclick="openLogModal()">Expand</button>
            <button type="button" class="s" onclick="copyLogs()">Copy</button>
            <button type="button" class="s" onclick="clearLogView()">Clear</button>
          </div>
        </div>
        <div class="fbar" id="logFbar">
          <button type="button" class="fpill active" data-cat="all" aria-pressed="true" onclick="setLogCat('all')">All</button>
          <button type="button" class="fpill" data-cat="ble" aria-pressed="false" onclick="setLogCat('ble')">BLE</button>
          <button type="button" class="fpill" data-cat="nodedb" aria-pressed="false" onclick="setLogCat('nodedb')">NodeDB</button>
          <button type="button" class="fpill" data-cat="trace" aria-pressed="false" onclick="setLogCat('trace')">Trace</button>
          <button type="button" class="fpill" data-cat="rf" aria-pressed="false" onclick="setLogCat('rf')">RF</button>
        </div>
        <div id="logOut"></div>
      </div>
    </div>
  </div>
</main>

<div id="logModal" class="mdl-bg" role="dialog" aria-modal="true" aria-labelledby="logModalTitle" onclick="if(event.target===this)closeLogModal()">
  <div class="mdl-dlg">
    <div class="mdl-hdr">
      <div style="display:flex;align-items:center;gap:9px">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
        <div>
          <b id="logModalTitle" style="font-size:14px">CMD Bridge Live Log (Expanded)</b>
          <div id="logModalMeta" class="m mono" style="font-size:11px;color:var(--em-txt)">MTU 512 · Live Stream Active</div>
        </div>
      </div>
      <button type="button" class="s" onclick="closeLogModal()" aria-label="Close expanded log">&times;</button>
    </div>
    <div class="mdl-body">
      <div class="fbar" id="modalLogFbar" style="align-self:flex-start">
        <button type="button" class="fpill active" data-cat="all" aria-pressed="true" onclick="setLogCat('all')">All</button>
        <button type="button" class="fpill" data-cat="ble" aria-pressed="false" onclick="setLogCat('ble')">BLE</button>
        <button type="button" class="fpill" data-cat="nodedb" aria-pressed="false" onclick="setLogCat('nodedb')">NodeDB</button>
        <button type="button" class="fpill" data-cat="trace" aria-pressed="false" onclick="setLogCat('trace')">Trace</button>
        <button type="button" class="fpill" data-cat="rf" aria-pressed="false" onclick="setLogCat('rf')">RF</button>
      </div>
      <div id="modalLogOut"></div>
    </div>
    <div class="mdl-ftr">
      <button type="button" class="s" onclick="closeLogModal()">Close</button>
      <div class="btns">
        <button type="button" class="s" onclick="clearLogView()">Clear</button>
        <button type="button" class="s" onclick="copyLogs()">Copy Log</button>
        <button id="btnModalSendPing" type="button" onclick="sendBridgePing()">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/></svg>
          <span>Send Ping</span>
        </button>
      </div>
    </div>
  </div>
</div>

<script>
const $=id=>document.getElementById(id);
window._av=[];window._cn=[];window._sv=[];
let logSeq=0,logCat='all',allLines=[];
let dismissedSwErr='',lastShownSwErr='',manualSwNotice='',manualSwNoticeTimer=null;

function showSwNotice(msg,isInfo,pairAddr){
  const card=$('swNoticeCard'),txt=$('swNoticeMsg'),pairBtn=$('btnSwNoticePair');
  if(!card||!txt)return;
  lastShownSwErr=isInfo?'':String(msg||'');
  card.className='sw-err-card'+(isInfo?' info':'');
  txt.textContent=String(msg||'');
  if(pairBtn){
    const mac=String(pairAddr||'').trim().toUpperCase();
    if(!isInfo&&/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac)&&typeof window.openMeshMapsPinModal==='function'){
      pairBtn.style.display='inline-flex';
      pairBtn.onclick=()=>window.openMeshMapsPinModal(mac,mac,true,null);
    }else{
      pairBtn.style.display='none';
      pairBtn.onclick=null;
    }
  }
  card.style.display='flex';
}
function dismissSwNotice(){
  if(lastShownSwErr)dismissedSwErr=lastShownSwErr;
  manualSwNotice='';
  if(manualSwNoticeTimer){clearTimeout(manualSwNoticeTimer);manualSwNoticeTimer=null;}
  const card=$('swNoticeCard');
  if(card)card.style.display='none';
}
async function setRegionUs(btn){
  const b=btn||$('btnSwSetRegionUs');
  const prevTxt=b?b.textContent:'';
  if(b){b.disabled=true;b.textContent='Saving...';}
  try{
    const r=await fetch('api/radio-config',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({lora:{region:1},rebootAfter:true})
    });
    let d=null;try{d=await r.json();}catch(_){}
    if(!r.ok||(d&&d.ok===false)){
      throw new Error((d&&d.error)||('HTTP '+r.status));
    }
    manualSwNotice='Saved LoRa Region = US (902–928 MHz) — node rebooting...';
    if(manualSwNoticeTimer)clearTimeout(manualSwNoticeTimer);
    manualSwNoticeTimer=setTimeout(()=>{manualSwNotice='';const c=$('swNoticeCard');if(c&&c.classList.contains('info'))c.style.display='none';},10000);
    showSwNotice(manualSwNotice,true,'');
    setTimeout(poll,1200);
    setTimeout(poll,3500);
  }catch(e){
    manualSwNotice='Failed to save LoRa region: '+(e&&e.message?e.message:e);
    showSwNotice(manualSwNotice,false,'');
  }finally{
    if(b){b.disabled=false;b.textContent=prevTxt||'Set US (902–928 MHz) & Reboot';}
  }
}
function openLoraCfg(){
  try{
    if(window.parent&&window.parent!==window){
      const tgt=(window.location&&window.location.origin&&window.location.origin!=='null')?window.location.origin:'*';
      window.parent.postMessage({type:'meshmaps-open-config-lora'},tgt);
      return;
    }
  }catch(_){}
  window.location.href='/mobile-chat.html';
}

(function initEmbed(){
  const isFrame=window.parent&&window.parent!==window;
  if(isFrame||new URLSearchParams(location.search).get('embed')==='1'){
    document.body.classList.add('is-embed');
  }
  const backBtn=$('btnBack');
  if(backBtn){
    backBtn.onclick=()=>{
      if(window.parent&&typeof window.parent.openMeshMapsView==='function'){
        window.parent.openMeshMapsView('map');
      }
    };
  }
})();

function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
function isTcpAddr(a){return /^\/dev\/tcp\//i.test(String(a||''))||/^tcp:/i.test(String(a||''));}
function typeLabel(r){return isTcpAddr(r&&r.address)?'TCP':String((r&&r.type)||'ble').toUpperCase();}
function syncPctFor(pkts,phase,cached){
  const n=Number(pkts||0);
  if(n<=0)return /opening/i.test(String(phase||''))?18:24;
  if(cached&&n>=10)return Math.min(96,55+Math.round(41*(1-Math.exp(-n/20))));
  return Math.min(96,24+Math.round(72*(1-Math.exp(-n/35))));
}

function clsFor(t){
  if(/ERR|Traceback|Exception|failed/i.test(t))return'ln ln-err';
  if(/\[WARN\]|Disconnected|dropped|stalled/i.test(t))return'ln ln-warn';
  if(/\[CHAT-LOG\]|\[S&F-HISTORY\]|\[HISTORY\]/.test(t))return'ln ln-chat';
  if(/\[CACHE\]|\[WEB-CACHE\]/.test(t))return'ln ln-cache';
  if(/Connected & ACTIVE|Held multi-node|\[SWITCH\]/.test(t))return'ln ln-ok';
  if(/Radio DB=|\[HTTP\]/.test(t))return'ln ln-dim';
  return'ln';
}
function matchCat(t){
  if(logCat==='all')return true;
  if(logCat==='ble')return /BLE|GATT|MTU|SCAN|PAIR|PIN/i.test(t);
  if(logCat==='nodedb')return /NodeDB|CACHE|SYNC|WEB-CACHE|HISTORY/i.test(t);
  if(logCat==='trace')return /TRACEROUTE|PROBE|AUTO-TRACE|HOP/i.test(t);
  if(logCat==='rf')return /RF|SPLAT|DEM|SNR|RSSI/i.test(t);
  return true;
}
function renderLogs(){
  const box=$('logOut'),mbox=$('modalLogOut'),stick=$('chkFollow').checked;
  const frag=document.createDocumentFragment();
  let cnt=0;
  for(const item of allLines){
    if(!matchCat(item.text))continue;
    const d=document.createElement('div');d.className=clsFor(item.text);d.textContent=item.text;
    frag.appendChild(d);cnt++;
  }
  box.innerHTML='';box.appendChild(frag);
  if(stick)box.scrollTop=box.scrollHeight;
  if($('logModal').classList.contains('open')){
    mbox.innerHTML=box.innerHTML;
    if(stick)mbox.scrollTop=mbox.scrollHeight;
  }
  const metaTxt=`Showing ${cnt} events · Seq #${logSeq}`;
  $('logMeta').textContent=metaTxt;
  const mMeta=$('logModalMeta');
  if(mMeta)mMeta.textContent=`MTU 512 · ${metaTxt}`;
}
function setLogCat(cat){
  logCat=cat||'all';
  document.querySelectorAll('#logFbar .fpill, #modalLogFbar .fpill').forEach(b=>{
    const on=b.getAttribute('data-cat')===logCat;
    b.classList.toggle('active',on);
    b.setAttribute('aria-pressed',String(on));
  });
  renderLogs();
}
function openLogModal(){$('logModal').classList.add('open');renderLogs();}
function closeLogModal(){$('logModal').classList.remove('open');}
async function pollLogs(){
  try{
    const r=await fetch('api/logs?since='+logSeq).then(x=>x.json());
    const lines=r.lines||[];
    if(lines.length){
      for(const item of lines){allLines.push(item);if(item.seq>logSeq)logSeq=item.seq;}
      while(allLines.length>600)allLines.shift();
      renderLogs();
    }else if(r.seq&&!logSeq){
      logSeq=r.seq;
    }
  }catch(e){}
}
$('logOut').addEventListener('scroll',()=>{
  const b=$('logOut');
  $('chkFollow').checked=(b.scrollHeight-b.scrollTop-b.clientHeight)<28;
});
function clearLogView(){allLines=[];$('logOut').innerHTML='';$('modalLogOut').innerHTML='';$('logMeta').textContent='View cleared (waiting for new events...)';}
function copyLogs(){
  const txt=allLines.filter(x=>matchCat(x.text)).map(x=>x.text).join('\n');
  if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(txt).catch(()=>{});
}

function ago(ts){if(!ts)return'never';const s=Math.max(0,Math.floor(Date.now()/1000-ts));if(s<60)return`${s}s ago`;if(s<3600)return`${Math.floor(s/60)}m ago`;return`${Math.floor(s/3600)}h ago`;}

function drawHeaderAndSync(r){
  window._mmOs=r.os||(r.runtime==='docker'?'linux':'windows');
  const sy=r.syncing||{};
  const synRow=(r.available_radios||[]).find(d=>d.state==='syncing')||(r.saved_radios||[]).find(d=>d.state==='syncing');
  const isSync=Boolean(sy.addr||synRow||(r.status&&!/could not|failed|error/i.test(r.status)&&/sync|opening/i.test(r.status)));
  const isConn=Boolean(r.connected);
  const isDisc=String(r.mode||'').toLowerCase()==='disconnected';

  const rtPill=$('rtPill'),rtTxt=$('rtTxt');
  if(r.ble_available){
    rtPill.className='sw-pill live';
    rtTxt.textContent=(window._mmOs==='linux'||r.runtime==='docker')?('Linux BlueZ BLE ('+(r.ble_adapter||'hci0')+') \u00B7 MTU 512'):'Windows Host BLE \u00B7 MTU 512';
  }else{
    rtPill.className='sw-pill warn';
    rtTxt.textContent='Docker Bridge (USB / TCP)';
  }

  const connPill=$('connPill'),connTxt=$('connTxt');
  const syncCard=$('syncCard'),syncTitle=$('syncTitle'),syncPct=$('syncPct'),syncSub=$('syncSub'),syncBar=$('syncBar');
  const activeConn=(r.connected_radios||[]).find(c=>c.role==='active')||(r.connected_radios||[])[0];

  if(isSync){
    const sName=sy.name||(synRow&&synRow.name)||(r.node&&r.node.name)||'Radio';
    const pkts=sy.packets||(synRow&&synRow.packets)||0;
    const pct=syncPctFor(pkts,sy.phase,sy.cached||(synRow&&synRow.cached));
    connPill.className='sw-pill sync';
    connTxt.textContent=`Syncing ${pct}%`;
    syncCard.className='c sync-card is-syncing';
    syncTitle.textContent=`${sy.phase||'Syncing'} ${sName}...`;
    syncPct.textContent=pct+'%';
    syncPct.style.color='var(--sky)';
    syncSub.textContent=`Streaming NodeDB protobuf frames (${pkts} pkts${sy.cached?' · fast-cache':''})`;
    syncBar.className='sw-prog-bar';
    syncBar.style.width=pct+'%';
  }else if(isConn&&activeConn){
    connPill.className='sw-pill live';
    connTxt.textContent='Connected: '+activeConn.name;
    syncCard.className='c sync-card is-live';
    syncTitle.textContent=`Streaming ${activeConn.name}`;
    syncPct.textContent='100%';
    syncPct.style.color='var(--em-txt)';
    syncSub.textContent=`${typeLabel(activeConn)} link active · Radio DB: ${activeConn.radioDb} · Live GPS: ${activeConn.liveGps}`;
    syncBar.className='sw-prog-bar live';
    syncBar.style.width='100%';
  }else if(isDisc){
    connPill.className='sw-pill off';
    connTxt.textContent='Disconnected';
    syncCard.className='c sync-card is-off';
    syncTitle.textContent='Bridge Disconnected';
    syncPct.textContent='0%';
    syncPct.style.color='var(--red)';
    syncSub.textContent='Click Scan BLE, Auto-Connect All, or Connect on any saved radio to resume.';
    syncBar.className='sw-prog-bar idle';
    syncBar.style.width='0%';
  }else{
    connPill.className='sw-pill warn';
    connTxt.textContent='Standby';
    syncCard.className='c sync-card';
    syncTitle.textContent=r.status||'Searching for radios...';
    syncPct.textContent='0%';
    syncPct.style.color='var(--sub)';
    syncSub.textContent='Click Scan BLE or Connect a radio below to begin NodeDB sync.';
    syncBar.className='sw-prog-bar idle';
    syncBar.style.width='0%';
  }

  $('st').innerHTML=`<b>${esc(r.status||'Ready')}</b> <span class="mono" style="margin-left:6px">[${esc(r.mode||'auto')}]</span>`;
  const s=r.stats||{};
  $('stat').textContent=s.mapTotal!==undefined?`Merged NOMAD Map Total: ${s.mapTotal} nodes`:'';

  const regCard=$('swRegionCard');
  if(regCard)regCard.style.display=(isConn&&r.lora_region_unset)?'flex':'none';
  const curErr=String(r.last_connect_error||'').trim();
  if(curErr){
    if(curErr!==dismissedSwErr&&!manualSwNotice){
      showSwNotice(curErr,false,r.last_connect_error_addr||'');
    }
  }else{
    dismissedSwErr='';
    if(!manualSwNotice&&$('swNoticeCard'))$('swNoticeCard').style.display='none';
  }
}

function drawConn(cs){
  window._cn=cs;
  if(!cs.length){$('connBox').innerHTML='<div class="m">No radios currently connected.</div>';return;}
  $('connBox').innerHTML=cs.map((c,i)=>{
    const roleBadge=c.role==='active'?'<span class="b b-act">ACTIVE</span>':'<span class="b b-stb">STANDBY</span>';
    const cacheBadge=c.fastCached?'<span class="b b-cac">CACHED</span>':'';
    const batt=c.battery!==null&&c.battery!==undefined?` &middot; Batt: ${c.battery}%`:'';
    const sats=c.sats!==null&&c.sats!==undefined?` &middot; Sats: ${c.sats}`:'';
    const actBtn=c.role==='active'?'<button type="button" class="g" disabled>Active Radio</button>':`<button type="button" onclick="conn(window._cn[${i}])">Make Active</button>`;
    const rowCls=c.role==='active'?'sw-row active-row':'sw-row standby-row';
    return `<div class="${rowCls}"><div class="sw-row-top"><div class="sw-row-info"><div class="sw-row-name">${esc(c.name)}${roleBadge}${cacheBadge}</div><div class="sw-row-meta mono">${esc(typeLabel(c))} &middot; ${esc(c.address)} &middot; Radio DB: ${c.radioDb} &middot; Live GPS: ${c.liveGps}${batt}${sats}</div></div><div class="btns">${actBtn}<button type="button" class="s" onclick="syncHist(window._cn[${i}].address,this)" title="Pull Store &amp; Forward offline history">Sync History</button><button type="button" class="d" onclick="discOne(window._cn[${i}].address)">Drop</button></div></div></div>`;
  }).join('');
}

function drawAvail(ds){
  window._av=ds;
  if(!ds.length){$('ls').innerHTML='<div class="m">No additional disconnected radios seen in last scan. Click "Scan BLE" to search.</div>';return;}
  const osLinkLbl=(window._mmOs==='linux')?'BlueZ BLE Link Ready':'Windows BLE Link Ready';
  $('ls').innerHTML=ds.map((d,i)=>{
    const isSync=d.state==='syncing';
    const isOff=!isSync&&d.live_now===false&&!d.os_connected;
    const pct=isSync?syncPctFor(d.packets,d.phase,d.cached):0;
    const syn=isSync?`<span class="b b-syn">SYNC ${pct}% (${d.packets||0} pkts)</span>`:'';
    const offBdg=isOff?'<span class="b b-off">OFFLINE</span>':'';
    const cac=d.cached?'<span class="b b-cac">CACHED</span>':'';
    const b=isSync?'<button type="button" class="s" disabled>Connecting...</button>':`<button type="button" onclick="conn(window._av[${i}])">Connect</button>`;
    const sig=d.os_connected?` &middot; <span style="color:#38bdf8">${osLinkLbl}</span>`:(!isOff&&d.rssi?` &middot; RSSI ${d.rssi} dBm`:'');
    const seen=d.seen_ts?` &middot; seen ${ago(d.seen_ts)}`:'';
    const mini=isSync?`<div class="sw-mini-track"><div class="sw-mini-bar" style="width:${pct}%"></div></div>`:'';
    return `<div class="r sw-row${isSync?' sync-row':''}"><div class="sw-row-top"><div class="sw-row-info"><div class="sw-row-name">${esc(d.name)}${syn}${offBdg}${cac}</div><div class="sw-row-meta mono">${esc(typeLabel(d))} &middot; ${esc(d.address)}${sig}${seen}</div></div><div class="btns">${b}</div></div>${mini}</div>`;
  }).join('');
}

function drawUsbAndTcp(r){
  const seen={};
  const all=[].concat(r.connected_radios||[],r.available_radios||[],r.saved_radios||[]);
  const unique=[];
  for(const item of all){
    const key=String(item.address||'').toLowerCase();
    if(!key||seen[key])continue;
    seen[key]=true;
    unique.push(item);
  }
  const tcpItems=unique.filter(x=>isTcpAddr(x.address));
  window._tcp=tcpItems;
  const tcpBox=$('tcpBox');
  if(!tcpItems.length){
    tcpBox.innerHTML='';
  }else{
    tcpBox.innerHTML=tcpItems.map((x,i)=>{
      const isAct=x.role==='active'||x.state==='active';
      const isStb=x.role==='standby'||x.state==='standby';
      const bdg=isAct?'<span class="b b-act">ACTIVE</span>':(isStb?'<span class="b b-stb">STANDBY</span>':(x.state==='syncing'?'<span class="b b-syn">SYNCING</span>':'<span class="b b-off">SAVED</span>'));
      const syncBtn=(isAct||isStb)?`<button type="button" class="s" onclick="syncHist(window._tcp[${i}].address,this)" title="Pull Store &amp; Forward offline history">Sync History</button>`:'';
      const actBtn=(isAct||isStb)?`<button type="button" class="d" onclick="discOne(window._tcp[${i}].address)">Drop</button>`:`<button type="button" onclick="conn({type:'usb',address:window._tcp[${i}].address,name:window._tcp[${i}].name})">Connect</button>`;
      return `<div class="sw-row${isAct?' active-row':''}"><div class="sw-row-top"><div class="sw-row-info"><div class="sw-row-name">${esc(x.name)}${bdg}</div><div class="sw-row-meta mono">TCP &middot; ${esc(x.address)}</div></div><div class="btns">${syncBtn}${actBtn}</div></div></div>`;
    }).join('');
  }

  const usbItems=unique.filter(x=>String(x.type||'').toLowerCase()==='usb'&&!isTcpAddr(x.address));
  window._usb=usbItems;
  const usbBadge=$('usbBadge'),usbBody=$('usbBody');
  if(!usbItems.length){
    usbBadge.className='sw-pill';
    usbBadge.textContent='Standby';
    usbBody.textContent='Plug a Meshtastic radio via USB-C cable (CP210x / CH340 / CDC) to bridge directly over serial.';
  }else{
    const liveCnt=usbItems.filter(x=>x.role==='active'||x.role==='standby'||x.state==='active'||x.state==='standby').length;
    usbBadge.className=liveCnt?'sw-pill live':'sw-pill sync';
    usbBadge.textContent=liveCnt?`${liveCnt} Connected`:`${usbItems.length} Detected`;
    usbBody.innerHTML=usbItems.map((u,i)=>{
      const isAct=u.role==='active'||u.state==='active';
      const isStb=u.role==='standby'||u.state==='standby';
      const bdg=isAct?'<span class="b b-act">ACTIVE</span>':(isStb?'<span class="b b-stb">STANDBY</span>':(u.state==='syncing'?'<span class="b b-syn">SYNCING</span>':'<span class="b b-off">READY</span>'));
      const syncBtn=(isAct||isStb)?`<button type="button" class="s" onclick="syncHist(window._usb[${i}].address,this)" title="Pull Store &amp; Forward offline history">Sync History</button>`:'';
      const actBtn=(isAct||isStb)?`<button type="button" class="d" onclick="discOne(window._usb[${i}].address)">Drop</button>`:`<button type="button" onclick="conn({type:'usb',address:window._usb[${i}].address,name:window._usb[${i}].name})">Connect</button>`;
      return `<div class="sw-row${isAct?' active-row':''}"><div class="sw-row-top"><div class="sw-row-info"><div class="sw-row-name">${esc(u.name)}${bdg}</div><div class="sw-row-meta mono">USB &middot; ${esc(u.address)}</div></div><div class="btns">${syncBtn}${actBtn}</div></div></div>`;
    }).join('');
  }
}

function drawSaved(sv){
  window._sv=sv;
  if(!sv.length){$('savedBox').innerHTML='<div class="m" style="padding-top:8px">No saved radios or cache entries.</div>';return;}
  $('savedBox').innerHTML=sv.map((x,i)=>{
    const isSync=x.state==='syncing';
    const pct=isSync?syncPctFor(0,'Syncing',x.cached):0;
    const stBadge=x.state==='active'?'<span class="b b-act">ACTIVE</span>':(x.state==='standby'?'<span class="b b-stb">STANDBY</span>':(isSync?'<span class="b b-syn">SYNCING</span>':'<span class="b b-off">OFFLINE</span>'));
    const cInfo=x.cached?`Cache: ${x.cachedNodes} nodes, ${x.cachedChannels} ch, ${x.cachedMessages||0} msgs (updated ${ago(x.cacheUpdated)})`:'Cache: empty (next connect runs full sync)';
    const connBtn=(x.state==='offline')?`<button type="button" onclick="conn(window._sv[${i}])">Connect</button>`:'';
    const clrBtn=x.cached?`<button type="button" class="w" onclick="clearCache(window._sv[${i}].address)">Clear Cache</button>`:'';
    const mini=isSync?`<div class="sw-mini-track"><div class="sw-mini-bar" style="width:${pct}%"></div></div>`:'';
    const rowCls='r sw-row'+(x.state==='active'?' active-row':(x.state==='standby'?' standby-row':(isSync?' sync-row':'')));
    return `<div class="${rowCls}"><div class="sw-row-top"><div class="sw-row-info"><div class="sw-row-name">${esc(x.name)}${stBadge}</div><div class="sw-row-meta mono">${esc(typeLabel(x))} &middot; ${esc(x.address)} &middot; ${cInfo}</div></div><div class="btns">${connBtn}<button type="button" class="s" onclick="fillEdit(${i})">Edit</button>${clrBtn}<button type="button" class="d" onclick="removeSaved(window._sv[${i}].address)">Remove</button></div></div>${mini}</div>`;
  }).join('');
}

async function poll(){
  try{
    const r=await fetch('api/status').then(x=>x.json());
    drawHeaderAndSync(r);
    drawConn(r.connected_radios||[]);
    drawAvail(r.available_radios||[]);
    drawUsbAndTcp(r);
    drawSaved(r.saved_radios||[]);
    if(r.ble_available&&!window._mmAutoScannedFresh&&!(r.connected_radios||[]).length&&!(r.available_radios||[]).length&&!(r.saved_radios||[]).length){window._mmAutoScannedFresh=true;scan();}
  }catch(e){}
}

function fillEdit(i){
  const x=window._sv[i];if(!x)return;
  $('inName').value=x.name;
  $('inType').value=isTcpAddr(x.address)?'tcp':(x.type||'ble');
  $('inAddr').value=x.address;
  $('inName').focus();
}
async function connectPhoneRelay(){
  $('mmTcpHost').value='127.0.0.1:4403';
  if(!$('mmTcpName').value.trim())$('mmTcpName').value='Phone Relay (:4403)';
  await connectTcpNode();
}
async function connectUsbAuto(){
  const btn=$('btnConnectUsb');
  if(btn){btn.disabled=true;btn.textContent='Probing USB...';}
  try{
    const r=await fetch('api/scan').then(x=>x.json());
    const all=[].concat(r.connected_radios||[],r.available_radios||[],r.saved_radios||[]);
    const usb=all.find(x=>String(x.type||'').toLowerCase()==='usb'&&!isTcpAddr(x.address));
    if(usb){
      await conn({type:'usb',address:usb.address,name:usb.name});
    }else{
      $('inType').value='usb';
      $('inAddr').placeholder='COM3 or /dev/ttyACM0';
      $('inAddr').focus();
      $('usbBody').textContent='No USB serial port detected yet. Plug in USB-C OTG / CP210x / CH340 or enter COMx / /dev/ttyACM0 below.';
    }
  }catch(e){}
  finally{
    if(btn){btn.disabled=false;btn.textContent='Connect USB';}
    poll();
  }
}
async function sendBridgePing(){
  const btn=$('btnModalSendPing');
  if(btn)btn.disabled=true;
  try{
    await fetch('api/ping',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
    setTimeout(pollLogs,150);
  }catch(e){}
  finally{if(btn)btn.disabled=false;}
}
async function connectTcpNode(){
  const h=$('mmTcpHost').value.trim();if(!h)return;
  const n=$('mmTcpName').value.trim()||('TCP '+h);
  const clean=h.replace(/^(tcp:|\/dev\/tcp\/)/i,'').replace(/\/+$/,'');
  if(!clean)return;
  const ad='/dev/tcp/'+clean;
  await fetch('api/known/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:'usb',address:ad,name:n})});
  await fetch('api/connect',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:'usb',address:ad,name:n})});
  $('mmTcpHost').value='';
  poll();
}
async function saveManual(){
  const name=$('inName').value.trim(),rawType=$('inType').value;
  let address=$('inAddr').value.trim();
  if(!address)return;
  let rtype=rawType;
  if(rawType==='tcp'||isTcpAddr(address)){
    const clean=address.replace(/^(tcp:|\/dev\/tcp\/)/i,'').replace(/\/+$/,'');
    address='/dev/tcp/'+clean;
    rtype='usb';
  }
  await fetch('api/known/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:name||address,type:rtype,address})});
  $('inName').value='';$('inAddr').value='';poll();
}
async function clearCache(addr){
  await fetch('api/cache/clear',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(addr?{address:addr}:{all:true})});poll();
}
async function removeSaved(addr){
  await fetch('api/known/remove',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({address:addr})});poll();
}
async function scan(){
  const b=$('sb');b.disabled=true;b.textContent='Scanning...';
  try{await fetch('api/scan');await poll();}
  finally{b.disabled=false;b.innerHTML='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg><span>Scan BLE</span>';}
}
async function conn(o){
  const payload=Object.assign({},o||{});
  if(isTcpAddr(payload.address))payload.type='usb';
  await fetch('api/connect',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
  poll();
}
async function discAll(){await fetch('api/disconnect',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});poll();}
async function syncHist(addr,btn){
  const msgEl=$('syncHistMsg');
  const prevTxt=btn?btn.textContent:'';
  if(btn){btn.disabled=true;btn.textContent='Syncing...';}
  if(msgEl){msgEl.style.display='block';msgEl.style.color='var(--sky)';msgEl.textContent='Syncing history & combining cached chats...';}
  try{
    const r=await fetch('api/history/sync',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(addr?{address:addr}:{})});
    let d=null;try{d=await r.json();}catch(_){}
    const ok=Boolean(r.ok&&d&&d.ok!==false);
    const txt=(d&&(d.warning||d.message||d.error))||(ok?'History sync requested':'History sync failed');
    if(msgEl){
      msgEl.style.display='block';
      msgEl.style.color=ok?(d&&d.warning?'var(--amb)':'var(--em-txt)'):'var(--red)';
      msgEl.textContent=txt;
    }
    try{
      if(window.parent&&window.parent!==window){
        window.parent.postMessage({type:'meshmaps-chats-updated',address:addr||'',combinedChats:(d&&d.combinedChats)||0},window.location.origin);
      }
    }catch(_){}
  }catch(e){
    if(msgEl){msgEl.style.display='block';msgEl.style.color='var(--red)';msgEl.textContent='History sync failed: '+(e.message||e);}
  }finally{
    if(btn){btn.disabled=false;btn.textContent=prevTxt||'Sync History';}
    setTimeout(poll,900);
    setTimeout(poll,2500);
  }
}
async function discOne(addr){await fetch('api/disconnect',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({address:addr})});poll();}

poll();pollLogs();setInterval(poll,1500);setInterval(pollLogs,1000);
</script><script src="api/pin-ui.js?v=20261129_193111"></script>
</body></html>"""

_RADIO_CONFIG_SCHEMAS = {
    "device": ("device", (
        ("role", "role", "int", (), None),
        ("serialEnabled", "serial_enabled", "bool", (), None),
        ("buttonGpio", "button_gpio", "uint", (), None),
        ("buzzerGpio", "buzzer_gpio", "uint", (), None),
        ("rebroadcastMode", "rebroadcast_mode", "int", (), None),
        ("nodeInfoBroadcastSecs", "node_info_broadcast_secs", "uint", (), 10800),
        ("doubleTapAsButtonPress", "double_tap_as_button_press", "bool", (), None),
        ("isManaged", "is_managed", "bool", (), None),
        ("disableTripleClick", "disable_triple_click", "bool", (), None),
        ("tzdef", "tzdef", "str", (), None),
        ("ledHeartbeatDisabled", "led_heartbeat_disabled", "bool", (), None),
        ("buzzerMode", "buzzer_mode", "int", (), None),
    )),
    "position": ("position", (
        ("positionBroadcastSecs", "position_broadcast_secs", "uint", (), None),
        ("smartPositionEnabled", "position_broadcast_smart_enabled", "bool", ("positionBroadcastSmartEnabled",), None),
        ("fixedPosition", "fixed_position", "bool", (), None),
        ("gpsEnabled", "gps_enabled", "bool", (), None),
        ("gpsUpdateInterval", "gps_update_interval", "uint", (), 120),
        ("gpsAttemptTime", "gps_attempt_time", "uint", (), None),
        ("positionFlags", "position_flags", "uint", (), None),
        ("rxGpio", "rx_gpio", "uint", (), None),
        ("txGpio", "tx_gpio", "uint", (), None),
        ("broadcastSmartMinimumDistance", "broadcast_smart_minimum_distance", "uint", (), None),
        ("broadcastSmartMinimumIntervalSecs", "broadcast_smart_minimum_interval_secs", "uint", (), None),
        ("gpsEnGpio", "gps_en_gpio", "uint", (), None),
        ("gpsMode", "gps_mode", "int", (), None),
    )),
    "power": ("power", (
        ("isPowerSaving", "is_power_saving", "bool", (), None),
        ("onBatteryShutdownAfterSecs", "on_battery_shutdown_after_secs", "uint", (), None),
        ("adcMultiplierOverride", "adc_multiplier_override", "float", (), None),
        ("waitBluetoothSecs", "wait_bluetooth_secs", "uint", (), None),
        ("sdsSecs", "sds_secs", "uint", (), None),
        ("lsSecs", "ls_secs", "uint", (), None),
        ("minWakeSecs", "min_wake_secs", "uint", (), None),
        ("deviceBatteryInaAddress", "device_battery_ina_address", "uint", (), None),
    )),
    "network": ("network", (
        ("wifiEnabled", "wifi_enabled", "bool", (), None),
        ("wifiSsid", "wifi_ssid", "str", (), None),
        ("wifiPsk", "wifi_psk", "str", (), None),
        ("ntpServer", "ntp_server", "str", (), None),
        ("ethEnabled", "eth_enabled", "bool", (), None),
        ("addressMode", "address_mode", "int", (), None),
        ("ipv4Config", "ipv4_config", "ipv4", (), None),
        ("rsyslogServer", "rsyslog_server", "str", (), None),
        ("enabledProtocols", "enabled_protocols", "uint", (), None),
        ("ipv6Enabled", "ipv6_enabled", "bool", (), None),
    )),
    "display": ("display", (
        ("screenOnSecs", "screen_on_secs", "uint", (), None),
        ("gpsFormat", "gps_format", "int", (), None),
        ("autoScreenCarouselSecs", "auto_screen_carousel_secs", "uint", (), None),
        ("compassNorthTop", "compass_north_top", "bool", (), None),
        ("flipScreen", "flip_screen", "bool", (), None),
        ("units", "units", "int", (), None),
        ("oled", "oled", "int", (), None),
        ("displaymode", "displaymode", "int", ("displayMode",), None),
        ("headingBold", "heading_bold", "bool", (), None),
        ("wakeOnTapOrMotion", "wake_on_tap_or_motion", "bool", (), None),
        ("compassOrientation", "compass_orientation", "int", (), None),
        ("use12hClock", "use_12h_clock", "bool", (), None),
        ("useLongNodeName", "use_long_node_name", "bool", (), None),
        ("enableMessageBubbles", "enable_message_bubbles", "bool", (), None),
    )),
    "lora": ("lora", (
        ("usePreset", "use_preset", "bool", (), None),
        ("modemPreset", "modem_preset", "int", (), None),
        ("bandwidth", "bandwidth", "uint", (), None),
        ("spreadFactor", "spread_factor", "uint", (), None),
        ("codingRate", "coding_rate", "uint", (), None),
        ("frequencyOffset", "frequency_offset", "float", (), None),
        ("region", "region", "int", (), None),
        ("hopLimit", "hop_limit", "hop_limit", (), 3),
        ("txEnabled", "tx_enabled", "bool", (), None),
        ("txPower", "tx_power", "int", (), None),
        ("channelNum", "channel_num", "uint", (), None),
        ("overrideDutyCycle", "override_duty_cycle", "bool", (), None),
        ("sx126xRxBoostedGain", "sx126x_rx_boosted_gain", "bool", (), None),
        ("overrideFrequency", "override_frequency", "float", (), None),
        ("paFanDisabled", "pa_fan_disabled", "bool", (), None),
        ("ignoreIncoming", "ignore_incoming", "uint_list", (), None),
        ("ignoreMqtt", "ignore_mqtt", "bool", (), None),
        ("configOkToMqtt", "config_ok_to_mqtt", "bool", (), None),
        ("femLnaMode", "fem_lna_mode", "int", (), None),
        ("serialHalOnly", "serial_hal_only", "bool", (), None),
    )),
    "bluetooth": ("bluetooth", (
        ("enabled", "enabled", "bool", (), None),
        ("mode", "mode", "int", (), None),
        ("fixedPin", "fixed_pin", "uint", (), None),
    )),
    "security": ("security", (
        ("isManaged", "is_managed", "bool", (), None),
        ("serialEnabled", "serial_enabled", "bool", (), None),
        ("debugLogApiEnabled", "debug_log_api_enabled", "bool", (), None),
        ("adminChannelEnabled", "admin_channel_enabled", "bool", (), None),
    )),
}

_MODULE_CONFIG_SCHEMAS = {
    "mqtt": ("mqtt", (
        ("enabled", "enabled", "bool", (), None),
        ("address", "address", "str", (), "mqtt.meshtastic.org"),
        ("username", "username", "str", (), None),
        ("password", "password", "str", (), None),
        ("encryptionEnabled", "encryption_enabled", "bool", (), None),
        ("jsonEnabled", "json_enabled", "bool", (), None),
        ("tlsEnabled", "tls_enabled", "bool", (), None),
        ("root", "root", "str", (), None),
        ("proxyToClientEnabled", "proxy_to_client_enabled", "bool", (), None),
        ("mapReportingEnabled", "map_reporting_enabled", "bool", (), None),
        ("mapReportSettings", "map_report_settings", "map_report", (), None),
    )),
    "serial": ("serial", (
        ("enabled", "enabled", "bool", (), None),
        ("echo", "echo", "bool", (), None),
        ("rxd", "rxd", "uint", (), None),
        ("txd", "txd", "uint", (), None),
        ("baud", "baud", "int", (), None),
        ("timeout", "timeout", "uint", (), None),
        ("mode", "mode", "int", (), None),
        ("overrideConsoleSerialPort", "override_console_serial_port", "bool", (), None),
    )),
    "externalNotification": ("external_notification", (
        ("enabled", "enabled", "bool", (), None),
        ("outputMs", "output_ms", "uint", (), None),
        ("output", "output", "uint", (), None),
        ("active", "active", "bool", (), None),
        ("alertMessage", "alert_message", "bool", (), None),
        ("alertBell", "alert_bell", "bool", (), None),
        ("usePwm", "use_pwm", "bool", (), None),
        ("outputVibra", "output_vibra", "uint", (), None),
        ("outputBuzzer", "output_buzzer", "uint", (), None),
        ("alertMessageVibra", "alert_message_vibra", "bool", (), None),
        ("alertMessageBuzzer", "alert_message_buzzer", "bool", (), None),
        ("alertBellVibra", "alert_bell_vibra", "bool", (), None),
        ("alertBellBuzzer", "alert_bell_buzzer", "bool", (), None),
        ("nagTimeout", "nag_timeout", "uint", (), None),
        ("useI2sAsBuzzer", "use_i2s_as_buzzer", "bool", (), None),
    )),
    "storeForward": ("store_forward", (
        ("enabled", "enabled", "bool", (), None),
        ("heartbeat", "heartbeat", "bool", (), None),
        ("records", "records", "uint", (), None),
        ("historyReturnMax", "history_return_max", "uint", (), None),
        ("historyReturnWindow", "history_return_window", "uint", (), None),
        ("isServer", "is_server", "bool", (), None),
    )),
    "rangeTest": ("range_test", (
        ("enabled", "enabled", "bool", (), None),
        ("sender", "sender", "uint", (), None),
        ("save", "save", "bool", (), None),
        ("clearOnReboot", "clear_on_reboot", "bool", (), None),
    )),
    "telemetry": ("telemetry", (
        ("deviceUpdateInterval", "device_update_interval", "uint", (), 1800),
        ("environmentUpdateInterval", "environment_update_interval", "uint", (), None),
        ("environmentMeasurementEnabled", "environment_measurement_enabled", "bool", (), None),
        ("environmentScreenEnabled", "environment_screen_enabled", "bool", (), None),
        ("environmentDisplayFahrenheit", "environment_display_fahrenheit", "bool", (), None),
        ("airQualityEnabled", "air_quality_enabled", "bool", (), None),
        ("airQualityInterval", "air_quality_interval", "uint", (), None),
        ("powerMeasurementEnabled", "power_measurement_enabled", "bool", (), None),
        ("powerUpdateInterval", "power_update_interval", "uint", (), None),
        ("powerScreenEnabled", "power_screen_enabled", "bool", (), None),
        ("healthMeasurementEnabled", "health_measurement_enabled", "bool", (), None),
        ("healthUpdateInterval", "health_update_interval", "uint", (), None),
        ("healthScreenEnabled", "health_screen_enabled", "bool", (), None),
        ("deviceTelemetryEnabled", "device_telemetry_enabled", "bool", (), None),
        ("airQualityScreenEnabled", "air_quality_screen_enabled", "bool", (), None),
    )),
    "cannedMessage": ("canned_message", (
        ("rotary1Enabled", "rotary1_enabled", "bool", (), None),
        ("inputbrokerPinA", "inputbroker_pin_a", "uint", (), None),
        ("inputbrokerPinB", "inputbroker_pin_b", "uint", (), None),
        ("inputbrokerPinPress", "inputbroker_pin_press", "uint", (), None),
        ("inputbrokerEventCw", "inputbroker_event_cw", "int", (), None),
        ("inputbrokerEventCcw", "inputbroker_event_ccw", "int", (), None),
        ("inputbrokerEventPress", "inputbroker_event_press", "int", (), None),
        ("updown1Enabled", "updown1_enabled", "bool", (), None),
        ("enabled", "enabled", "bool", (), None),
        ("allowInputSource", "allow_input_source", "str", (), None),
        ("sendBell", "send_bell", "bool", (), None),
    )),
    "audio": ("audio", (
        ("codec2Enabled", "codec2_enabled", "bool", (), None),
        ("pttPin", "ptt_pin", "uint", (), None),
        ("bitrate", "bitrate", "int", (), None),
        ("i2sWs", "i2s_ws", "uint", (), None),
        ("i2sSd", "i2s_sd", "uint", (), None),
        ("i2sDin", "i2s_din", "uint", (), None),
        ("i2sSck", "i2s_sck", "uint", (), None),
    )),
    "remoteHardware": ("remote_hardware", (
        ("enabled", "enabled", "bool", (), None),
        ("allowUndefinedPinAccess", "allow_undefined_pin_access", "bool", (), None),
        ("availablePins", "available_pins", "hw_pins", (), None),
    )),
    "neighborInfo": ("neighbor_info", (
        ("enabled", "enabled", "bool", (), None),
        ("updateInterval", "update_interval", "uint", (), None),
        ("transmitOverLora", "transmit_over_lora", "bool", (), None),
    )),
    "ambientLighting": ("ambient_lighting", (
        ("ledState", "led_state", "bool", (), None),
        ("current", "current", "uint", (), None),
        ("red", "red", "uint", (), None),
        ("green", "green", "uint", (), None),
        ("blue", "blue", "uint", (), None),
    )),
    "detectionSensor": ("detection_sensor", (
        ("enabled", "enabled", "bool", (), None),
        ("minimumBroadcastSecs", "minimum_broadcast_secs", "uint", (), None),
        ("stateBroadcastSecs", "state_broadcast_secs", "uint", (), None),
        ("sendBell", "send_bell", "bool", (), None),
        ("name", "name", "str", (), None),
        ("monitorPin", "monitor_pin", "uint", (), None),
        ("detectionTriggerType", "detection_trigger_type", "int", (), None),
        ("usePullup", "use_pullup", "bool", (), None),
    )),
    "paxcounter": ("paxcounter", (
        ("enabled", "enabled", "bool", (), None),
        ("paxcounterUpdateInterval", "paxcounter_update_interval", "uint", (), None),
        ("wifiThreshold", "wifi_threshold", "int", (), None),
        ("bleThreshold", "ble_threshold", "int", (), None),
    )),
}

def _parse_ipv4_u32(val):
    if val is None or val == "":
        return 0
    if isinstance(val, bool):
        raise ValueError("Invalid IPv4 value")
    if isinstance(val, int):
        if 0 <= val <= 0xFFFFFFFF:
            return val
        raise ValueError("IPv4 integer out of range")
    if isinstance(val, float):
        if not math.isfinite(val) or not val.is_integer() or val < 0 or val > 0xFFFFFFFF:
            raise ValueError("Invalid IPv4 value")
        return int(val)
    s = str(val).strip()
    if not s:
        return 0
    if s.isdigit():
        n = int(s)
        if 0 <= n <= 0xFFFFFFFF:
            return n
        raise ValueError("IPv4 integer out of range")
    import ipaddress
    octets = ipaddress.IPv4Address(s).packed
    return octets[0] | (octets[1] << 8) | (octets[2] << 16) | (octets[3] << 24)

def _format_ipv4_u32(val):
    v = int(val or 0) & 0xFFFFFFFF
    if v == 0:
        return ""
    return f"{v & 0xff}.{(v >> 8) & 0xff}.{(v >> 16) & 0xff}.{(v >> 24) & 0xff}"

def _coerce_int_checked(raw, key, min_val, max_val):
    if isinstance(raw, bool) or raw is None:
        raise ValueError(f"Field '{key}' must be an integer")
    if isinstance(raw, float):
        if not math.isfinite(raw) or not raw.is_integer():
            raise ValueError(f"Field '{key}' must be a finite integer")
        v = int(raw)
    elif isinstance(raw, int):
        v = raw
    elif isinstance(raw, str):
        s = raw.strip()
        if not s:
            raise ValueError(f"Field '{key}' must be an integer")
        if "." in s or "e" in s.lower() or "inf" in s.lower() or "nan" in s.lower():
            f = float(s)
            if not math.isfinite(f) or not f.is_integer():
                raise ValueError(f"Field '{key}' must be a finite integer")
            v = int(f)
        else:
            v = int(s, 10)
    else:
        raise ValueError(f"Field '{key}' must be an integer")
    if v < min_val or v > max_val:
        raise ValueError(f"Field '{key}' out of range [{min_val}, {max_val}]")
    return v

def _has_proto_field(msg, pattr):
    if msg is None or not hasattr(msg, pattr):
        return False
    desc = getattr(msg, "DESCRIPTOR", None)
    if desc is not None and hasattr(desc, "fields_by_name"):
        return pattr in desc.fields_by_name
    return True

def _read_proto_section(msg, fields_spec):
    out = {}
    for jkey, pattr, kind, _aliases, fb_zero in fields_spec:
        if not _has_proto_field(msg, pattr):
            continue
        raw = getattr(msg, pattr)
        if kind == "bool":
            out[jkey] = bool(raw)
        elif kind in ("int", "uint", "hop_limit"):
            v = int(raw or 0)
            if fb_zero is not None and v == 0:
                v = fb_zero
            out[jkey] = v
        elif kind == "float":
            out[jkey] = round(float(raw or 0.0), 6)
        elif kind == "str":
            s = str(raw or "")
            if fb_zero is not None and not s:
                s = fb_zero
            out[jkey] = s
        elif kind == "ipv4":
            out[jkey] = {
                "ip": _format_ipv4_u32(getattr(raw, "ip", 0)),
                "gateway": _format_ipv4_u32(getattr(raw, "gateway", 0)),
                "subnet": _format_ipv4_u32(getattr(raw, "subnet", 0)),
                "dns": _format_ipv4_u32(getattr(raw, "dns", 0)),
            }
        elif kind == "uint_list":
            out[jkey] = [int(x) & 0xFFFFFFFF for x in (list(raw or []))]
        elif kind == "map_report":
            out[jkey] = {
                "publishIntervalSecs": int(getattr(raw, "publish_interval_secs", 0) or 0),
                "positionPrecision": int(getattr(raw, "position_precision", 0) or 0),
                "shouldReportLocation": bool(getattr(raw, "should_report_location", False)),
            }
        elif kind == "hw_pins":
            pins_out = []
            for p_item in (list(raw or [])):
                pins_out.append({
                    "gpioPin": int(getattr(p_item, "gpio_pin", 0) or 0),
                    "name": str(getattr(p_item, "name", "") or ""),
                    "type": int(getattr(p_item, "type", 0) or 0),
                })
            out[jkey] = pins_out
    return out

def _validate_and_coerce_section(payload, fields_spec):
    updates = []
    for jkey, pattr, kind, aliases, _fb in fields_spec:
        src_key = None
        if jkey in payload:
            src_key = jkey
        else:
            for al in aliases:
                if al in payload:
                    src_key = al
                    break
        if src_key is None:
            continue
        raw = payload[src_key]
        if kind == "bool":
            updates.append((pattr, kind, bool(raw)))
        elif kind == "int":
            updates.append((pattr, kind, _coerce_int_checked(raw, src_key, -0x80000000, 0x7FFFFFFF)))
        elif kind == "uint":
            updates.append((pattr, kind, _coerce_int_checked(raw, src_key, 0, 0xFFFFFFFF)))
        elif kind == "hop_limit":
            v_hl = _coerce_int_checked(raw, src_key, 0, 0xFFFFFFFF)
            updates.append((pattr, kind, max(0, min(7, v_hl))))
        elif kind == "float":
            if isinstance(raw, bool) or raw is None:
                raise ValueError(f"Field '{src_key}' must be a number")
            fval = float(raw)
            if not math.isfinite(fval):
                raise ValueError(f"Field '{src_key}' must be finite")
            updates.append((pattr, kind, fval))
        elif kind == "str":
            updates.append((pattr, kind, str(raw or "")))
        elif kind == "ipv4":
            if not isinstance(raw, dict):
                raise ValueError(f"Field '{src_key}' must be an object")
            ip_map = {}
            for k4 in ("ip", "gateway", "subnet", "dns"):
                if k4 in raw:
                    ip_map[k4] = _parse_ipv4_u32(raw[k4])
            updates.append((pattr, kind, ip_map))
        elif kind == "uint_list":
            if not isinstance(raw, list):
                raise ValueError(f"Field '{src_key}' must be a list")
            if len(raw) > 3:
                raise ValueError(f"Field '{src_key}' supports at most 3 entries")
            vals = []
            for item in raw:
                if isinstance(item, str) and item.strip().startswith("!"):
                    n_v = meshweb_hub._node_id_to_num(item.strip())
                    if n_v is None or n_v == 0xFFFFFFFF:
                        raise ValueError(f"Invalid node ID in '{src_key}': {item!r}")
                    vals.append(int(n_v) & 0xFFFFFFFF)
                else:
                    vals.append(_coerce_int_checked(item, src_key, 0, 0xFFFFFFFF))
            updates.append((pattr, kind, vals))
        elif kind == "map_report":
            if not isinstance(raw, dict):
                raise ValueError(f"Field '{src_key}' must be an object")
            mr_map = {}
            if "publishIntervalSecs" in raw:
                mr_map["publish_interval_secs"] = _coerce_int_checked(raw["publishIntervalSecs"], f"{src_key}.publishIntervalSecs", 0, 0xFFFFFFFF)
            if "positionPrecision" in raw:
                mr_map["position_precision"] = max(0, min(32, _coerce_int_checked(raw["positionPrecision"], f"{src_key}.positionPrecision", 0, 0xFFFFFFFF)))
            if "shouldReportLocation" in raw:
                mr_map["should_report_location"] = bool(raw["shouldReportLocation"])
            updates.append((pattr, kind, mr_map))
        elif kind == "hw_pins":
            if not isinstance(raw, list):
                raise ValueError(f"Field '{src_key}' must be a list")
            if len(raw) > 8:
                raise ValueError(f"Field '{src_key}' supports at most 8 pins")
            pins_in = []
            for p_idx, p_obj in enumerate(raw):
                if not isinstance(p_obj, dict):
                    raise ValueError(f"Field '{src_key}[{p_idx}]' must be an object")
                gpio_raw = p_obj.get("gpioPin", p_obj.get("gpio_pin", 0))
                gpio_v = _coerce_int_checked(0 if gpio_raw is None else gpio_raw, f"{src_key}[{p_idx}].gpioPin", 0, 0xFFFFFFFF)
                type_raw = p_obj.get("type", 0)
                type_v = _coerce_int_checked(0 if type_raw is None else type_raw, f"{src_key}[{p_idx}].type", 0, 0xFFFFFFFF)
                name_v = str(p_obj.get("name") or "")[:15]
                pins_in.append({"gpio_pin": gpio_v, "name": name_v, "type": type_v})
            updates.append((pattr, kind, pins_in))
    return updates

def _apply_section_updates(msg, updates):
    for pattr, kind, val in updates:
        if not _has_proto_field(msg, pattr):
            continue
        if kind == "ipv4":
            ic = getattr(msg, pattr)
            for k4, iv in val.items():
                if _has_proto_field(ic, k4):
                    setattr(ic, k4, iv)
        elif kind == "uint_list":
            rep = getattr(msg, pattr)
            del rep[:]
            rep.extend(val)
        elif kind == "map_report":
            mr = getattr(msg, pattr)
            for k_mr, v_mr in val.items():
                if _has_proto_field(mr, k_mr):
                    setattr(mr, k_mr, v_mr)
        elif kind == "hw_pins":
            rep_pins = getattr(msg, pattr)
            del rep_pins[:]
            for p_d in val:
                new_p = rep_pins.add()
                if hasattr(new_p, "gpio_pin"):
                    new_p.gpio_pin = p_d["gpio_pin"]
                if hasattr(new_p, "name"):
                    new_p.name = p_d["name"]
                if hasattr(new_p, "type"):
                    new_p.type = p_d["type"]
        else:
            setattr(msg, pattr, val)

def _extract_security_keys(sec_msg):
    pub_b = bytes(getattr(sec_msg, "public_key", b"") or b"")
    priv_b = bytes(getattr(sec_msg, "private_key", b"") or b"")
    admin_l = list(getattr(sec_msg, "admin_key", None) or [])
    return {
        "publicKey": base64.b64encode(pub_b).decode("ascii") if pub_b else "",
        "privateKey": "",
        "hasPrivateKey": bool(priv_b),
        "adminKeys": [base64.b64encode(bytes(k)).decode("ascii") for k in admin_l if k],
    }

def _read_metadata_dict(md_obj):
    if md_obj is None:
        return None
    out = {}
    fw = str(getattr(md_obj, "firmware_version", "") or "")
    if fw:
        out["firmwareVersion"] = fw
    dsv = int(getattr(md_obj, "device_state_version", 0) or 0)
    if dsv:
        out["deviceStateVersion"] = dsv
    hw = getattr(md_obj, "hw_model", None)
    if hw is not None:
        hw_s = decode_hw_name(hw)
        if hw_s:
            out["hwModel"] = hw_s
    for j_k, p_k in (
        ("hasWifi", "hasWifi"),
        ("hasBluetooth", "hasBluetooth"),
        ("hasPKC", "hasPKC"),
        ("canShutdown", "canShutdown"),
    ):
        if hasattr(md_obj, p_k):
            out[j_k] = bool(getattr(md_obj, p_k))
    return out or None

def _send_admin_fallback(ln, admin_msg):
    if hasattr(ln, "ensureSessionKey"):
        try:
            ln.ensureSessionKey()
        except Exception:
            pass
    if not hasattr(ln, "_sendAdmin"):
        return False
    on_resp = None
    if hasattr(ln, "iface") and ln is not getattr(ln.iface, "localNode", None):
        on_resp = getattr(ln, "onAckNak", None)
    ln._sendAdmin(admin_msg, onResponse=on_resp)
    return True

def _is_self_reply_target_for_radio(ad, sess, iface, reply_id):
    rid = int(reply_id) & 0xFFFFFFFF
    if rid <= 0:
        return False
    my_num = None
    try:
        if iface is not None:
            if hasattr(iface, "getMyNodeInfo"):
                my_num = (iface.getMyNodeInfo() or {}).get("num")
            if not my_num and getattr(iface, "myInfo", None) is not None:
                my_num = getattr(iface.myInfo, "my_node_num", None)
    except Exception:
        my_num = None
    my_num_i = (int(my_num) & 0xFFFFFFFF) if my_num else None
    ad_norm = norm_addr(ad)
    if not my_num_i:
        info = (sess or {}).get("info") or {}
        fb_num = meshweb_hub._node_id_to_num(
            info.get("node_num")
            or info.get("my_num")
            or (sess or {}).get("node_num")
            or (sess or {}).get("my_num")
            or info.get("node_id")
            or info.get("my_id")
        )
        ce_copy = {}
        if ad_norm:
            try:
                with CACHE._lock:
                    raw_ce = CACHE.data.get(ad_norm)
                    if isinstance(raw_ce, dict):
                        ce_copy = dict(raw_ce)
            except Exception:
                ce_copy = {}
        try:
            my_num = meshweb_hub._mm_node_num_of_entry_v6(iface, ce_copy, fb_num)
            my_num_i = (int(my_num) & 0xFFFFFFFF) if my_num else None
        except Exception:
            my_num_i = (int(fb_num) & 0xFFFFFFFF) if fb_num else None
    my_id_l = f"!{my_num_i:08x}" if my_num_i else ""
    sess_name = ((sess or {}).get("info") or {}).get("name") or ""

    def _matches_self_entry(entry):
        if not isinstance(entry, dict):
            return False
        eid = entry.get("id") or entry.get("packet_id") or entry.get("pkt_id")
        try:
            if (int(eid or 0) & 0xFFFFFFFF) != rid:
                return False
        except Exception:
            return False
        if entry.get("outgoing") or entry.get("from_web"):
            return True
        fn = entry.get("from_num")
        try:
            if my_num_i and fn is not None and (int(fn) & 0xFFFFFFFF) == my_num_i:
                return True
        except Exception:
            pass
        f_str = str(entry.get("from") or entry.get("fromId") or "").strip().lower()
        if my_id_l and f_str == my_id_l:
            return True
        return False

    try:
        st_active = {
            "connected": True,
            "addr": meshweb_hub._norm_str(ad),
            "node_num": my_num_i,
            "node_id": my_id_l,
            "name": sess_name,
            "iface": iface,
        }
        for cm in meshweb_hub._build_normalized_chats_v6(st_active):
            if _matches_self_entry(cm):
                return True
    except Exception:
        pass

    try:
        st_toks = meshweb_hub._active_radio_tokens({
            "addr": meshweb_hub._norm_str(ad),
            "node_num": my_num_i,
            "node_id": my_id_l,
            "name": sess_name,
        })
        with meshweb_hub._lock:
            for sk, arr in meshweb_hub._chat_store.items():
                for m in arr:
                    if not isinstance(m, dict):
                        continue
                    try:
                        mid = int(m.get("id") or 0) & 0xFFFFFFFF
                    except Exception:
                        continue
                    if mid != rid:
                        continue
                    if _matches_self_entry(m):
                        sc = m.get("scope") or sk
                        if meshweb_hub._scope_matches_tokens(sc, st_toks) or (
                            my_num_i and (int(m.get("from_num") or 0) & 0xFFFFFFFF) == my_num_i
                        ):
                            return True
    except Exception:
        pass

    try:
        with CACHE._lock:
            ce = CACHE.data.get(ad_norm) or {}
            if rid in (ce.get("sent_ids") or ()):
                return True
            for m in (ce.get("messages") or []):
                if not isinstance(m, dict):
                    continue
                mid = int(m.get("id") or 0) & 0xFFFFFFFF
                if mid != rid:
                    continue
                if m.get("outgoing"):
                    return True
                sig = m.get("sig")
                if my_num_i and isinstance(sig, (list, tuple)) and sig and (int(sig[0] or 0) & 0xFFFFFFFF) == my_num_i:
                    return True
                b64 = m.get("b64")
                if b64:
                    try:
                        fr = mesh_pb2.FromRadio()
                        fr.ParseFromString(base64.b64decode(b64))
                        s_num = int(getattr(fr.packet, "from", 0) or 0) & 0xFFFFFFFF
                        if my_num_i and s_num == my_num_i:
                            return True
                    except Exception:
                        pass
    except Exception:
        pass

    return False

class Handler(BaseHTTPRequestHandler):
    _last_503_log = 0.0

    def _active_sess(self):
        with lock:
            sess = sessions.get(active_addr)
            if sess and _iface_alive(sess["iface"]):
                return active_addr, sess
        return None, None

    def _target_addr_for_read(self):
        with lock:
            if active_addr and active_addr in sessions:
                return active_addr
            if preferred_addr:
                return preferred_addr
        addrs = CACHE.all_addresses()
        return addrs[0] if addrs else ""

    def _read_channels_payload(self):
        ad, sess = self._active_sess()
        iface = sess["iface"] if sess else None
        read_ad = ad or self._target_addr_for_read()
        by_idx = {}
        ln = getattr(iface, "localNode", None) if iface is not None else None
        if ln is not None and getattr(ln, "channels", None):
            for idx_pos, ch_p in enumerate(ln.channels):
                try:
                    eff_i = int(getattr(ch_p, "index", idx_pos) or idx_pos)
                    if 0 <= eff_i <= 7:
                        st_p = getattr(ch_p, "settings", None)
                        ms_p = getattr(st_p, "module_settings", None) if st_p is not None else None
                        pp_v = int(getattr(ms_p, "position_precision", 0) or 0) if ms_p is not None else 0
                        im_v = bool(getattr(ms_p, "is_muted", False)) if ms_p is not None else False
                        by_idx[eff_i] = {
                            "index": eff_i,
                            "role": int(getattr(ch_p, "role", 0) or 0),
                            "name": str(getattr(st_p, "name", "") or "") if st_p is not None else "",
                            "pskBase64": base64.b64encode(bytes(getattr(st_p, "psk", b"") or b"")).decode("ascii") if st_p is not None else "",
                            "uplinkEnabled": bool(getattr(st_p, "uplink_enabled", False)) if st_p is not None else False,
                            "downlinkEnabled": bool(getattr(st_p, "downlink_enabled", False)) if st_p is not None else False,
                            "positionPrecision": pp_v,
                            "isMuted": im_v,
                            "moduleSettings": {"positionPrecision": pp_v, "isMuted": im_v},
                        }
                except Exception:
                    pass
        if not by_idx and read_ad:
            with CACHE._lock:
                ce = CACHE.data.get(norm_addr(read_ad)) or {}
                ch_map = dict(ce.get("channels") or {})
            for k, b64 in ch_map.items():
                try:
                    fr = mesh_pb2.FromRadio()
                    fr.ParseFromString(base64.b64decode(b64))
                    ch_p = fr.channel
                    eff_i = int(ch_p.index)
                    if 0 <= eff_i <= 7:
                        st_p = ch_p.settings
                        ms_p = getattr(st_p, "module_settings", None)
                        pp_v = int(getattr(ms_p, "position_precision", 0) or 0) if ms_p is not None else 0
                        im_v = bool(getattr(ms_p, "is_muted", False)) if ms_p is not None else False
                        by_idx[eff_i] = {
                            "index": eff_i,
                            "role": int(ch_p.role),
                            "name": str(st_p.name or ""),
                            "pskBase64": base64.b64encode(bytes(st_p.psk or b"")).decode("ascii"),
                            "uplinkEnabled": bool(st_p.uplink_enabled),
                            "downlinkEnabled": bool(st_p.downlink_enabled),
                            "positionPrecision": pp_v,
                            "isMuted": im_v,
                            "moduleSettings": {"positionPrecision": pp_v, "isMuted": im_v},
                        }
                except Exception:
                    pass
        if not by_idx and read_ad:
            with meshweb_hub._lock:
                raw_ch = dict((meshweb_hub._raw_cfg_by_addr.get(norm_addr(read_ad)) or {}).get("channels") or {})
            for k, raw_b in raw_ch.items():
                try:
                    fr = mesh_pb2.FromRadio()
                    fr.ParseFromString(raw_b)
                    ch_p = fr.channel
                    eff_i = int(ch_p.index)
                    if 0 <= eff_i <= 7:
                        st_p = ch_p.settings
                        ms_p = getattr(st_p, "module_settings", None)
                        pp_v = int(getattr(ms_p, "position_precision", 0) or 0) if ms_p is not None else 0
                        im_v = bool(getattr(ms_p, "is_muted", False)) if ms_p is not None else False
                        by_idx[eff_i] = {
                            "index": eff_i,
                            "role": int(ch_p.role),
                            "name": str(st_p.name or ""),
                            "pskBase64": base64.b64encode(bytes(st_p.psk or b"")).decode("ascii"),
                            "uplinkEnabled": bool(st_p.uplink_enabled),
                            "downlinkEnabled": bool(st_p.downlink_enabled),
                            "positionPrecision": pp_v,
                            "isMuted": im_v,
                            "moduleSettings": {"positionPrecision": pp_v, "isMuted": im_v},
                        }
                except Exception:
                    pass
        out_chs = []
        for idx in range(8):
            if idx in by_idx:
                out_chs.append(by_idx[idx])
            else:
                pp_def = 14 if idx == 0 else 0
                out_chs.append({
                    "index": idx,
                    "role": 1 if idx == 0 else 0,
                    "name": "LongFast" if idx == 0 else "",
                    "pskBase64": "AQ==" if idx == 0 else "",
                    "uplinkEnabled": False,
                    "downlinkEnabled": False,
                    "positionPrecision": pp_def,
                    "isMuted": False,
                    "moduleSettings": {"positionPrecision": pp_def, "isMuted": False},
                })
        return {"ok": True, "connected": bool(sess is not None), "channels": out_chs}

    def _read_radio_config_payload(self):
        ad, sess = self._active_sess()
        iface = sess["iface"] if sess else None
        read_ad = ad or self._target_addr_for_read()
        snap = {
            "lora": {
                "usePreset": True, "modemPreset": 0, "bandwidth": 0, "spreadFactor": 0, "codingRate": 0,
                "frequencyOffset": 0.0, "region": 0, "hopLimit": 3, "txPower": 30, "txEnabled": True,
                "channelNum": 0, "overrideDutyCycle": False, "sx126xRxBoostedGain": False,
                "overrideFrequency": 0.0, "paFanDisabled": False, "ignoreIncoming": [],
                "ignoreMqtt": False, "configOkToMqtt": False, "femLnaMode": 0, "serialHalOnly": False,
            },
            "user": {"longName": "", "shortName": "", "isLicensed": False, "isUnmessagable": False},
            "device": {
                "role": 0, "serialEnabled": True, "buttonGpio": 0, "buzzerGpio": 0, "rebroadcastMode": 0,
                "nodeInfoBroadcastSecs": 10800, "doubleTapAsButtonPress": False, "isManaged": False,
                "disableTripleClick": False, "tzdef": "", "ledHeartbeatDisabled": False, "buzzerMode": 0,
            },
            "position": {
                "positionBroadcastSecs": 0, "smartPositionEnabled": True, "fixedPosition": False,
                "gpsEnabled": False, "gpsUpdateInterval": 120, "gpsAttemptTime": 0, "positionFlags": 0,
                "rxGpio": 0, "txGpio": 0, "broadcastSmartMinimumDistance": 0,
                "broadcastSmartMinimumIntervalSecs": 0, "gpsEnGpio": 0, "gpsMode": 1,
            },
            "power": {
                "isPowerSaving": False, "onBatteryShutdownAfterSecs": 0, "adcMultiplierOverride": 0.0,
                "waitBluetoothSecs": 0, "sdsSecs": 0, "lsSecs": 0, "minWakeSecs": 0, "deviceBatteryInaAddress": 0,
            },
            "network": {
                "wifiEnabled": False, "wifiSsid": "", "wifiPsk": "", "ntpServer": "", "ethEnabled": False,
                "addressMode": 0, "ipv4Config": {"ip": "", "gateway": "", "subnet": "", "dns": ""},
                "rsyslogServer": "", "enabledProtocols": 0, "ipv6Enabled": False,
            },
            "display": {
                "screenOnSecs": 0, "gpsFormat": 0, "autoScreenCarouselSecs": 0, "compassNorthTop": False,
                "flipScreen": False, "units": 0, "oled": 0, "displaymode": 0, "headingBold": False,
                "wakeOnTapOrMotion": False, "compassOrientation": 0, "use12hClock": False,
                "useLongNodeName": False, "enableMessageBubbles": False,
            },
            "bluetooth": {"enabled": False, "mode": 0, "fixedPin": 0},
            "security": {
                "publicKey": "", "privateKey": "", "hasPrivateKey": False, "adminKeys": [],
                "isManaged": False, "serialEnabled": False, "debugLogApiEnabled": False, "adminChannelEnabled": False,
            },
            "mqtt": {
                "enabled": False, "address": "mqtt.meshtastic.org", "username": "", "password": "",
                "encryptionEnabled": True, "jsonEnabled": False, "tlsEnabled": False, "root": "",
                "proxyToClientEnabled": False, "mapReportingEnabled": False,
                "mapReportSettings": {"publishIntervalSecs": 0, "positionPrecision": 0, "shouldReportLocation": False},
            },
            "serial": {
                "enabled": False, "echo": False, "rxd": 0, "txd": 0, "baud": 0,
                "timeout": 0, "mode": 0, "overrideConsoleSerialPort": False,
            },
            "externalNotification": {
                "enabled": False, "outputMs": 0, "output": 0, "active": False, "alertMessage": False,
                "alertBell": False, "usePwm": False, "outputVibra": 0, "outputBuzzer": 0,
                "alertMessageVibra": False, "alertMessageBuzzer": False, "alertBellVibra": False,
                "alertBellBuzzer": False, "nagTimeout": 0, "useI2sAsBuzzer": False,
            },
            "storeForward": {
                "enabled": False, "heartbeat": False, "records": 0,
                "historyReturnMax": 0, "historyReturnWindow": 0, "isServer": False,
            },
            "rangeTest": {"enabled": False, "sender": 0, "save": False, "clearOnReboot": False},
            "telemetry": {
                "deviceUpdateInterval": 1800, "environmentUpdateInterval": 0,
                "environmentMeasurementEnabled": False, "environmentScreenEnabled": False,
                "environmentDisplayFahrenheit": False, "airQualityEnabled": False, "airQualityInterval": 0,
                "powerMeasurementEnabled": False, "powerUpdateInterval": 0, "powerScreenEnabled": False,
                "healthMeasurementEnabled": False, "healthUpdateInterval": 0, "healthScreenEnabled": False,
                "deviceTelemetryEnabled": False, "airQualityScreenEnabled": False,
            },
            "cannedMessage": {
                "rotary1Enabled": False, "inputbrokerPinA": 0, "inputbrokerPinB": 0,
                "inputbrokerPinPress": 0, "inputbrokerEventCw": 0, "inputbrokerEventCcw": 0,
                "inputbrokerEventPress": 0, "updown1Enabled": False, "enabled": False,
                "allowInputSource": "", "sendBell": False, "messages": "",
            },
            "audio": {
                "codec2Enabled": False, "pttPin": 0, "bitrate": 0,
                "i2sWs": 0, "i2sSd": 0, "i2sDin": 0, "i2sSck": 0,
            },
            "remoteHardware": {"enabled": False, "allowUndefinedPinAccess": False, "availablePins": []},
            "neighborInfo": {"enabled": False, "updateInterval": 0, "transmitOverLora": False},
            "ambientLighting": {"ledState": False, "current": 0, "red": 0, "green": 0, "blue": 0},
            "detectionSensor": {
                "enabled": False, "minimumBroadcastSecs": 0, "stateBroadcastSecs": 0,
                "sendBell": False, "name": "", "monitorPin": 0, "detectionTriggerType": 0, "usePullup": False,
            },
            "paxcounter": {"enabled": False, "paxcounterUpdateInterval": 0, "wifiThreshold": 0, "bleThreshold": 0},
        }
        ce = {}
        if read_ad:
            with CACHE._lock:
                ce = dict(CACHE.data.get(norm_addr(read_ad)) or {})
        mod_attr = "moduleConfig" if hasattr(mesh_pb2.FromRadio(), "moduleConfig") else "module_config"
        meta_out = None
        if ce.get("metadata"):
            try:
                fr_md = mesh_pb2.FromRadio()
                fr_md.ParseFromString(base64.b64decode(ce["metadata"]))
                if fr_md.HasField("metadata"):
                    meta_out = _read_metadata_dict(fr_md.metadata)
            except Exception:
                pass
        for _sec, b64 in (ce.get("configs") or {}).items():
            try:
                fr = mesh_pb2.FromRadio()
                fr.ParseFromString(base64.b64decode(b64))
                cfg = fr.config
                for jsec, (pattr, spec) in _RADIO_CONFIG_SCHEMAS.items():
                    if cfg.HasField(pattr):
                        sub_msg = getattr(cfg, pattr)
                        snap[jsec].update(_read_proto_section(sub_msg, spec))
                        if jsec == "security":
                            snap["security"].update(_extract_security_keys(sub_msg))
            except Exception:
                pass
        for _sec, b64 in (ce.get("modules") or {}).items():
            try:
                fr = mesh_pb2.FromRadio()
                fr.ParseFromString(base64.b64decode(b64))
                mc = getattr(fr, mod_attr)
                for jsec, (pattr, spec) in _MODULE_CONFIG_SCHEMAS.items():
                    if mc.HasField(pattr):
                        snap[jsec].update(_read_proto_section(getattr(mc, pattr), spec))
            except Exception:
                pass

        my_num = None
        if iface is not None:
            my_num = (iface.getMyNodeInfo() or {}).get("num") if hasattr(iface, "getMyNodeInfo") else None
            if getattr(iface, "metadata", None) is not None:
                live_md = _read_metadata_dict(iface.metadata)
                if live_md:
                    meta_out = live_md
            ln = getattr(iface, "localNode", None)
            lc = getattr(ln, "localConfig", None) if ln else None
            if lc is not None:
                for jsec, (pattr, spec) in _RADIO_CONFIG_SCHEMAS.items():
                    if _proto_msg_has_submessage(lc, pattr):
                        sub_msg = getattr(lc, pattr)
                        snap[jsec].update(_read_proto_section(sub_msg, spec))
                        if jsec == "security":
                            snap["security"].update(_extract_security_keys(sub_msg))
            mc = getattr(ln, "moduleConfig", None) if ln else None
            if mc is not None:
                for jsec, (pattr, spec) in _MODULE_CONFIG_SCHEMAS.items():
                    if _proto_msg_has_submessage(mc, pattr):
                        snap[jsec].update(_read_proto_section(getattr(mc, pattr), spec))
            if ln is not None:
                cm_txt = getattr(ln, "cannedPluginMessage", None)
                if cm_txt is None:
                    cm_txt = getattr(ln, "cannedPluginMessageMessages", None)
                if cm_txt is None:
                    cm_txt = getattr(ln, "canned_messages", None)
                if isinstance(cm_txt, str):
                    snap["cannedMessage"]["messages"] = cm_txt
            if my_num and isinstance(getattr(iface, "nodesByNum", None), dict) and my_num in iface.nodesByNum:
                u = (iface.nodesByNum[my_num] or {}).get("user") or {}
                snap["user"].update({
                    "longName": str(u.get("longName") or ""),
                    "shortName": str(u.get("shortName") or ""),
                    "isLicensed": bool(u.get("isLicensed", False)),
                    "isUnmessagable": bool(u.get("isUnmessagable", False)),
                })

        if not snap["user"]["longName"] and ce.get("my_info"):
            try:
                mi = mesh_pb2.FromRadio()
                mi.ParseFromString(base64.b64decode(ce["my_info"]))
                c_my = int(mi.my_info.my_node_num)
                nb64 = (ce.get("nodes") or {}).get(str(c_my))
                if nb64:
                    fn = mesh_pb2.FromRadio()
                    fn.ParseFromString(base64.b64decode(nb64))
                    snap["user"].update({
                        "longName": str(fn.node_info.user.long_name or ""),
                        "shortName": str(fn.node_info.user.short_name or ""),
                        "isLicensed": bool(fn.node_info.user.is_licensed),
                        "isUnmessagable": bool(getattr(fn.node_info.user, "is_unmessagable", False)),
                    })
            except Exception:
                pass
        if meta_out:
            snap["metadata"] = meta_out
        return {"ok": True, "connected": bool(sess is not None), "config": snap}

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError, OSError):
            pass

    def log_message(self, fmt, *a):
        if getattr(self, "_quiet_log", False):
            return
        code = str(a[1]) if len(a) > 1 else ""
        if self.path.startswith(("/api/status", "/api/update-status", "/api/update-progress", "/api/logs", "/api/trace-history", "/api/pair-status", "/api/pin-ui.js?v=20261129_193111", "/api/traceroutes", "/api/map-state", "/api/nodes", "/api/v1/chats", "/api/chats", "/api/channels", "/api/radio-config")) and code in ("200", "204"):
            return
        print(f"[{ts()}] [HTTP] {self.command} {self.path} -> {code}", flush=True)

    def _cors(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")

    def _is_cross_site_browser_req(self):
        return str(self.headers.get("Sec-Fetch-Site") or "").strip().lower() == "cross-site"

    def _is_disallowed_post_ctype(self):
        ctype = str(self.headers.get("Content-Type") or "").strip().lower()
        return bool(ctype) and ctype.startswith(("text/plain", "application/x-www-form-urlencoded", "multipart/form-data"))

    def _send(self, body, ctype="application/json", code=200):
        try:
            self.send_response(code)
            self._cors()
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if body:
                self.wfile.write(body)
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError, OSError):
            pass

    def do_OPTIONS(self):
        try:
            self.send_response(204)
            self._cors()
            self.send_header("Content-Length", "0")
            self.end_headers()
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError, OSError):
            pass

    def do_HEAD(self):
        self._send(b"", "text/plain", 200)

    def do_GET(self):
        if self._is_cross_site_browser_req():
            return self._send(b'{"ok":false,"error":"Cross-site request blocked"}', "application/json", code=403)
        if self.path in ("/", "") or self.path.startswith("/?"):
            return self._send(UI_HTML.encode("utf-8"), "text/html; charset=utf-8")
        if self.path.startswith("/api/status"):
            return self._send(json.dumps(build_ui_payload()).encode("utf-8"), "application/json")
        if self.path.startswith("/api/nodes"):
            return self._send(json.dumps(build_all_nodes_payload()).encode("utf-8"), "application/json")
        if self.path.startswith(("/api/v1/chats", "/api/chats")):
            st_hub = meshweb_hub._resolve_active_radio()
            chats_out = meshweb_hub._build_normalized_chats_v6(st_hub)
            return self._send(json.dumps({"ok": True, "active_name": st_hub.get("name") or "", "chats": chats_out}).encode("utf-8"), "application/json")
        if self.path.startswith("/api/channels"):
            return self._send(json.dumps(self._read_channels_payload()).encode("utf-8"), "application/json")
        if self.path.startswith("/api/radio-config"):
            return self._send(json.dumps(self._read_radio_config_payload()).encode("utf-8"), "application/json")
        if self.path.startswith("/api/map-state"):
            with lock:
                act_s = sessions.get(active_addr)
                ms_snap = dict(_LATEST_MAP_STATE)
            if act_s and _iface_alive(act_s["iface"]) and (time.time() - ms_snap.get("updated", 0)) > 8.0:
                try:
                    dump_maps(act_s["iface"])
                    with lock:
                        ms_snap = dict(_LATEST_MAP_STATE)
                except Exception:
                    pass
            if not ms_snap.get("nodes") and os.path.exists(NODES_OUT):
                try:
                    with open(NODES_OUT, "r", encoding="utf-8") as f:
                        ms_snap.update(json.load(f))
                except Exception:
                    pass
            tr_p = TRACES.payload()
            ms_snap["traces"] = tr_p.get("traces", {})
            ms_snap["nodeNames"] = tr_p.get("nodeNames", {})
            ms_snap["neighbors"] = dict(NEIGHBOR_LINKS)
            ms_snap["autoTrace"] = AUTO_TRACER.status()
            return self._send(json.dumps(ms_snap).encode("utf-8"), "application/json")
        if self.path.startswith("/api/traceroutes"):
            tp = TRACES.payload()
            tp["autoTrace"] = AUTO_TRACER.status()
            return self._send(json.dumps(tp).encode("utf-8"), "application/json")
        if self.path.startswith("/api/logs"):
            since = 0
            if "since=" in self.path:
                try:
                    since = int(self.path.split("since=", 1)[1].split("&", 1)[0])
                except Exception:
                    since = 0
            with _LOG_LOCK:
                items = [{"seq": sq, "text": tx} for sq, tx in _LOG_RING if sq > since]
                cur_seq = _LOG_SEQ
            return self._send(json.dumps({"seq": cur_seq, "lines": items}).encode("utf-8"), "application/json")
        if self.path.startswith("/api/scan"):
            scan_all(timeout=6.5, force=True)
            return self._send(json.dumps(build_ui_payload()).encode("utf-8"), "application/json")
        if self.path.startswith("/api/ping"):
            with lock:
                act_nm = (sessions[active_addr]["info"]["name"] if (active_addr and active_addr in sessions) else "Standby")
                n_held = len(sessions)
            print(f"[{ts()}] [PING] Bridge diagnostic ping OK (active={act_nm}, held={n_held})", flush=True)
            return self._send(json.dumps({"ok": True, "ts": int(time.time()), "active": act_nm, "held": n_held}).encode("utf-8"), "application/json")
        self._send(b"OK", "text/plain")

    def _is_self_reply_target(self, ad, sess, iface, reply_id):
        return _is_self_reply_target_for_radio(ad, sess, iface, reply_id)

    def do_POST(self):
        global mode, preferred_addr, manual_request_addr, _manual_reconnect_budget, active_addr, cancel_epoch, _last_connect_error, _last_connect_error_addr
        if self._is_cross_site_browser_req():
            self.close_connection = True
            return self._send(b'{"ok":false,"error":"Cross-site request blocked"}', "application/json", code=403)
        if self._is_disallowed_post_ctype():
            self.close_connection = True
            return self._send(b'{"ok":false,"error":"JSON Content-Type required"}', "application/json", code=415)
        raw_cl = self.headers.get("Content-Length")
        try:
            content_len = int(raw_cl or 0)
        except (ValueError, TypeError):
            self.close_connection = True
            return self._send(b'{"ok":false,"error":"Invalid Content-Length"}', "application/json", code=400)
        if content_len < 0:
            self.close_connection = True
            return self._send(b'{"ok":false,"error":"Invalid Content-Length"}', "application/json", code=400)
        if content_len > MAX_HTTP_BODY_BYTES:
            self.close_connection = True
            return self._send(b'{"ok":false,"error":"Payload too large"}', "application/json", code=413)
        raw = self.rfile.read(content_len) if content_len > 0 else b""
        try:
            req = json.loads(raw.decode("utf-8")) if raw else {}
        except Exception:
            return self._send(b'{"ok":false,"error":"Invalid JSON"}', "application/json", code=400)
        if not isinstance(req, dict):
            return self._send(b'{"ok":false,"error":"JSON body must be an object"}', "application/json", code=400)

        if self.path.startswith("/api/chat/send"):
            txt = str(req.get("text") or "").strip()
            if not txt:
                return self._send(b'{"ok":false,"error":"Message text is required"}', "application/json", code=400)
            raw_reply = req.get("replyId") if "replyId" in req else req.get("reply_id")
            reply_id = 0
            if raw_reply is not None and raw_reply != "":
                if isinstance(raw_reply, bool):
                    return self._send(b'{"ok":false,"error":"Invalid replyId"}', "application/json", code=400)
                try:
                    if isinstance(raw_reply, float) and not raw_reply.is_integer():
                        raise ValueError("non-integer")
                    reply_id = int(raw_reply)
                except Exception:
                    return self._send(b'{"ok":false,"error":"Invalid replyId"}', "application/json", code=400)
                if reply_id < 0 or reply_id > 0xFFFFFFFF:
                    return self._send(b'{"ok":false,"error":"Invalid replyId"}', "application/json", code=400)
            raw_replace = req.get("replaceId") if req.get("replaceId") is not None else req.get("replace_id")
            replace_id = 0
            if raw_replace is not None and raw_replace != "":
                if isinstance(raw_replace, bool):
                    return self._send(b'{"ok":false,"error":"Invalid replaceId"}', "application/json", code=400)
                try:
                    if isinstance(raw_replace, float) and not raw_replace.is_integer():
                        raise ValueError("non-integer")
                    replace_id = int(raw_replace)
                except Exception:
                    return self._send(b'{"ok":false,"error":"Invalid replaceId"}', "application/json", code=400)
                if replace_id < 0 or replace_id > 0xFFFFFFFF:
                    return self._send(b'{"ok":false,"error":"Invalid replaceId"}', "application/json", code=400)
            ad, sess = self._active_sess()
            if not sess:
                return self._send(b'{"ok":false,"error":"Radio not connected"}', "application/json", code=503)
            iface = sess["iface"]
            raw_dest = str(req.get("destId") or "^all").strip()
            is_bcast = (not raw_dest) or (raw_dest.lower() in ("^all", "all", "broadcast"))
            try:
                ch_idx = max(0, min(7, int(req.get("channel") or 0))) if is_bcast else 0
            except Exception:
                ch_idx = 0
            dest_num = 0xFFFFFFFF
            dest_arg = "^all"
            if not is_bcast:
                d_num = meshweb_hub._node_id_to_num(raw_dest)
                if not d_num or d_num == 0xFFFFFFFF:
                    return self._send(b'{"ok":false,"error":"Invalid destId"}', "application/json", code=400)
                dest_num = int(d_num)
                dest_arg = dest_num
            if reply_id > 0 and self._is_self_reply_target(ad, sess, iface, reply_id):
                return self._send(b'{"ok":false,"error":"Cannot reply to your own message"}', "application/json", code=400)
            try:
                if hasattr(iface, "_fast_until"):
                    iface._fast_until = time.time() + 15.0
                if hasattr(iface, "_wake_rx"):
                    iface._wake_rx.set()
                if reply_id > 0:
                    try:
                        pkt = iface.sendText(txt, destinationId=dest_arg, wantAck=True, channelIndex=ch_idx, replyId=reply_id)
                    except TypeError:
                        pkt = iface.sendText(txt, destinationId=dest_arg, wantAck=True, channelIndex=ch_idx)
                else:
                    pkt = iface.sendText(txt, destinationId=dest_arg, wantAck=True, channelIndex=ch_idx)
                pkt_id = int(getattr(pkt, "id", 0) or 0) or (int(time.time() * 1000) & 0x7FFFFFFF)
                my_num = (iface.getMyNodeInfo() or {}).get("num") if hasattr(iface, "getMyNodeInfo") else None
                tr = mesh_pb2.ToRadio()
                if pkt is not None and hasattr(pkt, "ByteSize"):
                    tr.packet.CopyFrom(pkt)
                else:
                    tr.packet.to = dest_num
                    tr.packet.channel = ch_idx
                    tr.packet.id = pkt_id
                    tr.packet.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
                    tr.packet.decoded.payload = txt.encode("utf-8")
                if reply_id > 0:
                    try:
                        if not tr.packet.decoded.reply_id:
                            tr.packet.decoded.reply_id = reply_id
                    except Exception:
                        pass
                if replace_id > 0:
                    CACHE.remove_message(ad, replace_id)
                CACHE.record_outgoing_toradio(ad, tr, my_num=my_num)
                CACHE.flush_disk()
                msg_obj = meshweb_hub.record_api_sent_chat(
                    ad, my_num or 0, txt, ch_idx=ch_idx, dest_num=dest_num, pkt_id=pkt_id,
                    sender_name=sess["info"].get("name") or "", reply_id=reply_id,
                    replace_id=replace_id, delivery="sent",
                )
                return self._send(json.dumps({"ok": True, "msg": msg_obj}).encode("utf-8"), "application/json")
            except Exception as e:
                return self._send(json.dumps({"ok": False, "error": str(e)}).encode("utf-8"), "application/json", code=500)

        if self.path.startswith("/api/channels/save"):
            ad, sess = self._active_sess()
            if not sess:
                return self._send(b'{"ok":false,"error":"Radio not connected"}', "application/json", code=503)
            iface = sess["iface"]
            ln = getattr(iface, "localNode", None)
            if ln is None or getattr(ln, "channels", None) is None:
                return self._send(b'{"ok":false,"error":"Local node channels unavailable"}', "application/json", code=503)
            try:
                idx = _coerce_int_checked(req.get("index"), "index", 0, 7)
            except (ValueError, TypeError, OverflowError):
                return self._send(b'{"ok":false,"error":"Channel index must be 0..7"}', "application/json", code=400)
            psk_b64 = str(req.get("pskBase64") if req.get("pskBase64") is not None else ("AQ==" if idx == 0 else "")).strip()
            try:
                psk_bytes = base64.b64decode(psk_b64) if psk_b64 else b""
            except Exception:
                return self._send(b'{"ok":false,"error":"Invalid pskBase64"}', "application/json", code=400)
            try:
                mod_req = req.get("moduleSettings") if isinstance(req.get("moduleSettings"), dict) else {}
                raw_role = req.get("role", 1 if idx == 0 else 0)
                ch_role_val = _coerce_int_checked(1 if raw_role is None else raw_role, "role", 0, 0xFFFFFFFF)
                raw_pp = req.get("positionPrecision", mod_req.get("positionPrecision", 0))
                pos_prec = max(0, min(32, _coerce_int_checked(0 if raw_pp is None else raw_pp, "positionPrecision", 0, 0xFFFFFFFF)))
                is_muted = bool(req.get("isMuted", mod_req.get("isMuted", False)))
            except (ValueError, TypeError, OverflowError) as ve:
                return self._send(json.dumps({"ok": False, "error": str(ve)}).encode("utf-8"), "application/json", code=400)
            try:
                from meshtastic.protobuf import channel_pb2
                while len(ln.channels) <= idx:
                    c_new = channel_pb2.Channel()
                    c_new.index = len(ln.channels)
                    ln.channels.append(c_new)
                ch_p = ln.channels[idx]
                ch_p.index = idx
                ch_p.role = ch_role_val
                ch_p.settings.name = str(req.get("name") or "")[:11]
                ch_p.settings.psk = psk_bytes
                ch_p.settings.uplink_enabled = bool(req.get("uplinkEnabled", False))
                ch_p.settings.downlink_enabled = bool(req.get("downlinkEnabled", False))
                if hasattr(ch_p.settings, "module_settings"):
                    ms_obj = ch_p.settings.module_settings
                    if hasattr(ms_obj, "position_precision"):
                        ms_obj.position_precision = pos_prec
                    if hasattr(ms_obj, "is_muted"):
                        ms_obj.is_muted = is_muted
                ln.writeChannel(idx)

                fr_ch = mesh_pb2.FromRadio()
                fr_ch.channel.CopyFrom(ch_p)
                raw_ch_b = fr_ch.SerializeToString()
                b64_ch = base64.b64encode(raw_ch_b).decode("ascii")
                ad_norm = norm_addr(ad)
                with CACHE._lock:
                    ce = CACHE._ensure(ad_norm)
                    ce["channels"][str(idx)] = b64_ch
                    ce["updated"] = int(time.time())
                    CACHE._dirty = True
                CACHE.flush_disk()
                with meshweb_hub._lock:
                    rc = meshweb_hub._raw_cfg_by_addr.setdefault(ad_norm, {"channels": {}})
                    rc.setdefault("channels", {})[idx] = raw_ch_b
                ms_saved = getattr(ch_p.settings, "module_settings", None)
                saved_pp = int(getattr(ms_saved, "position_precision", pos_prec) or 0) if ms_saved is not None else pos_prec
                saved_muted = bool(getattr(ms_saved, "is_muted", is_muted)) if ms_saved is not None else is_muted
                saved_ch = {
                    "index": idx,
                    "role": int(ch_p.role),
                    "name": str(ch_p.settings.name or ""),
                    "pskBase64": base64.b64encode(bytes(ch_p.settings.psk or b"")).decode("ascii"),
                    "uplinkEnabled": bool(ch_p.settings.uplink_enabled),
                    "downlinkEnabled": bool(ch_p.settings.downlink_enabled),
                    "positionPrecision": saved_pp,
                    "isMuted": saved_muted,
                    "moduleSettings": {"positionPrecision": saved_pp, "isMuted": saved_muted},
                }
                print(f"[{ts()}] [ADMIN] Saved Channel #{idx} ({saved_ch['name'] or 'Default'}) on {ad}", flush=True)
                return self._send(json.dumps({"ok": True, "channel": saved_ch}).encode("utf-8"), "application/json")
            except SystemExit as se:
                return self._send(json.dumps({"ok": False, "error": f"writeChannel rejected: {se}"}).encode("utf-8"), "application/json", code=400)
            except Exception as e:
                return self._send(json.dumps({"ok": False, "error": str(e)}).encode("utf-8"), "application/json", code=500)

        if self.path.startswith("/api/radio-config"):
            ad, sess = self._active_sess()
            if not sess:
                return self._send(b'{"ok":false,"error":"Radio not connected"}', "application/json", code=503)
            iface = sess["iface"]
            ln = getattr(iface, "localNode", None)
            if ln is None:
                return self._send(b'{"ok":false,"error":"Local node unavailable"}', "application/json", code=503)
            try:
                ad_norm = norm_addr(ad)
                lc = getattr(ln, "localConfig", None)
                mc = getattr(ln, "moduleConfig", None)
                mod_attr = "moduleConfig" if hasattr(mesh_pb2.FromRadio(), "moduleConfig") else "module_config"

                # Pre-validate all submitted sections BEFORE opening a transaction or calling ln.writeConfig/setOwner
                user_plan = None
                if "user" in req:
                    if not isinstance(req["user"], dict):
                        return self._send(b'{"ok":false,"error":"Invalid user section"}', "application/json", code=400)
                    u_p = req["user"]
                    if "longName" in u_p and not str(u_p.get("longName") or "").strip():
                        return self._send(b'{"ok":false,"error":"Long Name cannot be empty"}', "application/json", code=400)
                    if "shortName" in u_p and not str(u_p.get("shortName") or "").strip():
                        return self._send(b'{"ok":false,"error":"Short Name cannot be empty"}', "application/json", code=400)
                    cur_snap = self._read_radio_config_payload().get("config", {}).get("user", {})
                    long_nm = str(u_p.get("longName") if u_p.get("longName") is not None else (cur_snap.get("longName") or sess["info"].get("name") or "")).strip()
                    short_nm = str(u_p.get("shortName") if u_p.get("shortName") is not None else (cur_snap.get("shortName") or "")).strip()[:4]
                    if not long_nm and not short_nm:
                        return self._send(b'{"ok":false,"error":"Long Name or Short Name cannot be empty"}', "application/json", code=400)
                    is_lic = bool(u_p.get("isLicensed", cur_snap.get("isLicensed", False)))
                    has_unmsg = "isUnmessagable" in u_p
                    is_unmsg = bool(u_p["isUnmessagable"]) if has_unmsg else bool(cur_snap.get("isUnmessagable", False))
                    user_plan = (long_nm, short_nm, is_lic, has_unmsg, is_unmsg)

                radio_plans = []
                sec_key_plan = None
                for jsec, (pattr, spec) in _RADIO_CONFIG_SCHEMAS.items():
                    if jsec not in req:
                        continue
                    sec_p = req[jsec]
                    if not isinstance(sec_p, dict):
                        return self._send(json.dumps({"ok": False, "error": f"Invalid '{jsec}' section"}).encode("utf-8"), "application/json", code=400)
                    if lc is None or not hasattr(lc, pattr):
                        return self._send(json.dumps({"ok": False, "error": f"Radio config section '{jsec}' is not supported/available on this radio"}).encode("utf-8"), "application/json", code=501)
                    try:
                        updates = _validate_and_coerce_section(sec_p, spec)
                    except (ValueError, TypeError, OverflowError) as ve:
                        return self._send(json.dumps({"ok": False, "error": str(ve)}).encode("utf-8"), "application/json", code=400)
                    if jsec == "security":
                        priv_bytes = None
                        admin_bytes_list = None
                        if sec_p.get("privateKeyDirty"):
                            pk_s = str(sec_p.get("privateKey") or "").strip()
                            try:
                                raw_pk = base64.b64decode(pk_s, validate=True) if pk_s else b""
                            except Exception:
                                return self._send(b'{"ok":false,"error":"Invalid privateKey base64"}', "application/json", code=400)
                            if len(raw_pk) != 32:
                                return self._send(b'{"ok":false,"error":"privateKey must be exactly 32 bytes"}', "application/json", code=400)
                            priv_bytes = raw_pk
                        if sec_p.get("adminKeysDirty"):
                            raw_aks = sec_p.get("adminKeys")
                            if not isinstance(raw_aks, list) or len(raw_aks) > 3:
                                return self._send(b'{"ok":false,"error":"adminKeys must be a list of at most 3 keys"}', "application/json", code=400)
                            admin_bytes_list = []
                            for ak_item in raw_aks:
                                ak_s = str(ak_item or "").strip()
                                if not ak_s:
                                    continue
                                try:
                                    raw_ak = base64.b64decode(ak_s, validate=True)
                                except Exception:
                                    return self._send(b'{"ok":false,"error":"Invalid adminKey base64"}', "application/json", code=400)
                                if len(raw_ak) != 32:
                                    return self._send(b'{"ok":false,"error":"Each adminKey must be exactly 32 bytes"}', "application/json", code=400)
                                admin_bytes_list.append(raw_ak)
                        sec_key_plan = (priv_bytes, admin_bytes_list)
                    radio_plans.append((jsec, pattr, updates))

                module_plans = []
                canned_msg_text = None
                for jsec, (pattr, spec) in _MODULE_CONFIG_SCHEMAS.items():
                    if jsec not in req:
                        continue
                    sec_p = req[jsec]
                    if not isinstance(sec_p, dict):
                        return self._send(json.dumps({"ok": False, "error": f"Invalid '{jsec}' section"}).encode("utf-8"), "application/json", code=400)
                    has_cfg_keys = True
                    if jsec == "cannedMessage":
                        if "messages" in sec_p:
                            if not isinstance(sec_p["messages"], str):
                                return self._send(b'{"ok":false,"error":"cannedMessage.messages must be a string"}', "application/json", code=400)
                            cm_val = sec_p["messages"]
                            if len(cm_val) > 200 or len(cm_val.encode("utf-8")) > 200:
                                return self._send(b'{"ok":false,"error":"Canned messages must be 200 bytes or fewer"}', "application/json", code=400)
                            canned_msg_text = cm_val
                        has_cfg_keys = bool(set(sec_p.keys()) - {"messages"})
                    if has_cfg_keys and (mc is None or not hasattr(mc, pattr)):
                        return self._send(json.dumps({"ok": False, "error": f"Module config section '{jsec}' is not supported/available on this radio"}).encode("utf-8"), "application/json", code=501)
                    try:
                        updates = _validate_and_coerce_section(sec_p, spec)
                    except (ValueError, TypeError, OverflowError) as ve:
                        return self._send(json.dumps({"ok": False, "error": str(ve)}).encode("utf-8"), "application/json", code=400)
                    if has_cfg_keys:
                        module_plans.append((jsec, pattr, updates))

                saved_parts = []
                in_tx = False
                if hasattr(ln, "beginSettingsTransaction"):
                    try:
                        ln.beginSettingsTransaction()
                        in_tx = True
                    except Exception:
                        in_tx = False

                tx_err = None
                try:
                    if user_plan is not None:
                        long_nm, short_nm, is_lic, has_unmsg, is_unmsg = user_plan
                        try:
                            if has_unmsg:
                                try:
                                    ln.setOwner(long_name=(long_nm or None), short_name=(short_nm or None), is_licensed=is_lic, is_unmessagable=is_unmsg)
                                except TypeError:
                                    ln.setOwner(long_name=(long_nm or None), short_name=(short_nm or None), is_licensed=is_lic)
                            else:
                                ln.setOwner(long_name=(long_nm or None), short_name=(short_nm or None), is_licensed=is_lic)
                        except SystemExit as se:
                            tx_err = (json.dumps({"ok": False, "error": f"Owner update rejected: {se}"}).encode("utf-8"), 400)

                        if tx_err is None:
                            my_num = (iface.getMyNodeInfo() or {}).get("num") if hasattr(iface, "getMyNodeInfo") else None
                            if my_num and isinstance(getattr(iface, "nodesByNum", None), dict) and my_num in iface.nodesByNum:
                                u_d = iface.nodesByNum[my_num].setdefault("user", {})
                                if long_nm:
                                    u_d["longName"] = long_nm
                                    sess["info"]["name"] = long_nm
                                if short_nm:
                                    u_d["shortName"] = short_nm
                                u_d["isLicensed"] = is_lic
                                if has_unmsg:
                                    u_d["isUnmessagable"] = is_unmsg
                            if my_num:
                                with CACHE._lock:
                                    ce = CACHE._ensure(ad_norm)
                                    nb64 = ce["nodes"].get(str(my_num))
                                    if nb64:
                                        fn = mesh_pb2.FromRadio()
                                        fn.ParseFromString(base64.b64decode(nb64))
                                        if long_nm:
                                            fn.node_info.user.long_name = long_nm
                                        if short_nm:
                                            fn.node_info.user.short_name = short_nm
                                        fn.node_info.user.is_licensed = is_lic
                                        if has_unmsg and hasattr(fn.node_info.user, "is_unmessagable"):
                                            fn.node_info.user.is_unmessagable = is_unmsg
                                        ce["nodes"][str(my_num)] = base64.b64encode(fn.SerializeToString()).decode("ascii")
                                        CACHE._dirty = True
                            saved_parts.append("user")

                    if tx_err is None:
                        for jsec, pattr, updates in radio_plans:
                            sub_msg = getattr(lc, pattr)
                            _apply_section_updates(sub_msg, updates)
                            if jsec == "security" and sec_key_plan is not None:
                                priv_b, admin_bs = sec_key_plan
                                if priv_b is not None:
                                    sub_msg.private_key = priv_b
                                if admin_bs is not None:
                                    del sub_msg.admin_key[:]
                                    sub_msg.admin_key.extend(admin_bs)
                            try:
                                ln.writeConfig(pattr)
                            except SystemExit as se:
                                tx_err = (json.dumps({"ok": False, "error": f"writeConfig('{pattr}') rejected: {se}"}).encode("utf-8"), 501)
                                break
                            fr_c = mesh_pb2.FromRadio()
                            getattr(fr_c.config, pattr).CopyFrom(sub_msg)
                            with CACHE._lock:
                                CACHE._ensure(ad_norm)["configs"][pattr] = base64.b64encode(fr_c.SerializeToString()).decode("ascii")
                                CACHE._dirty = True
                            saved_parts.append(jsec)

                    if tx_err is None:
                        for jsec, pattr, updates in module_plans:
                            sub_msg = getattr(mc, pattr)
                            _apply_section_updates(sub_msg, updates)
                            try:
                                ln.writeConfig(pattr)
                            except SystemExit as se:
                                tx_err = (json.dumps({"ok": False, "error": f"writeConfig('{pattr}') rejected: {se}"}).encode("utf-8"), 501)
                                break
                            fr_m = mesh_pb2.FromRadio()
                            getattr(getattr(fr_m, mod_attr), pattr).CopyFrom(sub_msg)
                            with CACHE._lock:
                                CACHE._ensure(ad_norm)["modules"][pattr] = base64.b64encode(fr_m.SerializeToString()).decode("ascii")
                                CACHE._dirty = True
                            saved_parts.append(jsec)

                    if tx_err is None and canned_msg_text is not None:
                        try:
                            if canned_msg_text == "" and hasattr(ln, "_sendAdmin"):
                                adm_cm = admin_pb2.AdminMessage()
                                adm_cm.set_canned_message_module_messages = ""
                                _send_admin_fallback(ln, adm_cm)
                            elif hasattr(ln, "set_canned_message"):
                                ln.set_canned_message(canned_msg_text)
                            elif hasattr(ln, "_sendAdmin"):
                                adm_cm = admin_pb2.AdminMessage()
                                adm_cm.set_canned_message_module_messages = canned_msg_text
                                _send_admin_fallback(ln, adm_cm)
                            else:
                                tx_err = (b'{"ok":false,"error":"Canned messages not supported on localNode"}', 501)
                            if tx_err is None:
                                ln.cannedPluginMessage = canned_msg_text
                                ln.cannedPluginMessageMessages = canned_msg_text
                                if "cannedMessage" not in saved_parts:
                                    saved_parts.append("cannedMessage")
                        except SystemExit as se:
                            tx_err = (json.dumps({"ok": False, "error": f"set_canned_message rejected: {se}"}).encode("utf-8"), 400)
                finally:
                    if in_tx and hasattr(ln, "commitSettingsTransaction"):
                        try:
                            ln.commitSettingsTransaction()
                        except SystemExit as ce:
                            if tx_err is None:
                                tx_err = (json.dumps({"ok": False, "error": f"commitSettingsTransaction rejected: {ce}"}).encode("utf-8"), 400)
                        except Exception as ce:
                            if tx_err is None:
                                tx_err = (json.dumps({"ok": False, "error": f"commitSettingsTransaction failed: {ce}"}).encode("utf-8"), 500)

                if tx_err is not None:
                    return self._send(tx_err[0], "application/json", code=tx_err[1])

                CACHE.flush_disk()
                if req.get("rebootAfter") and hasattr(ln, "reboot"):
                    ln.reboot(2)
                    saved_parts.append("reboot")
                print(f"[{ts()}] [ADMIN] Saved radio config ({', '.join(saved_parts) or 'none'}) on {ad}", flush=True)
                return self._send(json.dumps({"ok": True, "saved": saved_parts, "rebooting": bool(req.get("rebootAfter"))}).encode("utf-8"), "application/json")
            except SystemExit as se:
                return self._send(json.dumps({"ok": False, "error": f"Device library aborted operation: {se}"}).encode("utf-8"), "application/json", code=400)
            except Exception as e:
                return self._send(json.dumps({"ok": False, "error": str(e)}).encode("utf-8"), "application/json", code=500)

        if self.path.startswith("/api/node-admin"):
            action = str(req.get("action") or "").strip()
            if not action:
                return self._send(b'{"ok":false,"error":"Missing action"}', "application/json", code=400)
            ad, sess = self._active_sess()
            if not sess:
                return self._send(b'{"ok":false,"error":"Radio not connected"}', "application/json", code=503)
            iface = sess["iface"]
            ln = getattr(iface, "localNode", None)
            if ln is None:
                return self._send(b'{"ok":false,"error":"Local node unavailable"}', "application/json", code=503)
            try:
                if hasattr(iface, "_fast_until"):
                    iface._fast_until = time.time() + 15.0
                if hasattr(iface, "_wake_rx"):
                    iface._wake_rx.set()

                if action in ("reboot", "shutdown", "rebootOta"):
                    raw_secs = req.get("secs")
                    if raw_secs is None or raw_secs == "":
                        secs = 2
                    elif isinstance(raw_secs, bool):
                        return self._send(b'{"ok":false,"error":"Invalid secs"}', "application/json", code=400)
                    else:
                        try:
                            secs = max(1, min(300, int(raw_secs)))
                        except Exception:
                            return self._send(b'{"ok":false,"error":"Invalid secs"}', "application/json", code=400)
                    if action == "reboot":
                        if hasattr(ln, "reboot"):
                            ln.reboot(secs)
                        elif not _send_admin_fallback(ln, admin_pb2.AdminMessage(reboot_seconds=secs)):
                            return self._send(b'{"ok":false,"error":"Reboot not supported on localNode"}', "application/json", code=501)
                    elif action == "shutdown":
                        if hasattr(ln, "shutdown"):
                            ln.shutdown(secs)
                        elif not _send_admin_fallback(ln, admin_pb2.AdminMessage(shutdown_seconds=secs)):
                            return self._send(b'{"ok":false,"error":"Shutdown not supported on localNode"}', "application/json", code=501)
                    else:
                        if hasattr(ln, "rebootOTA"):
                            ln.rebootOTA(secs)
                        elif not _send_admin_fallback(ln, admin_pb2.AdminMessage(reboot_ota_seconds=secs)):
                            return self._send(b'{"ok":false,"error":"rebootOTA not supported on localNode"}', "application/json", code=501)
                    print(f"[{ts()}] [ADMIN] {action} ({secs}s) on {ad}", flush=True)
                    return self._send(json.dumps({"ok": True, "action": action, "secs": secs}).encode("utf-8"), "application/json")

                if action == "enterDfu":
                    if hasattr(ln, "enterDFUMode"):
                        ln.enterDFUMode()
                    elif not _send_admin_fallback(ln, admin_pb2.AdminMessage(enter_dfu_mode_request=True)):
                        return self._send(b'{"ok":false,"error":"enterDFUMode not supported on localNode"}', "application/json", code=501)
                    print(f"[{ts()}] [ADMIN] enterDfu on {ad}", flush=True)
                    return self._send(json.dumps({"ok": True, "action": action}).encode("utf-8"), "application/json")

                if action in ("factoryResetConfig", "factoryResetDevice"):
                    is_full = (action == "factoryResetDevice")
                    if hasattr(ln, "factoryReset"):
                        ln.factoryReset(full=is_full)
                    else:
                        adm_fr = admin_pb2.AdminMessage()
                        if is_full:
                            adm_fr.factory_reset_device = 1
                        else:
                            adm_fr.factory_reset_config = 1
                        if not _send_admin_fallback(ln, adm_fr):
                            return self._send(b'{"ok":false,"error":"factoryReset not supported on localNode"}', "application/json", code=501)
                    print(f"[{ts()}] [ADMIN] {action} on {ad}", flush=True)
                    return self._send(json.dumps({"ok": True, "action": action}).encode("utf-8"), "application/json")

                if action == "nodedbReset":
                    if hasattr(ln, "resetNodeDb"):
                        ln.resetNodeDb()
                    elif not _send_admin_fallback(ln, admin_pb2.AdminMessage(nodedb_reset=True)):
                        return self._send(b'{"ok":false,"error":"resetNodeDb not supported on localNode"}', "application/json", code=501)
                    print(f"[{ts()}] [ADMIN] nodedbReset on {ad}", flush=True)
                    return self._send(json.dumps({"ok": True, "action": action}).encode("utf-8"), "application/json")

                if action == "setFixedPosition":
                    lat_r = req.get("lat")
                    lon_r = req.get("lon")
                    if lat_r is None or lon_r is None or isinstance(lat_r, bool) or isinstance(lon_r, bool):
                        return self._send(b'{"ok":false,"error":"Valid lat and lon are required"}', "application/json", code=400)
                    try:
                        lat_f = float(lat_r)
                        lon_f = float(lon_r)
                        alt_r = req.get("alt", 0)
                        if isinstance(alt_r, bool):
                            raise ValueError("alt")
                        alt_i = int(round(float(alt_r or 0)))
                    except Exception:
                        return self._send(b'{"ok":false,"error":"Invalid lat/lon/alt coordinates"}', "application/json", code=400)
                    if not (math.isfinite(lat_f) and math.isfinite(lon_f)) or lat_f < -90.0 or lat_f > 90.0 or lon_f < -180.0 or lon_f > 180.0 or (lat_f == 0.0 and lon_f == 0.0):
                        return self._send(b'{"ok":false,"error":"Coordinates must be non-zero and within [-90,90], [-180,180]"}', "application/json", code=400)
                    if hasattr(ln, "setFixedPosition"):
                        ln.setFixedPosition(lat_f, lon_f, alt_i)
                    else:
                        adm_fp = admin_pb2.AdminMessage()
                        adm_fp.set_fixed_position.latitude_i = int(round(lat_f * 1e7))
                        adm_fp.set_fixed_position.longitude_i = int(round(lon_f * 1e7))
                        if alt_i:
                            adm_fp.set_fixed_position.altitude = alt_i
                        if not _send_admin_fallback(ln, adm_fp):
                            return self._send(b'{"ok":false,"error":"setFixedPosition not supported on localNode"}', "application/json", code=501)
                    print(f"[{ts()}] [ADMIN] setFixedPosition ({lat_f:.6f}, {lon_f:.6f}, alt={alt_i}) on {ad}", flush=True)
                    return self._send(json.dumps({"ok": True, "action": action, "lat": lat_f, "lon": lon_f, "alt": alt_i}).encode("utf-8"), "application/json")

                if action == "removeFixedPosition":
                    if hasattr(ln, "removeFixedPosition"):
                        ln.removeFixedPosition()
                    elif not _send_admin_fallback(ln, admin_pb2.AdminMessage(remove_fixed_position=True)):
                        return self._send(b'{"ok":false,"error":"removeFixedPosition not supported on localNode"}', "application/json", code=501)
                    print(f"[{ts()}] [ADMIN] removeFixedPosition on {ad}", flush=True)
                    return self._send(json.dumps({"ok": True, "action": action}).encode("utf-8"), "application/json")

                if action == "setTime":
                    raw_ep = req.get("epochSec")
                    if raw_ep is None or raw_ep == "":
                        epoch_sec = int(time.time())
                    else:
                        try:
                            epoch_sec = _coerce_int_checked(raw_ep, "epochSec", 0, 0xFFFFFFFF)
                        except (ValueError, TypeError, OverflowError) as ve:
                            return self._send(json.dumps({"ok": False, "error": str(ve)}).encode("utf-8"), "application/json", code=400)
                        if epoch_sec == 0:
                            epoch_sec = int(time.time())
                    if hasattr(ln, "setTime"):
                        ln.setTime(epoch_sec)
                    elif not _send_admin_fallback(ln, admin_pb2.AdminMessage(set_time_only=epoch_sec)):
                        return self._send(b'{"ok":false,"error":"setTime not supported on localNode"}', "application/json", code=501)
                    print(f"[{ts()}] [ADMIN] setTime ({epoch_sec}) on {ad}", flush=True)
                    return self._send(json.dumps({"ok": True, "action": action, "epochSec": epoch_sec}).encode("utf-8"), "application/json")

                if action in ("favoriteNode", "unfavoriteNode", "ignoreNode", "unignoreNode", "removeNode"):
                    raw_target = req.get("nodeNum") if req.get("nodeNum") is not None else req.get("nodeId")
                    target_num = meshweb_hub._node_id_to_num(raw_target)
                    if not target_num or target_num == 0xFFFFFFFF:
                        return self._send(b'{"ok":false,"error":"Valid nodeId or nodeNum is required"}', "application/json", code=400)
                    node_method_map = {
                        "favoriteNode": ("setFavorite", "set_favorite_node"),
                        "unfavoriteNode": ("removeFavorite", "remove_favorite_node"),
                        "ignoreNode": ("setIgnored", "set_ignored_node"),
                        "unignoreNode": ("removeIgnored", "remove_ignored_node"),
                        "removeNode": ("removeNode", "remove_by_nodenum"),
                    }
                    m_name, adm_attr = node_method_map[action]
                    if hasattr(ln, m_name):
                        getattr(ln, m_name)(target_num)
                    else:
                        adm_n = admin_pb2.AdminMessage()
                        setattr(adm_n, adm_attr, target_num)
                        if not _send_admin_fallback(ln, adm_n):
                            return self._send(json.dumps({"ok": False, "error": f"{action} not supported on localNode"}).encode("utf-8"), "application/json", code=501)
                    nodes_d = getattr(iface, "nodesByNum", None)
                    if isinstance(nodes_d, dict):
                        if action in ("favoriteNode", "unfavoriteNode") and target_num in nodes_d:
                            nodes_d[target_num]["isFavorite"] = (action == "favoriteNode")
                        elif action in ("ignoreNode", "unignoreNode") and target_num in nodes_d:
                            nodes_d[target_num]["isIgnored"] = (action == "ignoreNode")
                        elif action == "removeNode":
                            nodes_d.pop(target_num, None)
                    if action == "removeNode":
                        with CACHE._lock:
                            ce = CACHE.data.get(norm_addr(ad))
                            if ce and isinstance(ce.get("nodes"), dict):
                                ce["nodes"].pop(str(target_num), None)
                                CACHE._dirty = True
                        CACHE.flush_disk()
                    elif action in ("favoriteNode", "unfavoriteNode", "ignoreNode", "unignoreNode"):
                        with CACHE._lock:
                            ce = CACHE.data.get(norm_addr(ad))
                            if ce and isinstance(ce.get("nodes"), dict):
                                nb64 = ce["nodes"].get(str(target_num))
                                if nb64:
                                    try:
                                        fr_ni = mesh_pb2.FromRadio()
                                        fr_ni.ParseFromString(base64.b64decode(nb64))
                                        if action in ("favoriteNode", "unfavoriteNode"):
                                            if hasattr(fr_ni.node_info, "is_favorite"):
                                                fr_ni.node_info.is_favorite = (action == "favoriteNode")
                                        else:
                                            if hasattr(fr_ni.node_info, "is_ignored"):
                                                fr_ni.node_info.is_ignored = (action == "ignoreNode")
                                        ce["nodes"][str(target_num)] = base64.b64encode(fr_ni.SerializeToString()).decode("ascii")
                                        CACHE._dirty = True
                                    except Exception:
                                        pass
                        CACHE.flush_disk()
                    t_id = f"!{target_num:08x}"
                    print(f"[{ts()}] [ADMIN] {action} ({t_id}) on {ad}", flush=True)
                    return self._send(json.dumps({"ok": True, "action": action, "nodeId": t_id, "nodeNum": target_num}).encode("utf-8"), "application/json")

                if action == "setCannedMessages":
                    if "messages" not in req or not isinstance(req.get("messages"), str):
                        return self._send(b'{"ok":false,"error":"messages string is required"}', "application/json", code=400)
                    msgs_str = req["messages"]
                    msg_bytes_len = len(msgs_str.encode("utf-8"))
                    if len(msgs_str) > 200 or msg_bytes_len > 200:
                        return self._send(b'{"ok":false,"error":"Canned messages must be 200 bytes or fewer"}', "application/json", code=400)
                    if msgs_str == "" and hasattr(ln, "_sendAdmin"):
                        adm_cm = admin_pb2.AdminMessage()
                        adm_cm.set_canned_message_module_messages = ""
                        _send_admin_fallback(ln, adm_cm)
                    elif hasattr(ln, "set_canned_message"):
                        ln.set_canned_message(msgs_str)
                    elif hasattr(ln, "_sendAdmin"):
                        adm_cm = admin_pb2.AdminMessage()
                        adm_cm.set_canned_message_module_messages = msgs_str
                        _send_admin_fallback(ln, adm_cm)
                    else:
                        return self._send(b'{"ok":false,"error":"set_canned_message not supported on localNode"}', "application/json", code=501)
                    ln.cannedPluginMessage = msgs_str
                    ln.cannedPluginMessageMessages = msgs_str
                    print(f"[{ts()}] [ADMIN] setCannedMessages ({msg_bytes_len}B) on {ad}", flush=True)
                    return self._send(json.dumps({"ok": True, "action": action, "length": msg_bytes_len}).encode("utf-8"), "application/json")

                if action == "refreshConfig":
                    if hasattr(iface, "_fast_until"):
                        iface._fast_until = time.time() + 25.0
                    if hasattr(iface, "_sendToRadio"):
                        try:
                            tr_rc = mesh_pb2.ToRadio()
                            tr_rc.want_config_id = NODELESS_CONFIG_ID
                            iface._sendToRadio(tr_rc)
                        except Exception:
                            pass
                    if hasattr(ln, "requestConfig") and hasattr(ln, "iface") and ln is getattr(ln.iface, "localNode", None):
                        try:
                            ln.requestConfig(8)
                        except Exception:
                            pass
                    print(f"[{ts()}] [ADMIN] refreshConfig requested on {ad}", flush=True)
                    return self._send(json.dumps({"ok": True, "action": action}).encode("utf-8"), "application/json")

                return self._send(json.dumps({"ok": False, "error": f"Unknown action: {action}"}).encode("utf-8"), "application/json", code=400)
            except SystemExit as se:
                return self._send(json.dumps({"ok": False, "error": f"Device library aborted operation: {se}"}).encode("utf-8"), "application/json", code=400)
            except Exception as e:
                return self._send(json.dumps({"ok": False, "error": str(e)}).encode("utf-8"), "application/json", code=500)

        if self.path.startswith("/api/reboot"):
            ad, sess = self._active_sess()
            if not sess:
                return self._send(b'{"ok":false,"error":"Radio not connected"}', "application/json", code=503)
            ln = getattr(sess["iface"], "localNode", None)
            if ln is None or not hasattr(ln, "reboot"):
                return self._send(b'{"ok":false,"error":"Local node unavailable"}', "application/json", code=503)
            raw_secs = req.get("secs")
            if raw_secs is None or raw_secs == "":
                secs = 2
            else:
                try:
                    secs = max(1, min(60, _coerce_int_checked(raw_secs, "secs", 1, 300)))
                except (ValueError, TypeError, OverflowError) as ve:
                    return self._send(json.dumps({"ok": False, "error": str(ve)}).encode("utf-8"), "application/json", code=400)
            try:
                ln.reboot(secs)
                print(f"[{ts()}] [ADMIN] Reboot requested ({secs}s) on {ad}", flush=True)
                return self._send(json.dumps({"ok": True, "secs": secs}).encode("utf-8"), "application/json")
            except SystemExit as se:
                return self._send(json.dumps({"ok": False, "error": f"reboot rejected: {se}"}).encode("utf-8"), "application/json", code=400)
            except Exception as e:
                return self._send(json.dumps({"ok": False, "error": str(e)}).encode("utf-8"), "application/json", code=500)

        if self.path.startswith("/api/telemetry/request"):
            ad, sess = self._active_sess()
            if not sess:
                return self._send(b'{"ok":false,"error":"Radio not connected"}', "application/json", code=503)
            raw_dest_num = req.get("destNum")
            dest_num = None
            if raw_dest_num is not None and raw_dest_num != "":
                try:
                    dest_num = _coerce_int_checked(raw_dest_num, "destNum", 1, 0xFFFFFFFF)
                except (ValueError, TypeError, OverflowError):
                    return self._send(b'{"ok":false,"error":"Valid destId or destNum required"}', "application/json", code=400)
            elif req.get("destId"):
                dest_num = meshweb_hub._node_id_to_num(req.get("destId"))
            if not dest_num or dest_num == 0xFFFFFFFF:
                return self._send(b'{"ok":false,"error":"Valid destId or destNum required"}', "application/json", code=400)
            iface = sess["iface"]
            try:
                if hasattr(iface, "_fast_until"):
                    iface._fast_until = time.time() + 20.0
                if hasattr(iface, "_wake_rx"):
                    iface._wake_rx.set()
                t_req = telemetry_pb2.Telemetry()
                t_req.device_metrics.SetInParent()
                nodes_d = getattr(iface, "nodesByNum", None) or {}
                t_node = nodes_d.get(dest_num) or {}
                hops_v = t_node.get("hopsAway")
                hop_lim = min(7, max(3, int(hops_v) + 2)) if isinstance(hops_v, int) else 5
                try:
                    iface.sendData(
                        t_req,
                        destinationId=dest_num,
                        portNum=portnums_pb2.PortNum.TELEMETRY_APP,
                        wantAck=False,
                        wantResponse=True,
                        hopLimit=hop_lim,
                    )
                except TypeError:
                    iface.sendData(
                        t_req,
                        destinationId=dest_num,
                        portNum=portnums_pb2.PortNum.TELEMETRY_APP,
                        wantAck=False,
                        wantResponse=True,
                    )
                print(f"[{ts()}] [TELEMETRY] Requested device metrics from !{dest_num:08x} on {ad}", flush=True)
                return self._send(json.dumps({"ok": True, "destId": f"!{dest_num:08x}"}).encode("utf-8"), "application/json")
            except SystemExit as se:
                return self._send(json.dumps({"ok": False, "error": f"telemetry request rejected: {se}"}).encode("utf-8"), "application/json", code=400)
            except Exception as e:
                return self._send(json.dumps({"ok": False, "error": str(e)}).encode("utf-8"), "application/json", code=500)

        if self.path.startswith("/api/ping"):
            with lock:
                act_nm = (sessions[active_addr]["info"]["name"] if (active_addr and active_addr in sessions) else "Standby")
                n_held = len(sessions)
            print(f"[{ts()}] [PING] Bridge diagnostic ping OK (active={act_nm}, held={n_held})", flush=True)
            return self._send(json.dumps({"ok": True, "ts": int(time.time()), "active": act_nm, "held": n_held}).encode("utf-8"), "application/json")

        if self.path.startswith("/api/client-gps"):
            lat = req.get("lat")
            lon = req.get("lon", req.get("lng"))
            try:
                lat_f, lon_f = float(lat), float(lon)
                if math.isfinite(lat_f) and math.isfinite(lon_f) and (abs(lat_f) > 0.001 or abs(lon_f) > 0.001):
                    prev_cg = _load_valid_client_gps()
                    write_json(CLIENT_GPS_FILE, {"lat": round(lat_f, 6), "lon": round(lon_f, 6), "updated": int(time.time())})
                    moved = (prev_cg is None) or (abs(prev_cg[0] - lat_f) > 0.0002) or (abs(prev_cg[1] - lon_f) > 0.0002)
                    with lock:
                        act_s = sessions.get(active_addr)
                        has_local_in_map = any(x.get("isLocalActive") for x in (_LATEST_MAP_STATE.get("nodes") or []))
                    if act_s and _iface_alive(act_s["iface"]) and (moved or not has_local_in_map):
                        try:
                            dump_maps(act_s["iface"])
                        except Exception:
                            pass
                    self._quiet_log = True
                    return self._send(b'{"ok":true}')
            except Exception:
                pass
            return self._send(b'{"ok":false}', code=400)

        if self.path.startswith("/api/autotrace"):
            act = req.get("action", "status")
            if act == "clear":
                with lock:
                    sess = sessions.get(active_addr)
                my_n = (sess["iface"].getMyNodeInfo() or {}).get("num") if (sess and hasattr(sess["iface"], "getMyNodeInfo")) else None
                TRACES.clear_origin(my_n)
                print(f"[{ts()}] [AUTO-TRACE] Reset saved trace states", flush=True)
            elif act in ("start", "stop"):
                if act == "start" and req.get("mode") == "all":
                    with lock:
                        sess = sessions.get(active_addr)
                    my_n = (sess["iface"].getMyNodeInfo() or {}).get("num") if (sess and hasattr(sess["iface"], "getMyNodeInfo")) else None
                    TRACES.clear_origin(my_n)
                AUTO_TRACER.configure(act, mode=req.get("mode"), live_win=req.get("liveWindowSec"))
            return self._send(json.dumps({"ok": True, "autoTrace": AUTO_TRACER.status()}).encode("utf-8"))

        if self.path.startswith("/api/traceroute"):
            dest_num = req.get("destNum")
            if not dest_num and req.get("destId"):
                did = str(req["destId"]).lstrip("!")
                try:
                    dest_num = int(did, 16)
                except Exception:
                    dest_num = None
            with lock:
                sess = sessions.get(active_addr)
            if dest_num and sess and _iface_alive(sess["iface"]):
                AUTO_TRACER.enqueue_manual(int(dest_num), req.get("destName"))
                return self._send(json.dumps({"ok": True, "queued": True, "destId": f"!{int(dest_num):08x}", "autoTrace": AUTO_TRACER.status()}).encode("utf-8"))
            return self._send(b'{"ok":false,"error":"No active radio or invalid target"}', code=503)

        if self.path.startswith("/api/history/sync"):
            ad_raw = str(req.get("address") or "").strip()
            ad = norm_addr(ad_raw, "usb" if (ad_raw and ":" not in ad_raw) else "ble") if ad_raw else ""
            try:
                win_min = max(1, min(10080, int(req.get("windowMin") if req.get("windowMin") is not None else 1440)))
            except Exception:
                win_min = 1440
            try:
                max_msgs = max(1, min(500, int(req.get("maxMessages") if req.get("maxMessages") is not None else 100)))
            except Exception:
                max_msgs = 100
            try:
                ch_idx = max(0, min(7, int(req.get("channel") if req.get("channel") is not None else 0)))
            except Exception:
                ch_idx = 0

            if "meshweb_hub" in globals() and hasattr(meshweb_hub, "reload_chat_caches_v6"):
                meshweb_hub.reload_chat_caches_v6()

            targets = []
            with lock:
                if ad:
                    s = sessions.get(ad)
                    if not s:
                        for sk_k, sk_v in sessions.items():
                            if norm_addr(sk_k).upper() == ad.upper():
                                ad = sk_k
                                s = sk_v
                                break
                    if s and _iface_alive(s["iface"]):
                        targets.append((ad, s))
                else:
                    if active_addr and active_addr in sessions and _iface_alive(sessions[active_addr]["iface"]):
                        targets.append((active_addr, sessions[active_addr]))
                    for sk_k, sk_v in list(sessions.items()):
                        if sk_k != active_addr and _iface_alive(sk_v["iface"]):
                            targets.append((sk_k, sk_v))

            if not targets:
                CACHE.flush_disk()
                st_hub = meshweb_hub._resolve_active_radio() if "meshweb_hub" in globals() else {}
                chats_now = meshweb_hub._build_normalized_chats_v6(st_hub) if "meshweb_hub" in globals() else []
                sf_stat = meshweb_hub.get_sf_status_v6(ad) if ("meshweb_hub" in globals() and hasattr(meshweb_hub, "get_sf_status_v6")) else {}
                err_msg = f"Radio {ad} not connected" if ad else "No radio connected"
                resp_obj = {
                    "ok": False,
                    "error": err_msg,
                    "syncedRadios": [],
                    "sfAvailable": bool(sf_stat.get("available")),
                    "sfServers": sf_stat.get("servers") or [],
                    "combinedChats": len(chats_now),
                    "message": f"{err_msg}; loaded {len(chats_now)} local cached chat(s).",
                    "warning": err_msg,
                }
                return self._send(json.dumps(resp_obj).encode("utf-8"), "application/json", code=404)

            synced_radios = []
            any_sf_local = False
            for rad_ad, sess in targets:
                iface = sess["iface"]
                sync_until = time.time() + 30.0
                try:
                    iface._history_sync_until = max(float(getattr(iface, "_history_sync_until", 0.0) or 0.0), sync_until)
                except Exception:
                    pass
                if hasattr(iface, "_fast_until"):
                    iface._fast_until = max(float(getattr(iface, "_fast_until", 0.0) or 0.0), sync_until)
                if hasattr(iface, "should_read"):
                    iface.should_read = True
                if hasattr(iface, "_wake_rx"):
                    iface._wake_rx.set()
                _schedule_ble_rx_waves(iface, delays=(1.2, 3.2))

                lc_n = getattr(iface, "localNode", None)
                mc_n = getattr(lc_n, "moduleConfig", None) if lc_n else None
                sf_mod = getattr(mc_n, "store_forward", None) if mc_n else None
                sf_local = bool(sf_mod and (getattr(sf_mod, "enabled", False) or getattr(sf_mod, "is_server", False)))
                if sf_local:
                    any_sf_local = True

                req_res = _request_radio_history_detailed(
                    iface,
                    sess["info"]["name"],
                    window_min=win_min,
                    max_msgs=max_msgs,
                    channel=ch_idx,
                    addr=rad_ad,
                )
                if req_res.get("ok"):
                    _LAST_HISTORY_SYNC[norm_addr(rad_ad)] = time.time()
                try:
                    CACHE.sync_from_live_iface(rad_ad, iface)
                except Exception:
                    pass
                sf_rad = meshweb_hub.get_sf_status_v6(rad_ad).get("radio") if ("meshweb_hub" in globals() and hasattr(meshweb_hub, "get_sf_status_v6")) else None
                synced_radios.append({
                    "address": rad_ad,
                    "name": sess["info"]["name"],
                    "type": sess["info"]["type"],
                    "requested": bool(req_res.get("ok")),
                    "packetIds": req_res.get("packetIds") or [],
                    "targets": req_res.get("targets") or [],
                    "sfLocal": sf_local,
                    "sfServerSeen": bool(sf_rad and sf_rad.get("available")),
                })

            CACHE.flush_disk()
            if "meshweb_hub" in globals() and hasattr(meshweb_hub, "reload_chat_caches_v6"):
                meshweb_hub.reload_chat_caches_v6()
            st_hub = meshweb_hub._resolve_active_radio() if "meshweb_hub" in globals() else {}
            chats_now = meshweb_hub._build_normalized_chats_v6(st_hub) if "meshweb_hub" in globals() else []
            combined_cnt = len(chats_now)

            sf_stat = meshweb_hub.get_sf_status_v6(ad or (targets[0][0] if targets else "")) if ("meshweb_hub" in globals() and hasattr(meshweb_hub, "get_sf_status_v6")) else {}
            sf_servers = sf_stat.get("servers") or []
            sf_by_rad = sf_stat.get("byRadio") or {}
            target_keys = {norm_addr(rad_ad).upper() for rad_ad, _ in targets}
            scoped_sf_rads = [v for k, v in sf_by_rad.items() if norm_addr(k).upper() in target_keys]
            sf_available = bool(sf_servers or any_sf_local or any(bool(v.get("available")) for v in scoped_sf_rads))
            sf_busy = any(bool(v.get("busy")) for v in scoped_sf_rads) or (
                not ad and any(bool(s.get("busy")) for s in sf_servers)
            )
            sf_err = next((v.get("error") for v in scoped_sf_rads if v.get("error")), None) or (
                next((s.get("error") for s in sf_servers if s.get("error")), None) if not ad else None
            )

            warning_txt = None
            if sf_err:
                warning_txt = f"Store & Forward router reported {sf_err}; combined {combined_cnt} local/cross-radio chat(s)."
            elif sf_busy:
                warning_txt = f"Store & Forward router is busy; combined {combined_cnt} local/cross-radio chat(s)."
            elif not sf_available:
                warning_txt = f"No Store & Forward router detected yet on mesh — combined {combined_cnt} cached chat(s) across radios (0 RF packets sent)."

            if sf_available:
                msg_txt = f"Synced {len(synced_radios)} radio(s); S&F history requested ({combined_cnt} combined chat(s))."
            else:
                msg_txt = f"Synced {len(synced_radios)} radio(s); combined {combined_cnt} cached chat(s)."

            resp_obj = {
                "ok": True,
                "syncedRadios": synced_radios,
                "sfAvailable": sf_available,
                "sfServers": sf_servers,
                "combinedChats": combined_cnt,
                "message": msg_txt,
                "warning": warning_txt,
            }
            return self._send(json.dumps(resp_obj).encode("utf-8"), "application/json")

        if self.path.startswith("/api/known/save"):
            addr = norm_addr(req.get("address", ""), req.get("type", "ble"))
            rtype = req.get("type") or ("ble" if ":" in addr else "usb")
            name = (req.get("name") or "").strip() or addr
            if addr:
                save_known([{"type": rtype, "name": name, "address": addr}], overwrite_names=True)
                with lock:
                    if addr in sessions:
                        sessions[addr]["info"]["name"] = name
            return self._send(b'{"ok":true}')

        if self.path.startswith("/api/cache/clear"):
            if req.get("all"):
                CACHE.clear(None)
                print(f"[{ts()}] [CACHE] Cleared all radio caches", flush=True)
            elif req.get("address"):
                ad = norm_addr(req["address"])
                CACHE.clear(ad)
                print(f"[{ts()}] [CACHE] Cleared radio cache for {ad}", flush=True)
            return self._send(b'{"ok":true}')

        if self.path.startswith("/api/known/remove"):
            ad = norm_addr(req.get("address", ""))
            if ad:
                popped = None
                with lock:
                    manually_dropped.add(ad)
                    popped = sessions.pop(ad, None)
                    global last_scan
                    last_scan = [x for x in last_scan if norm_addr(x.get("address", "")) != ad]
                    _refresh_status_locked()
                if popped:
                    safe_close_iface(popped["iface"])
                remove_known(ad)
                CACHE.clear(ad)
                print(f"[{ts()}] [CACHE] Removed radio & cache for {ad}", flush=True)
            return self._send(b'{"ok":true}')

        if self.path.startswith("/api/disconnect"):
            drop_addr = norm_addr(req.get("address", "")) if req.get("address") else ""
            if drop_addr:
                disconnect_radio(drop_addr, mark_dropped=True, release_os_link=True)
                return self._send(b'{"ok":true}')
            to_close = []
            with lock:
                mode = "disconnected"
                manual_request_addr = None
                _manual_reconnect_budget = 0
                _last_connect_error = ""
                _last_connect_error_addr = None
                cancel_epoch += 1
                to_close = [s["iface"] for s in sessions.values()]
                sessions.clear()
                syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
                save_state("disconnected", preferred_addr)
                _refresh_status_locked()
            for diface in to_close:
                safe_close_iface(diface, join_timeout=6.0)
            if _is_linux_ble_platform() and _DBUS_SOCKET_EXISTS:
                _bluez_release_os_links(target_addrs=None)
            manager_wake.set()
            return self._send(b'{"ok":true}')

        if self.path.startswith("/api/connect"):
            rtype = req.get("type", "ble")
            addr = norm_addr(req.get("address", ""), rtype) if req.get("address") else ""
            if addr and (addr.lower().startswith("tcp:") or addr.lower().startswith("/dev/tcp/")):
                ok_tcp, err_tcp = _validate_tcp_target(addr)
                if not ok_tcp:
                    return self._send(json.dumps({"ok": False, "error": err_tcp or "Invalid TCP target"}).encode("utf-8"), "application/json", code=400)
            if addr and req.get("name") and req["name"] != "Meshtastic BLE":
                save_known([{"type": rtype, "name": req["name"], "address": addr}])
            with lock:
                _last_connect_error = ""
                _last_connect_error_addr = None
                if rtype == "auto" or not addr:
                    global _AUTOCONNECT_ALL_ONCE
                    mode = "auto"
                    _manual_reconnect_budget = 0
                    _AUTOCONNECT_ALL_ONCE = True
                    manually_dropped.clear()
                    preferred_addr = None
                    manual_request_addr = None
                    save_state("auto", None)
                elif addr in sessions and _iface_alive(sessions[addr]["iface"]):
                    mode = "manual"
                    _manual_reconnect_budget = 2
                    manually_dropped.discard(addr)
                    active_addr = addr
                    preferred_addr = addr
                    manual_request_addr = None
                    iface = sessions[addr]["iface"]
                    iface._fast_until = time.time() + 60.0
                    if hasattr(iface, "_wake_rx"):
                        iface._wake_rx.set()
                    save_state("manual", addr)
                    _refresh_status_locked()
                    print(f"[{ts()}] [SWITCH] Instant active switch to {sessions[addr]['info']['name']} ({addr})", flush=True)
                    _warn_if_lora_region_unset(addr, sessions[addr]["info"].get("name"), sessions[addr])
                    return self._send(b'{"ok":true,"switched":true}')
                else:
                    mode = "manual"
                    _manual_reconnect_budget = 0
                    manually_dropped.discard(addr)
                    preferred_addr = addr
                    manual_request_addr = addr
                    if not syncing["addr"] or syncing["addr"] != addr:
                        cancel_epoch += 1
                    save_state("manual", addr)
                _refresh_status_locked()
            manager_wake.set()
            return self._send(b'{"ok":true}')

        return self._send(b'{"ok":false,"error":"Unknown endpoint"}', "application/json", code=404)


class MeshMapsHandler(Handler):
    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def do_HEAD(self):
        self._quiet_log = True
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_OPTIONS(self):
        self._quiet_log = True
        self.send_response(204)
        self.end_headers()

    def do_GET(self):
        if self._is_cross_site_browser_req():
            return self._send(b'{"ok":false,"error":"Cross-site request blocked"}', "application/json", code=403)
        if self.path.startswith("/api/scan"):
            _open_ble_window(16.0)
            return super().do_GET()
        if self.path.startswith("/api/ping"):
            with lock:
                act_nm = (sessions[active_addr]["info"]["name"] if (active_addr and active_addr in sessions) else "Standby")
                n_held = len(sessions)
            print(f"[{ts()}] [PING] Bridge diagnostic ping OK (active={act_nm}, held={n_held})", flush=True)
            return self._send(json.dumps({"ok": True, "ts": int(time.time()), "active": act_nm, "held": n_held}).encode("utf-8"), "application/json")
        return super().do_GET()

    def _is_self_reply_target(self, ad, sess, iface, reply_id):
        return _is_self_reply_target_for_radio(ad, sess, iface, reply_id)

    def do_POST(self):
        if self._is_cross_site_browser_req():
            self.close_connection = True
            return self._send(b'{"ok":false,"error":"Cross-site request blocked"}', "application/json", code=403)
        if self._is_disallowed_post_ctype():
            self.close_connection = True
            return self._send(b'{"ok":false,"error":"JSON Content-Type required"}', "application/json", code=415)
        raw_cl = self.headers.get("Content-Length")
        try:
            cl_v = int(raw_cl or 0)
        except (ValueError, TypeError):
            self.close_connection = True
            return self._send(b'{"ok":false,"error":"Invalid Content-Length"}', "application/json", code=400)
        if cl_v < 0:
            self.close_connection = True
            return self._send(b'{"ok":false,"error":"Invalid Content-Length"}', "application/json", code=400)
        if cl_v > MAX_HTTP_BODY_BYTES:
            self.close_connection = True
            return self._send(b'{"ok":false,"error":"Payload too large"}', "application/json", code=413)
        if self.path.startswith("/api/connect"):
            _open_ble_window(25.0)
        return super().do_POST()

# _DOCKER_IDLE_WRITE_GUARD
def _docker_idle_pre_replace(src_p, dst_p):
    if _RUNTIME_MODE == "docker":
        with lock:
            has_act = bool(active_addr)
        if not has_act and os.path.exists(dst_p):
            try:
                os.remove(src_p)
            except Exception:
                pass
            return False
    return True

if getattr(os.replace, "_mm_safe_replace", False) and hasattr(trace_history, "register_pre_replace_hook"):
    trace_history.register_pre_replace_hook("docker_idle_guard", _docker_idle_pre_replace)
elif not getattr(os.replace, "_mm_safe_replace", False):
    _ORIG_ATOMIC_REPLACE = os.replace
    def _safe_docker_replace(src_p, dst_p):
        if _docker_idle_pre_replace(src_p, dst_p) is False:
            return None
        return _ORIG_ATOMIC_REPLACE(src_p, dst_p)
    _safe_docker_replace._mm_safe_replace = True
    os.replace = _safe_docker_replace

# END_MESHMAPS_STANDBY_HANDLER


def _shutdown_all(*_):
    global mode, cancel_epoch
    CACHE.flush_disk()
    with lock:
        mode = "disconnected"
        cancel_epoch += 1
        snap = [s["iface"] for s in sessions.values()]
        sessions.clear()
    for iface in snap:
        safe_close_iface(iface, join_timeout=6.0)

def _sigterm_handler(signum, _frame):
    global mode, cancel_epoch
    print(f"[{ts()}] [SHUTDOWN] Received signal {signum}; disconnecting radios cleanly...", flush=True)
    mode = "disconnected"
    cancel_epoch += 1
    manager_wake.set()
    raise SystemExit(0)

atexit.register(_shutdown_all)
if os.name != "nt" and hasattr(signal, "SIGTERM"):
    try:
        if threading.current_thread() is threading.main_thread():
            signal.signal(signal.SIGTERM, _sigterm_handler)
    except Exception:
        pass
# Clean Ctrl+C on Windows handled via KeyboardInterrupt + atexit without WinError 10038 wakeup socket conflict

def main():
    if not (os.name != "nt" and os.path.exists(os.path.join(_DATA_DIR, ".windows_host_ble"))):
        AUTO_TRACER.start_worker()
    ThreadingHTTPServer.allow_reuse_address = (os.name != "nt")
    ThreadingHTTPServer.daemon_threads = True
    ThreadingHTTPServer.request_queue_size = 256
    srv = ThreadingHTTPServer((BIND_HOST, HTTP_PORT), MeshMapsHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    print(f"[HTTP] Proxy + Radio Switcher UI (v3.6 Wi-Fi Safe + Proven Traceroute): http://127.0.0.1:{HTTP_PORT}", flush=True)
    try:
        while True:
            try:
                manager_loop()
            except (KeyboardInterrupt, SystemExit):
                break
            except Exception as e:
                print(f"[{ts()}] [CRASH-GUARD] Recovered manager_loop: {e}\n{traceback.format_exc()}", flush=True)
                time.sleep(3.0)
    finally:
        _shutdown_all()
        try:
            srv.shutdown()
        except Exception:
            pass

if __name__ == "__main__":
    main()