import json
import os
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
MOBILE_CHAT = os.path.join(REPO_ROOT, "mobile", "static", "mobile-chat.html")


class TestR6BoostFeatures(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mt, cls.hub = load_bridge_modules()
        cls.mesh_pb2 = cls.mt.mesh_pb2
        cls.portnums_pb2 = cls.mt.portnums_pb2
        cls.telemetry_pb2 = cls.mt.telemetry_pb2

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

    def test_default_basemap_is_dark_tactical(self):
        with open(UI_INDEX, "r", encoding="utf-8") as f:
            html = f.read()
        self.assertIn("'ofm:dark'", html)
        self.assertIn("Dark Tactical (OpenFreeMap)", html)
        self.assertIn("localStorage.setItem('meshmaps_basemap', 'ofm:dark')", html)
        self.assertIn("const defaultFallback = 'ofm:dark';", html)

    def test_backend_status_exposes_local_telemetry_for_hud_dropdown(self):
        with self.mt.CACHE._lock:
            self.mt.CACHE.data.clear()
        with self.mt.lock:
            self.mt.sessions.clear()
            self.mt.active_addr = None
        if os.path.exists(self.mt.NODES_OUT):
            os.remove(self.mt.NODES_OUT)

        my_num = 0x15BD0C0B
        addr = "AA:BB:CC:DD:EE:99"

        class _DummyIface:
            def __init__(self):
                self.nodesByNum = {
                    my_num: {
                        "num": my_num,
                        "user": {"id": f"!{my_num:08x}", "shortName": "BASE", "longName": "M6 Roof"},
                        "position": {"latitude": 43.15, "longitude": -77.61, "satsInView": 11},
                        "deviceMetrics": {
                            "batteryLevel": 101,
                            "voltage": 4.18,
                            "channelUtilization": 14.6,
                            "airUtilTx": 2.35,
                        },
                        "lastHeard": int(time.time()),
                    },
                    0x22222222: {
                        "num": 0x22222222,
                        "user": {"id": "!22222222", "shortName": "N2", "longName": "Node 2"},
                        "position": {"latitude": 43.16, "longitude": -77.62},
                        "lastHeard": int(time.time()),
                    },
                }

            def getMyNodeInfo(self):
                return {"num": my_num}

        iface = _DummyIface()
        self.mt.dump_maps(iface)
        with self.mt.lock:
            self.mt.mode = "connected"
            self.mt.active_addr = addr
            self.mt.sessions[addr] = {
                "iface": iface,
                "info": {"address": addr, "name": "M6 Roof", "type": "ble"},
            }
        try:
            payload = self.mt.build_ui_payload()
            lt = payload.get("localTelemetry")
            self.assertIsInstance(lt, dict, "build_ui_payload() must include localTelemetry")
            self.assertEqual(lt["satsInView"], 11)
            self.assertEqual(lt["battery"], 100)
            self.assertTrue(lt["extPower"])
            self.assertAlmostEqual(lt["voltage"], 4.18, places=2)
            self.assertAlmostEqual(lt["chUtil"], 14.6, places=1)
            self.assertAlmostEqual(lt["airUtilTx"], 2.35, places=2)
            self.assertEqual(lt["liveNodes"], 2)
            self.assertEqual(lt["totalNodes"], 2)
        finally:
            with self.mt.lock:
                self.mt.sessions.clear()
                self.mt.active_addr = None

    def test_hud_radio_pill_dropdown_renders_all_five_metrics(self):
        with open(UI_INDEX, "r", encoding="utf-8") as f:
            html = f.read()
        with open(UI_CSS, "r", encoding="utf-8") as f:
            css = f.read()

        self.assertIn('id="mmHudRadioPillWrap"', html)
        self.assertIn('id="mmHudRadioDropdown"', html)
        self.assertIn("Satellites", html)
        self.assertIn("Nodes Live", html)
        self.assertIn("ChUtil", html)
        self.assertIn("AirUtil", html)
        self.assertIn("Battery", html)
        self.assertIn("#mmHudRadioPillWrap.open #mmHudRadioDropdown", css)

        # Dynamically execute syncHudRadioPill logic extracted from ui/index.html in Node
        harness = r"""
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const html = fs.readFileSync(__HTML_PATH__, 'utf8');
const startIdx = html.indexOf('const syncHudRadioPill = () => {');
const endIdx = html.indexOf('window.__mmSyncHudRadioPill = syncHudRadioPill;');
assert.ok(startIdx > 0 && endIdx > startIdx, 'syncHudRadioPill must exist in ui/index.html');
const fnCode = html.slice(startIdx, endIdx);

const els = {
  mmHudRadioDot: { className: '' },
  mmHudRadioTxt: { textContent: '' },
  mmHudRadioDropdown: { innerHTML: '' },
};
const ctx = {
  Number, String, Array, Boolean, Math,
  window: {
    __mmLastBridgeStatus: {
      connected: true,
      node: { name: 'M6_Base', address: 'AA:BB' },
      localTelemetry: { satsInView: 9, battery: 84, voltage: 4.02, extPower: false, chUtil: 16.4, airUtilTx: 2.75, liveNodes: 12, totalNodes: 30 },
    },
    __mmLastMapState: { localGps: { satsInView: 9, hasFix: true }, live2hCount: 12 },
  },
  lastBridgeStatus: null,
  latestNodes: [
    { id: '!11111111', isLocalActive: true, _live: true, satsInView: 9, battery: 84, voltage: 4.02, channelUtilization: 16.4, airUtilTx: 2.75 },
    { id: '!22222222', _live: true },
    { id: '!33333333', _live: false },
  ],
  escHtml: (s) => String(s ?? ''),
  document: { getElementById: (id) => els[id] || null },
};
vm.createContext(ctx);
vm.runInContext(fnCode + '\nsyncHudRadioPill();', ctx);

assert.equal(els.mmHudRadioTxt.textContent, 'M6_Base · 2 live');
const dd = els.mmHudRadioDropdown.innerHTML;
assert.ok(dd.includes('9 sats'), 'Dropdown must show Satellites connected');
assert.ok(dd.includes('16.4%'), 'Dropdown must show current ChUtil');
assert.ok(dd.includes('2.75%'), 'Dropdown must show current AirUtil');
assert.ok(dd.includes('84%') && dd.includes('4.02V'), 'Dropdown must show Battery % and voltage');
assert.ok(dd.includes('2 ') && dd.includes('of 3 Nodes') === false && dd.includes('of 3 DB'), 'Dropdown must show Nodes Live');
console.log('HUD_DROPDOWN_OK');
""".replace("__HTML_PATH__", json.dumps(UI_INDEX))
        out = self._run_node(harness)
        self.assertIn("HUD_DROPDOWN_OK", out)

    def test_all_tab_timeline_and_plot_last_sweep_quick_action(self):
        harness = r"""
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const traceCode = fs.readFileSync(__TRACE_PATH__, 'utf8');

function makeEl(id, tag = 'div') {
  return {
    id,
    tagName: tag.toUpperCase(),
    _html: '',
    textContent: '',
    disabled: false,
    title: '',
    style: {},
    dataset: {},
    children: [],
    parentElement: null,
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, f) { if (f === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); },
      contains(c) { return this._set.has(c); },
    },
    set className(v) { this.classList._set = new Set(String(v || '').split(/\s+/).filter(Boolean)); },
    get className() { return Array.from(this.classList._set).join(' '); },
    set innerHTML(v) {
      this._html = String(v);
      for (const m of this._html.matchAll(/<([a-z0-9-]+)\b[^>]*\bid=["']([^"']+)["']/gi)) {
        const cid = m[2];
        if (!byId.has(cid)) {
          const ch = makeEl(cid, m[1]);
          ch.parentElement = this;
          byId.set(cid, ch);
        }
      }
    },
    get innerHTML() { return this._html; },
    appendChild(ch) { ch.parentElement = this; this.children.push(ch); return ch; },
    insertBefore(ch) { ch.parentElement = this; this.children.push(ch); return ch; },
    addEventListener() {},
    setAttribute(k, v) { this['attr_' + k] = v; },
    getAttribute(k) { return this['attr_' + k] ?? null; },
    querySelector() { return null; },
    querySelectorAll(sel) {
      if (sel === '#mm-pt-tabs [data-tab]') {
        if (this._tabBtns) return this._tabBtns;
        const out = [];
        for (const m of this._html.matchAll(/data-tab=["']([^"']+)["']/g)) {
          const b = makeEl('tab_' + m[1], 'button');
          b.getAttribute = (k) => (k === 'data-tab' ? m[1] : null);
          out.push(b);
        }
        this._tabBtns = out;
        return out;
      }
      return [];
    },
    closest() { return null; },
    getBoundingClientRect() { return { width: 560, height: 240, left: 0, top: 0 }; },
  };
}

const byId = new Map();
const atBox = makeEl('atBox', 'div');
const btnRow = makeEl('btnRow', 'div');
const btnAutoTrace = makeEl('btnAutoTrace', 'button');
const chkPaths = makeEl('chkPaths', 'input');
chkPaths.checked = true;
btnRow.parentElement = atBox;
btnRow.appendChild(btnAutoTrace);
byId.set('btnAutoTrace', btnAutoTrace);
byId.set('chkPaths', chkPaths);

const docBody = makeEl('body', 'body');
const doc = {
  readyState: 'complete',
  body: docBody,
  head: makeEl('head', 'head'),
  createElement(tag) {
    const el = makeEl('', tag);
    const p = new Proxy(el, {
      set(t, prop, val) {
        t[prop] = val;
        if (prop === 'id' && val) byId.set(val, p);
        return true;
      }
    });
    return p;
  },
  getElementById(id) { return byId.get(id) || null; },
  querySelector(sel) { return sel === '#mm-pt-tabs [data-tab]' ? this.querySelectorAll(sel)[0] || null : null; },
  querySelectorAll(sel) {
    if (sel === '#mm-pt-tabs [data-tab]') {
      const m = byId.get('mm-pt-modal');
      return m ? m.querySelectorAll(sel) : [];
    }
    return [];
  },
  addEventListener() {},
};

const now = Math.floor(Date.now() / 1000);
const mockData = {
  stats: { total_successful: 3 },
  traces: [
    { id: 't_sw1', ts: now - 3600, kind: 'auto', sweep_id: 'sw1', hops: 1, origin: '!11111111', dest: '!22222222', dest_short: 'N2', dest_name: 'N2', path: ['!11111111', '!22222222'], path_labels: ['LOC', 'N2'], path_coords: [[-77.6, 43.1], [-77.61, 43.11]], snrs: [8.0] },
    { id: 't_sw2', ts: now - 1800, kind: 'auto', sweep_id: 'sw2', hops: 2, origin: '!11111111', dest: '!33333333', dest_short: 'N3', dest_name: 'N3', path: ['!11111111', '!22222222', '!33333333'], path_labels: ['LOC', 'N2', 'N3'], path_coords: [[-77.6, 43.1], [-77.61, 43.11], [-77.62, 43.12]], snrs: [7.0, 5.0] },
    { id: 't_s1', ts: now - 600, kind: 'single', hops: 0, origin: '!11111111', dest: '!44444444', dest_short: 'N4', dest_name: 'N4', path: ['!11111111', '!44444444'], path_labels: ['LOC', 'N4'], path_coords: [[-77.6, 43.1], [-77.63, 43.13]], snrs: [10.0] },
  ],
  sweeps: [
    { id: 'sw2', started_at: now - 1900, ended_at: now - 1700, connectedness: { score: 88 }, success_count: 1, total_targets: 1 },
    { id: 'sw1', started_at: now - 3700, ended_at: now - 3500, connectedness: { score: 72 }, success_count: 1, total_targets: 1 },
  ],
};

let mapPlottedGeoJson = null;
const fakeMap = {
  _srcs: new Map(),
  getSource(id) { return this._srcs.get(id) || null; },
  addSource(id, cfg) {
    const s = { data: cfg.data, setData(d) { this.data = d; mapPlottedGeoJson = d; } };
    this._srcs.set(id, s);
  },
  addLayer() {},
  getLayer() { return { id: 'mm' }; },
  setLayoutProperty() {},
  on() {},
  fitBounds() {},
  flyTo() {},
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
  MeshMapsTopologyAPI: {
    getMap: () => fakeMap,
    setPastTraceIsolation: () => {},
    setPastTraceContext: () => {},
    getSnapshot: () => ({ originId: '!11111111', originLabel: 'LOC', nodeMap: new Map(), kings: new Map(), routes: new Map() }),
  },
  fetch: async (url) => ({
    ok: true,
    json: async () => {
      if (url.includes('connectedness')) return { score: 88 };
      if (url.includes('session')) return { active_short_name: 'LOC' };
      return mockData;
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
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  // 1. Quick action button #btnPlotLastSweep must exist under Auto-Trace & Sweep row and be enabled
  const plotBtn = byId.get('btnPlotLastSweep');
  assert.ok(plotBtn, '#btnPlotLastSweep quick action button must be injected under Auto-Trace & Sweep');
  assert.equal(plotBtn.disabled, false, '#btnPlotLastSweep must be enabled when sweeps exist');

  // Clicking #btnPlotLastSweep plots the newest sweep (sw2 -> t_sw2) on the map
  await win.MeshMapsTraceHistory.plotLastSweep();
  assert.ok(mapPlottedGeoJson && Array.isArray(mapPlottedGeoJson.features) && mapPlottedGeoJson.features.length > 0, 'plotLastSweep must populate map GeoJSON source');
  assert.ok(mapPlottedGeoJson.features.some(f => f.properties && f.properties.id === 't_sw2'), 'plotLastSweep must plot latest sweep sw2 trace t_sw2');
  assert.ok(plotBtn.innerHTML.includes('Hide Sweep'), 'Button should toggle to Hide Sweep while last sweep is plotted');

  // Toggle back off
  await win.MeshMapsTraceHistory.plotLastSweep();
  assert.equal(mapPlottedGeoJson.features.length, 0, 'Calling plotLastSweep again should toggle sweep off');

  // 2. Open Past Traces modal on All(x) tab -> must plot ALL traces (auto + single) + sweep bands, NOT just sweeps!
  win.MeshMapsTraceHistory.openSpiderweb();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  const tl = byId.get('mm-pt-chart-wrap');
  assert.ok(tl.innerHTML.includes('3 LOGGED'), 'All(x) timeline must show all 3 traces (auto + single), not just sweeps');
  assert.ok(tl.innerHTML.includes('N4'), 'All(x) timeline must include single trace destination N4');
  assert.ok(tl.innerHTML.includes('Sweep ('), 'All(x) timeline must still render Sweep bands');
  assert.ok(!tl.innerHTML.includes('SWEEP // 2'), 'All(x) tab must not use sweeps-only SWEEP // graph');

  // 3. Switch to Sweeps(x) tab -> must show SWEEP // 0-100 Connectedness timeline
  const tabs = doc.querySelectorAll('#mm-pt-tabs [data-tab]');
  tabs.find(b => b.getAttribute('data-tab') === 'sweeps').onclick();
  assert.ok(tl.innerHTML.includes('SWEEP //'), 'Sweeps(x) tab must render SWEEP // connectedness timeline');
  // 4. Fallback to newest sweep with routes if sweeps[0] is empty + sweep missing started_at doesn't stretch to padL
  mockData.sweeps.unshift({ id: 'sw_empty', started_at: now - 300, ended_at: now - 250, success_count: 0, total_targets: 1 });
  mockData.sweeps.push({ id: 'sw_nostart', ended_at: now - 2400, success_count: 1, total_targets: 1 });
  await win.MeshMapsTraceHistory.notifyTracesUpdated();
  await win.MeshMapsTraceHistory.plotLastSweep();
  assert.ok(mapPlottedGeoJson.features.some(f => f.properties && f.properties.id === 't_sw2'), 'plotLastSweep must fall back to newest sweep with routes when sweeps[0] is empty');
  await win.MeshMapsTraceHistory.plotLastSweep();

  console.log('R6_BOOST_OK');
})();
""".replace("__TRACE_PATH__", json.dumps(UI_TRACE))
        out = self._run_node(harness)
        self.assertIn("R6_BOOST_OK", out)

    def test_tacchat_bell_radial_quick_chats_and_live_metrics(self):
        with open(MOBILE_CHAT, "rb") as f:
            raw = f.read()
        self.assertFalse(raw.startswith(b"\xef\xbb\xbf"), "BOM found in mobile-chat.html")
        self.assertNotIn(b"\r\n", raw, "CRLF found in mobile-chat.html")
        html = raw.decode("utf-8")
        for tok in ("mcRadialBackdrop", "mcQuickChatModal", "{{coords}}", "{{live_count}}", "{{mesh_name}}", "{{connectedness}}", "{{battery}}", "{{ch_util}}", "{{air_util}}", "{{sats}}", "{{kings}}"):
            self.assertIn(tok, html)

        harness = r"""
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const html = fs.readFileSync(__CHAT_PATH__, 'utf8');
const m = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
assert.ok(m, 'Inline script must exist in mobile-chat.html');
const scriptSrc = m[1];

const store = new Map();
const byId = new Map();
const docListeners = {};
const winListeners = {};

function makeEl(id, tag = 'div') {
  const el = {
    id,
    tagName: tag.toUpperCase(),
    value: '',
    checked: false,
    disabled: false,
    textContent: '',
    _html: '',
    style: {},
    children: [],
    listeners: {},
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, f) { if (f === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); },
      contains(c) { return this._set.has(c); },
    },
    set className(v) { this.classList._set = new Set(String(v || '').split(/\s+/).filter(Boolean)); },
    get className() { return Array.from(this.classList._set).join(' '); },
    set innerHTML(v) {
      this._html = String(v);
      this.children = [];
      for (const mm of this._html.matchAll(/<([a-z0-9-]+)\b[^>]*\bid=["']([^"']+)["']/gi)) {
        const ch = makeEl(mm[2], mm[1]);
        byId.set(mm[2], ch);
        this.children.push(ch);
      }
    },
    get innerHTML() { return this._html; },
    appendChild(ch) { this.children.push(ch); return ch; },
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
    setAttribute(k, v) { this['attr_' + k] = v; },
    getAttribute(k) { return this['attr_' + k] ?? null; },
    focus() {},
    closest() { return null; },
    querySelector(s) { return s === '.mc-msg-txt' ? makeEl('', 'div') : null; },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { left: 12, top: 680, width: 38, height: 38 }; },
  };
  if (id) byId.set(id, el);
  return el;
}

[
  'btnChatBack', 'btnSyncHistory', 'btnHdrReboot', 'btnHdrDisc',
  'btnCloseTrModal', 'mcTraceModal', 'msgTabCh', 'msgTabDm', 'nodeSort', 'btnBell',
  'cfgCatRadio', 'cfgCatModule', 'btnCfgDiscard', 'btnCfgSaveReboot', 'btnSend',
  'msgIn', 'byteCounter', 'nodeFilter', 'mcRadialBackdrop', 'mcRadialMenu',
  'mcRadialPreview', 'mcRadPrevTitle', 'mcRadPrevBytes', 'mcRadPrevTxt',
  'mcRadPrevHint', 'btnCloseQcModal', 'mcQuickChatModal', 'mcQcBody',
  'hdrTitle', 'hdrRadioDot', 'hdrSubMeta', 'btnHdrDisc', 'hdrChUtil', 'nCnt',
  'mNavUnread', 'threadBar', 'activeThreadBadge', 'activeThreadTitle',
  'activeThreadMeta', 'paneChat', 'mcToast', 'cfgUnsavedBar',
  'viewMessages', 'viewNodes', 'viewChannels', 'viewConfig'
].forEach(id => makeEl(id));

const sentChats = [];
const mockNative = {
  getStatus: () => ({
    connected: true,
    node: { name: 'M6_Base', shortName: 'M6', id: '!15bd0c0b', num: 0x15bd0c0b, type: 'ble' },
    localTelemetry: { satsInView: 11, battery: 92, voltage: 4.12, chUtil: 13.5, airUtilTx: 2.1, liveNodes: 2, totalNodes: 2 },
  }),
  getNodes: () => [
    { id: '!15bd0c0b', num: 0x15bd0c0b, name: 'M6_Base', shortName: 'M6', isLocalActive: true, lat: 43.1824, lon: -77.5612, alt: 160, battery: 92, voltage: 4.12, chUtil: 13.5, airUtilTx: 2.1, satsInView: 11, lastHeard: Math.floor(Date.now() / 1000) },
    { id: '!22222222', num: 0x22222222, name: 'RoofRelay', shortName: 'ROOF', isKing: true, lat: 43.19, lon: -77.57, lastHeard: Math.floor(Date.now() / 1000) },
  ],
  getChannels: () => [{ index: 0, name: 'LongFast' }],
  getChannelDetails: () => [{ index: 0, name: 'LongFast', pskBase64: 'AQ==' }],
  getConfigSnapshot: () => ({ lora: { hopLimit: 3 } }),
  getChats: () => [],
  sendChat: async (text, ch, dest) => { sentChats.push({ text, ch, dest }); return true; },
};

const doc = {
  hidden: false,
  createElement: (tag) => makeEl('', tag),
  getElementById: (id) => byId.get(id) || null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn); },
};

const win = {
  innerWidth: 400,
  innerHeight: 780,
  location: { hostname: '127.0.0.1', protocol: 'http:' },
  localStorage: {
    getItem: (k) => store.has(k) ? store.get(k) : null,
    setItem: (k, v) => store.set(k, String(v)),
  },
  document: doc,
  MeshMapsNative: mockNative,
  MeshMapsPathing: { getScore: () => ({ score: 86, tier: 'Fortress Mesh', kings: [{ short: 'ROOF' }] }) },
  addEventListener: (ev, fn) => { (winListeners[ev] ||= []).push(fn); },
  requestAnimationFrame: (fn) => fn(),
  setInterval: () => 0,
  setTimeout,
  clearTimeout,
  fetch: async () => ({ ok: true, json: async () => ({ score: 86, tier: 'Fortress Mesh' }) }),
};
win.window = win;
win.parent = win;

const ctx = {
  ...win,
  Math, Number, String, Array, Boolean, Object, Date, JSON, RegExp, Set, Map, TextEncoder,
  navigator: {},
};
vm.createContext(ctx);
vm.runInContext(scriptSrc, ctx);

(async () => {
  const rad = win.MeshMapsTacChatRadial;
  assert.ok(rad, 'MeshMapsTacChatRadial must be exposed');

  // 1. Live metric resolution
  const resolved = rad.resolveQuickChatText('{{mesh_name}} ({{node_id}}) on {{channel}} @ {{coords}} | {{live_count}} | {{connectedness}} | {{kings}} | {{battery}} | {{ch_util}} | {{air_util}} | {{sats}}');
  assert.ok(resolved.includes('M6 (!15bd0c0b) on LongFast @ 43.1824, -77.5612'), 'Expected mesh_name, node_id, channel, and coords in: ' + resolved);
  assert.ok(resolved.includes('2 live/2 DB'), 'Expected live_count in: ' + resolved);
  assert.ok(resolved.includes('86/100 Fortress Mesh'), 'Expected connectedness score in: ' + resolved);
  assert.ok(resolved.includes('1 KING (ROOF)'), 'Expected KINGs in: ' + resolved);
  assert.ok(resolved.includes('92% 4.12V'), 'Expected battery in: ' + resolved);
  assert.ok(resolved.includes('13.5%'), 'Expected ch_util in: ' + resolved);
  assert.ok(resolved.includes('2.10%'), 'Expected air_util in: ' + resolved);
  assert.ok(resolved.includes('11 sats'), 'Expected sats in: ' + resolved);

  // 2. Custom slot creation + persistence + deleting all stays empty + auto-TX send
  const curSlots = rad.getSlots();
  assert.equal(curSlots.length, 5, 'Should start with 5 default tactical radial slots');
  assert.ok(!curSlots.some(s => s.template === '[ALERT] '), 'Default slots must not be bare [ALERT]');
  assert.ok(!curSlots.some(s => s.template.includes('{{mesh_name}}')), 'Default quick-chat slots should not repeat node name');
  rad.saveSlots([]);
  assert.equal(rad.getSlots().length, 0, 'Deleting all quick-chat slots must persist empty list instead of resetting to defaults');
  const updated = rad.saveSlots([
    ...curSlots,
    { id: 'qc_custom', label: 'MySitrep', icon: 'pin', sendNow: true, template: 'QTH {{coords}} {{connectedness}}' },
  ]);
  assert.equal(updated.length, 6, 'Should allow adding a 6th custom radial slot');

  // 3. Long-press Bell opens radial menu on narrow 344px screen without slot overlap
  win.innerWidth = 344;
  win.innerHeight = 760;
  const bell = byId.get('btnBell');
  assert.ok(bell.listeners.pointerdown && bell.listeners.pointerdown.length > 0, 'Bell must listen for pointerdown');
  bell.listeners.pointerdown[0]({ button: 0, pointerId: 1, preventDefault() {} });
  await new Promise(r => setTimeout(r, 310));
  assert.ok(byId.get('mcRadialBackdrop').classList.contains('open'), 'Long-press (>=260ms) on Bell must open radial menu');
  assert.ok(byId.get('mcRadialMenu').children.length >= 9, 'Radial menu should render 2 rings, hub, 6 slots, and + Add/Edit');
  const slotEls = [];
  const slotPos = [];
  for (const c of byId.get('mcRadialMenu').children) {
    if (c.classList && c.classList.contains('mc-radial-slot')) {
      slotEls.push(c);
      slotPos.push({ x: parseFloat(c.style.left), y: parseFloat(c.style.top) });
    } else if (c.classList && c.classList.contains('mc-radial-item')) {
      for (const sub of (c.children || [])) {
        if (sub.classList && sub.classList.contains('mc-radial-slot')) {
          slotEls.push(sub);
          slotPos.push({ x: parseFloat(c.style.left), y: parseFloat(c.style.top) });
        }
      }
    }
  }
  assert.equal(slotEls.length, 7, 'Must render all 6 custom slots + Edit Slots button');
  for (let i = 0; i < slotPos.length; i++) {
    for (let j = i + 1; j < slotPos.length; j++) {
      const dx = Math.abs(slotPos[i].x - slotPos[j].x);
      const dy = Math.abs(slotPos[i].y - slotPos[j].y);
      assert.ok(dx >= 78 || dy >= 48, `Radial slots ${i} and ${j} overlap on 344px screen (dx=${dx.toFixed(1)}, dy=${dy.toFixed(1)})`);
    }
  }

  // Activate custom TX slot directly and verify immediate sendChat
  await rad.activateRadialSlot(updated[5]);
  assert.equal(sentChats.length, 1, 'Auto-TX quick chat slot must send immediately');
  assert.ok(sentChats[0].text.includes('QTH 43.1824, -77.5612 86/100 Fortress Mesh'), 'Sent message must include resolved coordinates & connectedness score');

  // Activate draft slot and verify insertion into msgIn
  await rad.activateRadialSlot(updated[0]);
  assert.ok(byId.get('msgIn').value.includes('43.1824, -77.5612'), 'Draft slot must populate msgIn with coordinates');

  console.log('TACCHAT_RADIAL_OK');
})();
""".replace("__CHAT_PATH__", json.dumps(MOBILE_CHAT))
        out = self._run_node(harness)
        self.assertIn("TACCHAT_RADIAL_OK", out)


if __name__ == "__main__":
    unittest.main(verbosity=2)
