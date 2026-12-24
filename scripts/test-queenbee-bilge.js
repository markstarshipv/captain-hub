// Bilge monitoring test for the Queen Bee hub module and pages.
//
// Page side: extracts bilgeModel (and the helpers it uses) from the
// main page and the share viewer and checks the zone model: demo
// values until a bilge section is published, real values passed
// through with high water flagged, a missing zone degrading to a
// missing row, and alertText wording for the two bilge alert kinds.
// Also checks the section is wired into both pages and that the
// bilge cycle limit rides the settings fields on the main, viewer
// and alerts pages.
//
// Module side: a snapshot carrying a bilge high-water alert produces
// the alarm wording (not the generic limit text) through the Web
// Push watcher, a repeat snapshot does not re-notify, a bilge cycle
// breach uses the generic limit text, a bilge-alarm event notifies
// with its own text, and the alerts command accepts the new
// bilgeCyclePerHour limit in range and refuses it out of range.
//
// Run: node scripts/test-queenbee-bilge.js  (exit 0 = pass)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { createQueenBee } = require('../modules/queenbee');

let failures = 0;
function check(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name);
  if (!cond) failures++;
}

const qbDir = path.join(__dirname, '..', 'public', 'queenbee');
const mainPage = fs.readFileSync(path.join(qbDir, 'index.html'), 'utf8');
const viewerPage = fs.readFileSync(path.join(qbDir, 'view.html'), 'utf8');
const alertsPage = fs.readFileSync(path.join(qbDir, 'alerts.html'), 'utf8');

function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('function not found: ' + name);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error('unterminated function: ' + name);
}
function extractConst(src, name) {
  const start = src.indexOf('const ' + name + ' =');
  if (start < 0) throw new Error('const not found: ' + name);
  let depth = 0;
  for (let i = src.indexOf('=', start) + 1; i < src.length; i++) {
    const c = src[i];
    if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1) + ';';
    }
  }
  throw new Error('unterminated const: ' + name);
}

function pageModel(page, label) {
  const src = extractConst(page, 'DEMO_BILGE') + '\n' +
    ['fmtClock', 'fmtDayTime', 'fmtDur', 'bilgeModel']
      .map(n => extractFn(page, n)).join('\n');
  const mod = {};
  new Function('module', 'exports', src +
    ';module.exports = { bilgeModel };')(mod, mod.exports);
  const { bilgeModel } = mod.exports;

  const demo = bilgeModel({});
  check(label + ': no bilge section renders the demo zones',
    demo.demo === true && demo.zones.length === 2 &&
    demo.zones[0].name === 'ENGINE ROOM' &&
    demo.zones[1].name === 'FORWARD' &&
    demo.zones[0].runsToday === 3 && demo.zones[0].highWater === false &&
    demo.zones[0].lastRunText.includes(' \u00b7 1m'));

  const NOW = Date.parse('2026-12-24T17:00:00.000Z');
  const iso = ms => new Date(ms).toISOString();
  const real = bilgeModel({ bilge: {
    engineRoom: { running: true, highWater: true, runsToday: 7,
      runs24h: 9, runsLastHour: 4, lastRunAt: iso(NOW - 2 * 60000),
      lastRunDurSec: null },
    forward: { running: false, highWater: false, runsToday: 1,
      runs24h: 2, runsLastHour: 0, lastRunAt: iso(NOW - 3600000),
      lastRunDurSec: 35 },
  } });
  check(label + ': real section passes through, not demo',
    real.demo === false && real.zones[0].runsToday === 7 &&
    real.zones[0].runs24h === 9 && real.zones[1].runsToday === 1);
  check(label + ': running pump and tripped high water are flagged',
    real.zones[0].running === true && real.zones[0].highWater === true &&
    real.zones[0].lastRunText.endsWith(' \u00b7 RUNNING') &&
    real.zones[1].highWater === false &&
    real.zones[1].lastRunText.includes(' \u00b7 1m')); // 35 s rounds to 1m

  const partial = bilgeModel({ bilge: { engineRoom: {
    running: false, highWater: false, runsToday: 0, runs24h: 0,
    lastRunAt: null, lastRunDurSec: null } } });
  check(label + ': a zone the nodes have not reported is missing, ' +
        'and a zone with no runs shows a dash for the last run',
    partial.zones[1].missing === true &&
    partial.zones[0].missing === false &&
    partial.zones[0].lastRunText === '\u2013');

  check(label + ': BILGE card is wired into the page',
    page.includes('id="bilgeBody"') && page.includes('id="bilgeBadge"') &&
    page.includes('renderBilge(s)') &&
    page.includes("regDemo('bilge'"));
}

function pageAlerts(page, label) {
  const src = extractConst(page, 'ALERT_UNITS') + '\n' +
    extractConst(page, 'ALERT_LOW_KEYS') + '\n' +
    ['fmtNum', 'alertText'].map(n => extractFn(page, n)).join('\n');
  const mod = {};
  new Function('module', 'exports', src +
    ';module.exports = { alertText };')(mod, mod.exports);
  const { alertText } = mod.exports;
  check(label + ': high water alert text names the zone, no numbers',
    alertText({ key: 'bilgeHighWater:forward', label: 'Forward bilge',
      value: 'HIGH WATER', limit: null }) === 'Forward bilge HIGH WATER');
  check(label + ': cycle alert text carries runs/hr wording',
    alertText({ key: 'bilgeCycle:engineRoom',
      label: 'Engine room bilge pump cycling', value: 9, limit: 6 }) ===
      'Engine room bilge pump cycling 9 runs/hr above 6 runs/hr limit');
  check(label + ': bilge cycle limit is a settings field',
    page.includes("['bilgeCyclePerHour', 'BILGE PUMP CYCLES PER HOUR (MAX)']"));
}

