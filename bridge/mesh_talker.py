import time as _mm_time
_mm_last_bg_pull = {}
import trace_history
trace_history.install()
# MESHMAPS_TOP_BLE_GUARD
import os as _mm_os, sys as _mm_sys, time as _mm_time
if _mm_sys.stdout is None:
    _mm_sys.stdout = open(_mm_os.devnull, "w", encoding="utf-8")
if _mm_sys.stderr is None:
    _mm_sys.stderr = open(_mm_os.devnull, "w", encoding="utf-8")

_RUNTIME_MODE = _mm_os.environ.get("MESHMAPS_RUNTIME", "host")
_HAS_BLE_ADAPTER = not (
    _mm_sys.platform.startswith("linux")
    and not _mm_os.path.exists("/var/run/dbus/system_bus_socket")
    and not _mm_os.path.exists("/run/dbus/system_bus_socket")
)
BLE_ADAPTER = _mm_os.environ.get("MESHMAPS_BLE_ADAPTER", "").strip() or None
_ALLOW_BLE_SCAN_UNTIL = 0.0

def _open_ble_window(sec=5.0):
    global _ALLOW_BLE_SCAN_UNTIL
    _ALLOW_BLE_SCAN_UNTIL = max(_ALLOW_BLE_SCAN_UNTIL, _mm_time.time() + float(sec))

try:
    import inspect as _mm_inspect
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

    async def _winrt_fallback_find_device(addr: str):
        s = str(addr or "").strip().upper()
        if len(s) != 17 or s.count(":") != 5:
            return None
        for pkg in ("winrt.windows", "winsdk.windows", "bleak_winrt.windows"):
            try:
                wbt = __import__(f"{pkg}.devices.bluetooth", fromlist=["BluetoothLEDevice"])
                mac_int = int(s.replace(":", ""), 16)
                dev = await wbt.BluetoothLEDevice.from_bluetooth_address_async(mac_int)
                if dev is not None:
                    nm = getattr(dev, "name", None) or s
                    atype = getattr(dev, "bluetooth_address_type", None)
                    try:
                        dev.close()
                    except Exception:
                        pass
                    return _make_winrt_ble_device(s, nm, mac_int, atype)
            except Exception:
                continue
        return None

    class _WifiSafeBleScanner(_OrigBleakScanner):
        def __init__(self, *a, **kw):
            if _mm_sys.platform.startswith("linux") and BLE_ADAPTER and "adapter" not in kw:
                kw["adapter"] = BLE_ADAPTER
            if _HAS_BLE_ADAPTER and _mm_time.time() <= _ALLOW_BLE_SCAN_UNTIL:
                super().__init__(*a, **kw)
        @classmethod
        async def discover(cls, *a, **kw):
            if not _HAS_BLE_ADAPTER or _mm_time.time() > _ALLOW_BLE_SCAN_UNTIL:
                return {} if kw.get("return_adv") else []
            if _mm_sys.platform.startswith("linux") and BLE_ADAPTER and "adapter" not in kw:
                kw["adapter"] = BLE_ADAPTER
            return await _OrigBleakScanner.discover(*a, **kw)
        @classmethod
        async def find_device_by_address(cls, addr, *a, **kw):
            if not _HAS_BLE_ADAPTER or _mm_time.time() > _ALLOW_BLE_SCAN_UNTIL:
                return None
            if _mm_sys.platform.startswith("linux") and BLE_ADAPTER and "adapter" not in kw:
                kw["adapter"] = BLE_ADAPTER
            found = await _OrigBleakScanner.find_device_by_address(addr, *a, **kw)
            if found is not None:
                return found
            return await _winrt_fallback_find_device(addr)
    _mm_bleak.BleakScanner = _WifiSafeBleScanner

    _OrigBleakClient = _mm_bleak.BleakClient
    class _AdapterBleakClient(_OrigBleakClient):
        def __init__(self, *a, **kw):
            if _mm_sys.platform.startswith("linux") and BLE_ADAPTER and "adapter" not in kw:
                kw["adapter"] = BLE_ADAPTER
            super().__init__(*a, **kw)
    _mm_bleak.BleakClient = _AdapterBleakClient
except Exception:
    pass
# END_MESHMAPS_TOP_BLE_GUARD
import random
import math
import asyncio, atexit, base64, collections, json, os, signal, sys, tempfile, threading, time, traceback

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

class _Tee:
    def __init__(self, orig, path, capture=False):
        self._o = orig
        self._cap = capture
        os.makedirs(os.path.dirname(path), exist_ok=True)
        self._f = open(path, "a", encoding="utf-8", errors="replace", buffering=1)
    def write(self, data):
        if self._cap:
            try:
                _push_log_chunk(data)
            except Exception:
                pass
        for dst in (self._o, self._f):
            try:
                dst.write(data)
                dst.flush()
            except Exception:
                pass
    def flush(self):
        for dst in (self._o, self._f):
            try:
                dst.flush()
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
from meshtastic.protobuf import mesh_pb2, portnums_pb2, telemetry_pb2, storeforward_pb2, config_pb2
from meshtastic.util import findPorts

try:
    from meshtastic.tcp_interface import TCPInterface
except Exception:
    TCPInterface = None

if "SerialInterface" in globals():
    _OrigSerialInterface = SerialInterface
    def SerialInterface(devPath=None, *args, **kwargs):
        s = str(devPath or "")
        if TCPInterface is not None and (s.startswith("/dev/tcp/") or s.lower().startswith("tcp:")):
            raw = s[9:] if s.startswith("/dev/tcp/") else s[4:]
            hp = raw.rsplit(":", 1)
            host = hp[0]
            port = int(hp[1]) if len(hp) > 1 and hp[1].isdigit() else 4403
            return TCPInterface(hostname=host, portNumber=port)
        return _OrigSerialInterface(devPath=devPath, *args, **kwargs)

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
LIVE_PACKET_META = {}  # node_num_int -> {"hops": int, "relay": int, "ts": int}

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
                d = json.load(open(self.path, encoding="utf-8"))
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
    return s.upper() if (rtype == "ble" or ":" in s) else s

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

def load_state():
    if os.path.exists(STATE_FILE):
        try:
            d = json.load(open(STATE_FILE, encoding="utf-8"))
            if d.get("mode") == "disconnected":
                return "disconnected", None
            pref = d.get("preferred") or (d.get("target") or {}).get("address")
            return "auto", (norm_addr(pref) if pref else None)
        except Exception:
            pass
    return "auto", None

def save_state(m, pref):
    write_json(STATE_FILE, {"mode": m, "preferred": pref})

