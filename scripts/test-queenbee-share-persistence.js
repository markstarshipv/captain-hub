// Persistence regression test for Queen Bee share links.
//
// Before this fix, links lived only in a module-level Map, so every
// hub restart or Render deploy wiped them: links Mark minted in the
// morning were dead by the time his colleagues clicked them (four
// deploys on Dec 23, 2026 alone). Links now live in the hub store
// (Postgres queenbee_shares in production; the sidecar file here).
//
// This test mints links against one module instance, throws the
// instance away, and re-instantiates against the SAME store: the
// links must still validate, still enforce hide-location server-side,
// and still be revocable. A third instance running past the 2-hour
// expiry must refuse them.
//
// Run: node scripts/test-queenbee-share-persistence.js  (exit 0 = pass)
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-share-persist-'));
const dataFile = path.join(tmp, 'qb.json');
const T0 = Date.parse('2026-12-23T15:00:00Z');
let clock = T0;

function makeServer() {
  const app = express();
  app.use(express.json({ limit: '12mb' }));
  const qb = createQueenBee({
    pool: null,
    dataFile,
    requireAuth: (req, res, next) => next(),
    reportToken: 'test-token',
    sessionLevel: () => 'manager',
    passwordLevel: () => 'manager',
    disablePushTimer: true,
    nowFn: () => clock,
  });
  app.use('/queenbee', qb.router);
  return new Promise(resolve => {
    const server = app.listen(0, () => resolve({
      server, base: 'http://localhost:' + server.address().port,
    }));
  });
}
const close = s => new Promise(r => s.close(r));

async function mint(base, body) {
  const r = await fetch(base + '/queenbee/api/share', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}) });
  return { status: r.status, body: await r.json() };
}
const tokenOf = url => new URLSearchParams(url.split('?')[1]).get('t');

(async () => {
  try {
    /* Instance 1: mint a hide-location link and a plain link. */
    let { server, base } = await makeServer();
    const hide = await mint(base, { name: 'Persist Pal', hideLocation: true });
    check('mint hide-location link', hide.status === 200 && !!hide.body.url);
    const plain = await mint(base, { name: 'Plain Pal' });
    check('mint plain link', plain.status === 200 && !!plain.body.url);
    const hideTok = tokenOf(hide.body.url);
    const plainTok = tokenOf(plain.body.url);
    // Seed a snapshot so view.json has something to sanitize.
    const push = await fetch(base + '/queenbee/api/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ gps: { lat: 32.1234, lon: -80.9876 },
        ais: { targets: [{ name: 'OTHER BOAT' }] },
        anchor: { armed: true, alarm: false, radiusFt: 150, track: [[32.1, -80.9]] },
        moved: { enabled: true, alarm: false, thresholdFt: 300, restLat: 32.1 } }) });
    check('snapshot push accepted', push.status === 200);
    await close(server);

    /* Instance 2: same store, fresh module state (a hub restart). */
    ({ server, base } = await makeServer());
    const list = await (await fetch(base + '/queenbee/api/share')).json();
    check('links survive re-instantiation',
      list.links.some(l => l.id === hide.body.id) &&
      list.links.some(l => l.id === plain.body.id));
    const view = await fetch(base + '/queenbee/view?t=' + hideTok);
    check('viewer page still opens after restart', view.status === 200);
    const hj = await (await fetch(base + '/queenbee/api/view.json?t=' + hideTok)).json();
    check('hide-location link still sanitized after restart',
      hj.snapshot && hj.snapshot.gps && hj.snapshot.gps.lat === undefined &&
      hj.snapshot.ais === undefined && hj.hideLocation === true);
    const pj = await (await fetch(base + '/queenbee/api/view.json?t=' + plainTok)).json();
    check('plain link still sees full snapshot after restart',
      pj.snapshot && pj.snapshot.gps && pj.snapshot.gps.lat === 32.1234 &&
      !!pj.snapshot.ais);
    // Independent revoke still works against the persisted store.
    const rev = await fetch(base + '/queenbee/api/share/revoke', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: hide.body.id }) });
    const revBody = await rev.json();
    check('revoke one link by id',
      rev.status === 200 && !revBody.links.some(l => l.id === hide.body.id) &&
      revBody.links.some(l => l.id === plain.body.id));
    const gone = await fetch(base + '/queenbee/api/view.json?t=' + hideTok);
    check('revoked link refused', gone.status === 403);
    // Revoke-all still works.
    await mint(base, { name: 'Extra Pal' });
    const revAll = await fetch(base + '/queenbee/api/share/revoke', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}) });
    const revAllBody = await revAll.json();
    check('revoke-all clears the list', revAll.status === 200 && revAllBody.links.length === 0);
    // Mint one more for the expiry instance.
    const late = await mint(base, { name: 'Late Pal' });
    const lateTok = tokenOf(late.body.url);
    await close(server);

    /* Instance 3: clock past the 2-hour expiry. */
    clock = T0 + 2 * 60 * 60 * 1000 + 1000;
    ({ server, base } = await makeServer());
    const expired = await fetch(base + '/queenbee/api/view.json?t=' + lateTok);
    check('expired link refused by view.json', expired.status === 403);
    const expiredPage = await fetch(base + '/queenbee/view?t=' + lateTok);
    check('expired link refused by viewer page', expiredPage.status === 404);
    const listAfter = await (await fetch(base + '/queenbee/api/share')).json();
    check('expired link pruned from the list', listAfter.links.length === 0);
    await close(server);
  } catch (e) {
    console.log('FAIL  harness error: ' + (e && e.stack || e));
    failures++;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)');
    process.exit(failures === 0 ? 0 : 1);
  }
})();
