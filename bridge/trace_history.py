import builtins
import glob
import io
import json
import math
import os
import re
import threading
import time
import urllib.parse

_lock = threading.RLock()
_DATA_DIR = os.environ.get("MESHMAPS_DATA_DIR", "/data/ui")
_HIST_PATH = os.path.join(_DATA_DIR, "trace-history.json")
_TRACES_PATH = os.path.join(_DATA_DIR, "mesh-traces.json")
_NODES_PATH = os.path.join(_DATA_DIR, "mesh-nodes.json")

_MAX_TRACES = 2500
_MAX_SWEEPS = 300

_history = {
    "version": 1,
    "traces": [],   # newest last internally; sorted newest-first on API output
    "sweeps": [],   # completed auto-trace sweeps with >= 1 successful trace
}

_single_requests = {}      # dest_id -> req_ts
_last_via_radio = ""       # e.g. "🗿_8b2a" or "🥶_3cf0"
_active_sweep = None       # dict tracking in-progress auto-trace sweep
_last_traces_mtime = 0.0
_tls = threading.local()
_dirty_event = threading.Event()

_RE_AT_START = re.compile(r"\[AUTO-TRACE\]\s+Started sweep\s*(?:\(([^)]*)\))?", re.I)
_RE_AT_PROBE = re.compile(r"\[AUTO-TRACE\]\s+\((\d+)/(\d+)\)\s+Probing\s+(.+?)\s+\((![0-9a-fA-F]+)\)", re.I)
_RE_AT_DONE  = re.compile(r"\[AUTO-TRACE\]\s+(Sweep complete|Completed|Finished|Done|Stopped)", re.I)
_RE_TR_SENT  = re.compile(r"\[TRACEROUTE\]\s+Sent\b.*?via\s+(.+?)\s*->\s*(![0-9a-fA-F]+)", re.I)
_RE_TR_OK    = re.compile(r"\[TRACEROUTE\]\s+Captured traced path\s+\((\d+)\s+hops?\):\s+(.+)$", re.I)

def _haversine_km(lat1, lon1, lat2, lon2):
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = math.radians(lat2 - lat1), math.radians(lon2 - lon1)
    a = math.sin(dp * 0.5) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl * 0.5) ** 2
    return 2.0 * r * math.asin(min(1.0, math.sqrt(a)))

def _norm_ts(val, fallback=None):
    try:
        v = float(val)
        if v > 1e11:
            v /= 1000.0
        if v > 1700000000:
            return round(v, 3)
    except Exception:
        pass
    return round(fallback if fallback is not None else time.time(), 3)

