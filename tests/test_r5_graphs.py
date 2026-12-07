import json
import os
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge_test_helper import REPO_ROOT, load_bridge_modules


class TestR5GraphsAndPowerHistory(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mt, cls.hub = load_bridge_modules()
        import trace_history as th
        cls.th = th

    def test_sanitize_power_samples_collapses_same_ts_ping_pong(self):
        base_ts = 1796541640
        ping_pong = [
            {"ts": base_ts, "pct": 100, "v": 4.113 if (i % 2 == 0) else 4.165, "chUtil": 12.1}
            for i in range(96)
        ]
        cleaned = self.mt._sanitize_power_samples(ping_pong)
        self.assertEqual(len(cleaned), 1)
        self.assertEqual(cleaned[0]["ts"], base_ts)
        self.assertEqual(cleaned[0]["v"], 4.165)

    def test_load_power_history_repairs_corrupted_file_and_dedups_future_samples(self):
        orig_file = self.mt.POWER_HISTORY_FILE
        orig_loaded = self.mt._POWER_HISTORY_LOADED
        orig_dirty = self.mt._POWER_HISTORY_DIRTY
        orig_data = dict(self.mt._POWER_HISTORY_DATA)
        try:
            with tempfile.TemporaryDirectory() as td:
                tmp_path = os.path.join(td, "power-history.json")
                base_ts = int(time.time()) - 1000
                corrupted = {
                    "AA:BB:CC:DD:EE:FF": {
                        "!15bd0c0b": [
                            {"ts": base_ts, "pct": 100, "v": 4.113 if (i % 2 == 0) else 4.165}
                            for i in range(96)
                        ]
                    }
                }
                with open(tmp_path, "w", encoding="utf-8") as f:
                    json.dump(corrupted, f)
                self.mt.POWER_HISTORY_FILE = tmp_path
                self.mt._POWER_HISTORY_LOADED = False
                self.mt._POWER_HISTORY_DIRTY = False
                self.mt._POWER_HISTORY_DATA = {}

                # Trigger load + multiple same-ts calls simulating cache vs live ping-pong
                self.mt._record_power_sample("AA:BB:CC:DD:EE:FF", "!15bd0c0b", base_ts, pct=100, v=4.113)
                self.mt._record_power_sample("AA:BB:CC:DD:EE:FF", "!15bd0c0b", base_ts, pct=100, v=4.165)
                hist = self.mt._get_power_history_for_node("AA:BB:CC:DD:EE:FF", "!15bd0c0b")
                self.assertEqual(len({s["ts"] for s in hist}), len(hist))
                self.assertTrue(all(hist[i]["ts"] > hist[i - 1]["ts"] for i in range(1, len(hist))))
                self.assertLessEqual(len(hist), 2)
        finally:
            self.mt.POWER_HISTORY_FILE = orig_file
            self.mt._POWER_HISTORY_LOADED = orig_loaded
            self.mt._POWER_HISTORY_DIRTY = orig_dirty
            self.mt._POWER_HISTORY_DATA = orig_data

    def test_trace_history_includes_live_in_progress_sweep_with_valid_score(self):
        with self.th._lock:
            orig_sw = self.th._active_sweep
            orig_traces = list(self.th._history["traces"])
            orig_sweeps = list(self.th._history["sweeps"])
            try:
                now_s = time.time()
                self.th._history["traces"] = [
                    {
                        "id": "tr_test_live_1",
                        "ts": now_s - 10,
                        "kind": "auto",
                        "sweep_id": "sw_live_test",
                        "radio": "TestRadio",
                        "origin": "!00000001",
                        "dest": "!00000002",
                        "hops": 0,
                        "path": ["!00000001", "!00000002"],
                        "path_labels": ["ORIG", "DEST"],
                        "path_coords": [None, None],
                        "snrs": [6.5],
                    }
                ]
                self.th._history["sweeps"] = []
                self.th._active_sweep = {
                    "id": "sw_live_test",
                    "started_at": now_s - 40,
                    "last_activity": now_s,
                    "mode": "untraced",
                    "cutoff": "7200",
                    "radio": "TestRadio",
                    "probed_count": 1,
                    "total_targets": 4,
                    "probed_ids": {"!00000002"},
                    "trace_ids": ["tr_test_live_1"],
                }
                payload = self.th.build_api_payload()
                self.assertTrue(payload["sweeps"], "Expected live in-progress sweep in sweeps payload")
                sw0 = payload["sweeps"][0]
                self.assertEqual(sw0["id"], "sw_live_test")
                self.assertEqual(sw0["completion_state"], "in_progress")
                self.assertGreaterEqual(sw0["score"], 0)
                self.assertLessEqual(sw0["score"], 100)
            finally:
                self.th._active_sweep = orig_sw
                self.th._history["traces"] = orig_traces
                self.th._history["sweeps"] = orig_sweeps

    def test_edited_files_utf8_no_bom_and_lf_and_no_cdn(self):
        rel_paths = [
            "bridge/mesh_talker.py",
            "bridge/trace_history.py",
            "ui/index.html",
            "ui/trace-history.js",
            "ui/relay-planner.js",
            "mobile/src/ble-radio-manager.ts",
            "mobile/src/native-entry.ts",
            "mobile/src/foldable-ux.ts",
            "mobile/src/rf-worker-client.ts",
            "mobile/src/rf-solver-core.ts",
        ]
        for rp in rel_paths:
            ap = os.path.join(REPO_ROOT, rp)
            with open(ap, "rb") as f:
                raw = f.read()
            self.assertFalse(raw.startswith(b"\xef\xbb\xbf"), f"BOM found in {rp}")
            self.assertNotIn(b"\r\n", raw, f"CRLF found in {rp}")
            txt = raw.decode("utf-8")
            self.assertNotIn("fonts.googleapis.com", txt, f"External font CDN in {rp}")
            self.assertNotIn("cdn.tailwindcss.com", txt, f"External Tailwind CDN in {rp}")

        # Guardrail: preserve COOLDOWN_SEC = 34 on desktop and mobile
        with open(os.path.join(REPO_ROOT, "mobile/src/ble-radio-manager.ts"), "r", encoding="utf-8") as f:
            self.assertIn("COOLDOWN_SEC = 34", f.read())

    def test_single_dynamic_scale_control_and_global_units(self):
        with open(os.path.join(REPO_ROOT, "ui/index.html"), "r", encoding="utf-8") as f:
            html = f.read()

        self.assertEqual(html.count("new maplibregl.ScaleControl"), 1)
        self.assertIn("unit: mmDistUnit() === 'km' ? 'metric' : 'imperial'", html)
        self.assertIn("scaleCtrl.setUnit(mmDistUnitVal === 'km' ? 'metric' : 'imperial')", html)
        self.assertIn("CustomEvent('mm-unit-changed'", html)
        self.assertIn(".maplibregl-ctrl-scale + .maplibregl-ctrl-scale { display: none !important; }", html)
        # Ensure fmtDistKm does not render dual "mi (km)" strings
        idx = html.index("function fmtDistKm(")
        fmt_block = html[idx:idx + 380]
        self.assertNotIn("km (${", fmt_block)
        self.assertNotIn("mi (${", fmt_block)

        for rp in ("ui/trace-history.js", "ui/relay-planner.js", "mobile/src/foldable-ux.ts"):
            with open(os.path.join(REPO_ROOT, rp), "r", encoding="utf-8") as f:
                self.assertIn("mm-unit-changed", f.read(), f"Missing mm-unit-changed listener in {rp}")

    def test_default_rf_and_map_layers_preset_across_apps(self):
        with open(os.path.join(REPO_ROOT, "ui/index.html"), "r", encoding="utf-8") as f:
            html = f.read()

        # RF Heatmap defaults: Signal dBm, Live Mesh, RF Coverage checked, Iso-Contours unchecked, Trace-Weight checked, 50%
        self.assertIn('<input type="checkbox" id="chkRf" checked /> RF Coverage', html)
        self.assertIn('<input type="checkbox" id="chkRfContours" /> Iso-Contours', html)
        self.assertIn('<input type="checkbox" id="chkTraceRf" checked /> Trace-Weight', html)
        self.assertIn('id="rngRfOpacity" min="15" max="100" value="50"', html)
        self.assertIn('id="lblRfOpacity"', html)
        self.assertIn('>50%<', html)

        # Map Layers card defaults: expanded, 5 active (Node Paths, King Nodes, 3D Buildings, Terrain (3D), Roads), Mi selected
        self.assertIn('<div id="mmSecLayers" class="mm-subcard" data-mm-card="layers">', html)
        self.assertIn('<span id="mmBadgeLayers" class="mm-sc-badge">5 active</span>', html)
        layers_start = html.index('<div id="mmSecLayers"')
        layers_end = html.index('<div id="rfLegend"', layers_start)
        layers_html = html[layers_start:layers_end]
        for chk_id in ("chkPaths", "chkKings", "chk3D", "chkTerrain", "chkRoads"):
            self.assertRegex(layers_html, rf'id="{chk_id}"[^>]*checked')
        for chk_id in ("chkTrails", "chkBike", "chkRail", "chkSat"):
            self.assertNotRegex(layers_html, rf'id="{chk_id}"[^>]*checked')
        self.assertIn('class="mm-unit-btn active" data-mm-unit="mi"', layers_html)
        self.assertIn('<div id="rfLegend" class="collapsed">', html)
        self.assertIn("const defaultFallback = 'ofm:dark';", html)
        self.assertIn("localStorage.getItem('mm_default_preset_v382')", html)

        with open(os.path.join(REPO_ROOT, "mobile/src/rf-worker-client.ts"), "r", encoding="utf-8") as f:
            rw = f.read()
        self.assertIn('ensureDefaultPresetV382', rw)
        self.assertIn('localStorage.getItem("mm_rf_contours_on") === "1"', rw)
        self.assertIn('return 0.5;', rw)

        with open(os.path.join(REPO_ROOT, "mobile/src/foldable-ux.ts"), "r", encoding="utf-8") as f:
            fx = f.read()
        self.assertIn('id="chkRfContours" /> Iso-Contours', fx)
        self.assertIn('id="rngRfOpacity" min="15" max="100" value="50"', fx)
        self.assertIn('const wantGlow = savedGlow !== "0";', fx)
        self.assertIn('localStorage.setItem("meshmaps_basemap", "ofm:dark")', fx)

        with open(os.path.join(REPO_ROOT, "ui/rf-desktop.js"), "r", encoding="utf-8") as f:
            rfd = f.read()
        self.assertIn("mm_default_preset_v382", rfd)
        self.assertIn("return 0.5", rfd)

    def test_smooth_iso_contours_pipeline_and_maplibre_styling(self):
        with open(os.path.join(REPO_ROOT, "mobile/src/rf-solver-core.ts"), "r", encoding="utf-8") as f:
            sc = f.read()
        self.assertIn("function smoothContourChain(", sc)
        self.assertIn("const contourField = smoothField5x5(smoothField5x5(smoothedAll, nx, ny), nx, ny);", sc)
        self.assertIn("const stride = 2;", sc)
        self.assertIn("if (centerVal >= lv)", sc)

        with open(os.path.join(REPO_ROOT, "mobile/src/rf-worker-client.ts"), "r", encoding="utf-8") as f:
            rw = f.read()
        self.assertIn('m.addSource("mm-rf-contours-src", { type: "geojson", data: fc, tolerance: 0.08 });', rw)
        self.assertIn('./rf-worker.js?v=20261206_100500', rw)
        # Continuous smooth topographic iso-lines without choppy line-dasharray
        self.assertNotIn('"line-dasharray": [2.2, 1.4]', rw)


if __name__ == "__main__":
    unittest.main()
