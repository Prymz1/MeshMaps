import json
import os
import shutil
import subprocess
import unittest

from _bridge_test_helper import REPO_ROOT

UI_INDEX = os.path.join(REPO_ROOT, "ui", "index.html")


class TestR12PowerMahAndHorizon(unittest.TestCase):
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
            self.fail(f"Node power test failed (rc={res.returncode}):\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}")
        return res.stdout

    def test_power_mah_scaling_and_timeframe_invariance(self):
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
  let hrsBtns = [];
  let modeBtns = [];
  let capInput = null;
  let saveBtn = null;
  let resetBtn = null;
  return {
    id,
    _html: '',
    textContent: '',
    onclick: null,
    value: '',
    style: { setProperty() {} },
    focus() {},
    addEventListener() {},
    removeEventListener() {},
    set innerHTML(v) {
      this._html = String(v);
      hrsBtns = [...this._html.matchAll(/data-pm-hrs="(\d+)"/g)].map(m => ({
        getAttribute: () => m[1],
        onclick: null,
      }));
      modeBtns = [...this._html.matchAll(/data-pm-mode="([^"]+)"/g)].map(m => ({
        getAttribute: () => m[1],
        onclick: null,
      }));
      const capM = this._html.match(/id="manualCapInput"[^>]*value="([^"]+)"/);
      capInput = capM ? {
        id: 'manualCapInput',
        value: capM[1],
        style: { setProperty() {} },
        focus() {},
        addEventListener() {},
      } : null;
      saveBtn = this._html.includes('id="mmPmCapSave"') ? { id: 'mmPmCapSave', onclick: null } : null;
      resetBtn = this._html.includes('id="resetCapBtn"') ? { id: 'resetCapBtn', onclick: null } : null;
    },
    get innerHTML() { return this._html; },
    querySelector(sel) {
      if (sel === '#manualCapInput') return capInput;
      if (sel === '#mmPmCapSave') return saveBtn;
      if (sel === '#resetCapBtn') return resetBtn;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-pm-hrs]') return hrsBtns;
      if (sel === '[data-pm-mode]') return modeBtns;
      return [];
    },
  };
}
['mmPowerModalTitle', 'mmPowerModalSub', 'mmPowerModalBody'].forEach(id => { elements[id] = makeEl(id); });

