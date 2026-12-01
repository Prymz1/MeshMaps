import updater as _mm_updater
# --- Multi-Threaded Keep-Alive Server Boost (Winsock backlog=256) ---
import http.server as _hs, socketserver as _ss, threading as _th_srv
_ss.TCPServer.request_queue_size = 256
_ss.TCPServer.allow_reuse_address = True

if not getattr(_hs.HTTPServer, "_mm_threaded_patched", False):
    def _mm_process_req_thread(self, request, client_address):
        try:
            self.finish_request(request, client_address)
        except Exception:
            self.handle_error(request, client_address)
        finally:
            self.shutdown_request(request)

    def _mm_process_request(self, request, client_address):
        t = _th_srv.Thread(target=_mm_process_req_thread, args=(self, request, client_address), daemon=True)
        t.start()

    _hs.HTTPServer.daemon_threads = True
    _hs.HTTPServer.request_queue_size = 256
    _hs.HTTPServer.process_request = _mm_process_request
    _hs.HTTPServer._mm_threaded_patched = True
# --- End Multi-Threaded Boost ---

import builtins
import datetime
import glob
import io
import json
import os
import re
import sys
import threading
import time
import urllib.parse
import zlib

def _resolve_data_dir() -> str:
    env_d = os.environ.get("MESHMAPS_DATA_DIR", "").strip()
    if env_d and os.path.isdir(env_d):
        return env_d
    rel_d = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "data", "ui"))
    if os.path.isdir(os.path.dirname(rel_d)):
        os.makedirs(rel_d, exist_ok=True)
        return rel_d
    if os.path.isdir("/data/ui"):
        return "/data/ui"
    os.makedirs(rel_d, exist_ok=True)
    return rel_d

_DATA_DIR = _resolve_data_dir()
_HUB_CHAT_PATH = os.path.join(_DATA_DIR, "mesh-chat-log.json")
_WIFI_SAFE_SINGLE_BLE = os.environ.get("MESHMAPS_ALLOW_MULTI_BLE", "0").strip() != "1"

_SKIP_JSON_NAMES = {
    "mesh-coverage.geojson", "mesh-connectedness.json", "trace-history.json",
    "mesh-traces.json", "local-gps.json", "meshmaps-config.json", "style.json"
}

_lock = threading.RLock()
_ble_tx_lock = threading.Lock()
_last_ble_tx_ts = 0.0

_ifaces_by_addr = {}          # UPPER_ADDR -> MeshInterface
_raw_cfg_by_addr = {}         # UPPER_ADDR -> {"my_info": bytes, "metadata": bytes, "channels": {}}
_clients = {}                 # cid -> {"q": list[bytes], "radio_key": str, "ts": float, "config_done": bool, "delivered_chat_ids": set[int]}
_chat_store = {}              # SCOPE_KEY -> list[dict]

_last_active_key = ""
_switch_epoch = 1
_ble_writes_triggered = 0
_status_hint = {"active_addr": "", "active_node_id": "", "active_name": "", "connected": False, "radios": []}

_RE_BLE_MAC = re.compile(r"^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$")
_RE_HEX4_SUFFIX = re.compile(r"(?:_|!)([0-9A-Fa-f]{4})$")
_RE_LOG_CHAT = re.compile(
    r"\[CHAT-LOG\]\s+Saved\s+ch=(\d+)\s+(\S+)\s+on\s+(\S+)\s+\(from\s+(![0-9a-fA-F]+)\):\s*(.+)$",
    re.I,
)

def _is_ble_mac(addr: str) -> bool:
    return bool(_RE_BLE_MAC.match(str(addr or "").strip()))

def _norm_str(val) -> str:
    return str(val or "").strip().upper()

def _node_id_to_num(val):
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, int):
        return (val & 0xFFFFFFFF) if val > 0 else None
    s = str(val).strip().lower()
    if not s:
        return None
    if s in ("^all", "all", "broadcast", "0xffffffff", "4294967295"):
        return 0xFFFFFFFF
    if s.startswith("!"):
        try:
            return int(s[1:], 16) & 0xFFFFFFFF
        except Exception:
            return None
    if re.fullmatch(r"[0-9a-f]{8}", s):
        try:
            return int(s, 16) & 0xFFFFFFFF
        except Exception:
            return None
    if s.isdigit():
        n = int(s)
        return (n & 0xFFFFFFFF) if n > 0 else None
    return None

def _parse_ts(raw_ts, fallback_ts: int = None) -> int:
    fb = fallback_ts if fallback_ts is not None else int(time.time())
    if raw_ts is None:
        return fb
    if isinstance(raw_ts, (int, float)):
        tf = float(raw_ts)
        if tf > 1e11:
            tf /= 1000.0
        return int(tf) if tf > 1500000000 else fb
    s = str(raw_ts).strip()
    if not s:
        return fb
    try:
        tf = float(s)
        if tf > 1e11:
            tf /= 1000.0
        return int(tf) if tf > 1500000000 else fb
    except Exception:
        pass
    try:
        dt = datetime.datetime.fromisoformat(s.replace("Z", "+00:00"))
        return int(dt.timestamp())
    except Exception:
        pass
    m_hms = re.match(r"^(\d{1,2}):(\d{2}):(\d{2})", s)
    if m_hms:
        now_dt = datetime.datetime.now()
        dt = now_dt.replace(hour=int(m_hms.group(1)), minute=int(m_hms.group(2)), second=int(m_hms.group(3)), microsecond=0)
        return int(dt.timestamp())
    return fb

def _pkt_hash_id(sender_num: int, to_num: int, ch: int, ts_sec: int, text: str) -> int:
    raw = f"{sender_num}|{to_num}|{ch}|{ts_sec // 2}|{text}".encode("utf-8", errors="ignore")
    h = zlib.crc32(raw) & 0x7FFFFFFF
    return h if h > 1000 else (h + 2000)

def _extract_chat_dict(raw_it: dict, inferred_ch: int = None, inferred_scope: str = "", idx_order: int = 0):
    if not isinstance(raw_it, dict):
        return None
    # Support both flat chat dicts and Meshtastic raw packet dicts ({"decoded": {"text": ...}})
    dec = raw_it.get("decoded") if isinstance(raw_it.get("decoded"), dict) else {}
    port = dec.get("portnum") or raw_it.get("portnum")
    if port is not None and str(port) not in ("1", "TEXT_MESSAGE_APP"):
        return None

    txt = raw_it.get("text")
    if txt is None:
        for tk in ("message", "msg", "body", "content"):
            if isinstance(raw_it.get(tk), str):
                txt = raw_it.get(tk)
                break
    if txt is None and isinstance(dec.get("text"), str):
        txt = dec.get("text")
    if txt is None and isinstance(dec.get("payload"), (bytes, bytearray)):
        txt = dec["payload"].decode("utf-8", errors="ignore")

    if not isinstance(txt, str) or not txt.strip():
        return None
    txt = txt.strip()

    # Must have a valid sender node identifier (avoids false-matching generic API status dicts)
    raw_from = (
        raw_it.get("from") or raw_it.get("fromId") or raw_it.get("from_id")
        or raw_it.get("from_num") or raw_it.get("sender") or raw_it.get("sender_id")
        or raw_it.get("author") or raw_it.get("node_id")
    )
    s_num = _node_id_to_num(raw_from)
    if not s_num or s_num == 0xFFFFFFFF:
        return None

    raw_to = (
        raw_it.get("to") or raw_it.get("toId") or raw_it.get("to_id")
        or raw_it.get("to_num") or raw_it.get("dest") or raw_it.get("peer")
    )
    if raw_to is None:
        msg_type = str(raw_it.get("type") or raw_it.get("kind") or "broadcast").lower()
        t_num = 0xFFFFFFFF if "dm" not in msg_type and "direct" not in msg_type else 0xFFFFFFFF
    else:
        t_num = _node_id_to_num(raw_to) or 0xFFFFFFFF

    ch_val = raw_it.get("ch", raw_it.get("channel", raw_it.get("channelIndex", inferred_ch)))
    try:
        ch = max(0, min(7, int(ch_val or 0)))
    except Exception:
        ch = int(inferred_ch or 0)

    raw_ts = (
        raw_it.get("ts") or raw_it.get("rx_time") or raw_it.get("rxTime")
        or raw_it.get("timestamp") or raw_it.get("time") or raw_it.get("date")
    )
    ts_sec = _parse_ts(raw_ts)
    raw_id = raw_it.get("id") or raw_it.get("packet_id") or raw_it.get("pkt_id") or raw_it.get("messageId")
    try:
        pkt_id = int(raw_id) & 0xFFFFFFFF if raw_id else _pkt_hash_id(s_num, t_num, ch, ts_sec, txt)
    except Exception:
        pkt_id = _pkt_hash_id(s_num, t_num, ch, ts_sec, txt)
    if pkt_id == 0:
        pkt_id = _pkt_hash_id(s_num, t_num, ch, ts_sec, txt)

    scope = _norm_str(
        raw_it.get("radio") or raw_it.get("on") or raw_it.get("local_radio")
        or raw_it.get("radio_addr") or raw_it.get("device") or inferred_scope or "GLOBAL"
    )
    sender_name = str(raw_it.get("sender_name") or raw_it.get("from_name") or raw_it.get("shortName") or raw_it.get("name") or "").strip()

    return {
        "id": pkt_id,
        "from": f"!{s_num:08x}",
        "from_num": s_num,
        "to": "^all" if t_num == 0xFFFFFFFF else f"!{t_num:08x}",
        "to_num": t_num,
        "ch": ch,
        "text": txt,
        "ts": ts_sec,
        "scope": scope,
        "sender_name": sender_name,
        "from_web": bool(raw_it.get("from_web")),
        "_ord": idx_order,
    }

def _save_hub_chat_store():
    if os.environ.get("MESHMAPS_RUNTIME", "docker") == "docker" and os.path.exists(os.path.join(_DATA_DIR, ".windows_host_ble")):
        return
    try:
        os.makedirs(_DATA_DIR, exist_ok=True)
        tmp = _HUB_CHAT_PATH + ".tmp"
        with _lock:
            snap = {}
            for k, arr in _chat_store.items():
                if arr:
                    snap[k] = [{ck: cv for ck, cv in m.items() if ck != "_ord"} for m in arr[-300:]]
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(snap, f)
        os.replace(tmp, _HUB_CHAT_PATH)
    except Exception:
        pass

def _append_chat_entry(scope_key: str, raw_entry: dict, save_disk: bool = True):
    norm = _extract_chat_dict(raw_entry, inferred_scope=scope_key or "GLOBAL")
    if not norm:
        return None
    sk = norm["scope"] or "GLOBAL"
    with _lock:
        arr = _chat_store.setdefault(sk, [])
        for prev in arr[-100:]:
            if prev.get("id") == norm["id"] or (
                prev.get("from_num") == norm["from_num"]
                and prev.get("ch") == norm["ch"]
                and prev.get("text") == norm["text"]
                and abs(prev.get("ts", 0) - norm["ts"]) <= 5
            ):
                return prev
        arr.append(norm)
        if len(arr) > 300:
            del arr[:-300]
    if save_disk:
        _save_hub_chat_store()
    return norm

def _ingest_log_lines(lines, base_ts: int = None):
    if not lines:
        return 0
    added = 0
    bts = base_ts or int(time.time())
    total = len(lines)
    for idx, ln in enumerate(lines):
        s_ln = str(ln or "").strip()
        if "[CHAT-LOG]" not in s_ln:
            continue
        m = _RE_LOG_CHAT.search(s_ln)
        if not m:
            continue
        ch = int(m.group(1))
        kind = m.group(2).lower()
        scope = _norm_str(m.group(3))
        sender = m.group(4).lower()
        txt = m.group(5).strip()
        # Check if log line starts with [HH:MM:SS]
        m_t = re.search(r"\[(\d{2}:\d{2}:\d{2})\]", s_ln)
        ts_val = _parse_ts(m_t.group(1), bts - max(0, total - idx)) if m_t else (bts - max(0, total - idx))
        res = _append_chat_entry(scope, {
            "from": sender,
            "to": "^all" if "dm" not in kind and "direct" not in kind else "^all",
            "ch": ch,
            "text": txt,
            "ts": ts_val,
            "radio": scope,
        }, save_disk=False)
        if res:
            added += 1
    return added

def _load_hub_chat_store():
    if os.path.exists(_HUB_CHAT_PATH):
        try:
            d = json.load(open(_HUB_CHAT_PATH, "r", encoding="utf-8"))
            if isinstance(d, dict):
                for k, v in d.items():
                    if isinstance(v, list):
                        for item in v:
                            _append_chat_entry(k, item, save_disk=False)
        except Exception:
            pass

    # Scan any .log files in data/ui, data, and repo root for [CHAT-LOG] history
    parent_data = os.path.dirname(_DATA_DIR)
    repo_root = os.path.dirname(parent_data)
    log_candidates = set()
    for pat in (
        os.path.join(_DATA_DIR, "*.log"),
        os.path.join(parent_data, "*.log"),
        os.path.join(repo_root, "*.log"),
    ):
        log_candidates.update(glob.glob(pat))

    loaded_any = False
    for lp in sorted(log_candidates):
        try:
            b_mtime = int(os.path.getmtime(lp))
            with open(lp, "r", encoding="utf-8", errors="ignore") as f:
                lines = f.readlines()[-4000:]
            if _ingest_log_lines(lines, b_mtime) > 0:
                loaded_any = True
        except Exception:
            pass
    if loaded_any:
        _save_hub_chat_store()

def _active_radio_tokens(st: dict) -> set:
    """Build all matching identifiers for the active radio (BLE MAC, !nodeId, decimal nodeNum, display label, 4-hex suffix)."""
    toks = set()
    addr = _norm_str(st.get("addr"))
    nid = _norm_str(st.get("node_id"))
    nm = _norm_str(st.get("name"))
    nnum = st.get("node_num")

    for raw in (addr, nid, nm):
        if raw and raw != "SIM":
            toks.add(raw)
            if raw.startswith("!"):
                toks.add(raw[1:])
                if len(raw) >= 5:
                    toks.add(raw[-4:])
            m_sfx = _RE_HEX4_SUFFIX.search(raw)
            if m_sfx:
                toks.add(m_sfx.group(1).upper())
            if _is_ble_mac(raw):
                hex_mac = raw.replace(":", "")
                toks.add(hex_mac)
                toks.add(hex_mac[-4:])
    if nnum:
        toks.add(str(int(nnum)))
        toks.add(f"{int(nnum):08X}")
        toks.add(f"!{int(nnum):08X}")
        toks.add(f"{int(nnum) & 0xFFFF:04X}")

    # Also cross-reference status_hint["radios"] for any entry matching addr/nid/name
    for r in (_status_hint.get("radios") or []):
        if not isinstance(r, dict):
            continue
        ra = _norm_str(r.get("address") or r.get("addr") or r.get("id"))
        rn = _norm_str(r.get("node_id") or r.get("my_node_id") or r.get("id_hex"))
        rl = _norm_str(r.get("name") or r.get("label") or r.get("shortName"))
        if (ra and ra in toks) or (rn and rn in toks) or (rl and rl in toks) or r.get("active"):
            if (addr and ra and ra != addr) and not r.get("active"):
                continue
            for extra in (ra, rn, rl):
                if extra:
                    toks.add(extra)
                    m_s = _RE_HEX4_SUFFIX.search(extra)
                    if m_s:
                        toks.add(m_s.group(1).upper())
                    if extra.startswith("!") and len(extra) >= 5:
                        toks.add(extra[1:])
                        toks.add(extra[-4:])
    return toks

