import base64
import io
import json
import os
import sys
import time
import unittest
from types import SimpleNamespace

from meshtastic.protobuf import (
    channel_pb2,
    localonly_pb2,
    mesh_pb2,
    portnums_pb2,
    telemetry_pb2,
)

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge_test_helper import load_bridge_modules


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


class _MockLocalNode:
    def __init__(self):
        ch0 = channel_pb2.Channel()
        ch0.index = 0
        ch0.role = 1
        ch0.settings.name = "LongFast"
        ch0.settings.psk = b"\x01"
        self.channels = [ch0]
        self.localConfig = localonly_pb2.LocalConfig()
        self.moduleConfig = localonly_pb2.LocalModuleConfig()
        self.admin_calls = []

    def setFavorite(self, nodeId):
        self.admin_calls.append(("favoriteNode", int(nodeId)))

    def removeFavorite(self, nodeId):
        self.admin_calls.append(("unfavoriteNode", int(nodeId)))

    def setIgnored(self, nodeId):
        self.admin_calls.append(("ignoreNode", int(nodeId)))

    def removeIgnored(self, nodeId):
        self.admin_calls.append(("unignoreNode", int(nodeId)))


class _MockIface:
    def __init__(self, my_num=0x11223344, nodes_by_num=None):
        self._my_num = my_num
        self.localNode = _MockLocalNode()
        self.nodesByNum = nodes_by_num if nodes_by_num is not None else {}

    def getMyNodeInfo(self):
        return {"num": self._my_num}


def _make_node_info_from_radio(
    num,
    long_name,
    short_name,
    lat_i=431500000,
    lon_i=-776100000,
    alt=150,
    sats_in_view=0,
    precision_bits=0,
    public_key=b"",
    is_licensed=False,
    is_unmessagable=False,
    is_ignored=False,
    is_key_manually_verified=False,
    is_favorite=False,
    via_mqtt=False,
    hw_model=43,
    role=0,
    snr=6.5,
    hops_away=1,
    last_heard=None,
):
    fr = mesh_pb2.FromRadio()
    ni = fr.node_info
    ni.num = int(num)
    ni.user.id = f"!{int(num):08x}"
    ni.user.long_name = long_name
    ni.user.short_name = short_name
    ni.user.hw_model = hw_model
    ni.user.role = role
    if public_key:
        ni.user.public_key = public_key
    if is_licensed:
        ni.user.is_licensed = True
    if is_unmessagable and hasattr(ni.user, "is_unmessagable"):
        ni.user.is_unmessagable = True
    if lat_i or lon_i:
        ni.position.latitude_i = int(lat_i)
        ni.position.longitude_i = int(lon_i)
        ni.position.altitude = int(alt)
    if sats_in_view:
        ni.position.sats_in_view = int(sats_in_view)
    if precision_bits:
        ni.position.precision_bits = int(precision_bits)
    if is_ignored and hasattr(ni, "is_ignored"):
        ni.is_ignored = True
    if is_key_manually_verified and hasattr(ni, "is_key_manually_verified"):
        ni.is_key_manually_verified = True
    if is_favorite and hasattr(ni, "is_favorite"):
        ni.is_favorite = True
    if via_mqtt and hasattr(ni, "via_mqtt"):
        ni.via_mqtt = True
    ni.snr = float(snr)
    ni.hops_away = int(hops_away)
    ni.last_heard = int(last_heard or time.time())
    return fr.SerializeToString()


def _make_my_info_from_radio(my_num):
    fr = mesh_pb2.FromRadio()
    fr.my_info.my_node_num = int(my_num)
    return fr.SerializeToString()


def _make_telemetry_from_radio(
    from_num,
    pkt_id,
    rx_time=None,
    rx_snr=0.0,
    rx_rssi=0,
    env_kwargs=None,
    dev_kwargs=None,
):
    tel = telemetry_pb2.Telemetry()
    tel.time = int(rx_time or time.time())
    if env_kwargs is not None:
        em = tel.environment_metrics
        for k, v in env_kwargs.items():
            if hasattr(em, k):
                setattr(em, k, v)
    if dev_kwargs is not None:
        dm = tel.device_metrics
        for k, v in dev_kwargs.items():
            if hasattr(dm, k):
                setattr(dm, k, v)

    fr = mesh_pb2.FromRadio()
    mp = fr.packet
    setattr(mp, "from", int(from_num))
    mp.to = 0xFFFFFFFF
    mp.id = int(pkt_id)
    mp.rx_time = int(rx_time or time.time())
    if rx_snr:
        mp.rx_snr = float(rx_snr)
    if rx_rssi:
        mp.rx_rssi = int(rx_rssi)
    mp.hop_start = 4
    mp.hop_limit = 3
    mp.relay_node = 0x5A
    mp.decoded.portnum = portnums_pb2.PortNum.TELEMETRY_APP
    mp.decoded.payload = tel.SerializeToString()
    return fr.SerializeToString()