const ctx = {
  Math, Number, String, Array, Boolean, Object, Date, JSON, RegExp, Set, Map,
  localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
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

const body = elements.mmPowerModalBody;
const nowSec = Math.floor(Date.now() / 1000);
function parseReserveHours(htmlStr) {
  const m = htmlStr.match(/Reserve<\/div>\s*<div[^>]*>([^<]+)</);
  assert.ok(m, 'Missing Reserve cell in modal HTML');
  return m[1].trim();
}
function parseStoredLabel(htmlStr) {
  const m = htmlStr.match(/Stored:\s*([^<]+)/);
  assert.ok(m, 'Missing Stored mAh label in modal HTML');
  return m[1].trim();
}

// 1. Reproduce exact 27h-vs-50h pattern: 11h total span with drop inside last 6h
const dropNode = {
  id: '!deadbeef',
  _id: '!deadbeef',
  name: 'Field Node',
  shortName: 'FLD1',
  hwModel: 'RAK4631',
  role: 'CLIENT',
  battery: 78,
  voltage: 3.96,
  lastHeard: nowSec,
  powerHistory: [
    { ts: nowSec - 11 * 3600, pct: 100, v: 4.18 },
    { ts: nowSec - 6 * 3600,  pct: 100, v: 4.18 },
    { ts: nowSec - 0.5 * 3600, pct: 79, v: 3.97 },
    { ts: nowSec,             pct: 78,  v: 3.96 },
  ],
};

ctx.openPowerModalForNode(dropNode);
const reservesByHorizon = {};
for (const h of [6, 12, 24, 168, 0]) {
  const btn = body.querySelectorAll('[data-pm-hrs]').find(b => Number(b.getAttribute()) === h);
  assert.ok(btn && btn.onclick, `Missing timeframe button ${h}`);
  btn.onclick();
  reservesByHorizon[h] = parseReserveHours(body.innerHTML);
}
const distinctReserves = new Set(Object.values(reservesByHorizon));
assert.equal(distinctReserves.size, 1, `Reserve must stay identical across all timeframes, got ${JSON.stringify(reservesByHorizon)}`);

// 2. Small 1% drop over 16h (MNT2 pattern) must not inflate to 570h / 1140h / 1761h across zoom tabs
const mntNode = {
  id: '!3d69297c',
  _id: '!3d69297c',
  name: 'MNT2',
  shortName: 'MNT2',
  hwModel: 'RAK4631',
  role: 'CLIENT',
  battery: 95,
  voltage: 4.132,
  lastHeard: nowSec,
  powerHistory: [
    { ts: nowSec - 16 * 3600, pct: 96, v: 4.136 },
    { ts: nowSec - 8 * 3600,  pct: 96, v: 4.135 },
    { ts: nowSec,             pct: 95, v: 4.132 },
  ],
};
ctx.openPowerModalForNode(mntNode);
const mntReserves = [];
for (const h of [6, 12, 24, 168, 0]) {
  body.querySelectorAll('[data-pm-hrs]').find(b => Number(b.getAttribute()) === h).onclick();
  const r = parseReserveHours(body.innerHTML);
  mntReserves.push(r);
  assert.ok(Number(r.replace(/[^0-9]/g, '')) < 300, `Expected physics-grounded reserve on MNT2, got ${r}`);
}
assert.equal(new Set(mntReserves).size, 1, `MNT2 reserve must be timeframe-invariant, got ${mntReserves.join(',')}`);

// 3. Updating mAh via #manualCapInput + #mmPmCapSave MUST scale Reserve proportionally even with steep downward history
ctx.openPowerModalForNode(dropNode);
const baseHrs = Number(parseReserveHours(body.innerHTML).replace(/h$/, ''));
assert.ok(baseHrs > 0, `Expected positive baseline hours, got ${baseHrs}`);

body.querySelector('#manualCapInput').value = '4000';
body.querySelector('#mmPmCapSave').onclick();
const doubledHrs = Number(parseReserveHours(body.innerHTML).replace(/h$/, ''));
assert.ok(
  Math.abs(doubledHrs - baseHrs * 2) <= 2,
  `Expected ~2x reserve (${baseHrs * 2}h) when doubling 2000->4000 mAh, got ${doubledHrs}h`
);

// Must stay invariant across timeframe clicks after mAh override too
body.querySelectorAll('[data-pm-hrs]').find(b => Number(b.getAttribute()) === 6).onclick();
assert.equal(Number(parseReserveHours(body.innerHTML).replace(/h$/, '')), doubledHrs);

body.querySelector('#manualCapInput').value = '1000';
body.querySelector('#mmPmCapSave').onclick();
const halvedHrs = Number(parseReserveHours(body.innerHTML).replace(/h$/, ''));
assert.ok(
  Math.abs(halvedHrs - Math.round(baseHrs * 0.5)) <= 2,
  `Expected ~0.5x reserve (${Math.round(baseHrs * 0.5)}h) when halving 2000->1000 mAh, got ${halvedHrs}h`
);

// Reset Default restores hardware default (2000 mAh) reserve
body.querySelector('#resetCapBtn').onclick();
const resetHrs = Number(parseReserveHours(body.innerHTML).replace(/h$/, ''));
assert.equal(resetHrs, baseHrs, `Expected Reset Default to restore ${baseHrs}h, got ${resetHrs}h`);

// 4. Mini popup card runtime also responds directly to mAh changes and matches modal estimate
store.set('mm_pwr_mah_!deadbeef', '4000');
const card4k = ctx.buildNodePowerSectionHtml(dropNode);
store.set('mm_pwr_mah_!deadbeef', '1000');
const card1k = ctx.buildNodePowerSectionHtml(dropNode);
assert.notEqual(card4k, card1k, 'Mini popup card must update when custom mAh changes');
const est1k = ctx._computePowerEstimate(ctx._inferPowerProfile(dropNode), dropNode);
store.set('mm_pwr_mah_!deadbeef', '4000');
const est4k = ctx._computePowerEstimate(ctx._inferPowerProfile(dropNode), dropNode);
assert.ok(est4k.hrsLeft > est1k.hrsLeft * 3.8, `Expected ~4x runtime between 1000 and 4000 mAh (${est1k.hrsLeft} vs ${est4k.hrsLeft})`);

// 5. Solar nodes reflect Stored mAh updates immediately when capacity is saved
const solarNode = {
  id: '!29dfa449',
  _id: '!29dfa449',
  name: 'Solar Router',
  shortName: 'SOLR',
  hwModel: 'RAK4631',
  role: 'ROUTER',
  battery: 80,
  voltage: 4.10,
  extPower: true,
  lastHeard: nowSec,
  powerHistory: [
    { ts: nowSec - 7200, pct: 75, v: 4.02, extPower: false },
    { ts: nowSec,        pct: 80, v: 4.10, extPower: true },
  ],
};
ctx.openPowerModalForNode(solarNode);
assert.equal(parseReserveHours(body.innerHTML), 'Solar (Indef)');
const storedBefore = parseStoredLabel(body.innerHTML);
body.querySelector('#manualCapInput').value = '6000';
body.querySelector('#mmPmCapSave').onclick();
const storedAfter = parseStoredLabel(body.innerHTML);
assert.notEqual(storedBefore, storedAfter);
assert.ok(storedAfter.includes('4,800') && storedAfter.includes('6,000'), `Expected 4,800 / 6,000 mAh, got ${storedAfter}`);

console.log('POWER_MAH_HORIZON_OK');
""".replace("__HTML_PATH__", json.dumps(UI_INDEX))

        out = self._run_node(harness)
        self.assertIn("POWER_MAH_HORIZON_OK", out)

    def test_solar_to_battery_toggle_turns_chart_blue_even_when_charging_or_ext_power(self):
        harness = r"""
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const html = fs.readFileSync(__HTML_PATH__, 'utf8');
const startIdx = html.indexOf('const _OCV_CURVE');
const endIdx = html.indexOf('function scheduleStackLayout');
if (startIdx < 0 || endIdx <= startIdx) {
  throw new Error('Could not locate power + dropdown functions slice in ui/index.html');
}
const snippets = html.slice(startIdx, endIdx);

const store = new Map();
const elements = {};
const dispatchedEvents = [];

function makeModalEl(id) {
  let hrsBtns = [];
  let modeBtns = [];
  let viewBtns = [];
  let capInput = null;
  let saveBtn = null;
  let resetBtn = null;
  return {
    id,
    _html: '',
    textContent: '',
    onclick: null,
    value: '',
    style: { setProperty() {} },
    focus() {},
    addEventListener() {},
    removeEventListener() {},
    set innerHTML(v) {
      this._html = String(v);
      hrsBtns = [...this._html.matchAll(/data-pm-hrs="(\d+)"/g)].map(m => ({
        getAttribute: () => m[1],
        onclick: null,
      }));
      modeBtns = [...this._html.matchAll(/data-pm-mode="([^"]+)"/g)].map(m => ({
        getAttribute: () => m[1],
        onclick: null,
      }));
      viewBtns = [...this._html.matchAll(/data-pm-view="([^"]+)"/g)].map(m => ({
        getAttribute: () => m[1],
        onclick: null,
      }));
      const capM = this._html.match(/id="manualCapInput"[^>]*value="([^"]+)"/);
      capInput = capM ? {
        id: 'manualCapInput',
        value: capM[1],
        style: { setProperty() {} },
        focus() {},
        addEventListener() {},
      } : null;
      saveBtn = this._html.includes('id="mmPmCapSave"') ? { id: 'mmPmCapSave', onclick: null } : null;
      resetBtn = this._html.includes('id="resetCapBtn"') ? { id: 'resetCapBtn', onclick: null } : null;
    },
    get innerHTML() { return this._html; },
    querySelector(sel) {
      if (sel === '#manualCapInput') return capInput;
      if (sel === '#mmPmCapSave') return saveBtn;
      if (sel === '#resetCapBtn') return resetBtn;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-pm-hrs]') return hrsBtns;
      if (sel === '[data-pm-mode]') return modeBtns;
      if (sel === '[data-pm-view]') return viewBtns;
      return [];
    },
  };
}
['mmPowerModalTitle', 'mmPowerModalSub', 'mmPowerModalBody'].forEach(id => { elements[id] = makeModalEl(id); });