def _scope_matches_tokens(scope_str: str, active_toks: set) -> bool:
    sc = _norm_str(scope_str)
    if not sc or sc in ("GLOBAL", "ALL", "SIM", "DEFAULT", "CHATS", "MESSAGES", "HISTORY"):
        return True
    if not active_toks:
        return True
    if sc in active_toks:
        return True
    if sc.startswith("!") and sc[1:] in active_toks:
        return True
    m_sfx = _RE_HEX4_SUFFIX.search(sc)
    if m_sfx and m_sfx.group(1).upper() in active_toks:
        return True
    if _is_ble_mac(sc) and sc.replace(":", "")[-4:] in active_toks:
        return True
    return False

def _walk_any_chat_structure(obj, out_list: list, inferred_ch: int = None, inferred_scope: str = "", depth: int = 0):
    """Recursively extract chat dicts from ANY nested list/dict structure without dropping channel-keyed or radio-keyed maps."""
    if depth > 6 or obj is None:
        return
    if isinstance(obj, (list, tuple)):
        for idx, item in enumerate(obj):
            if isinstance(item, dict):
                parsed = _extract_chat_dict(item, inferred_ch=inferred_ch, inferred_scope=inferred_scope, idx_order=len(out_list) + idx)
                if parsed:
                    out_list.append(parsed)
                else:
                    _walk_any_chat_structure(item, out_list, inferred_ch=inferred_ch, inferred_scope=inferred_scope, depth=depth + 1)
    elif isinstance(obj, dict):
        # Check if obj itself is a single chat dict
        direct = _extract_chat_dict(obj, inferred_ch=inferred_ch, inferred_scope=inferred_scope, idx_order=len(out_list))
        if direct:
            out_list.append(direct)
            return
        for k, v in obj.items():
            ks = str(k).strip()
            next_ch = inferred_ch
            next_scope = inferred_scope
            if re.fullmatch(r"[0-7]", ks):
                next_ch = int(ks)
            elif re.fullmatch(r"ch(?:annel)?[_-]?([0-7])", ks, re.I):
                next_ch = int(re.search(r"[0-7]", ks).group(0))
            elif ks.upper() not in (
                "CHATS", "MESSAGES", "HISTORY", "LOG", "LOGS", "DATA", "ITEMS",
                "BROADCAST", "DMS", "DIRECT", "CHANNELS", "RADIOS", "NODES", "PACKETS"
            ):
                if _is_ble_mac(ks) or ks.startswith("!") or "_" in ks or len(ks) >= 4:
                    next_scope = ks
            if isinstance(v, (dict, list, tuple)):
                _walk_any_chat_structure(v, out_list, inferred_ch=next_ch, inferred_scope=next_scope, depth=depth + 1)

def _collect_chats_for_radio(st: dict):
    """Collect, filter, deduplicate, and chronologically sort all cached & live chats for the active node."""
    active_toks = _active_radio_tokens(st)
    raw_found = []

    # 1. Inspect mesh_talker (__main__) in-memory structures & log ring buffers
    main_mod = sys.modules.get("__main__")
    if main_mod is not None:
        for attr_name, attr_val in list(vars(main_mod).items()):
            low_n = attr_name.lower()
            if attr_name.startswith("__"):
                continue
            if any(w in low_n for w in ("chat", "msg", "message", "session", "cache")):
                if isinstance(attr_val, (dict, list, tuple)):
                    _walk_any_chat_structure(attr_val, raw_found)
            elif "log" in low_n and isinstance(attr_val, (list, tuple)) and attr_val and isinstance(attr_val[-1], str):
                _ingest_log_lines(list(attr_val)[-1000:])

    # 2. Scan JSON / JSONL files in _DATA_DIR and parent data/ folder
    scan_dirs = [_DATA_DIR]
    p_dir = os.path.dirname(_DATA_DIR)
    if os.path.isdir(p_dir) and p_dir != _DATA_DIR:
        scan_dirs.append(p_dir)

    for sdir in scan_dirs:
        for jp in sorted(glob.glob(os.path.join(sdir, "*.json"))):
            bname = os.path.basename(jp).lower()
            if bname in _SKIP_JSON_NAMES or bname == "mesh-nodes.json":
                continue
            try:
                if os.path.getsize(jp) > 8 * 1024 * 1024:
                    continue
                with open(jp, "r", encoding="utf-8", errors="ignore") as f:
                    data = json.load(f)
                _walk_any_chat_structure(data, raw_found)
            except Exception:
                pass
        for jlp in sorted(glob.glob(os.path.join(sdir, "*.jsonl"))):
            try:
                with open(jlp, "r", encoding="utf-8", errors="ignore") as f:
                    for ln in f.readlines()[-500:]:
                        ln = ln.strip()
                        if ln.startswith("{"):
                            _walk_any_chat_structure(json.loads(ln), raw_found)
            except Exception:
                pass

    # 3. Include in-memory _chat_store
    with _lock:
        for sk, arr in _chat_store.items():
            for m in arr:
                mc = dict(m)
                mc["scope"] = mc.get("scope") or sk
                raw_found.append(mc)

    # 4. Filter:
    #    - Direct Messages (to_num != 0xFFFFFFFF): strictly match active node (scope or from/to == my_num)
    #    - Broadcast Messages (to_num == 0xFFFFFFFF): match active node scope OR shared mesh broadcast channels!
    my_num = st.get("node_num")
    dedup = {}
    used_ids = set()

    for idx, c in enumerate(raw_found):
        is_bcast = (c["to_num"] == 0xFFFFFFFF)
        scope_ok = _scope_matches_tokens(c.get("scope", ""), active_toks)
        if not is_bcast:
            # Strict privacy/node isolation for Direct Messages
            participant_ok = bool(my_num and (c["from_num"] == my_num or c["to_num"] == my_num))
            if not (scope_ok or participant_ok):
                continue
        else:
            # Include active-radio broadcast chats AND shared mesh broadcast channel history
            if not scope_ok and c.get("ch", 0) not in (0, 1, 2, 3):
                continue

        sig = f"{c['from_num']}|{c['to_num']}|{c['ch']}|{c['text']}|{c['ts'] // 5}"
        if sig not in dedup:
            pid = int(c["id"]) & 0xFFFFFFFF
            while pid in used_ids or pid == 0:
                pid = (pid + 1) & 0x7FFFFFFF or 1001
            used_ids.add(pid)
            c_copy = dict(c)
            c_copy["id"] = pid
            c_copy["_ord"] = c.get("_ord", idx)
            dedup[sig] = c_copy

    ordered = sorted(dedup.values(), key=lambda x: (x["ts"], x["_ord"]))
    return ordered[-250:]

def _resolve_active_radio():
    """Dynamically determine the active MeshInterface, address, node_id, and name from mesh_talker (__main__)."""
    global _last_active_key, _switch_epoch
    main_mod = sys.modules.get("__main__")
    cand_addr = ""
    cand_iface = None
    cand_node_id = ""
    cand_name = ""

    if main_mod is not None:
        for ak in ("active_addr", "active_address", "primary_addr", "current_addr", "_active_addr"):
            v = getattr(main_mod, ak, None)
            if isinstance(v, str) and v.strip():
                cand_addr = _norm_str(v)
                break

        for dk in ("sessions", "radios", "interfaces", "connections", "ble_sessions", "_sessions"):
            d = getattr(main_mod, dk, None)
            if isinstance(d, dict) and d:
                if cand_addr:
                    match_v = d.get(cand_addr) or d.get(cand_addr.lower())
                    if match_v is not None:
                        if hasattr(match_v, "myInfo"):
                            cand_iface = match_v
                        elif isinstance(match_v, dict):
                            cand_iface = match_v.get("iface") or match_v.get("interface") or match_v.get("client")
                            cand_node_id = str(match_v.get("node_id") or match_v.get("my_id") or match_v.get("id") or "")
                            cand_name = str(match_v.get("name") or match_v.get("shortName") or "")
                if cand_iface is None:
                    for k, v in d.items():
                        if isinstance(v, dict) and v.get("active"):
                            cand_addr = _norm_str(k)
                            cand_iface = v.get("iface") or v.get("interface") or v.get("client")
                            cand_node_id = str(v.get("node_id") or v.get("my_id") or "")
                            cand_name = str(v.get("name") or "")
                            break

        if cand_iface is None:
            for ik in ("active_iface", "iface", "interface", "_iface"):
                iv = getattr(main_mod, ik, None)
                if iv is not None and hasattr(iv, "myInfo"):
                    cand_iface = iv
                    break

    with _lock:
        if not cand_addr and _status_hint.get("connected") and _status_hint.get("active_addr"):
            cand_addr = _norm_str(_status_hint["active_addr"])
        if cand_iface is None and cand_addr and cand_addr in _ifaces_by_addr:
            cand_iface = _ifaces_by_addr[cand_addr]
        if cand_iface is None and not cand_addr and _ifaces_by_addr:
            cand_addr, cand_iface = next(reversed(list(_ifaces_by_addr.items())))

        if cand_iface is not None and not cand_addr:
            for k, v in _ifaces_by_addr.items():
                if v is cand_iface:
                    cand_addr = k
                    break

        my_num = None
        if cand_iface is not None:
            mi = getattr(cand_iface, "myInfo", None)
            if mi is not None and getattr(mi, "my_node_num", 0):
                my_num = int(mi.my_node_num) & 0xFFFFFFFF
                cand_node_id = f"!{my_num:08x}"
            ln = getattr(cand_iface, "nodesByNum", None)
            if my_num and isinstance(ln, dict) and my_num in ln:
                u = (ln[my_num] or {}).get("user") or {}
                cand_name = cand_name or str(u.get("longName") or u.get("shortName") or "")

        if not cand_node_id and _status_hint.get("active_addr") == cand_addr:
            cand_node_id = _status_hint.get("active_node_id") or ""
        if not cand_name and _status_hint.get("active_addr") == cand_addr:
            cand_name = _status_hint.get("active_name") or ""

        if not my_num and cand_node_id:
            my_num = _node_id_to_num(cand_node_id)

        connected = bool(cand_iface is not None or (_status_hint.get("connected") and cand_addr))
        new_key = f"{cand_addr}|{cand_node_id}" if connected and cand_addr else ""
        if new_key and new_key != _last_active_key:
            _last_active_key = new_key
            _switch_epoch += 1
            for c_state in _clients.values():
                if c_state.get("radio_key") and c_state["radio_key"] != new_key:
                    c_state["q"].clear()
                    c_state["delivered_chat_ids"].clear()
                    c_state["radio_key"] = new_key
        elif not new_key and _last_active_key:
            _last_active_key = ""
            _switch_epoch += 1

        return {
            "connected": connected,
            "addr": cand_addr,
            "node_id": cand_node_id,
            "node_num": my_num,
            "name": cand_name or cand_addr,
            "iface": cand_iface,
            "radio_key": new_key,
            "switch_epoch": _switch_epoch,
        }

def note_status_payload(status_dict: dict):
    if not isinstance(status_dict, dict):
        return
    conn = bool(status_dict.get("connected"))
    addr = _norm_str(
        status_dict.get("active_addr")
        or status_dict.get("active_address")
        or status_dict.get("address")
        or ""
    )
    nid = str(status_dict.get("my_node_id") or status_dict.get("node_id") or status_dict.get("active_node_id") or "").strip()
    nm = str(status_dict.get("active_name") or status_dict.get("radio_name") or status_dict.get("name") or "").strip()
    radios_list = status_dict.get("radios") if isinstance(status_dict.get("radios"), list) else []
    for r in radios_list:
        if isinstance(r, dict) and r.get("active"):
            addr = addr or _norm_str(r.get("address") or r.get("addr") or r.get("id") or "")
            nid = nid or str(r.get("node_id") or r.get("my_node_id") or r.get("id_hex") or "").strip()
            nm = nm or str(r.get("name") or r.get("label") or "").strip()
            conn = True
            break
    with _lock:
        _status_hint["connected"] = conn
        _status_hint["active_addr"] = addr
        if radios_list:
            _status_hint["radios"] = radios_list
        if nid:
            _status_hint["active_node_id"] = nid
        if nm:
            _status_hint["active_name"] = nm
    _resolve_active_radio()


