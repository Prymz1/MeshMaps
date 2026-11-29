import collections
import heapq
import json
import math
import os
import threading
import time

_tls = threading.local()

def _haversine_km(lat1, lon1, lat2, lon2):
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp * 0.5) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl * 0.5) ** 2
    return 2.0 * r * math.asin(min(1.0, math.sqrt(a)))

def _clamp(val, lo, hi):
    return max(lo, min(hi, val))

def _load_json_safe(path, default):
    try:
        if os.path.exists(path):
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
    except Exception:
        pass
    return default

def _extract_nodes(data_dir, fc):
    raw_nodes = _load_json_safe(os.path.join(data_dir, "mesh-nodes.json"), [])
    if isinstance(raw_nodes, dict):
        raw_nodes = raw_nodes.get("nodes") or list(raw_nodes.values())
    nodes = {}
    alias_map = {}

    def _reg(nid, info):
        nodes[nid] = info
        alias_map[str(nid).lower()] = nid
        if str(nid).startswith("!"):
            alias_map[str(nid)[1:].lower()] = nid
            try:
                alias_map[str(int(str(nid)[1:], 16))] = nid
            except Exception:
                pass
        if info.get("num") is not None:
            try:
                n_int = int(info["num"])
                alias_map[str(n_int)] = nid
                alias_map[f"!{n_int:08x}"] = nid
                alias_map[f"{n_int:08x}"] = nid
            except Exception:
                pass
        if info.get("short"):
            alias_map[str(info["short"]).strip().lower()] = nid
        if info.get("name"):
            alias_map[str(info["name"]).strip().lower()] = nid

    for item in (raw_nodes or []):
        if not isinstance(item, dict):
            continue
        u = item.get("user") or {}
        pos = item.get("position") or {}
        lat = item.get("lat", item.get("latitude", pos.get("latitude")))
        lon = item.get("lon", item.get("lng", item.get("longitude", pos.get("longitude"))))
        if lat is None and pos.get("latitudeI") is not None:
            lat = float(pos["latitudeI"]) * 1e-7
        if lon is None and pos.get("longitudeI") is not None:
            lon = float(pos["longitudeI"]) * 1e-7
        if lat is None or lon is None:
            continue
        try:
            lat_f, lon_f = float(lat), float(lon)
        except Exception:
            continue
        if abs(lat_f) < 1e-5 and abs(lon_f) < 1e-5:
            continue

        nid = str(item.get("id") or u.get("id") or item.get("node_id") or item.get("num") or "")
        if not nid:
            continue
        alt = item.get("alt", item.get("altitude", pos.get("altitude", 0))) or 0
        role = str(item.get("role") or u.get("role") or "CLIENT").upper()
        short = str(item.get("shortName") or u.get("shortName") or item.get("short") or nid[-4:])
        name = str(item.get("longName") or u.get("longName") or item.get("name") or short)
        is_local = bool(item.get("is_local") or item.get("isLocal") or item.get("hopsAway") == 0)
        _reg(nid, {
            "id": nid,
            "num": item.get("num"),
            "name": name,
            "short": short,
            "lat": lat_f,
            "lon": lon_f,
            "alt": float(alt) if alt is not None else 0.0,
            "role": role,
            "is_local": is_local,
        })

    # Fallback: extract Point features from FeatureCollection if mesh-nodes.json wasn't matched
    for feat in fc.get("features") or []:
        g = feat.get("geometry") or {}
        p = feat.get("properties") or {}
        if g.get("type") == "Point" and isinstance(g.get("coordinates"), list) and len(g["coordinates"]) >= 2:
            nid = str(p.get("id") or p.get("node_id") or p.get("num") or "")
            if nid and nid not in nodes:
                lon_f, lat_f = float(g["coordinates"][0]), float(g["coordinates"][1])
                _reg(nid, {
                    "id": nid, "num": p.get("num"),
                    "name": str(p.get("name") or p.get("longName") or nid),
                    "short": str(p.get("shortName") or p.get("short") or nid[-4:]),
                    "lat": lat_f, "lon": lon_f, "alt": float(p.get("alt") or 0.0),
                    "role": str(p.get("role") or "CLIENT").upper(),
                    "is_local": bool(p.get("is_local")),
                })
    return nodes, alias_map

