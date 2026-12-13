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
_chat_store = {}              # SCOPE_KEY -> list[dict]

_last_active_key = ""
_switch_epoch = 1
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
    is_out_flag = bool(raw_it.get("from_web") or raw_it.get("outgoing"))
    if not s_num or s_num == 0xFFFFFFFF:
        if not (is_out_flag and (raw_it.get("radioAddr") or raw_it.get("radio") or inferred_scope)):
            return None
        s_num = None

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
        pkt_id = int(raw_id) & 0xFFFFFFFF if raw_id else _pkt_hash_id(s_num or 0, t_num, ch, ts_sec, txt)
    except Exception:
        pkt_id = _pkt_hash_id(s_num or 0, t_num, ch, ts_sec, txt)
    if pkt_id == 0:
        pkt_id = _pkt_hash_id(s_num or 0, t_num, ch, ts_sec, txt)

    scope = _norm_str(
        raw_it.get("radio") or raw_it.get("on") or raw_it.get("local_radio")
        or raw_it.get("radio_addr") or raw_it.get("device") or inferred_scope or "GLOBAL"
    )
    sender_name = str(raw_it.get("sender_name") or raw_it.get("from_name") or raw_it.get("fromName") or raw_it.get("shortName") or raw_it.get("name") or "").strip()

    snr_v = raw_it.get("snr", raw_it.get("rx_snr", raw_it.get("rxSnr")))
    try:
        snr_val = round(float(snr_v), 2) if snr_v is not None and snr_v != "" else None
    except Exception:
        snr_val = None
    rssi_v = raw_it.get("rssi", raw_it.get("rx_rssi", raw_it.get("rxRssi")))
    try:
        rssi_val = int(round(float(rssi_v))) if rssi_v is not None and rssi_v != "" and int(float(rssi_v)) != 0 else None
    except Exception:
        rssi_val = None
    hops_v = raw_it.get("hopsAway", raw_it.get("hops_away"))
    try:
        hops_val = int(hops_v) if hops_v is not None and hops_v != "" else None
    except Exception:
        hops_val = None
    raw_reply = raw_it.get("reply_id", raw_it.get("replyId"))
    if raw_reply is None:
        raw_reply = dec.get("reply_id", dec.get("replyId"))
    try:
        reply_val = int(raw_reply) & 0xFFFFFFFF if raw_reply else 0
    except Exception:
        reply_val = 0

    out_d = {
        "id": pkt_id,
        "from": f"!{s_num:08x}" if s_num else None,
        "from_num": s_num,
        "to": "^all" if t_num == 0xFFFFFFFF else f"!{t_num:08x}",
        "to_num": t_num,
        "ch": ch,
        "text": txt,
        "ts": ts_sec,
        "scope": scope,
        "sender_name": sender_name,
        "from_web": bool(raw_it.get("from_web") or raw_it.get("outgoing")),
        "delivery": raw_it.get("delivery"),
        "snr": snr_val,
        "rssi": rssi_val,
        "hopsAway": hops_val,
        "_ord": idx_order,
    }
    r_addr = _norm_str(
        raw_it.get("radioAddr") or raw_it.get("radio_addr") or raw_it.get("radio")
        or raw_it.get("on") or raw_it.get("local_radio") or raw_it.get("device") or ""
    )
    if r_addr and r_addr not in ("GLOBAL", "ALL", "SIM") and not r_addr.startswith("!"):
        out_d["radioAddr"] = r_addr
    raw_rid = str(raw_it.get("radioId") or raw_it.get("radio_id") or "").strip()
    rid_num = _node_id_to_num(raw_rid)
    if rid_num and rid_num != 0xFFFFFFFF:
        out_d["radioId"] = f"!{rid_num:08x}"
    if reply_val > 0:
        out_d["reply_id"] = reply_val
    return out_d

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
                    k_norm = _norm_str(k)
                    rows = []
                    for m in arr[-300:]:
                        item = {ck: cv for ck, cv in m.items() if ck != "_ord"}
                        if not item.get("radioAddr") and k_norm and k_norm not in ("GLOBAL", "ALL", "SIM") and not k_norm.startswith("!"):
                            item["radioAddr"] = k_norm
                        if not item.get("radioId") and k_norm.startswith("!"):
                            kn_num = _node_id_to_num(k_norm)
                            if kn_num and kn_num != 0xFFFFFFFF:
                                item["radioId"] = f"!{kn_num:08x}"
                        rows.append(item)
                    snap[k] = rows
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
            with open(_HUB_CHAT_PATH, "r", encoding="utf-8") as f:
                d = json.load(f)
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
        if (ra and ra in toks) or (rn and rn in toks) or (rl and rl in toks) or (not addr and not nid and r.get("active")):
            if addr and ra and ra != addr:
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
    main_mod = sys.modules.get("mesh_talker") or sys.modules.get("__main__")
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
        for _dead_k in [
            _k for _k, _v in list(_ifaces_by_addr.items())
            if _v is None or getattr(_v, "_closing", False) or getattr(_v, "_aborted_by_user", False)
        ]:
            _ifaces_by_addr.pop(_dead_k, None)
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
            with open(mn_path, "r", encoding="utf-8") as f:
                mn = json.load(f)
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
            with open(lg_path, "r", encoding="utf-8") as f:
                lg = json.load(f)
            if lg.get("nodeNum"):
                active_nid = f"!{int(lg['nodeNum']) & 0xFFFFFFFF:08x}"
        except Exception:
            pass

    raw_traces = {}
    if os.path.exists(mt_path):
        try:
            with open(mt_path, "r", encoding="utf-8") as f:
                td = json.load(f)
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
    }