def get_live_connectedness() -> dict:
    """Compute Connectedness & Kings strictly from the active radio's latest Auto-Trace dataset."""
    mn_path = os.path.join(_DATA_DIR, "mesh-nodes.json")
    mt_path = os.path.join(_DATA_DIR, "mesh-traces.json")
    lg_path = os.path.join(_DATA_DIR, "local-gps.json")

    st = _resolve_active_radio()
    active_nid = str(st.get("node_id") or "").strip().lower()
    now_i = int(time.time())

    nodes_by_id = {}
    live_remote_ids = set()
    if os.path.exists(mn_path):
        try:
            mn = json.load(open(mn_path, "r", encoding="utf-8"))
            arr = mn.get("nodes") if isinstance(mn, dict) else mn
            if isinstance(arr, list):
                for n in arr:
                    if not isinstance(n, dict):
                        continue
                    nid = str(n.get("id") or "").strip().lower()
                    if not nid and n.get("num") is not None:
                        try:
                            nid = f"!{int(n['num']) & 0xFFFFFFFF:08x}"
                        except Exception:
                            nid = ""
                    if not nid:
                        continue
                    if not active_nid and n.get("isLocalActive"):
                        active_nid = nid
                    lat, lon = n.get("lat"), n.get("lon")
                    has_gps = (
                        isinstance(lat, (int, float))
                        and isinstance(lon, (int, float))
                        and not (lat == 0 and lon == 0)
                    )
                    lh = int(n.get("lastHeard") or 0)
                    is_live = bool(n.get("isLocalActive") or (lh > 0 and (now_i - lh) <= 7200))
                    if has_gps:
                        nodes_by_id[nid] = {
                            "id": nid,
                            "short": str(n.get("shortName") or nid[-4:]).strip(),
                            "name": str(n.get("name") or n.get("shortName") or nid).strip(),
                            "live": is_live,
                        }
                        if is_live and nid != active_nid and not n.get("isLocalActive"):
                            live_remote_ids.add(nid)
        except Exception:
            pass

    if not active_nid and os.path.exists(lg_path):
        try:
            lg = json.load(open(lg_path, "r", encoding="utf-8"))
            if lg.get("nodeNum"):
                active_nid = f"!{int(lg['nodeNum']) & 0xFFFFFFFF:08x}"
        except Exception:
            pass

    raw_traces = {}
    if os.path.exists(mt_path):
        try:
            td = json.load(open(mt_path, "r", encoding="utf-8"))
            if isinstance(td, dict) and isinstance(td.get("traces"), dict):
                raw_traces = td["traces"]
        except Exception:
            raw_traces = {}

    latest_origin_ts = max(
        (
            int(tr.get("updated") or 0)
            for tr in raw_traces.values()
            if isinstance(tr, dict) and active_nid and str(tr.get("from") or "").strip().lower() == active_nid
        ),
        default=0,
    )

    traced_routes = {}
    failed_dests = set()
    for tr in raw_traces.values():
        if not isinstance(tr, dict):
            continue
        frm = str(tr.get("from") or "").strip().lower()
        to = str(tr.get("to") or "").strip().lower()
        if not active_nid or frm != active_nid or not to or to == active_nid:
            continue
        upd = int(tr.get("updated") or 0)
        if upd:
            if (now_i - upd) > 7200:
                continue
            if latest_origin_ts > 0 and (latest_origin_ts - upd) > 7200:
                continue
        status = str(tr.get("status") or "").strip().lower()
        if status == "failed":
            failed_dests.add(to)
        elif status == "traced":
            p_raw = tr.get("path") or []
            norm_p = [
                (str(x).strip().lower() if str(x).strip().startswith("!") else f"!{str(x).strip().lower()}")
                for x in p_raw if str(x).strip()
            ]
            if len(norm_p) >= 2 and norm_p[0] == active_nid and to in nodes_by_id and nodes_by_id[to]["live"]:
                traced_routes[to] = {
                    "to": to,
                    "path": norm_p,
                    "hops": int(tr.get("hops")) if isinstance(tr.get("hops"), int) else max(0, len(norm_p) - 2),
                    "snrs": [float(s) for s in (tr.get("snrTowards") or []) if isinstance(s, (int, float))],
                }

    for k_ok in list(traced_routes.keys()):
        failed_dests.discard(k_ok)

    proven_edges = set()
    all_snrs = []
    hops_list = []
    relay_downstream = {}
    total_multihop = 0

    for to, rt in traced_routes.items():
        p = rt["path"]
        gps_p = [nid for nid in p if nid == active_nid or nid in nodes_by_id]
        if len(gps_p) < 2:
            continue
        hops_list.append(rt["hops"])
        all_snrs.extend(rt["snrs"])
        for i in range(len(gps_p) - 1):
            a, b = gps_p[i], gps_p[i + 1]
            if a != b:
                proven_edges.add(tuple(sorted((a, b))))
        if len(p) >= 3:
            total_multihop += 1
            for mid in p[1:-1]:
                if mid in (active_nid, to) or mid in failed_dests or mid not in nodes_by_id:
                    continue
                relay_downstream.setdefault(mid, set()).add(to)

    king_nodes = []
    if total_multihop > 0:
        for mid, dest_set in relay_downstream.items():
            cnt = len(dest_set)
            share_pct = int(round((cnt / float(total_multihop)) * 100.0))
            if cnt >= 2 or (total_multihop <= 3 and cnt >= 1 and share_pct >= 34):
                info = nodes_by_id[mid]
                king_nodes.append({
                    "id": mid,
                    "short": info["short"],
                    "name": info["name"],
                    "count": cnt,
                    "share_pct": share_pct,
                })
        king_nodes.sort(key=lambda x: (-x["count"], -x["share_pct"], x["short"]))

    n_traced = len(traced_routes)
    n_failed = len([d for d in failed_dests if d in nodes_by_id and nodes_by_id[d]["live"]])
    n_probed = n_traced + n_failed
    n_live = max(len(live_remote_ids), n_probed)
    n_edges = len(proven_edges)
    king_count = len(king_nodes)
    avg_snr = round(sum(all_snrs) / len(all_snrs), 1) if all_snrs else None
    mean_hops = round(sum(hops_list) / len(hops_list), 2) if hops_list else 0.0

    if n_traced == 0 and n_failed == 0:
        pillars = {"reachability": 0.0, "link_quality": 0.0, "spof_resilience": 0.0, "hop_efficiency": 0.0, "king_backbone": 0.0}
        score_int = 0
        tier = "Unverified"
    elif n_traced == 0:
        pillars = {"reachability": 0.0, "link_quality": 0.0, "spof_resilience": 0.0, "hop_efficiency": 0.0, "king_backbone": 0.0}
        score_int = 0
        tier = "Isolated"
    else:
        conf = max(0.30, min(1.0, n_probed / float(min(8, max(1, n_live)))))
        sweep_rate = n_traced / float(max(1, n_probed))
        mesh_cov = min(1.0, n_traced / float(max(1, n_live)))
        p_reach = round(30.0 * (0.55 * sweep_rate * conf + 0.45 * (mesh_cov ** 0.85)), 1)

        snr_norm = max(0.2, min(1.0, ((avg_snr if avg_snr is not None else -6.5) + 18.0) / 22.0))
        edge_rel = min(1.0, n_edges / float(max(1, n_traced)))
        p_qual = round(20.0 * conf * (0.65 * snr_norm + 0.35 * edge_rel), 1)

        if king_nodes and n_traced >= 2:
            survs = [max(0.0, (n_traced - k["count"]) / float(n_traced)) for k in king_nodes]
            survs.sort()
            s_worst = survs[0]
            s_avg = sum(survs[:3]) / float(min(3, len(survs)))
        else:
            s_worst, s_avg = 1.0, 1.0
        p_spof = round(25.0 * conf * (0.65 * s_worst + 0.35 * s_avg), 1)

        le3 = len([h for h in hops_list if h <= 3]) / float(max(1, len(hops_list)))
        hop_eff = max(0.0, min(1.0, (4.5 - mean_hops) / 3.5))
        p_hops = round(15.0 * conf * (0.65 * le3 + 0.35 * hop_eff), 1)

        if total_multihop == 0:
            p_king = round(5.0 * conf, 1)
        else:
            target_k = max(2, min(4, int(round(max(2, total_multihop) / 4.0))))
            k_ratio = min(1.0, king_count / float(target_k))
            p_king = round(10.0 * conf * ((0.6 * k_ratio + 0.4) if king_count >= 2 else (0.55 * k_ratio)), 1)

        raw_sum = p_reach + p_qual + p_spof + p_hops + p_king
        score_int = max(0, min(100, int(round(raw_sum))))
        resid = round(score_int - round(raw_sum, 1), 1)
        if abs(resid) >= 0.1 and 0 <= p_reach + resid <= 30:
            p_reach = round(p_reach + resid, 1)
        pillars = {
            "reachability": p_reach,
            "link_quality": p_qual,
            "spof_resilience": p_spof,
            "hop_efficiency": p_hops,
            "king_backbone": p_king,
        }
        tier = (
            "Fortress Mesh" if score_int >= 85 else
            "Robust" if score_int >= 70 else
            "Moderate" if score_int >= 50 else
            "Fragile" if score_int >= 30 else
            "Fragmented"
        )

    clean_kings = [k["short"] for k in king_nodes]
    return {
        "ok": True,
        "source": "autotrace-only",
        "score": score_int,
        "rf_score": score_int,
        "los_only_score": score_int,
        "tier": tier,
        "king_count": king_count,
        "kings": clean_kings,
        "king_nodes": king_nodes,
        "los_links": n_edges,
        "graze_links": 0,
        "traced_nodes": n_traced,
        "failed_nodes": n_failed,
        "probed_nodes": n_probed,
        "live_nodes": n_live,
        "proven_hops": n_edges,
        "non_los_proven_hops": 0,
        "total_traces": n_traced,
        "node_count": len(nodes_by_id),
        "avg_snr": avg_snr,
        "mean_hops": mean_hops,
        "pillars": pillars,
        "active_radio": st.get("name") or st.get("addr") or "",
        "active_node_id": active_nid,
        "updated_at": now_i,
        "connectedness": {
            "score": score_int,
            "rf_score": score_int,
            "los_only_score": score_int,
            "tier": tier,
            "king_count": king_count,
            "los_links": n_edges,
            "graze_links": 0,
            "traced_nodes": n_traced,
            "proven_hops": n_edges,
            "pillars": pillars,
        },
    }

def get_session_meta() -> dict:
    st = _resolve_active_radio()
    chats = _collect_chats_for_radio(st)
    return {
        "ok": True,
        "connected": st["connected"],
        "active_addr": st["addr"],
        "active_node_id": st["node_id"],
        "active_name": st["name"],
        "switch_epoch": st["switch_epoch"],
        "chat_count": len(chats),
        "wifi_safe_single_ble": _WIFI_SAFE_SINGLE_BLE,
        "ble_writes_triggered": _ble_writes_triggered,
    }

def _dict_to_nodeinfo_proto(num: int, nd: dict):
    from meshtastic.protobuf import mesh_pb2
    ni = mesh_pb2.NodeInfo()
    ni.num = int(num) & 0xFFFFFFFF
    u = (nd.get("user") if isinstance(nd.get("user"), dict) else {}) or {}
    ni.user.id = str(u.get("id") or nd.get("id") or f"!{ni.num:08x}")
    ni.user.long_name = str(u.get("longName") or u.get("long_name") or nd.get("name") or ni.user.id)
    ni.user.short_name = str(u.get("shortName") or u.get("short_name") or nd.get("shortName") or ni.user.id[-4:])[:4]
    hw = u.get("hwModel", u.get("hw_model"))
    if hw is not None:
        try:
            ni.user.hw_model = int(hw) if isinstance(hw, int) else mesh_pb2.HardwareModel.Value(str(hw))
        except Exception:
            pass
    pos = (nd.get("position") if isinstance(nd.get("position"), dict) else {}) or {}
    lat = pos.get("latitude", nd.get("lat"))
    lon = pos.get("longitude", nd.get("lon"))
    if lat is not None and lon is not None:
        try:
            ni.position.latitude_i = int(round(float(lat) * 1e7))
            ni.position.longitude_i = int(round(float(lon) * 1e7))
        except Exception:
            pass
    if pos.get("altitude") is not None:
        try: ni.position.altitude = int(pos["altitude"])
        except Exception: pass
    if nd.get("snr") is not None:
        try: ni.snr = float(nd["snr"])
        except Exception: pass
    lh = nd.get("lastHeard", nd.get("last_heard"))
    if lh is not None:
        try: ni.last_heard = int(float(lh))
        except Exception: pass
    ha = nd.get("hopsAway", nd.get("hops_away"))
    if ha is not None:
        try: ni.hops_away = max(0, int(ha))
        except Exception: pass
    dm = (nd.get("deviceMetrics") if isinstance(nd.get("deviceMetrics"), dict) else {}) or {}
    bat = dm.get("batteryLevel", nd.get("battery"))
    if bat is not None:
        try: ni.device_metrics.battery_level = int(bat)
        except Exception: pass
    return ni

def _chat_dict_to_fromradio_bytes(c: dict, my_num: int, seq_id: int) -> bytes:
    from meshtastic.protobuf import mesh_pb2, portnums_pb2
    fr_p = mesh_pb2.FromRadio()
    fr_p.id = int(seq_id) & 0x7FFFFFFF
    pkt = fr_p.packet
    s_num = int(c["from_num"]) & 0xFFFFFFFF
    t_num = int(c["to_num"]) & 0xFFFFFFFF
    # Ensure incoming DMs point to active my_num so @meshtastic/web threads them under the sender
    if t_num != 0xFFFFFFFF and my_num and s_num != my_num:
        t_num = int(my_num) & 0xFFFFFFFF
    setattr(pkt, "from", s_num)
    pkt.to = t_num
    pkt.channel = int(c.get("ch", 0))
    pkt.id = int(c["id"]) & 0xFFFFFFFF
    pkt.rx_time = int(c["ts"]) & 0xFFFFFFFF
    pkt.hop_limit = 3
    pkt.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
    pkt.decoded.payload = str(c["text"]).encode("utf-8")
    return fr_p.SerializeToString()

