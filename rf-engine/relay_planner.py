import http.server
import json
import math
import os
import socketserver
import threading
import time
import urllib.parse
import numpy as np

DATA_DIR = os.environ.get("MESHMAPS_RF_DATA_DIR", "/data")
PLANNER_PORT = int(os.environ.get("MESHMAPS_PLANNER_PORT", "8460"))
CACHE_PATH = os.path.join(DATA_DIR, "relay-recommendations.json")

FREQ_MHZ = 906.875
LAMBDA_M = 299.792458 / FREQ_MHZ
REFF_M = 6371000.0 * 4.0 / 3.0
MAST_HEIGHTS_M = [3.0, 6.0, 9.0, 12.0, 15.0, 18.0, 24.0, 30.0]

_rf_mod = None
_tile_lock = threading.RLock()
_calc_lock = threading.Lock()
_last_auto_cache = {"sig": "", "ts": 0.0, "payload": None}


def _load_json(name, default):
    fp = os.path.join(DATA_DIR, name)
    try:
        if os.path.exists(fp):
            with open(fp, "r", encoding="utf-8") as f:
                return json.load(f)
    except Exception:
        pass
    return default


def _haversine_km(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp * 0.5) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl * 0.5) ** 2
    return 6371.0 * 2.0 * math.asin(min(1.0, math.sqrt(a)))


def _point_in_ring(lon, lat, ring):
    inside = False
    n = len(ring)
    if n < 3:
        return False
    j = n - 1
    for i in range(n):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        if ((yi > lat) != (yj > lat)) and (lon < (xj - xi) * (lat - yi) / ((yj - yi) or 1e-12) + xi):
            inside = not inside
        j = i
    return inside


def _sample_deadspot_demand_points(cov_fc, center_lat, center_lon, max_km=20.0):
    pts = []
    if not isinstance(cov_fc, dict):
        return pts
    for feat in (cov_fc.get("features") or []):
        props = feat.get("properties") or {}
        tier = str(props.get("tier") or "").lower()
        if props.get("kind") != "coverage" or tier not in ("deadspot", "fringe"):
            continue
        geom = feat.get("geometry") or {}
        polys = geom.get("coordinates") or []
        if geom.get("type") == "Polygon":
            polys = [polys]
        weight = 1.35 if tier == "deadspot" else 0.65
        for poly in polys:
            if not poly or not poly[0]:
                continue
            ext = poly[0]
            if len(ext) < 4:
                continue
            lons = [c[0] for c in ext]
            lats = [c[1] for c in ext]
            c_lon = sum(lons) / len(lons)
            c_lat = sum(lats) / len(lats)
            if _haversine_km(center_lat, center_lon, c_lat, c_lon) > max_km:
                continue
            span_km = _haversine_km(min(lats), min(lons), max(lats), max(lons))
            if span_km < 0.25:
                continue
            if _point_in_ring(c_lon, c_lat, ext):
                pts.append({"lat": c_lat, "lon": c_lon, "tier": tier, "weight": weight})
            if span_km >= 2.2:
                for gy in np.linspace(min(lats) + 0.004, max(lats) - 0.004, 3):
                    for gx in np.linspace(min(lons) + 0.005, max(lons) - 0.005, 3):
                        if _haversine_km(center_lat, center_lon, float(gy), float(gx)) <= max_km and _point_in_ring(float(gx), float(gy), ext):
                            pts.append({"lat": float(gy), "lon": float(gx), "tier": tier, "weight": weight * 0.7})
    return pts[:48]