function makeCardWrap() {
  const mkBtn = () => ({ onclick: null, classList: { toggle() {} }, setAttribute() {}, addEventListener() {} });
  let htmlStr = '';
  let subNodes = {};
  return {
    className: '',
    _attrs: {},
    setAttribute(k, v) { this._attrs[k] = String(v); },
    set innerHTML(v) {
      htmlStr = String(v);
      subNodes = {
        '.nd-close': mkBtn(),
        '.nd-king-dd': null,
        '.nd-king-dd-btn': null,
        '[data-king-role]': null,
        '.b-viewshed': mkBtn(),
        '.b-navto': mkBtn(),
        '.nd-star-btn': mkBtn(),
        '[data-pwr-mah]': htmlStr.includes('data-pwr-mah') ? mkBtn() : null,
        '[data-mah-editor]': null,
        '[data-pwr-solar]': htmlStr.includes('data-pwr-solar') ? mkBtn() : null,
        '.b-start': mkBtn(),
        '.b-end': mkBtn(),
        '.pwr-box[data-open-power-modal]': htmlStr.includes('data-open-power-modal') ? mkBtn() : null,
        '.los-box': null,
        '.b-spof': null,
        '.b-tr': null,
      };
    },
    get innerHTML() { return htmlStr; },
    querySelector(sel) { return subNodes[sel] || null; },
    querySelectorAll() { return []; },
  };
}