def _build_virtual_config_stream(want_cfg_id: int, st: dict, already_delivered=None, skip_web_sent: bool = False, start_seq: int = 0):
    """Synthesize complete FromRadio config + NodeDB + [CHAT-LOG] packets 100% in RAM (0 BLE GATT traffic!)."""
    from meshtastic.protobuf import mesh_pb2, channel_pb2

    iface = st.get("iface")
    addr = st.get("addr") or "SIM"
    raw_cache = _raw_cfg_by_addr.get(addr, {})
    seq = [0]

    def _pack(fr_obj) -> bytes:
        seq[0] += 1
        fr_obj.id = seq[0]
        return fr_obj.SerializeToString()

    all_packets = []
    my_num = st.get("node_num")

    # 1. MyNodeInfo
    fr_my = mesh_pb2.FromRadio()
    if iface is not None and getattr(iface, "myInfo", None) is not None and getattr(iface.myInfo, "my_node_num", 0):
        fr_my.my_info.CopyFrom(iface.myInfo)
        my_num = int(fr_my.my_info.my_node_num) & 0xFFFFFFFF
    elif raw_cache.get("my_info"):
        fr_my.ParseFromString(raw_cache["my_info"])
        my_num = int(fr_my.my_info.my_node_num) & 0xFFFFFFFF
    else:
        mn_path = os.path.join(_DATA_DIR, "mesh-nodes.json")
        if not my_num and os.path.exists(mn_path):
            try:
                mn = json.load(open(mn_path, "r", encoding="utf-8"))
                arr = mn.get("nodes") if isinstance(mn, dict) else mn
                for n in (arr or []):
                    if isinstance(n, dict) and n.get("isLocalActive"):
                        my_num = _node_id_to_num(n.get("id") or n.get("num"))
                        break
            except Exception:
                pass
        my_num = int(my_num or 0x15BD0C0B) & 0xFFFFFFFF
        fr_my.my_info.my_node_num = my_num
        if hasattr(fr_my.my_info, "min_app_version"):
            try: fr_my.my_info.min_app_version = 30200
            except Exception: pass
    all_packets.append(_pack(fr_my))

    st_with_num = dict(st)
    st_with_num["node_num"] = my_num
    if not st_with_num.get("node_id"):
        st_with_num["node_id"] = f"!{my_num:08x}"

    # Collect chats early so we guarantee all referenced channels & sender NodeInfos exist BEFORE config_complete_id!
    chats = _collect_chats_for_radio(st_with_num)
    chat_channels_needed = {int(c.get("ch", 0)) for c in chats}

    # 2. DeviceMetadata
    fr_md = mesh_pb2.FromRadio()
    if iface is not None and getattr(iface, "metadata", None) is not None:
        try:
            fr_md.metadata.CopyFrom(iface.metadata)
        except Exception:
            pass
    elif raw_cache.get("metadata"):
        fr_md.ParseFromString(raw_cache["metadata"])
    else:
        for _mk, _mv in (("firmware_version", "2.5.0"), ("has_bluetooth", True), ("can_shutdown", True), ("hasBluetooth", True), ("canShutdown", True)):
            if hasattr(fr_md.metadata, _mk):
                try: setattr(fr_md.metadata, _mk, _mv)
                except Exception: pass
    all_packets.append(_pack(fr_md))

    # 3. Channels (0..7 + any secondary channel referenced by cached chats)
    role_primary = getattr(getattr(channel_pb2.Channel, "Role", channel_pb2.Channel), "PRIMARY", 1)
    role_secondary = getattr(getattr(channel_pb2.Channel, "Role", channel_pb2.Channel), "SECONDARY", 2)
    emitted_ch = set()

    ln_obj = getattr(iface, "localNode", None) if iface is not None else None
    ch_list = getattr(ln_obj, "channels", None) if ln_obj is not None else None
    if ch_list:
        for idx_pos, ch_proto in enumerate(ch_list):
            try:
                fr_c = mesh_pb2.FromRadio()
                fr_c.channel.CopyFrom(ch_proto)
                eff_idx = int(fr_c.channel.index) if int(fr_c.channel.index) not in emitted_ch else idx_pos
                if eff_idx > 7 or eff_idx in emitted_ch:
                    continue
                fr_c.channel.index = eff_idx
                if eff_idx == 0:
                    if fr_c.channel.role == 0:
                        fr_c.channel.role = role_primary
                elif fr_c.channel.role == 0:
                    if eff_idx in chat_channels_needed:
                        fr_c.channel.role = role_secondary
                        fr_c.channel.settings.name = fr_c.channel.settings.name or f"Channel {eff_idx}"
                    else:
                        continue
                emitted_ch.add(eff_idx)
                all_packets.append(_pack(fr_c))
            except Exception:
                pass
    elif raw_cache.get("channels"):
        for idx in sorted(raw_cache["channels"].keys()):
            fr_c = mesh_pb2.FromRadio()
            fr_c.ParseFromString(raw_cache["channels"][idx])
            emitted_ch.add(int(idx))
            all_packets.append(_pack(fr_c))

    if 0 not in emitted_ch:
        fr_c0 = mesh_pb2.FromRadio()
        fr_c0.channel.index = 0
        fr_c0.channel.role = role_primary
        fr_c0.channel.settings.psk = b"\x01"
        emitted_ch.add(0)
        all_packets.append(_pack(fr_c0))

    for needed_ch in sorted(chat_channels_needed):
        if 0 < needed_ch <= 7 and needed_ch not in emitted_ch:
            fr_cs = mesh_pb2.FromRadio()
            fr_cs.channel.index = needed_ch
            fr_cs.channel.role = role_secondary
            fr_cs.channel.settings.name = f"Channel {needed_ch}"
            fr_cs.channel.settings.psk = b"\x01"
            emitted_ch.add(needed_ch)
            all_packets.append(_pack(fr_cs))

    # 4. Config sections
    lc = getattr(ln_obj, "localConfig", None) if ln_obj is not None else None
    for cfg_field in ("device", "position", "power", "network", "display", "lora", "bluetooth", "security"):
        fr_cfg = mesh_pb2.FromRadio()
        try:
            if lc is not None and hasattr(lc, cfg_field):
                getattr(fr_cfg.config, cfg_field).CopyFrom(getattr(lc, cfg_field))
            else:
                getattr(fr_cfg.config, cfg_field).SetInParent()
            if cfg_field == "lora" and fr_cfg.config.lora.region == 0:
                fr_cfg.config.lora.use_preset = True
                fr_cfg.config.lora.region = 1  # US
            all_packets.append(_pack(fr_cfg))
        except Exception:
            pass

    # 5. ModuleConfig sections
    mc = getattr(ln_obj, "moduleConfig", None) if ln_obj is not None else None
    for mod_field in (
        "mqtt", "serial", "external_notification", "store_forward", "range_test",
        "telemetry", "canned_message", "audio", "remote_hardware", "neighbor_info",
        "ambient_lighting", "detection_sensor", "paxcounter"
    ):
        fr_mod = mesh_pb2.FromRadio()
        try:
            if mc is not None and hasattr(mc, mod_field):
                getattr(fr_mod.module_config, mod_field).CopyFrom(getattr(mc, mod_field))
            else:
                getattr(fr_mod.module_config, mod_field).SetInParent()
            all_packets.append(_pack(fr_mod))
        except Exception:
            pass

    # 6. NodeInfo DB (own node first, then all live/cached nodes + any chat authors)
    known_nums = {}
    if iface is not None and isinstance(getattr(iface, "nodesByNum", None), dict):
        for n_num, n_dict in list(iface.nodesByNum.items()):
            if isinstance(n_dict, dict):
                known_nums[int(n_num) & 0xFFFFFFFF] = n_dict

    mn_path = os.path.join(_DATA_DIR, "mesh-nodes.json")
    if os.path.exists(mn_path):
        try:
            mn = json.load(open(mn_path, "r", encoding="utf-8"))
            arr = mn.get("nodes") if isinstance(mn, dict) else mn
            for n in (arr or []):
                if isinstance(n, dict):
                    nn = _node_id_to_num(n.get("id") or n.get("num"))
                    if nn and nn not in known_nums:
                        known_nums[nn] = n
        except Exception:
            pass

    if my_num not in known_nums:
        known_nums[my_num] = {
            "id": f"!{my_num:08x}",
            "name": st.get("name") or f"Node {my_num & 0xFFFF:04x}",
            "shortName": f"{my_num & 0xFFFF:04x}",
        }

    for c in chats:
        for p_num in (c["from_num"], c["to_num"]):
            if p_num and p_num != 0xFFFFFFFF and p_num not in known_nums:
                fh = f"{p_num:08x}"
                nm_fallback = c.get("sender_name") if p_num == c["from_num"] and c.get("sender_name") else f"Node !{fh[-4:]}"
                known_nums[p_num] = {"id": f"!{fh}", "name": nm_fallback, "shortName": fh[-4:]}

    ordered_nums = [my_num] + [k for k in known_nums.keys() if k != my_num]
    for n_num in ordered_nums:
        try:
            fr_ni = mesh_pb2.FromRadio()
            fr_ni.node_info.CopyFrom(_dict_to_nodeinfo_proto(n_num, known_nums[n_num]))
            all_packets.append(_pack(fr_ni))
        except Exception:
            pass

    # 7. config_complete_id
    fr_done = mesh_pb2.FromRadio()
    fr_done.config_complete_id = int(want_cfg_id) & 0xFFFFFFFF
    all_packets.append(_pack(fr_done))

    # 8. Deliver all cached & node-flushed [CHAT-LOG] packets immediately right after config_complete_id!
    delivered_ids = set()
    for c in chats:
        try:
            seq[0] += 1
            raw_chat_pb = _chat_dict_to_fromradio_bytes(c, my_num, seq[0])
            all_packets.append(raw_chat_pb)
            delivered_ids.add(int(c["id"]) & 0xFFFFFFFF)
        except Exception:
            pass

    return all_packets, delivered_ids, my_num

def _enforce_single_ble_before_connect(target_addr: str):
    """Wi-Fi Coexistence Guard: park any OTHER open BLE GATT session before opening a new BLE MAC."""
    if not _WIFI_SAFE_SINGLE_BLE or not _is_ble_mac(target_addr):
        return
    target_up = _norm_str(target_addr)
    main_mod = sys.modules.get("__main__")
    to_close = []

    with _lock:
        for k, iface in list(_ifaces_by_addr.items()):
            if _is_ble_mac(k) and k != target_up:
                to_close.append((k, iface))

    if main_mod is not None:
        for dk in ("sessions", "radios", "interfaces", "connections"):
            d = getattr(main_mod, dk, None)
            if isinstance(d, dict):
                for k in list(d.keys()):
                    ku = _norm_str(k)
                    if _is_ble_mac(ku) and ku != target_up and all(ku != x[0] for x in to_close):
                        v = d.get(k)
                        ifc = v if hasattr(v, "close") else (v.get("iface") or v.get("interface") if isinstance(v, dict) else None)
                        to_close.append((ku, ifc))

    if not to_close:
        return

    for old_mac, old_iface in to_close:
        print(f"[WIFI-SAFE] Parking previous BLE GATT link {old_mac} before connecting {target_up} (protects 2.4 GHz Wi-Fi)...", flush=True)
        disconnected_native = False
        if main_mod is not None:
            for fn_name in ("disconnect_radio", "_disconnect_radio", "close_radio", "_close_session", "disconnect_device"):
                fn = getattr(main_mod, fn_name, None)
                if callable(fn):
                    try:
                        fn(old_mac)
                        disconnected_native = True
                        break
                    except Exception:
                        pass
        if not disconnected_native and old_iface is not None:
            try:
                old_iface.close()
            except Exception:
                pass
        with _lock:
            _ifaces_by_addr.pop(old_mac, None)

    time.sleep(0.85)

def _make_queuestatus_fromradio_bytes(seq_id: int) -> bytes:
    from meshtastic.protobuf import mesh_pb2
    fr_qs = mesh_pb2.FromRadio()
    fr_qs.id = int(seq_id) & 0xFFFFFFFF
    qs_attr = "queueStatus" if hasattr(fr_qs, "queueStatus") else ("queue_status" if hasattr(fr_qs, "queue_status") else None)
    if qs_attr:
        qs_obj = getattr(fr_qs, qs_attr)
        for k_q, v_q in (("res", 0), ("free", 16), ("maxlen", 16), ("mesh_packet_id", 0)):
            if hasattr(qs_obj, k_q):
                try:
                    setattr(qs_obj, k_q, v_q)
                except Exception:
                    pass
    return fr_qs.SerializeToString()

def _handle_toradio_bytes(cid: str, raw_body: bytes, has_opfs: bool = False):
    global _ble_writes_triggered, _last_ble_tx_ts
    if not raw_body:
        return
    from meshtastic.protobuf import mesh_pb2, portnums_pb2

    tr = mesh_pb2.ToRadio()
    try:
        tr.ParseFromString(raw_body)
    except Exception:
        return

    st = _resolve_active_radio()

    # A. Virtual want_config_id -> KMP Stage 1 (69420) & Stage 2 (69421) aware + deduplicated chat replay!
    if tr.HasField("want_config_id"):
        w_id = int(tr.want_config_id) & 0xFFFFFFFF
        with _lock:
            c_prev = _clients.get(cid) or {}
            prev_rkey = c_prev.get("radio_key")
            already_delivered = set(c_prev.get("delivered_chat_ids") or ()) if prev_rkey == st["radio_key"] else set()
            prev_opfs = bool(has_opfs or c_prev.get("has_opfs", False))
            base_seq = int(c_prev.get("seq", 0)) if prev_rkey == st["radio_key"] else 0

        all_pkts, new_delivered_ids, my_num = _build_virtual_config_stream(
            w_id,
            st,
            already_delivered=already_delivered,
            skip_web_sent=prev_opfs,
            start_seq=base_seq,
        )
        now_w = time.time()
        with _lock:
            c = _clients.setdefault(cid, {})
            if c.get("radio_key") == st["radio_key"] and w_id == 69421 and c.get("q"):
                c["q"].extend(all_pkts)
            else:
                c["q"] = list(all_pkts)
            c["radio_key"] = st["radio_key"]
            c["my_num"] = my_num
            c["has_opfs"] = prev_opfs
            c["ts"] = now_w
            c["last_rx_pkt_ts"] = now_w
            c["config_done"] = (w_id != 69420)
            c["seq"] = base_seq + len(all_pkts) + 1
            c["delivered_chat_ids"] = already_delivered | set(new_delivered_ids)
        return

    # B. Answer post-handshake HTTP heartbeats with RAM-only FromRadio(queueStatus) (leaves Stage 1->2 inter-stage heartbeat clean!)
    if tr.HasField("heartbeat"):
        now_hb = time.time()
        with _lock:
            c = _clients.get(cid)
            if c is not None:
                c["ts"] = now_hb
                if c.get("config_done"):
                    c["seq"] = int(c.get("seq", 100)) + 1
                    c["q"].append(_make_queuestatus_fromradio_bytes(c["seq"]))
        return

    if tr.HasField("disconnect"):
        with _lock:
            if cid in _clients:
                _clients[cid]["q"] = []
        return

    # C. Real outbound packet -> record outgoing chat (marked from_web=True) + pace & transmit to ACTIVE radio ONLY
    if tr.HasField("packet"):
        pkt = tr.packet
        if pkt.HasField("decoded") and pkt.decoded.portnum == portnums_pb2.PortNum.TEXT_MESSAGE_APP:
            try:
                txt = pkt.decoded.payload.decode("utf-8", errors="ignore").strip()
                my_num = st.get("node_num") or getattr(pkt, "from", 0) or 0x15BD0C0B
                scope_k = st.get("addr") or st.get("node_id") or "GLOBAL"
                if txt:
                    raw_pid = int(pkt.id) & 0xFFFFFFFF if pkt.id else 0
                    saved = _append_chat_entry(scope_k, {
                        "id": raw_pid or None,
                        "from": f"!{my_num:08x}",
                        "to": "^all" if (pkt.to in (0, 0xFFFFFFFF)) else f"!{pkt.to:08x}",
                        "ch": pkt.channel,
                        "text": txt,
                        "ts": time.time(),
                        "radio": scope_k,
                        "from_web": True,
                    }, save_disk=True)
                    with _lock:
                        for c_any in _clients.values():
                            dset = c_any.setdefault("delivered_chat_ids", set())
                            if raw_pid:
                                dset.add(raw_pid)
                            if saved and saved.get("id"):
                                dset.add(int(saved["id"]) & 0xFFFFFFFF)
            except Exception:
                pass

        if pkt.HasField("decoded") and b"__MM_PTEST__" in pkt.decoded.payload:
            return
        iface = st.get("iface")
        if iface is not None and hasattr(iface, "_sendToRadio"):
            with _ble_tx_lock:
                gap = time.time() - _last_ble_tx_ts
                if gap < 0.08:
                    time.sleep(0.08 - gap)
                try:
                    iface._sendToRadio(tr)
                    _ble_writes_triggered += 1
                except Exception:
                    try:
                        if hasattr(iface, "_sendToRadioImpl"):
                            iface._sendToRadioImpl(tr)
                            _ble_writes_triggered += 1
                    except Exception:
                        pass
                _last_ble_tx_ts = time.time()

