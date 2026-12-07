import mesh_pathing
mesh_pathing.install()
import gzip, hashlib, io, json, math, os, struct, time, urllib.error, urllib.request, zlib
from collections import OrderedDict
import contourpy
import numpy as np
from PIL import Image, ImageDraw

NODES_PATH = "/data/mesh-nodes.json"
OUT_PATH = "/data/mesh-coverage.geojson"
TMP_PATH = "/data/.mesh-coverage.geojson.tmp"

FREQ_MHZ = 906.875          # US LongFast Slot 20
LAMBDA_M = 299.792458 / FREQ_MHZ
REFF_M = 6371000.0 * 4.0 / 3.0
DEM_Z = 12                  # Local Terrarium DEM maxzoom
BLDG_Z = 14                 # 3D Vector building footprint/height zoom
MAX_RANGE_KM = 15.0
DEADSPOT_KM = 8.5
BASE_CLUTTER_DB = 6.5       # Base suburban foliage/scatter (buildings & street canyons modeled explicitly!)
INDOOR_PEN_DB = 11.0        # Extra penetration/shadow loss inside/behind dense building footprints
DEFAULT_TX_DBM = 22.0
ANT_GAIN_DB = 5.15
MISC_LOSS_DB = 2.0
TX_AGL_M = 5.5
RX_AGL_M = 1.8

DEM_BASES = [
    "http://meshmaps-tiles:3000/terrain-us/{z}/{x}/{y}",
    "http://meshmaps-ui:80/tiles/terrain-us/{z}/{x}/{y}",
]
VEC_BASES = [
    "http://meshmaps-tiles:3000/20261115/{z}/{x}/{y}",
    "http://meshmaps-ui:80/tiles/20261115/{z}/{x}/{y}",
]

active_dem_base = None
active_vec_base = None
_PROBE_COOLDOWN_SEC = 15.0
_dem_last_probe_fail = 0.0
_vec_last_probe_fail = 0.0
dem_cache = OrderedDict()
bldg_cache = OrderedDict()