let lastPopupWrap = null;
const ctx = {
  Math, Number, String, Array, Boolean, Object, Date, JSON, RegExp, Set, Map,
  localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  },
  document: {
    getElementById: (id) => elements[id] || null,
    createElement: () => makeCardWrap(),
  },
  window: {
    dispatchEvent: (ev) => { dispatchedEvents.push(ev); return true; },
  },
  CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts && opts.detail; } },
  mmIcon: (name) => `<svg data-mm-ico="${name}"></svg>`,
  escHtml: (s) => String(s ?? ''),
  mmDistUnit: () => 'mi',
  openMmModal: () => {},
  isNodeStarred: () => false,
  getReferenceOrigin: () => null,
  haversineKm: () => 0,
  fmtDistKm: () => '0.00 mi',
  fmtDistShortKm: () => '0.00 mi',
  shortLabelFor: (id) => String(id || ''),
  fmtAgo: () => 'just now',
  getKingOverride: () => 'auto',
  kingNodesMap: new Map(),
  computedRoutes: new Map(),
  simDroppedIds: new Set(),
  latestNodes: [],
  activePopup: {
    setDOMContent(dom) { lastPopupWrap = dom; },
  },
  selectedNodeId: null,
};
ctx.window.window = ctx.window;
vm.createContext(ctx);
vm.runInContext(snippets, ctx);

const nowSec = Math.floor(Date.now() / 1000);

function assertMiniChartColor(cardHtml, expectedStroke, expectedSoc, label) {
  const polyMatches = [...cardHtml.matchAll(/<polyline[^>]*stroke="([^"]+)"/g)].map(m => m[1]);
  const mainStroke = polyMatches[polyMatches.length - 1];
  assert.equal(mainStroke, expectedStroke, `${label}: main polyline stroke expected ${expectedStroke}, got ${mainStroke}`);
  const areaM = cardHtml.match(/<polygon[^>]*fill="([^"]+)"/);
  assert.ok(areaM, `${label}: missing area polygon`);
  assert.equal(areaM[1], expectedStroke, `${label}: area fill expected ${expectedStroke}, got ${areaM[1]}`);
  const pwrTextM = cardHtml.match(/<text[^>]*fill="([^"]+)"[^>]*>PWR \/\//);
  assert.ok(pwrTextM, `${label}: missing PWR // label`);
  assert.equal(pwrTextM[1], expectedStroke, `${label}: PWR // label expected ${expectedStroke}, got ${pwrTextM[1]}`);
  const socTextM = cardHtml.match(/<text[^>]*fill="([^"]+)"[^>]*>SOC /);
  assert.ok(socTextM, `${label}: missing SOC label`);
  assert.equal(socTextM[1], expectedSoc, `${label}: SOC label expected ${expectedSoc}, got ${socTextM[1]}`);
}