def _enforce_single_ble_before_connect(target_addr: str):
    """Wi-Fi Coexistence Guard: park any OTHER open BLE GATT session before opening a new BLE MAC."""
    if not _WIFI_SAFE_SINGLE_BLE or not _is_ble_mac(target_addr):
        return
    target_up = _norm_str(target_addr)
    main_mod = sys.modules.get("mesh_talker") or sys.modules.get("__main__")
    to_close = []

    with _lock:
        for k, iface in list(_ifaces_by_addr.items()):
            if _is_ble_mac(k) and k != target_up:
                to_close.append((k, iface))

    if main_mod is not None:
        mt_lock = getattr(main_mod, "lock", None)
        for dk in ("sessions", "radios", "interfaces", "connections"):
            d = getattr(main_mod, dk, None)
            if isinstance(d, dict):
                if mt_lock is not None:
                    with mt_lock:
                        items_snap = list(d.items())
                else:
                    items_snap = list(d.items())
                for k, v in items_snap:
                    ku = _norm_str(k)
                    if _is_ble_mac(ku) and ku != target_up and all(ku != x[0] for x in to_close):
                        ifc = v if hasattr(v, "close") else (v.get("iface") or v.get("interface") if isinstance(v, dict) else None)
                        to_close.append((ku, ifc))

    if not to_close:
        return

    safe_close_fn = getattr(main_mod, "safe_close_iface", None) if main_mod is not None else None
    for old_mac, old_iface in to_close:
        print(f"[WIFI-SAFE] Parking previous BLE GATT link {old_mac} before connecting {target_up} (protects 2.4 GHz Wi-Fi)...", flush=True)
        disconnected_native = False
        if main_mod is not None:
            for fn_name in ("disconnect_radio", "_disconnect_radio", "close_radio", "_close_session", "disconnect_device"):
                fn = getattr(main_mod, fn_name, None)
                if callable(fn):
                    try:
                        res = fn(old_mac)
                        disconnected_native = bool(res) if res is not None else True
                        break
                    except Exception:
                        pass
        if not disconnected_native and old_iface is not None:
            try:
                if callable(safe_close_fn):
                    safe_close_fn(old_iface)
                else:
                    old_iface.close()
            except Exception:
                pass
        with _lock:
            _ifaces_by_addr.pop(old_mac, None)

    time.sleep(0.85)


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
        mi = getattr(interface, "myInfo", None) if interface is not None else None
        my_n = int(mi.my_node_num) & 0xFFFFFFFF if (mi is not None and getattr(mi, "my_node_num", 0)) else None
        i_addr = _norm_str(getattr(interface, "_addr", "") or "")
        if not i_addr and interface is not None:
            with _lock:
                for k, v in _ifaces_by_addr.items():
                    if v is interface:
                        i_addr = k
                        break
        pkt_in = dict(packet)
        if i_addr and i_addr not in ("GLOBAL", "ALL", "SIM"):
            pkt_in["radioAddr"] = i_addr
        if my_n:
            pkt_in["radioId"] = f"!{my_n:08x}"
        _append_chat_entry(i_addr or scope, pkt_in, save_disk=True)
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

    iface_addr = _norm_str(getattr(iface, "_addr", "")) if iface is not None else ""
    if not iface_addr:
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
                hs = int(getattr(fr.packet, "hop_start", 0) or 0)
                hl = int(getattr(fr.packet, "hop_limit", 0) or 0)
                h_away = (hs - hl) if (hs > 0 and hs >= hl) else None
                snr_pkt = round(float(fr.packet.rx_snr), 2) if getattr(fr.packet, "rx_snr", 0) else None
                rssi_pkt = int(fr.packet.rx_rssi) if getattr(fr.packet, "rx_rssi", 0) else None
                rid_pkt = int(getattr(fr.packet.decoded, "reply_id", 0) or 0) & 0xFFFFFFFF
                mi_if = getattr(iface, "myInfo", None) if iface is not None else None
                r_id_str = f"!{int(mi_if.my_node_num) & 0xFFFFFFFF:08x}" if (mi_if is not None and getattr(mi_if, "my_node_num", 0)) else ""
                saved = _append_chat_entry(iface_addr or scope, {
                    "id": fr.packet.id,
                    "from_num": s_num,
                    "to_num": fr.packet.to or 0xFFFFFFFF,
                    "ch": fr.packet.channel,
                    "text": txt,
                    "ts": fr.packet.rx_time or time.time(),
                    "radio": iface_addr or scope,
                    "radioAddr": iface_addr or "",
                    "radioId": r_id_str,
                    "snr": snr_pkt,
                    "rssi": rssi_pkt,
                    "hopsAway": h_away,
                    "reply_id": rid_pkt,
                }, save_disk=True)
                if saved:
                    saved_chat_id = int(saved["id"]) & 0xFFFFFFFF
        except Exception:
            pass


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
                    norm_a = _norm_str(addr_val) if addr_val else ""
                    if norm_a:
                        with _lock:
                            _ifaces_by_addr[norm_a] = self
                    try:
                        return o_init(self, *args, **kwargs)
                    except BaseException:
                        if norm_a:
                            with _lock:
                                if _ifaces_by_addr.get(norm_a) is self:
                                    _ifaces_by_addr.pop(norm_a, None)
                        raise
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
    orig_post = getattr(cls, "do_POST", None)
    orig_opts = getattr(cls, "do_OPTIONS", None)

    _MAX_HUB_BODY = 262144

    def _cors(h):
        h.send_header("X-Content-Type-Options", "nosniff")
        h.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")

    def _hub_is_cross_site(h):
        return str(h.headers.get("Sec-Fetch-Site") or "").strip().lower() == "cross-site"

    def _hub_is_disallowed_ctype(h):
        ctype = str(h.headers.get("Content-Type") or "").strip().lower()
        return bool(ctype) and ctype.startswith(("text/plain", "application/x-www-form-urlencoded", "multipart/form-data"))

    def _hub_send_err(h, code, msg_bytes):
        h.close_connection = True
        h.send_response(code)
        h.send_header("Content-Type", "application/json; charset=utf-8")
        h.send_header("Content-Length", str(len(msg_bytes)))
        _cors(h)
        h.end_headers()
        h.wfile.write(msg_bytes)

    def do_OPTIONS(self):
        p = urllib.parse.urlsplit(self.path).path
        if p.startswith("/api/"):
            self.send_response(204)
            _cors(self)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        return orig_opts(self) if orig_opts else None

    def do_GET(self):
        if _hub_is_cross_site(self):
            return _hub_send_err(self, 403, b'{"ok":false,"error":"Cross-site request blocked"}')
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
        if p in ("/api/v1/chats", "/api/chats"):
            st = _resolve_active_radio()
            chats = _build_normalized_chats_v6(st)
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

    def do_POST(self):
        if _hub_is_cross_site(self):
            return _hub_send_err(self, 403, b'{"ok":false,"error":"Cross-site request blocked"}')
        if _hub_is_disallowed_ctype(self):
            return _hub_send_err(self, 415, b'{"ok":false,"error":"JSON Content-Type required"}')
        p = urllib.parse.urlsplit(self.path).path
        def _safe_cl():
            raw_cl = self.headers.get("Content-Length")
            try:
                v = int(raw_cl or 0)
            except (ValueError, TypeError):
                return -1
            return v
        def _read_bounded_body():
            ln = _safe_cl()
            if ln < 0:
                _hub_send_err(self, 400, b'{"ok":false,"error":"Invalid Content-Length"}')
                return None
            if ln > _MAX_HUB_BODY:
                _hub_send_err(self, 413, b'{"ok":false,"error":"Payload too large"}')
                return None
            return self.rfile.read(ln) if ln > 0 else b""
        def _send_bad_json():
            out = b'{"ok":false,"error":"Invalid JSON"}'
            self.send_response(400)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(out)))
            _cors(self)
            self.end_headers()
            self.wfile.write(out)
        if p == "/api/apply-update":
            raw_b = _read_bounded_body()
            if raw_b is None:
                return
            try:
                req = json.loads(raw_b.decode("utf-8")) if raw_b else {}
            except Exception:
                return _send_bad_json()
            if not isinstance(req, dict):
                return _send_bad_json()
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
        if p in ("/api/pair", "/api/pair/start", "/api/pair/cancel"):
            raw_b = _read_bounded_body()
            if raw_b is None:
                return
            try:
                req = json.loads(raw_b.decode("utf-8")) if raw_b else {}
            except Exception:
                return _send_bad_json()
            if not isinstance(req, dict):
                return _send_bad_json()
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
        if p == "/api/disconnect":
            _last_connect_attempt["addr"] = ""
            _last_connect_attempt["ts"] = 0.0
        if p in ("/api/connect", "/api/switch"):
            raw_b = _read_bounded_body()
            if raw_b is None:
                return
            _orig_rf = self.rfile
            try:
                req = json.loads(raw_b.decode("utf-8")) if raw_b else {}
            except Exception:
                req = {}
            target_addr = str(req.get("address") or req.get("addr") or req.get("id") or "").strip() if isinstance(req, dict) else ""
            mt_mod = sys.modules.get("mesh_talker") or sys.modules.get("__main__")
            if target_addr and (target_addr.lower().startswith("tcp:") or target_addr.lower().startswith("/dev/tcp/")):
                validator = getattr(mt_mod, "_validate_tcp_target", None) if mt_mod is not None else None
                if callable(validator):
                    ok_tcp, err_tcp = validator(target_addr)
                    if not ok_tcp:
                        out_err = json.dumps({"ok": False, "error": err_tcp or "Unsafe TCP target"}).encode("utf-8")
                        return _hub_send_err(self, 400, out_err)
            if target_addr and _is_ble_mac(target_addr):
                t_up = _norm_str(target_addr)
                now_c = time.time()
                still_busy = bool(
                    mt_mod is None
                    or (
                        getattr(mt_mod, "mode", None) != "disconnected"
                        and (
                            t_up in (getattr(mt_mod, "sessions", None) or {})
                            or (getattr(mt_mod, "syncing", None) or {}).get("addr") == t_up
                            or getattr(mt_mod, "manual_request_addr", None) == t_up
                        )
                    )
                )
                # Deduplicate rapid double-clicks on Connect within 3.5s only while target is queued/syncing/connected
                if still_busy and _last_connect_attempt["addr"] == t_up and (now_c - _last_connect_attempt["ts"]) < 3.5 and not req.get("skip_pin_intercept"):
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
            raw_b = _read_bounded_body()
            if raw_b is None:
                return
            _orig_rf = self.rfile
            try:
                req = json.loads(raw_b.decode("utf-8")) if raw_b else {}
            except Exception:
                req = {}
            drop_addr = _norm_str(req.get("address") or "") if isinstance(req, dict) and req.get("address") else ""
            self.rfile = io.BytesIO(raw_b)
            try:
                res = orig_post(self) if orig_post else None
            finally:
                self.rfile = _orig_rf
            with _lock:
                if drop_addr:
                    _ifaces_by_addr.pop(drop_addr, None)
                    if _norm_str(_status_hint.get("active_addr")) == drop_addr or not _ifaces_by_addr:
                        _status_hint["connected"] = False
                        _status_hint["active_addr"] = None
                else:
                    _ifaces_by_addr.clear()
                    _status_hint["connected"] = False
                    _status_hint["active_addr"] = None
                    _status_hint["active_node_id"] = ""
                    _status_hint["active_name"] = ""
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
        if any(ep in p_cur for ep in ("/api/v1/session", "/api/v1/connectedness")):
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
    cls.do_POST = do_POST
    cls._meshweb_hub_v5 = True
    return cls

_installed = False


# === MESHMAPS_HUB_V6 ===
import base64 as _mm_b64

_mm_sender_cache_v6 = {"ts": 0.0, "sig": None, "names": {}, "meta": {}}