def deg2num(lat, lon, z):
    n = 1 << z
    x = int((lon + 180.0) / 360.0 * n)
    y = int((1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n)
    return x, y

def find_dem_base():
    global active_dem_base, _dem_last_probe_fail
    if active_dem_base:
        return active_dem_base
    tx, ty = deg2num(43.16, -77.61, DEM_Z)
    for base in DEM_BASES:
        try:
            with urllib.request.urlopen(base.format(z=DEM_Z, x=tx, y=ty), timeout=1.5) as r:
                if r.status == 200 and len(r.read()) > 50:
                    active_dem_base = base
                    _dem_last_probe_fail = 0.0
                    print(f"[RF] Connected to DEM Topo tiles: {base}", flush=True)
                    return active_dem_base
        except Exception:
            pass
    _dem_last_probe_fail = time.monotonic()
    return None

def find_vec_base():
    global active_vec_base, _vec_last_probe_fail
    if active_vec_base:
        return active_vec_base
    tx, ty = deg2num(43.1566, -77.6088, BLDG_Z)  # Downtown Rochester check
    for base in VEC_BASES:
        try:
            with urllib.request.urlopen(base.format(z=BLDG_Z, x=tx, y=ty), timeout=1.5) as r:
                if r.status == 200 and len(r.read()) > 40:
                    active_vec_base = base
                    _vec_last_probe_fail = 0.0
                    print(f"[RF] Connected to 3D Building Vector tiles: {base}", flush=True)
                    return active_vec_base
        except Exception:
            pass
    _vec_last_probe_fail = time.monotonic()
    return None

# --- Lightweight Pure-Python Mapbox Vector Tile (MVT) 3D Building Decoder ---
def _read_varint(buf, pos):
    res = 0
    shift = 0
    n = len(buf)
    while pos < n:
        b = buf[pos]
        pos += 1
        res |= (b & 0x7F) << shift
        if not (b & 0x80):
            return res, pos
        shift += 7
    return res, pos

def _zigzag(n):
    return (n >> 1) ^ -(n & 1)

def _parse_mvt_value(buf):
    pos, end = 0, len(buf)
    while pos < end:
        tag, pos = _read_varint(buf, pos)
        fn, wt = tag >> 3, tag & 7
        if wt == 2:
            ln, pos = _read_varint(buf, pos)
            s = buf[pos:pos + ln]
            pos += ln
            if fn == 1:
                return s.decode("utf-8", "ignore")
        elif wt == 5:
            val = struct.unpack_from("<f", buf, pos)[0]
            pos += 4
            if fn == 2:
                return val
        elif wt == 1:
            val = struct.unpack_from("<d", buf, pos)[0]
            pos += 8
            if fn == 3:
                return val
        elif wt == 0:
            val, pos = _read_varint(buf, pos)
            if fn in (4, 5):
                return val
            if fn == 6:
                return _zigzag(val)
            if fn == 7:
                return bool(val)
        else:
            break
    return None

def _decode_geom_polys(g_ints, scale):
    polys, ring = [], []
    cx = cy = 0
    i, n = 0, len(g_ints)
    while i < n:
        cmd_int = g_ints[i]; i += 1
        cmd, cnt = cmd_int & 7, cmd_int >> 3
        if cmd == 1:  # MoveTo
            for _ in range(cnt):
                if i + 1 >= n: break
                cx += _zigzag(g_ints[i]); cy += _zigzag(g_ints[i + 1]); i += 2
                if len(ring) >= 3:
                    polys.append(ring)
                ring = [(cx * scale, cy * scale)]
        elif cmd == 2:  # LineTo
            for _ in range(cnt):
                if i + 1 >= n: break
                cx += _zigzag(g_ints[i]); cy += _zigzag(g_ints[i + 1]); i += 2
                ring.append((cx * scale, cy * scale))
        elif cmd == 7:  # ClosePath
            if len(ring) >= 3:
                polys.append(ring)
            ring = []
    if len(ring) >= 3:
        polys.append(ring)
    return polys

def decode_mvt_tile_raster(raw_bytes, out_px=256):
    """Rasterizes 3D building heights (meters) and water mask from a z=14 Protomaps MVT tile."""
    if raw_bytes[:2] == b"\x1f\x8b":
        raw_bytes = gzip.decompress(raw_bytes)
    elif len(raw_bytes) > 2 and raw_bytes[0] == 0x78:
        try: raw_bytes = zlib.decompress(raw_bytes)
        except Exception: pass

    bldg_img = Image.new("F", (out_px, out_px), 0.0)
    bldg_draw = ImageDraw.Draw(bldg_img)
    water_img = Image.new("L", (out_px, out_px), 0)
    water_draw = ImageDraw.Draw(water_img)
    bldg_count = 0

    pos, end = 0, len(raw_bytes)
    while pos < end:
        tag, pos = _read_varint(raw_bytes, pos)
        if (tag >> 3) != 3 or (tag & 7) != 2:
            if (tag & 7) == 0: _, pos = _read_varint(raw_bytes, pos)
            elif (tag & 7) == 2:
                ln, pos = _read_varint(raw_bytes, pos); pos += ln
            elif (tag & 7) == 5: pos += 4
            elif (tag & 7) == 1: pos += 8
            else: break
            continue
        ln, pos = _read_varint(raw_bytes, pos)
        lbuf = raw_bytes[pos:pos + ln]
        pos += ln

        # Quick layer name peek before full parse
        lp, lend = 0, len(lbuf)
        lname = ""
        extent = 4096
        feats_raw, keys, vals = [], [], []
        while lp < lend:
            ltag, lp = _read_varint(lbuf, lp)
            lfn, lwt = ltag >> 3, ltag & 7
            if lwt == 2:
                lln, lp = _read_varint(lbuf, lp)
                chunk = lbuf[lp:lp + lln]; lp += lln
                if lfn == 1:
                    lname = chunk.decode("utf-8", "ignore")
                    if lname not in ("buildings", "building", "water"):
                        break
                elif lfn == 2: feats_raw.append(chunk)
                elif lfn == 3: keys.append(chunk.decode("utf-8", "ignore"))
                elif lfn == 4: vals.append(_parse_mvt_value(chunk))
            elif lwt == 0:
                v, lp = _read_varint(lbuf, lp)
                if lfn == 5: extent = v or 4096
            elif lwt == 5: lp += 4
            elif lwt == 1: lp += 8
            else: break

        if lname not in ("buildings", "building", "water") or not feats_raw:
            continue

        scale = float(out_px) / float(extent)
        is_water = (lname == "water")
        h_idx = {k: idx for idx, k in enumerate(keys) if k in ("height", "render_height", "building:levels", "levels")}

        for fbuf in feats_raw:
            fp, fend = 0, len(fbuf)
            gtype = 0
            tags_int, geom_int = [], []
            while fp < fend:
                ftag, fp = _read_varint(fbuf, fp)
                ffn, fwt = ftag >> 3, ftag & 7
                if ffn == 3 and fwt == 0:
                    gtype, fp = _read_varint(fbuf, fp)
                elif ffn == 2 and fwt == 2:
                    fln, fp = _read_varint(fbuf, fp)
                    sub_end = fp + fln
                    while fp < sub_end:
                        tv, fp = _read_varint(fbuf, fp); tags_int.append(tv)
                elif ffn == 4 and fwt == 2:
                    fln, fp = _read_varint(fbuf, fp)
                    sub_end = fp + fln
                    while fp < sub_end:
                        gv, fp = _read_varint(fbuf, fp); geom_int.append(gv)
                elif fwt == 0: _, fp = _read_varint(fbuf, fp)
                elif fwt == 2:
                    fln, fp = _read_varint(fbuf, fp); fp += fln
                elif fwt == 5: fp += 4
                elif fwt == 1: fp += 8
                else: break

            if gtype != 3 or not geom_int:  # Polygons only
                continue

            if is_water:
                for ring in _decode_geom_polys(geom_int, scale):
                    water_draw.polygon(ring, fill=1)
                continue

            h_m = 8.5  # Default 2-story residential/commercial roof height
            if h_idx and tags_int:
                props = {}
                for ti in range(0, len(tags_int) - 1, 2):
                    ki, vi = tags_int[ti], tags_int[ti + 1]
                    if ki < len(keys) and vi < len(vals):
                        kname = keys[ki]
                        if kname in h_idx:
                            props[kname] = vals[vi]
                raw_h = props.get("height") or props.get("render_height")
                if raw_h is not None:
                    try: h_m = float(str(raw_h).split()[0])
                    except Exception: pass
                elif props.get("building:levels") or props.get("levels"):
                    try: h_m = max(5.0, float(props.get("building:levels") or props.get("levels")) * 3.4)
                    except Exception: pass
            h_m = float(min(max(h_m, 4.0), 260.0))
            for ring in _decode_geom_polys(geom_int, scale):
                bldg_draw.polygon(ring, fill=h_m)
                bldg_count += 1

    return np.asarray(bldg_img, dtype=np.float32), np.asarray(water_img, dtype=np.uint8), bldg_count

def fetch_dem_tile(z, x, y):
    key = (z, x, y)
    if key in dem_cache:
        dem_cache.move_to_end(key)
        return dem_cache[key]
    if active_dem_base or _dem_last_probe_fail == 0.0 or (time.monotonic() - _dem_last_probe_fail) >= _PROBE_COOLDOWN_SEC:
        base = find_dem_base()
    else:
        base = None
    arr = np.zeros((256, 256), dtype=np.float32)
    cache_ok = False
    if base:
        try:
            with urllib.request.urlopen(base.format(z=z, x=x, y=y), timeout=5) as r:
                status_c = getattr(r, "status", 200)
                if status_c == 200:
                    im_pil = Image.open(io.BytesIO(r.read())).convert("RGB")
                    if im_pil.size != (256, 256):
                        im_pil = im_pil.resize((256, 256), Image.BILINEAR)
                    im = np.asarray(im_pil, dtype=np.float32)
                    if float(np.median(im[:, :, 0])) >= 90.0:
                        arr = (im[:, :, 0] * 256.0 + im[:, :, 1] + im[:, :, 2] / 256.0) - 32768.0
                    else:
                        arr = -10000.0 + (im[:, :, 0] * 65536.0 + im[:, :, 1] * 256.0 + im[:, :, 2]) * 0.1
                    arr = np.clip(arr, -100.0, 9000.0)
                    cache_ok = True
                elif 400 <= status_c < 500:
                    cache_ok = True
        except urllib.error.HTTPError as he:
            if 400 <= getattr(he, "code", 500) < 500:
                cache_ok = True
        except Exception:
            pass
    if cache_ok:
        dem_cache[key] = arr
        if len(dem_cache) > 256:
            dem_cache.popitem(last=False)
    return arr

def fetch_bldg_tile(z, x, y):
    key = (z, x, y)
    if key in bldg_cache:
        bldg_cache.move_to_end(key)
        return bldg_cache[key]
    if active_vec_base or _vec_last_probe_fail == 0.0 or (time.monotonic() - _vec_last_probe_fail) >= _PROBE_COOLDOWN_SEC:
        base = find_vec_base()
    else:
        base = None
    res = (np.zeros((256, 256), dtype=np.float32), np.zeros((256, 256), dtype=np.uint8), 0)
    cache_ok = False
    if base:
        try:
            with urllib.request.urlopen(base.format(z=z, x=x, y=y), timeout=4) as r:
                status_c = getattr(r, "status", 200)
                if status_c == 200:
                    raw = r.read()
                    if raw:
                        res = decode_mvt_tile_raster(raw, 256)
                    cache_ok = True
                elif 400 <= status_c < 500:
                    cache_ok = True
        except urllib.error.HTTPError as he:
            if 400 <= getattr(he, "code", 500) < 500:
                cache_ok = True
        except Exception:
            pass
    if cache_ok:
        bldg_cache[key] = res
        if len(bldg_cache) > 600:
            bldg_cache.popitem(last=False)
    return res

def sample_dem_bilinear(lats, lons):
    """Bilinear sub-pixel DEM interpolation so terrain ridges & valleys don't stair-step."""
    n = 1 << DEM_Z
    xf = (lons + 180.0) / 360.0 * n
    lat_rad = np.radians(np.clip(lats, -85.0, 85.0))
    yf = (1.0 - np.arcsinh(np.tan(lat_rad)) / math.pi) / 2.0 * n
    tx = np.floor(xf).astype(np.int32)
    ty = np.floor(yf).astype(np.int32)
    fx = (xf - tx) * 255.0
    fy = (yf - ty) * 255.0
    x0 = np.clip(np.floor(fx).astype(np.int32), 0, 254)
    y0 = np.clip(np.floor(fy).astype(np.int32), 0, 254)
    wx = (fx - x0).astype(np.float32)
    wy = (fy - y0).astype(np.float32)

    out = np.zeros_like(lats, dtype=np.float32)
    uniq = set(zip(tx.ravel().tolist(), ty.ravel().tolist()))
    for ux, uy in uniq:
        mask = (tx == ux) & (ty == uy)
        tile = fetch_dem_tile(DEM_Z, ux, uy)
        ix, iy = x0[mask], y0[mask]
        a, b = wx[mask], wy[mask]
        v00 = tile[iy, ix]
        v10 = tile[iy, ix + 1]
        v01 = tile[iy + 1, ix]
        v11 = tile[iy + 1, ix + 1]
        out[mask] = (v00 * (1 - a) + v10 * a) * (1 - b) + (v01 * (1 - a) + v11 * a) * b
    return out

def sample_buildings_and_water(lats, lons):
    """Samples 3D building heights (m), local block building density, and open-water mask at z=14."""
    n = 1 << BLDG_Z
    xf = (lons + 180.0) / 360.0 * n
    lat_rad = np.radians(np.clip(lats, -85.0, 85.0))
    yf = (1.0 - np.arcsinh(np.tan(lat_rad)) / math.pi) / 2.0 * n
    tx = np.floor(xf).astype(np.int32)
    ty = np.floor(yf).astype(np.int32)
    px = np.clip(((xf - tx) * 256.0).astype(np.int32), 0, 255)
    py = np.clip(((yf - ty) * 256.0).astype(np.int32), 0, 255)

    bh = np.zeros_like(lats, dtype=np.float32)
    wt = np.zeros_like(lats, dtype=np.uint8)
    tiles_with_bldgs = 0
    uniq = set(zip(tx.ravel().tolist(), ty.ravel().tolist()))
    for ux, uy in uniq:
        mask = (tx == ux) & (ty == uy)
        btile, wtile, cnt = fetch_bldg_tile(BLDG_Z, ux, uy)
        if cnt > 0:
            tiles_with_bldgs += 1
        bh[mask] = btile[py[mask], px[mask]]
        wt[mask] = wtile[py[mask], px[mask]]
    return bh, wt, tiles_with_bldgs

def haversine_km(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 6371.0 * 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))