// Case 1 & 2: User's real-world node profiles (ThinkNode M6 base 8b2a & ThinkNode M5 handheld 3cf0)
// both report extPower: true even after switching from Solar -> Battery.
const testNodes = [
  {
    label: 'ThinkNode M6 Base (extPower=true, 100%)',
    node: {
      id: '!15bd0c0b',
      _id: '!15bd0c0b',
      name: "Prymz's Base station",
      shortName: 'BASE',
      hwModel: 'THINKNODE_M6',
      role: 'CLIENT_BASE',
      battery: 100,
      voltage: 4.165,
      extPower: true,
      lastHeard: nowSec,
      powerHistory: [
        { ts: nowSec - 7200, pct: 100, v: 4.180, extPower: false, chUtil: 4.8, airUtilTx: 0.45 },
        { ts: nowSec - 3600, pct: 100, v: 4.170, extPower: true, chUtil: 5.1, airUtilTx: 0.80 },
        { ts: nowSec,        pct: 100, v: 4.165, extPower: true, chUtil: 5.5, airUtilTx: 0.96 },
      ],
    },
  },
  {
    label: 'ThinkNode M5 Handheld (extPower=true, 75%)',
    node: {
      id: '!76bf3cf0',
      _id: '!76bf3cf0',
      name: "Prymz's Node",
      shortName: 'HAND',
      hwModel: 'THINKNODE_M5',
      role: 'CLIENT',
      isLocalActive: true,
      battery: 75,
      voltage: 3.943,
      extPower: true,
      lastHeard: nowSec,
      powerHistory: [
        { ts: nowSec - 7200, pct: 76, v: 3.950, extPower: false, chUtil: 1.9, airUtilTx: 0.14 },
        { ts: nowSec - 3600, pct: 75, v: 3.947, extPower: true, chUtil: 1.2, airUtilTx: 0.14 },
        { ts: nowSec,        pct: 75, v: 3.943, extPower: true, chUtil: 0.0, airUtilTx: 0.14 },
      ],
    },
  },
  {
    label: 'Positive-slope node (extPower=false, recentSlopePctHr > 0.15)',
    node: {
      id: '!396bd276',
      _id: '!396bd276',
      name: 'RFC1',
      shortName: 'RFC1',
      hwModel: 'RAK4631',
      role: 'CLIENT_BASE',
      battery: 41,
      voltage: 3.645,
      extPower: false,
      lastHeard: nowSec,
      powerHistory: [
        { ts: nowSec - 7200, pct: 39, v: 3.620, extPower: false },
        { ts: nowSec,        pct: 41, v: 3.645, extPower: false },
      ],
    },
  },
  {
    label: 'Sensor current + high voltage + solarV node',
    node: {
      id: '!aa11bb22',
      _id: '!aa11bb22',
      name: 'Solar Sensor Node',
      shortName: 'SENS',
      hwModel: 'RAK4631',
      role: 'ROUTER',
      battery: 101,
      voltage: 4.28,
      solarV: 5.15,
      currentMa: 95,
      extPower: true,
      lastHeard: nowSec,
      powerHistory: [
        { ts: nowSec - 3600, pct: 98, v: 4.18, extPower: true },
        { ts: nowSec,        pct: 100, v: 4.28, extPower: true },
      ],
    },
  },
];

for (const tc of testNodes) {
  const nd = tc.node;
  ctx.selectedNodeId = nd._id;
  store.clear();

  // Initially auto-detected as Solar (amber)
  const initialCard = ctx.buildNodeDropdownCard(nd);
  assertMiniChartColor(initialCard.innerHTML, '#fbbf24', '#fbbf24', `${tc.label} initial solar`);
  assert.ok(initialCard.innerHTML.includes('pwr-box mm-hud-box clickable solar'));

  // Click inline Solar -> Batt toggle button
  const solBtn = initialCard.querySelector('[data-pwr-solar]');
  assert.ok(solBtn && typeof solBtn.onclick === 'function', `${tc.label}: missing [data-pwr-solar] handler`);
  solBtn.onclick({ stopPropagation() {} });

  assert.equal(store.get('mm_pwr_solar_' + nd.id.toLowerCase()), '0');
  assert.ok(lastPopupWrap, `${tc.label}: popup did not refresh on toggle`);
  assertMiniChartColor(lastPopupWrap.innerHTML, '#38bdf8', '#34d399', `${tc.label} switched to Battery`);
  assert.ok(!lastPopupWrap.innerHTML.includes('pwr-box mm-hud-box clickable solar'));
  assert.ok(lastPopupWrap.innerHTML.includes('>Batt</button>'));

  // Modal view (both Voltage/Battery view and + ChUtil/AirUtil view) must also render blue #38bdf8
  ctx.openPowerModalForNode(nd);
  const modalBody = elements.mmPowerModalBody;
  const modalPoly1 = modalBody.innerHTML.match(/<polyline[^>]*stroke="([^"]+)"/);
  assert.ok(modalPoly1 && modalPoly1[1] === '#38bdf8', `${tc.label}: modal battery view must stroke #38bdf8`);
  const utilBtn = modalBody.querySelectorAll('[data-pm-view]').find(b => b.getAttribute() === 'util');
  utilBtn.onclick();
  const utilBattPoly = modalBody.innerHTML.match(/<polyline points="[^"]+" fill="none" stroke="([^"]+)" stroke-width="2\.2" stroke-linecap="round">/);
  assert.ok(utilBattPoly && utilBattPoly[1] === '#38bdf8', `${tc.label}: modal util view Batt line must stroke #38bdf8`);

  // Switch back from Battery -> Solar inside modal and confirm popup card returns to amber #fbbf24
  const solarModeBtn = modalBody.querySelectorAll('[data-pm-mode]').find(b => b.getAttribute() === 'solar');
  solarModeBtn.onclick();
  assert.equal(store.get('mm_pwr_solar_' + nd.id.toLowerCase()), '1');
  assertMiniChartColor(lastPopupWrap.innerHTML, '#fbbf24', '#fbbf24', `${tc.label} switched back to Solar`);
}