def _load_node_catalog():
    cat = {}
    def _ingest_node(item):
        if not isinstance(item, dict):
            return
        u = item.get("user") or {}
        pos = item.get("position") or {}
        nid = str(item.get("id") or u.get("id") or item.get("node_id") or "").strip()
        if not nid and item.get("num") is not None:
            try:
                nid = f"!{int(item['num']):08x}"
            except Exception:
                pass
        if not nid:
            return
        nid_low = nid.lower()
        short = str(item.get("shortName") or u.get("shortName") or item.get("short") or nid[-4:]).strip()
        long_n = str(item.get("longName") or u.get("longName") or item.get("name") or short).strip()
        lat = item.get("lat", item.get("latitude", pos.get("latitude")))
        lon = item.get("lon", item.get("lng", item.get("longitude", pos.get("longitude"))))
        if lat is None and pos.get("latitudeI") is not None:
            lat = float(pos["latitudeI"]) * 1e-7
        if lon is None and pos.get("longitudeI") is not None:
            lon = float(pos["longitudeI"]) * 1e-7
        try:
            lat_f = float(lat) if lat is not None else None
            lon_f = float(lon) if lon is not None else None
            if lat_f is not None and lon_f is not None and abs(lat_f) < 1e-5 and abs(lon_f) < 1e-5:
                lat_f, lon_f = None, None
        except Exception:
            lat_f, lon_f = None, None

        prev = cat.get(nid_low, {})
        cat[nid_low] = {
            "id": nid,
            "short": short or prev.get("short") or nid[-4:],
            "name": long_n or prev.get("name") or short or nid,
            "lat": lat_f if lat_f is not None else prev.get("lat"),
            "lon": lon_f if lon_f is not None else prev.get("lon"),
            "role": str(item.get("role") or u.get("role") or prev.get("role") or "CLIENT"),
        }

    # 1. Read mesh-nodes.json
    if os.path.exists(_NODES_PATH):
        try:
            with open(_NODES_PATH, "r", encoding="utf-8") as f:
                raw = json.load(f)
            items = raw.get("nodes") if isinstance(raw, dict) else raw
            if isinstance(items, dict):
                items = list(items.values())
            for it in (items or []):
                _ingest_node(it)
        except Exception:
            pass

    # 2. Check cached radio node DBs (including base64 protobuf nodes in radio-cache.json)
    rc_path = os.path.join(_DATA_DIR, "radio-cache.json")
    if os.path.exists(rc_path):
        try:
            import base64 as _b64
            from meshtastic.protobuf import mesh_pb2 as _mpb
            with open(rc_path, "r", encoding="utf-8") as f:
                rc_raw = json.load(f)
            if isinstance(rc_raw, dict):
                for r_entry in rc_raw.values():
                    if not isinstance(r_entry, dict):
                        continue
                    for n_s, b64_s in (r_entry.get("nodes") or {}).items():
                        try:
                            fr = _mpb.FromRadio()
                            fr.ParseFromString(_b64.b64decode(b64_s))
                            ni = fr.node_info
                            num_i = int(ni.num or n_s)
                            nid = ni.user.id or f"!{num_i:08x}"
                            lat_v = ni.position.latitude_i * 1e-7 if ni.position.latitude_i else None
                            lon_v = ni.position.longitude_i * 1e-7 if ni.position.longitude_i else None
                            _ingest_node({
                                "id": nid,
                                "num": num_i,
                                "shortName": ni.user.short_name,
                                "longName": ni.user.long_name,
                                "lat": lat_v,
                                "lon": lon_v,
                            })
                        except Exception:
                            pass
        except Exception:
            pass

    # 3. Apply local-gps.json / client-gps.json fallback for indoor non-GPS active origin radio
    lg_path = os.path.join(_DATA_DIR, "local-gps.json")
    cg_path = os.path.join(_DATA_DIR, "client-gps.json")
    if os.path.exists(lg_path):
        try:
            with open(lg_path, "r", encoding="utf-8") as f:
                lg = json.load(f)
            lnum = lg.get("nodeNum")
            if lnum:
                lid = f"!{int(lnum) & 0xFFFFFFFF:08x}"
                fb_lat, fb_lon = lg.get("lat"), lg.get("lon")
                if (fb_lat is None or fb_lon is None) and os.path.exists(cg_path):
                    with open(cg_path, "r", encoding="utf-8") as cf:
                        cg = json.load(cf)
                    fb_lat, fb_lon = cg.get("lat"), cg.get("lon")
                _ingest_node({
                    "id": lid,
                    "num": int(lnum),
                    "shortName": lg.get("shortName") or lid[-4:],
                    "longName": lg.get("name") or lid,
                    "lat": fb_lat,
                    "lon": fb_lon,
                })
        except Exception:
            pass
    return cat

def _save_history_unlocked():
    if os.environ.get("MESHMAPS_RUNTIME", "docker") == "docker":
        if os.path.exists(os.path.join(_DATA_DIR, ".windows_host_ble")):
            return
        try:
            import meshweb_hub
            if not getattr(meshweb_hub, "_ifaces_by_addr", None) and os.path.exists(_HIST_PATH):
                return
        except Exception:
            pass
    try:
        os.makedirs(_DATA_DIR, exist_ok=True)
        if len(_history["traces"]) > _MAX_TRACES:
            _history["traces"] = _history["traces"][-_MAX_TRACES:]
        if len(_history["sweeps"]) > _MAX_SWEEPS:
            _history["sweeps"] = _history["sweeps"][-_MAX_SWEEPS:]
        tmp = _HIST_PATH + ".tmp"
        _tls.saving = True
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(_history, f)
            os.replace(tmp, _HIST_PATH)
        finally:
            _tls.saving = False
    except Exception:
        pass