def _snap_coord_to_node(lon, lat, nodes):
    best_id, best_d = None, 0.25  # km threshold (~250m)
    for nid, n in nodes.items():
        if abs(n["lat"] - lat) > 0.003 or abs(n["lon"] - lon) > 0.003:
            continue
        d = _haversine_km(lat, lon, n["lat"], n["lon"])
        if d < best_d:
            best_d = d
            best_id = nid
    return best_id

def _classify_link_props(props):
    los_str = str(props.get("los", "")).strip().lower()
    blob = " ".join(
        str(props.get(k, "")) for k in ("los", "link_type", "type", "kind", "status", "layer", "category", "cls", "quality", "mode")
    ).lower()
    bldg_hits = int(props.get("bldg_hits") or 0)

    fresnel_pct = None
    for fk in ("fresnel_pct", "fresnel_percent", "clearance_pct", "fresnel", "min_fresnel", "fresnel_ratio", "clearance"):
        if props.get(fk) is not None:
            try:
                val = float(props[fk])
                fresnel_pct = val if ("pct" in fk or "percent" in fk or abs(val) > 1.5) else (val * 100.0)
                break
            except Exception:
                pass

    if props.get("proven") is True or "trace" in blob or "proven" in blob:
        return "proven", (fresnel_pct if fresnel_pct is not None else 85.0)
    if any(w in los_str for w in ("block", "obstruct", "nlos", "none")) and "graze" not in los_str:
        return "blocked", 0.0
    if bldg_hits > 0 or any(w in blob for w in ("graze", "diffract", "partial", "fringe", "marginal")):
        return "graze", (fresnel_pct if fresnel_pct is not None else 35.0)
    if props.get("los") is False or props.get("clear_los") is False:
        return "graze", (fresnel_pct if fresnel_pct is not None else 25.0)
    if fresnel_pct is not None and fresnel_pct < 60.0 and "clear" not in los_str:
        return "graze", fresnel_pct
    return "los", (fresnel_pct if fresnel_pct is not None else 85.0)

def _base_rf_weight(quality, fresnel_pct, dist_km):
    if quality == "proven":
        return round(0.85 + 0.003 * dist_km, 4)
    if quality == "los":
        fn = _clamp((fresnel_pct - 60.0) / 40.0, 0.0, 1.0)
        return round(1.00 + 0.15 * (1.0 - fn) + 0.004 * dist_km, 4)
    # Fresnel Graze penalty: 2.35 .. 3.60 so a 2-hop Clear LOS via a King node (~1.44) wins cleanly
    fn = _clamp(max(0.0, fresnel_pct) / 60.0, 0.0, 1.0)
    return round(2.35 + 1.25 * (1.0 - fn) + 0.008 * dist_km, 4)

def _dijkstra_all(nodes_set, adj, src, king_set=None, allow_graze=True, excluded=None):
    excluded = excluded or set()
    if src in excluded or src not in nodes_set:
        return {}, {}, {}
    dist = {src: 0.0}
    hops = {src: 0}
    prev = {}
    pq = [(0.0, 0, src)]
    while pq:
        d_u, h_u, u = heapq.heappop(pq)
        if d_u > dist.get(u, float("inf")) + 1e-9:
            continue
        for edge in adj.get(u, ()):
            v = edge["to"]
            if v in excluded:
                continue
            q = edge["quality"]
            if (not allow_graze) and q == "graze":
                continue
            w = edge["base_cost"]
            if king_set is not None:
                u_king = u in king_set
                v_king = v in king_set
                if u_king and v_king and q != "graze":
                    w *= 0.65  # King-to-King Clear-LOS backbone trunk
                elif u_king or v_king:
                    w *= 0.72  # King relay preference
                elif u != src:
                    w *= 1.15  # Non-king intermediate leaf relay penalty
            # Soft Meshtastic 7-hop ceiling penalty
            nh = h_u + 1
            if nh > 7:
                w += 4.0 * (nh - 7)
            nd = d_u + w
            if nd + 1e-9 < dist.get(v, float("inf")):
                dist[v] = nd
                hops[v] = nh
                prev[v] = (u, edge)
                heapq.heappush(pq, (nd, nh, v))
    return dist, hops, prev