def _make_neighborinfo_from_radio(origin_num, neighbor_pairs, pkt_id=9100):
    nb = mesh_pb2.NeighborInfo()
    nb.node_id = int(origin_num)
    for nid_num, snr_val in neighbor_pairs:
        item = nb.neighbors.add()
        item.node_id = int(nid_num)
        item.snr = float(snr_val)
    fr = mesh_pb2.FromRadio()
    mp = fr.packet
    setattr(mp, "from", int(origin_num))
    mp.to = 0xFFFFFFFF
    mp.id = int(pkt_id)
    mp.rx_time = int(time.time())
    mp.decoded.portnum = getattr(portnums_pb2.PortNum, "NEIGHBORINFO_APP", 71)
    mp.decoded.payload = nb.SerializeToString()
    return fr.SerializeToString()


class TestR9NodeDetailBridge(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mt, cls.hub = load_bridge_modules()
        cls.hub.wrap_http_handler(cls.mt.MeshMapsHandler)

    def setUp(self):
        with self.mt.lock:
            self.mt.sessions.clear()
            self.mt.active_addr = None
            self.mt._LATEST_MAP_STATE.clear()
            self.mt._LATEST_MAP_STATE.update({"updated": 0, "nodes": [], "localGps": {}})
        with self.mt.CACHE._lock:
            self.mt.CACHE.data.clear()
            self.mt.CACHE._dirty = True
        self.mt.CACHE.flush_disk()
        self.mt.LIVE_PACKET_META.clear()
        self.mt.POWER_METRICS_LIVE.clear()
        if hasattr(self.mt, "ENV_METRICS_LIVE"):
            self.mt.ENV_METRICS_LIVE.clear()
        self.mt.NEIGHBOR_LINKS.clear()
        with self.mt.TRACES._lock:
            self.mt.TRACES.traces.clear()
            self.mt.TRACES.pending.clear()
            self.mt.TRACES._flush_locked()
        with self.mt._PWR_LOCK:
            self.mt._POWER_HISTORY_DATA.clear()
            self.mt._POWER_HISTORY_LOADED = True
            self.mt._POWER_HISTORY_DIRTY = False
        if os.path.exists(self.mt.NODES_OUT):
            os.remove(self.mt.NODES_OUT)
        with self.hub._lock:
            self.hub._chat_store.clear()
            self.hub._raw_cfg_by_addr.clear()
            self.hub._ifaces_by_addr.clear()
            self.hub._status_hint.clear()

    def _request(self, method, path, body=None):
        data = json.dumps(body).encode("utf-8") if body is not None else b""
        hdrs = f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n"
        if data:
            hdrs += f"Content-Type: application/json\r\nContent-Length: {len(data)}\r\n"
        hdrs += "Connection: close\r\n\r\n"
        sock = _InProcessSock(hdrs.encode("ascii") + data)
        cls_srv = type("Srv", (), {"server_name": "127.0.0.1", "server_port": 8651})()
        self.mt.MeshMapsHandler(sock, ("127.0.0.1", 55555), cls_srv)
        raw_resp = sock.wfile.getvalue()
        head_b, _, body_b = raw_resp.partition(b"\r\n\r\n")
        status_line = head_b.split(b"\r\n", 1)[0].decode("ascii", errors="replace")
        code = int(status_line.split()[1])
        txt = body_b.decode("utf-8", errors="replace")
        try:
            parsed = json.loads(txt)
        except Exception:
            parsed = txt
        return code, parsed

    def _attach_session(self, iface, addr="AA:BB:CC:DD:EE:99", name="TestRadioR9"):
        with self.mt.lock:
            self.mt.active_addr = addr
            self.mt.sessions[addr] = {
                "iface": iface,
                "info": {"name": name, "address": addr, "type": "ble"},
                "started": time.time(),
            }
        with self.hub._lock:
            self.hub._status_hint["connected"] = True
            self.hub._status_hint["active_addr"] = addr
            self.hub._ifaces_by_addr[addr] = iface
        orig_alive = self.mt._iface_alive
        self.mt._iface_alive = lambda ifc: ifc is iface
        return orig_alive

    def test_proto3_non_optional_fields_safe_and_zero_temp_preserved(self):
        addr = "AA:BB:CC:DD:EE:01"
        now_i = int(time.time())
        pk = b"\xAA" * 32
        pk_b64 = base64.b64encode(pk).decode("ascii")

        self.mt.CACHE.ingest(addr, _make_my_info_from_radio(0x11223344))
        self.mt.CACHE.ingest(
            addr,
            _make_node_info_from_radio(
                0x11223344,
                "Local Base",
                "BASE",
                lat_i=431500000,
                lon_i=-776100000,
                alt=155,
                sats_in_view=12,
                precision_bits=32,
                last_heard=now_i,
            ),
        )
        self.mt.CACHE.ingest(
            addr,
            _make_node_info_from_radio(
                0x55667788,
                "Roof Relay",
                "ROOF",
                lat_i=431900000,
                lon_i=-775700000,
                alt=210,
                sats_in_view=11,
                precision_bits=14,
                public_key=pk,
                is_licensed=True,
                is_unmessagable=True,
                is_ignored=False,
                is_key_manually_verified=True,
                is_favorite=True,
                via_mqtt=True,
                hw_model=43,
                role=2,
                snr=8.5,
                hops_away=1,
                last_heard=now_i,
            ),
        )
        # GPS-less node in CACHE should appear in /api/nodes with full metadata
        self.mt.CACHE.ingest(
            addr,
            _make_node_info_from_radio(
                0x66778899,
                "NoGPS Sensor",
                "SENS",
                lat_i=0,
                lon_i=0,
                alt=0,
                public_key=b"\xCC" * 32,
                is_ignored=True,
                is_favorite=True,
                via_mqtt=True,
                last_heard=now_i,
            ),
        )

        # Ingest TELEMETRY_APP with environment_metrics (temperature=0.0 must NOT be dropped) and rx_rssi=-78
        self.mt.CACHE.ingest(
            addr,
            _make_telemetry_from_radio(
                0x55667788,
                pkt_id=7001,
                rx_time=now_i - 600,
                rx_snr=8.25,
                rx_rssi=-78,
                env_kwargs={
                    "temperature": 0.0,
                    "relative_humidity": 52.5,
                    "barometric_pressure": 1013.25,
                    "gas_resistance": 12345.0,
                    "iaq": 45,
                    "lux": 250.0,
                    "wind_speed": 3.5,
                    "wind_direction": 180,
                    "voltage": 3.72,
                    "current": 15.2,
                },
            ),
        )
        # Follow-up packet with rx_rssi=0 must preserve previous rx_rssi=-78 and record powerHistory
        self.mt.CACHE.ingest(
            addr,
            _make_telemetry_from_radio(
                0x55667788,
                pkt_id=7002,
                rx_time=now_i,
                rx_snr=9.0,
                rx_rssi=0,
                dev_kwargs={
                    "battery_level": 85,
                    "voltage": 4.05,
                    "channel_utilization": 12.4,
                    "air_util_tx": 1.8,
                    "uptime_seconds": 3600,
                },
            ),
        )
        self.mt.CACHE.ingest(addr, _make_neighborinfo_from_radio(0x55667788, [(0x11223344, 7.5)]))
        self.mt.TRACES.record(0x11223344, 0x55667788, [], snr_towards=[8.0], route_back=[])
        self.mt.CACHE.mark_complete(addr)
        self.mt.CACHE.flush_disk()

        with self.mt.lock:
            self.mt.preferred_addr = addr
        self.mt.dump_maps(None)

        code_n, nodes_res = self._request("GET", "/api/nodes")
        self.assertEqual(code_n, 200)
        self.assertTrue(nodes_res["ok"])
        by_id = {n["id"]: n for n in nodes_res["nodes"]}

        self.assertIn("!55667788", by_id)
        self.assertIn("!66778899", by_id)

        roof = by_id["!55667788"]
        self.assertEqual(roof.get("publicKey"), pk_b64)
        self.assertIs(roof.get("isLicensed"), True)
        self.assertIs(roof.get("isUnmessagable"), True)
        self.assertIs(roof.get("isKeyManuallyVerified"), True)
        self.assertIs(roof.get("isFavorite"), True)
        self.assertIs(roof.get("viaMqtt"), True)
        self.assertIs(roof.get("isIgnored"), False)
        self.assertEqual(roof.get("satsInView"), 11)
        self.assertEqual(roof.get("precisionBits"), 14)
        self.assertEqual(roof.get("rssi"), -78, "rx_rssi=-78 must be preserved when later packet has rx_rssi=0")
        self.assertEqual(roof.get("relayNode"), 0x5A)
        self.assertTrue(isinstance(roof.get("powerHistory"), list) and len(roof["powerHistory"]) >= 1)

        em = roof.get("environmentMetrics")
        self.assertIsInstance(em, dict)
        self.assertEqual(em.get("temperature"), 0.0, "Zero temperature reading (0.0 C) must be preserved")
        self.assertAlmostEqual(em.get("relativeHumidity"), 52.5, places=2)
        self.assertAlmostEqual(em.get("barometricPressure"), 1013.25, places=2)
        self.assertEqual(em.get("iaq"), 45)
        self.assertAlmostEqual(em.get("gasResistance"), 12345.0, places=1)
        self.assertAlmostEqual(em.get("lux"), 250.0, places=1)
        self.assertAlmostEqual(em.get("windSpeed"), 3.5, places=1)
        self.assertEqual(em.get("windDirection"), 180)

        sens = by_id["!66778899"]
        self.assertEqual(sens.get("publicKey"), base64.b64encode(b"\xCC" * 32).decode("ascii"))
        self.assertIs(sens.get("isIgnored"), True)
        self.assertIs(sens.get("isFavorite"), True)
        self.assertIs(sens.get("viaMqtt"), True)

        code_m, map_res = self._request("GET", "/api/map-state")
        self.assertEqual(code_m, 200)
        map_by_id = {n["id"]: n for n in map_res["nodes"]}
        self.assertIn("!55667788", map_by_id)
        m_roof = map_by_id["!55667788"]
        self.assertEqual(m_roof.get("publicKey"), pk_b64)
        self.assertEqual(m_roof.get("rssi"), -78)
        self.assertEqual(m_roof.get("satsInView"), 11)
        self.assertEqual(m_roof.get("precisionBits"), 14)
        self.assertIs(m_roof.get("isFavorite"), True)
        self.assertIs(m_roof.get("viaMqtt"), True)
        self.assertIs(m_roof.get("isIgnored"), False)
        self.assertIs(m_roof.get("isLicensed"), True)
        self.assertIs(m_roof.get("isUnmessagable"), True)
        self.assertIs(m_roof.get("isKeyManuallyVerified"), True)
        self.assertIsInstance(m_roof.get("environmentMetrics"), dict)
        self.assertEqual(m_roof["environmentMetrics"].get("temperature"), 0.0)
        self.assertIn("!55667788", map_res.get("neighbors", {}))
        self.assertIn("!11223344->!55667788", map_res.get("traces", {}))

    def test_live_iface_nodesByNum_enrichment_and_fallback_satsInView(self):
        now_i = int(time.time())
        pk_bytes = b"\xBB" * 32
        pk_str = base64.b64encode(b"\xDD" * 32).decode("ascii")
        nodes_by_num = {
            0x11223344: {
                "num": 0x11223344,
                "user": {
                    "id": "!11223344",
                    "longName": "Local Primary",
                    "shortName": "LOC",
                    "hwModel": "HELTEC_V3",
                    "role": "CLIENT_BASE",
                    "publicKey": pk_bytes,
                    "isLicensed": True,
                    "isUnmessagable": False,
                },
                "position": {
                    "latitude": 43.15,
                    "longitude": -77.61,
                    "altitude": 150,
                    "satsInView": 10,
                    "precisionBits": 32,
                },
                "deviceMetrics": {"batteryLevel": 95, "voltage": 4.18, "channelUtilization": 8.0, "airUtilTx": 1.1},
                "rssi": -42,
                "isKeyManuallyVerified": True,
                "lastHeard": now_i,
            },
            0x77889900: {
                "num": 0x77889900,
                "user": {
                    "id": "!77889900",
                    "longName": "Remote Live",
                    "shortName": "REM",
                    "hwModel": "T_ECHO",
                    "role": "ROUTER",
                    "publicKey": pk_str,
                    "isLicensed": False,
                    "isUnmessagable": True,
                },
                "position": {
                    "latitude": 43.18,
                    "longitude": -77.59,
                    "altitude": 220,
                    "satsInView": 9,
                    "precisionBits": 13,
                },
                "snr": 5.5,
                "rssi": -88,
                "hopsAway": 2,
                "isFavorite": True,
                "isIgnored": False,
                "viaMqtt": False,
                "isKeyManuallyVerified": True,
                "environmentMetrics": {"temperature": 19.4, "relativeHumidity": 48.0, "iaq": 62},
                "lastHeard": now_i,
            },
        }
        iface = _MockIface(my_num=0x11223344, nodes_by_num=nodes_by_num)
        orig_alive = self._attach_session(iface)
        try:
            self.mt.dump_maps(iface)
            code_n, nodes_res = self._request("GET", "/api/nodes")
            self.assertEqual(code_n, 200)
            by_id = {n["id"]: n for n in nodes_res["nodes"]}

            loc = by_id["!11223344"]
            self.assertEqual(loc.get("publicKey"), base64.b64encode(pk_bytes).decode("ascii"))
            self.assertIs(loc.get("isLicensed"), True)
            self.assertIs(loc.get("isKeyManuallyVerified"), True)
            self.assertEqual(loc.get("satsInView"), 10)
            self.assertEqual(loc.get("precisionBits"), 32)
            self.assertEqual(loc.get("rssi"), -42)

            rem = by_id["!77889900"]
            self.assertEqual(rem.get("publicKey"), pk_str)
            self.assertIs(rem.get("isUnmessagable"), True)
            self.assertIs(rem.get("isKeyManuallyVerified"), True)
            self.assertIs(rem.get("isFavorite"), True)
            self.assertIs(rem.get("isIgnored"), False)
            self.assertEqual(rem.get("satsInView"), 9)
            self.assertEqual(rem.get("precisionBits"), 13)
            self.assertEqual(rem.get("rssi"), -88)
            self.assertEqual((rem.get("environmentMetrics") or {}).get("temperature"), 19.4)
            self.assertEqual((rem.get("environmentMetrics") or {}).get("iaq"), 62)

            # Fallback act_id node (my_num not in nodesByNum and not in CACHE) must expose satsInView
            iface_empty = _MockIface(my_num=0x22334455, nodes_by_num={})
            merged_fb, _, _, act_id, _, _, _ = self.mt._collect_nodes_merged(iface_empty, include_without_gps=True)
            self.assertIn("!22334455", merged_fb)
            self.assertIn("satsInView", merged_fb["!22334455"])
        finally:
            self.mt._iface_alive = orig_alive

    def test_node_admin_ignore_and_favorite_persist_without_stale_cache_revert(self):
        addr = "AA:BB:CC:DD:EE:88"
        now_i = int(time.time())
        target_num = 0x55667788

        # Seed node in CACHE with is_ignored=True and is_favorite=True to verify unignore/unfavorite cannot revert!
        self.mt.CACHE.ingest(addr, _make_my_info_from_radio(0x11223344))
        self.mt.CACHE.ingest(
            addr,
            _make_node_info_from_radio(
                target_num,
                "Peer Target",
                "PEER",
                lat_i=431600000,
                lon_i=-776200000,
                is_ignored=True,
                is_favorite=True,
                last_heard=now_i,
            ),
        )
        self.mt.CACHE.mark_complete(addr)
        self.mt.CACHE.flush_disk()

        nodes_by_num = {
            0x11223344: {
                "num": 0x11223344,
                "user": {"id": "!11223344", "longName": "Local", "shortName": "LOC", "role": "CLIENT"},
                "position": {"latitude": 43.15, "longitude": -77.61},
                "lastHeard": now_i,
            },
            target_num: {
                "num": target_num,
                "user": {"id": "!55667788", "longName": "Peer Target", "shortName": "PEER", "role": "CLIENT"},
                "position": {"latitude": 43.16, "longitude": -77.62},
                "isIgnored": False,
                "isFavorite": False,
                "lastHeard": now_i,
            },
        }
        iface = _MockIface(my_num=0x11223344, nodes_by_num=nodes_by_num)
        orig_alive = self._attach_session(iface, addr=addr)
        try:
            # 0. Even before node-admin, explicit False in primary iface.nodesByNum must not revert to stale True in CACHE
            self.mt.dump_maps(iface)
            _, nodes_init = self._request("GET", "/api/nodes")
            peer_init = next(n for n in nodes_init["nodes"] if n["id"] == "!55667788")
            self.assertIs(peer_init["isIgnored"], False, "Primary iface.nodesByNum isIgnored=False must override stale CACHE True")
            self.assertIs(peer_init["isFavorite"], False, "Primary iface.nodesByNum isFavorite=False must override stale CACHE True")

            # Reset live flags to True before exercising unignoreNode / unfavoriteNode
            nodes_by_num[target_num]["isIgnored"] = True
            nodes_by_num[target_num]["isFavorite"] = True

            # 1. unignoreNode -> immediately False in /api/nodes, /api/map-state, and CACHE (no stale True revert)
            code, res = self._request("POST", "/api/node-admin", {"action": "unignoreNode", "nodeId": "!55667788", "nodeNum": target_num})
            self.assertEqual(code, 200)
            self.assertTrue(res["ok"])
            self.assertIn(("unignoreNode", target_num), iface.localNode.admin_calls)

            self.mt.dump_maps(iface)
            _, nodes_res2 = self._request("GET", "/api/nodes")
            peer2 = next(n for n in nodes_res2["nodes"] if n["id"] == "!55667788")
            self.assertIs(peer2["isIgnored"], False, "unignoreNode must immediately set isIgnored=False in /api/nodes")

            _, map_res2 = self._request("GET", "/api/map-state")
            m_peer2 = next(n for n in map_res2["nodes"] if n["id"] == "!55667788")
            self.assertIs(m_peer2["isIgnored"], False, "unignoreNode must immediately set isIgnored=False in /api/map-state")

            fr_chk_unign = mesh_pb2.FromRadio()
            fr_chk_unign.ParseFromString(base64.b64decode(self.mt.CACHE.data[addr]["nodes"][str(target_num)]))
            self.assertFalse(bool(getattr(fr_chk_unign.node_info, "is_ignored", False)))

            # 2. ignoreNode -> immediately True in /api/nodes and CACHE
            code, res = self._request("POST", "/api/node-admin", {"action": "ignoreNode", "nodeId": "!55667788", "nodeNum": target_num})
            self.assertEqual(code, 200)
            self.assertTrue(res["ok"])
            self.assertIn(("ignoreNode", target_num), iface.localNode.admin_calls)

            _, nodes_res = self._request("GET", "/api/nodes")
            peer = next(n for n in nodes_res["nodes"] if n["id"] == "!55667788")
            self.assertIs(peer["isIgnored"], True)

            fr_chk = mesh_pb2.FromRadio()
            fr_chk.ParseFromString(base64.b64decode(self.mt.CACHE.data[addr]["nodes"][str(target_num)]))
            self.assertTrue(bool(getattr(fr_chk.node_info, "is_ignored", False)))

            # 3. unfavoriteNode -> immediately False in /api/nodes, /api/map-state, and CACHE (no stale True revert)
            code, _ = self._request("POST", "/api/node-admin", {"action": "unfavoriteNode", "nodeId": "!55667788", "nodeNum": target_num})
            self.assertEqual(code, 200)
            self.mt.dump_maps(iface)
            _, nodes_unfav = self._request("GET", "/api/nodes")
            self.assertIs(next(n for n in nodes_unfav["nodes"] if n["id"] == "!55667788")["isFavorite"], False)
            _, map_unfav = self._request("GET", "/api/map-state")
            self.assertIs(next(n for n in map_unfav["nodes"] if n["id"] == "!55667788")["isFavorite"], False)

            # 4. favoriteNode -> immediately True in /api/nodes
            code, _ = self._request("POST", "/api/node-admin", {"action": "favoriteNode", "nodeId": "!55667788", "nodeNum": target_num})
            self.assertEqual(code, 200)
            _, nodes_fav = self._request("GET", "/api/nodes")
            self.assertIs(next(n for n in nodes_fav["nodes"] if n["id"] == "!55667788")["isFavorite"], True)
        finally:
            self.mt._iface_alive = orig_alive


if __name__ == "__main__":
    unittest.main(verbosity=2)