def _enrich_path_metrics(path_ids, cat):
    labels = []
    names = []
    coords = []
    gps_pts = []
    for pid in path_ids:
        k = str(pid).strip().lower()
        info = cat.get(k)
        if info:
            labels.append(info["short"])
            names.append(info["name"])
            if info.get("lat") is not None and info.get("lon") is not None:
                coords.append([round(info["lon"], 6), round(info["lat"], 6)])
                gps_pts.append((info["lat"], info["lon"]))
            else:
                coords.append(None)
        else:
            short_fb = str(pid)[-4:]
            labels.append(short_fb)
            names.append(str(pid))
            coords.append(None)
    dist_km = 0.0
    for i in range(len(gps_pts) - 1):
        dist_km += _haversine_km(gps_pts[i][0], gps_pts[i][1], gps_pts[i + 1][0], gps_pts[i + 1][1])
    return labels, names, coords, round(dist_km, 2)

def _compute_sweep_connectedness(sw: dict, traces_by_id: dict, cat: dict) -> dict:
    sw_traces = []
    sw_id = sw.get("id")
    for tid in (sw.get("trace_ids") or []):
        if tid in traces_by_id:
            sw_traces.append(traces_by_id[tid])
    if not sw_traces and sw_id:
        sw_traces = [t for t in traces_by_id.values() if t.get("sweep_id") == sw_id]

    dedup = {}
    origin_id = ""
    for tr in sw_traces:
        p_raw = tr.get("path") or []
        norm_p = [str(x).strip().lower() for x in p_raw if str(x).strip()]
        if len(norm_p) < 2:
            continue
        if not origin_id:
            origin_id = norm_p[0]
        dest = norm_p[-1]
        if dest == origin_id:
            continue
        dedup[dest] = {
            "to": dest,
            "path": norm_p,
            "hops": int(tr.get("hops")) if isinstance(tr.get("hops"), int) else max(0, len(norm_p) - 2),
            "snrs": [float(s) for s in (tr.get("snrs") or []) if isinstance(s, (int, float))],
            "labels": list(tr.get("path_labels") or []),
        }

    n_traced = len(dedup)
    probed_raw = int(sw.get("probed_count") or 0)
    targets_raw = int(sw.get("total_targets") or 0)
    n_probed = max(probed_raw, n_traced)
    n_failed = max(0, n_probed - n_traced)
    n_live = max(targets_raw, n_probed, n_traced)

    proven_edges = set()
    all_snrs = []
    hops_list = []
    relay_downstream = {}
    relay_labels = {}
    total_multihop = 0

    for to, rt in dedup.items():
        p = rt["path"]
        lbls = rt["labels"]
        hops_list.append(rt["hops"])
        all_snrs.extend(rt["snrs"])
        for i in range(len(p) - 1):
            a, b = p[i], p[i + 1]
            if a != b:
                proven_edges.add(tuple(sorted((a, b))))
        if len(p) >= 3:
            total_multihop += 1
            for idx_m, mid in enumerate(p[1:-1], start=1):
                if mid in (origin_id, to):
                    continue
                relay_downstream.setdefault(mid, set()).add(to)
                if mid not in relay_labels and idx_m < len(lbls) and lbls[idx_m]:
                    relay_labels[mid] = lbls[idx_m]

    king_nodes = []
    if total_multihop > 0:
        for mid, dest_set in relay_downstream.items():
            cnt = len(dest_set)
            share_pct = int(round((cnt / float(total_multihop)) * 100.0))
            if cnt >= 2 or (total_multihop <= 3 and cnt >= 1 and share_pct >= 34):
                c_info = cat.get(mid) or {}
                sh = c_info.get("short") or relay_labels.get(mid) or mid[-4:]
                nm = c_info.get("name") or sh
                king_nodes.append({
                    "id": c_info.get("id") or mid,
                    "short": sh,
                    "name": nm,
                    "count": cnt,
                    "share_pct": share_pct,
                })
        king_nodes.sort(key=lambda x: (-x["count"], -x["share_pct"], x["short"]))

    n_edges = len(proven_edges)
    king_count = len(king_nodes)
    avg_snr = round(sum(all_snrs) / len(all_snrs), 1) if all_snrs else None
    mean_hops = round(sum(hops_list) / len(hops_list), 2) if hops_list else 0.0

    if n_traced == 0:
        pillars = {"reachability": 0.0, "link_quality": 0.0, "spof_resilience": 0.0, "hop_efficiency": 0.0, "king_backbone": 0.0}
        score_int = 0
        tier = "Unverified" if n_probed == 0 else "Isolated"
    else:
        conf = max(0.30, min(1.0, n_probed / float(min(8, max(1, n_live)))))
        sweep_rate = n_traced / float(max(1, n_probed))
        mesh_cov = min(1.0, n_traced / float(max(1, n_live)))
        p_reach = round(30.0 * (0.55 * sweep_rate * conf + 0.45 * (mesh_cov ** 0.85)), 1)

        snr_norm = max(0.2, min(1.0, ((avg_snr if avg_snr is not None else -6.5) + 18.0) / 22.0))
        edge_rel = min(1.0, n_edges / float(max(1, n_traced)))
        p_qual = round(20.0 * conf * (0.65 * snr_norm + 0.35 * edge_rel), 1)

        if king_nodes and n_traced >= 2:
            survs = sorted(max(0.0, (n_traced - k["count"]) / float(n_traced)) for k in king_nodes)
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

    return {
        "score": score_int,
        "tier": tier,
        "king_count": king_count,
        "king_nodes": king_nodes,
        "traced_nodes": n_traced,
        "failed_nodes": n_failed,
        "probed_nodes": n_probed,
        "live_nodes": n_live,
        "proven_hops": n_edges,
        "avg_snr": avg_snr,
        "mean_hops": mean_hops,
        "pillars": pillars,
        "radio": sw.get("radio") or "",
    }