// Case 3: Low battery (<= 20%) switched from Solar to Battery should show low-battery red (#ef4444), not amber (#fbbf24)
const lowBattNode = {
  id: '!12340015',
  _id: '!12340015',
  name: 'Low Batt Solar',
  shortName: 'LOWB',
  hwModel: 'THINKNODE_M5',
  role: 'CLIENT',
  battery: 15,
  voltage: 3.46,
  extPower: true,
  lastHeard: nowSec,
  powerHistory: [
    { ts: nowSec - 3600, pct: 16, v: 3.48, extPower: true },
    { ts: nowSec,        pct: 15, v: 3.46, extPower: true },
  ],
};
store.set('mm_pwr_solar_!12340015', '0');
const lowBattHtml = ctx.buildNodePowerSectionHtml(lowBattNode);
assertMiniChartColor(lowBattHtml, '#ef4444', '#f87171', 'Low battery <= 20% in Battery mode');

// Verify custom event fired during mode switches
assert.ok(dispatchedEvents.some(e => e.type === 'mm-power-mode-changed' && e.detail && e.detail.isSolar === false));
assert.ok(dispatchedEvents.some(e => e.type === 'mm-power-mode-changed' && e.detail && e.detail.isSolar === true));

// Case 4: Node object with only `id` (missing `_id`) still refreshes popup on Solar->Batt and mAh Save/Reset
const noUnderscoreNode = {
  id: '!76bf3cf0',
  name: "Prymz's Node",
  shortName: '3cf0',
  hwModel: 'THINKNODE_M5',
  role: 'CLIENT',
  battery: 100,
  voltage: 4.145,
  extPower: true,
  lastHeard: nowSec,
  powerHistory: [
    { ts: nowSec - 3600, pct: 75, v: 3.944, extPower: false },
    { ts: nowSec,        pct: 100, v: 4.145, extPower: true },
  ],
};
store.clear();
lastPopupWrap = null;
ctx.selectedNodeId = '!76bf3cf0';
ctx.openPowerModalForNode(noUnderscoreNode);
elements.mmPowerModalBody.querySelectorAll('[data-pm-mode]').find(b => b.getAttribute() === 'batt').onclick();
assert.ok(lastPopupWrap, 'Popup must refresh even when n._id is unset');
assertMiniChartColor(lastPopupWrap.innerHTML, '#38bdf8', '#34d399', 'Node without _id switched to Battery');
lastPopupWrap = null;
elements.mmPowerModalBody.querySelector('#manualCapInput').value = '2400';
elements.mmPowerModalBody.querySelector('#mmPmCapSave').onclick();
assert.ok(lastPopupWrap && lastPopupWrap.innerHTML.includes('2400 mAh'), 'Popup must refresh on mAh save when n._id is unset');
lastPopupWrap = null;
elements.mmPowerModalBody.querySelector('#resetCapBtn').onclick();
assert.ok(lastPopupWrap && lastPopupWrap.innerHTML.includes('1200 mAh'), 'Popup must refresh on mAh reset when n._id is unset');

// Case 5: Verify selectNode populates _id/selectedNodeId and popSig tracks extPower + powerHistory + mm_pwr_solar_
assert.ok(html.includes('if (!n._id) n._id = _targetKey;'));
assert.ok(html.includes('mm_pwr_solar_') && html.includes('Boolean(n.extPower)'), 'popSig must include extPower and mm_pwr_solar_');

console.log('SOLAR_BATTERY_COLOR_OK');
""".replace("__HTML_PATH__", json.dumps(UI_INDEX))

        out = self._run_node(harness)
        self.assertIn("SOLAR_BATTERY_COLOR_OK", out)


if __name__ == "__main__":
    unittest.main(verbosity=2)