def _collect_all_network_evidence():
    now = time.time()
    nodes = {}

    def _upsert_node(nid, lat, lon, short="", name="", role="CLIENT", last_heard=0, is_local=False, snr=None, hops_away=None):
        if not nid or lat is None or lon is None:
            return
        try:
            lat_f, lon_f = float(lat), float(lon)
        except Exception:
            return
        if not (math.isfinite(lat_f) and math.isfinite(lon_f)):
            return
        if abs(lat_f) < 1e-4 and abs(lon_f) < 1e-4:
            return
        key = str(nid).strip().lower()
        if not key.startswith("!") and len(key) == 8 and all(c in "0123456789abcdef" for c in key):
            key = "!" + key
        prev = nodes.get(key, {})
        lh = max(int(last_heard or 0), int(prev.get("last_heard") or 0))
        nodes[key] = {
            "id": prev.get("id") or str(nid).strip(),
            "key": key,
            "lat": lat_f,
            "lon": lon_f,
            "short": (short or prev.get("short") or key[-4:])[:8],
            "name": name or prev.get("name") or short or key,
            "role": str(role or prev.get("role") or "CLIENT").upper(),
            "last_heard": lh,
            "is_live": bool(is_local or prev.get("is_local") or (lh > 0 and (now - lh) <= 14400)),
            "is_local": bool(is_local or prev.get("is_local")),
            "snr": float(snr) if isinstance(snr, (int, float)) else prev.get("snr"),
            "hops_away": int(hops_away) if isinstance(hops_away, (int, float)) else prev.get("hops_away"),
            "trace_ok": prev.get("trace_ok", 0),
            "trace_fail": prev.get("trace_fail", 0),
            "sweeps_seen": prev.get("sweeps_seen", 0),
            "relay_hits": prev.get("relay_hits", 0),
            "min_hops": prev.get("min_hops", 99),
            "avg_trace_snr": prev.get("avg_trace_snr"),
            "is_origin": prev.get("is_origin", False),
        }

    # 1. mesh-nodes.json
    mn_raw = _load_json("mesh-nodes.json", [])
    mn_list = mn_raw.get("nodes") if isinstance(mn_raw, dict) else mn_raw
    if isinstance(mn_list, list):
        for n in mn_list:
            if not isinstance(n, dict):
                continue
            nid = n.get("id") or (f"!{int(n['num']) & 0xFFFFFFFF:08x}" if n.get("num") is not None else "")
            _upsert_node(
                nid, n.get("lat"), n.get("lon"),
                short=n.get("shortName"), name=n.get("name"),
                role=n.get("role"), last_heard=n.get("lastHeard"),
                is_local=bool(n.get("isLocalActive")), snr=n.get("snr"),
                hops_away=n.get("hopsAway"),
            )

    # 2. local-gps.json active origin radio
    lg = _load_json("local-gps.json", {})
    if isinstance(lg, dict) and lg.get("nodeNum") and lg.get("lat") and lg.get("lon"):
        lid = f"!{int(lg['nodeNum']) & 0xFFFFFFFF:08x}"
        _upsert_node(lid, lg.get("lat"), lg.get("lon"), short=lg.get("shortName"), name=lg.get("name"), is_local=True)
        if lid in nodes:
            nodes[lid]["is_origin"] = True

    # 3. All-time Past Traces & Completed Sweeps (trace-history.json)
    th = _load_json("trace-history.json", {})
    hist_traces = th.get("traces") or []
    hist_sweeps = th.get("sweeps") or []
    snr_acc = {}
    sweep_dest_sets = {}

    for tr in hist_traces:
        if not isinstance(tr, dict):
            continue
        path = [str(p).strip().lower() for p in (tr.get("path") or []) if str(p).strip()]
        lbls = tr.get("path_labels") or []
        coords = tr.get("path_coords") or []
        for idx, pid in enumerate(path):
            c = coords[idx] if idx < len(coords) and isinstance(coords[idx], list) and len(coords[idx]) >= 2 else None
            if c:
                _upsert_node(
                    pid, c[1], c[0],
                    short=lbls[idx] if idx < len(lbls) else pid[-4:],
                    name=(tr.get("origin_name") if idx == 0 else (tr.get("dest_name") if idx == len(path) - 1 else "")),
                    last_heard=int(tr.get("ts") or 0),
                )
        if len(path) >= 2:
            orig, dst = path[0], path[-1]
            hops = int(tr.get("hops")) if isinstance(tr.get("hops"), int) else max(0, len(path) - 2)
            if orig in nodes:
                nodes[orig]["is_origin"] = True
            if dst in nodes:
                nodes[dst]["trace_ok"] += 1
                nodes[dst]["min_hops"] = min(nodes[dst]["min_hops"], hops)
                if tr.get("sweep_id"):
                    sweep_dest_sets.setdefault(dst, set()).add(tr["sweep_id"])
            for mid in path[1:-1]:
                if mid in nodes and mid not in (orig, dst):
                    nodes[mid]["relay_hits"] += 1
            for s_val in (tr.get("snrs") or []):
                if isinstance(s_val, (int, float)) and dst in nodes:
                    snr_acc.setdefault(dst, []).append(float(s_val))

    for dst, sw_set in sweep_dest_sets.items():
        if dst in nodes:
            nodes[dst]["sweeps_seen"] = len(sw_set)
    for dst, s_list in snr_acc.items():
        if dst in nodes and s_list:
            nodes[dst]["avg_trace_snr"] = round(sum(s_list) / len(s_list), 1)

    # 4. Current & recent failed/traced probes in mesh-traces.json
    mt = _load_json("mesh-traces.json", {})
    raw_trs = mt.get("traces") if isinstance(mt, dict) and isinstance(mt.get("traces"), dict) else mt
    spof_dependents = {}
    proven_pairs = set()

    if isinstance(raw_trs, dict):
        for tr in raw_trs.values():
            if not isinstance(tr, dict):
                continue
            frm = str(tr.get("from") or "").strip().lower()
            to = str(tr.get("to") or "").strip().lower()
            st = str(tr.get("status") or "").strip().lower()
            if frm in nodes:
                nodes[frm]["is_origin"] = True
            if st == "failed" and to in nodes:
                nodes[to]["trace_fail"] += 1
            elif st == "traced":
                p = [str(x).strip().lower() for x in (tr.get("path") or []) if str(x).strip()]
                if len(p) >= 2:
                    if to in nodes:
                        nodes[to]["trace_ok"] += 1
                        nodes[to]["min_hops"] = min(nodes[to]["min_hops"], max(0, len(p) - 2))
                    for i in range(len(p) - 1):
                        if p[i] != p[i + 1]:
                            proven_pairs.add(tuple(sorted((p[i], p[i + 1]))))
                    if len(p) >= 3:
                        for mid in p[1:-1]:
                            if mid in nodes and mid not in (p[0], to):
                                nodes[mid]["relay_hits"] += 1
                                spof_dependents.setdefault(mid, set()).add(to)

    all_list = list(nodes.values())
    if len(all_list) >= 3:
        med_lat = float(np.median([n["lat"] for n in all_list]))
        med_lon = float(np.median([n["lon"] for n in all_list]))
        local_nodes = [n for n in all_list if _haversine_km(med_lat, med_lon, n["lat"], n["lon"]) <= 32.0]
        if len(local_nodes) >= 2:
            all_list = local_nodes
            med_lat = float(np.median([n["lat"] for n in all_list]))
            med_lon = float(np.median([n["lon"] for n in all_list]))
    elif all_list:
        med_lat = all_list[0]["lat"]
        med_lon = all_list[0]["lon"]
    else:
        med_lat, med_lon = 43.1610, -77.6109

    total_sweeps = max(1, len(hist_sweeps))
    for n in all_list:
        is_router_role = any(r in n["role"] for r in ("ROUTER", "REPEATER"))
        is_king = n["relay_hits"] >= 2 or len(spof_dependents.get(n["key"], ())) >= 2
        n["is_king"] = is_king
        n["spof_load"] = len(spof_dependents.get(n["key"], ()))

        if n["is_local"] or n["is_origin"]:
            n["status_tag"] = "origin"
            n["demand_w"] = 1.0
        elif n["trace_ok"] == 0 and n["trace_fail"] > 0:
            n["status_tag"] = "unreachable"
            n["demand_w"] = 2.6 + min(0.8, 0.25 * n["trace_fail"])
        elif n["trace_ok"] == 0:
            n["status_tag"] = "untraced"
            n["demand_w"] = 1.85 if n["is_live"] else 1.25
        elif n["min_hops"] >= 3 or (n["avg_trace_snr"] is not None and n["avg_trace_snr"] < -9.5):
            n["status_tag"] = "fragile_multihop"
            n["demand_w"] = 2.15
        else:
            sweep_hit_ratio = n["sweeps_seen"] / float(total_sweeps) if hist_sweeps else 1.0
            n["status_tag"] = "proven"
            n["demand_w"] = 1.15 + 0.55 * (1.0 - min(1.0, sweep_hit_ratio))

        n["rx_agl"] = 8.5 if (is_router_role or is_king) else 4.5

    cov_fc = _load_json("mesh-coverage.geojson", {})
    deadspot_pts = _sample_deadspot_demand_points(cov_fc, med_lat, med_lon, max_km=22.0)

    return {
        "nodes": all_list,
        "center_lat": med_lat,
        "center_lon": med_lon,
        "sweeps_analyzed": len(hist_sweeps),
        "traces_analyzed": len(hist_traces),
        "deadspot_pts": deadspot_pts,
        "proven_pairs": proven_pairs,
    }