def cluster_nodes(nodes, radius_km=30.0):
    clusters, used = [], [False] * len(nodes)
    for i in range(len(nodes)):
        if used[i]: continue
        used[i] = True
        grp, q = [nodes[i]], [nodes[i]]
        while q:
            cur = q.pop()
            for j in range(len(nodes)):
                if not used[j] and haversine_km(cur["lat"], cur["lon"], nodes[j]["lat"], nodes[j]["lon"]) <= radius_km:
                    used[j] = True; grp.append(nodes[j]); q.append(nodes[j])
        clusters.append(grp)
    return clusters

def knife_edge_db(v):
    loss = np.zeros_like(v, dtype=np.float32)
    m = v > -0.78
    vm = v[m]
    loss[m] = 6.9 + 20.0 * np.log10(np.sqrt((vm - 0.1) ** 2 + 1.0) + vm - 0.1)
    return np.maximum(loss, 0.0)

def deygout_2edge_loss(dsm_prof, h_tx, h_rx_vec, d_m_vec, ts):
    """
    2-Edge Deygout knife-edge diffraction across (DEM + 3D Buildings):
    Finds the primary dominant ridge/building obstacle AND secondary rooftop/hill obstacle
    between primary peak and street-level receiver!
    """
    d1 = np.outer(d_m_vec, ts)
    d2 = np.outer(d_m_vec, 1.0 - ts)
    curv = (d1 * d2) / (2.0 * REFF_M)
    h_surf = dsm_prof + curv  # shape (N, S)

    los = h_tx * (1.0 - ts)[None, :] + h_rx_vec[:, None] * ts[None, :]
    obs = h_surf - los
    v1_all = obs * np.sqrt((2.0 * d_m_vec[:, None]) / np.maximum(LAMBDA_M * d1 * d2, 1e-3))

    k_idx = np.argmax(v1_all, axis=1)
    row_idx = np.arange(len(d_m_vec))
    vmax1 = v1_all[row_idx, k_idx]
    loss1 = knife_edge_db(vmax1)

    # Secondary obstacle between dominant obstacle k_idx and receiver (captures street-canyon last-block shadowing!)
    loss2 = np.zeros_like(loss1)
    has_primary = (vmax1 > -0.5) & (k_idx < (len(ts) - 3))
    if np.any(has_primary):
        sub_rows = row_idx[has_primary]
        sub_k = k_idx[has_primary]
        tk = ts[sub_k]
        hk = h_surf[sub_rows, sub_k]
        hr = h_rx_vec[sub_rows]
        dm_sub = d_m_vec[sub_rows]

        # Vectorized mask for samples j > k_idx
        j_grid = np.arange(len(ts))[None, :]
        valid_j = j_grid > sub_k[:, None]
        frac = np.where(valid_j, (ts[None, :] - tk[:, None]) / np.maximum(1.0 - tk[:, None], 1e-4), 0.5)
        sub_los = hk[:, None] * (1.0 - frac) + hr[:, None] * frac
        sub_d = dm_sub[:, None] * (1.0 - tk[:, None])
        s1 = np.maximum(sub_d * frac, 1.0)
        s2 = np.maximum(sub_d * (1.0 - frac), 1.0)
        v2_all = np.where(
            valid_j,
            (h_surf[sub_rows] - sub_los) * np.sqrt((2.0 * np.maximum(sub_d, 2.0)) / np.maximum(LAMBDA_M * s1 * s2, 1e-3)),
            -5.0,
        )
        vmax2 = np.max(v2_all, axis=1)
        loss2[has_primary] = knife_edge_db(vmax2) * 0.75

    return loss1 + loss2

