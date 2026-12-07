import builtins
import io
import json
import os
import re
import socket
import threading
import urllib.parse

_DATA_DIR = os.environ.get("MESHMAPS_DATA_DIR", "/data/ui")
_QUAR_PATH = os.path.join(_DATA_DIR, "usb-quarantine.json")
_q_lock = threading.RLock()
_quarantined = set()
_manual_allow = set()
_cached_scan_radios = {}  # UPPER_ADDR -> radio dict from last explicit /api/scan
_last_status_bytes = b'{"ok":true,"connected":false,"connecting":false,"ble_available":true}'

_RE_USB_FAIL = re.compile(r"Could not open USB .*?\((COM\d+|/dev/tty\w+)\)|Connecting to (COM\d+) failed", re.I)

def _load_quarantine():
    if os.path.exists(_QUAR_PATH):
        try:
            with open(_QUAR_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, list):
                with _q_lock:
                    _quarantined.update(str(x).upper() for x in data if x)
        except Exception:
            pass

def _save_quarantine():
    try:
        os.makedirs(_DATA_DIR, exist_ok=True)
        tmp = _QUAR_PATH + ".tmp"
        with _q_lock:
            items = sorted(_quarantined)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(items, f)
        os.replace(tmp, _QUAR_PATH)
    except Exception:
        pass

def quarantine_port(port_name: str):
    p = str(port_name or "").strip().upper()
    if not p:
        return
    with _q_lock:
        if p in _quarantined:
            return
        _quarantined.add(p)
    _save_quarantine()

def allow_manual_port(port_name: str):
    p = str(port_name or "").strip().upper()
    if not p:
        return
    with _q_lock:
        _manual_allow.add(p)
        _quarantined.discard(p)
    _save_quarantine()

def _is_phantom_or_quarantined(port_info) -> bool:
    dev = str(getattr(port_info, "device", "") or "").strip().upper()
    desc = str(getattr(port_info, "description", "") or "").lower()
    hwid = str(getattr(port_info, "hwid", "") or "").upper()
    if "BTHENUM" in hwid or "BLUETOOTH" in desc or "PNP0501" in hwid:
        return True
    with _q_lock:
        if dev in _manual_allow:
            return False
        if dev in _quarantined:
            return True
    return False

def _addr_of(obj):
    if not isinstance(obj, dict):
        return ""
    return str(obj.get("address") or obj.get("addr") or obj.get("id") or obj.get("port") or "").strip().upper()

def _ingest_scan_payload(raw_bytes):
    try:
        d = json.loads(raw_bytes.decode("utf-8"))
        items = d if isinstance(d, list) else (
            d.get("available") or d.get("radios") or d.get("devices") or d.get("results") or d.get("scan") or []
            if isinstance(d, dict) else []
        )
        if isinstance(items, list):
            with _q_lock:
                _cached_scan_radios.clear()
                for it in items:
                    a = _addr_of(it)
                    if a and a not in _quarantined:
                        _cached_scan_radios[a] = it
    except Exception:
        pass