def _brandes_rf_betweenness(node_ids, adj):
    bet = {n: 0.0 for n in node_ids}
    for s in node_ids:
        stack = []
        pred = {w: [] for w in node_ids}
        sigma = {w: 0.0 for w in node_ids}
        sigma[s] = 1.0
        dist = {s: 0.0}
        pq = [(0.0, s)]
        while pq:
            d_v, v = heapq.heappop(pq)
            if d_v > dist.get(v, float("inf")) + 1e-9:
                continue
            stack.append(v)
            for e in adj.get(v, ()):
                w = e["to"]
                nd = d_v + e["base_cost"]
                w_dist = dist.get(w, float("inf"))
                if nd + 1e-7 < w_dist:
                    dist[w] = nd
                    heappush_item = (nd, w)
                    heapq.heappush(pq, heappush_item)
                    sigma[w] = sigma[v]
                    pred[w] = [v]
                elif abs(nd - w_dist) <= 1e-7:
                    sigma[w] += sigma[v]
                    pred[w].append(v)
        delta = {w: 0.0 for w in node_ids}
        while stack:
            w = stack.pop()
            for v in pred[w]:
                if sigma[w] > 0:
                    delta[v] += (sigma[v] / sigma[w]) * (1.0 + delta[w])
            if w != s:
                bet[w] += delta[w]
    n = len(node_ids)
    scale = 1.0 / ((n - 1) * (n - 2)) if n > 2 else 1.0
    for k in bet:
        bet[k] *= scale
    return bet

def _connected_components(node_ids, adj, allow_graze=True, excluded=None):
    excluded = excluded or set()
    active = [n for n in node_ids if n not in excluded]
    seen = set()
    comps = []
    for n in active:
        if n in seen:
            continue
        comp = []
        q = collections.deque([n])
        seen.add(n)
        while q:
            u = q.popleft()
            comp.append(u)
            for e in adj.get(u, ()):
                v = e["to"]
                if v in excluded or v in seen:
                    continue
                if (not allow_graze) and e["quality"] == "graze":
                    continue
                seen.add(v)
                q.append(v)
        comps.append(comp)
    comps.sort(key=len, reverse=True)
    return comps