def _mm_get_node_meta_v6() -> dict:
    now = time.time()
    mt_mod = sys.modules.get("mesh_talker") or sys.modules.get("__main__")
    cache_obj = getattr(mt_mod, "CACHE", None) if mt_mod else None
    sess_map = getattr(mt_mod, "sessions", None) if mt_mod else None
    cache_node_count = 0
    if cache_obj is not None and hasattr(cache_obj, "data"):
        try:
            with cache_obj._lock:
                cache_node_count = sum(len((v or {}).get("nodes") or {}) for v in cache_obj.data.values())
        except Exception:
            cache_node_count = 0
    rc_sig = (_mm_rc_mtime_cache_v6.get("mtime"), cache_node_count, len(sess_map) if isinstance(sess_map, dict) else 0)
    if (now - _mm_sender_cache_v6["ts"]) < 10.0 and _mm_sender_cache_v6.get("sig") == rc_sig and _mm_sender_cache_v6["meta"]:
        return _mm_sender_cache_v6["meta"]
    names = {}
    meta = {}
    def _put(num_v, name="", short="", snr=None, hops=None):
        if not num_v:
            return
        num_i = int(num_v) & 0xFFFFFFFF
        cur = meta.setdefault(num_i, {})
        if name:
            cur["name"] = str(name).strip()
            names[num_i] = cur["name"]
        if short:
            cur["short"] = str(short).strip()
        if snr is not None:
            cur["snr"] = snr
        if hops is not None:
            cur["hopsAway"] = hops
    try:
        mn_p = os.path.join(_DATA_DIR, "mesh-nodes.json")
        if os.path.exists(mn_p):
            with open(mn_p, "r", encoding="utf-8") as f:
                mn_raw = json.load(f)
            arr = mn_raw.get("nodes") if isinstance(mn_raw, dict) else mn_raw
            for it in (arr or []):
                if isinstance(it, dict) and it.get("num"):
                    _put(
                        it["num"],
                        name=it.get("name") or it.get("shortName") or "",
                        short=it.get("shortName") or "",
                        snr=it.get("snr"),
                        hops=it.get("hopsAway"),
                    )
    except Exception:
        pass
    try:
        from meshtastic.protobuf import mesh_pb2 as _mpb_nm
        rc_p = os.path.join(_DATA_DIR, "radio-cache.json")
        rc_entries = []
        if os.path.exists(rc_p):
            with open(rc_p, "r", encoding="utf-8") as f:
                rc_raw = json.load(f)
            if isinstance(rc_raw, dict):
                rc_entries.extend(v for v in rc_raw.values() if isinstance(v, dict))
        if cache_obj is not None and hasattr(cache_obj, "data"):
            try:
                with cache_obj._lock:
                    rc_entries.extend(dict(v) for v in cache_obj.data.values() if isinstance(v, dict))
            except Exception:
                pass
        for r_ent in rc_entries:
            for n_k, b64_v in (r_ent.get("nodes") or {}).items():
                try:
                    fr_n = _mpb_nm.FromRadio()
                    fr_n.ParseFromString(_mm_b64.b64decode(b64_v))
                    ni = fr_n.node_info
                    num_v = int(ni.num or n_k) & 0xFFFFFFFF
                    nm = (ni.user.long_name or ni.user.short_name or "").strip()
                    sh = (ni.user.short_name or "").strip()
                    snr_v = round(float(ni.snr), 2) if ni.snr else None
                    hops_v = int(ni.hops_away) if ni.HasField("hops_away") else None
                    _put(num_v, name=nm, short=sh, snr=snr_v, hops=hops_v)
                except Exception:
                    pass
    except Exception:
        pass
    if isinstance(sess_map, dict):
        try:
            for s_val in list(sess_map.values()):
                ifc = s_val.get("iface") if isinstance(s_val, dict) else None
                nbn = getattr(ifc, "nodesByNum", None) if ifc is not None else None
                if isinstance(nbn, dict):
                    for n_k, n_d in list(nbn.items()):
                        if not isinstance(n_d, dict):
                            continue
                        u = n_d.get("user") or {}
                        nm = (u.get("longName") or u.get("shortName") or "").strip()
                        sh = (u.get("shortName") or "").strip()
                        _put(n_d.get("num") or n_k, name=nm, short=sh, snr=n_d.get("snr"), hops=n_d.get("hopsAway"))
        except Exception:
            pass
    try:
        lg_p = os.path.join(_DATA_DIR, "local-gps.json")
        if os.path.exists(lg_p):
            with open(lg_p, "r", encoding="utf-8") as f:
                lg = json.load(f)
            if lg.get("nodeNum"):
                _put(lg["nodeNum"], name=lg.get("name") or lg.get("shortName") or "", short=lg.get("shortName") or "")
    except Exception:
        pass
    _mm_sender_cache_v6["ts"] = now
    _mm_sender_cache_v6["sig"] = rc_sig
    _mm_sender_cache_v6["names"] = names
    _mm_sender_cache_v6["meta"] = meta
    return meta

def _mm_get_sender_names_v6() -> dict:
    _mm_get_node_meta_v6()
    return _mm_sender_cache_v6["names"]

_orig_resolve_active_radio_v6 = _resolve_active_radio
_orig_on_iface_fromradio_v6 = _on_iface_fromradio
_orig_get_session_meta_v6 = get_session_meta

_mm_chat_gen_v6 = 1
_mm_chat_ram_cache_v6 = {"key": None, "chats": []}
_mm_last_selected_addr_v6 = ""
_mm_seen_cached_addrs_v6 = set()
_mm_clear_gen_by_addr_v6 = {}
_mm_rc_mtime_cache_v6 = {"mtime": -1.0, "data": {}}
_mm_sf_lock_v6 = threading.Lock()
_mm_sf_state_v6 = {"servers": {}, "by_radio": {}}

_SF_RR_FALLBACK = {
    1: "ROUTER_ERROR",
    2: "ROUTER_HEARTBEAT",
    3: "ROUTER_PING",
    4: "ROUTER_PONG",
    5: "ROUTER_BUSY",
    6: "ROUTER_HISTORY",
    7: "ROUTER_STATS",
    8: "ROUTER_TEXT_DIRECT",
    9: "ROUTER_TEXT_BROADCAST",
}

def _note_sf_packet_v6(addr: str, mp, sf_obj):
    if mp is None or sf_obj is None:
        return
    try:
        now_i = int(time.time())
        ad = _norm_str(addr) or "GLOBAL"
        sender_num = int(getattr(mp, "from", 0) or 0) & 0xFFFFFFFF
        rr_val = int(getattr(sf_obj, "rr", 0) or 0)
        if rr_val <= 0:
            return
        rr_name = _SF_RR_FALLBACK.get(rr_val, f"RR_{rr_val}")
        has_fn = getattr(sf_obj, "HasField", None)
        def _has(fld):
            if not callable(has_fn):
                return False
            try:
                return bool(has_fn(fld))
            except Exception:
                return False
        hist_cnt = None
        if _has("history"):
            h_obj = getattr(sf_obj, "history", None)
            if h_obj is not None:
                hist_cnt = int(getattr(h_obj, "history_messages", getattr(h_obj, "max_messages", 0)) or 0)
        stats_dict = None
        if _has("stats"):
            s_obj = getattr(sf_obj, "stats", None)
            if s_obj is not None:
                stats_dict = {
                    "messagesTotal": int(getattr(s_obj, "messages_total", 0) or 0),
                    "messagesSaved": int(getattr(s_obj, "messages_saved", 0) or 0),
                    "messagesMax": int(getattr(s_obj, "messages_max", 0) or 0),
                    "upTime": int(getattr(s_obj, "up_time", 0) or 0),
                    "requests": int(getattr(s_obj, "requests", 0) or 0),
                    "requestsHistory": int(getattr(s_obj, "requests_history", 0) or 0),
                }
        has_text = bool(_has("text") and getattr(sf_obj, "text", None))
        is_router_rr = rr_val in (1, 2, 4, 5, 6, 7, 8, 9) or has_text
        if not is_router_rr:
            return
        pkt_id_u32 = int(getattr(mp, "id", 0) or 0) & 0xFFFFFFFF
        with _mm_sf_lock_v6:
            seen_list = _mm_sf_state_v6.setdefault("seen_text_keys", [])
            dup_text_pkt = False
            if has_text and pkt_id_u32:
                tkey = (ad, sender_num, pkt_id_u32)
                if tkey in seen_list:
                    dup_text_pkt = True
                else:
                    seen_list.append(tkey)
                    if len(seen_list) > 256:
                        del seen_list[:-256]
            if sender_num and sender_num != 0xFFFFFFFF:
                srv = _mm_sf_state_v6["servers"].setdefault(sender_num, {
                    "nodeNum": sender_num,
                    "nodeId": f"!{sender_num:08x}",
                    "lastSeen": now_i,
                    "lastRr": rr_name,
                    "busy": False,
                    "error": None,
                    "historyCount": None,
                    "stats": None,
                    "recoveredCount": 0,
                })
                srv["lastSeen"] = now_i
                srv["lastRr"] = rr_name
                if rr_val == 5:
                    srv["busy"] = True
                elif rr_val in (2, 4, 6, 7, 8, 9):
                    srv["busy"] = False
                if rr_val == 1:
                    srv["error"] = "ROUTER_ERROR"
                elif rr_val in (6, 7, 8, 9):
                    srv["error"] = None
                if hist_cnt is not None:
                    srv["historyCount"] = hist_cnt
                if stats_dict is not None:
                    srv["stats"] = stats_dict
                if has_text and not dup_text_pkt:
                    srv["recoveredCount"] = int(srv.get("recoveredCount") or 0) + 1

            rad = _mm_sf_state_v6["by_radio"].setdefault(ad, {
                "available": True,
                "lastReplyTs": now_i,
                "lastRr": rr_name,
                "busy": False,
                "error": None,
                "expectedCount": None,
                "recoveredCount": 0,
                "stats": None,
                "serverNums": [],
            })
            rad["available"] = True
            rad["lastReplyTs"] = now_i
            rad["lastRr"] = rr_name
            if sender_num and sender_num != 0xFFFFFFFF and sender_num not in rad["serverNums"]:
                rad["serverNums"].append(sender_num)
            if rr_val == 5:
                rad["busy"] = True
            elif rr_val in (2, 4, 6, 7, 8, 9):
                rad["busy"] = False
            if rr_val == 1:
                rad["error"] = "ROUTER_ERROR"
            elif rr_val in (6, 7, 8, 9):
                rad["error"] = None
            if hist_cnt is not None:
                rad["expectedCount"] = hist_cnt
            if stats_dict is not None:
                rad["stats"] = stats_dict
            if has_text and not dup_text_pkt:
                rad["recoveredCount"] = int(rad.get("recoveredCount") or 0) + 1
    except Exception:
        pass