def _pop_fromradio_for_client(cid: str, has_opfs: bool = False) -> bytes:
    now = time.time()
    with _lock:
        for old_k in [k for k, v in _clients.items() if now - v.get("ts", 0) > 300.0]:
            _clients.pop(old_k, None)

        c = _clients.get(cid)
        if not c:
            st = _resolve_active_radio()
            _clients[cid] = {
                "q": [], "radio_key": st["radio_key"], "my_num": st.get("node_num") or 0x15BD0C0B,
                "ts": now, "last_rx_pkt_ts": now, "config_done": False, "seq": 1,
                "delivered_chat_ids": set(), "has_opfs": bool(has_opfs),
            }
            return b""

        c["ts"] = now
        if has_opfs:
            c["has_opfs"] = True
        if c["q"]:
            c["last_rx_pkt_ts"] = now
            return c["q"].pop(0)

    # Incremental catch-up: stream ONLY new external incoming chats (never re-echo own sent messages!)
    if c.get("config_done") and now - c.get("last_sync_check", 0) > 1.5:
        st = _resolve_active_radio()
        chats = _collect_chats_for_radio(st)
        with _lock:
            c = _clients.get(cid)
            if not c:
                return b""
            c["last_sync_check"] = now
            seen = c.setdefault("delivered_chat_ids", set())
            my_num = st.get("node_num") or c.get("my_num") or 0x15BD0C0B
            for ch_msg in chats:
                pid = int(ch_msg["id"]) & 0xFFFFFFFF
                if pid in seen:
                    continue
                seen.add(pid)
                if ch_msg.get("from_web") or int(ch_msg.get("from_num") or 0) == int(my_num):
                    continue
                c["seq"] = int(c.get("seq", 100)) + 1
                c["q"].append(_chat_dict_to_fromradio_bytes(ch_msg, my_num, c["seq"]))
            if c["q"]:
                c["last_rx_pkt_ts"] = now
                return c["q"].pop(0)

    # Proactive 25s RX keepalive so KMP's 60s RX watchdog stays alive with zero BLE airtime
    with _lock:
        c = _clients.get(cid)
        if c and c.get("config_done") and (now - float(c.get("last_rx_pkt_ts") or 0)) >= 25.0:
            c["last_rx_pkt_ts"] = now
            c["seq"] = int(c.get("seq", 100)) + 1
            return _make_queuestatus_fromradio_bytes(c["seq"])

    return b""

def _iface_scope_key(iface) -> str:
    if iface is None:
        return "GLOBAL"
    mi = getattr(iface, "myInfo", None)
    if mi is not None and getattr(mi, "my_node_num", 0):
        return f"!{int(mi.my_node_num) & 0xFFFFFFFF:08X}"
    with _lock:
        for k, v in _ifaces_by_addr.items():
            if v is iface:
                return k
    return "GLOBAL"

def _on_pubsub_receive(packet, interface=None):
    """Catch ALL incoming/flushed text messages from BLE/Serial/TCP nodes via pypubsub (even during initial BLE connect!)."""
    try:
        if not isinstance(packet, dict):
            return
        dec = packet.get("decoded")
        if not isinstance(dec, dict):
            return
        if str(dec.get("portnum")) not in ("1", "TEXT_MESSAGE_APP"):
            return
        scope = _iface_scope_key(interface)
        _append_chat_entry(scope, packet, save_disk=True)
    except Exception:
        pass

def _on_iface_fromradio(iface, raw_bytes: bytes):
    if not raw_bytes:
        return
    from meshtastic.protobuf import mesh_pb2, portnums_pb2

    fr = mesh_pb2.FromRadio()
    try:
        fr.ParseFromString(raw_bytes)
    except Exception:
        return

    iface_addr = ""
    with _lock:
        for k, v in _ifaces_by_addr.items():
            if v is iface:
                iface_addr = k
                break

    if iface_addr:
        rc = _raw_cfg_by_addr.setdefault(iface_addr, {"channels": {}})
        if fr.HasField("my_info"):
            rc["my_info"] = raw_bytes
        elif fr.HasField("metadata"):
            rc["metadata"] = raw_bytes
        elif fr.HasField("channel"):
            rc["channels"][int(fr.channel.index)] = raw_bytes

    saved_chat_id = None
    if fr.HasField("packet") and fr.packet.HasField("decoded") and fr.packet.decoded.portnum == portnums_pb2.PortNum.TEXT_MESSAGE_APP:
        try:
            txt = fr.packet.decoded.payload.decode("utf-8", errors="ignore").strip()
            s_num = getattr(fr.packet, "from", 0)
            scope = _iface_scope_key(iface) if iface is not None else (iface_addr or "GLOBAL")
            if txt and s_num:
                saved = _append_chat_entry(scope, {
                    "id": fr.packet.id,
                    "from_num": s_num,
                    "to_num": fr.packet.to or 0xFFFFFFFF,
                    "ch": fr.packet.channel,
                    "text": txt,
                    "ts": fr.packet.rx_time or time.time(),
                    "radio": scope,
                }, save_disk=True)
                if saved:
                    saved_chat_id = int(saved["id"]) & 0xFFFFFFFF
        except Exception:
            pass

    st = _resolve_active_radio()
    if st.get("iface") is not None and st.get("iface") is not iface:
        return
    if fr.HasField("packet") or fr.HasField("node_info") or fr.HasField("queueStatus"):
        with _lock:
            for c in _clients.values():
                if saved_chat_id:
                    if saved_chat_id in c.setdefault("delivered_chat_ids", set()):
                        continue
                    c["delivered_chat_ids"].add(saved_chat_id)
                if len(c["q"]) < 400:
                    c["q"].append(raw_bytes)

def _hook_meshtastic_interfaces():
    try:
        from pubsub import pub
        pub.subscribe(_on_pubsub_receive, "meshtastic.receive")
    except Exception:
        pass

    try:
        from meshtastic.mesh_interface import MeshInterface
        orig_hfr = MeshInterface._handleFromRadio
        def _wrapped_hfr(self, fromRadioBytes):
            res = orig_hfr(self, fromRadioBytes)
            try:
                _on_iface_fromradio(self, fromRadioBytes)
            except Exception:
                pass
            return res
        MeshInterface._handleFromRadio = _wrapped_hfr

        orig_close = MeshInterface.close
        def _wrapped_close(self, *a, **kw):
            with _lock:
                for k in [k for k, v in _ifaces_by_addr.items() if v is self]:
                    _ifaces_by_addr.pop(k, None)
            return orig_close(self, *a, **kw)
        MeshInterface.close = _wrapped_close
    except Exception:
        pass

    for mod_name, cls_name, addr_arg in (
        ("meshtastic.ble_interface", "BLEInterface", "address"),
        ("meshtastic.serial_interface", "SerialInterface", "devPath"),
        ("meshtastic.tcp_interface", "TCPInterface", "hostname"),
    ):
        try:
            mod = __import__(mod_name, fromlist=[cls_name])
            cls = getattr(mod, cls_name)
            orig_init = cls.__init__
            def _make_init(o_init, a_key):
                def _wrapped_init(self, *args, **kwargs):
                    addr_val = kwargs.get(a_key) or (args[0] if args else "")
                    if addr_val:
                        with _lock:
                            _ifaces_by_addr[_norm_str(addr_val)] = self
                    return o_init(self, *args, **kwargs)
                return _wrapped_init
            cls.__init__ = _make_init(orig_init, addr_arg)
        except Exception:
            pass


# --- MESHMAPS_BLE_PAIR_V5_HOOKS_START ---
_last_connect_attempt = {"addr": "", "ts": 0.0}
_RE_WARN_MAC = re.compile(r"\(([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})\)")

def _install_ble_resilience_hooks():
    import ble_pin_pair
    try:
        from meshtastic.ble_interface import BLEInterface
        if not getattr(BLEInterface, "_mm_resilient_find_v5", False):
            orig_find = BLEInterface.find_device
            @staticmethod
            def _resilient_find_device(address):
                if address and _is_ble_mac(address) and ble_pin_pair.is_pairing_active_for_other(address):
                    raise RuntimeError(f"Paused background BLE connect to {address} while PIN pairing is active.")
                try:
                    return orig_find(address)
                except Exception as first_err:
                    if not address or not _is_ble_mac(address):
                        raise
                    # Fallback for nRF52 / ESP32 radios right after WinRT pairing (scans without restrictive service_uuids filter)
                    mac_up = _norm_str(address)
                    try:
                        import asyncio
                        from bleak import BleakScanner
                        async def _direct_scan():
                            for wait_s in (0.4, 1.4):
                                await asyncio.sleep(wait_s)
                                d = await BleakScanner.find_device_by_address(mac_up, timeout=5.0)
                                if d is not None:
                                    return d
                            return None
                        lp = ble_pin_pair._ensure_pair_loop()
                        found = asyncio.run_coroutine_threadsafe(_direct_scan(), lp).result(timeout=14.0)
                        if found is not None:
                            print(f"[BLE] Resolved {mac_up} via direct post-pair advertisement scan.", flush=True)
                            return found
                    except Exception:
                        pass
                    raise first_err
            BLEInterface.find_device = _resilient_find_device
            BLEInterface._mm_resilient_find_v5 = True
    except Exception as e:
        print(f"[BLE-HOOK] Note: {e}", flush=True)
# --- MESHMAPS_BLE_PAIR_V5_HOOKS_END ---


def _format_osrm_step(step: dict) -> str:
    man = step.get("maneuver") or {}
    mtype = str(man.get("type") or "").strip().lower()
    mod = str(man.get("modifier") or "").strip().lower()
    name = str(step.get("name") or "").strip()
    ref = str(step.get("ref") or "").strip()
    road = f"{name} ({ref})" if (name and ref and ref not in name) else (name or ref)
    onto = f" onto {road}" if road else ""

    if mtype == "depart":
        return f"Head {mod}{onto}".strip() if mod else (f"Start on {road}" if road else "Depart start")
    if mtype == "arrive":
        return "Arrive at destination"
    if mtype in ("roundabout", "rotary", "exit roundabout", "exit rotary"):
        ex = man.get("exit")
        ex_s = f" (exit {ex})" if ex else ""
        return f"Take roundabout{ex_s}{onto}"
    if mtype in ("on ramp", "off ramp"):
        dir_s = f" {mod}" if mod else ""
        return f"Take ramp{dir_s}{onto}"
    if mtype == "merge":
        dir_s = f" {mod}" if mod else ""
        return f"Merge{dir_s}{onto}"
    if mtype == "fork":
        dir_s = mod or "ahead"
        return f"Keep {dir_s} at fork{onto}"
    if mtype == "end of road":
        dir_s = mod or "ahead"
        return f"At end of road, turn {dir_s}{onto}"
    if mtype in ("new name", "continue", "notification"):
        if mod and mod != "straight":
            return f"Continue {mod}{onto}"
        return f"Continue{onto}" if road else "Continue straight"
    if mod == "uturn":
        return f"Make a U-turn{onto}"
    if mod:
        return f"Turn {mod}{onto}"
    return f"Continue{onto}" if road else "Continue"


def compute_turn_by_turn_route(points: list, profile: str = "car") -> dict:
    if len(points) < 2:
        return {"ok": False, "message": "Start and End coordinates required."}
    try:
        lat1, lon1 = [float(x) for x in str(points[0]).split(",", 1)]
        lat2, lon2 = [float(x) for x in str(points[1]).split(",", 1)]
    except Exception:
        return {"ok": False, "message": "Invalid waypoint coordinates."}

    prof = str(profile or "car").strip().lower()
    osm_de_svc = "routed-bike" if prof == "bike" else ("routed-foot" if prof == "foot" else "routed-car")
    osrm_org_prof = "cycling" if prof == "bike" else ("walking" if prof == "foot" else "driving")
    coords_q = f"{lon1:.6f},{lat1:.6f};{lon2:.6f},{lat2:.6f}"

    upstreams = [
        f"https://routing.openstreetmap.de/{osm_de_svc}/route/v1/driving/{coords_q}?overview=full&geometries=geojson&steps=true",
        f"https://router.project-osrm.org/route/v1/{osrm_org_prof}/{coords_q}?overview=full&geometries=geojson&steps=true",
    ]

    last_err = "Routing service unavailable"
    for url in upstreams:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "MeshMaps-Router/3.6"})
            with urllib.request.urlopen(req, timeout=7.5) as r:
                if r.status != 200:
                    last_err = f"HTTP {r.status}"
                    continue
                payload = json.loads(r.read().decode("utf-8", errors="replace"))
            routes = payload.get("routes") or []
            if payload.get("code") != "Ok" or not routes:
                last_err = str(payload.get("message") or "No route found between points.")
                continue

            rt = routes[0]
            geom = rt.get("geometry") or {"type": "LineString", "coordinates": []}
            dist_m = float(rt.get("distance") or 0.0)
            dur_s = float(rt.get("duration") or 0.0)
            instructions = []
            for leg in (rt.get("legs") or []):
                for st in (leg.get("steps") or []):
                    sd = float(st.get("distance") or 0.0)
                    mtype = str((st.get("maneuver") or {}).get("type") or "")
                    if sd < 1.5 and mtype not in ("depart", "arrive"):
                        continue
                    instructions.append({
                        "text": _format_osrm_step(st),
                        "distance": round(sd, 1),
                        "time": int(round(float(st.get("duration") or 0.0) * 1000)),
                    })
            return {
                "ok": True,
                "profile": prof,
                "paths": [{
                    "distance": dist_m,
                    "time": int(round(dur_s * 1000)),
                    "points": geom,
                    "instructions": instructions,
                }],
            }
        except Exception as e:
            last_err = str(e)
            continue

    return {"ok": False, "message": f"No route available ({last_err})."}