def eval_link(a, b, steps=96):
    d_km = haversine_km(a["lat"], a["lon"], b["lat"], b["lon"])
    d_m = max(d_km * 1000.0, 25.0)
    ts = np.linspace(0.0, 1.0, steps, dtype=np.float32)
    lats = a["lat"] + (b["lat"] - a["lat"]) * ts
    lons = a["lon"] + (b["lon"] - a["lon"]) * ts
    dem = sample_dem_bilinear(lats, lons)
    bh, wt, _ = sample_buildings_and_water(lats, lons)
    # Exclude TX/RX own mounting rooftops at endpoints 0 and -1
    bh_mid = bh[1:-1].copy()
    dsm_mid = dem[1:-1] + bh_mid

    tx_agl = 9.0 if any(r in str(a.get("role", "")).lower() for r in ("router", "repeater")) else TX_AGL_M
    rx_agl = 9.0 if any(r in str(b.get("role", "")).lower() for r in ("router", "repeater")) else TX_AGL_M
    h_tx = float(dem[0] + max(bh[0], 0.0) * 0.6) + tx_agl
    h_rx = float(dem[-1] + max(bh[-1], 0.0) * 0.6) + rx_agl

    inner = ts[1:-1]
    ldiff = float(deygout_2edge_loss(dsm_mid[None, :], h_tx, np.array([h_rx], dtype=np.float32), np.array([d_m], dtype=np.float32), inner)[0])
    terrain_only_loss = float(deygout_2edge_loss(dem[1:-1][None, :], h_tx, np.array([h_rx], dtype=np.float32), np.array([d_m], dtype=np.float32), inner)[0])

    water_frac = float(np.mean(wt > 0))
    clutter = BASE_CLUTTER_DB * (1.0 - 0.85 * water_frac)
    fspl = 32.45 + 20.0 * math.log10(FREQ_MHZ) + 20.0 * math.log10(max(d_km, 0.05))
    rssi = DEFAULT_TX_DBM + ANT_GAIN_DB - MISC_LOSS_DB - clutter - fspl - ldiff

    bldg_hits = int(np.sum(bh_mid > 3.0))
    if ldiff < 1.5:
        los_lbl = "Clear LOS"
    elif terrain_only_loss >= ldiff - 2.0:
        los_lbl = "Terrain Obstructed"
    else:
        los_lbl = "3D Building Shadowed"

    if rssi >= -105: tier = "strong"
    elif rssi >= -118: tier = "moderate"
    elif rssi >= -126: tier = "fringe"
    else: tier = "blocked"
    return {
        "type": "Feature",
        "properties": {
            "kind": "link",
            "from": a.get("name") or a.get("id") or "Node A",
            "to": b.get("name") or b.get("id") or "Node B",
            "dist_km": round(d_km, 2),
            "est_rssi": round(rssi, 1),
            "los": los_lbl,
            "bldg_hits": bldg_hits,
            "tier": tier,
        },
        "geometry": {"type": "LineString", "coordinates": [[round(a["lon"], 5), round(a["lat"], 5)], [round(b["lon"], 5), round(b["lat"], 5)]]},
    }