def _finalize_active_sweep_unlocked(reason="completed", ended_ts=None):
    global _active_sweep
    if not _active_sweep:
        return
    sw = _active_sweep
    _active_sweep = None
    # Strictly only save completed auto-traces that produced >= 1 successful traceroute
    if not sw.get("trace_ids"):
        return
    end_t = _norm_ts(ended_ts, time.time())
    summary = {
        "id": sw["id"],
        "started_at": sw["started_at"],
        "ended_at": max(sw["started_at"], end_t),
        "duration_sec": max(1, int(round(max(sw["started_at"], end_t) - sw["started_at"]))),
        "mode": sw.get("mode") or "untraced",
        "cutoff": sw.get("cutoff") or "",
        "radio": sw.get("radio") or _last_via_radio or "",
        "probed_count": max(len(sw.get("probed_ids", ())), sw.get("probed_count", 0), len(sw["trace_ids"])),
        "total_targets": sw.get("total_targets") or 0,
        "success_count": len(sw["trace_ids"]),
        "completion_state": reason,
        "trace_ids": list(sw["trace_ids"]),
    }
    try:
        t_lookup = {t.get("id"): t for t in _history["traces"] if isinstance(t, dict) and t.get("id")}
        summary["connectedness"] = _compute_sweep_connectedness(summary, t_lookup, _load_node_catalog())
        summary["score"] = summary["connectedness"]["score"]
        summary["tier"] = summary["connectedness"]["tier"]
    except Exception:
        pass
    # Replace if same id already saved, else append
    existing_idx = next((i for i, x in enumerate(_history["sweeps"]) if x.get("id") == sw["id"]), None)
    if existing_idx is not None:
        _history["sweeps"][existing_idx] = summary
    else:
        _history["sweeps"].append(summary)
    _save_history_unlocked()