def wrap_http_handler(cls):
    if getattr(cls, "_meshweb_hub_v5", False):
        return cls
    _mm_updater.warm_startup_check_async()
    import ble_pin_pair

    orig_get = getattr(cls, "do_GET", None)
    orig_put = getattr(cls, "do_PUT", None)
    orig_post = getattr(cls, "do_POST", None)
    orig_opts = getattr(cls, "do_OPTIONS", None)

    def _cors(h):
        h.send_header("Access-Control-Allow-Origin", "*")
        h.send_header("Access-Control-Allow-Methods", "GET, PUT, POST, OPTIONS")
        h.send_header("Access-Control-Allow-Headers", "Content-Type, Accept, X-Requested-With")
        h.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")

    def _cid_of(h) -> str:
        qs = urllib.parse.parse_qs(urllib.parse.urlsplit(h.path).query)
        if qs.get("cid"):
            return qs["cid"][0]
        return f"ip_{h.client_address[0]}"

    def do_OPTIONS(self):
        p = urllib.parse.urlsplit(self.path).path
        if p.startswith("/api/"):
            self.send_response(204)
            _cors(self)
            self.end_headers()
            return
        return orig_opts(self) if orig_opts else None

    def do_GET(self):
        sp = urllib.parse.urlsplit(self.path)
        p = sp.path
        if p in ("/api/route", "/routing/route"):
            qs = urllib.parse.parse_qs(sp.query)
            pts = qs.get("point") or []
            if len(pts) < 2 and qs.get("start") and qs.get("end"):
                pts = [qs["start"][0], qs["end"][0]]
            prof_q = (qs.get("profile") or ["car"])[0]
            res_rt = compute_turn_by_turn_route(pts, prof_q)
            out = json.dumps(res_rt).encode("utf-8")
            self.send_response(200 if res_rt.get("ok") else 400)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(out)))
            _cors(self)
            self.end_headers()
            self.wfile.write(out)
            return
        if p == "/api/update-status":
            qs = urllib.parse.parse_qs(sp.query)
            force_chk = (qs.get("force") == ["1"])
            out = json.dumps(_mm_updater.check_startup_update(force=force_chk)).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(out)))
            _cors(self)
            self.end_headers()
            self.wfile.write(out)
            return
        if p == "/api/update-progress":
            out = json.dumps(_mm_updater.get_update_progress()).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(out)))
            _cors(self)
            self.end_headers()
            self.wfile.write(out)
            return
        if p in ("/api/v1/connectedness", "/api/connectedness"):
            out = json.dumps(get_live_connectedness()).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(out)))
            _cors(self)
            self.end_headers()
            self.wfile.write(out)
            return
        if p in ("/api/v1/session", "/api/active-session"):
            out = json.dumps(get_session_meta()).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(out)))
            _cors(self)
            self.end_headers()
            self.wfile.write(out)
            return
        if p == "/api/v1/fromradio":
            try:
                pkt = _pop_fromradio_for_client(_cid_of(self), has_opfs=(urllib.parse.parse_qs(sp.query).get("opfs") == ["1"]))
            except Exception as fr_err:
                print(f"[WEB-HUB] fromradio error: {fr_err}", flush=True)
                pkt = b""
            self.send_response(200)
            self.send_header("Content-Type", "application/x-protobuf")
            self.send_header("Content-Length", str(len(pkt)))
            _cors(self)
            self.end_headers()
            if pkt:
                self.wfile.write(pkt)
            return
        if p == "/api/v1/chats":
            st = _resolve_active_radio()
            chats = [{k: v for k, v in m.items() if k != "_ord"} for m in _collect_chats_for_radio(st)]
            out = json.dumps({"ok": True, "active_name": st["name"], "chats": chats}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(out)))
            _cors(self)
            self.end_headers()
            self.wfile.write(out)
            return
        if p == "/api/pin-ui.js":
            js_b = ble_pin_pair.PIN_UI_JS.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(js_b)))
            _cors(self)
            self.end_headers()
            self.wfile.write(js_b)
            return
        if p == "/api/scan" and ble_pin_pair.is_pairing_active():
            out = json.dumps({"ok": True, "radios": _status_hint.get("radios") or [], "pairing_active": True}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            _cors(self)
            self.end_headers()
            self.wfile.write(out)
            return
        if p == "/api/pair/session":
            qs = urllib.parse.parse_qs(sp.query)
            addr_q = (qs.get("address") or [""])[0]
            out = json.dumps(ble_pin_pair.get_pair_session_status(addr_q)).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            _cors(self)
            self.end_headers()
            self.wfile.write(out)
            return
        if p == "/api/pair-status":
            qs = urllib.parse.parse_qs(sp.query)
            addrs = [a.strip() for a in (qs.get("addresses") or [""])[0].split(",") if a.strip()]
            out = json.dumps(ble_pin_pair.check_paired_map(addrs)).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            _cors(self)
            self.end_headers()
            self.wfile.write(out)
            return
        return orig_get(self) if orig_get else None

    def _handle_toradio_http(self):
        ln = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(ln) if ln > 0 else b""
        try:
            _handle_toradio_bytes(_cid_of(self), raw, has_opfs=(urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query).get("opfs") == ["1"]))
        except Exception as e:
            print(f"[WEB-HUB] toradio warning: {e}", flush=True)
        self.send_response(200)
        self.send_header("Content-Type", "application/x-protobuf")
        self.send_header("Content-Length", "0")
        _cors(self)
        self.end_headers()

    def do_PUT(self):
        if urllib.parse.urlsplit(self.path).path == "/api/v1/toradio":
            return _handle_toradio_http(self)
        return orig_put(self) if orig_put else None

    def do_POST(self):
        p = urllib.parse.urlsplit(self.path).path
        if p == "/api/apply-update":
            ln = int(self.headers.get("Content-Length") or 0)
            req = json.loads((self.rfile.read(ln) if ln > 0 else b"{}").decode("utf-8"))
            res_u = _mm_updater.trigger_self_update(str(req.get("targetTag") or ""))
            code_u = 200 if res_u.get("ok") else 400
            out = json.dumps(res_u).encode("utf-8")
            self.send_response(code_u)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(out)))
            _cors(self)
            self.end_headers()
            self.wfile.write(out)
            return
        if p == "/api/v1/toradio":
            return _handle_toradio_http(self)
        if p == "/api/v1/purge-test-chat":
            with _lock:
                for ck in list(_chat_store.keys()):
                    _chat_store[ck] = [m for m in _chat_store[ck] if "__MM_PTEST__" not in str(m.get("text", ""))]
            _save_hub_chat_store()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", "11")
            _cors(self)
            self.end_headers()
            self.wfile.write(b'{"ok":true}')
            return
        if p in ("/api/pair", "/api/pair/start", "/api/pair/cancel"):
            ln = int(self.headers.get("Content-Length") or 0)
            req = json.loads((self.rfile.read(ln) if ln > 0 else b"{}").decode("utf-8"))
            t_addr = str(req.get("address") or "").strip()
            if p == "/api/pair/cancel":
                res_dict = ble_pin_pair.cancel_pair_session(t_addr)
            elif p == "/api/pair/start":
                if t_addr and _is_ble_mac(t_addr):
                    _enforce_single_ble_before_connect(t_addr)
                    with _lock:
                        old_self = _ifaces_by_addr.pop(_norm_str(t_addr), None)
                    if old_self is not None:
                        try: old_self.close()
                        except Exception: pass
                res_dict = ble_pin_pair.start_pair_session(t_addr, bool(req.get("re_pair", False)))
            else:
                if not str(req.get("pin") or "").strip() and t_addr and _is_ble_mac(t_addr):
                    _enforce_single_ble_before_connect(t_addr)
                res_dict = ble_pin_pair.pair_ble_device(t_addr, req.get("pin", ""), bool(req.get("re_pair", False)))
            out = json.dumps(res_dict).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            _cors(self)
            self.end_headers()
            self.wfile.write(out)
            return
        if p in ("/api/connect", "/api/switch"):
            ln = int(self.headers.get("Content-Length") or 0)
            raw_b = self.rfile.read(ln) if ln > 0 else b""
            _orig_rf = self.rfile
            try:
                req = json.loads(raw_b.decode("utf-8")) if raw_b else {}
            except Exception:
                req = {}
            target_addr = str(req.get("address") or req.get("addr") or req.get("id") or "").strip()
            if target_addr and _is_ble_mac(target_addr):
                t_up = _norm_str(target_addr)
                now_c = time.time()
                # Deduplicate rapid double-clicks on Connect within 3.5s
                if _last_connect_attempt["addr"] == t_up and (now_c - _last_connect_attempt["ts"]) < 3.5 and not req.get("skip_pin_intercept"):
                    out = json.dumps({"ok": True, "dedup": True, "address": t_up}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(out)))
                    _cors(self)
                    self.end_headers()
                    self.wfile.write(out)
                    return
                _last_connect_attempt["addr"] = t_up
                _last_connect_attempt["ts"] = now_c

                _enforce_single_ble_before_connect(t_up)

                # CRITICAL: Intercept unpaired or auth-failed BLE radios BEFORE BLEInterface touches GATT!
                # Starts held WinRT pairing session so the 6-digit PIN stays displayed on the node's screen.
                if not req.get("skip_pin_intercept") and ble_pin_pair.needs_pin_before_connect(t_up):
                    print(f"[PAIR] {t_up} requires BLE PIN pairing before GATT connect — prompting PIN modal...", flush=True)
                    pair_sess = {"ok": True, "state": "idle"}
                    if pair_sess.get("state") != "paired":
                        out = json.dumps({
                            "ok": False,
                            "needs_pin": True,
                            "address": t_up,
                            "pair_session": pair_sess,
                            "error": "Enter the 6-digit BLE PIN displayed on your radio screen."
                        }).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(out)))
                        _cors(self)
                        self.end_headers()
                        self.wfile.write(out)
                        return

            self.rfile = io.BytesIO(raw_b)
            try:
                res = orig_post(self) if orig_post else None
                _resolve_active_radio()
                return res
            finally:
                self.rfile = _orig_rf
        if p == "/api/disconnect":
            res = orig_post(self) if orig_post else None
            _resolve_active_radio()
            return res
        return orig_post(self) if orig_post else None

    orig_send_resp = getattr(cls, "send_response", None)
    orig_send_hdr = getattr(cls, "send_header", None)
    orig_end_hdrs = getattr(cls, "end_headers", None)
    orig_log_msg = getattr(cls, "log_message", None)

    def send_response(self, code, message=None):
        self._mm_resp_code = int(code)
        self._mm_has_cl = False
        return orig_send_resp(self, code, message)

    def send_header(self, keyword, value):
        if str(keyword).lower() == "content-length":
            self._mm_has_cl = True
        return orig_send_hdr(self, keyword, value)

    def end_headers(self):
        if not getattr(self, "_mm_has_cl", False) and getattr(self, "_mm_resp_code", 200) not in (101, 204, 304):
            orig_send_hdr(self, "Connection", "close")
            self.close_connection = True
        return orig_end_hdrs(self)

    def log_message(self, fmt, *args):
        p_cur = getattr(self, "path", "")
        if any(ep in p_cur for ep in ("/api/v1/fromradio", "/api/v1/toradio", "/api/v1/session", "/api/v1/connectedness")):
            return
        if orig_log_msg:
            return orig_log_msg(self, fmt, *args)

    orig_parse_req = getattr(cls, "parse_request", None)

    def parse_request(self):
        ok = orig_parse_req(self)
        if ok and getattr(self, "request_version", "") >= "HTTP/1.1":
            conn_hdr = str(self.headers.get("Connection") or "").lower()
            if "close" not in conn_hdr:
                self.close_connection = False
        return ok

    cls.parse_request = parse_request
    cls.protocol_version = "HTTP/1.1" 
    cls.timeout = 30
    cls.send_response = send_response
    cls.send_header = send_header
    cls.end_headers = end_headers
    cls.log_message = log_message
    cls.do_OPTIONS = do_OPTIONS
    cls.do_GET = do_GET
    cls.do_PUT = do_PUT
    cls.do_POST = do_POST
    cls._meshweb_hub_v5 = True
    return cls

_installed = False


# === MESHMAPS_HUB_V6 ===
import base64 as _mm_b64

_mm_sender_cache_v6 = {"ts": 0.0, "names": {}}

def _mm_get_sender_names_v6() -> dict:
    now = time.time()
    if (now - _mm_sender_cache_v6["ts"]) < 10.0 and _mm_sender_cache_v6["names"]:
        return _mm_sender_cache_v6["names"]
    names = {}
    try:
        mn_p = os.path.join(_DATA_DIR, "mesh-nodes.json")
        if os.path.exists(mn_p):
            mn_raw = json.load(open(mn_p, "r", encoding="utf-8"))
            arr = mn_raw.get("nodes") if isinstance(mn_raw, dict) else mn_raw
            for it in (arr or []):
                if isinstance(it, dict) and it.get("num"):
                    nm = str(it.get("name") or it.get("shortName") or "").strip()
                    if nm:
                        names[int(it["num"]) & 0xFFFFFFFF] = nm
    except Exception:
        pass
    try:
        from meshtastic.protobuf import mesh_pb2 as _mpb_nm
        rc_p = os.path.join(_DATA_DIR, "radio-cache.json")
        if os.path.exists(rc_p):
            rc_raw = json.load(open(rc_p, "r", encoding="utf-8"))
            if isinstance(rc_raw, dict):
                for r_ent in rc_raw.values():
                    if not isinstance(r_ent, dict):
                        continue
                    for n_k, b64_v in (r_ent.get("nodes") or {}).items():
                        try:
                            fr_n = _mpb_nm.FromRadio()
                            fr_n.ParseFromString(_mm_b64.b64decode(b64_v))
                            ni = fr_n.node_info
                            num_v = int(ni.num or n_k) & 0xFFFFFFFF
                            nm = (ni.user.long_name or ni.user.short_name or "").strip()
                            if num_v and nm:
                                names[num_v] = nm
                        except Exception:
                            pass
    except Exception:
        pass
    try:
        lg_p = os.path.join(_DATA_DIR, "local-gps.json")
        if os.path.exists(lg_p):
            lg = json.load(open(lg_p, "r", encoding="utf-8"))
            if lg.get("nodeNum") and (lg.get("name") or lg.get("shortName")):
                names[int(lg["nodeNum"]) & 0xFFFFFFFF] = str(lg.get("name") or lg.get("shortName")).strip()
    except Exception:
        pass
    _mm_sender_cache_v6["ts"] = now
    _mm_sender_cache_v6["names"] = names
    return names

_orig_resolve_active_radio_v6 = _resolve_active_radio
_orig_build_virtual_config_stream_v6 = _build_virtual_config_stream
_orig_handle_toradio_bytes_v6 = _handle_toradio_bytes
_orig_on_iface_fromradio_v6 = _on_iface_fromradio
_orig_get_session_meta_v6 = get_session_meta

_mm_chat_gen_v6 = 1
_mm_chat_ram_cache_v6 = {"key": None, "chats": []}
_mm_last_selected_addr_v6 = ""
_mm_seen_cached_addrs_v6 = set()
_mm_clear_gen_by_addr_v6 = {}
_mm_rc_mtime_cache_v6 = {"mtime": -1.0, "data": {}}

# Disable console log scraping completely — real packets already arrive with true 32-bit IDs!
def _ingest_log_lines(lines, base_ts: int = None):
    return 0

def _mm_clamp_ts_v6(raw_val) -> int:
    now_i = int(time.time())
    t = _parse_ts(raw_val, now_i)
    if t > now_i + 60:
        if t - 3600 <= now_i + 60 and t - 3600 > now_i - 86400:
            return t - 3600
        return now_i
    return t

