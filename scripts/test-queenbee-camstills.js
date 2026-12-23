// Camera stills test for the Queen Bee hub module.
//
// The Pi uploads one still per boat camera per push cycle (POST
// /api/camstill, push token, raw image bytes); the hub keeps only
// the newest per camera and serves them ONLY behind the hub sign-in
// (/api/cams.json, /api/cam/<name>.jpg). Stills must never reach the
// share viewer: they are not part of any snapshot payload, and a
// share token must not unlock the still endpoints.
//
// Run: node scripts/test-queenbee-camstills.js  (exit 0 = pass)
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-camstills-'));
const dataFile = path.join(tmp, 'qb.json');

const JPEG1 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(300, 7), Buffer.from([0xff, 0xd9])]);
const JPEG2 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(300, 9), Buffer.from([0xff, 0xd9])]);
const CAP1 = '2026-12-23T20:00:00.000Z';
const CAP2 = '2026-12-23T20:03:00.000Z';

function makeServer() {
  const app = express();
  app.use(express.json({ limit: '12mb' }));
  const qb = createQueenBee({
    pool: null,
    dataFile,
    // A real gate for this test: still endpoints must sit behind it.
    requireAuth: (req, res, next) => {
      if (req.headers['x-test-session'] === '1') return next();
      return res.status(401).json({ error: 'Sign in required' });
    },
    reportToken: 'test-token',
    sessionLevel: () => 'manager',
    passwordLevel: () => 'manager',
    disablePushTimer: true,
  });
  app.use('/queenbee', qb.router);
  return new Promise(resolve => {
    const server = app.listen(0, () => resolve({
      server, base: 'http://localhost:' + server.address().port,
    }));
  });
}
const close = s => new Promise(r => s.close(r));
const SESSION = { 'x-test-session': '1' };

function upload(base, opts) {
  const headers = { 'Content-Type': 'image/jpeg',
    'X-QB-Camera': opts.camera, 'X-QB-Captured-At': opts.capturedAt };
  if (opts.caption) headers['X-QB-Caption'] = encodeURIComponent(opts.caption);
  if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
  return fetch(base + '/queenbee/api/camstill', {
    method: 'POST', headers, body: opts.body });
}

(async () => {
  try {
    let { server, base } = await makeServer();

    /* Upload gate: push token only, real image bytes only. */
    let r = await upload(base, { camera: 'boat_1', capturedAt: CAP1, body: JPEG1 });
    check('upload without token refused', r.status === 403);
    r = await upload(base, { camera: 'boat_1', capturedAt: CAP1, body: JPEG1, token: 'wrong' });
    check('upload with wrong token refused', r.status === 403);
    r = await upload(base, { camera: 'boat_1', capturedAt: CAP1, body: Buffer.from('not an image'), token: 'test-token' });
    check('upload of non-image body refused', r.status === 400);
    r = await upload(base, { camera: 'Boat 1!', capturedAt: CAP1, body: JPEG1, token: 'test-token' });
    check('upload with unnormalized camera name refused', r.status === 400);
    r = await upload(base, { camera: 'boat_1', capturedAt: CAP1, caption: 'Boat 1', body: JPEG1, token: 'test-token' });
    const upBody = await r.json();
    check('upload accepted', r.status === 200 && upBody.ok === true && upBody.capturedAt === CAP1);

    /* Serving gate: hub sign-in only. */
    r = await fetch(base + '/queenbee/api/cam/boat_1.jpg');
    check('still refused without sign-in', r.status === 401);
    r = await fetch(base + '/queenbee/api/cams.json');
    check('still list refused without sign-in', r.status === 401);
    r = await fetch(base + '/queenbee/api/cam/boat_1.jpg', { headers: SESSION });
    const served = Buffer.from(await r.arrayBuffer());
    check('still served with sign-in, bytes intact',
      r.status === 200 && served.equals(JPEG1) &&
      (r.headers.get('content-type') || '').includes('image/jpeg') &&
      r.headers.get('x-qb-captured-at') === CAP1);
    r = await fetch(base + '/queenbee/api/cams.json', { headers: SESSION });
    const list = await r.json();
    check('still list carries name, caption, capture time',
      Array.isArray(list.cameras) && list.cameras.length === 1 &&
      list.cameras[0].camera === 'boat_1' &&
      list.cameras[0].caption === 'Boat 1' &&
      list.cameras[0].capturedAt === CAP1);
    r = await fetch(base + '/queenbee/api/cam/gate.jpg', { headers: SESSION });
    check('unknown camera is 404', r.status === 404);

    /* Newest still wins. */
    r = await upload(base, { camera: 'boat_1', capturedAt: CAP2, caption: 'Boat 1', body: JPEG2, token: 'test-token' });
    check('second upload accepted', r.status === 200);
    r = await fetch(base + '/queenbee/api/cam/boat_1.jpg', { headers: SESSION });
    const served2 = Buffer.from(await r.arrayBuffer());
    check('newest still replaces the older one',
      served2.equals(JPEG2) && r.headers.get('x-qb-captured-at') === CAP2);

    /* Share viewer exclusion: a link holder gets no stills. */
    const push = await fetch(base + '/queenbee/api/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ battery: { soc: 98 } }) });
    check('snapshot push accepted', push.status === 200);
    const mint = await fetch(base + '/queenbee/api/share', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...SESSION },
      body: JSON.stringify({ name: 'Cam Pal' }) });
    const mintBody = await mint.json();
    const shareTok = new URLSearchParams(mintBody.url.split('?')[1]).get('t');
    const view = await fetch(base + '/queenbee/api/view.json?t=' + shareTok);
    const viewText = await view.text();
    check('view.json carries no camera still data',
      view.status === 200 && !viewText.includes('camstill') &&
      !viewText.includes('/api/cam') && !viewText.includes('boat_1'));
    r = await fetch(base + '/queenbee/api/cam/boat_1.jpg?t=' + shareTok);
    check('share token does not unlock a still', r.status === 401);
    await close(server);

    /* Persistence: a fresh module instance over the same store (a
       hub restart) still serves the still. */
    ({ server, base } = await makeServer());
    r = await fetch(base + '/queenbee/api/cam/boat_1.jpg', { headers: SESSION });
    const served3 = Buffer.from(await r.arrayBuffer());
    check('still survives re-instantiation',
      r.status === 200 && served3.equals(JPEG2));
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