def _compute_connectedness_score(node_ids, adj, edges_map, king_set, allow_graze=True, excluded=None):
    excluded = excluded or set()
    active_ids = [n for n in node_ids if n not in excluded]
    n_total = len(active_ids)
    if n_total < 2:
        return {
            "score": 0, "tier": "Insufficient Nodes", "color": "#94a3b8",
            "node_count": n_total, "giant_component": n_total,
            "pillars": {"reachability": 0, "link_quality": 0, "spof_resilience": 0, "hop_efficiency": 0, "king_backbone": 0},
        }

    comps = _connected_components(active_ids, adj, allow_graze=allow_graze, excluded=excluded)
    giant = comps[0] if comps else []
    giant_set = set(giant)
    c_max = len(giant)

    # 1. Giant Component Reachability (30 pts)
    reach_ratio = (c_max - 1) / max(1, n_total - 1)
    p_reach = 30.0 * (reach_ratio ** 1.25)

    # 2. LOS vs. Graze Link Quality (20 pts)
    usable_edges = [
        e for e in edges_map.values()
        if e["u"] not in excluded and e["v"] not in excluded and (allow_graze or e["quality"] != "graze")
    ]
    los_edges = [e for e in usable_edges if e["quality"] in ("los", "proven")]
    los_edge_ratio = len(los_edges) / max(1, len(usable_edges)) if usable_edges else 0.0
    los_comps = _connected_components(active_ids, adj, allow_graze=False, excluded=excluded)
    los_giant = len(los_comps[0]) if los_comps else 0
    pure_los_reach = (los_giant - 1) / max(1, n_total - 1)
    p_quality = 20.0 * (0.60 * pure_los_reach + 0.40 * los_edge_ratio) if usable_edges else 0.0

    # 3. SPOF Fault Tolerance & Redundancy (25 pts)
    spof_rows = []
    if c_max >= 3:
        candidates = [k for k in king_set if k in giant_set] or list(giant_set)
        survivals = []
        for cand in candidates:
            sub_comps = _connected_components(giant, adj, allow_graze=allow_graze, excluded=excluded | {cand})
            sub_max = len(sub_comps[0]) if sub_comps else 0
            surv = sub_max / max(1, c_max - 1)
            lost = (c_max - 1) - sub_max
            survivals.append((surv, lost, cand))
            spof_rows.append({"id": cand, "disconnected": lost, "survival_pct": round(surv * 100.0, 1)})
        survivals.sort(key=lambda x: x[0])
        spof_rows.sort(key=lambda x: x["disconnected"], reverse=True)
        s_worst = survivals[0][0] if survivals else 1.0
        top3 = survivals[:min(3, len(survivals))]
        s_avg3 = sum(x[0] for x in top3) / max(1, len(top3))
    else:
        s_worst, s_avg3 = (1.0 if c_max == 2 else 0.0), (1.0 if c_max == 2 else 0.0)

    deg_ge2 = 0
    for u in giant:
        nbrs = [e["to"] for e in adj.get(u, ()) if e["to"] in giant_set and (allow_graze or e["quality"] != "graze")]
        if len(nbrs) >= 2:
            deg_ge2 += 1
    b_red = deg_ge2 / max(1, c_max)
    p_spof = 25.0 * (0.50 * s_worst + 0.25 * s_avg3 + 0.25 * b_red) if c_max >= 2 else 0.0

    # 4. Backbone Hop Efficiency (15 pts)
    pair_hops = []
    sample_nodes = giant if len(giant) <= 80 else giant[::max(1, len(giant) // 60)]
    active_kings = king_set - excluded
    for s in sample_nodes:
        _, h_map, _ = _dijkstra_all(giant_set, adj, s, king_set=active_kings, allow_graze=allow_graze, excluded=excluded)
        for t, h_val in h_map.items():
            if t != s:
                pair_hops.append(h_val)
    if pair_hops:
        mean_hops = sum(pair_hops) / len(pair_hops)
        le4_ratio = sum(1 for h in pair_hops if h <= 4) / len(pair_hops)
        p_hops = 15.0 * (0.65 * le4_ratio + 0.35 * _clamp((6.0 - mean_hops) / 4.0, 0.0, 1.0))
    else:
        mean_hops, le4_ratio, p_hops = 0.0, 0.0, 0.0

    # 5. King Relay Distribution & Inter-King Core (10 pts)
    giant_kings = [k for k in active_kings if k in giant_set]
    target_kings = max(2, min(5, int(round(c_max / 10.0)))) if c_max >= 4 else 1
    king_count_score = _clamp(len(giant_kings) / max(1, target_kings), 0.0, 1.0)
    if len(giant_kings) >= 2:
        k_adj_ok = 0
        for k in giant_kings:
            _, hk, _ = _dijkstra_all(giant_set, adj, k, king_set=active_kings, allow_graze=False, excluded=excluded)
            if any(ok != k and hk.get(ok, 99) <= 2 for ok in giant_kings):
                k_adj_ok += 1
        king_mesh_ratio = k_adj_ok / len(giant_kings)
    elif len(giant_kings) == 1:
        king_mesh_ratio = 0.25
    else:
        king_mesh_ratio = 0.0
    p_king = 10.0 * (0.50 * king_count_score + 0.50 * king_mesh_ratio) if c_max >= 2 else 0.0

    raw_total = p_reach + p_quality + p_spof + p_hops + p_king
    # Single-tower SPOF ceiling guard: if losing 1 node drops >50% of giant component, cap at 64 (Moderate/SPOF-Sensitive)
    if c_max >= 5 and s_worst < 0.50:
        raw_total = min(raw_total, 64.0)
    score = int(round(_clamp(raw_total, 0.0, 100.0)))

    if score >= 85:
        tier, color = "Fortress Mesh", "#10b981"
    elif score >= 70:
        tier, color = "Robust", "#22d3ee"
    elif score >= 50:
        tier, color = "Moderate", "#f59e0b"
    elif score >= 30:
        tier, color = "Fragile", "#f97316"
    else:
        tier, color = "Fragmented", "#ef4444"

    return {
        "score": score,
        "tier": tier,
        "color": color,
        "node_count": n_total,
        "giant_component": c_max,
        "component_count": len(comps),
        "reachability_pct": round(reach_ratio * 100.0, 1),
        "los_links": len(los_edges),
        "graze_links": len(usable_edges) - len(los_edges),
        "mean_hops": round(mean_hops, 2),
        "hops_le4_pct": round(le4_ratio * 100.0, 1),
        "worst_spof_survival_pct": round(s_worst * 100.0, 1),
        "king_count": len(giant_kings),
        "pillars": {
            "reachability": round(p_reach, 1),
            "link_quality": round(p_quality, 1),
            "spof_resilience": round(p_spof, 1),
            "hop_efficiency": round(p_hops, 1),
            "king_backbone": round(p_king, 1),
        },
        "top_spof": spof_rows[:6],
    }

def enrich_feature_collection(fc, data_dir="/data"):
    if not isinstance(fc, dict) or fc.get("type") != "FeatureCollection":
        return fc
    nodes, alias_map = _extract_nodes(data_dir, fc)
    if len(nodes) < 2:
        return fc

    edges_map = {}  # tuple(sorted((u,v))) -> edge info + feat refs
    for feat in fc.get("features") or []:
        g = feat.get("geometry") or {}
        if g.get("type") != "LineString":
            continue
        coords = g.get("coordinates") or []
        if len(coords) < 2:
            continue
        p = feat.setdefault("properties", {})
        layer_hint = " ".join(str(p.get(k, "")) for k in ("layer", "type", "kind")).lower()
        if any(w in layer_hint for w in ("contour", "coverage", "aura", "hull", "ring")):
            continue

        u_id, v_id = None, None
        for uk, vk in (("from", "to"), ("src", "dst"), ("source", "target"), ("u", "v"), ("a", "b"), ("from_id", "to_id"), ("node_a", "node_b")):
            if p.get(uk) is not None and p.get(vk) is not None:
                u_id = alias_map.get(str(p[uk]).strip().lower())
                v_id = alias_map.get(str(p[vk]).strip().lower())
                if u_id and v_id:
                    break
        if not (u_id and v_id):
            c0, c1 = coords[0], coords[-1]
            if isinstance(c0, (list, tuple)) and isinstance(c1, (list, tuple)) and len(c0) >= 2 and len(c1) >= 2:
                u_id = u_id or _snap_coord_to_node(float(c0[0]), float(c0[1]), nodes)
                v_id = v_id or _snap_coord_to_node(float(c1[0]), float(c1[1]), nodes)
        if not u_id or not v_id or u_id == v_id:
            continue

        quality, fresnel_pct = _classify_link_props(p)
        dist_km = _haversine_km(nodes[u_id]["lat"], nodes[u_id]["lon"], nodes[v_id]["lat"], nodes[v_id]["lon"])
        key = (u_id, v_id) if u_id < v_id else (v_id, u_id)
        if quality == "blocked":
            continue
        rank = {"proven": 3, "los": 2, "graze": 1}[quality]
        existing = edges_map.get(key)
        if existing is None:
            edges_map[key] = {
                "u": key[0], "v": key[1], "quality": quality, "rank": rank,
                "fresnel_pct": fresnel_pct, "dist_km": round(dist_km, 3),
                "feats": [feat],
            }
        else:
            existing["feats"].append(feat)
            if rank > existing["rank"] or (rank == existing["rank"] and fresnel_pct > existing["fresnel_pct"]):
                existing["quality"] = quality
                existing["rank"] = rank
                existing["fresnel_pct"] = fresnel_pct

    # Fold in empirical over-the-air traceroutes from mesh-traces.json
    traces = _load_json_safe(os.path.join(data_dir, "mesh-traces.json"), {})
    trace_iter = traces.values() if isinstance(traces, dict) else (traces if isinstance(traces, list) else [])
    for tr in trace_iter:
        hops_list = (tr.get("path") or tr.get("route") or tr.get("hops")) if (isinstance(tr, dict) and tr.get("status", "traced") == "traced") else None
        if isinstance(hops_list, list) and len(hops_list) >= 2:
            for idx in range(len(hops_list) - 1):
                a_id = alias_map.get(str(hops_list[idx]).strip().lower())
                b_id = alias_map.get(str(hops_list[idx + 1]).strip().lower())
                if a_id and b_id and a_id != b_id:
                    key = (a_id, b_id) if a_id < b_id else (b_id, a_id)
                    dist_km = _haversine_km(nodes[a_id]["lat"], nodes[a_id]["lon"], nodes[b_id]["lat"], nodes[b_id]["lon"])
                    if key in edges_map:
                        edges_map[key]["quality"] = "proven"
                        edges_map[key]["rank"] = 3
                    else:
                        edges_map[key] = {
                            "u": key[0], "v": key[1], "quality": "proven", "rank": 3,
                            "fresnel_pct": 80.0, "dist_km": round(dist_km, 3), "feats": [],
                        }

    adj = {nid: [] for nid in nodes}
    for key, e in edges_map.items():
        bc = _base_rf_weight(e["quality"], e["fresnel_pct"], e["dist_km"])
        e["base_cost"] = bc
        adj[e["u"]].append({"to": e["v"], "quality": e["quality"], "base_cost": bc, "dist_km": e["dist_km"], "key": key})
        adj[e["v"]].append({"to": e["u"], "quality": e["quality"], "base_cost": bc, "dist_km": e["dist_km"], "key": key})

    node_ids = list(nodes.keys())

    # Pass 1: LOS/Graze-Weighted Brandes Centrality + Clear-LOS Degree + Role/Altitude -> King Relays
    bet = _brandes_rf_betweenness(node_ids, adj)
    max_bet = max(bet.values()) if bet else 0.0
    eff_deg = {}
    for nid in node_ids:
        eff_deg[nid] = sum(1.0 if e["quality"] in ("los", "proven") else 0.30 for e in adj.get(nid, ()))
    max_deg = max(eff_deg.values()) if eff_deg else 1.0
    alts = sorted(n["alt"] for n in nodes.values() if n["alt"] > 0)
    med_alt = alts[len(alts) // 2] if alts else 0.0

    king_scores = {}
    for nid, n in nodes.items():
        b_norm = (bet[nid] / max_bet) if max_bet > 1e-9 else 0.0
        d_norm = (eff_deg[nid] / max_deg) if max_deg > 1e-9 else 0.0
        role_bonus = 1.0 if any(r in n["role"] for r in ("ROUTER", "REPEATER")) else 0.0
        alt_bonus = _clamp((n["alt"] - med_alt) / 120.0, 0.0, 1.0) if med_alt > 0 and n["alt"] > med_alt else 0.0
        king_scores[nid] = round(0.55 * b_norm + 0.25 * d_norm + 0.12 * role_bonus + 0.08 * alt_bonus, 4)

    ranked_kings = sorted(
        [nid for nid in node_ids if len(adj.get(nid, ())) >= 2 and (bet[nid] > 0 or eff_deg[nid] >= 3.0)],
        key=lambda x: king_scores[x],
        reverse=True,
    )
    max_kings = max(1, min(8, int(math.ceil(len(node_ids) / 7.0))))
    king_set = set(nid for nid in ranked_kings[:max_kings] if king_scores[nid] >= 0.22)
    if not king_set and ranked_kings:
        king_set.add(ranked_kings[0])

    # Pass 2: King-Aware + LOS/Graze Optimal Pathing across all pairs + anchor tree
    anchor_id = next((nid for nid, n in nodes.items() if n.get("is_local") and adj.get(nid)), None)
    if not anchor_id:
        anchor_id = ranked_kings[0] if ranked_kings else node_ids[0]

    edge_flow = collections.Counter()
    nodes_set = set(node_ids)
    for s in node_ids:
        _, _, prev_s = _dijkstra_all(nodes_set, adj, s, king_set=king_set, allow_graze=True)
        for t in prev_s:
            cur = t
            guard = 0
            while cur in prev_s and guard < 32:
                p_node, edge_used = prev_s[cur]
                edge_flow[edge_used["key"]] += 1
                cur = p_node
                guard += 1

    anchor_dist, anchor_hops, anchor_prev = _dijkstra_all(nodes_set, adj, anchor_id, king_set=king_set, allow_graze=True)
    optimal_tree_keys = set()
    optimal_routes = {}
    for t in node_ids:
        if t == anchor_id or t not in anchor_prev:
            continue
        path = [t]
        quals = []
        kings_used = []
        cur = t
        while cur in anchor_prev and len(path) < 32:
            p_node, edge_used = anchor_prev[cur]
            optimal_tree_keys.add(edge_used["key"])
            quals.append(edge_used["quality"])
            if p_node != anchor_id and p_node in king_set:
                kings_used.append(p_node)
            path.append(p_node)
            cur = p_node
        path.reverse()
        quals.reverse()
        kings_used.reverse()
        optimal_routes[t] = {
            "path": path,
            "qualities": quals,
            "hops": anchor_hops.get(t, len(path) - 1),
            "rf_cost": round(anchor_dist.get(t, 0.0), 3),
            "king_relays": kings_used,
            "uses_graze": ("graze" in quals),
        }

    # Stamp enriched pathing & King weights back onto every link feature in mesh-coverage.geojson
    for key, e in edges_map.items():
        u, v = e["u"], e["v"]
        u_k, v_k = (u in king_set), (v in king_set)
        mult = 0.65 if (u_k and v_k and e["quality"] != "graze") else (0.72 if (u_k or v_k) else 1.0)
        eff_cost = round(e["base_cost"] * mult, 3)
        for feat in e["feats"]:
            fp = feat.setdefault("properties", {})
            fp["from_id"] = u
            fp["to_id"] = v
            fp["link_quality"] = e["quality"]
            fp["rf_cost"] = e["base_cost"]
            fp["king_cost"] = eff_cost
            fp["king_relay"] = bool(u_k or v_k)
            fp["backbone_flow"] = int(edge_flow.get(key, 0))
            fp["on_optimal_tree"] = bool(key in optimal_tree_keys)

    # Compute 0-100 Mesh Connectedness Score (both Full Mesh & Strict Clear-LOS mode)
    conn_full = _compute_connectedness_score(node_ids, adj, edges_map, king_set, allow_graze=True)
    conn_los = _compute_connectedness_score(node_ids, adj, edges_map, king_set, allow_graze=False)

    # Enrich top_spof with readable names
    for row in conn_full.get("top_spof", []):
        ni = nodes.get(row["id"], {})
        row["name"] = ni.get("name") or row["id"]
        row["short"] = ni.get("short") or row["id"][-4:]
        row["is_king"] = row["id"] in king_set

    spof_by_id = {r["id"]: r["disconnected"] for r in conn_full.get("top_spof", [])}

    # Synchronize any existing King/Node features in fc["features"]
    for feat in fc.get("features") or []:
        fp = feat.get("properties") or {}
        nid = alias_map.get(str(fp.get("id") or fp.get("node_id") or "").strip().lower())
        if nid and nid in nodes:
            fp["is_king"] = bool(nid in king_set)
            fp["king_score"] = king_scores.get(nid, 0.0)
            fp["betweenness"] = round(bet.get(nid, 0.0), 4)
            fp["spof_disconnected"] = int(spof_by_id.get(nid, 0))

    summary_payload = {
        "updated_at": int(time.time()),
        "algorithm": "los-graze-king-dijkstra-v2",
        "anchor_node": anchor_id,
        "king_nodes": [
            {
                "id": kid,
                "name": nodes[kid]["name"],
                "short": nodes[kid]["short"],
                "king_score": king_scores[kid],
                "betweenness": round(bet[kid], 4),
                "spof_disconnected": int(spof_by_id.get(kid, 0)),
            }
            for kid in sorted(king_set, key=lambda k: king_scores[k], reverse=True)
        ],
        "connectedness": conn_full,
        "connectedness_los_only": {
            "score": conn_los["score"],
            "tier": conn_los["tier"],
            "reachability_pct": conn_los.get("reachability_pct", 0.0),
            "giant_component": conn_los.get("giant_component", 0),
        },
        "optimal_routes": optimal_routes,
    }

    fc["mesh_connectedness"] = summary_payload
    try:
        out_p = os.path.join(data_dir, "mesh-connectedness.json")
        tmp_p = out_p + ".tmp"
        _tls.in_enrich = True
        try:
            with open(tmp_p, "w", encoding="utf-8") as f:
                json.dump(summary_payload, f)
            os.replace(tmp_p, out_p)
        finally:
            _tls.in_enrich = False
        print(
            f"[RF-Pathing] Connectedness={conn_full['score']}/100 ({conn_full['tier']}) | "
            f"LOS-Only={conn_los['score']}/100 | Kings={len(king_set)} | "
            f"Links={conn_full['los_links']} LOS + {conn_full['graze_links']} Graze"
        )
    except Exception as e:
        print(f"[RF-Pathing] Warning saving mesh-connectedness.json: {e}")

    return fc

_installed = False

def install():
    global _installed
    if _installed:
        return
    _installed = True
    orig_dump = json.dump
    orig_dumps = json.dumps

    def _hooked_dump(obj, fp, *args, **kwargs):
        if not getattr(_tls, "in_enrich", False) and isinstance(obj, dict) and obj.get("type") == "FeatureCollection":
            _tls.in_enrich = True
            try:
                enrich_feature_collection(obj, os.environ.get("MESHMAPS_RF_DATA_DIR", "/data"))
            except Exception as e:
                print(f"[RF-Pathing] Enrich error: {e}")
            finally:
                _tls.in_enrich = False
        return orig_dump(obj, fp, *args, **kwargs)

    def _hooked_dumps(obj, *args, **kwargs):
        if not getattr(_tls, "in_enrich", False) and isinstance(obj, dict) and obj.get("type") == "FeatureCollection":
            _tls.in_enrich = True
            try:
                enrich_feature_collection(obj, os.environ.get("MESHMAPS_RF_DATA_DIR", "/data"))
            except Exception as e:
                print(f"[RF-Pathing] Enrich error: {e}")
            finally:
                _tls.in_enrich = False
        return orig_dumps(obj, *args, **kwargs)

    json.dump = _hooked_dump
    json.dumps = _hooked_dumps