def get_sf_status_v6(addr: str = "") -> dict:
    ad = _norm_str(addr)
    with _mm_sf_lock_v6:
        servers = [dict(v) for v in _mm_sf_state_v6["servers"].values()]
        by_rad = {k: dict(v) for k, v in _mm_sf_state_v6["by_radio"].items()}
    servers.sort(key=lambda x: -int(x.get("lastSeen") or 0))
    rad_info = by_rad.get(ad) if ad else None
    return {
        "servers": servers,
        "byRadio": by_rad,
        "radio": rad_info,
        "available": bool(servers or (rad_info and rad_info.get("available")) or any(v.get("available") for v in by_rad.values())),
    }

def reload_chat_caches_v6():
    global _mm_chat_gen_v6
    _load_hub_chat_store()
    with _lock:
        _mm_chat_ram_cache_v6["key"] = None
        _mm_chat_ram_cache_v6["chats"] = []
        _mm_rc_mtime_cache_v6["mtime"] = 0
        _mm_rc_mtime_cache_v6["data"] = {}
        _mm_sender_cache_v6["ts"] = 0.0
        _mm_chat_gen_v6 += 1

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
            st_rc = os.stat(rc_path)
            mt = (st_rc.st_mtime_ns, st_rc.st_size)
            if mt != _mm_rc_mtime_cache_v6["mtime"]:
                with open(rc_path, "r", encoding="utf-8") as rf:
                    loaded = json.load(rf)
                if isinstance(loaded, dict):
                    _mm_rc_mtime_cache_v6["data"] = {str(k).strip().upper(): v for k, v in loaded.items() if isinstance(v, dict)}
                    _mm_rc_mtime_cache_v6["mtime"] = mt
            out.update(_mm_rc_mtime_cache_v6["data"])
        except Exception:
            pass

    mt_mod = sys.modules.get("mesh_talker") or sys.modules.get("__main__")
    cache_obj = getattr(mt_mod, "CACHE", None) if mt_mod else None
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
    main_mod = sys.modules.get("mesh_talker") or sys.modules.get("__main__")
    if main_mod is not None:
        pref_mod = _norm_str(getattr(main_mod, "preferred_addr", None))
        if pref_mod and pref_mod in all_ce:
            return pref_mod
    st_path = os.path.join(_DATA_DIR, "radio-state.json")
    if os.path.exists(st_path):
        try:
            with open(st_path, "r", encoding="utf-8") as sf:
                sd = json.load(sf)
            pref = _norm_str((sd or {}).get("preferred"))
            if pref and pref in all_ce:
                return pref
        except Exception:
            pass
    if _mm_last_selected_addr_v6 and _mm_last_selected_addr_v6 in all_ce:
        return _mm_last_selected_addr_v6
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

    if not norm.get("radioAddr"):
        if sk and sk not in ("GLOBAL", "ALL", "SIM") and not sk.startswith("!"):
            norm["radioAddr"] = sk
        else:
            raw_ra = _norm_str(raw_entry.get("radioAddr") or raw_entry.get("radio_addr") or scope_key)
            if raw_ra and raw_ra not in ("GLOBAL", "ALL", "SIM") and not raw_ra.startswith("!"):
                norm["radioAddr"] = raw_ra
    if not norm.get("radioId"):
        raw_ri = str(raw_entry.get("radioId") or raw_entry.get("radio_id") or "").strip()
        ri_num = _node_id_to_num(raw_ri) if raw_ri else None
        if not ri_num and str(scope_key or "").strip().startswith("!"):
            ri_num = _node_id_to_num(scope_key)
        if not ri_num and norm.get("radioAddr"):
            ce_ra = _mm_get_radio_cache_v6().get(norm["radioAddr"], {})
            ri_num = _mm_node_num_of_entry_v6(None, ce_ra, None)
        if ri_num and ri_num != 0xFFFFFFFF:
            norm["radioId"] = f"!{ri_num:08x}"

    with _lock:
        # Check across canonical scope for exact ID or content+window match (prevents multi-path duplicates!)
        arr = _chat_store.setdefault(sk, [])
        for prev in arr[-150:]:
            if prev.get("id") == norm["id"]:
                if not prev.get("reply_id") and norm.get("reply_id"):
                    prev["reply_id"] = norm["reply_id"]
                    _mm_chat_gen_v6 += 1
                if not prev.get("radioAddr") and norm.get("radioAddr"):
                    prev["radioAddr"] = norm["radioAddr"]
                if not prev.get("radioId") and norm.get("radioId"):
                    prev["radioId"] = norm["radioId"]
                return prev
            if (
                prev.get("from_num") == norm["from_num"]
                and prev.get("to_num") == norm["to_num"]
                and prev.get("ch") == norm["ch"]
                and prev.get("text") == norm["text"]
                and abs(int(prev.get("ts", 0)) - int(norm["ts"])) <= 300
            ):
                if not prev.get("reply_id") and norm.get("reply_id"):
                    prev["reply_id"] = norm["reply_id"]
                    _mm_chat_gen_v6 += 1
                if not prev.get("radioAddr") and norm.get("radioAddr"):
                    prev["radioAddr"] = norm["radioAddr"]
                if not prev.get("radioId") and norm.get("radioId"):
                    prev["radioId"] = norm["radioId"]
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
        main_mod = sys.modules.get("mesh_talker") or sys.modules.get("__main__")
        if main_mod is not None:
            if getattr(main_mod, "mode", None) == "disconnected":
                st["connected"] = False
                st["iface"] = None
                if not getattr(main_mod, "active_addr", None):
                    st["addr"] = ""
                    st["node_num"] = None
                    st["node_id"] = ""
                    st["name"] = ""
            else:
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
                elif act_addr and not st.get("addr"):
                    st["addr"] = _norm_str(act_addr)

        if (not st.get("addr") or st.get("addr") == "SIM") and _status_hint.get("active_addr"):
            if main_mod is None or getattr(main_mod, "mode", None) != "disconnected" or getattr(main_mod, "active_addr", None):
                st["addr"] = _norm_str(_status_hint["active_addr"])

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
        if not st.get("name") and cur_ad:
            st["name"] = cur_ad
    except Exception as e:
        print(f"[WEB-HUB] resolve warning: {e}", flush=True)
    return st

def _mm_resolve_cached_my_num_v6(st: dict, all_ce: dict = None):
    if all_ce is None:
        all_ce = _mm_get_radio_cache_v6()
    addr = _norm_str(st.get("addr"))
    ce = all_ce.get(addr, {}) if addr else {}
    fb = st.get("node_num") or st.get("my_num")
    if not fb:
        fb = _node_id_to_num(st.get("node_id") or st.get("my_id"))
    my_num = _mm_node_num_of_entry_v6(st.get("iface"), ce, fb)
    if not my_num and addr:
        for r in (_status_hint.get("radios") or []):
            if not isinstance(r, dict):
                continue
            ra = _norm_str(r.get("address") or r.get("addr") or r.get("id"))
            if ra == addr:
                rn = _node_id_to_num(r.get("node_id") or r.get("my_node_id") or r.get("id_hex") or r.get("node_num"))
                if rn and rn != 0xFFFFFFFF:
                    return rn
    if not my_num and addr:
        with _lock:
            for sk, arr in _chat_store.items():
                if _norm_str(sk) != addr and not any(_norm_str(m.get("radioAddr")) == addr for m in arr):
                    continue
                for m in reversed(arr):
                    if _norm_str(m.get("radioAddr") or sk) == addr and m.get("radioId"):
                        rn = _node_id_to_num(m.get("radioId"))
                        if rn and rn != 0xFFFFFFFF:
                            return rn
    return my_num