def _evaluate_candidate_profiles(cand_lat, cand_lon, targets, steps=44):
    rf = _rf_mod
    n_t = len(targets)
    if n_t == 0:
        return None

    t_lats = np.array([t["lat"] for t in targets], dtype=np.float32)
    t_lons = np.array([t["lon"] for t in targets], dtype=np.float32)
    t_agl = np.array([t.get("rx_agl", 4.0) for t in targets], dtype=np.float32)

    lat1_r = math.radians(cand_lat)
    lat2_r = np.radians(t_lats)
    dlat = np.radians(t_lats - cand_lat)
    dlon = np.radians(t_lons - cand_lon)
    a = np.sin(dlat * 0.5) ** 2 + math.cos(lat1_r) * np.cos(lat2_r) * (np.sin(dlon * 0.5) ** 2)
    d_km = 6371.0 * 2.0 * np.arcsin(np.minimum(1.0, np.sqrt(a)))
    d_m = np.maximum(d_km * 1000.0, 30.0).astype(np.float32)

    ts = np.linspace(0.0, 1.0, steps, dtype=np.float32)
    grid_lats = cand_lat + np.outer(t_lats - cand_lat, ts).astype(np.float32)
    grid_lons = cand_lon + np.outer(t_lons - cand_lon, ts).astype(np.float32)

    with _tile_lock:
        dem_grid = rf.sample_dem_bilinear(grid_lats, grid_lons)
        bh_grid, wt_grid, _ = rf.sample_buildings_and_water(grid_lats, grid_lons)

    cand_ground_m = float(dem_grid[0, 0])
    cand_bldg_m = float(bh_grid[0, 0])
    cand_is_water = bool(wt_grid[0, 0] > 0)

    inner = ts[1:-1]
    dsm_mid = dem_grid[:, 1:-1] + bh_grid[:, 1:-1]
    h_rx_vec = dem_grid[:, -1] + np.maximum(bh_grid[:, -1], 0.0) * 0.5 + t_agl
    water_frac = np.mean(wt_grid > 0, axis=1)
    clutter_db = rf.BASE_CLUTTER_DB * (1.0 - 0.85 * water_frac)
    fspl_db = 32.45 + 20.0 * math.log10(FREQ_MHZ) + 20.0 * np.log10(np.maximum(d_km, 0.05))

    d1 = np.outer(d_m, inner)
    d2 = np.outer(d_m, 1.0 - inner)
    curv = (d1 * d2) / (2.0 * REFF_M)
    h_surf = dsm_mid + curv
    f1_rad = np.sqrt((LAMBDA_M * d1 * d2) / np.maximum(d1 + d2, 1.0))

    roof_base = cand_ground_m + (cand_bldg_m * 0.75 if cand_bldg_m >= 4.5 else 0.0)

    by_mast = {}
    for mh in MAST_HEIGHTS_M:
        h_tx = roof_base + mh
        los_line = h_tx * (1.0 - inner)[None, :] + h_rx_vec[:, None] * inner[None, :]
        clr = los_line - h_surf
        min_fresnel_ratio = np.min(clr / np.maximum(f1_rad, 0.1), axis=1)
        min_clr_m = np.min(clr, axis=1)

        ldiff = rf.deygout_2edge_loss(dsm_mid, h_tx, h_rx_vec, d_m, inner)
        est_rssi = rf.DEFAULT_TX_DBM + rf.ANT_GAIN_DB - rf.MISC_LOSS_DB - clutter_db - fspl_db - ldiff

        is_clear = (min_fresnel_ratio >= 0.60) & (ldiff < 2.2) & (est_rssi >= -120.0) & (d_km <= 22.0)
        is_graze = (~is_clear) & (min_clr_m >= -3.5) & (ldiff <= 16.5) & (est_rssi >= -126.0) & (d_km <= 25.0)
        by_mast[mh] = {
            "is_clear": is_clear,
            "is_graze": is_graze,
            "fresnel_pct": np.clip(np.round(min_fresnel_ratio * 100.0), 0, 150).astype(np.int32),
            "rssi": np.round(est_rssi, 1),
            "dist_km": np.round(d_km, 2),
        }

    return {
        "ground_m": round(cand_ground_m, 1),
        "bldg_m": round(cand_bldg_m, 1),
        "is_water": cand_is_water,
        "by_mast": by_mast,
    }