def _mm_get_radio_cache_v6() -> dict:
    out = {}
    rc_path = os.path.join(_DATA_DIR, "radio-cache.json")
    if os.path.exists(rc_path):
        try:
            mt = os.path.getmtime(rc_path)
            if mt != _mm_rc_mtime_cache_v6["mtime"]:
                with open(rc_path, "r", encoding="utf-8") as rf:
                    loaded = json.load(rf)
                if isinstance(loaded, dict):
                    _mm_rc_mtime_cache_v6["data"] = {str(k).strip().upper(): v for k, v in loaded.items() if isinstance(v, dict)}
                    _mm_rc_mtime_cache_v6["mtime"] = mt
            out.update(_mm_rc_mtime_cache_v6["data"])
        except Exception:
            pass

    main_mod = sys.modules.get("__main__")
    cache_obj = getattr(main_mod, "CACHE", None) if main_mod else None
    if cache_obj is not None and hasattr(cache_obj, "data"):
        try:
            with cache_obj._lock:
                for k, v in cache_obj.data.items():
                    if isinstance(v, dict):
                        out[str(k).strip().upper()] = dict(v)
        except Exception:
            pass

    cur_valid = {
        k for k, v in out.items()
        if v.get("my_info") or v.get("nodes") or v.get("channels") or v.get("configs")
    }
    for prev_k in list(_mm_seen_cached_addrs_v6):
        if prev_k not in cur_valid:
            _mm_seen_cached_addrs_v6.discard(prev_k)
            _mm_clear_gen_by_addr_v6[prev_k] = _mm_clear_gen_by_addr_v6.get(prev_k, 0) + 1
    for ck in cur_valid:
        _mm_seen_cached_addrs_v6.add(ck)
    return out

def _mm_preferred_cached_addr_v6(all_ce: dict) -> str:
    global _mm_last_selected_addr_v6
    if _mm_last_selected_addr_v6 and _mm_last_selected_addr_v6 in all_ce:
        return _mm_last_selected_addr_v6
    st_path = os.path.join(_DATA_DIR, "radio-state.json")
    if os.path.exists(st_path):
        try:
            with open(st_path, "r", encoding="utf-8") as sf:
                sd = json.load(sf)
            pref = str((sd or {}).get("preferred") or "").strip().upper()
            if pref and pref in all_ce:
                return pref
        except Exception:
            pass
    best_k, best_ts = "", -1
    for k, v in all_ce.items():
        if v.get("my_info") or v.get("nodes") or v.get("channels"):
            u = int(v.get("updated") or 0)
            if u >= best_ts:
                best_ts = u
                best_k = k
    return best_k

def _mm_node_num_of_entry_v6(iface, ce: dict, fallback_num=None):
    from meshtastic.protobuf import mesh_pb2
    if iface is not None:
        mi = getattr(iface, "myInfo", None)
        if mi is not None and getattr(mi, "my_node_num", 0):
            return int(mi.my_node_num) & 0xFFFFFFFF
        try:
            gmi = iface.getMyNodeInfo() if hasattr(iface, "getMyNodeInfo") else None
            if isinstance(gmi, dict) and gmi.get("num"):
                return int(gmi["num"]) & 0xFFFFFFFF
        except Exception:
            pass
    if ce and ce.get("my_info"):
        try:
            fr = mesh_pb2.FromRadio()
            fr.ParseFromString(_mm_b64.b64decode(ce["my_info"]))
            if fr.my_info.my_node_num:
                return int(fr.my_info.my_node_num) & 0xFFFFFFFF
        except Exception:
            pass
    return (int(fallback_num) & 0xFFFFFFFF) if fallback_num else None

def _mm_canonical_scope_v6(raw_scope: str) -> str:
    sc = _norm_str(raw_scope)
    if not sc:
        return "GLOBAL"
    all_ce = _mm_get_radio_cache_v6()
    if sc in all_ce:
        return sc
    for mac_k, ce in all_ce.items():
        nnum = _mm_node_num_of_entry_v6(None, ce, None)
        if nnum and sc in (f"!{nnum:08X}", f"{nnum:08X}", str(nnum)):
            return mac_k
    return sc

def _append_chat_entry(scope_key: str, raw_entry: dict, save_disk: bool = True):
    global _mm_chat_gen_v6
    if not isinstance(raw_entry, dict):
        return None
    norm = _extract_chat_dict(raw_entry, inferred_scope=scope_key or "GLOBAL")
    if not norm:
        return None
    norm["ts"] = _mm_clamp_ts_v6(norm.get("ts"))
    sk = _mm_canonical_scope_v6(norm.get("scope") or scope_key or "GLOBAL")
    norm["scope"] = sk

    with _lock:
        # Check across canonical scope for exact ID or content+window match (prevents multi-path duplicates!)
        arr = _chat_store.setdefault(sk, [])
        for prev in arr[-150:]:
            if prev.get("id") == norm["id"]:
                return prev
            if (
                prev.get("from_num") == norm["from_num"]
                and prev.get("to_num") == norm["to_num"]
                and prev.get("ch") == norm["ch"]
                and prev.get("text") == norm["text"]
                and abs(int(prev.get("ts", 0)) - int(norm["ts"])) <= 300
            ):
                return prev
        arr.append(norm)
        arr.sort(key=lambda x: (int(x.get("ts") or 0), int(x.get("id") or 0)))
        if len(arr) > 300:
            del arr[:-300]
        _mm_chat_gen_v6 += 1

    if save_disk:
        _save_hub_chat_store()
    return norm

def _resolve_active_radio():
    global _mm_last_selected_addr_v6
    st = _orig_resolve_active_radio_v6()
    try:
        all_ce = _mm_get_radio_cache_v6()
        main_mod = sys.modules.get("__main__")
        if main_mod is not None:
            act_addr = getattr(main_mod, "active_addr", None)
            sessions_map = getattr(main_mod, "sessions", None)
            if act_addr and isinstance(sessions_map, dict) and act_addr in sessions_map:
                sess = sessions_map[act_addr] or {}
                live_iface = sess.get("iface")
                info = sess.get("info") or {}
                st["addr"] = _norm_str(act_addr)
                st["connected"] = True
                if info.get("name"):
                    st["name"] = info["name"]
                if live_iface is not None:
                    st["iface"] = live_iface
                    with _lock:
                        _ifaces_by_addr[_norm_str(act_addr)] = live_iface

        cur_ad = _norm_str(st.get("addr"))
        if st.get("connected") and cur_ad and cur_ad != "SIM":
            _mm_last_selected_addr_v6 = cur_ad
        elif not cur_ad or cur_ad == "SIM":
            cached_ad = _mm_preferred_cached_addr_v6(all_ce)
            if cached_ad:
                st["addr"] = cached_ad
                cur_ad = cached_ad

        ce = all_ce.get(cur_ad, {})
        true_num = _mm_node_num_of_entry_v6(st.get("iface"), ce, st.get("node_num"))
        if true_num:
            st["node_num"] = true_num
            st["node_id"] = f"!{true_num:08x}"
            if (not st.get("name") or st.get("name") == cur_ad) and isinstance(ce.get("nodes"), dict):
                own_b64 = ce["nodes"].get(str(true_num))
                if own_b64:
                    try:
                        from meshtastic.protobuf import mesh_pb2
                        fn = mesh_pb2.FromRadio()
                        fn.ParseFromString(_mm_b64.b64decode(own_b64))
                        if fn.node_info.user.long_name:
                            st["name"] = fn.node_info.user.long_name
                    except Exception:
                        pass
    except Exception as e:
        print(f"[WEB-HUB] resolve warning: {e}", flush=True)
    return st

def _collect_chats_for_radio(st: dict):
    """Fast RAM-only chat collector with strict deduplication, DM isolation, and chronological ordering."""
    all_ce = _mm_get_radio_cache_v6()
    addr = _norm_str(st.get("addr"))
    ce = all_ce.get(addr, {})
    my_num = _mm_node_num_of_entry_v6(st.get("iface"), ce, st.get("node_num"))

    cache_sig = (addr, my_num, _mm_chat_gen_v6, int(ce.get("updated") or 0), len(ce.get("messages") or []))
    if _mm_chat_ram_cache_v6["key"] == cache_sig:
        return list(_mm_chat_ram_cache_v6["chats"])

    active_toks = _active_radio_tokens({
        "addr": addr,
        "node_num": my_num,
        "node_id": f"!{my_num:08x}" if my_num else st.get("node_id"),
        "name": st.get("name"),
    })

    candidates = []

    # 1. Real protobuf messages cached for this active radio in radio-cache.json / CACHE.data
    if ce.get("messages"):
        try:
            from meshtastic.protobuf import mesh_pb2
            for m in (ce.get("messages") or []):
                if not isinstance(m, dict) or not m.get("b64"):
                    continue
                fr = mesh_pb2.FromRadio()
                fr.ParseFromString(_mm_b64.b64decode(m["b64"]))
                pk = fr.packet
                s_num = int(getattr(pk, "from", 0)) & 0xFFFFFFFF
                t_num = (int(pk.to) & 0xFFFFFFFF) if pk.to else 0xFFFFFFFF
                txt = pk.decoded.payload.decode("utf-8", "ignore").strip() if pk.HasField("decoded") else ""
                if not s_num or not txt:
                    continue
                rx_t = _mm_clamp_ts_v6(pk.rx_time or m.get("ts"))
                pid = int(pk.id or m.get("id") or _pkt_hash_id(s_num, t_num, int(pk.channel or 0), rx_t, txt)) & 0xFFFFFFFF
                candidates.append({
                    "id": pid,
                    "from": f"!{s_num:08x}",
                    "from_num": s_num,
                    "to": "^all" if t_num == 0xFFFFFFFF else f"!{t_num:08x}",
                    "to_num": t_num,
                    "ch": int(pk.channel or 0),
                    "text": txt,
                    "ts": rx_t,
                    "scope": addr,
                    "sender_name": "",
                })
        except Exception:
            pass

    # 2. In-memory _chat_store entries
    with _lock:
        for sk, arr in _chat_store.items():
            for m in arr:
                mc = dict(m)
                mc["scope"] = _mm_canonical_scope_v6(mc.get("scope") or sk)
                mc["ts"] = _mm_clamp_ts_v6(mc.get("ts"))
                candidates.append(mc)

    name_map_v6 = _mm_get_sender_names_v6()
    filtered = []
    seen_ids = set()
    seen_sigs = []  # (from_num, to_num, ch, text, ts)

    for c in candidates:
        s_num = int(c.get("from_num") or 0) & 0xFFFFFFFF
        if s_num and not c.get("sender_name") and s_num in name_map_v6:
            c["sender_name"] = name_map_v6[s_num]
        t_num = int(c.get("to_num") or 0xFFFFFFFF) & 0xFFFFFFFF
        ch = int(c.get("ch") or 0)
        txt = str(c.get("text") or "").strip()
        ts_v = int(c.get("ts") or 0)
        pid = int(c.get("id") or 0) & 0xFFFFFFFF
        if not s_num or not txt or not pid:
            continue

        is_bcast = (t_num == 0xFFFFFFFF)
        if not is_bcast:
            # Direct Messages: strictly require active radio to be sender or recipient!
            if not my_num or (s_num != my_num and t_num != my_num):
                continue
        else:
            # Broadcasts: match active radio scope or shared channels 0..3
            scope_ok = _scope_matches_tokens(c.get("scope", ""), active_toks)
            if not scope_ok and ch not in (0, 1, 2, 3):
                continue

        if pid in seen_ids:
            if c.get("from_web"):
                for prev_f in filtered:
                    if prev_f["id"] == pid:
                        prev_f["from_web"] = True
            continue
        if any(
            p_s == s_num and p_t == t_num and p_c == ch and p_txt == txt and abs(p_ts - ts_v) <= 300
            for (p_s, p_t, p_c, p_txt, p_ts) in seen_sigs
        ):
            continue

        seen_ids.add(pid)
        seen_sigs.append((s_num, t_num, ch, txt, ts_v))
        c_clean = dict(c)
        c_clean["id"] = pid
        c_clean["to"] = "^all" if is_bcast else f"!{t_num:08x}"
        c_clean["to_num"] = t_num
        filtered.append(c_clean)

    filtered.sort(key=lambda x: (int(x["ts"]), int(x["id"])))
    result = filtered[-250:]
    _mm_chat_ram_cache_v6["key"] = cache_sig
    _mm_chat_ram_cache_v6["chats"] = result
    return list(result)

def get_session_meta() -> dict:
    all_ce = _mm_get_radio_cache_v6()
    st = _resolve_active_radio()
    chats = _collect_chats_for_radio(st)
    act_ad = _norm_str(st.get("addr"))
    if act_ad == "SIM":
        act_ad = ""
    cached_ad = act_ad if (act_ad and act_ad in all_ce) else _mm_preferred_cached_addr_v6(all_ce)
    target_ad = act_ad or cached_ad
    has_cached = bool(st.get("connected") or cached_ad)
    return {
        "ok": True,
        "connected": bool(st.get("connected")),
        "active_addr": target_ad,
        "cached_addr": cached_ad,
        "has_cached_radio": has_cached,
        "switcher_cache_key": f"radio_cache#{_mm_clear_gen_by_addr_v6.get(target_ad, 0)}" if has_cached else "",
        "active_node_id": st.get("node_id") or "",
        "active_name": st.get("name") or target_ad,
        "switch_epoch": st.get("switch_epoch", 1),
        "chat_count": len(chats),
        "wifi_safe_single_ble": _WIFI_SAFE_SINGLE_BLE,
        "ble_writes_triggered": _ble_writes_triggered,
        "cfg_schema": "v6",
    }