def _extract_radio_configs_v6(all_ce: dict, node_meta: dict):
    from meshtastic.protobuf import mesh_pb2
    mt_mod = sys.modules.get("mesh_talker") or sys.modules.get("__main__")
    live_ifaces = {}
    live_names = {}
    sess_map = getattr(mt_mod, "sessions", None) if mt_mod else None
    if isinstance(sess_map, dict):
        try:
            mt_lock = getattr(mt_mod, "lock", None)
            if mt_lock is not None:
                with mt_lock:
                    sess_items = list(sess_map.items())
            else:
                sess_items = list(sess_map.items())
            for sk, sv in sess_items:
                sk_u = _norm_str(sk)
                if not sk_u or not isinstance(sv, dict):
                    continue
                ifc = sv.get("iface")
                if ifc is not None and not getattr(ifc, "_closing", False):
                    live_ifaces[sk_u] = ifc
                nm = str(((sv.get("info") or {}).get("name")) or "").strip()
                if nm:
                    live_names[sk_u] = nm
        except Exception:
            pass
    with _lock:
        for ik, iv in list(_ifaces_by_addr.items()):
            ik_u = _norm_str(ik)
            if ik_u and ik_u not in live_ifaces and iv is not None and not getattr(iv, "_closing", False):
                live_ifaces[ik_u] = iv
        raw_cfg_snap = { _norm_str(k): dict(v) for k, v in _raw_cfg_by_addr.items() if isinstance(v, dict) }
    for r_hint in (_status_hint.get("radios") or []):
        if isinstance(r_hint, dict):
            ra = _norm_str(r_hint.get("address") or r_hint.get("addr") or r_hint.get("id"))
            rn = str(r_hint.get("name") or r_hint.get("label") or "").strip()
            if ra and rn and ra not in live_names:
                live_names[ra] = rn
    known_names = {}
    try:
        kn_path = os.path.join(_DATA_DIR, "known-nodes.json")
        if os.path.exists(kn_path):
            with open(kn_path, "r", encoding="utf-8") as kf:
                kn_list = json.load(kf)
            if isinstance(kn_list, list):
                for ki in kn_list:
                    if isinstance(ki, dict) and ki.get("address"):
                        ka = _norm_str(ki["address"])
                        knm = str(ki.get("name") or "").strip()
                        if ka and knm and knm != ka and knm != "Meshtastic BLE":
                            known_names[ka] = knm
    except Exception:
        pass

    all_addrs = set(all_ce.keys()) | set(live_ifaces.keys()) | set(raw_cfg_snap.keys())
    ch_maps = {}
    lora_maps = {}
    radio_meta = {}

    for rad in sorted(all_addrs):
        if not rad:
            continue
        ce = all_ce.get(rad) or {}
        ifc = live_ifaces.get(rad)
        r_num = _mm_node_num_of_entry_v6(ifc, ce, None)
        if not r_num:
            for r_hint in (_status_hint.get("radios") or []):
                if isinstance(r_hint, dict) and _norm_str(r_hint.get("address") or r_hint.get("addr") or r_hint.get("id")) == rad:
                    r_num = _node_id_to_num(r_hint.get("node_id") or r_hint.get("my_node_id") or r_hint.get("id_hex") or r_hint.get("node_num"))
                    if r_num:
                        break
        r_id = f"!{r_num:08x}" if r_num else ""
        nm_meta = ((node_meta.get(r_num) or {}).get("name") or (node_meta.get(r_num) or {}).get("short") or "") if r_num else ""
        r_name = live_names.get(rad) or known_names.get(rad) or nm_meta or rad
        radio_meta[rad] = {"addr": rad, "num": r_num, "id": r_id, "name": r_name}

        chs = {}
        ln = getattr(ifc, "localNode", None) if ifc is not None else None
        if ln is not None and getattr(ln, "channels", None):
            for idx_pos, ch_p in enumerate(ln.channels):
                try:
                    c_idx = int(getattr(ch_p, "index", idx_pos) or idx_pos)
                    if 0 <= c_idx <= 7:
                        st_p = getattr(ch_p, "settings", None)
                        c_role = int(getattr(ch_p, "role", 0) or 0)
                        c_name = str(getattr(st_p, "name", "") or "").strip() if st_p is not None else ""
                        c_psk = bytes(getattr(st_p, "psk", b"") or b"") if st_p is not None else b""
                        chs[c_idx] = (c_role, c_name, c_psk)
                except Exception:
                    pass
        if not chs and isinstance(ce.get("channels"), dict):
            for b64_ch in ce["channels"].values():
                try:
                    fr_c = mesh_pb2.FromRadio()
                    fr_c.ParseFromString(_mm_b64.b64decode(b64_ch))
                    if fr_c.HasField("channel"):
                        ch_p = fr_c.channel
                        c_idx = int(ch_p.index)
                        if 0 <= c_idx <= 7:
                            chs[c_idx] = (int(ch_p.role), str(ch_p.settings.name or "").strip(), bytes(ch_p.settings.psk or b""))
                except Exception:
                    pass
        if not chs and isinstance((raw_cfg_snap.get(rad) or {}).get("channels"), dict):
            for raw_ch_b in raw_cfg_snap[rad]["channels"].values():
                try:
                    fr_c = mesh_pb2.FromRadio()
                    fr_c.ParseFromString(raw_ch_b)
                    if fr_c.HasField("channel"):
                        ch_p = fr_c.channel
                        c_idx = int(ch_p.index)
                        if 0 <= c_idx <= 7:
                            chs[c_idx] = (int(ch_p.role), str(ch_p.settings.name or "").strip(), bytes(ch_p.settings.psk or b""))
                except Exception:
                    pass
        if chs:
            ch_maps[rad] = chs

        lora_tup = None
        lc = getattr(ln, "localConfig", None) if ln is not None else None
        if lc is not None and hasattr(lc, "lora"):
            try:
                has_lora = True
                if hasattr(lc, "HasField"):
                    try:
                        has_lora = bool(lc.HasField("lora"))
                    except ValueError:
                        has_lora = True
                if has_lora:
                    lr = lc.lora
                    use_p = bool(getattr(lr, "use_preset", False))
                    tup = (
                        int(getattr(lr, "region", 0) or 0),
                        use_p,
                        int(getattr(lr, "modem_preset", 0) or 0) if use_p else 0,
                        int(getattr(lr, "channel_num", 0) or 0),
                        0 if use_p else int(getattr(lr, "bandwidth", 0) or 0),
                        0 if use_p else int(getattr(lr, "spread_factor", 0) or 0),
                        0 if use_p else int(getattr(lr, "coding_rate", 0) or 0),
                    )
                    if tup != (0, False, 0, 0, 0, 0, 0):
                        lora_tup = tup
            except Exception:
                pass
        if lora_tup is None and isinstance(ce.get("configs"), dict) and ce["configs"].get("lora"):
            try:
                fr_l = mesh_pb2.FromRadio()
                fr_l.ParseFromString(_mm_b64.b64decode(ce["configs"]["lora"]))
                if fr_l.HasField("config") and fr_l.config.HasField("lora"):
                    lr = fr_l.config.lora
                    use_p = bool(getattr(lr, "use_preset", False))
                    lora_tup = (
                        int(getattr(lr, "region", 0) or 0),
                        use_p,
                        int(getattr(lr, "modem_preset", 0) or 0) if use_p else 0,
                        int(getattr(lr, "channel_num", 0) or 0),
                        0 if use_p else int(getattr(lr, "bandwidth", 0) or 0),
                        0 if use_p else int(getattr(lr, "spread_factor", 0) or 0),
                        0 if use_p else int(getattr(lr, "coding_rate", 0) or 0),
                    )
            except Exception:
                pass
        if lora_tup is not None:
            lora_maps[rad] = lora_tup

    return ch_maps, lora_maps, radio_meta, live_ifaces


