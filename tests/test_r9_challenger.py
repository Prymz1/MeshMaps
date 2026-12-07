import os
import re
import sys
import time
import unittest

from meshtastic.protobuf import mesh_pb2, telemetry_pb2

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge_test_helper import load_bridge_modules

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))


class TestR9Challenger(unittest.TestCase):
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

    def test_cache_preserves_zero_hops_away_and_zero_altitude_with_gps(self):
        addr = "AA:BB:CC:DD:EE:77"
        now_i = int(time.time())

        fr_my = mesh_pb2.FromRadio()
        fr_my.my_info.my_node_num = 0x11223344
        self.mt.CACHE.ingest(addr, fr_my.SerializeToString())

        # Remote direct neighbor at sea level (hops_away=0, altitude=0 with valid GPS, battery=0)
        fr_direct = mesh_pb2.FromRadio()
        ni = fr_direct.node_info
        ni.num = 0x22334455
        ni.user.id = "!22334455"
        ni.user.long_name = "Sea Level Direct"
        ni.user.short_name = "SEA0"
        ni.position.latitude_i = 431500000
        ni.position.longitude_i = -776100000
        ni.position.altitude = 0
        ni.position.precision_bits = 32
        ni.hops_away = 0
        ni.device_metrics.battery_level = 0
        ni.device_metrics.voltage = 3.20
        ni.last_heard = now_i
        self.assertTrue(ni.HasField("hops_away"))
        self.assertTrue(ni.position.HasField("altitude"))
        self.mt.CACHE.ingest(addr, fr_direct.SerializeToString())

        # Remote GPS-less node with Null-Island coords (0,0), precision_bits=0, battery=101 (external power)
        fr_ext = mesh_pb2.FromRadio()
        ni2 = fr_ext.node_info
        ni2.num = 0x33445566
        ni2.user.id = "!33445566"
        ni2.user.long_name = "Bench USB Node"
        ni2.user.short_name = "USB1"
        ni2.position.latitude_i = 0
        ni2.position.longitude_i = 0
        ni2.position.altitude = 0
        ni2.position.precision_bits = 0
        ni2.device_metrics.battery_level = 101
        ni2.last_heard = now_i
        self.mt.CACHE.ingest(addr, fr_ext.SerializeToString())

        self.mt.CACHE.mark_complete(addr)
        payload = self.mt.build_all_nodes_payload()
        by_id = {n["id"]: n for n in payload["nodes"]}

        direct = by_id.get("!22334455")
        self.assertIsNotNone(direct)
        self.assertEqual(
            direct.get("hopsAway"),
            0,
            "Cached NodeInfo with explicit hops_away=0 (Direct) must preserve hopsAway=0",
        )
        self.assertEqual(
            direct.get("alt"),
            0,
            "Cached Position with explicit altitude=0 and valid GPS must preserve alt=0",
        )
        self.assertEqual(direct.get("battery"), 0)
        self.assertFalse(direct.get("extPower"))
        self.assertEqual(direct.get("precisionBits"), 32)

        usb_node = by_id.get("!33445566")
        self.assertIsNotNone(usb_node)
        self.assertEqual(usb_node.get("battery"), 100)
        self.assertTrue(usb_node.get("extPower"))
        self.assertIsNone(usb_node.get("lat"))
        self.assertIsNone(usb_node.get("lon"))
        self.assertIsNone(usb_node.get("precisionBits"))

    def test_mobile_www_staging_in_sync(self):
        static_chat = os.path.join(REPO_ROOT, "mobile", "static", "mobile-chat.html")
        www_chat = os.path.join(REPO_ROOT, "mobile", "www", "mobile-chat.html")
        www_native = os.path.join(REPO_ROOT, "mobile", "www", "mobile-native.js")
        rf_worker = os.path.join(REPO_ROOT, "ui", "rf-worker.js")
        rf_desktop = os.path.join(REPO_ROOT, "ui", "rf-desktop.js")

        with open(static_chat, "r", encoding="utf-8") as f:
            static_html = f.read()
        with open(www_chat, "r", encoding="utf-8") as f:
            www_html = f.read()
        with open(www_native, "r", encoding="utf-8") as f:
            native_js = f.read()

        self.assertIn("mcNodeDetailModal", www_html, "mobile/www/mobile-chat.html is stale (missing #mcNodeDetailModal); run build-web.mjs")
        self.assertIn("renderNodeDetailContent", www_html, "mobile/www/mobile-chat.html is stale (missing renderNodeDetailContent)")
        self.assertEqual(www_html, static_html, "mobile/www/mobile-chat.html must match mobile/static/mobile-chat.html")
        self.assertIn("getMapState", native_js, "mobile/www/mobile-native.js is stale (missing MeshMapsNative.getMapState)")
        self.assertIn("mmFrameChat", native_js, "mobile/www/mobile-native.js is stale (missing #mmFrameChat Android back handling)")
        self.assertGreater(os.path.getsize(rf_worker), 10000)
        self.assertGreater(os.path.getsize(rf_desktop), 10000)

    def test_r9_node_detail_mjs_lux_wire_tag_matches_protobuf(self):
        self.assertEqual(telemetry_pb2.EnvironmentMetrics.DESCRIPTOR.fields_by_name["lux"].number, 9)
        self.assertEqual(telemetry_pb2.EnvironmentMetrics.DESCRIPTOR.fields_by_name["uv_lux"].number, 12)
        test_mjs = os.path.join(REPO_ROOT, "tests", "test_r9_node_detail.mjs")
        with open(test_mjs, "r", encoding="utf-8") as f:
            src = f.read()
        self.assertIsNone(
            re.search(r"encodeWireFieldFloat32\(\s*12\s*,[^)]*\)\s*,\s*//\s*lux\b", src),
            "tests/test_r9_node_detail.mjs encodes lux at field 12 (uv_lux) instead of field 9 (lux)",
        )

    def test_agents_guardrails(self):
        lf_files = [
            os.path.join(REPO_ROOT, "bridge", "mesh_talker.py"),
            os.path.join(REPO_ROOT, "mobile", "static", "mobile-chat.html"),
            os.path.join(REPO_ROOT, "mobile", "src", "meshtastic-proto.ts"),
            os.path.join(REPO_ROOT, "mobile", "src", "ble-radio-manager.ts"),
            os.path.join(REPO_ROOT, "mobile", "src", "native-entry.ts"),
            os.path.join(REPO_ROOT, "ui", "rf-worker.js"),
            os.path.join(REPO_ROOT, "ui", "rf-desktop.js"),
            os.path.join(REPO_ROOT, "tests", "test_r9_challenger.py"),
            os.path.join(REPO_ROOT, "tests", "test_r9_challenger.mjs"),
        ]
        for p in lf_files:
            with open(p, "rb") as f:
                raw = f.read()
            self.assertFalse(raw.startswith(b"\xef\xbb\xbf"), f"UTF-8 BOM found in {p}")
            self.assertNotIn(b"\r\n", raw, f"CRLF found in {p}")

        with open(os.path.join(REPO_ROOT, "bridge", "mesh_talker.py"), "r", encoding="utf-8") as f:
            mt_src = f.read()
        with open(os.path.join(REPO_ROOT, "bridge", "meshweb_hub.py"), "r", encoding="utf-8") as f:
            hub_src = f.read()
        with open(os.path.join(REPO_ROOT, "mobile", "src", "ble-radio-manager.ts"), "r", encoding="utf-8") as f:
            ble_src = f.read()
        with open(os.path.join(REPO_ROOT, "mobile", "static", "mobile-chat.html"), "r", encoding="utf-8") as f:
            chat_src = f.read()
        with open(os.path.join(REPO_ROOT, "ui", "index.html"), "r", encoding="utf-8") as f:
            ui_src = f.read()
        with open(os.path.join(REPO_ROOT, "ui", "style.json"), "r", encoding="utf-8") as f:
            style_src = f.read()

        self.assertRegex(mt_src, r"COOLDOWN_SEC\s*=\s*34(?:\.0)?\b")
        self.assertRegex(ble_src, r"export\s+const\s+COOLDOWN_SEC\s*=\s*34\b")
        self.assertIn("4403", mt_src)
        self.assertIn("4403", ble_src)
        self.assertIn(":8080", style_src)

        for disallowed in ("8450", "meshmaps-meshtastic-web"):
            self.assertNotIn(disallowed, ui_src)
            self.assertNotIn(disallowed, mt_src)
            self.assertNotIn(disallowed, chat_src)

        for cdn in ("cdn.jsdelivr.net", "unpkg.com", "cdnjs.cloudflare.com", "fonts.googleapis.com", "fonts.gstatic.com"):
            self.assertNotIn(cdn, chat_src)
            self.assertNotIn(cdn, ui_src)

        self.assertNotIn('self.headers.get("Origin")', mt_src)
        self.assertNotIn('self.headers.get("Origin")', hub_src)


if __name__ == "__main__":
    unittest.main()