pageModel(mainPage, 'main page');
pageModel(viewerPage, 'share viewer');
pageAlerts(mainPage, 'main page');
pageAlerts(viewerPage, 'share viewer');
pageAlerts(alertsPage, 'alerts page');
check('main page jump bar links the bilge section',
  mainPage.includes('<a href="#sec-bilge">BILGE</a>'));

/* ---- module side: watcher wording + command validation ---- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-bilge-'));
const dataFile = path.join(tmp, 'qb.json');
const sent = [];
function makeServer() {
  const app = express();
  app.use(express.json({ limit: '12mb' }));
  const qb = createQueenBee({
    pool: null,
    dataFile,
    requireAuth: (req, res, next) => {
      if (req.headers['x-test-session'] === '1') return next();
      return res.status(401).json({ error: 'Sign in required' });
    },
    reportToken: 'test-token',
    sessionLevel: () => 'manager',
    passwordLevel: () => 'manager',
    pushSender: async (sub, payloadText) => {
      sent.push(JSON.parse(payloadText));
    },
    disablePushTimer: true,
  });
  app.use('/queenbee', qb.router);
  return new Promise(resolve => {
    const server = app.listen(0, () => resolve({
      server, base: 'http://localhost:' + server.address().port }));
  });
}
const close = s => new Promise(r => s.close(r));
const TOKEN = { Authorization: 'Bearer test-token',
                'Content-Type': 'application/json' };
const SESSION = { 'x-test-session': '1', 'Content-Type': 'application/json' };

function post(base, url, headers, body) {
  return fetch(base + url, { method: 'POST', headers,
    body: JSON.stringify(body) });
}

(async () => {
  try {
    const { server, base } = await makeServer();
    // A subscription must exist before notifyAll will send anything.
    let r = await post(base, '/queenbee/api/push/subscribe', SESSION, {
      endpoint: 'https://push.example/sub1',
      keys: { p256dh: 'k1', auth: 'a1' } });
    check('push subscribe accepted', r.status === 200);

    const hwAlert = { key: 'bilgeHighWater:forward',
      label: 'Forward bilge', value: 'HIGH WATER', limit: null };
    r = await post(base, '/queenbee/api/update', TOKEN,
      { sentAt: new Date().toISOString(), alerts: [hwAlert], events: [] });
    check('snapshot with high water accepted', r.status === 200);
    check('high water notifies with the alarm wording',
      sent.length === 1 && sent[0].body === 'Bilge high water: Forward bilge' &&
      sent[0].tag === 'bilgeHighWater:forward');

    r = await post(base, '/queenbee/api/update', TOKEN,
      { sentAt: new Date().toISOString(), alerts: [hwAlert], events: [] });
    check('the same high water snapshot does not notify twice',
      r.status === 200 && sent.length === 1);

    r = await post(base, '/queenbee/api/update', TOKEN,
      { sentAt: new Date().toISOString(), alerts: [], events: [] });
    check('clearing snapshot accepted, no notification',
      r.status === 200 && sent.length === 1);

    const cycAlert = { key: 'bilgeCycle:engineRoom',
      label: 'Engine room bilge pump cycling', value: 9, limit: 6 };
    r = await post(base, '/queenbee/api/update', TOKEN,
      { sentAt: new Date().toISOString(), alerts: [cycAlert], events: [] });
    check('cycle breach notifies with the generic limit wording',
      r.status === 200 && sent.length === 2 &&
      sent[1].body ===
        'Alert: Engine room bilge pump cycling is 9 (limit 6)');

    const ev = { t: new Date().toISOString(), kind: 'bilge-alarm',
      text: 'Bilge high water: Forward bilge' };
    r = await post(base, '/queenbee/api/update', TOKEN,
      { sentAt: new Date().toISOString(), alerts: [], events: [ev] });
    check('a bilge-alarm event notifies with its own text and kind tag',
      r.status === 200 && sent.length === 3 &&
      sent[2].body === 'Bilge high water: Forward bilge' &&
      sent[2].tag === 'bilge-alarm');

    r = await post(base, '/queenbee/api/command', SESSION,
      { type: 'alerts', settings: { bilgeCyclePerHour: 8 } });
    check('alerts command accepts bilgeCyclePerHour in range',
      r.status === 200);
    r = await post(base, '/queenbee/api/command', SESSION,
      { type: 'alerts', settings: { bilgeCyclePerHour: 500 } });
    check('alerts command refuses bilgeCyclePerHour out of range',
      r.status === 400);

    await close(server);
  } catch (e) {
    check('module test completed without exception (' + e.message + ')', false);
    console.error(e);
  }
  console.log(failures ? ('\n' + failures + ' FAILURE(S)') : '\nALL PASS');
  process.exit(failures ? 1 : 0);
})();