def _record_successful_trace_unlocked(path_ids, ts=None, snrs=None, via_radio=None, force_kind=None, cat=None):
    if not isinstance(path_ids, list) or len(path_ids) < 2:
        return None
    clean_path = [str(p).strip() for p in path_ids if str(p).strip()]
    if len(clean_path) < 2:
        return None

    now = time.time()
    t_sec = _norm_ts(ts, now)
    origin_id = clean_path[0]
    dest_id = clean_path[-1]
    hops = max(0, len(clean_path) - 2)

    # Deduplicate / enrich if the exact same trace (dest + path) was just logged within 8 seconds
    for prev in reversed(_history["traces"][-40:]):
        if prev.get("dest") == dest_id and prev.get("path") == clean_path and abs(prev.get("ts", 0) - t_sec) < 8.0:
            if snrs and not prev.get("snrs"):
                prev["snrs"] = snrs
                _save_history_unlocked()
            if via_radio and not prev.get("radio"):
                prev["radio"] = via_radio
                _save_history_unlocked()
            return prev["id"]
        # Also prevent exact historical backfill duplicates
        if prev.get("dest") == dest_id and prev.get("path") == clean_path and abs(prev.get("ts", 0) - t_sec) < 1.5:
            return prev["id"]

    # Determine Single vs Auto-Trace
    req_t = _single_requests.get(dest_id.lower())
    if force_kind in ("single", "auto"):
        kind = force_kind
    elif req_t and abs(now - req_t) <= 80.0:
        kind = "single"
        _single_requests.pop(dest_id.lower(), None)
    elif _active_sweep is not None and (
        dest_id.lower() in _active_sweep["probed_ids"] or (now - _active_sweep["last_activity"]) <= 65.0
    ):
        kind = "auto"
    else:
        kind = "single"

    cat = cat if cat is not None else _load_node_catalog()
    labels, names, coords, dist_km = _enrich_path_metrics(clean_path, cat)
    tr_id = f"tr_{int(t_sec * 1000)}_{dest_id.lstrip('!')[-4:]}_{len(_history['traces']) % 1000}"
    sweep_id = _active_sweep["id"] if (kind == "auto" and _active_sweep is not None) else None

    rec = {
        "id": tr_id,
        "ts": t_sec,
        "kind": kind,
        "sweep_id": sweep_id,
        "radio": via_radio or (_active_sweep.get("radio") if _active_sweep else "") or _last_via_radio or "",
        "origin": origin_id,
        "origin_short": labels[0],
        "origin_name": names[0],
        "dest": dest_id,
        "dest_short": labels[-1],
        "dest_name": names[-1],
        "hops": hops,
        "path": clean_path,
        "path_labels": labels,
        "path_coords": coords,
        "dist_km": dist_km,
        "snrs": list(snrs) if isinstance(snrs, list) else [],
    }
    _history["traces"].append(rec)

    if kind == "auto" and _active_sweep is not None:
        _active_sweep["trace_ids"].append(tr_id)
        _active_sweep["last_activity"] = now
        if via_radio and not _active_sweep.get("radio"):
            _active_sweep["radio"] = via_radio

    _save_history_unlocked()
    return tr_id

