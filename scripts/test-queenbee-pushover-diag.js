// Pushover diagnostics test for the Queen Bee hub module.
//
// Every hub Pushover attempt records its outcome in the watcher
// state as lastPushover ({ at, ok, detail }), exposed on
// /queenbee/api/latest.json and /queenbee/api/view.json, and a
// one-shot boot test sends "Queen Bee hub test: Pushover is
// connected." once per process start when both keys are set. This
// test drives file-mode instances with a stubbed global fetch (only
// api.pushover.net is intercepted; the test's own HTTP goes to the
// real fetch):
//   A. no keys: no send attempted, no crash, lastPushover stays null.
//   B. fake keys, Pushover answers 400: the boot test fires exactly
//      once, the failure is recorded with Pushover's own error text,
//      and neither key value appears anywhere in the record.
//   C. fake keys, Pushover answers 200: the offline and back-online
//      sends each update lastPushover with ok:true.
//
// Run: node scripts/test-queenbee-pushover-diag.js  (exit 0 = pass)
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

/* ---- stubbed fetch: intercept Pushover only ---- */
const realFetch = global.fetch;
const pushoverCalls = []; // { message, title } per intercepted call
let pushoverResponder = async () => ({ ok: true, status: 200,
  json: async () => ({ status: 1 }) });
global.fetch = async (url, init) => {
  if (String(url).startsWith('https://api.pushover.net/')) {
    const body = init && init.body;
    pushoverCalls.push({
      message: body && body.get ? body.get('message') : null,
      title: body && body.get ? body.get('title') : null,
    });
    return pushoverResponder();
  }
  return realFetch(url, init);
};

delete process.env.GMAIL_APP_PASSWORD;

function makeServer(opts) {
  const app = express();
  app.use(express.json({ limit: '12mb' }));
  const qb = createQueenBee(Object.assign({
    pool: null,
    requireAuth: (req, res, next) => next(),
    reportToken: 'test-token',
    sessionLevel: () => 'manager',
    passwordLevel: () => 'manager',
    pushSender: async () => {},
  }, opts));
  app.use('/queenbee', qb.router);
  return new Promise(resolve => {
    const server = app.listen(0, () => resolve({
      server, qb, base: 'http://localhost:' + server.address().port }));
  });
}
const close = s => new Promise(r => s.close(r));
const TOKEN = { Authorization: 'Bearer test-token',
                'Content-Type': 'application/json' };
function post(base, url, body) {
  return realFetch(base + url, { method: 'POST', headers: TOKEN,
    body: JSON.stringify(body) });
}
async function latest(base) {
  const r = await realFetch(base + '/queenbee/api/latest.json');
  return r.json();
}
async function waitFor(fn, ms) {
  const deadline = Date.now() + (ms || 3000);
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await new Promise(r => setTimeout(r, 25));
  }
}
const snap = () => ({ sentAt: new Date().toISOString(), alerts: [], events: [] });