def _score_site_across_masts(cand_lat, cand_lon, ev, prof):
    nodes = ev["nodes"]
    deadspots = ev["deadspot_pts"]
    n_nodes = len(nodes)

    origins_idx = [i for i, n in enumerate(nodes) if n["is_local"] or n["is_origin"]]
    kings_idx = [i for i, n in enumerate(nodes) if n["is_king"]]
    anchors_idx = list(set(origins_idx + kings_idx))

    mast_curve = []
    for mh in MAST_HEIGHTS_M:
        mres = prof["by_mast"][mh]
        n_clear = mres["is_clear"][:n_nodes]
        n_graze = mres["is_graze"][:n_nodes]
        ds_clear = mres["is_clear"][n_nodes:]
        ds_graze = mres["is_graze"][n_nodes:]

        anchor_clear = sum(1 for idx in anchors_idx if n_clear[idx])
        anchor_graze = sum(1 for idx in anchors_idx if n_graze[idx])
        origin_linked = any(n_clear[idx] or n_graze[idx] for idx in origins_idx) if origins_idx else (anchor_clear > 0)
        if anchor_clear >= 2:
            uplink_mult = 1.0
        elif anchor_clear == 1:
            uplink_mult = 0.93
        elif anchor_graze >= 1:
            uplink_mult = 0.72
        else:
            uplink_mult = 0.35

        rescued_unreachable = 0
        fragile_upgraded = 0
        weighted_reach = 0.0
        max_possible_w = sum(n["demand_w"] for n in nodes) or 1.0

        for i, nd in enumerate(nodes):
            if n_clear[i]:
                weighted_reach += nd["demand_w"] * 1.0
                if nd["status_tag"] in ("unreachable", "untraced"):
                    rescued_unreachable += 1
                elif nd["status_tag"] == "fragile_multihop":
                    fragile_upgraded += 1
            elif n_graze[i]:
                weighted_reach += nd["demand_w"] * 0.45
                if nd["status_tag"] == "unreachable":
                    rescued_unreachable += 1

        reach_norm = min(1.0, weighted_reach / max(1.0, max_possible_w * 0.72))
        ds_covered = int(np.sum(ds_clear)) + 0.45 * int(np.sum(ds_graze))
        ds_norm = min(1.0, ds_covered / float(max(1, min(10, len(deadspots))))) if deadspots else reach_norm * 0.7

        raw_utility = uplink_mult * (
            42.0 * reach_norm
            + 24.0 * min(1.0, rescued_unreachable / float(max(2, int(n_nodes * 0.28))))
            + 18.0 * min(1.0, (anchor_clear + 0.4 * anchor_graze) / float(max(1, min(3, len(anchors_idx) or 1))))
            + 16.0 * ds_norm
        )
        site_score = int(round(max(0.0, min(99.0, raw_utility))))

        mast_curve.append({
            "mast_m": int(mh),
            "mast_ft": int(round(mh * 3.28084)),
            "site_score": site_score,
            "clear_nodes": int(np.sum(n_clear)),
            "graze_nodes": int(np.sum(n_graze)),
            "rescued_nodes": int(rescued_unreachable),
            "fragile_upgraded": int(fragile_upgraded),
            "anchor_clear": int(anchor_clear),
            "origin_linked": bool(origin_linked),
            "deadspots_lit": int(np.sum(ds_clear) + np.sum(ds_graze)),
        })

    best_entry = mast_curve[0]
    best_net_val = -999.0
    max_score = max(m["site_score"] for m in mast_curve)

    for m in mast_curve:
        mh = m["mast_m"]
        height_cost = 0.28 * mh if mh <= 12 else (3.36 + 0.68 * (mh - 12))
        net_val = m["site_score"] - height_cost
        if net_val > best_net_val:
            best_net_val = net_val
            best_entry = m

    for m in mast_curve:
        if (
            m["mast_m"] < best_entry["mast_m"]
            and m["site_score"] >= best_entry["site_score"] - 2
            and m["clear_nodes"] >= max(1, best_entry["clear_nodes"] - 1)
            and m["anchor_clear"] >= best_entry["anchor_clear"]
        ):
            best_entry = m
            break

    opt_mh = float(best_entry["mast_m"])

    links_by_mast = {}
    for mh in MAST_HEIGHTS_M:
        mr = prof["by_mast"][mh]
        arr_l = []
        for i, nd in enumerate(nodes):
            if mr["is_clear"][i] or mr["is_graze"][i]:
                arr_l.append({
                    "id": nd["id"],
                    "short": nd["short"],
                    "lat": round(nd["lat"], 5),
                    "lon": round(nd["lon"], 5),
                    "quality": "clear" if mr["is_clear"][i] else "graze",
                    "fresnel_pct": int(mr["fresnel_pct"][i]),
                    "est_rssi": float(mr["rssi"][i]),
                    "dist_km": float(mr["dist_km"][i]),
                    "rescued": nd["status_tag"] in ("unreachable", "untraced", "fragile_multihop"),
                    "is_anchor": bool(nd["is_local"] or nd["is_origin"] or nd["is_king"]),
                })
        links_by_mast[str(int(mh))] = arr_l

    est_conn_boost = min(38, int(round(
        best_entry["rescued_nodes"] * 1.65
        + best_entry["fragile_upgraded"] * 1.15
        + (5.5 if best_entry["anchor_clear"] >= 2 else (3.0 if best_entry["anchor_clear"] == 1 else 0.5))
    )))

    return {
        "lat": round(cand_lat, 5),
        "lon": round(cand_lon, 5),
        "ground_elev_m": prof["ground_m"],
        "ground_elev_ft": int(round(prof["ground_m"] * 3.28084)),
        "rooftop_m": prof["bldg_m"],
        "optimal_mast_m": int(opt_mh),
        "optimal_mast_ft": int(round(opt_mh * 3.28084)),
        "total_agl_m": round(opt_mh + (prof["bldg_m"] * 0.75 if prof["bldg_m"] >= 4.5 else 0.0), 1),
        "site_score": best_entry["site_score"],
        "peak_mast_score": max_score,
        "est_connectedness_gain": est_conn_boost,
        "clear_nodes": best_entry["clear_nodes"],
        "graze_nodes": best_entry["graze_nodes"],
        "rescued_nodes": best_entry["rescued_nodes"],
        "fragile_upgraded": best_entry["fragile_upgraded"],
        "anchor_clear": best_entry["anchor_clear"],
        "deadspots_lit": best_entry["deadspots_lit"],
        "total_mesh_nodes": n_nodes,
        "mast_curve": mast_curve,
        "links_by_mast": links_by_mast,
    }