def extract_polygons(cg, lo, hi, tier):
    pts_list, offs_list = cg.filled(lo, hi)
    polys = []
    for pts, offs in zip(pts_list, offs_list):
        rings = []
        for i in range(len(offs) - 1):
            ring = pts[offs[i]:offs[i + 1]]
            if len(ring) < 3: continue
            coords = [[round(float(x), 5), round(float(y), 5)] for x, y in ring]
            if coords[0] != coords[-1]: coords.append(coords[0])
            if len(coords) >= 4: rings.append(coords)
        if rings: polys.append(rings)
    if not polys: return None
    return {"type": "Feature", "properties": {"kind": "coverage", "tier": tier}, "geometry": {"type": "MultiPolygon", "coordinates": polys}}

def box_blur_3x3(arr):
    p = np.pad(arr, 1, mode="edge")
    return (
        p[:-2, :-2] + p[:-2, 1:-1] + p[:-2, 2:] +
        p[1:-1, :-2] + p[1:-1, 1:-1] + p[1:-1, 2:] +
        p[2:, :-2] + p[2:, 1:-1] + p[2:, 2:]
    ) / 9.0

def compute_cluster(nodes):
    mid_lat = sum(n["lat"] for n in nodes) / len(nodes)
    cos_lat = max(math.cos(math.radians(mid_lat)), 0.2)
    pad_lat = MAX_RANGE_KM / 111.32
    pad_lon = MAX_RANGE_KM / (111.32 * cos_lat)

    min_lat, max_lat = min(n["lat"] for n in nodes) - pad_lat, max(n["lat"] for n in nodes) + pad_lat
    min_lon, max_lon = min(n["lon"] for n in nodes) - pad_lon, max(n["lon"] for n in nodes) + pad_lon

    span_y = (max_lat - min_lat) * 111.32
    span_x = (max_lon - min_lon) * 111.32 * cos_lat
    # High-res 300x300 street-scale DSM grid (4x finer cell density than old 160x160!)
    max_dim = 300
    if span_x >= span_y:
        nx = max_dim
        ny = max(96, int(round(max_dim * span_y / max(span_x, 0.1))))
    else:
        ny = max_dim
        nx = max(96, int(round(max_dim * span_x / max(span_y, 0.1))))

    lons = np.linspace(min_lon, max_lon, nx, dtype=np.float32)
    lats = np.linspace(min_lat, max_lat, ny, dtype=np.float32)
    gx, gy = np.meshgrid(lons, lats)

    dem = sample_dem_bilinear(gy, gx)
    bldg_h, water_mask, bldg_tiles = sample_buildings_and_water(gy, gx)
    dsm = dem + bldg_h  # True Digital Surface Model (Topo + 3D Buildings)

    # Local urban canyon density (0..1 neighborhood building occupancy) + indoor penetration
    bldg_occ = box_blur_3x3((bldg_h > 3.0).astype(np.float32))
    local_clutter = (
        BASE_CLUTTER_DB * (1.0 - 0.85 * (water_mask > 0).astype(np.float32))
        + bldg_occ * 8.5                                       # Urban street-canyon scatter loss
        + np.where(bldg_h > 3.5, INDOOR_PEN_DB, 0.0)           # Direct building footprint penetration
    ).astype(np.float32)

    best_rx = np.full((ny, nx), -200.0, dtype=np.float32)
    min_dist = np.full((ny, nx), 999.0, dtype=np.float32)
    ts = np.linspace(0.03, 0.97, 56, dtype=np.float32)  # 56 ray steps to catch narrow street blocks & ridges
    dx_scale, dy_scale = 111.32 * cos_lat, 111.32

    for n in nodes:
        nlat, nlon = float(n["lat"]), float(n["lon"])
        d_km = np.hypot((gx - nlon) * dx_scale, (gy - nlat) * dy_scale)
        min_dist = np.minimum(min_dist, d_km)
        mask = d_km <= MAX_RANGE_KM
        if not np.any(mask):
            continue

        tx_dem = float(sample_dem_bilinear(np.array([nlat], dtype=np.float32), np.array([nlon], dtype=np.float32))[0])
        tx_bh, _, _ = sample_buildings_and_water(np.array([nlat], dtype=np.float32), np.array([nlon], dtype=np.float32))
        is_router = any(r in str(n.get("role", "")).lower() for r in ("router", "repeater"))
        # Roof-mounted / router nodes launch above their mounting building roof
        h_tx = tx_dem + float(tx_bh[0]) * 0.85 + (9.5 if is_router else TX_AGL_M)
        tx_pwr = float(n.get("tx_power", DEFAULT_TX_DBM))

        ty_idx, tx_idx = np.where(mask)
        t_lats, t_lons = gy[ty_idx, tx_idx], gx[ty_idx, tx_idx]
        t_rx_h = dem[ty_idx, tx_idx] + RX_AGL_M  # Street-level handheld / vehicle antenna height
        t_clutter = local_clutter[ty_idx, tx_idx]
        d_m = np.maximum(d_km[ty_idx, tx_idx] * 1000.0, 25.0)

        # Process in chunks of 15,000 rays so peak RAM stays tiny (<80MB)
        CHUNK = 15000
        rx_out = np.empty(len(d_m), dtype=np.float32)
        for c0 in range(0, len(d_m), CHUNK):
            c1 = min(c0 + CHUNK, len(d_m))
            ray_x = (nlon + np.outer(t_lons[c0:c1] - nlon, ts) - min_lon) / max(max_lon - min_lon, 1e-6) * (nx - 1)
            ray_y = (nlat + np.outer(t_lats[c0:c1] - nlat, ts) - min_lat) / max(max_lat - min_lat, 1e-6) * (ny - 1)
            ix = np.clip(np.rint(ray_x).astype(np.int32), 0, nx - 1)
            iy = np.clip(np.rint(ray_y).astype(np.int32), 0, ny - 1)
            prof = dsm[iy, ix]

            ldiff = deygout_2edge_loss(prof, h_tx, t_rx_h[c0:c1], d_m[c0:c1], ts)
            fspl = 32.45 + 20.0 * math.log10(FREQ_MHZ) + 20.0 * np.log10(np.maximum(d_m[c0:c1] / 1000.0, 0.04))
            rx_out[c0:c1] = tx_pwr + ANT_GAIN_DB - MISC_LOSS_DB - t_clutter[c0:c1] - fspl - ldiff

        best_rx[ty_idx, tx_idx] = np.maximum(best_rx[ty_idx, tx_idx], rx_out)

    feats = []
    cg = contourpy.contour_generator(x=lons, y=lats, z=best_rx, fill_type=contourpy.FillType.OuterOffset)
    for lo, hi, tier in [(-126.0, -118.0, "fringe"), (-118.0, -105.0, "moderate"), (-105.0, 0.0, "strong")]:
        f = extract_polygons(cg, lo, hi, tier)
        if f: feats.append(f)

    dead = np.where((min_dist <= DEADSPOT_KM) & (best_rx < -126.0) & (water_mask == 0), 1.0, 0.0).astype(np.float32)
    if np.any(dead > 0.5):
        cg_d = contourpy.contour_generator(x=lons, y=lats, z=dead, fill_type=contourpy.FillType.OuterOffset)
        f_d = extract_polygons(cg_d, 0.5, 1.5, "deadspot")
        if f_d: feats.append(f_d)

    pairs = []
    for i in range(len(nodes)):
        for j in range(i + 1, len(nodes)):
            d = haversine_km(nodes[i]["lat"], nodes[i]["lon"], nodes[j]["lat"], nodes[j]["lon"])
            if d <= 25.0:
                pairs.append((d, nodes[i], nodes[j]))
    pairs.sort(key=lambda x: x[0])
    for _, a, b in pairs[:35]:
        feats.append(eval_link(a, b))
    return feats, bldg_tiles