def load_known():
    if os.path.exists(KNOWN_FILE):
        try:
            d = json.load(open(KNOWN_FILE, encoding="utf-8"))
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
            raw = json.load(open(self.path, encoding="utf-8"))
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

    def record_outgoing_toradio(self, addr, to_radio, my_num=None):
        """Captures text messages sent from Meshtastic Web so refresh doesn't wipe your own sent messages."""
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
            self._append_msg_locked(e, fr.packet.id, fr.SerializeToString())

    def _update_node_from_packet_locked(self, e, mp):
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
            if tel.HasField("device_metrics"):
                fr_node.node_info.device_metrics.CopyFrom(tel.device_metrics)
                changed = True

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
                    is_routing_err = bool(getattr(_rt, "error_reason", 0))
                except Exception:
                    pass
            if sender_num and not is_routing_err:
                h_start = int(getattr(mp, "hop_start", 0) or 0)
                h_lim = int(getattr(mp, "hop_limit", 0) or 0)
                r_byte = int(getattr(mp, "relay_node", 0) or 0)
                calc_hops = (h_start - h_lim) if (h_start > 0 and h_start >= h_lim) else None
                prev_m = LIVE_PACKET_META.get(sender_num, {})
                LIVE_PACKET_META[sender_num] = {
                    "hops": calc_hops if calc_hops is not None else prev_m.get("hops"),
                    "relay": r_byte if r_byte else prev_m.get("relay"),
                    "snr": round(float(mp.rx_snr), 2) if mp.rx_snr else prev_m.get("snr"),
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
                            if sf.HasField("text") and sf.text:
                                syn_fr = mesh_pb2.FromRadio()
                                syn_fr.packet.CopyFrom(mp)
                                rr_val = int(getattr(sf, "rr", 0) or 0)
                                bcast_enum = int(getattr(storeforward_pb2.StoreAndForward.RequestResponse, "ROUTER_TEXT_BROADCAST", 8))
                                if rr_val == bcast_enum or int(getattr(mp, "to", 0) or 0) == 0xFFFFFFFF:
                                    syn_fr.packet.to = 0xFFFFFFFF
                                syn_fr.packet.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
                                syn_fr.packet.decoded.payload = bytes(sf.text)
                                rx_t = int(mp.rx_time) if mp.rx_time else now_pkt
                                syn_fr.packet.rx_time = rx_t
                                syn_bytes = syn_fr.SerializeToString()
                                added_sf = self._append_msg_locked(e, mp.id, syn_bytes, rx_ts=rx_t)
                                if added_sf:
                                    txt_preview = bytes(sf.text).decode("utf-8", errors="replace")[:60]
                                    print(f"[{ts()}] [S&F-HISTORY] Recovered stored message on {ad}: {txt_preview}", flush=True)
                                return syn_fr, added_sf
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
                            self._update_node_from_packet_locked(e, mp)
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
                            changed_ni = True
                        if changed_ni:
                            b64 = base64.b64encode(fr.SerializeToString()).decode("ascii")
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
                for n in json.load(open(NODES_OUT, encoding="utf-8")).get("nodes", []):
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

    def build_web_config_burst(self, addr, want_id):
        self.enrich_positions_from_sources()
        with self._lock:
            e = self.data.get(norm_addr(addr))
            if not e or not e.get("complete") or not e.get("my_info") or not e.get("configs"):
                return None
            seq_b64 = [e["my_info"]]
            if e.get("metadata"):
                seq_b64.append(e["metadata"])
            seq_b64.extend((e.get("configs") or {}).values())
            seq_b64.extend((e.get("modules") or {}).values())
            for k in sorted((e.get("channels") or {}).keys(), key=lambda x: int(x) if x.isdigit() else 99):
                seq_b64.append(e["channels"][k])
            if want_id != NODELESS_CONFIG_ID:
                seq_b64.extend((e.get("nodes") or {}).values())
            msg_b64s = [m["b64"] for m in (e.get("messages") or []) if m.get("b64")]
        frames = []
        pkt_id = 1
        for b64 in seq_b64:
            try:
                fr = mesh_pb2.FromRadio()
                fr.ParseFromString(base64.b64decode(b64))
                fr.id = pkt_id
                pkt_id += 1
                frames.append(fr.SerializeToString())
            except Exception:
                pass
        done = mesh_pb2.FromRadio()
        done.id = pkt_id
        pkt_id += 1
        done.config_complete_id = want_id
        frames.append(done.SerializeToString())
        # Replay cached chat history right after config_complete_id so Meshtastic Web restores chats!
        for mb64 in msg_b64s:
            try:
                mfr = mesh_pb2.FromRadio()
                mfr.ParseFromString(base64.b64decode(mb64))
                mfr.id = pkt_id
                pkt_id += 1
                frames.append(mfr.SerializeToString())
            except Exception:
                pass
        return frames

CACHE = RadioCacheStore(CACHE_FILE)

lock = threading.RLock()
ble_hw_lock = threading.Lock()
manager_wake = threading.Event()
from_q = collections.deque(maxlen=4000)

sessions = {}
manually_dropped = set()
syncing = {"addr": None, "name": None, "packets": 0, "phase": "", "cached": False}
active_addr = None
mode, preferred_addr = load_state()
manual_request_addr = None
cancel_epoch = 0
last_scan = []
st = {"mode": mode, "ble_available": bool(_HAS_BLE_ADAPTER), "ble_adapter": BLE_ADAPTER or "default", "runtime": _RUNTIME_MODE, "connected": False, "status": "Starting...", "node": None, "held_count": 0, "stats": {}}

def _radio_summary(addr, sess):
    iface = sess["iface"]
    info = sess["info"]
    nodes_dict = getattr(iface, "nodesByNum", None) or {}
    db_count = len(nodes_dict)
    live_gps = 0
    batt = None
    sats = None
    my_num = (iface.getMyNodeInfo() or {}).get("num") if hasattr(iface, "getMyNodeInfo") else None
    for num, n in list(nodes_dict.items()):
        pos = (n or {}).get("position") or {}
        if pos.get("latitude") is not None or pos.get("latitudeI") is not None:
            live_gps += 1
        if my_num and num == my_num:
            dm = (n or {}).get("deviceMetrics") or {}
            batt = dm.get("batteryLevel")
            sats = pos.get("satsInView")
    cs = CACHE.summary(addr)
    return {
        "address": addr,
        "name": info["name"],
        "type": info["type"],
        "role": "active" if addr == active_addr else "standby",
        "radioDb": db_count,
        "liveGps": live_gps,
        "battery": batt,
        "sats": sats,
        "fastCached": cs["cached"],
    }

def _refresh_status_locked():
    global active_addr
    if active_addr and active_addr not in sessions:
        active_addr = next(iter(sessions.keys()), None)
    if not active_addr and sessions:
        active_addr = next(iter(sessions.keys()))
    n_held = len(sessions)
    st["mode"] = mode
    st["held_count"] = n_held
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
    else:
        st.update({"connected": False, "status": "Searching for radios...", "node": None})

def build_ui_payload():
    with lock:
        _refresh_status_locked()
        known_items = load_known()
        known_by_addr = {x["address"]: x for x in known_items}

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
                nm = (known_by_addr.get(ad) or {}).get("name") or item.get("name") or ad
                avail_map[ad] = {
                    "type": rt,
                    "name": nm,
                    "address": ad,
                    "state": "syncing" if syncing["addr"] == ad else "offline",
                    "packets": syncing["packets"] if syncing["addr"] == ad else 0,
                    "cached": CACHE.has_warm_nodes(ad),
                    "rssi": item.get("rssi"),
                    "seen_ts": item.get("seen_ts"),
                    "os_connected": bool(item.get("os_connected")),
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
            }
        avail_list = sorted(avail_map.values(), key=lambda x: (0 if x["state"] == "syncing" else 1, x["name"]))

        # 3. Previously Connected / Saved & Cached Radios (Bottom Cache Manager Tile)
        saved_addrs = {}
        for k in known_items:
            saved_addrs[k["address"]] = {"type": k["type"], "name": k["name"], "address": k["address"]}
        for cad in CACHE.all_addresses():
            if cad not in saved_addrs:
                saved_addrs[cad] = {"type": "ble" if ":" in cad else "usb", "name": cad, "address": cad}
        for ad, sess in sessions.items():
            if ad not in saved_addrs:
                saved_addrs[ad] = dict(sess["info"])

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

        return dict(st, connected_radios=connected_list, available_radios=avail_list, saved_radios=saved_list)

def _dispose_ble_client(c):
    if c is None:
        return
    try:
        c.disconnect()
    except Exception:
        pass
    try:
        c.close()
    except Exception:
        pass

def safe_close_iface(iface):
    if iface is None:
        return
    try:
        iface._closing = True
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
    def _close():
        try:
            iface.close()
        except Exception:
            pass
        _dispose_ble_client(getattr(iface, "client", None))
    t = threading.Thread(target=_close, daemon=True)
    t.start()
    t.join(3.5)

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
    r"rocmesh|^[^\s_]{1,6}_[0-9a-fA-F]{4}$)",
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
        raw = json.load(open(_SCAN_CACHE_FILE, "r", encoding="utf-8"))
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
            if dev is None:
                return None, False, False
            w_name = (getattr(dev, "name", None) or "").strip()
            if w_name.upper().replace("-", ":") == mac_str or "?" in w_name:
                w_name = ""
            c_stat = getattr(dev, "connection_status", 0)
            is_conn = (int(c_stat) == 1)
            has_mesh_gatt = False
            if hasattr(dev, "get_gatt_services_for_uuid_async"):
                try:
                    srvs = await dev.get_gatt_services_for_uuid_async(mesh_guid, cached_mode)
                    if srvs and getattr(srvs, "services", None) and len(srvs.services) > 0:
                        has_mesh_gatt = True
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
            if has_gatt or (w_nm and _MESH_BLE_NAME_RE.search(w_nm)) or (mac in trusted_macs):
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
                if has_gatt or (best_nm and _MESH_BLE_NAME_RE.search(best_nm)) or (mac_c in trusted_macs):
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


def _ble_discover_map(timeout=6.0, force=False, usb_seed=None, known_map=None, trusted_macs=None):
    global _LAST_BLE_SCAN_TS, _ALLOW_BLE_SCAN_UNTIL, last_scan
    if not _HAS_BLE_ADAPTER:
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
                rec = {"name": None, "rssi": None, "is_mesh": ad in trusted_macs, "ignored": False, "os_connected": False}
                seen_records[ad] = rec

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
                or bool(rec["name"] and _MESH_BLE_NAME_RE.search(rec["name"]))
                or (ad in trusted_macs)
            ):
                rec["is_mesh"] = True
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
                                    "name": m_info.get("name") or known_map.get(m_ad) or f"Meshtastic ({m_ad[-5:]})",
                                    "address": m_ad,
                                    "rssi": m_info.get("rssi"),
                                    "seen_ts": int(m_info.get("seen_ts") or ts_now),
                                    "os_connected": bool(m_info.get("os_connected")),
                                    "live_now": (ts_now - float(m_info.get("seen_ts") or 0)) <= 30.0,
                                })
                        last_scan = cur_list

        if orig_scanner is not None:
            scan_kw = {"detection_callback": _on_adv, "scanning_mode": "active"}
            if sys.platform.startswith("linux") and BLE_ADAPTER:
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
                await scanner.stop()
        else:
            for d in mb.BLEInterface.scan():
                _on_adv(d, None)

        await _winrt_enrich_and_connected(seen_records, trusted_macs)

    try:
        asyncio.set_event_loop(loop)
        loop.run_until_complete(_stream_scan())
        mesh_hits = [ad for ad, r in seen_records.items() if r["is_mesh"] and not r["ignored"]]
        if force or mesh_hits:
            hit_desc = ", ".join(
                f"{seen_records[a]['name'] or known_map.get(a) or a} ({a}{', OS-link' if seen_records[a]['os_connected'] else ''})"
                for a in mesh_hits
            ) or "none in this window"
            print(f"[{ts()}] [SCAN] BLE scan ({eff_timeout:.1f}s): {len(mesh_hits)} Meshtastic node(s) [{hit_desc}] ({len(seen_records)} BLE total)", flush=True)
    except Exception as e:
        print(f"[{ts()}] [SCAN] BLE scan warning: {e}", flush=True)
    finally:
        _BLE_SCAN_ACTIVE.clear()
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
    global last_scan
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

    now = time.time()
    name_updates = []
    if adv_map is not None:
        for ad, tup in adv_map.items():
            nm, is_mesh, rssi_v, os_conn = tup
            if is_mesh or ad in trusted_macs:
                prev_c = _DISCOVERED_BLE_CACHE.get(ad) or {}
                best_nm = nm or prev_c.get("name") or known_map.get(ad) or f"Meshtastic ({ad[-5:]})"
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
        if (ad not in trusted_macs) and (_IGNORE_BLE_NAME_RE.search(_cnm) or _cnm.startswith("Meshtastic (")):
            _DISCOVERED_BLE_CACHE.pop(ad, None)
            continue
        seen_t = float(info.get("seen_ts") or 0)
        out.append({
            "type": "ble",
            "name": known_map.get(ad) or info.get("name") or f"Meshtastic ({ad[-5:]})",
            "address": ad,
            "rssi": info.get("rssi"),
            "seen_ts": int(seen_t),
            "os_connected": bool(info.get("os_connected")),
            "live_now": (now - seen_t) <= 30.0,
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
        d = json.load(open(CLIENT_GPS_FILE, "r", encoding="utf-8"))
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

def dump_maps(iface):
    now_i = int(time.time())
    merged = {}
    if os.path.exists(NODES_OUT):
        try:
            for o in json.load(open(NODES_OUT, encoding="utf-8")).get("nodes", []):
                if o.get("id"):
                    o["isLocalActive"] = False
                    merged[o["id"]] = o
        except Exception:
            pass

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
                    if not (pos.latitude_i or pos.longitude_i):
                        continue
                    lat, lon = pos.latitude_i * 1e-7, pos.longitude_i * 1e-7
                    if lat == 0.0 and lon == 0.0:
                        continue
                    num_i = int(ni.num)
                    nid = ni.user.id or f"!{num_i:08x}"
                    prev = merged.get(nid, {})
                    pmeta = LIVE_PACKET_META.get(num_i, {})
                    lh = _best_lh(now_i, prev.get("lastHeard"), ni.last_heard, pmeta.get("ts"))
                    h_away = pmeta.get("hops") if pmeta.get("hops") is not None else (int(ni.hops_away) if getattr(ni, "hops_away", 0) else prev.get("hopsAway"))
                    snr_v = pmeta.get("snr") if pmeta.get("snr") is not None else (round(float(ni.snr), 2) if ni.snr else prev.get("snr"))
                    sname = (ni.user.short_name or prev.get("shortName") or nid[-4:]).strip()
                    merged[nid] = {
                        "id": nid,
                        "num": num_i,
                        "name": ni.user.long_name or sname or prev.get("name") or nid,
                        "shortName": sname,
                        "lat": round(lat, 6),
                        "lon": round(lon, 6),
                        "alt": pos.altitude if pos.altitude else prev.get("alt"),
                        "battery": ni.device_metrics.battery_level if ni.device_metrics.battery_level else prev.get("battery"),
                        "snr": snr_v,
                        "lastHeard": lh,
                        "hopsAway": h_away,
                        "relayNode": pmeta.get("relay") or prev.get("relayNode"),
                        "role": decode_role_name(ni.user.role) if ni.HasField("user") else (prev.get("role") or "CLIENT"),
                        "hwModel": decode_hw_name(ni.user.hw_model) or prev.get("hwModel"),
                        "isLocalActive": False,
                        "source": "Meshtastic",
                    }
                except Exception:
                    pass
    except Exception:
        pass

    my_num = (iface.getMyNodeInfo() or {}).get("num")
    local_dev_role = None
    try:
        lc = getattr(getattr(iface, "localNode", None), "localConfig", None)
        if lc and hasattr(lc, "device"):
            local_dev_role = decode_role_name(lc.device.role)
    except Exception:
        pass

    gps = {"updated": now_i, "nodeNum": my_num, "hasFix": False, "lat": None, "lon": None, "alt": None, "satsInView": None, "fixQuality": None}

    with lock:
        peer_ifaces = [s["iface"] for s in sessions.values() if s["iface"] is not iface]
        live_ifaces = peer_ifaces + [iface]
    seen_nums = set()
    live = 0
    for lif in live_ifaces:
        is_primary = (lif is iface)
        lif_my = (lif.getMyNodeInfo() or {}).get("num") if hasattr(lif, "getMyNodeInfo") else None
        lif_role = None
        try:
            llc = getattr(getattr(lif, "localNode", None), "localConfig", None)
            if llc and hasattr(llc, "device"):
                lif_role = decode_role_name(llc.device.role)
        except Exception:
            pass
        for num_k, n in list((getattr(lif, "nodesByNum", None) or {}).items()):
            pos, u, dev = n.get("position") or {}, n.get("user") or {}, n.get("deviceMetrics") or {}
            num = n.get("num") or num_k
            seen_nums.add(num)
            lat = pos.get("latitude") if pos.get("latitude") is not None else (pos["latitudeI"] * 1e-7 if pos.get("latitudeI") is not None else None)
            lon = pos.get("longitude") if pos.get("longitude") is not None else (pos["longitudeI"] * 1e-7 if pos.get("longitudeI") is not None else None)
            sats = pos.get("satsInView")
            ok = isinstance(lat, (int, float)) and isinstance(lon, (int, float)) and math.isfinite(lat) and math.isfinite(lon) and not (lat == 0.0 and lon == 0.0)
            if is_primary and num == my_num:
                gps.update({"name": u.get("longName") or u.get("shortName") or "Local Node", "shortName": u.get("shortName"), "hasFix": bool(ok and (sats is None or sats > 0)), "lat": lat if ok else None, "lon": lon if ok else None, "alt": pos.get("altitude"), "satsInView": sats, "fixQuality": pos.get("fixQuality")})
            nid = u.get("id") or (f"!{num:08x}" if isinstance(num, int) else "")
            if not ok and nid in merged:
                lat, lon, ok = merged[nid]["lat"], merged[nid]["lon"], True
            if ok and nid:
                if is_primary:
                    live += 1
                prev = merged.get(nid, {})
                pmeta = LIVE_PACKET_META.get(num, {}) if isinstance(num, int) else {}
                raw_hops = n.get("hopsAway")
                if num == my_num and is_primary:
                    hops_val = 0
                elif pmeta.get("hops") is not None and pmeta.get("ts", 0) >= (n.get("lastHeard") or 0):
                    hops_val = int(pmeta["hops"])
                elif is_primary and raw_hops is not None:
                    hops_val = int(raw_hops)
                elif raw_hops is not None:
                    hops_val = int(raw_hops)
                else:
                    hops_val = prev.get("hopsAway")

                lh = now_i if (num == lif_my) else _best_lh(now_i, prev.get("lastHeard"), n.get("lastHeard"), pmeta.get("ts"))
                snr_v = pmeta.get("snr") if pmeta.get("snr") is not None else (round(float(n["snr"]), 2) if n.get("snr") is not None else prev.get("snr"))
                role_str = (lif_role if (num == lif_my and lif_role) else None) or (decode_role_name(u.get("role")) if u.get("role") is not None else prev.get("role")) or "CLIENT"
                sname = (u.get("shortName") or prev.get("shortName") or nid[-4:]).strip()
                merged[nid] = {
                    "id": nid,
                    "num": int(num) if isinstance(num, int) else prev.get("num"),
                    "name": u.get("longName") or sname or prev.get("name") or "Meshtastic Node",
                    "shortName": sname,
                    "lat": round(float(lat), 6),
                    "lon": round(float(lon), 6),
                    "alt": pos.get("altitude") if pos.get("altitude") is not None else prev.get("alt"),
                    "battery": dev.get("batteryLevel") if dev.get("batteryLevel") is not None else prev.get("battery"),
                    "snr": snr_v,
                    "lastHeard": lh,
                    "hopsAway": hops_val,
                    "relayNode": pmeta.get("relay") or n.get("relayNode") or prev.get("relayNode"),
                    "role": role_str,
                    "hwModel": decode_hw_name(u.get("hwModel")) or prev.get("hwModel"),
                    "isLocalActive": bool(num == my_num),
                    "source": "Meshtastic",
                }

    act_id = f"!{my_num:08x}" if isinstance(my_num, int) else None
    if act_id and act_id not in merged:
        cgps = _load_valid_client_gps()
        if cgps:
            fb_lat, fb_lon = cgps
            sname_fb = (gps.get("shortName") or act_id[-4:]).strip()
            merged[act_id] = {
                "id": act_id,
                "num": int(my_num),
                "name": gps.get("name") or sname_fb or act_id,
                "shortName": sname_fb,
                "lat": fb_lat,
                "lon": fb_lon,
                "alt": None,
                "battery": None,
                "snr": None,
                "lastHeard": now_i,
                "hopsAway": 0,
                "relayNode": None,
                "role": local_dev_role or "CLIENT",
                "hwModel": None,
                "isLocalActive": True,
                "gpsFallback": True,
                "source": "DeviceGPS",
            }
            if gps.get("lat") is None or gps.get("lon") is None:
                gps["lat"] = fb_lat
                gps["lon"] = fb_lon
                gps["approxFallback"] = True
    if act_id and act_id in merged:
        merged[act_id]["isLocalActive"] = True
        merged[act_id]["hopsAway"] = 0
        merged[act_id]["lastHeard"] = now_i
        if local_dev_role:
            merged[act_id]["role"] = local_dev_role

    out = list(merged.values())
    live_2h = sum(1 for x in out if x.get("isLocalActive") or (x.get("lastHeard") and (now_i - x["lastHeard"]) <= 7200))
    payload_obj = {"updated": now_i, "activeNodeNum": my_num, "activeNodeId": act_id, "live2hCount": live_2h, "nodes": out}
    if out:
        write_json(NODES_OUT, payload_obj)
    write_json(GPS_OUT, gps)
    with lock:
        _LATEST_MAP_STATE.update(payload_obj, localGps=gps)
        st["stats"] = {"radioDb": len(seen_nums), "liveGps": live, "mapTotal": len(out), "live2h": live_2h, "localSats": gps["satsInView"]}
    print(f"[{time.strftime('%H:%M:%S')}] Radio DB={len(seen_nums)} | Live(2h)={live_2h}/{len(out)} | Local sats={gps['satsInView']}", flush=True)

class CleanBLE(mb.BLEInterface):
    _gatt_io_lock = threading.Lock()

    def __init__(self, address, label=None, epoch_snap=0, allow_scan=True, *args, **kwargs):
        self._closing = False
        self._gatt_ready = threading.Event()
        self._wake_rx = threading.Event()
        now = time.time()
        self._last_rx = now
        self._last_cfg_rx = now
        self._rx_count = 0
        self._fast_until = 0.0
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
        except Exception:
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
        return self._closing or (cancel_epoch != self._epoch) or (mode == "disconnected")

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
                err_low = str(e).lower()
                if "insufficient authentication" in err_low or "insufficient encryption" in err_low:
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
                    from_q.clear()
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
            # Do NOT push to from_q while !connected: CACHE already captured it and build_web_config_burst replays it cleanly once.
            if self._rx_count % 20 == 0:
                print(f"[{ts()}] [BLE] Syncing {self._label}... ({self._rx_count} packets)", flush=True)
        else:
            if getattr(self, "_bg_sync_active", False) and variant != "packet":
                if variant == "config_complete_id" and fr is not None and fr.config_complete_id == BG_NODEDB_CONFIG_ID:
                    self._bg_sync_active = False
                    self._fast_until = 0.0
                    CACHE.flush_disk()
                    manager_wake.set()
                    print(f"[{ts()}] [CACHE] Fresh NodeDB sync complete for {self._label} ({len(getattr(self, 'nodesByNum', None) or {})} nodes)", flush=True)
                    return
                if variant == "node_info":
                    return super()._handleFromRadio(b)
                return
            if variant != "config_complete_id":
                if variant == "packet" and fr is not None and fr.packet.HasField("decoded") and fr.packet.decoded.portnum == portnums_pb2.PortNum.TEXT_MESSAGE_APP:
                    if not getattr(self, "_last_ingest_added_msg", True):
                        return super()._handleFromRadio(b)
                out_bytes = fr.SerializeToString() if (variant == "packet" and fr is not None) else raw_bytes
                with lock:
                    if active_addr == self._addr:
                        from_q.append(out_bytes)
        return super()._handleFromRadio(b)

    def connect(self, address=None):
        addr = norm_addr(address or self._addr, "ble")
        last_err = None
        for attempt in (1, 2):
            if self._cancelled():
                raise InterruptedError("Switched")
            _open_ble_window(35.0)
            with lock:
                syncing.update({"addr": addr, "name": self._label, "packets": 0, "phase": "Opening GATT", "cached": self._use_fast_cache})
                _refresh_status_locked()
            print(f"[{ts()}] [BLE] Opening GATT client for {self._label} ({addr})...", flush=True)
            c = None
            try:
                c = mb.BLEClient(addr, disconnected_callback=self._on_ble_disconnect)
                with CleanBLE._gatt_io_lock:
                    c.connect()
                self._fast_until = time.time() + 25.0
                self._gatt_ready.set()
                self._wake_rx.set()
                with lock:
                    syncing["phase"] = "Syncing"
                    _refresh_status_locked()
                mode_lbl = "fast cached sync" if self._use_fast_cache else "full initial sync"
                print(f"[{ts()}] [BLE] GATT connected to {self._label} ({mode_lbl})...", flush=True)
                return c
            except Exception as e:
                _dispose_ble_client(c)
                last_err = e
                if self._cancelled():
                    raise InterruptedError("Switched")
                if attempt == 1 and "not found" in str(e).lower() and self._allow_scan:
                    print(f"[{ts()}] [BLE] {self._label} not in Windows BLE cache; brief 4.5s scan...", flush=True)
                    _ble_discover_map(timeout=4.5, force=True)
                    if WIFI_SAFE_BLE:
                        time.sleep(1.2)
                elif attempt == 1:
                    print(f"[{ts()}] [BLE] GATT attempt 1/2 failed for {self._label} ({e}); retrying...", flush=True)
                    time.sleep(2.5)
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
                self._fast_until = 0.0  # Drop immediately into low-airtime notify mode once synced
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
                nodes = json.load(open(NODES_OUT, encoding="utf-8")).get("nodes", [])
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

def request_radio_history(iface, label="radio", window_min=1440, max_msgs=100):
    """Requests offline chat history from any Store & Forward router on the mesh."""
    try:
        my_num = (iface.getMyNodeInfo() or {}).get("num")
        if not my_num:
            return False
        sf = storeforward_pb2.StoreAndForward()
        sf.rr = storeforward_pb2.StoreAndForward.RequestResponse.CLIENT_HISTORY
        sf.history.window = int(window_min)
        if hasattr(sf.history, 'history_messages'):
            sf.history.history_messages = int(max_msgs)
        elif hasattr(sf.history, 'max_messages'):
            sf.history.max_messages = int(max_msgs)
        mp = mesh_pb2.MeshPacket()
        mp.to = 0xFFFFFFFF
        mp.hop_limit = 3
        mp.decoded.portnum = portnums_pb2.PortNum.STORE_FORWARD_APP
        mp.decoded.payload = sf.SerializeToString()
        mp.decoded.want_response = False
        tr = mesh_pb2.ToRadio()
        tr.packet.CopyFrom(mp)
        if hasattr(iface, "_fast_until"):
            iface._fast_until = time.time() + 20.0
        if hasattr(iface, "_wake_rx"):
            iface._wake_rx.set()
        iface._sendToRadio(tr)
        print(f"[{ts()}] [HISTORY] Requested offline S&F chat history ({window_min}m) on {label}", flush=True)
        return True
    except Exception as e:
        print(f"[{ts()}] [HISTORY] S&F request skipped on {label}: {e}", flush=True)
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
        orig = iface._handleFromRadio
        def _usb_hook(b):
            raw_bytes = bytes(b)
            _, is_new_usb = CACHE.ingest(ad, raw_bytes)
            if is_new_usb:
                with lock:
                    if active_addr == ad:
                        from_q.append(raw_bytes)
            return orig(b)
        iface._handleFromRadio = _usb_hook
        CACHE.flush_disk()
        info = {"type": "usb", "name": nm, "address": ad}
        save_known([info])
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
                print(f"[{ts()}] [BLE] Transient GATT drop on {nm}; retrying in 3s...", flush=True)
                time.sleep(3.0)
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
    try:
        lc = getattr(iface, "localNode", None)
        mc = getattr(lc, "moduleConfig", None) if lc else None
        sf_local = bool(mc and getattr(getattr(mc, "store_forward", None), "enabled", False))
        if sf_local or CACHE.summary(ad).get("messages", 0) == 0:
            threading.Timer(5.5, lambda: request_radio_history(iface, nm)).start()
    except Exception:
        pass
    return iface, info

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
    global active_addr, manual_request_addr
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
                    from_q.clear()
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
                already = req_addr in sessions
                if already:
                    active_addr = req_addr
                    manual_request_addr = None
                    from_q.clear()
                    _refresh_status_locked()
            if not already:
                known_lookup = {x["address"]: x for x in last_scan + load_known()}
                cand = known_lookup.get(req_addr, {"type": "ble" if ":" in req_addr else "usb", "name": req_addr, "address": req_addr})
                try:
                    iface, info = _open_candidate(cand, ep, allow_scan=True)
                    with lock:
                        if cancel_epoch != ep or mode == "disconnected":
                            raise InterruptedError("Switched")
                        sessions[info["address"]] = {"iface": iface, "info": info, "connected_at": time.time()}
                        active_addr = info["address"]
                        if manual_request_addr == req_addr:
                            manual_request_addr = None
                        from_q.clear()
                        syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
                        _refresh_status_locked()
                    print(f"[{ts()}] [{info['type'].upper()}] Connected & ACTIVE: {info['name']} ({info['address']})", flush=True)
                    last_dump = 0.0
                except InterruptedError:
                    with lock:
                        syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
                        _refresh_status_locked()
                    continue
                except Exception as e:
                    print(f"[{ts()}] [WARN] Connect failed for {cand.get('name')} ({req_addr}): {e}", flush=True)
                    with lock:
                        if manual_request_addr == req_addr:
                            manual_request_addr = None
                        syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
                        _refresh_status_locked()

        with lock:
            have_any = len(sessions) > 0
        if not have_any:
            global _BOOT_SCAN_DONE, _AUTOCONNECT_ALL_ONCE
            force_scan_now = (not _BOOT_SCAN_DONE) or _AUTOCONNECT_ALL_ONCE
            _BOOT_SCAN_DONE = True
            try_all_ble = _AUTOCONNECT_ALL_ONCE
            _AUTOCONNECT_ALL_ONCE = False

            found = scan_all(timeout=4.5, force=force_scan_now)
            found_addrs = {norm_addr(x["address"], x["type"]) for x in found}
            known_list = load_known()
            trusted_addrs = {norm_addr(k["address"], k.get("type", "ble")) for k in known_list} | set(CACHE.all_addresses())
            if pref:
                trusted_addrs.add(pref)

            cands = []
            try:
                import ble_pin_pair as _bpp_chk
                if _bpp_chk.is_pairing_active():
                    manager_wake.wait(3.0)
                    continue
            except Exception:
                pass
            now_cand = time.time()
            for x in found:
                ad_c = norm_addr(x["address"], x["type"])
                if ad_c in manually_dropped or now_cand < backoff_until.get(ad_c, 0.0):
                    continue
                if not x.get("live_now", True) and not try_all_ble:
                    continue
                if x["type"] == "usb" or try_all_ble or ad_c in trusted_addrs:
                    if x["type"] == "ble":
                        try:
                            import ble_pin_pair as _bpp
                            if _bpp.needs_pin_before_connect(ad_c):
                                continue
                        except Exception:
                            pass
                    cands.append(x)

            for k in known_list:
                if k["address"] in found_addrs and k["address"] not in manually_dropped and not any(norm_addr(c["address"], c["type"]) == k["address"] for c in cands):
                    cands.append(k)
            if pref:
                cands.sort(key=lambda c: 0 if norm_addr(c["address"], c["type"]) == pref else 1)
            connected_one = False
            for cand in cands:
                if cancel_epoch != ep or mode == "disconnected":
                    break
                try:
                    time.sleep(0.5)
                    if cand.get("type") == "ble":
                        _open_ble_window(16.0)
                    iface, info = _open_candidate(cand, ep, allow_scan=True)
                    with lock:
                        if cancel_epoch != ep or mode == "disconnected":
                            safe_close_iface(iface)
                            break
                        sessions[info["address"]] = {"iface": iface, "info": info, "connected_at": time.time()}
                        active_addr = info["address"]
                        from_q.clear()
                        syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
                        _refresh_status_locked()
                    print(f"[{ts()}] [{info['type'].upper()}] Connected & ACTIVE: {info['name']} ({info['address']})", flush=True)
                    connected_one = True
                    last_dump = 0.0
                    last_bg_check = time.time() - 52.0
                    break
                except InterruptedError:
                    break
                except Exception as e:
                    backoff_until[norm_addr(cand.get("address", ""), cand.get("type", "ble"))] = time.time() + 45.0
                    print(f"[{ts()}] [WARN] Could not open {cand.get('name')} ({cand.get('address')}): {e}", flush=True)
            with lock:
                syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
                _refresh_status_locked()
            if not connected_one:
                manager_wake.wait(8.0)
                continue

        # Connect standby radios directly without running disruptive BLE scans while active radio is live
        now = time.time()
        if not WIFI_SAFE_BLE:
            if now - last_bg_check >= 60.0:
                last_bg_check = now
                with lock:
                    held_set = set(sessions.keys()) | set(manually_dropped)
                    scan_seen = {norm_addr(x["address"], x.get("type", "ble")) for x in last_scan}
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
                        with lock:
                            if cancel_epoch != ep or mode == "disconnected":
                                safe_close_iface(iface)
                                break
                            sessions[info["address"]] = {"iface": iface, "info": info, "connected_at": time.time()}
                            if pref and info["address"] == pref and active_addr != pref:
                                active_addr = pref
                                from_q.clear()
                            syncing.update({"addr": None, "name": None, "packets": 0, "phase": "", "cached": False})
                            _refresh_status_locked()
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

UI_HTML = r"""<!doctype html><html><head><meta charset="utf-8"><title>NOMAD Radio Switcher</title><style>
*{box-sizing:border-box}
body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;max-width:1360px;margin:24px auto;padding:0 16px}
.layout{display:grid;grid-template-columns:minmax(500px,680px) minmax(420px,1fr);gap:16px;align-items:stretch}
.col-left{display:flex;flex-direction:column;gap:14px;min-width:0}
.col-right{position:relative;min-width:0}
.log-card{position:absolute;inset:0;display:flex;flex-direction:column;margin-bottom:0 !important}
@media(max-width:980px){.layout{grid-template-columns:1fr}.col-right{height:460px}}
.c{background:#1e293b;border:1px solid #334155;border-radius:10px;padding:16px}
h2{margin:0 0 8px;font-size:18px}.m{color:#94a3b8;font-size:13px}
.r{display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-top:1px solid #334155;gap:10px;flex-wrap:wrap}
.btns{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
button{background:#2563eb;color:#fff;border:0;border-radius:6px;padding:6px 11px;cursor:pointer;font-weight:600;font-size:12.5px}
button.s{background:#475569}button.d{background:#dc2626}button.g{background:#059669}button.w{background:#b45309}button:disabled{opacity:.55;cursor:default}
input,select{background:#0f172a;color:#e2e8f0;border:1px solid #475569;border-radius:6px;padding:6px 9px;font-size:13px}
.dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px;background:#ef4444}.ok{background:#22c55e}.sy{background:#f59e0b}
.b{display:inline-block;font-size:11px;font-weight:700;padding:2px 8px;border-radius:99px;margin-left:6px;vertical-align:middle}
.b-act{background:#065f46;color:#6ee7b7}.b-stb{background:#1e3a8a;color:#93c5fd}.b-syn{background:#78350f;color:#fcd34d}.b-cac{background:#3b0764;color:#d8b4fe}.b-off{background:#334155;color:#cbd5e1}
#logOut{flex:1;min-height:0;overflow-y:auto;background:#090e1a;border:1px solid #263349;border-radius:8px;padding:10px 12px;font:12px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace;color:#cbd5e1;white-space:pre-wrap;word-break:break-word}
.ln{padding:1px 0;border-bottom:1px solid rgba(51,65,85,.22)}
.ln-warn{color:#fbbf24}.ln-err{color:#f87171}.ln-ok{color:#34d399}.ln-cache{color:#c084fc}.ln-chat{color:#38bdf8}.ln-dim{color:#94a3b8}
</style></head><body>
<div class="layout">
  <div class="col-left">
    <div class="c">
      <h2>MeshMaps Radio Switcher &amp; Bridge</h2>
<div style="background:#0f291e;border:1px solid #10b981;color:#d1fae5;padding:9px 12px;border-radius:8px;margin-bottom:12px;font-size:12.5px">
  <b>&#128737;&#65039; Wi-Fi Coexistence Protection Active:</b> Background BLE scanning is disabled (0% 2.4 GHz interference). Click <b>Scan</b> only when discovering a new Bluetooth node.
</div>
<div style="background:#161b22;border:1px solid #30363d;border-radius:8px;padding:10px 12px;margin-bottom:12px;display:flex;flex-wrap:wrap;gap:8px;align-items:center">
  <b style="font-size:13px;color:#e6edf3">&#127760; Add Wi-Fi / TCP Node:</b>
  <input id="mmTcpHost" placeholder="192.168.1.50 or 192.168.1.50:4403" style="background:#0d1117;border:1px solid #30363d;color:#e6edf3;padding:5px 9px;border-radius:6px;font-size:13px;min-width:220px" />
  <input id="mmTcpName" placeholder="Label (e.g. Roof Node)" style="background:#0d1117;border:1px solid #30363d;color:#e6edf3;padding:5px 9px;border-radius:6px;font-size:13px;width:165px" />
  <button type="button" onclick="(async()=>{const h=document.getElementById('mmTcpHost').value.trim();if(!h)return;const n=document.getElementById('mmTcpName').value.trim()||('TCP '+h);const clean=h.replace(/^(tcp:|\/dev\/tcp\/)/i,'');const ad='/dev/tcp/'+clean;await fetch('api/known/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({address:ad,name:n})});await fetch('api/connect',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({address:ad,name:n})});document.getElementById('mmTcpHost').value='';if(typeof load==='function')load();})()">Save &amp; Connect TCP</button>
</div>
<script>
if(new URLSearchParams(location.search).get('embed')==='1'){
  document.addEventListener('DOMContentLoaded',()=>{document.body.style.paddingTop='12px';});
}
</script>
      <div id="st">Loading...</div>
      <div id="stat" class="m" style="margin-top:4px"></div>
      <div id="connBox" style="margin-top:10px"></div>
      <div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap">
        <button id="sb" onclick="scan()">Scan Radios</button>
        <button class="s" onclick="conn({type:'auto'})">Auto-Connect All</button>
        <button class="d" onclick="discAll()">Disconnect All</button>
      </div>
    </div>

    <div class="c">
      <h2>Available Radios (Live Scan)</h2>
      <div class="m" style="margin-bottom:8px">Radios currently advertising or plugged in that are not yet connected.</div>
      <div id="ls" class="m">Loading...</div>
    </div>

    <div class="c">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px">
        <h2 style="margin:0">Previously Connected Radios &amp; Cache</h2>
        <button class="w" onclick="clearCache('')">Clear All Caches</button>
      </div>
      <div class="m" style="margin-bottom:10px">Cached radios serve config &amp; nodes to <b>Meshtastic Web</b> instantly from RAM and skip full node downloads on reconnect. Add/rename radios or clear stale cache below.</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;padding:10px 0;border-top:1px solid #334155">
        <input id="inName" placeholder="Label (e.g. Roof M6)" style="flex:1;min-width:130px">
        <select id="inType"><option value="ble">BLE</option><option value="usb">USB</option></select>
        <input id="inAddr" placeholder="MAC (AA:BB:...) or COM3" style="flex:1.3;min-width:170px">
        <button onclick="saveManual()">Add / Update</button>
      </div>
      <div id="savedBox" class="m">Loading...</div>
    </div>
  </div>

  <div class="col-right">
    <div class="c log-card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
        <div>
          <h2 style="margin:0">Bridge Live Log</h2>
          <div id="logMeta" class="m" style="font-size:12px">Streaming stdout / BLE / cache events...</div>
        </div>
        <div class="btns">
          <label class="m" style="display:flex;align-items:center;gap:5px;cursor:pointer;user-select:none">
            <input type="checkbox" id="chkFollow" checked style="margin:0"> Auto-scroll
          </label>
          <button class="s" onclick="copyLogs()">Copy</button>
          <button class="s" onclick="clearLogView()">Clear View</button>
        </div>
      </div>
      <div id="logOut"></div>
    </div>
  </div>
</div>

<script>
const $=id=>document.getElementById(id);window._av=[];window._cn=[];window._sv=[];
let logSeq=0,logCount=0;
function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function clsFor(t){
  if(/ERR|Traceback|Exception|failed/i.test(t))return'ln ln-err';
  if(/\[WARN\]|Disconnected|dropped|stalled/i.test(t))return'ln ln-warn';
  if(/\[CHAT-LOG\]|\[S&F-HISTORY\]|\[HISTORY\]/.test(t))return'ln ln-chat';
  if(/\[CACHE\]|\[WEB-CACHE\]/.test(t))return'ln ln-cache';
  if(/Connected & ACTIVE|Held multi-node|\[SWITCH\]/.test(t))return'ln ln-ok';
  if(/Radio DB=|\[HTTP\]/.test(t))return'ln ln-dim';
  return'ln';
}
async function pollLogs(){
  try{
    const r=await fetch('api/logs?since='+logSeq).then(x=>x.json());
    const box=$('logOut');
    const lines=r.lines||[];
    if(lines.length){
      const stick=$('chkFollow').checked;
      const frag=document.createDocumentFragment();
      for(const item of lines){
        const d=document.createElement('div');
        d.className=clsFor(item.text);
        d.innerHTML=esc(item.text);
        frag.appendChild(d);
        logCount++;
        if(item.seq>logSeq)logSeq=item.seq;
      }
      box.appendChild(frag);
      while(box.childElementCount>600){box.removeChild(box.firstElementChild);logCount--;}
      if(stick)box.scrollTop=box.scrollHeight;
      $('logMeta').textContent=`Showing ${box.childElementCount} lines · Latest #${logSeq}`;
    }else if(r.seq&&!logSeq){
      logSeq=r.seq;
    }
  }catch(e){}
}
$('logOut').addEventListener('scroll',()=>{
  const b=$('logOut');
  const nearBottom=(b.scrollHeight-b.scrollTop-b.clientHeight)<28;
  $('chkFollow').checked=nearBottom;
});
function clearLogView(){$('logOut').innerHTML='';$('logMeta').textContent='View cleared (waiting for new events...)';}
function copyLogs(){navigator.clipboard.writeText($('logOut').innerText||'');}

function ago(ts){if(!ts)return'never';const s=Math.max(0,Math.floor(Date.now()/1000-ts));if(s<60)return`${s}s ago`;if(s<3600)return`${Math.floor(s/60)}m ago`;return`${Math.floor(s/3600)}h ago`;}
async function poll(){
  try{
    const r=await fetch('api/status').then(x=>x.json());
    const dc=r.connected?'ok':(r.status&&r.status.includes('Sync')?'sy':'');
    const rtTag=r.ble_available?'<span class="b b-act" style="margin-left:8px">Windows Host BLE + USB</span>':'<span class="b b-syn" style="margin-left:8px">Docker Fallback (No Host BLE)</span>';$('st').innerHTML=`<span class="dot ${dc}"></span><b>${r.status}</b> <span class="m">[${r.mode}]</span>${rtTag}`;
    const s=r.stats||{};
    $('stat').textContent=s.mapTotal!==undefined?`Merged NOMAD Map Total: ${s.mapTotal} nodes`:'';
    drawConn(r.connected_radios||[]);
    drawAvail(r.available_radios||[]);
    drawSaved(r.saved_radios||[]);
    if(r.ble_available&&!window._mmAutoScannedFresh&&!(r.connected_radios||[]).length&&!(r.available_radios||[]).length&&!(r.saved_radios||[]).length){window._mmAutoScannedFresh=true;scan();}
  }catch(e){}
}
function drawConn(cs){
  window._cn=cs;
  if(!cs.length){$('connBox').innerHTML='<div class="m" style="padding-top:8px;border-top:1px solid #334155">No radios currently connected.</div>';return;}
  $('connBox').innerHTML=cs.map((c,i)=>{
    const roleBadge=c.role==='active'?'<span class="b b-act">ACTIVE RADIO</span>':'<span class="b b-stb">CONNECTED &middot; STANDBY</span>';
    const cacheBadge=c.fastCached?'<span class="b b-cac">CACHED</span>':'';
    const batt=c.battery!==null&&c.battery!==undefined?` &middot; Batt: ${c.battery}%`:'';
    const sats=c.sats!==null&&c.sats!==undefined?` &middot; Sats: ${c.sats}`:'';
    const actBtn=c.role==='active'?'<button class="g" disabled>Active Radio</button>':`<button onclick="conn(window._cn[${i}])">Make Active</button>`;
    return `<div class="r"><div><b>${c.name}</b>${roleBadge}${cacheBadge}<div class="m">${c.type.toUpperCase()} &middot; ${c.address} &middot; Radio DB: ${c.radioDb} &middot; Live GPS: ${c.liveGps}${batt}${sats}</div></div><div class="btns">${actBtn}<button class="s" onclick="syncHist('${c.address}')" title="Pull Store & Forward offline history">Sync History</button><button class="d" onclick="discOne('${c.address}')">Drop</button></div></div>`;
  }).join('');
}
function drawAvail(ds){
  window._av=ds;
  if(!ds.length){$('ls').innerHTML='<div class="m">No additional disconnected radios seen in last scan. Click "Scan Radios" to search.</div>';return;}
  $('ls').innerHTML=ds.map((d,i)=>{
    const syn=d.state==='syncing'?`<span class="b b-syn">SYNCING (${d.packets||0} pkts)</span>`:'';
    const cac=d.cached?'<span class="b b-cac">CACHED</span>':'';
    const b=d.state==='syncing'?'<button class="s" disabled>Connecting...</button>':`<button onclick="conn(window._av[${i}])">Connect</button>`;
    const sig=d.os_connected?' &middot; <span style="color:#38bdf8">Windows BLE Link Ready</span>':(d.rssi?` &middot; ${d.rssi} dBm`:'');
    const seen=d.seen_ts?` &middot; seen ${ago(d.seen_ts)}`:'';
    return `<div class="r"><div><b>${d.name}</b>${syn}${cac}<div class="m">${d.type.toUpperCase()} &middot; ${d.address}${sig}${seen}</div></div><div class="btns">${b}</div></div>`;
  }).join('');
}
function drawSaved(sv){
  window._sv=sv;
  if(!sv.length){$('savedBox').innerHTML='<div class="m" style="padding-top:8px;border-top:1px solid #334155">No saved radios or cache entries.</div>';return;}
  $('savedBox').innerHTML=sv.map((x,i)=>{
    const stBadge=x.state==='active'?'<span class="b b-act">ACTIVE</span>':(x.state==='standby'?'<span class="b b-stb">STANDBY</span>':(x.state==='syncing'?'<span class="b b-syn">SYNCING</span>':'<span class="b b-off">OFFLINE</span>'));
    const cInfo=x.cached?`Cache: ${x.cachedNodes} nodes, ${x.cachedChannels} ch, ${x.cachedMessages||0} msgs (updated ${ago(x.cacheUpdated)})`:'Cache: empty (next connect runs full sync)';
    const connBtn=(x.state==='offline')?`<button onclick="conn(window._sv[${i}])">Connect</button>`:'';
    const clrBtn=x.cached?`<button class="w" onclick="clearCache('${x.address}')">Clear Cache</button>`:'';
    return `<div class="r"><div><b>${x.name}</b>${stBadge}<div class="m">${x.type.toUpperCase()} &middot; ${x.address} &middot; ${cInfo}</div></div><div class="btns">${connBtn}<button class="s" onclick="fillEdit(${i})">Edit</button>${clrBtn}<button class="d" onclick="removeSaved('${x.address}')">Remove</button></div></div>`;
  }).join('');
}
function fillEdit(i){const x=window._sv[i];if(!x)return;$('inName').value=x.name;$('inType').value=x.type;$('inAddr').value=x.address;$('inName').focus();}
async function saveManual(){
  const name=$('inName').value.trim(),type=$('inType').value,address=$('inAddr').value.trim();
  if(!address)return;
  await fetch('api/known/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:name||address,type,address})});
  $('inName').value='';$('inAddr').value='';poll();
}
async function clearCache(addr){
  await fetch('api/cache/clear',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(addr?{address:addr}:{all:true})});poll();
}
async function removeSaved(addr){
  await fetch('api/known/remove',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({address:addr})});poll();
}
async function scan(){$('sb').disabled=true;$('sb').textContent='Scanning...';try{await fetch('api/scan');await poll();}finally{$('sb').disabled=false;$('sb').textContent='Scan Radios';}}
async function conn(o){await fetch('api/connect',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(o)});poll();}
async function discAll(){await fetch('api/disconnect',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});poll();}
async function syncHist(addr){await fetch('api/history/sync',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({address:addr})});setTimeout(poll,1000);}
async function discOne(addr){await fetch('api/disconnect',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({address:addr})});poll();}
poll();pollLogs();setInterval(poll,1500);setInterval(pollLogs,1000);
</script><script src="api/pin-ui.js?v=20261129_193111"></script>
</body></html>"""

class Handler(BaseHTTPRequestHandler):
    _last_503_log = 0.0

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError, OSError):
            pass

    def log_message(self, fmt, *a):
        if getattr(self, "_quiet_log", False):
            return
        code = str(a[1]) if len(a) > 1 else ""
        if self.path.startswith(("/api/status", "/api/update-status", "/api/update-progress", "/api/logs", "/api/trace-history", "/api/pair-status", "/api/pin-ui.js?v=20261129_193111", "/api/traceroutes", "/api/map-state", "/api/v1/fromradio")) and code in ("200", "204"):
            return
        if self.path.startswith("/api/v1/toradio") and code == "503":
            now = time.time()
            if now - Handler._last_503_log < 15.0:
                return
            Handler._last_503_log = now
        print(f"[{ts()}] [HTTP] {self.command} {self.path} -> {code}", flush=True)

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, PUT, POST, HEAD, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, X-Requested-With, Cache-Control, Pragma, *")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "86400")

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
        if self.path in ("/", "") or self.path.startswith("/?"):
            return self._send(UI_HTML.encode("utf-8"), "text/html; charset=utf-8")
        if self.path.startswith("/api/status"):
            return self._send(json.dumps(build_ui_payload()).encode("utf-8"), "application/json")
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
                    ms_snap.update(json.load(open(NODES_OUT, encoding="utf-8")))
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
        if self.path.startswith("/api/v1/fromradio"):
            with lock:
                pkt = from_q.popleft() if from_q else b""
                sess = sessions.get(active_addr)
                iface = sess["iface"] if sess else None
            if not pkt and iface and hasattr(iface, "_wake_rx"):
                iface._wake_rx.set()
            return self._send(pkt, "application/x-protobuf")
        if self.path.startswith("/json/report"):
            return self._send(b'{"status":"ok","data":{"airtime":{},"memory":{},"power":{},"radio":{},"wifi":{}}}', "application/json")
        self._send(b"OK", "text/plain")

    def do_POST(self):
        global mode, preferred_addr, manual_request_addr, active_addr, cancel_epoch
        raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        req = json.loads(raw.decode("utf-8")) if raw else {}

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
            ad = norm_addr(req.get("address", ""))
            with lock:
                sess = sessions.get(ad or active_addr)
            if sess and _iface_alive(sess["iface"]):
                iface = sess["iface"]
                # Also wake BLE reader immediately to drain any pending offline packets in fromRadioQueue
                iface._fast_until = time.time() + 20.0
                if hasattr(iface, "_wake_rx"):
                    iface._wake_rx.set()
                request_radio_history(iface, sess["info"]["name"])
                return self._send(b'{"ok":true}')
            return self._send(b'{"ok":false}', code=404)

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
                popped = None
                with lock:
                    manually_dropped.add(drop_addr)
                    popped = sessions.pop(drop_addr, None)
                    _refresh_status_locked()
                if popped:
                    safe_close_iface(popped["iface"])
                    print(f"[{ts()}] [DROP] Disconnected single radio {drop_addr}", flush=True)
                return self._send(b'{"ok":true}')
            with lock:
                mode = "disconnected"
                manual_request_addr = None
                cancel_epoch += 1
                save_state("disconnected", preferred_addr)
                _refresh_status_locked()
            manager_wake.set()
            return self._send(b'{"ok":true}')

        if self.path.startswith("/api/connect"):
            rtype = req.get("type", "ble")
            addr = norm_addr(req.get("address", ""), rtype) if req.get("address") else ""
            if addr and req.get("name") and req["name"] != "Meshtastic BLE":
                save_known([{"type": rtype, "name": req["name"], "address": addr}])
            with lock:
                mode = "auto"
                if rtype == "auto" or not addr:
                    global _AUTOCONNECT_ALL_ONCE
                    _AUTOCONNECT_ALL_ONCE = True
                    manually_dropped.clear()
                    preferred_addr = None
                    manual_request_addr = None
                    save_state("auto", None)
                elif addr in sessions and _iface_alive(sessions[addr]["iface"]):
                    manually_dropped.discard(addr)
                    active_addr = addr
                    preferred_addr = addr
                    manual_request_addr = None
                    from_q.clear()
                    iface = sessions[addr]["iface"]
                    iface._fast_until = time.time() + 60.0
                    if hasattr(iface, "_wake_rx"):
                        iface._wake_rx.set()
                    save_state("auto", addr)
                    _refresh_status_locked()
                    print(f"[{ts()}] [SWITCH] Instant active switch to {sessions[addr]['info']['name']} ({addr})", flush=True)
                    return self._send(b'{"ok":true,"switched":true}')
                else:
                    manually_dropped.discard(addr)
                    preferred_addr = addr
                    manual_request_addr = addr
                    if not sessions and syncing["addr"] and syncing["addr"] != addr:
                        cancel_epoch += 1
                    save_state("auto", addr)
                _refresh_status_locked()
            manager_wake.set()
            return self._send(b'{"ok":true}')

        self.do_PUT(raw)

    _last_burst_sig = (None, 0, 0.0)

    def do_PUT(self, raw=None):
        if not self.path.startswith("/api/v1/toradio"):
            return self._send(b"OK", "text/plain")
        if raw is None:
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        if not raw:
            return self._send(b"", "text/plain", 200)
        try:
            tr = mesh_pb2.ToRadio()
            tr.ParseFromString(raw)
        except Exception as e:
            return self._send(str(e).encode("utf-8"), "text/plain", 400)

        with lock:
            cur_addr = active_addr or syncing.get("addr") or preferred_addr
            if not cur_addr:
                all_cached = CACHE.all_addresses()
                cur_addr = all_cached[0] if all_cached else None
            sess = sessions.get(cur_addr) if cur_addr else None
            iface = sess["iface"] if sess else None
            alive = bool(iface is not None and _iface_alive(iface))

        if tr.want_config_id and cur_addr:
            burst = CACHE.build_web_config_burst(cur_addr, tr.want_config_id)
            if burst:
                now = time.time()
                with lock:
                    from_q.clear()
                    from_q.extend(burst)
                    Handler._last_burst_sig = (cur_addr, int(tr.want_config_id), now)
                if alive:
                    iface._fast_until = now + 30.0
                    if hasattr(iface, "_wake_rx"):
                        iface._wake_rx.set()
                state_lbl = "live" if alive else "offline-standby"
                print(f"[{ts()}] [WEB-CACHE] Served {len(burst)} cached frames to Meshtastic Web for {cur_addr} ({state_lbl})", flush=True)
                return self._send(b"", "text/plain", 200)

        if not alive:
            if not tr.HasField("packet"):
                self._quiet_log = True
                return self._send(b"", "text/plain", 200)
            return self._send(b"Radio reconnecting", "text/plain", 503)

        try:
            pv = tr.WhichOneof("payload_variant")
            if pv == "disconnect":
                self._quiet_log = True
                return self._send(b"", "text/plain", 200)
            if pv in ("heartbeat", None):
                self._quiet_log = True
                now = time.time()
                if now - getattr(iface, "_last_web_hb", 0.0) < 60.0:
                    return self._send(b"", "text/plain", 200)
                iface._last_web_hb = now
            if tr.want_config_id:
                with lock:
                    from_q.clear()
                iface._fast_until = time.time() + 120.0
            elif pv == "packet" and tr.packet.HasField("decoded") and tr.packet.decoded.portnum == portnums_pb2.PortNum.TRACEROUTE_APP:
                iface._fast_until = time.time() + 38.0
                my_n_tr = (iface.getMyNodeInfo() or {}).get("num") if hasattr(iface, "getMyNodeInfo") else None
                dst_n_tr = int(getattr(tr.packet, "to", 0) or 0)
                if my_n_tr and dst_n_tr and dst_n_tr != 0xFFFFFFFF:
                    TRACES.mark_pending(my_n_tr, dst_n_tr, req_id=int(getattr(tr.packet, "id", 0) or 0))
            my_num = (iface.getMyNodeInfo() or {}).get("num") if hasattr(iface, "getMyNodeInfo") else None
            CACHE.record_outgoing_toradio(cur_addr, tr, my_num=my_num)
            CACHE.flush_disk()
            is_admin = bool(pv == "packet" and tr.packet.HasField("decoded") and tr.packet.decoded.portnum == getattr(portnums_pb2.PortNum, "ADMIN_APP", 6))
            if pv not in ("heartbeat", None) and not is_admin and hasattr(iface, "_wake_rx"):
                iface._wake_rx.set()
            if getattr(iface, "_closing", False):
                return self._send(b"", "text/plain", 200)
            iface._sendToRadio(tr)
            self._send(b"", "text/plain", 200)
        except Exception as e:
            print(f"[{ts()}] [TORADIO ERR] {e}\n{traceback.format_exc()}", flush=True)
            self._send(str(e).encode("utf-8"), "text/plain", 500)

# MESHMAPS_STANDBY_HANDLER
_STANDBY_LOCK = threading.Lock()
_STANDBY_Q = collections.deque(maxlen=64)
_LAST_WEB_ACTIVE_ADDR = None

def _fill_standby_handshake(cfg_id):
    frames = []
    try:
        f1 = mesh_pb2.FromRadio(); f1.id = 1; f1.my_info.my_node_num = 0x4D4D0001
        frames.append(f1.SerializeToString())
        f2 = mesh_pb2.FromRadio(); f2.id = 2
        f2.node_info.num = 0x4D4D0001
        f2.node_info.user.id = "!4d4d0001"
        f2.node_info.user.long_name = "MeshMaps Bridge (Select Radio in Switcher)"
        f2.node_info.user.short_name = "MMAP"
        frames.append(f2.SerializeToString())
        try:
            f3 = mesh_pb2.FromRadio(); f3.id = 3; f3.metadata.firmware_version = "2.6.0.meshmaps"
            frames.append(f3.SerializeToString())
        except Exception:
            pass
        try:
            f4 = mesh_pb2.FromRadio(); f4.id = 4
            f4.config.lora.use_preset = True; f4.config.lora.region = 1; f4.config.lora.hop_limit = 7
            frames.append(f4.SerializeToString())
        except Exception:
            pass
        try:
            f5 = mesh_pb2.FromRadio(); f5.id = 5
            f5.channel.index = 0; f5.channel.role = 1; f5.channel.settings.name = "LongFast"; f5.channel.settings.psk = b"\x01"
            frames.append(f5.SerializeToString())
        except Exception:
            pass
        f6 = mesh_pb2.FromRadio(); f6.id = 6; f6.config_complete_id = int(cfg_id)
        frames.append(f6.SerializeToString())
    except Exception:
        pass
    with _STANDBY_LOCK:
        _STANDBY_Q.clear()
        for b in frames:
            _STANDBY_Q.append(b)

class MeshMapsHandler(Handler):
    def end_headers(self):
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, HEAD, OPTIONS")
        super().end_headers()

    def do_HEAD(self):
        self._quiet_log = True
        ct = "application/x-protobuf" if "/api/v1/" in self.path else "application/json"
        self.send_response(200)
        self.send_header("Content-Type", ct)
        self.send_header("Content-Length", "0")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()

    def do_OPTIONS(self):
        self._quiet_log = True
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()

    def do_GET(self):
        if self.path.startswith("/api/scan"):
            _open_ble_window(16.0)
            return super().do_GET()
        if self.path.startswith("/json/report"):
            self._quiet_log = True
            return self._send(b'{"status":"ok","data":{"air_period_tx":0,"air_period_rx":0,"wifi_rssi":-42,"has_wifi":true}}', "application/json", 200)
        if self.path.startswith("/hotspot-detect.html"):
            self._quiet_log = True
            return self._send(b"<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>", "text/html", 200)
        if self.path.startswith("/api/v1/fromradio"):
            with lock:
                has_radio = bool(active_addr)
            if has_radio:
                return super().do_GET()
            self._quiet_log = True
            with _STANDBY_LOCK:
                pkt = _STANDBY_Q.popleft() if _STANDBY_Q else b""
            return self._send(pkt, "application/x-protobuf", 200)
        return super().do_GET()

    def do_POST(self):
        if self.path.startswith("/api/connect"):
            _open_ble_window(14.0)
            with lock:
                global mode
                mode = "manual"
        return super().do_POST()

    def do_PUT(self):
        if self.path.startswith("/api/v1/toradio"):
            with lock:
                alive = bool(active_addr and active_addr in sessions and _iface_alive(sessions[active_addr]["iface"]))
            if alive:
                return super().do_PUT()
            n = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(n) if n > 0 else b""
            try:
                tr = mesh_pb2.ToRadio()
                tr.ParseFromString(raw)
                if tr.want_config_id:
                    _fill_standby_handshake(int(tr.want_config_id))
            except Exception:
                pass
            self._quiet_log = True
            return self._send(b"", "application/x-protobuf", 200)
        return super().do_PUT()

# _DOCKER_IDLE_WRITE_GUARD
_ORIG_ATOMIC_REPLACE = os.replace
def _safe_docker_replace(src_p, dst_p):
    if _RUNTIME_MODE == "docker":
        with lock:
            has_act = bool(active_addr)
        if not has_act and os.path.exists(dst_p):
            try: os.remove(src_p)
            except Exception: pass
            return
    return _ORIG_ATOMIC_REPLACE(src_p, dst_p)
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
        safe_close_iface(iface)

atexit.register(_shutdown_all)
# Clean Ctrl+C handled via KeyboardInterrupt + atexit without WinError 10038 wakeup socket conflict

def main():
    if not (os.name != "nt" and os.path.exists(os.path.join(_DATA_DIR, ".windows_host_ble"))):
        AUTO_TRACER.start_worker()
    ThreadingHTTPServer.allow_reuse_address = (os.name != "nt")
    ThreadingHTTPServer.daemon_threads = True
    ThreadingHTTPServer.request_queue_size = 256
    srv = ThreadingHTTPServer((BIND_HOST, HTTP_PORT), MeshMapsHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    print(f"[HTTP] Proxy + Radio Switcher UI (v3.6 Wi-Fi Safe + Proven Traceroute): http://127.0.0.1:{HTTP_PORT}", flush=True)
    while True:
        try:
            manager_loop()
        except KeyboardInterrupt:
            break
        except Exception as e:
            print(f"[{ts()}] [CRASH-GUARD] Recovered manager_loop: {e}\n{traceback.format_exc()}", flush=True)
            time.sleep(3.0)

if __name__ == "__main__":
    main()