def _build_virtual_config_stream(want_cfg_id: int, st: dict, already_delivered=None, skip_web_sent: bool = False, start_seq: int = 0):
    from meshtastic.protobuf import mesh_pb2, config_pb2, module_config_pb2, channel_pb2

    st = _resolve_active_radio() if not st.get("iface") else st
    addr = _norm_str(st.get("addr"))
    iface = st.get("iface")
    all_ce = _mm_get_radio_cache_v6()
    ce = all_ce.get(addr, {})

    true_my_num = _mm_node_num_of_entry_v6(iface, ce, st.get("node_num")) or 0x15BD0C0B
    st_full = dict(st)
    st_full["addr"] = addr
    st_full["node_num"] = true_my_num
    st_full["node_id"] = f"!{true_my_num:08x}"

    chats = _collect_chats_for_radio(st_full)
    mod_attr = "module_config" if hasattr(mesh_pb2.FromRadio(), "module_config") else "moduleConfig"

    my_info_fr = None
    metadata_fr = None
    pre_channels = {}
    pre_configs = {}
    pre_modules = {}
    extra_raw_cfg = []
    pre_nodes = {}

    def _ingest_cached_fr(fr_obj):
        nonlocal my_info_fr, metadata_fr
        v = fr_obj.WhichOneof("payload_variant")
        if v == "my_info":
            my_info_fr = fr_obj
        elif v == "metadata":
            metadata_fr = fr_obj
        elif v == "channel":
            idx_c = int(fr_obj.channel.index)
            if 0 <= idx_c <= 7:
                pre_channels[idx_c] = fr_obj
        elif v == "config":
            cv = fr_obj.config.WhichOneof("payload_variant")
            if cv:
                pre_configs[cv] = fr_obj
            elif fr_obj.config.SerializeToString():
                extra_raw_cfg.append(fr_obj)
        elif v in ("module_config", "moduleConfig"):
            mv = getattr(fr_obj, mod_attr).WhichOneof("payload_variant")
            if mv:
                pre_modules[mv] = fr_obj
            elif getattr(fr_obj, mod_attr).SerializeToString():
                extra_raw_cfg.append(fr_obj)
        elif v == "node_info":
            nn = int(fr_obj.node_info.num) & 0xFFFFFFFF
            if nn:
                pre_nodes[nn] = fr_obj

    # 1. Load authentic hardware protobufs from radio-cache.json first
    for ck_name, ck_val in ce.items():
        if ck_name in ("messages", "updated", "complete"):
            continue
        b64_items = (
            [ck_val] if isinstance(ck_val, str)
            else ([v for v in ck_val.values() if isinstance(v, str)] if isinstance(ck_val, dict)
                  else ([v for v in ck_val if isinstance(v, str)] if isinstance(ck_val, list) else []))
        )
        for b64_s in b64_items:
            try:
                fr_c = mesh_pb2.FromRadio()
                fr_c.ParseFromString(_mm_b64.b64decode(b64_s))
                _ingest_cached_fr(fr_c)
            except Exception:
                pass

    # 2. Overlay any fresher live MeshInterface state
    if iface is not None:
        if getattr(iface, "myInfo", None) is not None and getattr(iface.myInfo, "my_node_num", 0):
            f_mi = mesh_pb2.FromRadio()
            f_mi.my_info.CopyFrom(iface.myInfo)
            my_info_fr = f_mi
        if getattr(iface, "metadata", None) is not None and iface.metadata.SerializeToString():
            f_md = mesh_pb2.FromRadio()
            f_md.metadata.CopyFrom(iface.metadata)
            metadata_fr = f_md
        ln_obj = getattr(iface, "localNode", None)
        if ln_obj is not None:
            for idx_pos, ch_p in enumerate(getattr(ln_obj, "channels", None) or []):
                if ch_p.SerializeToString():
                    f_ch = mesh_pb2.FromRadio()
                    f_ch.channel.CopyFrom(ch_p)
                    eff_i = int(f_ch.channel.index) if f_ch.channel.index else idx_pos
                    if 0 <= eff_i <= 7 and (f_ch.channel.role != 0 or eff_i not in pre_channels):
                        f_ch.channel.index = eff_i
                        pre_channels[eff_i] = f_ch
            lc = getattr(ln_obj, "localConfig", None)
            if lc is not None:
                for cf_n in [f.name for f in config_pb2.Config.DESCRIPTOR.oneofs_by_name["payload_variant"].fields]:
                    sub_c = getattr(lc, cf_n, None)
                    if sub_c is not None and sub_c.SerializeToString():
                        fc = mesh_pb2.FromRadio()
                        getattr(fc.config, cf_n).CopyFrom(sub_c)
                        pre_configs[cf_n] = fc
            mc = getattr(ln_obj, "moduleConfig", None)
            if mc is not None:
                for mf_n in [f.name for f in module_config_pb2.ModuleConfig.DESCRIPTOR.oneofs_by_name["payload_variant"].fields]:
                    sub_m = getattr(mc, mf_n, None)
                    if sub_m is not None and sub_m.SerializeToString():
                        fm = mesh_pb2.FromRadio()
                        getattr(getattr(fm, mod_attr), mf_n).CopyFrom(sub_m)
                        pre_modules[mf_n] = fm

    # 3. Guarantee complete required packets so @meshtastic/web Settings never hits undefined sections
    if my_info_fr is None:
        my_info_fr = mesh_pb2.FromRadio()
    my_info_fr.my_info.my_node_num = true_my_num
    if hasattr(my_info_fr.my_info, "min_app_version") and not my_info_fr.my_info.min_app_version:
        my_info_fr.my_info.min_app_version = 30200

    if metadata_fr is None:
        metadata_fr = mesh_pb2.FromRadio()
    if not getattr(metadata_fr.metadata, "firmware_version", ""):
        metadata_fr.metadata.firmware_version = "2.7.26.0"
    for mk, mv in (("device_state_version", 24), ("canShutdown", True), ("hasBluetooth", True), ("hasWifi", True), ("hasPKC", True)):
        if hasattr(metadata_fr.metadata, mk) and not getattr(metadata_fr.metadata, mk):
            try:
                setattr(metadata_fr.metadata, mk, mv)
            except Exception:
                pass

    role_primary = getattr(getattr(channel_pb2.Channel, "Role", channel_pb2.Channel), "PRIMARY", 1)
    role_disabled = getattr(getattr(channel_pb2.Channel, "Role", channel_pb2.Channel), "DISABLED", 0)
    for ch_i in range(8):
        if ch_i not in pre_channels:
            fch = mesh_pb2.FromRadio()
            fch.channel.index = ch_i
            if ch_i == 0:
                fch.channel.role = role_primary
                fch.channel.settings.psk = b"\x01"
            else:
                fch.channel.role = role_disabled
            pre_channels[ch_i] = fch
        elif ch_i == 0 and pre_channels[0].channel.role == 0:
            pre_channels[0].channel.role = role_primary

    all_cfg_fields = [f.name for f in config_pb2.Config.DESCRIPTOR.oneofs_by_name["payload_variant"].fields]
    for cf_name in all_cfg_fields:
        if cf_name not in pre_configs:
            fc = mesh_pb2.FromRadio()
            getattr(fc.config, cf_name).SetInParent()
            pre_configs[cf_name] = fc
        if cf_name == "lora" and pre_configs["lora"].config.lora.region == 0:
            pre_configs["lora"].config.lora.use_preset = True
            pre_configs["lora"].config.lora.region = 1

    all_mod_fields = [f.name for f in module_config_pb2.ModuleConfig.DESCRIPTOR.oneofs_by_name["payload_variant"].fields]
    for mf_name in all_mod_fields:
        if mf_name not in pre_modules:
            fm = mesh_pb2.FromRadio()
            getattr(getattr(fm, mod_attr), mf_name).SetInParent()
            pre_modules[mf_name] = fm

    # Supplement any chat authors not yet in pre_nodes
    for c in chats:
        for p_num in (c["from_num"], c["to_num"]):
            if p_num and p_num != 0xFFFFFFFF and p_num not in pre_nodes:
                f_ni = mesh_pb2.FromRadio()
                f_ni.node_info.num = p_num
                fh = f"{p_num:08x}"
                f_ni.node_info.user.id = f"!{fh}"
                f_ni.node_info.user.long_name = c.get("sender_name") or f"Node !{fh[-4:]}"
                f_ni.node_info.user.short_name = fh[-4:].upper()
                pre_nodes[p_num] = f_ni

    own_fr = pre_nodes.get(true_my_num)
    if own_fr is None:
        own_fr = mesh_pb2.FromRadio()
        own_fr.node_info.num = true_my_num
        pre_nodes[true_my_num] = own_fr
    own_hex = f"{true_my_num:08x}"
    if not own_fr.node_info.user.id:
        own_fr.node_info.user.id = f"!{own_hex}"
    if not own_fr.node_info.user.long_name:
        own_fr.node_info.user.long_name = (st.get("name") or "").strip() or f"Node {own_hex[-4:]}"
    if not own_fr.node_info.user.short_name:
        own_fr.node_info.user.short_name = own_hex[-4:].upper()

    w_id_norm = int(want_cfg_id) & 0xFFFFFFFF
    is_kmp_stage1 = (w_id_norm == 69420)
    is_kmp_stage2 = (w_id_norm == 69421)
    already_set = set(already_delivered or ())

    seq_id = int(start_seq or 0)
    final_bytes = []
    def _emit_fr(fr_msg):
        nonlocal seq_id
        seq_id += 1
        fr_msg.id = seq_id
        final_bytes.append(fr_msg.SerializeToString())

    _emit_fr(my_info_fr)
    if not is_kmp_stage2:
        _emit_fr(metadata_fr)
    _emit_fr(pre_nodes[true_my_num])

    if not is_kmp_stage2:
        for ch_i in range(8):
            _emit_fr(pre_channels[ch_i])
        for cf_name in all_cfg_fields:
            _emit_fr(pre_configs[cf_name])
        if "sessionkey" not in all_cfg_fields and not extra_raw_cfg:
            seq_id += 1
            fr_sk = mesh_pb2.FromRadio()
            fr_sk.id = seq_id
            final_bytes.append(fr_sk.SerializeToString() + b"\x2a\x02\x4a\x00")
        for mf_name in all_mod_fields:
            _emit_fr(pre_modules[mf_name])
        for extra_fr in extra_raw_cfg:
            _emit_fr(extra_fr)

    if not is_kmp_stage1:
        for n_num, fn_msg in pre_nodes.items():
            if n_num != true_my_num:
                _emit_fr(fn_msg)

    fr_done = mesh_pb2.FromRadio()
    fr_done.config_complete_id = w_id_norm
    _emit_fr(fr_done)

    delivered_ids = set(already_set)
    if not is_kmp_stage1:
        for c in chats:
            cid_num = int(c["id"]) & 0xFFFFFFFF
            if cid_num in delivered_ids:
                continue
            delivered_ids.add(cid_num)
            # If browser OPFS SQLite already persisted outgoing sent messages (or re-handshaking), skip echoing own sent bubbles
            if (skip_web_sent or already_set) and (c.get("from_web") or int(c.get("from_num") or 0) == int(true_my_num)):
                continue
            seq_id += 1
            final_bytes.append(_chat_dict_to_fromradio_bytes(c, true_my_num, seq_id))

    return final_bytes, delivered_ids, true_my_num

def _handle_toradio_bytes(cid: str, raw_body: bytes, has_opfs: bool = False):
    # Only wake BLE GATT fast-polling when transmitting a real LoRa MeshPacket (never on 30s HTTP heartbeats!)
    if raw_body:
        try:
            from meshtastic.protobuf import mesh_pb2 as _mpb_chk
            tr_chk = _mpb_chk.ToRadio()
            tr_chk.ParseFromString(raw_body)
            if tr_chk.HasField("packet"):
                st = _resolve_active_radio()
                iface = st.get("iface")
                if iface is not None:
                    if hasattr(iface, "_fast_until"):
                        iface._fast_until = time.time() + 15.0
                    if hasattr(iface, "_wake_rx"):
                        iface._wake_rx.set()
        except Exception:
            pass
    return _orig_handle_toradio_bytes_v6(cid, raw_body, has_opfs=has_opfs)

def _on_iface_fromradio(iface, raw_bytes: bytes):
    ad = getattr(iface, "_addr", None)
    if ad:
        with _lock:
            _ifaces_by_addr[_norm_str(ad)] = iface
    try:
        from meshtastic.protobuf import mesh_pb2, portnums_pb2, storeforward_pb2
        fr_sf = mesh_pb2.FromRadio()
        fr_sf.ParseFromString(raw_bytes)
        if fr_sf.WhichOneof("payload_variant") == "packet" and fr_sf.packet.HasField("decoded"):
            if fr_sf.packet.decoded.portnum == portnums_pb2.PortNum.STORE_FORWARD_APP:
                sf_obj = storeforward_pb2.StoreAndForward()
                sf_obj.ParseFromString(fr_sf.packet.decoded.payload)
                if sf_obj.HasField("text") and sf_obj.text:
                    syn_fr = mesh_pb2.FromRadio()
                    syn_fr.CopyFrom(fr_sf)
                    bcast_rr = int(getattr(storeforward_pb2.StoreAndForward.RequestResponse, "ROUTER_TEXT_BROADCAST", 8))
                    if int(getattr(sf_obj, "rr", 0) or 0) == bcast_rr:
                        syn_fr.packet.to = 0xFFFFFFFF
                    syn_fr.packet.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
                    syn_fr.packet.decoded.payload = bytes(sf_obj.text)
                    raw_bytes = syn_fr.SerializeToString()
    except Exception:
        pass
    with _lock:
        before_lens = {cid: len(c.get("q", [])) for cid, c in _clients.items()}
    res = _orig_on_iface_fromradio_v6(iface, raw_bytes)
    try:
        from meshtastic.protobuf import mesh_pb2, portnums_pb2
        fr = mesh_pb2.FromRadio()
        fr.ParseFromString(raw_bytes)
        if fr.WhichOneof("payload_variant") == "packet" and fr.packet.HasField("decoded"):
            pnum = fr.packet.decoded.portnum
            if pnum in (portnums_pb2.PortNum.ADMIN_APP, portnums_pb2.PortNum.ROUTING_APP):
                st = _resolve_active_radio()
                if st.get("iface") is iface:
                    with _lock:
                        for cid, c in _clients.items():
                            q = c.setdefault("q", [])
                            if len(q) == before_lens.get(cid, 0):
                                c["seq"] = int(c.get("seq", 500)) + 1
                                fr_copy = mesh_pb2.FromRadio()
                                fr_copy.CopyFrom(fr)
                                fr_copy.id = c["seq"]
                                q.append(fr_copy.SerializeToString())
    except Exception:
        pass
    return res


def install():
    global _installed
    if _installed:
        return
    _installed = True
    _load_hub_chat_store()
    _hook_meshtastic_interfaces()

    orig_print = builtins.print
    def _hook_chat_print(*args, **kwargs):
        orig_print(*args, **kwargs)
        try:
            msg = " ".join(str(a) for a in args) if args else ""
            if "Insufficient Authentication" in msg or "Encryption is insufficient" in msg or "AuthenticationFailure" in msg:
                m_mac = _RE_WARN_MAC.search(msg)
                if m_mac:
                    import ble_pin_pair
                    ble_pin_pair.mark_auth_failed(m_mac.group(1))
                    print(f"[PAIR] Marked {m_mac.group(1).upper()} for fresh BLE PIN re-pairing (stale bond detected).", flush=True)
            if False and "[CHAT-LOG]" in msg:
                m = _RE_LOG_CHAT.search(msg)
                if m:
                    _append_chat_entry(_norm_str(m.group(3)), {
                        "from": m.group(4).lower(),
                        "to": "^all" if "dm" not in m.group(2).lower() else "^all",
                        "ch": int(m.group(1)),
                        "text": m.group(5).strip(),
                        "ts": time.time(),
                        "radio": _norm_str(m.group(3)),
                    }, save_disk=True)
        except Exception:
            pass
    builtins.print = _hook_chat_print

    import http.server, socketserver
    socketserver.TCPServer.allow_reuse_address = True
    socketserver.TCPServer.request_queue_size = 256
    http.server.HTTPServer.request_queue_size = 256
    orig_srv_init = http.server.ThreadingHTTPServer.__init__
    def _hooked_srv_init(self, server_address, RequestHandlerClass, bind_and_activate=True):
        self.request_queue_size = 256
        wrap_http_handler(RequestHandlerClass)
        return orig_srv_init(self, server_address, RequestHandlerClass, bind_and_activate)
    http.server.ThreadingHTTPServer.__init__ = _hooked_srv_init