def _channels_compatible_v6(ch: int, src_ad: str, src_num, act_ad: str, act_num, ch_maps: dict, lora_maps: dict) -> bool:
    if not src_ad or src_ad in ("GLOBAL", "ALL", "SIM"):
        return True
    if act_ad and src_ad == act_ad:
        return True
    if act_num and src_num and int(act_num) == int(src_num):
        return True

    if act_ad in lora_maps and src_ad in lora_maps:
        a_reg, a_up, a_mp, a_cn, a_bw, a_sf, a_cr = lora_maps[act_ad]
        s_reg, s_up, s_mp, s_cn, s_bw, s_sf, s_cr = lora_maps[src_ad]
        if a_reg and s_reg and a_reg != s_reg:
            return False
        if a_up != s_up:
            return False
        if a_up and a_mp != s_mp:
            return False
        if (not a_up) and (a_bw, a_sf, a_cr) != (s_bw, s_sf, s_cr):
            return False
        if a_cn and s_cn and a_cn != s_cn:
            return False

    a_chs = ch_maps.get(act_ad) or {}
    s_chs = ch_maps.get(src_ad) or {}
    a_info = a_chs.get(ch)
    s_info = s_chs.get(ch)

    if a_chs and s_chs:
        if a_info is None or s_info is None:
            return False
        a_role, a_name, a_psk = a_info
        s_role, s_name, s_psk = s_info
        if a_role == 0 or s_role == 0:
            return False
        if a_psk != s_psk:
            return False
        if ch == 0 and a_psk in (b"\x01", b"") and a_name in ("", "LongFast") and s_name in ("", "LongFast"):
            return True
        return a_name == s_name

    if ch != 0:
        return False
    if (a_chs and a_info is None) or (s_chs and s_info is None):
        return False
    for info in (a_info, s_info):
        if info is not None:
            role_i, name_i, psk_i = info
            if role_i == 0 or psk_i not in (b"\x01", b"") or name_i not in ("", "LongFast"):
                return False
    return True


def _collect_chats_for_radio(st: dict):
    """Smart cross-radio RAM chat collector with channel-compatibility combining, DM isolation, and RF dedup merge."""
    all_ce = _mm_get_radio_cache_v6()
    addr = _norm_str(st.get("addr"))
    my_num = _mm_resolve_cached_my_num_v6(st, all_ce)
    my_id_str = f"!{my_num:08x}" if my_num else str(st.get("node_id") or st.get("my_id") or "").strip().lower()

    node_meta_v6 = _mm_get_node_meta_v6()
    ch_maps, lora_maps, radio_meta, live_ifaces = _extract_radio_configs_v6(all_ce, node_meta_v6)

    all_ce_sig = tuple(
        (
            rk,
            int((rv or {}).get("updated") or 0),
            len((rv or {}).get("messages") or ()),
            int((((rv or {}).get("messages") or ())[-1] or {}).get("id") or 0) if (rv or {}).get("messages") else 0,
            len((rv or {}).get("channels") or ()),
        )
        for rk, rv in sorted(all_ce.items())
    )
    ch_sig = tuple((rk, tuple(sorted(cv.items()))) for rk, cv in sorted(ch_maps.items()))
    lora_sig = tuple(sorted(lora_maps.items()))
    cache_sig = (addr, my_num, my_id_str, _mm_chat_gen_v6, all_ce_sig, ch_sig, lora_sig)
    if _mm_chat_ram_cache_v6["key"] == cache_sig:
        return list(_mm_chat_ram_cache_v6["chats"])

    active_toks = _active_radio_tokens({
        "addr": addr,
        "node_num": my_num,
        "node_id": my_id_str or st.get("node_id"),
        "name": st.get("name"),
    })

    # Map nodeNum -> radioAddr so _chat_store entries with only radioId still resolve cleanly
    num_to_addr = {}
    for rad_k, r_inf in radio_meta.items():
        if r_inf.get("num"):
            num_to_addr[int(r_inf["num"]) & 0xFFFFFFFF] = rad_k

    # Order radio-cache entries so active radio comes first (winning radioAddr/RF stats on overlap)
    ce_keys_ordered = []
    if addr and addr in all_ce:
        ce_keys_ordered.append(addr)
    for rk in sorted(all_ce.keys()):
        if rk != addr:
            ce_keys_ordered.append(rk)

    candidates = []

    # 1. Real protobuf messages cached across ALL live/cached radios in radio-cache.json / CACHE.data
    try:
        from meshtastic.protobuf import mesh_pb2
        for r_ad in ce_keys_ordered:
            r_ce = all_ce.get(r_ad) or {}
            if not r_ce.get("messages"):
                continue
            r_meta = radio_meta.get(r_ad) or {}
            r_num = r_meta.get("num")
            r_id_s = r_meta.get("id") or (f"!{r_num:08x}" if r_num else "")
            r_name = r_meta.get("name") or r_ad
            for m in (r_ce.get("messages") or []):
                if not isinstance(m, dict) or not m.get("b64"):
                    continue
                try:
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
                    hs = int(getattr(pk, "hop_start", 0) or 0)
                    hl = int(getattr(pk, "hop_limit", 0) or 0)
                    h_away = (hs - hl) if (hs > 0 and hs >= hl) else None
                    snr_pkt = round(float(pk.rx_snr), 2) if getattr(pk, "rx_snr", 0) else None
                    rssi_pkt = int(pk.rx_rssi) if getattr(pk, "rx_rssi", 0) else None
                    rid_pkt = int(getattr(pk.decoded, "reply_id", 0) or 0) & 0xFFFFFFFF if pk.HasField("decoded") else 0
                    cand_entry = {
                        "id": pid,
                        "from": f"!{s_num:08x}",
                        "from_num": s_num,
                        "to": "^all" if t_num == 0xFFFFFFFF else f"!{t_num:08x}",
                        "to_num": t_num,
                        "ch": int(pk.channel or 0),
                        "text": txt,
                        "ts": rx_t,
                        "scope": r_ad,
                        "radioAddr": r_ad,
                        "radioId": r_id_s,
                        "radioName": r_name,
                        "sender_name": "",
                        "snr": snr_pkt,
                        "rssi": rssi_pkt,
                        "hopsAway": h_away,
                    }
                    if rid_pkt > 0:
                        cand_entry["reply_id"] = rid_pkt
                    candidates.append(cand_entry)
                except Exception:
                    pass
    except Exception:
        pass

    # 2. In-memory _chat_store entries (active radio first so active metadata/outgoing takes precedence)
    chat_store_active = []
    chat_store_other = []
    with _lock:
        for sk, arr in _chat_store.items():
            for m in arr:
                mc = dict(m)
                mc["scope"] = _mm_canonical_scope_v6(mc.get("scope") or sk)
                mc["ts"] = _mm_clamp_ts_v6(mc.get("ts"))
                r_ad_m = _norm_str(mc.get("radioAddr") or "")
                if (not r_ad_m or r_ad_m in ("GLOBAL", "ALL", "SIM")) and mc["scope"] not in ("GLOBAL", "ALL", "SIM") and not mc["scope"].startswith("!"):
                    r_ad_m = mc["scope"]
                    mc["radioAddr"] = r_ad_m
                r_id_num_m = _node_id_to_num(mc.get("radioId"))
                if (not r_ad_m or r_ad_m in ("GLOBAL", "ALL", "SIM")) and r_id_num_m and r_id_num_m in num_to_addr:
                    r_ad_m = num_to_addr[r_id_num_m]
                    mc["radioAddr"] = r_ad_m
                if r_ad_m and not mc.get("radioName"):
                    mc["radioName"] = (radio_meta.get(r_ad_m) or {}).get("name") or r_ad_m
                if r_ad_m and not mc.get("radioId") and (radio_meta.get(r_ad_m) or {}).get("id"):
                    mc["radioId"] = radio_meta[r_ad_m]["id"]
                if (addr and r_ad_m == addr) or (my_num and r_id_num_m == my_num):
                    chat_store_active.append(mc)
                else:
                    chat_store_other.append(mc)
    candidates = chat_store_active + candidates + chat_store_other

    name_map_v6 = _mm_get_sender_names_v6()
    filtered = []
    by_id_idx = {}
    by_sig_list = []  # (from_num, to_num, ch, text, ts, filtered_idx)

    for c in candidates:
        is_out_entry = bool(c.get("from_web") or c.get("outgoing"))
        s_num = int(c.get("from_num") or 0) & 0xFFFFFFFF
        if s_num and not c.get("sender_name") and s_num in name_map_v6:
            c["sender_name"] = name_map_v6[s_num]
        t_num = int(c.get("to_num") or 0xFFFFFFFF) & 0xFFFFFFFF
        ch = int(c.get("ch") or 0)
        txt = str(c.get("text") or "").strip()
        ts_v = int(c.get("ts") or 0)
        pid = int(c.get("id") or 0) & 0xFFFFFFFF
        if (not s_num and not is_out_entry) or not txt or not pid:
            continue

        r_addr_c = _norm_str(c.get("radioAddr"))
        r_id_c = str(c.get("radioId") or "").strip().lower()
        r_id_num_c = _node_id_to_num(r_id_c) if r_id_c else None
        if not r_addr_c and r_id_num_c and r_id_num_c in num_to_addr:
            r_addr_c = num_to_addr[r_id_num_c]
        if not r_addr_c:
            sc_u = _norm_str(c.get("scope"))
            if sc_u and sc_u not in ("GLOBAL", "ALL", "SIM") and not sc_u.startswith("!"):
                r_addr_c = sc_u

        addr_mismatch = bool(addr and addr != "SIM" and r_addr_c and r_addr_c not in ("GLOBAL", "ALL", "SIM") and r_addr_c != addr)
        id_mismatch = bool(my_num and r_id_num_c and r_id_num_c != my_num)
        same_node_diff_transport = bool(my_num and r_id_num_c and r_id_num_c == my_num)
        scope_ok = _scope_matches_tokens(c.get("scope", ""), active_toks)
        c_is_active_radio = (not id_mismatch) and (same_node_diff_transport or (not addr_mismatch and scope_ok))

        is_bcast = (t_num == 0xFFFFFFFF)
        if not is_bcast:
            # Direct Messages: match live or cached local identity (my_num / my_id) without leaking across radios!
            if my_num:
                if is_out_entry and not s_num and not addr_mismatch and scope_ok:
                    pass
                elif s_num != my_num and t_num != my_num:
                    continue
                elif addr_mismatch and s_num != my_num and not same_node_diff_transport:
                    continue
            else:
                if addr_mismatch or not scope_ok or not (addr and (r_addr_c == addr or _norm_str(c.get("scope")) == addr)):
                    continue
        else:
            # Broadcasts: allow active radio's broadcasts + compatible channels from other cached/live radios
            if not c_is_active_radio:
                src_ad_eff = r_addr_c or _norm_str(c.get("scope"))
                if not _channels_compatible_v6(ch, src_ad_eff, r_id_num_c, addr, my_num, ch_maps, lora_maps):
                    continue

        def _deliv_rank(d):
            return {"ack": 4, "mesh_ack": 3, "nak": 2, "sent": 1, "sending": 0}.get(str(d or ""), -1)

        def _merge_dup_into(prev_f: dict):
            prev_r_ad = _norm_str(prev_f.get("radioAddr"))
            prev_r_id = _node_id_to_num(prev_f.get("radioId"))
            prev_is_act = (
                (not (addr and addr != "SIM" and prev_r_ad and prev_r_ad not in ("GLOBAL", "ALL", "SIM") and prev_r_ad != addr))
                and (not (my_num and prev_r_id and prev_r_id != my_num))
                and _scope_matches_tokens(prev_f.get("scope", ""), active_toks)
            )
            if c_is_active_radio:
                if c.get("from_web"):
                    prev_f["from_web"] = True
                if c.get("outgoing"):
                    prev_f["outgoing"] = True
                if _deliv_rank(c.get("delivery")) > _deliv_rank(prev_f.get("delivery")):
                    prev_f["delivery"] = c["delivery"]
                elif c.get("delivery") and not prev_f.get("delivery"):
                    prev_f["delivery"] = c["delivery"]
                if c.get("ackErr") and not prev_f.get("ackErr") and prev_f.get("delivery") == "nak":
                    prev_f["ackErr"] = c["ackErr"]
                if not prev_is_act:
                    if r_addr_c:
                        prev_f["radioAddr"] = r_addr_c
                    if r_id_c:
                        prev_f["radioId"] = r_id_c
                    if c.get("radioName"):
                        prev_f["radioName"] = c["radioName"]
                    if c.get("snr") is not None:
                        prev_f["snr"] = c["snr"]
                    if c.get("rssi") is not None:
                        prev_f["rssi"] = c["rssi"]
                    if c.get("hopsAway") is not None:
                        prev_f["hopsAway"] = c["hopsAway"]
            if not prev_f.get("reply_id") and c.get("reply_id"):
                prev_f["reply_id"] = c["reply_id"]
            if prev_f.get("snr") is None and c.get("snr") is not None:
                prev_f["snr"] = c["snr"]
            if prev_f.get("rssi") is None and c.get("rssi") is not None:
                prev_f["rssi"] = c["rssi"]
            if prev_f.get("hopsAway") is None and c.get("hopsAway") is not None:
                prev_f["hopsAway"] = c["hopsAway"]
            if not prev_f.get("sender_name") and c.get("sender_name"):
                prev_f["sender_name"] = c["sender_name"]
            if not prev_f.get("radioName") and c.get("radioName"):
                prev_f["radioName"] = c["radioName"]

        if pid in by_id_idx:
            _merge_dup_into(filtered[by_id_idx[pid]])
            continue
        matched_sig_idx = None
        for p_s, p_t, p_c, p_txt, p_ts, p_idx in by_sig_list:
            if p_s == s_num and p_t == t_num and p_c == ch and p_txt == txt and abs(p_ts - ts_v) <= 300:
                matched_sig_idx = p_idx
                break
        if matched_sig_idx is not None:
            _merge_dup_into(filtered[matched_sig_idx])
            continue

        c_clean = dict(c)
        c_clean["id"] = pid
        c_clean["to"] = "^all" if is_bcast else f"!{t_num:08x}"
        c_clean["to_num"] = t_num
        if r_addr_c and not c_clean.get("radioAddr"):
            c_clean["radioAddr"] = r_addr_c
        if not c_clean.get("radioName") and r_addr_c:
            c_clean["radioName"] = (radio_meta.get(r_addr_c) or {}).get("name") or r_addr_c
        if not c_clean.get("radioId") and r_addr_c and (radio_meta.get(r_addr_c) or {}).get("id"):
            c_clean["radioId"] = radio_meta[r_addr_c]["id"]
        if not c_is_active_radio:
            c_clean["from_web"] = False
            c_clean["outgoing"] = False
        idx_new = len(filtered)
        by_id_idx[pid] = idx_new
        by_sig_list.append((s_num, t_num, ch, txt, ts_v, idx_new))
        filtered.append(c_clean)

    filtered.sort(key=lambda x: (int(x["ts"]), int(x["id"])))
    result = filtered[-250:]
    _mm_chat_ram_cache_v6["key"] = cache_sig
    _mm_chat_ram_cache_v6["chats"] = result
    return list(result)