(async () => {
  try {
    /* ---- instance A: no Pushover keys ---- */
    delete process.env.PUSHOVER_USER_KEY;
    delete process.env.PUSHOVER_API_TOKEN;
    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-po-none-'));
    let fakeNowA = Date.now();
    const a = await makeServer({
      dataFile: path.join(tmpA, 'qb.json'),
      nowFn: () => fakeNowA,
      disablePushTimer: true,
    });
    let r = await post(a.base, '/queenbee/api/update', snap());
    check('A: snapshot accepted', r.status === 200);
    fakeNowA += 20 * 60 * 1000;
    const firedA = await a.qb._push.checkStale();
    check('A: stale flow with no keys does not fire Pushover',
      firedA === false && pushoverCalls.length === 0);
    const directA = await a.qb._push.notifyPushover('should not send');
    check('A: notifyPushover with no keys returns false, no fetch',
      directA === false && pushoverCalls.length === 0);
    let lj = await latest(a.base);
    check('A: latest.json carries lastPushover null',
      'lastPushover' in lj && lj.lastPushover === null);
    await close(a.server);

    /* ---- instance B: fake keys, Pushover rejects ---- */
    process.env.PUSHOVER_USER_KEY = 'fake-user-key-0123456789abcd';
    process.env.PUSHOVER_API_TOKEN = 'fake-app-token-0123456789abcd';
    pushoverResponder = async () => ({ ok: false, status: 400,
      json: async () => ({ errors: ['application token is invalid'] }) });
    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-po-bad-'));
    let fakeNowB = Date.now();
    const b = await makeServer({
      dataFile: path.join(tmpB, 'qb.json'),
      nowFn: () => fakeNowB,
      // no disablePushTimer: the boot test is allowed to fire
    });
    const bootRec = await waitFor(async () => {
      const j = await latest(b.base);
      return j.lastPushover;
    });
    check('B: boot test recorded a lastPushover outcome', !!bootRec);
    check('B: boot test sent exactly one Pushover message',
      pushoverCalls.length === 1 &&
      pushoverCalls[0].message === 'Queen Bee hub test: Pushover is connected.');
    check('B: recorded outcome is the Pushover failure verbatim',
      !!bootRec && bootRec.ok === false &&
      bootRec.detail === 'HTTP 400: application token is invalid' &&
      typeof bootRec.at === 'string');
    check('B: the record never contains the key or token values',
      !!bootRec && !JSON.stringify(bootRec).includes('fake-user-key') &&
      !JSON.stringify(bootRec).includes('fake-app-token'));
    await b.qb._push.pushoverBootTest();
    await b.qb._push.pushoverBootTest();
    check('B: the boot test fires once per process, not per call',
      pushoverCalls.length === 1);

    r = await post(b.base, '/queenbee/api/update', snap());
    check('B: snapshot accepted', r.status === 200);
    fakeNowB += 20 * 60 * 1000;
    await b.qb._push.checkStale();
    check('B: the offline send is attempted and recorded too',
      pushoverCalls.length === 2 &&
      pushoverCalls[1].message ===
        'Queen Bee is offline: no data from the Pi for over 15 minutes.');
    lj = await latest(b.base);
    check('B: lastPushover still shows the failure after the offline attempt',
      !!lj.lastPushover && lj.lastPushover.ok === false &&
      lj.lastPushover.detail === 'HTTP 400: application token is invalid');
    await close(b.server);

    /* ---- instance C: fake keys, Pushover accepts ---- */
    pushoverResponder = async () => ({ ok: true, status: 200,
      json: async () => ({ status: 1 }) });
    const before = pushoverCalls.length;
    const tmpC = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-po-ok-'));
    let fakeNowC = Date.now();
    const c = await makeServer({
      dataFile: path.join(tmpC, 'qb.json'),
      nowFn: () => fakeNowC,
    });
    const bootOk = await waitFor(async () => {
      const j = await latest(c.base);
      return j.lastPushover && j.lastPushover.ok ? j.lastPushover : null;
    });
    check('C: boot test success recorded as ok with the HTTP status',
      !!bootOk && bootOk.detail === 'HTTP 200');
    r = await post(c.base, '/queenbee/api/update', snap());
    check('C: snapshot accepted', r.status === 200);
    fakeNowC += 20 * 60 * 1000;
    const firedC = await c.qb._push.checkStale();
    check('C: stale check fires the offline Pushover',
      firedC === true && pushoverCalls.length === before + 2 &&
      pushoverCalls[before + 1].message ===
        'Queen Bee is offline: no data from the Pi for over 15 minutes.');
    lj = await latest(c.base);
    check('C: offline send recorded ok',
      !!lj.lastPushover && lj.lastPushover.ok === true &&
      lj.lastPushover.detail === 'HTTP 200');
    r = await post(c.base, '/queenbee/api/update', snap());
    check('C: fresh push sends the back-online Pushover',
      r.status === 200 && pushoverCalls.length === before + 3 &&
      pushoverCalls[before + 2].message === 'Queen Bee is back online.');
    lj = await latest(c.base);
    check('C: back-online send recorded ok',
      !!lj.lastPushover && lj.lastPushover.ok === true);
    await close(c.server);
  } catch (e) {
    check('module test completed without exception (' + e.message + ')', false);
    console.error(e);
  } finally {
    global.fetch = realFetch;
    delete process.env.PUSHOVER_USER_KEY;
    delete process.env.PUSHOVER_API_TOKEN;
  }
  console.log(failures ? ('\n' + failures + ' FAILURE(S)') : '\nALL PASS');
  process.exit(failures ? 1 : 0);
})();