def sync_from_traces_file():
    global _last_traces_mtime
    if not os.path.exists(_TRACES_PATH):
        return
    try:
        mt = os.path.getmtime(_TRACES_PATH)
        if mt == _last_traces_mtime:
            return
        _last_traces_mtime = mt
        with open(_TRACES_PATH, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except Exception:
        return

    if not isinstance(raw, dict):
        return
    traces_map = raw.get("traces") if isinstance(raw.get("traces"), dict) else raw
    cat = _load_node_catalog()

    with _lock:
        for k, tr in traces_map.items():
            if not isinstance(tr, dict):
                continue
            status = str(tr.get("status") or "").strip().lower()
            path = tr.get("path") or tr.get("route")
            # STRICT RULE: Only save confirmed 'traced' routes with >= 2 nodes
            if status != "traced" or not isinstance(path, list) or len(path) < 2:
                continue
            ts = tr.get("updated") or tr.get("ts") or tr.get("timestamp") or mt
            snrs = tr.get("snrs") or tr.get("snrTowards") or tr.get("snr_towards") or []
            via = tr.get("via") or tr.get("radio") or ""
            _record_successful_trace_unlocked(path, ts=ts, snrs=snrs, via_radio=via, cat=cat)

def _bootstrap_initial_history():
    loaded_existing = False
    if os.path.exists(_HIST_PATH):
        try:
            with open(_HIST_PATH, "r", encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict):
                with _lock:
                    _history["traces"] = list(d.get("traces") or [])
                    _history["sweeps"] = list(d.get("sweeps") or [])
                loaded_existing = True
        except Exception:
            pass

    # Backfill any confirmed successful traces currently in mesh-traces.json
    sync_from_traces_file()

    # One-time local daemon log backfill on very first boot so prior session hits appear immediately
    if not loaded_existing:
        log_p = os.path.join(_DATA_DIR, "host_ble_daemon.log")
        if os.path.exists(log_p):
            try:
                cat = _load_node_catalog()
                base_day = os.path.getmtime(log_p)
                cur_via = ""
                with open(log_p, "r", encoding="utf-8", errors="ignore") as f:
                    lines = f.readlines()[-2000:]
                with _lock:
                    for ln in lines:
                        ms = _RE_TR_SENT.search(ln)
                        if ms:
                            cur_via = ms.group(1).strip()
                            continue
                        mok = _RE_TR_OK.search(ln)
                        if mok:
                            pts = [x.strip() for x in mok.group(2).split("->") if x.strip()]
                            if len(pts) >= 2:
                                _record_successful_trace_unlocked(pts, ts=base_day, via_radio=cur_via, force_kind="single", cat=cat)
                    _history["traces"].sort(key=lambda x: x.get("ts", 0))
                    _save_history_unlocked()
            except Exception:
                pass

def on_log_line(line: str):
    global _last_via_radio, _active_sweep
    if not line or ("AUTO-TRACE" not in line and "TRACEROUTE" not in line):
        return
    now = time.time()
    with _lock:
        m_start = _RE_AT_START.search(line)
        if m_start:
            if _active_sweep is not None:
                _finalize_active_sweep_unlocked(reason="completed", ended_ts=now)
            meta = m_start.group(1) or ""
            mm = re.search(r"mode=([^,\s)]+)", meta)
            cm = re.search(r"cutoff=([^,\s)]+)", meta)
            _active_sweep = {
                "id": f"sw_{int(now * 1000)}",
                "started_at": round(now, 3),
                "last_activity": now,
                "mode": mm.group(1) if mm else "untraced",
                "cutoff": cm.group(1) if cm else "",
                "radio": _last_via_radio,
                "probed_count": 0,
                "total_targets": 0,
                "probed_ids": set(),
                "trace_ids": [],
            }
            return

        m_probe = _RE_AT_PROBE.search(line)
        if m_probe:
            idx, tot, _, nid = int(m_probe.group(1)), int(m_probe.group(2)), m_probe.group(3), m_probe.group(4)
            if _active_sweep is None:
                _active_sweep = {
                    "id": f"sw_{int(now * 1000)}",
                    "started_at": round(now, 3),
                    "last_activity": now,
                    "mode": "untraced",
                    "cutoff": "",
                    "radio": _last_via_radio,
                    "probed_count": idx,
                    "total_targets": tot,
                    "probed_ids": {nid.lower()},
                    "trace_ids": [],
                }
            else:
                _active_sweep["probed_count"] = max(_active_sweep["probed_count"], idx)
                _active_sweep["total_targets"] = tot
                _active_sweep["probed_ids"].add(nid.lower())
                _active_sweep["last_activity"] = now
            return

        m_sent = _RE_TR_SENT.search(line)
        if m_sent:
            _last_via_radio = m_sent.group(1).strip()
            if _active_sweep is not None:
                _active_sweep["radio"] = _last_via_radio
                _active_sweep["last_activity"] = now
            return

        m_ok = _RE_TR_OK.search(line)
        if m_ok:
            pts = [x.strip() for x in m_ok.group(2).split("->") if x.strip()]
            if len(pts) >= 2:
                _record_successful_trace_unlocked(pts, ts=now, via_radio=_last_via_radio)
            return

        m_done = _RE_AT_DONE.search(line)
        if m_done and _active_sweep is not None:
            word = m_done.group(1).lower()
            reason = "stopped" if "stop" in word else "completed"
            _finalize_active_sweep_unlocked(reason=reason, ended_ts=now)

def build_api_payload():
    sync_from_traces_file()
    cat = _load_node_catalog()
    with _lock:
        traces_out = []
        for t in reversed(_history["traces"]):
            rec = dict(t)
            # Refresh human labels & coordinates dynamically in case new GPS/names arrived later
            labels, names, coords, dist_km = _enrich_path_metrics(rec.get("path") or [], cat)
            if labels:
                rec["path_labels"] = labels
                rec["origin_short"] = labels[0]
                rec["origin_name"] = names[0]
                rec["dest_short"] = labels[-1]
                rec["dest_name"] = names[-1]
                rec["path_coords"] = coords
                if dist_km > 0:
                    rec["dist_km"] = dist_km
            traces_out.append(rec)

        traces_by_id = {t["id"]: t for t in traces_out if t.get("id")}
        sweeps_out = []
        seen_sw_ids = set()
        for sw in reversed(_history["sweeps"]):
            sw_copy = dict(sw)
            if sw_copy.get("id"):
                seen_sw_ids.add(sw_copy["id"])
            conn = _compute_sweep_connectedness(sw_copy, traces_by_id, cat)
            sw_copy["connectedness"] = conn
            sw_copy["score"] = conn["score"]
            sw_copy["tier"] = conn["tier"]
            sweeps_out.append(sw_copy)
        if _active_sweep is not None and _active_sweep.get("trace_ids") and _active_sweep.get("id") not in seen_sw_ids:
            now_s = time.time()
            live_sw = {
                "id": _active_sweep["id"],
                "started_at": _active_sweep["started_at"],
                "ended_at": max(_active_sweep["started_at"], round(now_s, 3)),
                "duration_sec": max(1, int(round(max(0.0, now_s - _active_sweep["started_at"])))),
                "mode": _active_sweep.get("mode") or "untraced",
                "cutoff": _active_sweep.get("cutoff") or "",
                "radio": _active_sweep.get("radio") or _last_via_radio or "",
                "probed_count": max(len(_active_sweep.get("probed_ids", ())), _active_sweep.get("probed_count", 0), len(_active_sweep["trace_ids"])),
                "total_targets": _active_sweep.get("total_targets") or 0,
                "success_count": len(_active_sweep["trace_ids"]),
                "completion_state": "in_progress",
                "trace_ids": list(_active_sweep["trace_ids"]),
            }
            live_conn = _compute_sweep_connectedness(live_sw, traces_by_id, cat)
            live_sw["connectedness"] = live_conn
            live_sw["score"] = live_conn["score"]
            live_sw["tier"] = live_conn["tier"]
            sweeps_out.insert(0, live_sw)
        unique_dests = len({t.get("dest") for t in traces_out if t.get("dest")})
        single_cnt = sum(1 for t in traces_out if t.get("kind") == "single")
        auto_cnt = sum(1 for t in traces_out if t.get("kind") == "auto")
        return {
            "ok": True,
            "stats": {
                "total_successful": len(traces_out),
                "single_traces": single_cnt,
                "auto_trace_hits": auto_cnt,
                "completed_sweeps": len(sweeps_out),
                "unique_nodes": unique_dests,
            },
            "traces": traces_out,
            "sweeps": sweeps_out,
        }

def _watchdog_loop():
    while True:
        _dirty_event.wait(timeout=2.5)
        _dirty_event.clear()
        try:
            sync_from_traces_file()
            with _lock:
                if _active_sweep is not None:
                    idle = time.time() - _active_sweep["last_activity"]
                    done_all = (
                        _active_sweep["total_targets"] > 0
                        and _active_sweep["probed_count"] >= _active_sweep["total_targets"]
                        and idle >= 46.0
                    )
                    if done_all or idle >= 95.0:
                        _finalize_active_sweep_unlocked(reason="completed")
        except Exception:
            pass

def wrap_http_handler(cls):
    if getattr(cls, "_trace_hist_wrapped", False):
        return cls
    orig_get = getattr(cls, "do_GET", None)
    orig_post = getattr(cls, "do_POST", None)

    _MAX_TH_BODY = 262144

    def _th_send_err(h, code, msg_bytes):
        h.close_connection = True
        h.send_response(code)
        h.send_header("Content-Type", "application/json; charset=utf-8")
        h.send_header("Content-Length", str(len(msg_bytes)))
        h.send_header("X-Content-Type-Options", "nosniff")
        h.end_headers()
        h.wfile.write(msg_bytes)

    def do_GET(self):
        if str(self.headers.get("Sec-Fetch-Site") or "").strip().lower() == "cross-site":
            return _th_send_err(self, 403, b'{"ok":false,"error":"Cross-site request blocked"}')
        p = urllib.parse.urlsplit(self.path).path
        if p == "/api/trace-history":
            body = json.dumps(build_api_payload()).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(body)
            return
        return orig_get(self) if orig_get else None

    def do_POST(self):
        if str(self.headers.get("Sec-Fetch-Site") or "").strip().lower() == "cross-site":
            return _th_send_err(self, 403, b'{"ok":false,"error":"Cross-site request blocked"}')
        ctype = str(self.headers.get("Content-Type") or "").strip().lower()
        if bool(ctype) and ctype.startswith(("text/plain", "application/x-www-form-urlencoded", "multipart/form-data")):
            return _th_send_err(self, 415, b'{"ok":false,"error":"JSON Content-Type required"}')
        p = urllib.parse.urlsplit(self.path).path
        if p == "/api/trace-history/clear":
            with _lock:
                _history["traces"].clear()
                _history["sweeps"].clear()
                _save_history_unlocked()
            out = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(out)
            return

        if p in ("/api/traceroute", "/api/autotrace"):
            raw_cl = self.headers.get("Content-Length")
            try:
                ln = int(raw_cl or 0)
            except (ValueError, TypeError):
                ln = -1
            if ln < 0:
                return _th_send_err(self, 400, b'{"ok":false,"error":"Invalid Content-Length"}')
            if ln > _MAX_TH_BODY:
                return _th_send_err(self, 413, b'{"ok":false,"error":"Payload too large"}')
            raw_body = self.rfile.read(ln) if ln > 0 else b""
            orig_rfile = self.rfile
            self.rfile = io.BytesIO(raw_body)
            try:
                try:
                    req = json.loads(raw_body.decode("utf-8")) if raw_body else {}
                    if p == "/api/traceroute" and isinstance(req, dict):
                        dest = str(req.get("dest") or req.get("id") or req.get("nodeId") or req.get("to") or "").strip().lower()
                        if dest:
                            with _lock:
                                _single_requests[dest] = time.time()
                    elif p == "/api/autotrace" and isinstance(req, dict):
                        act = str(req.get("action") or "").lower()
                        if act == "stop" or req.get("stop") is True:
                            with _lock:
                                _finalize_active_sweep_unlocked(reason="stopped")
                except Exception:
                    pass
                return orig_post(self) if orig_post else None
            finally:
                self.rfile = orig_rfile
        return orig_post(self) if orig_post else None

    cls.do_GET = do_GET
    cls.do_POST = do_POST
    cls._trace_hist_wrapped = True
    return cls

_installed = False
_PRE_REPLACE_HOOKS = {}


def register_pre_replace_hook(name, fn):
    if name and callable(fn):
        _PRE_REPLACE_HOOKS[str(name)] = fn


def install():
    global _installed
    if _installed:
        return
    _installed = True
    _bootstrap_initial_history()

    # 1. Non-blocking os.replace signal (never does disk I/O while mesh_talker lock is held)
    if not getattr(os.replace, "_mm_safe_replace", False):
        orig_replace = os.replace
        def _hooked_replace(src_p, dst_p):
            for _hk_fn in list(_PRE_REPLACE_HOOKS.values()):
                if _hk_fn(src_p, dst_p) is False:
                    return None
            res = orig_replace(src_p, dst_p)
            if not getattr(_tls, "saving", False) and str(dst_p).endswith("mesh-traces.json"):
                _dirty_event.set()
            return res
        _hooked_replace._mm_safe_replace = True
        os.replace = _hooked_replace

    # 2. Exception-proof print tee
    orig_print = builtins.print
    def _hooked_print(*args, **kwargs):
        msg = " ".join(str(a) for a in args) if args else ""
        if "/api/trace-history" in msg or "/api/pair-status" in msg or "/api/pin-ui.js" in msg:
            return
        try:
            orig_print(*args, **kwargs)
        except Exception:
            pass
        try:
            if msg:
                on_log_line(msg)
        except Exception:
            pass
    builtins.print = _hooked_print

    # 3. Wrap ThreadingHTTPServer handler class for /api/trace-history
    import http.server
    orig_srv_init = http.server.ThreadingHTTPServer.__init__
    def _hooked_srv_init(self, server_address, RequestHandlerClass, bind_and_activate=True):
        wrap_http_handler(RequestHandlerClass)
        return orig_srv_init(self, server_address, RequestHandlerClass, bind_and_activate)
    http.server.ThreadingHTTPServer.__init__ = _hooked_srv_init

    threading.Thread(target=_watchdog_loop, daemon=True).start()