def _enrich_chat_entry_v6(m: dict, my_num: int, node_meta: dict, active_addr: str = "") -> dict:
    out = {k: v for k, v in m.items() if k != "_ord"}
    r_addr_out = _norm_str(out.get("radioAddr") or out.get("scope"))
    r_id_num_out = _node_id_to_num(out.get("radioId"))
    act_ad_u = _norm_str(active_addr)
    is_owned_by_active = True
    if my_num and r_id_num_out:
        if r_id_num_out != int(my_num):
            is_owned_by_active = False
    elif act_ad_u and act_ad_u != "SIM" and r_addr_out and r_addr_out not in ("GLOBAL", "ALL", "SIM") and not r_addr_out.startswith("!") and r_addr_out != act_ad_u:
        is_owned_by_active = False

    raw_s = out.get("from_num")
    if not raw_s and is_owned_by_active and (out.get("outgoing") or out.get("from_web")) and my_num:
        raw_s = int(my_num) & 0xFFFFFFFF
    s_num = (int(raw_s) & 0xFFFFFFFF) if raw_s else 0
    t_num = int(out.get("to_num") or 0xFFFFFFFF) & 0xFFFFFFFF
    ch = int(out.get("ch", out.get("channel", 0)) or 0)
    if s_num:
        from_id = str(out.get("from") or f"!{s_num:08x}").lower()
    else:
        from_id = str(out.get("from")).lower() if out.get("from") else None
    is_bcast = (t_num == 0xFFFFFFFF)
    to_id = "^all" if is_bcast else str(out.get("to") or f"!{t_num:08x}").lower()
    outgoing = bool((my_num and s_num == int(my_num)) or (is_owned_by_active and (out.get("outgoing") or out.get("from_web"))))
    peer_id = to_id if outgoing else (from_id or "^all")
    thread_key = f"ch:{ch}" if is_bcast else f"dm:{peer_id}"
    nmeta = (node_meta.get(s_num) or {}) if s_num else {}
    from_name = str(out.get("fromName") or out.get("sender_name") or nmeta.get("name") or from_id or "Local").strip()
    from_short = str(out.get("fromShort") or nmeta.get("short") or ("TX" if outgoing else (from_id[-4:] if from_id else "??"))).strip()
    snr_v = out.get("snr") if out.get("snr") is not None else (None if outgoing else nmeta.get("snr"))
    rssi_v = out.get("rssi")
    if rssi_v is None and not outgoing and isinstance(snr_v, (int, float)):
        rssi_v = int(round(-108.0 + float(snr_v) * 2.5))
    hops_v = out.get("hopsAway") if out.get("hopsAway") is not None else (0 if outgoing else nmeta.get("hopsAway"))
    delivery_v = out.get("delivery") or ("ack" if outgoing else None)
    try:
        rid_v = int(out.get("reply_id") or out.get("replyId") or 0) & 0xFFFFFFFF
    except Exception:
        rid_v = 0

    out.update({
        "from": from_id,
        "from_num": s_num if s_num else None,
        "to": to_id,
        "fromName": from_name,
        "fromShort": from_short,
        "channel": ch,
        "ch": ch,
        "threadKey": thread_key,
        "outgoing": outgoing,
        "from_web": bool(is_owned_by_active and out.get("from_web")),
        "delivery": delivery_v,
        "snr": snr_v,
        "rssi": rssi_v,
        "hopsAway": hops_v,
    })
    if out.get("ackErr"):
        try:
            out["ackErr"] = int(out["ackErr"])
        except Exception:
            out.pop("ackErr", None)
    if rid_v > 0:
        out["reply_id"] = rid_v
        out["replyId"] = rid_v
    else:
        out.pop("reply_id", None)
        out.pop("replyId", None)
    return out

