// Offline/recovery EMAIL alert test for the Queen Bee hub module.
//
// The hub sends the Pi-offline and back-online emails itself (Gmail
// SMTP, the inquiries.js pattern) so they need no approval step.
// This test drives a file-mode instance with a stubbed mailSender
// (the pushSender pattern): a snapshot goes stale, checkStale fires
// exactly one "Queen Bee offline alert" email to mark@spurling.net,
// a repeat checkStale sends nothing more, and the next fresh push
// sends exactly one "Queen Bee back online" email. A second instance
// with no mailSender and GMAIL_APP_PASSWORD unset must skip silently
// without throwing.
//
// Run: node scripts/test-queenbee-offline-email.js  (exit 0 = pass)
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

// Deterministic channels: Pushover stays silent (no keys) and the
// no-password instance below really has no password to find.
delete process.env.PUSHOVER_USER_KEY;
delete process.env.PUSHOVER_API_TOKEN;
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
    disablePushTimer: true,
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
  return fetch(base + url, { method: 'POST', headers: TOKEN,
    body: JSON.stringify(body) });
}
const snap = () => ({ sentAt: new Date().toISOString(), alerts: [], events: [] });

(async () => {
  try {
    /* ---- instance 1: stubbed mail transport ---- */
    const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-mail-'));
    const emails = [];
    let fakeNow = Date.now();
    const one = await makeServer({
      dataFile: path.join(tmp1, 'qb.json'),
      nowFn: () => fakeNow,
      mailSender: async m => { emails.push(m); },
    });

    let r = await post(one.base, '/queenbee/api/update', snap());
    check('first snapshot accepted (seeds the watcher)', r.status === 200);
    check('no email while the data is fresh', emails.length === 0);

    let fired = await one.qb._push.checkStale();
    check('checkStale on fresh data fires nothing',
      fired === false && emails.length === 0);

    fakeNow += 20 * 60 * 1000; // newest snapshot is now 20 minutes old
    fired = await one.qb._push.checkStale();
    check('stale checkStale fires', fired === true);
    check('exactly one offline email sent', emails.length === 1);
    const off = emails[0] || {};
    check('offline email goes to mark@spurling.net',
      off.to === 'mark@spurling.net');
    check('offline email subject is exact',
      off.subject === 'Queen Bee offline alert');
    check('offline email says the boat stopped reporting, with the ' +
          'last push time in Eastern and the usual causes',
      typeof off.text === 'string' &&
      off.text.includes('Queen Bee has stopped reporting.') &&
      /\d{1,2}:\d{2}/.test(off.text) && /\b(EST|EDT)\b/.test(off.text) &&
      off.text.includes('marina internet'));
    check('offline email has no em dash',
      typeof off.text === 'string' && !off.text.includes('\u2014'));

    fired = await one.qb._push.checkStale();
    check('a repeat stale check sends no second offline email',
      emails.length === 1);

    r = await post(one.base, '/queenbee/api/update', snap());
    check('fresh push accepted', r.status === 200);
    check('the fresh push sends exactly one back-online email',
      emails.length === 2 && emails[1].subject === 'Queen Bee back online' &&
      emails[1].to === 'mark@spurling.net' &&
      emails[1].text.includes('reporting again'));

    r = await post(one.base, '/queenbee/api/update', snap());
    check('a further push sends no second back-online email',
      r.status === 200 && emails.length === 2);

    await close(one.server);

    /* ---- instance 2: no transport configured ---- */
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-mail-none-'));
    let fakeNow2 = Date.now();
    const two = await makeServer({
      dataFile: path.join(tmp2, 'qb.json'),
      nowFn: () => fakeNow2,
    });
    r = await post(two.base, '/queenbee/api/update', snap());
    check('second instance snapshot accepted', r.status === 200);
    fakeNow2 += 20 * 60 * 1000;
    fired = await two.qb._push.checkStale();
    check('stale flow with GMAIL_APP_PASSWORD unset skips without crashing',
      fired === false);
    const direct = await two.qb._push.sendAlertEmail('Queen Bee offline alert', 'x');
    check('sendAlertEmail with no password returns false, never throws',
      direct === false);
    await close(two.server);
  } catch (e) {
    check('module test completed without exception (' + e.message + ')', false);
    console.error(e);
  }
  console.log(failures ? ('\n' + failures + ' FAILURE(S)') : '\nALL PASS');
  process.exit(failures ? 1 : 0);
})();