def _preserve_scanned_in_status(raw_bytes):
    try:
        d = json.loads(raw_bytes.decode("utf-8"))
        if not isinstance(d, dict):
            return raw_bytes

        # Identify all currently connected addresses so we only keep disconnected radios in Available
        connected_addrs = set()
        for ck in ("active_addr", "active_address", "address", "connected_address"):
            if isinstance(d.get(ck), str) and d.get("connected"):
                connected_addrs.add(d[ck].strip().upper())
        for lk in ("connected_radios", "radios", "sessions", "connections", "standby_radios"):
            val = d.get(lk)
            if isinstance(val, list):
                for item in val:
                    if isinstance(item, dict) and (item.get("connected", True) or lk in ("connected_radios", "sessions", "standby_radios")):
                        a = _addr_of(item)
                        if a:
                            connected_addrs.add(a)

        # Remove quarantined dead COM ports from known/saved lists in status output
        with _q_lock:
            quar_copy = set(_quarantined) - set(_manual_allow)
            scan_copy = dict(_cached_scan_radios)

        for kk in ("known", "known_radios", "cached_radios", "saved_radios", "history"):
            if isinstance(d.get(kk), list):
                d[kk] = [x for x in d[kk] if _addr_of(x) not in quar_copy]

        # Find the Available Radios list field in status JSON and keep scanned disconnected radios visible
        for ak in ("available", "available_radios", "scan_results", "scanned", "discovered"):
            if isinstance(d.get(ak), list):
                cur_list = [x for x in d[ak] if _addr_of(x) not in quar_copy and _addr_of(x) not in connected_addrs]
                seen = {_addr_of(x) for x in cur_list if _addr_of(x)}
                # Also learn any newly reported available items
                for x in cur_list:
                    ax = _addr_of(x)
                    if ax:
                        with _q_lock:
                            _cached_scan_radios[ax] = x
                # Preserve other scanned radios when one radio starts connecting
                for a, cached_item in scan_copy.items():
                    if a not in connected_addrs and a not in seen and a not in quar_copy:
                        cur_list.append(cached_item)
                        seen.add(a)
                d[ak] = cur_list
                break

        try:
            import meshweb_hub
            meshweb_hub.note_status_payload(d)
            meta = meshweb_hub.get_session_meta()
            d["switch_epoch"] = meta["switch_epoch"]
            d["active_addr_norm"] = meta["active_addr"]
            d["active_node_id"] = meta["active_node_id"]
            d["chat_count"] = meta["chat_count"]
            d["wifi_safe_single_ble"] = meta["wifi_safe_single_ble"]
        except Exception:
            pass
        return json.dumps(d).encode("utf-8")
    except Exception:
        return raw_bytes

def wrap_http_handler(cls, main_mod):
    if getattr(cls, "_usb_guard_wrapped", False):
        return cls
    orig_get = getattr(cls, "do_GET", None)
    orig_post = getattr(cls, "do_POST", None)

    def _capture_upstream(self, fn):
        buf = io.BytesIO()
        cap = {"code": 200, "headers": []}
        orig_sr = self.send_response
        orig_sh = self.send_header
        orig_eh = self.end_headers
        orig_wf = self.wfile

        class _BufWriter:
            def write(self, b):
                buf.write(b)
                return len(b)
            def flush(self):
                pass

        self.send_response = lambda code, message=None: cap.__setitem__("code", code)
        self.send_header = lambda k, v: cap["headers"].append((k, v))
        self.end_headers = lambda: None
        self.wfile = _BufWriter()
        try:
            fn(self)
        finally:
            self.send_response = orig_sr
            self.send_header = orig_sh
            self.end_headers = orig_eh
            self.wfile = orig_wf
        return cap["code"], cap["headers"], buf.getvalue()

    def _send_captured(self, code, headers, body_bytes):
        self.send_response(code)
        for k, v in headers:
            if k.lower() != "content-length":
                self.send_header(k, v)
        self.send_header("Content-Length", str(len(body_bytes)))
        self.end_headers()
        if body_bytes:
            self.wfile.write(body_bytes)

    _MAX_UG_BODY = 262144

    def _ug_send_err(h, code, msg_bytes):
        h.close_connection = True
        h.send_response(code)
        h.send_header("Content-Type", "application/json")
        h.send_header("Content-Length", str(len(msg_bytes)))
        h.send_header("X-Content-Type-Options", "nosniff")
        h.end_headers()
        h.wfile.write(msg_bytes)

    def do_GET(self):
        global _last_status_bytes
        if str(self.headers.get("Sec-Fetch-Site") or "").strip().lower() == "cross-site":
            return _ug_send_err(self, 403, b'{"ok":false,"error":"Cross-site request blocked"}')
        p = urllib.parse.urlsplit(self.path).path
        if p == "/api/status":
            lk = getattr(main_mod, "lock", None)
            if lk is not None and hasattr(lk, "acquire"):
                got = lk.acquire(timeout=0.30)
                if not got:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(_last_status_bytes)))
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("X-Content-Type-Options", "nosniff")
                    self.end_headers()
                    self.wfile.write(_last_status_bytes)
                    return
                lk.release()

            code, hdrs, raw = _capture_upstream(self, orig_get)
            if code == 200 and raw.startswith(b"{"):
                raw = _preserve_scanned_in_status(raw)
                _last_status_bytes = raw
            return _send_captured(self, code, hdrs, raw)

        if p == "/api/scan":
            code, hdrs, raw = _capture_upstream(self, orig_get)
            if code == 200 and raw:
                _ingest_scan_payload(raw)
            return _send_captured(self, code, hdrs, raw)

        return orig_get(self)

    def do_POST(self):
        if str(self.headers.get("Sec-Fetch-Site") or "").strip().lower() == "cross-site":
            return _ug_send_err(self, 403, b'{"ok":false,"error":"Cross-site request blocked"}')
        ctype = str(self.headers.get("Content-Type") or "").strip().lower()
        if bool(ctype) and ctype.startswith(("text/plain", "application/x-www-form-urlencoded", "multipart/form-data")):
            return _ug_send_err(self, 415, b'{"ok":false,"error":"JSON Content-Type required"}')
        p = urllib.parse.urlsplit(self.path).path
        if p == "/api/connect":
            raw_cl = self.headers.get("Content-Length")
            try:
                ln = int(raw_cl or 0)
            except (ValueError, TypeError):
                ln = -1
            if ln < 0:
                return _ug_send_err(self, 400, b'{"ok":false,"error":"Invalid Content-Length"}')
            if ln > _MAX_UG_BODY:
                return _ug_send_err(self, 413, b'{"ok":false,"error":"Payload too large"}')
            raw_body = self.rfile.read(ln) if ln > 0 else b""
            orig_rfile = self.rfile
            self.rfile = io.BytesIO(raw_body)
            try:
                try:
                    req = json.loads(raw_body.decode("utf-8")) if raw_body else {}
                    addr = str(req.get("address") or req.get("addr") or req.get("port") or "").strip().upper()
                    if re.match(r"^COM\d+$", addr) or addr.startswith("/DEV/TTY"):
                        allow_manual_port(addr)
                except Exception:
                    pass
                return orig_post(self) if orig_post else None
            finally:
                self.rfile = orig_rfile
        return orig_post(self) if orig_post else None

    cls.do_GET = do_GET
    cls.do_POST = do_POST
    cls._usb_guard_wrapped = True
    return cls

