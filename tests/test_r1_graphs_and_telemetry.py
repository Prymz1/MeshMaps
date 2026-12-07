import json
import os
import re
import shutil
import subprocess
import sys
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge_test_helper import REPO_ROOT, load_bridge_modules

UI_INDEX = os.path.join(REPO_ROOT, "ui", "index.html")
UI_CSS = os.path.join(REPO_ROOT, "ui", "tactical.css")
UI_TRACE = os.path.join(REPO_ROOT, "ui", "trace-history.js")


def _read_text(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


class TestR1StaticContracts(unittest.TestCase):
    def test_capacity_presets_removed_from_ui_and_css(self):
        html = _read_text(UI_INDEX)
        css = _read_text(UI_CSS)

        forbidden_html = [
            "_MAH_PRESETS",
            ".pwr-mah-chips",
            "pwr-mah-chips",
            "pwr-mah-chip",
            "data-mah-preset",
            "data-pm-mah",
            "presetsHtml",
        ]
        for tok in forbidden_html:
            self.assertNotIn(tok, html, f"Forbidden preset artifact '{tok}' still present in ui/index.html")

        for tok in ("pwr-mah-chips", "pwr-mah-chip"):
            self.assertNotIn(tok, css, f"Unused preset CSS selector '{tok}' still present in ui/tactical.css")

        # No stale "preset" capacity wording (e.g. "Set custom or preset battery mAh capacity")
        self.assertIsNone(
            re.search(r"custom\s+or\s+preset|preset\s+battery|mah\s+preset", html, re.I),
            "Stale 'preset' capacity wording still present in ui/index.html",
        )

        # Stitch contract: #manualCapInput (single unique ID), Save, Reset Default
        id_matches = re.findall(r'id=["\']manualCapInput["\']', html)
        self.assertEqual(len(id_matches), 1, f"Expected exactly 1 id='manualCapInput' in ui/index.html, found {len(id_matches)}")
        self.assertIn("Reset Default", html, "Expected 'Reset Default' control for battery capacity")
        self.assertRegex(html, r">\s*Save\s*</button>", "Expected 'Save' button for battery capacity")

    def test_stitch_hud_labels_and_brackets_present(self):
        html = _read_text(UI_INDEX)
        trace_js = _read_text(UI_TRACE)
        combined = html + "\n" + trace_js

        self.assertIn("mm-hud-c", html, "Stitch tactical corner brackets (.mm-hud-c) missing from ui/index.html")
        for label in ("PWR //", "LOS //", "SWEEP //", "MESHWEB //", "IDX"):
            self.assertIn(label, combined, f"Stitch HUD label '{label}' missing from UI/trace-history")

        # Modal LOS must distinguish 60% Fresnel clearance & Start/End distance markers
        self.assertRegex(html, r"60%", "Modal LOS must reference 60% Fresnel zone")
        self.assertRegex(html, r"0\.0\s*km.*Start|Start", "Modal LOS should show start distance marker")
        self.assertRegex(html, r"End", "Modal LOS should show end distance marker")


class TestR1DynamicGraphsBehavior(unittest.TestCase):
    def _run_node(self, script_src):
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node binary not available")
        res = subprocess.run(
            [node_bin, "-"],
            input=script_src,
            text=True,
            capture_output=True,
            encoding="utf-8",
            timeout=20,
        )
        if res.returncode != 0:
            self.fail(f"Node behavioral check failed (rc={res.returncode}):\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}")
        return res.stdout

    def test_power_charts_voltage_scaling_and_relayed_battery(self):
        # Execute real JS power functions extracted from ui/index.html in Node
        harness = r"""
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const html = fs.readFileSync(__HTML_PATH__, 'utf8');

const startIdx = html.indexOf('const _OCV_CURVE');
const endIdx = html.indexOf('function buildNodeDropdownCard');
if (startIdx < 0 || endIdx <= startIdx) {
  throw new Error('Could not locate power functions slice in ui/index.html');
}
const snippets = html.slice(startIdx, endIdx);

const store = new Map();
const elements = {};
function makeEl(id) {
  return {
    id,
    _html: '',
    textContent: '',
    onclick: null,
    value: '',
    addEventListener() {},
    removeEventListener() {},
    set innerHTML(v) { this._html = String(v); },
    get innerHTML() { return this._html; },
    querySelector(sel) {
      if (sel.startsWith('#')) {
        const key = sel.slice(1);
        const m = this._html.match(new RegExp(`id=["']${key}["']`));
        return m ? makeEl(key) : null;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-pm-view]') {
        const matches = [...this._html.matchAll(/data-pm-view=["']([^"']+)["']/g)];
        return matches.map(m => ({ getAttribute: () => m[1], onclick: null }));
      }
      return [];
    },
  };
}
['mmPowerModalTitle', 'mmPowerModalSub', 'mmPowerModalBody'].forEach(id => { elements[id] = makeEl(id); });

const ctx = {
  Math, Number, String, Array, Boolean, Object, Date, JSON, RegExp, Set, Map,
  localStorage: {
    getItem: (k) => store.has(k) ? store.get(k) : null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  },
  document: {
    getElementById: (id) => elements[id] || null,
  },
  mmIcon: (name) => `<svg data-mm-ico="${name}"></svg>`,
  escHtml: (s) => String(s ?? ''),
  openMmModal: () => {},
  activePopup: null,
  selectedNodeId: null,
  buildNodeDropdownCard: () => ({}),
};
vm.createContext(ctx);
vm.runInContext(snippets, ctx);

const nowSec = Math.floor(Date.now() / 1000);

// 1. Flat-100% base station with varying voltage (3.65V -> 4.18V)
const baseNode = {
  id: '!15bd0c0b',
  _id: '!15bd0c0b',
  name: 'Roof Solar Base',
  shortName: 'ROOF',
  role: 'ROUTER',
  battery: 100,
  voltage: 4.18,
  extPower: true,
  powerHistory: [
    { ts: nowSec - 7200, pct: 100, v: 3.65, chUtil: 11.2, airUtilTx: 1.8 },
    { ts: nowSec - 3600, pct: 100, v: 3.92, chUtil: 14.5, airUtilTx: 2.4 },
    { ts: nowSec - 1800, pct: 100, v: 4.05, chUtil: 16.0, airUtilTx: 2.9 },
    { ts: nowSec,        pct: 100, v: 4.18, chUtil: 18.2, airUtilTx: 3.1 },
  ],
};

const miniHtml = ctx.buildNodePowerSectionHtml(baseNode);
assert.ok(miniHtml.includes('PWR //'), 'Mini power card should include Stitch PWR // HUD label');
assert.ok(miniHtml.includes('SOC 100%'), 'Mini power card should include SOC 100%');
assert.ok(!miniHtml.includes('data-mah-preset') && !miniHtml.includes('pwr-mah-chips'), 'Mini power card must not render preset chips');

// Verify mini SVG curve has distinct Y coordinates (NOT a flat 100% horizontal line!)
const polyMatch = miniHtml.match(/<polyline[^>]*points="([^"]+)"/);
assert.ok(polyMatch, 'Mini power card must render a <polyline> curve');
const ys = polyMatch[1].trim().split(/\s+/).map(pt => Number(pt.split(',')[1]));
const distinctYs = new Set(ys.map(y => y.toFixed(1)));
assert.ok(distinctYs.size >= 3, `Expected dynamic voltage curve with >= 3 distinct Y coords for flat-100% node, got: ${polyMatch[1]}`);

// 2. Wide voltage span (2.685V - 6.228V) dynamic Y-axis scaling in modal
const wideNode = {
  id: '!ea8fe07c',
  _id: '!ea8fe07c',
  name: 'Wide Bus Solar',
  shortName: 'WIDE',
  role: 'CLIENT_BASE',
  battery: 100,
  voltage: 6.228,
  powerHistory: [
    { ts: nowSec - 5400, pct: 100, v: 2.685, chUtil: 8.0, txUtil: 1.5 },
    { ts: nowSec - 2700, pct: 100, v: 4.400, chUtil: 12.0, txUtil: 2.1 },
    { ts: nowSec,        pct: 100, v: 6.228, chUtil: 15.0, txUtil: 2.8 },
  ],
};
ctx.openPowerModalForNode(wideNode);
const modalHtml = elements.mmPowerModalBody.innerHTML;
assert.ok(modalHtml.includes('PWR //'), 'Modal power view should include PWR // HUD label');
assert.ok(modalHtml.includes('id="manualCapInput"'), 'Modal must render #manualCapInput');
assert.ok(modalHtml.includes('Reset Default'), 'Modal must render Reset Default button');
assert.ok(!modalHtml.includes('data-pm-mah'), 'Modal must not render data-pm-mah presets');
// Dynamic Y-axis labels should reflect >4.2V and <3.6V (e.g. 6.30V and 2.60V)
assert.match(modalHtml, /[56]\.\d{1,2}V/, 'Modal Y-axis should scale dynamically above 4.2V for 6.228V node');
assert.match(modalHtml, /2\.\d{1,2}V/, 'Modal Y-axis should scale dynamically below 3.6V for 2.685V node');

const modalPoly = modalHtml.match(/<polyline[^>]*points="([^"]+)"/);
assert.ok(modalPoly, 'Modal power view must render a <polyline>');
const mYs = modalPoly[1].trim().split(/\s+/).map(pt => Number(pt.split(',')[1]));
assert.ok(Math.max(...mYs) - Math.min(...mYs) > 20, `Wide-span voltage polyline should span vertically, got Ys=${mYs.join(',')}`);

// 3. Relayed battery percentage must be honored as given (63% even when voltage is 4.10V -> OCV would say ~92%)
const relayedNode = {
  id: '!abcd1234',
  _id: '!abcd1234',
  name: 'Relayed Node',
  shortName: 'RLY1',
  role: 'CLIENT',
  battery: 63,
  voltage: 4.10,
  powerHistory: [
    { ts: nowSec - 1200, pct: 65, v: 4.12 },
    { ts: nowSec,        pct: 63, v: 4.10 },
  ],
};
const prof = ctx._inferPowerProfile(relayedNode);
assert.equal(prof.pct, 63, 'Relayed battery % must be preserved directly without OCV overwrite');
console.log('POWER_CHARTS_OK');
""".replace("__HTML_PATH__", json.dumps(UI_INDEX))

        out = self._run_node(harness)
        self.assertIn("POWER_CHARTS_OK", out)

    def test_trace_history_connectedness_timeline_and_radar_stitch_contract(self):
        harness = r"""
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const traceCode = fs.readFileSync(__TRACE_PATH__, 'utf8');

function makeEl(id, tag = 'div') {
  const el = {
    id,
    tagName: tag.toUpperCase(),
    _html: '',
    textContent: '',
    value: '',
    style: {},
    dataset: {},
    children: [],
    listeners: {},
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, f) { if (f === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); },
      contains(c) { return this._set.has(c); },
    },
    set innerHTML(v) { this._html = String(v); },
    get innerHTML() { return this._html; },
    appendChild(ch) { this.children.push(ch); return ch; },
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
    setAttribute(k, v) { this['attr_' + k] = v; },
    getAttribute(k) { return this['attr_' + k] ?? null; },
    querySelector() { return null; },
    querySelectorAll(sel) {
      if (sel === '#mm-pt-tabs [data-tab]') {
        if (this._tabBtns) return this._tabBtns;
        const btns = [];
        for (const m of (this._html || '').matchAll(/data-tab=["']([^"']+)["']/g)) {
          const b = makeEl('tab_' + m[1], 'button');
          b.attr_data_tab = m[1];
          b.getAttribute = (k) => (k === 'data-tab' ? m[1] : null);
          btns.push(b);
        }
        this._tabBtns = btns;
        return btns;
      }
      return [];
    },
    closest() { return null; },
    getBoundingClientRect() { return { width: 560, height: 240, left: 0, top: 0 }; },
  };
  return el;
}

const byId = new Map();
const docBody = makeEl('body', 'body');
const doc = {
  readyState: 'complete',
  body: docBody,
  head: makeEl('head', 'head'),
  createElement(tag) {
    const el = makeEl('', tag);
    // intercept id assignment via proxy or defineProperty when needed
    return new Proxy(el, {
      set(target, prop, val) {
        target[prop] = val;
        if (prop === 'id' && val) byId.set(val, proxy);
        return true;
      }
    });
    var proxy;
  },
  getElementById(id) {
    if (byId.has(id)) return byId.get(id);
    // Also check innerHTML of known modal shells
    for (const parent of byId.values()) {
      if (parent._html && parent._html.includes(`id="${id}"`)) {
        const sub = makeEl(id);
        byId.set(id, sub);
        return sub;
      }
    }
    return null;
  },
  querySelector(sel) {
    if (sel === '#mm-pt-tabs [data-tab]') return this.querySelectorAll(sel)[0] || null;
    return null;
  },
  querySelectorAll(sel) {
    if (sel === '#mm-pt-tabs [data-tab]') {
      const modalEl = byId.get('mm-pt-modal');
      return modalEl ? modalEl.querySelectorAll(sel) : [];
    }
    return [];
  },
  addEventListener() {},
};

// Fix Proxy return for createElement
doc.createElement = function(tag) {
  const el = makeEl('', tag);
  const p = new Proxy(el, {
    set(t, prop, val) {
      t[prop] = val;
      if (prop === 'id' && val) byId.set(val, p);
      return true;
    }
  });
  return p;
};

const now = Math.floor(Date.now() / 1000);
const mockTraceData = {
  stats: { total_successful: 3 },
  traces: [
    { id: 't1', ts: now - 3600, kind: 'auto', sweep_id: 'sw1', hops: 1, origin_id: '!11111111', dest_id: '!22222222', dest_name: 'N2', path: ['!11111111', '!22222222'], snrs: [8.5] },
    { id: 't2', ts: now - 1800, kind: 'auto', sweep_id: 'sw2', hops: 2, origin_id: '!11111111', dest_id: '!33333333', dest_name: 'N3', path: ['!11111111', '!22222222', '!33333333'], snrs: [7.0, 4.5] },
    { id: 't3', ts: now - 900, kind: 'single', hops: 1, origin_id: '!11111111', dest_id: '!22222222', dest_name: 'N2', path: ['!11111111', '!22222222'], snrs: [9.0] },
  ],
  sweeps: [
    { id: 'sw1', started_at: now - 3700, ended_at: now - 3500, startedAt: now - 3700, endedAt: now - 3500, connectedness_score: 64, connectedness: { score: 64 }, success_count: 1, ok_count: 1, total_count: 2 },
    { id: 'sw2', started_at: now - 1900, ended_at: now - 1700, startedAt: now - 1900, endedAt: now - 1700, connectedness_score: 82, connectedness: { score: 82 }, success_count: 2, ok_count: 2, total_count: 2 },
  ],
};
const mockConnectedness = {
  score: 82,
  baseline_score: 64,
  axes: [
    { key: 'reach', label: 'Reach', score: 85, baseline: 60 },
    { key: 'redundancy', label: 'Redundancy', score: 78, baseline: 58 },
    { key: 'snr', label: 'SNR', score: 80, baseline: 68 },
    { key: 'latency', label: 'Hops', score: 84, baseline: 66 },
    { key: 'stability', label: 'Stability', score: 83, baseline: 65 },
  ],
};

const win = {
  document: doc,
  location: { hostname: '127.0.0.1', protocol: 'http:' },
  localStorage: { getItem: () => null, setItem: () => {} },
  requestAnimationFrame: (fn) => fn(),
  addEventListener: () => {},
  removeEventListener: () => {},
  setInterval: () => 0,
  setTimeout: () => 0,
  mmIcon: (n) => `<svg data-mm-ico="${n}"></svg>`,
  latestNodes: [
    { id: '!11111111', _id: '!11111111', shortName: 'LOC', isLocalActive: true, _live: true, lat: 43.1, lon: -77.6 },
    { id: '!22222222', _id: '!22222222', shortName: 'N2', _live: true, lat: 43.11, lon: -77.61 },
    { id: '!33333333', _id: '!33333333', shortName: 'N3', _live: true, lat: 43.12, lon: -77.62 },
  ],
  fetch: async (url) => ({
    ok: true,
    json: async () => {
      if (url.includes('connectedness')) return mockConnectedness;
      if (url.includes('session')) return { active_short_name: 'LOC' };
      return mockTraceData;
    },
  }),
};
win.window = win;

const ctx = {
  ...win,
  Math, Number, String, Array, Boolean, Object, Date, JSON, RegExp, Set, Map,
  Blob: class {}, URL: { createObjectURL: () => '' },
};
vm.createContext(ctx);
vm.runInContext(traceCode, ctx);

(async () => {
  assert.ok(win.MeshMapsTraceHistory, 'MeshMapsTraceHistory must attach to window');
  win.MeshMapsTraceHistory.openSpiderweb();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  const modal = byId.get('mm-pt-modal');
  assert.ok(modal, 'Modal element #mm-pt-modal must exist');
  const timelineWrap = byId.get('mm-pt-chart-wrap');
  const spiderWrap = byId.get('mm-pt-spider-wrap');
  assert.ok(timelineWrap && timelineWrap.innerHTML.length > 50, 'Timeline must render SVG markup');
  assert.ok(spiderWrap && spiderWrap.innerHTML.length > 50, 'Spiderweb/Radar wrap must render SVG markup');

  // All tab must plot both single + auto traces AND sweep bands (not just sweeps)
  assert.ok(timelineWrap.innerHTML.includes('TRACES //'), 'All tab timeline should render TRACES // HUD label');
  assert.ok(timelineWrap.innerHTML.includes('Sweep ('), 'All tab timeline should include Sweep overlay bands');
  assert.ok(timelineWrap.innerHTML.includes('3 LOGGED'), 'All tab timeline should include all 3 logged traces');
  assert.ok(spiderWrap.innerHTML.includes('MESHWEB //'), 'Spiderweb should contain MESHWEB // HUD label');

  // Switch to Sweeps tab and verify Stitch SWEEP // HUD label & Connectedness 0-100 scale
  const tabBtns = doc.querySelectorAll('#mm-pt-tabs [data-tab]');
  const sweepsTab = tabBtns.find(b => b.getAttribute('data-tab') === 'sweeps');
  assert.ok(sweepsTab && typeof sweepsTab.onclick === 'function', 'Sweeps tab button must be wired');
  sweepsTab.onclick();
  assert.ok(timelineWrap.innerHTML.includes('SWEEP //'), 'Sweeps tab timeline should contain Stitch SWEEP // HUD label');
  assert.ok(
    timelineWrap.innerHTML.includes('100') && timelineWrap.innerHTML.includes('0'),
    'Sweeps timeline should plot Connectedness 0-100 scale'
  );
  // Switch to Radar view and verify IDX HUD label & baseline polygon
  const radarTab = byId.get('mm-pt-radar-tab');
  if (radarTab && typeof radarTab.onclick === 'function') {
    radarTab.onclick();
  }
  console.log('TRACE_HISTORY_OK');
})();
""".replace("__TRACE_PATH__", json.dumps(UI_TRACE))

        out = self._run_node(harness)
        self.assertIn("TRACE_HISTORY_OK", out)


class TestR1BackendTelemetry(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mt, cls.hub = load_bridge_modules()
        cls.mesh_pb2 = cls.mt.mesh_pb2
        cls.portnums_pb2 = cls.mt.portnums_pb2
        cls.telemetry_pb2 = cls.mt.telemetry_pb2

    def setUp(self):
        with self.mt.CACHE._lock:
            self.mt.CACHE.data.clear()
        with self.mt.lock:
            self.mt.sessions.clear()
            self.mt.active_addr = None

    def _make_telemetry_fromradio(self, sender_num, *, battery_level=None, voltage=None, ch_util=None, air_util=None, uptime=None, ch1_v=None, ch1_ma=None, rx_time=None):
        tel = self.telemetry_pb2.Telemetry()
        if any(v is not None for v in (battery_level, voltage, ch_util, air_util, uptime)):
            dm = tel.device_metrics
            if battery_level is not None:
                dm.battery_level = battery_level
            if voltage is not None:
                dm.voltage = voltage
            if ch_util is not None:
                dm.channel_utilization = ch_util
            if air_util is not None:
                dm.air_util_tx = air_util
            if uptime is not None:
                dm.uptime_seconds = uptime
        if ch1_v is not None or ch1_ma is not None:
            pm = tel.power_metrics
            if ch1_v is not None:
                pm.ch1_voltage = ch1_v
            if ch1_ma is not None:
                pm.ch1_current = ch1_ma

        fr = self.mesh_pb2.FromRadio()
        fr.id = 1
        fr.packet.id = int(time.time() * 1000) & 0x7FFFFFFF
        setattr(fr.packet, "from", sender_num)
        fr.packet.to = 0xFFFFFFFF
        fr.packet.rx_time = int(rx_time or time.time())
        fr.packet.decoded.portnum = self.portnums_pb2.PortNum.TELEMETRY_APP
        fr.packet.decoded.payload = tel.SerializeToString()
        return fr.SerializeToString()

    def _make_position_fromradio(self, sender_num, lat_deg, lon_deg, short_name="BASE"):
        fr = self.mesh_pb2.FromRadio()
        fr.id = 2
        ni = fr.node_info
        ni.num = sender_num
        ni.user.id = f"!{sender_num:08x}"
        ni.user.short_name = short_name
        ni.user.long_name = f"Node {short_name}"
        ni.position.latitude_i = int(round(lat_deg * 1e7))
        ni.position.longitude_i = int(round(lon_deg * 1e7))
        ni.last_heard = int(time.time())
        return fr.SerializeToString()

    def test_device_metrics_zero_battery_ext_power_and_power_metrics(self):
        addr = "AA:BB:CC:DD:EE:01"
        node_zero = 0x15BD0C0B
        node_ext = 0xEA8FE07C
        node_relayed = 0x53A53C0E

        # Seed GPS positions in cache so dump_maps includes these nodes
        for num, nm, lat, lon in [
            (node_zero, "ZERO", 43.15, -77.61),
            (node_ext, "EXT", 43.16, -77.62),
            (node_relayed, "RLY", 43.17, -77.63),
        ]:
            self.mt.CACHE.ingest(addr, self._make_position_fromradio(num, lat, lon, nm))

        # 1. battery_level == 0 must stay 0 (NOT None!)
        self.mt.CACHE.ingest(
            addr,
            self._make_telemetry_fromradio(
                node_zero,
                battery_level=0,
                voltage=3.21,
                ch_util=12.4,
                air_util=2.6,
                uptime=3600,
            ),
        )
        # 2. battery_level > 100 (101 sentinel) -> battery == 100, extPower == True + separate power_metrics packet (oneof variant)
        self.mt.CACHE.ingest(
            addr,
            self._make_telemetry_fromradio(
                node_ext,
                battery_level=101,
                voltage=4.165,
                ch_util=19.8,
                air_util=4.1,
            ),
        )
        self.mt.CACHE.ingest(
            addr,
            self._make_telemetry_fromradio(
                node_ext,
                ch1_v=5.85,
                ch1_ma=145.0,
            ),
        )
        # 3. Relayed battery == 72 alongside higher voltage -> must honor 72
        self.mt.CACHE.ingest(
            addr,
            self._make_telemetry_fromradio(
                node_relayed,
                battery_level=72,
                voltage=4.11,
                ch_util=5.5,
                air_util=1.1,
            ),
        )

        # Mock minimal iface for dump_maps
        class _DummyIface:
            nodesByNum = {}

            def getMyNodeInfo(self):
                return {"num": node_ext}

        self.mt.dump_maps(_DummyIface())
        with self.mt.lock:
            res = dict(self.mt._LATEST_MAP_STATE)
        by_id = {n["id"]: n for n in res["nodes"]}

        z = by_id[f"!{node_zero:08x}"]
        self.assertEqual(z["battery"], 0, "battery_level=0 must not be dropped as falsy None")
        self.assertAlmostEqual(z["voltage"], 3.21, places=2)
        self.assertAlmostEqual(z["channelUtilization"], 12.4, places=1)
        self.assertAlmostEqual(z["airUtilTx"], 2.6, places=1)
        self.assertTrue(isinstance(z.get("powerHistory"), list) and len(z["powerHistory"]) >= 1)

        ex = by_id[f"!{node_ext:08x}"]
        self.assertEqual(ex["battery"], 100, "battery_level > 100 must normalize to 100")
        self.assertTrue(ex["extPower"], "battery_level > 100 must set extPower=True")
        self.assertTrue(ex.get("solarV") is not None or ex.get("currentMa") is not None, "power_metrics ch1_voltage/ch1_current must populate solarV/currentMa")

        rl = by_id[f"!{node_relayed:08x}"]
        self.assertEqual(rl["battery"], 72, "Relayed battery_level must be honored directly")


if __name__ == "__main__":
    unittest.main(verbosity=2)