def run_once(last_hash):
    if not os.path.exists(NODES_PATH):
        return last_hash
    try:
        with open(NODES_PATH, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except Exception:
        return last_hash
    nodes = raw if isinstance(raw, list) else raw.get("nodes", [])
    valid = [
        n for n in nodes
        if isinstance(n.get("lat"), (int, float)) and isinstance(n.get("lon"), (int, float))
        and not (n["lat"] == 0 and n["lon"] == 0)
    ]
    if not valid:
        return last_hash

    sig_payload = json.dumps(
        sorted([(n.get("id"), round(n["lat"], 4), round(n["lon"], 4), n.get("role")) for n in valid])
    ).encode()
    cur_hash = hashlib.sha1(sig_payload).hexdigest()
    if cur_hash == last_hash and os.path.exists(OUT_PATH):
        return last_hash

    t0 = time.time()
    dem_ok = find_dem_base() is not None
    vec_ok = find_vec_base() is not None
    all_feats = []
    total_bldg_tiles = 0
    for grp in cluster_nodes(valid):
        c_feats, bt = compute_cluster(grp)
        all_feats.extend(c_feats)
        total_bldg_tiles += bt

    out_gj = {
        "type": "FeatureCollection",
        "generated": int(time.time()),
        "node_count": len(valid),
        "dem_connected": dem_ok,
        "buildings_3d": vec_ok and total_bldg_tiles > 0,
        "buildings_count": total_bldg_tiles,
        "features": all_feats,
    }
    with open(TMP_PATH, "w", encoding="utf-8") as f:
        json.dump(out_gj, f)
    os.replace(TMP_PATH, OUT_PATH)
    print(f"[RF] Solved {len(valid)} nodes (DEM={dem_ok}, 3D_Bldg_Tiles={total_bldg_tiles}) in {time.time() - t0:.1f}s", flush=True)
    return cur_hash


import sys as _mm_sys, relay_planner as _mm_relay_planner
_mm_relay_planner.start_background_server(_mm_sys.modules[__name__])

def main():
    print("[RF] Starting MeshMaps Topo + 3D Building Street-Level RF Engine (906.875 MHz)...", flush=True)
    if os.path.exists(OUT_PATH):
        try: os.remove(OUT_PATH)  # Force fresh high-res 3D solve on startup
        except Exception: pass
    last_h = None
    while True:
        try:
            last_h = run_once(last_h)
        except Exception as e:
            print(f"[RF] Error: {e}", flush=True)
        time.sleep(10)

if __name__ == "__main__":
    main()