def compute_optimal_relay_sites(top_k=5, custom_lat=None, custom_lon=None, force=False):
    t0 = time.time()
    rf = _rf_mod
    ev = _collect_all_network_evidence()
    nodes = ev["nodes"]
    deadspots = ev["deadspot_pts"]
    targets = nodes + [{"lat": d["lat"], "lon": d["lon"], "rx_agl": 2.0} for d in deadspots]

    if len(nodes) == 0:
        return {"ok": False, "error": "No GPS mesh nodes available yet to analyze."}

    if custom_lat is not None and custom_lon is not None:
        prof = _evaluate_candidate_profiles(float(custom_lat), float(custom_lon), targets, steps=48)
        scored = _score_site_across_masts(float(custom_lat), float(custom_lon), ev, prof)
        scored["rank"] = 0
        scored["label"] = "Custom Audited Site"
        scored["why"] = (
            f"Ground {scored['ground_elev_m']}m ({scored['ground_elev_ft']}ft)"
            + (f" + {scored['rooftop_m']}m structure" if scored["rooftop_m"] >= 4.5 else "")
            + f" · Optimal {scored['optimal_mast_m']}m ({scored['optimal_mast_ft']}ft) mast reaches "
            + f"{scored['clear_nodes']} Clear LOS + {scored['graze_nodes']} Graze nodes."
        )
        return {
            "ok": True,
            "mode": "custom_audit",
            "elapsed_ms": int(round((time.time() - t0) * 1000)),
            "custom_site": scored,
            "network_summary": {
                "total_nodes": len(nodes),
                "unreachable_nodes": sum(1 for n in nodes if n["status_tag"] in ("unreachable", "untraced")),
                "sweeps_analyzed": ev["sweeps_analyzed"],
                "traces_analyzed": ev["traces_analyzed"],
                "deadspot_zones": len(deadspots),
            },
        }

    sig = f"{len(nodes)}:{ev['sweeps_analyzed']}:{ev['traces_analyzed']}:{len(deadspots)}:{top_k}"
    if not force and _last_auto_cache["payload"] and _last_auto_cache["sig"] == sig and (time.time() - _last_auto_cache["ts"]) < 45.0:
        return _last_auto_cache["payload"]

    lats_all = [n["lat"] for n in nodes] + [d["lat"] for d in deadspots]
    lons_all = [n["lon"] for n in nodes] + [d["lon"] for d in deadspots]
    min_lat = min(lats_all) - 0.018
    max_lat = max(lats_all) + 0.018
    min_lon = min(lons_all) - 0.024
    max_lon = max(lons_all) + 0.024

    c_lat, c_lon = ev["center_lat"], ev["center_lon"]
    min_lat, max_lat = max(min_lat, c_lat - 0.14), min(max_lat, c_lat + 0.14)
    min_lon, max_lon = max(min_lon, c_lon - 0.18), min(max_lon, c_lon + 0.18)

    g_n = 32
    gy = np.linspace(min_lat, max_lat, g_n, dtype=np.float32)
    gx = np.linspace(min_lon, max_lon, g_n, dtype=np.float32)
    grid_lon, grid_lat = np.meshgrid(gx, gy)

    with _tile_lock:
        dem_surf = rf.sample_dem_bilinear(grid_lat, grid_lon)
        bldg_surf, water_surf, _ = rf.sample_buildings_and_water(grid_lat, grid_lon)
    eff_surf = dem_surf + np.minimum(bldg_surf, 35.0) * 0.65

    n_lat_arr = np.array([n["lat"] for n in nodes], dtype=np.float32)
    n_lon_arr = np.array([n["lon"] for n in nodes], dtype=np.float32)
    n_w_arr = np.array([n["demand_w"] for n in nodes], dtype=np.float32)

    flat_lat = grid_lat.ravel()
    flat_lon = grid_lon.ravel()
    flat_elev = eff_surf.ravel()
    flat_water = water_surf.ravel()

    cos_lat = math.cos(math.radians(c_lat))
    dy_km = (flat_lat[:, None] - n_lat_arr[None, :]) * 111.132
    dx_km = (flat_lon[:, None] - n_lon_arr[None, :]) * (111.320 * cos_lat)
    dist_mat = np.sqrt(dy_km * dy_km + dx_km * dx_km)

    min_existing_king_dist = np.full(len(flat_lat), 99.0, dtype=np.float32)
    existing_king_coords = [(n["lat"], n["lon"]) for n in nodes if n["is_king"] or n["is_local"]]
    for kl, ko in existing_king_coords:
        dk = np.sqrt(((flat_lat - kl) * 111.132) ** 2 + ((flat_lon - ko) * 111.320 * cos_lat) ** 2)
        min_existing_king_dist = np.minimum(min_existing_king_dist, dk)

    prox_score = np.sum(n_w_arr[None, :] * np.exp(-((np.maximum(0.0, dist_mat - 1.5)) / 7.5) ** 2), axis=1)
    elev_p10, elev_p98 = float(np.percentile(flat_elev, 10)), float(np.percentile(flat_elev, 98))
    elev_norm = np.clip((flat_elev - elev_p10) / max(8.0, elev_p98 - elev_p10), 0.0, 1.25)
    prox_norm = prox_score / max(1e-5, float(np.max(prox_score)))

    valid_mask = (flat_water == 0) & (min_existing_king_dist >= 0.28)
    heuristic = np.where(valid_mask, 0.54 * elev_norm + 0.46 * prox_norm, -999.0)

    order = np.argsort(-heuristic)
    seeds = []
    d_lat_fine = (max_lat - min_lat) / (g_n * 3.0)
    d_lon_fine = (max_lon - min_lon) / (g_n * 3.0)

    for idx in order:
        if heuristic[idx] < -100:
            break
        slat, slon = float(flat_lat[idx]), float(flat_lon[idx])
        if any(_haversine_km(slat, slon, p[0], p[1]) < 0.85 for p in seeds):
            continue
        sub_y = np.linspace(slat - d_lat_fine, slat + d_lat_fine, 5, dtype=np.float32)
        sub_x = np.linspace(slon - d_lon_fine, slon + d_lon_fine, 5, dtype=np.float32)
        smx, smy = np.meshgrid(sub_x, sub_y)
        with _tile_lock:
            sd = rf.sample_dem_bilinear(smy, smx)
            sb, sw, _ = rf.sample_buildings_and_water(smy, smx)
        seff = np.where(sw == 0, sd + np.minimum(sb, 35.0) * 0.65, -9999.0)
        best_sub = int(np.argmax(seff))
        if seff.ravel()[best_sub] > -900:
            slat = float(smy.ravel()[best_sub])
            slon = float(smx.ravel()[best_sub])
        seeds.append((slat, slon))
        if len(seeds) >= 18:
            break

    evaluated = []
    for slat, slon in seeds:
        prof = _evaluate_candidate_profiles(slat, slon, targets, steps=40)
        if prof is None or prof["is_water"]:
            continue
        scored = _score_site_across_masts(slat, slon, ev, prof)
        evaluated.append(scored)

    evaluated.sort(key=lambda x: (x["site_score"], x["rescued_nodes"], x["clear_nodes"], -x["optimal_mast_m"]), reverse=True)

    chosen = []
    for cand in evaluated:
        if any(_haversine_km(cand["lat"], cand["lon"], c["lat"], c["lon"]) < 1.35 for c in chosen):
            continue
        rank_num = len(chosen) + 1
        cand["rank"] = rank_num
        cand["label"] = "Optimal #1 KING Site" if rank_num == 1 else f"Rank #{rank_num} Relay Candidate"
        cand["why"] = (
            f"Elev {cand['ground_elev_m']}m ({cand['ground_elev_ft']}ft)"
            + (f" + {cand['rooftop_m']}m bldg" if cand["rooftop_m"] >= 4.5 else "")
            + f" · {cand['optimal_mast_m']}m ({cand['optimal_mast_ft']}ft) mast unlocks "
            + f"{cand['clear_nodes']} Clear LOS & {cand['graze_nodes']} Graze links, "
            + f"rescuing {cand['rescued_nodes']} untraced/dead nodes"
            + (f" & {cand['deadspots_lit']} deadspot zones." if cand["deadspots_lit"] else ".")
        )
        chosen.append(cand)
        if len(chosen) >= top_k:
            break

    payload = {
        "ok": True,
        "mode": "auto_optimal",
        "generated_at": int(time.time()),
        "elapsed_ms": int(round((time.time() - t0) * 1000)),
        "candidates_evaluated": len(evaluated),
        "network_summary": {
            "total_nodes": len(nodes),
            "live_nodes": sum(1 for n in nodes if n["is_live"]),
            "unreachable_nodes": sum(1 for n in nodes if n["status_tag"] in ("unreachable", "untraced")),
            "fragile_multihop_nodes": sum(1 for n in nodes if n["status_tag"] == "fragile_multihop"),
            "existing_kings": sum(1 for n in nodes if n["is_king"]),
            "sweeps_analyzed": ev["sweeps_analyzed"],
            "traces_analyzed": ev["traces_analyzed"],
            "deadspot_zones": len(deadspots),
        },
        "sites": chosen,
    }

    _last_auto_cache["sig"] = sig
    _last_auto_cache["ts"] = time.time()
    _last_auto_cache["payload"] = payload
    try:
        tmp = CACHE_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f)
        os.replace(tmp, CACHE_PATH)
    except Exception:
        pass
    return payload


