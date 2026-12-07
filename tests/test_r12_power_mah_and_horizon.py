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


if __name__ == "__main__":
    unittest.main(verbosity=2)