def _build_normalized_chats_v6(st: dict) -> list:
    my_num = _mm_resolve_cached_my_num_v6(st)
    node_meta = _mm_get_node_meta_v6()
    raw_chats = _collect_chats_for_radio(st)
    act_ad = _norm_str((st or {}).get("addr"))
    return [_enrich_chat_entry_v6(m, my_num or 0, node_meta, active_addr=act_ad) for m in raw_chats]

def remove_chat_entry_v6(addr: str, pkt_id: int) -> bool:
    """Remove a prior failed/replaced outgoing message ID from _chat_store before re-sending."""
    global _mm_chat_gen_v6
    target_id = int(pkt_id or 0) & 0xFFFFFFFF
    if not target_id:
        return False
    ad_norm = _norm_str(addr)
    removed = False
    with _lock:
        for sk, arr in list(_chat_store.items()):
            if ad_norm and ad_norm not in ("GLOBAL", "ALL", "SIM"):
                sk_u = _norm_str(sk)
                if sk_u not in (ad_norm, "GLOBAL", "ALL") and not any(_norm_str(m.get("radioAddr")) == ad_norm for m in arr):
                    pass
            kept = [m for m in arr if (int(m.get("id") or 0) & 0xFFFFFFFF) != target_id]
            if len(kept) != len(arr):
                _chat_store[sk] = kept
                removed = True
        if removed:
            _mm_chat_gen_v6 += 1
    if removed:
        _save_hub_chat_store()
    return removed

def update_chat_delivery_v6(addr: str, request_id: int, sender_num: int, err_code: int, my_num: int = 0) -> bool:
    """Update broadcast ('ack'/'nak') vs DM ('ack'/'mesh_ack'/'nak') status on ROUTING_APP."""
    global _mm_chat_gen_v6
    req_i = int(request_id or 0) & 0xFFFFFFFF
    if not req_i:
        return False
    src_i = int(sender_num or 0) & 0xFFFFFFFF
    err_i = int(err_code or 0)
    ad_norm = _norm_str(addr)
    changed = False
    with _lock:
        for sk, arr in _chat_store.items():
            for entry in arr:
                if (int(entry.get("id") or 0) & 0xFFFFFFFF) != req_i:
                    continue
                if not (entry.get("outgoing") or entry.get("from_web")):
                    continue
                e_ra = _norm_str(entry.get("radioAddr") or entry.get("scope") or sk)
                if ad_norm and ad_norm not in ("GLOBAL", "ALL", "SIM") and not ad_norm.startswith("!"):
                    if e_ra and e_ra not in ("GLOBAL", "ALL", "SIM") and not e_ra.startswith("!") and e_ra != ad_norm:
                        continue
                t_num = int(entry.get("to_num") or 0xFFFFFFFF) & 0xFFFFFFFF
                cur = str(entry.get("delivery") or "sent")
                new_deliv = cur
                if t_num == 0xFFFFFFFF:
                    if err_i == 0:
                        new_deliv = "ack"
                    elif cur != "ack":
                        new_deliv = "nak"
                else:
                    if err_i == 0:
                        if src_i == t_num:
                            new_deliv = "ack"
                        elif cur != "ack":
                            new_deliv = "mesh_ack"
                    elif cur not in ("ack", "mesh_ack"):
                        new_deliv = "nak"
                if new_deliv != cur or (new_deliv == "nak" and err_i and entry.get("ackErr") != err_i):
                    entry["delivery"] = new_deliv
                    if new_deliv == "nak" and err_i:
                        entry["ackErr"] = err_i
                    elif new_deliv == "ack":
                        entry.pop("ackErr", None)
                    changed = True
        if changed:
            _mm_chat_gen_v6 += 1
    if changed:
        _save_hub_chat_store()
    return changed

def record_api_sent_chat(
    addr: str,
    my_num: int,
    text: str,
    ch_idx: int = 0,
    dest_num: int = 0xFFFFFFFF,
    pkt_id: int = 0,
    sender_name: str = "",
    reply_id: int = 0,
    replace_id: int = 0,
    delivery: str = "sent",
) -> dict:
    """Persist outgoing Tactical Client HTTP chat to _chat_store and mesh-chat-log.json."""
    now_i = int(time.time())
    ad_norm = _norm_str(addr)
    if replace_id and int(replace_id) > 0:
        remove_chat_entry_v6(ad_norm, int(replace_id))
    my_n = (int(my_num) & 0xFFFFFFFF) if my_num else None
    if not my_n:
        with _lock:
            live_ifc = _ifaces_by_addr.get(ad_norm) if ad_norm else None
        my_n = _mm_resolve_cached_my_num_v6({"addr": ad_norm, "iface": live_ifc})
    d_n = int(dest_num or 0xFFFFFFFF) & 0xFFFFFFFF
    ch = max(0, min(7, int(ch_idx or 0)))
    pid = int(pkt_id or 0) & 0xFFFFFFFF
    try:
        rid = int(reply_id or 0) & 0xFFFFFFFF
    except Exception:
        rid = 0
    if pid == 0:
        pid = _pkt_hash_id(my_n or 0, d_n, ch, now_i, text)
    scope_k = ad_norm or (f"!{my_n:08X}" if my_n else "GLOBAL")
    from_hex = f"!{my_n:08x}" if my_n else None
    deliv_init = str(delivery or "sent")
    entry_in = {
        "id": pid,
        "from": from_hex,
        "from_num": my_n,
        "to": "^all" if d_n == 0xFFFFFFFF else f"!{d_n:08x}",
        "to_num": d_n,
        "ch": ch,
        "text": text,
        "ts": now_i,
        "radio": scope_k,
        "radioAddr": ad_norm,
        "radioId": from_hex,
        "sender_name": sender_name,
        "from_web": True,
        "outgoing": True,
        "delivery": deliv_init,
    }
    if rid > 0:
        entry_in["reply_id"] = rid
    saved = _append_chat_entry(scope_k, entry_in, save_disk=True)
    node_meta = _mm_get_node_meta_v6()
    fallback_entry = {
        "id": pid, "from": from_hex, "from_num": my_n, "to_num": d_n, "ch": ch, "text": text, "ts": now_i,
        "radioAddr": ad_norm, "radioId": from_hex,
        "sender_name": sender_name, "from_web": True, "outgoing": True, "delivery": deliv_init,
    }
    if rid > 0:
        fallback_entry["reply_id"] = rid
    return _enrich_chat_entry_v6(saved or fallback_entry, my_n or 0, node_meta)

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
        "cfg_schema": "v6",
    }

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
            pnum_sf = fr_sf.packet.decoded.portnum
            if pnum_sf == portnums_pb2.PortNum.ROUTING_APP and getattr(fr_sf.packet.decoded, "request_id", 0):
                rt_obj = mesh_pb2.Routing()
                rt_obj.ParseFromString(fr_sf.packet.decoded.payload)
                err_r = int(getattr(rt_obj, "error_reason", 0) or 0)
                req_id_r = int(getattr(fr_sf.packet.decoded, "request_id", 0) or 0)
                src_r = int(getattr(fr_sf.packet, "from", 0) or 0)
                update_chat_delivery_v6(ad or _iface_scope_key(iface), req_id_r, src_r, err_r)
            elif pnum_sf == portnums_pb2.PortNum.STORE_FORWARD_APP:
                sf_obj = storeforward_pb2.StoreAndForward()
                sf_obj.ParseFromString(fr_sf.packet.decoded.payload)
                _note_sf_packet_v6(ad or _iface_scope_key(iface), fr_sf.packet, sf_obj)
                if sf_obj.HasField("text") and sf_obj.text:
                    syn_fr = mesh_pb2.FromRadio()
                    syn_fr.CopyFrom(fr_sf)
                    bcast_rr = int(getattr(storeforward_pb2.StoreAndForward.RequestResponse, "ROUTER_TEXT_BROADCAST", 9))
                    if int(getattr(sf_obj, "rr", 0) or 0) == bcast_rr:
                        syn_fr.packet.to = 0xFFFFFFFF
                    syn_fr.packet.decoded.portnum = portnums_pb2.PortNum.TEXT_MESSAGE_APP
                    syn_fr.packet.decoded.payload = bytes(sf_obj.text)
                    raw_bytes = syn_fr.SerializeToString()
    except Exception:
        pass
    return _orig_on_iface_fromradio_v6(iface, raw_bytes)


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