_installed = False

def install():
    global _installed
    if _installed:
        return
    _installed = True
    _load_quarantine()

    # Enforce exclusive port ownership on Windows so no stray Python process can share :8651
    import http.server, socketserver
    socketserver.TCPServer.request_queue_size = 128
    http.server.HTTPServer.request_queue_size = 128
    if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
        orig_bind = http.server.HTTPServer.server_bind
        def _exclusive_bind(self):
            self.allow_reuse_address = False
            try:
                self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 0)
            except Exception:
                pass
            try:
                self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            except Exception:
                pass
            return orig_bind(self)
        http.server.HTTPServer.server_bind = _exclusive_bind

    try:
        import serial.tools.list_ports as lp
        orig_comports = lp.comports
        lp.comports = lambda *a, **kw: [p for p in orig_comports(*a, **kw) if not _is_phantom_or_quarantined(p)]
    except Exception:
        pass

    orig_print = builtins.print
    def _watching_print(*args, **kwargs):
        orig_print(*args, **kwargs)
        try:
            msg = " ".join(str(a) for a in args) if args else ""
            m = _RE_USB_FAIL.search(msg)
            if m:
                port = m.group(1) or m.group(2)
                if port:
                    quarantine_port(port)
        except Exception:
            pass
    builtins.print = _watching_print

    import sys
    orig_srv_init = http.server.ThreadingHTTPServer.__init__
    def _hooked_srv_init(self, server_address, RequestHandlerClass, bind_and_activate=True):
        main_mod = sys.modules.get("__main__")
        wrap_http_handler(RequestHandlerClass, main_mod)
        return orig_srv_init(self, server_address, RequestHandlerClass, bind_and_activate)
    http.server.ThreadingHTTPServer.__init__ = _hooked_srv_init