class _PlannerHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class _PlannerHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return

    def _send_json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if str(self.headers.get("Sec-Fetch-Site") or "").strip().lower() == "cross-site":
            self._send_json(403, {"ok": False, "error": "Cross-site request blocked"})
            return
        parsed = urllib.parse.urlsplit(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        try:
            top_raw = (qs.get("top") or ["5"])[0]
            top_val = int(top_raw)
            top_k = max(1, min(8, top_val))
            force = (qs.get("force") or ["0"])[0] in ("1", "true", "yes")
            clat = qs.get("lat", [None])[0]
            clon = qs.get("lon", [None])[0]
            lat_f = None
            lon_f = None
            if clat is not None or clon is not None:
                if clat is None or clon is None:
                    raise ValueError("Both lat and lon are required")
                lat_f = float(clat)
                lon_f = float(clon)
                if not (math.isfinite(lat_f) and math.isfinite(lon_f) and -90.0 <= lat_f <= 90.0 and -180.0 <= lon_f <= 180.0):
                    raise ValueError("lat/lon out of range")
        except (ValueError, TypeError):
            self._send_json(400, {"ok": False, "error": "Invalid query parameter"})
            return
        try:
            with _calc_lock:
                if lat_f is not None and lon_f is not None:
                    res = compute_optimal_relay_sites(top_k=top_k, custom_lat=lat_f, custom_lon=lon_f, force=True)
                else:
                    res = compute_optimal_relay_sites(top_k=top_k, force=force)
            self._send_json(200, res)
        except Exception as e:
            self._send_json(500, {"ok": False, "error": str(e)})


def start_background_server(rf_module):
    global _rf_mod
    if _rf_mod is not None:
        return
    _rf_mod = rf_module

    # Wrap rf_engine's OrderedDict tile fetchers with shared _tile_lock so main RF loop & HTTP threads never race!
    orig_dem = rf_module.fetch_dem_tile
    orig_bldg = rf_module.fetch_bldg_tile

    def _locked_fetch_dem(z, x, y):
        with _tile_lock:
            return orig_dem(z, x, y)

    def _locked_fetch_bldg(z, x, y):
        with _tile_lock:
            return orig_bldg(z, x, y)

    rf_module.fetch_dem_tile = _locked_fetch_dem
    rf_module.fetch_bldg_tile = _locked_fetch_bldg

    def _serve():
        srv = _PlannerHTTPServer(("0.0.0.0", PLANNER_PORT), _PlannerHandler)
        print(f"[PLANNER] Optimal KING Relay Site Planner API listening on 0.0.0.0:{PLANNER_PORT}", flush=True)
        srv.serve_forever()

    threading.Thread(target=_serve, daemon=True).start()
