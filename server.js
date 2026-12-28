// Captain Spurling hub: ONE Express service hosting the four Starship V
// programs under paths, with one sign-in for the whole hub.
//   /             landing page (the home screen after sign-in)
//   /inventory    Par Inventory
//   /cash         Petty Cash
//   /cardlog      Company Card Log
//   /maintenance  Maintenance Tracker
//   /timeclock    Time Clock
//   /tides        Tide Chart
// Storage: ONE DATABASE_URL pointing at the existing shared Postgres
// (starship-v-par-db). The inventory module uses the exact table name and
// schema of the live standalone Par Inventory app ("items"), petty cash
// uses pc_ tables, maintenance uses mt_ tables, tides stores nothing.
// When DATABASE_URL is not set (local testing), each data module falls
// back to its own JSON file under data/: inventory.json, cash.json,
// maintenance.json.
'use strict';
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { createInventory } = require('./modules/inventory');
const { createCash } = require('./modules/cash');
const { createMaintenance } = require('./modules/maintenance');
const { createChecklist } = require('./modules/checklist');
const { createAttention } = require('./modules/attention');
const { createTides } = require('./modules/tides');
const { createInquiries } = require('./modules/inquiries');
const { createTimeClock } = require('./modules/timeclock');
const { createQueenBee } = require('./modules/queenbee');
const { createCardLog } = require('./modules/cardlog');

const app = express();
const PORT = process.env.PORT || 8080;
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const REPORT_TOKEN = process.env.REPORT_TOKEN || '';
const SECRET = crypto.createHash('sha256').update(APP_PASSWORD + ':captain-hub').digest('hex');
const COOKIE = 'svhub';

// Secondary site password, set at Mark's direction on 2026-12-06: a short
// convenience password just for pulling the site up. Only its SHA-256 is
// kept here; the Render APP_PASSWORD stays the master password and either
// one signs in. The session secret stays derived from APP_PASSWORD, so
// existing sign-ins are not disturbed when this is added or removed.
const SITE_PASSWORD2_SHA256 = '1b365a4dfc8a9d9d77b27e0e07614e4001bb2e0ffb38676277f9155a082913c0';
// Guest site password, set at Mark's direction on 2026-12-13: a code he can
// hand out and have deactivated later. Only its SHA-256 is kept here. To
// deactivate, delete this constant and its check in passwordOk, then push.
const GUEST_PASSWORD_SHA256 = 'a1133c2be1ac92a059e8345f2e6bd946d171d43c76ae442a2d744cb624c8b37a';
// Sign-in levels: the master password and the secondary site password are
// manager level; the guest code is guest level. The level rides in the
// session cookie so programs can tell them apart (Par Inventory data entry
// unlocks for a manager sign-in alone; see modules/inventory.js).
function passwordLevel(pw) {
  if (!pw) return null;
  if (APP_PASSWORD && pw === APP_PASSWORD) return 'manager';
  const h = crypto.createHash('sha256').update(String(pw)).digest('hex');
  if (h === SITE_PASSWORD2_SHA256) return 'manager';
  if (h === GUEST_PASSWORD_SHA256) return 'guest';
  return null;
}
function passwordOk(pw) { return passwordLevel(pw) !== null; }

// Signed, expiring gate values for the per-program PIN locks (petty cash
// and Par Inventory). A gate cookie carries a small payload (which lock,
// or which employee) plus an expiry, HMAC-signed with the hub secret.
function gateMake(payload, hours) {
  const exp = String(Date.now() + hours * 3600 * 1000);
  return payload + '.' + exp + '.' + sign(payload + '.' + exp);
}
function gateRead(req, cookieName) {
  const c = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(cookieName + '='));
  if (!c) return null;
  let val;
  try { val = decodeURIComponent(c.slice(cookieName.length + 1)); } catch (e) { return null; }
  const parts = val.split('.');
  if (parts.length < 3) return null;
  const mac = parts.pop();
  const exp = parts.pop();
  const payload = parts.join('.');
  if (!exp || Number(exp) < Date.now()) return null;
  return sign(payload + '.' + exp) === mac ? payload : null;
}
const gate = { make: gateMake, read: gateRead };

app.use(express.json({ limit: '12mb' }));
app.use(express.urlencoded({ extended: true }));

// ---------------- hub auth ----------------
function sign(v) { return crypto.createHmac('sha256', SECRET).update(v).digest('hex'); }
function sessionLevel(req) {
  if (!APP_PASSWORD) return 'manager';
  const c = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(COOKIE + '='));
  if (!c) return null;
  const val = c.slice(COOKIE.length + 1);
  const parts = val.split('.');
  if (parts.length === 3) {
    const [exp, level, mac] = parts;
    if (!exp || Number(exp) < Date.now()) return null;
    if (level !== 'manager' && level !== 'guest') return null;
    return sign(exp + '.' + level) === mac ? level : null;
  }
  if (parts.length === 2) {
    // Sessions signed in before levels existed: still valid for viewing,
    // but not manager level, so data entry stays PIN locked until the
    // visitor signs in again.
    const [exp, mac] = parts;
    if (!exp || !mac || Number(exp) < Date.now()) return null;
    return sign(exp) === mac ? 'legacy' : null;
  }
  return null;
}
function authed(req) { return sessionLevel(req) !== null; }
// Used by the program routers: inside a mounted router req.path is relative
// to the mount point, so /api/, /export/ and /receipt/ checks work exactly
// as they did in the standalone apps. Page requests bounce to the sign-in
// page with a next parameter so the user lands in the program they clicked.
function safeNext(v) {
  if (typeof v !== 'string' || v.length > 200) return '';
  if (!v.startsWith('/') || v.startsWith('//')) return '';
  return v;
}
function requireAuth(req, res, next) {
  if (authed(req)) return next();
  if (req.path.startsWith('/api/') || req.path.startsWith('/export/') || req.path.startsWith('/receipt/')) {
    return res.status(401).json({ error: 'Not signed in' });
  }
  const dest = safeNext(req.originalUrl || '') || '/';
  return res.redirect('/login?next=' + encodeURIComponent(dest));
}
app.get('/login', (req, res) => {
  if (!APP_PASSWORD || authed(req)) return res.redirect(safeNext(req.query.next) || '/');
  const nextField = safeNext(req.query.next)
    ? `<input type="hidden" name="next" value="${safeNext(req.query.next).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}">`
    : '';
  res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Captain Spurling, Starship V Programs</title><style>body{font-family:-apple-system,system-ui,sans-serif;background:#0d2137;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#12314f;padding:28px;border-radius:14px;width:min(92vw,340px)}h1{font-size:19px;margin:0 0 14px}input{width:100%;padding:12px;border-radius:8px;border:1px solid #3a5a78;background:#0a1a2c;color:#fff;font-size:16px;box-sizing:border-box}
button{width:100%;margin-top:12px;padding:12px;border:0;border-radius:8px;background:#f5b301;color:#14232f;font-weight:700;font-size:16px}</style></head>
<body><form class="card" method="POST" action="/login"><h1>Captain Spurling, Starship V Programs</h1>
${nextField}
<input type="password" name="password" placeholder="Password" autocomplete="current-password" required>
<button type="submit">Sign in</button>
<div style="text-align:center;margin-top:16px;font-size:13.5px"><a style="color:#c8d6e2" href="/">Home</a> &nbsp;·&nbsp; <a style="color:#c8d6e2" href="/about-captain-mark">About Captain Mark</a> &nbsp;·&nbsp; <a style="color:#c8d6e2" href="/about-legacy-yacht">About Legacy Yacht</a></div></form></body></html>`);
});
app.post('/login', (req, res) => {
  const level = passwordLevel(req.body.password);
  if (level) {
    const exp = String(Date.now() + 30 * 24 * 3600 * 1000);
    res.setHeader('Set-Cookie', `${COOKIE}=${exp}.${level}.${sign(exp + '.' + level)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 3600}`);
    return res.redirect(safeNext(req.body.next) || '/');
  }
  res.redirect('/login');
});
app.get('/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0`);
  res.redirect('/login');
});
app.get('/healthz', (req, res) => res.json({ ok: true }));

// ---------------- public about pages (no sign-in required) -----------------
app.get('/about-captain-mark', (req, res) => res.sendFile(path.join(__dirname, 'public', 'about-captain-mark.html')));
app.get('/about-legacy-yacht', (req, res) => res.sendFile(path.join(__dirname, 'public', 'about-legacy-yacht.html')));
app.use('/about', express.static(path.join(__dirname, 'public', 'about'), { maxAge: '1h' }));

// ---------------- Legacy Yacht redesign preview (UNLISTED, no sign-in) -----------------
// Static mockup of the redesigned Legacy Yacht site, hosted here only so it
// can be shown for input before publishing. Deliberately not linked from any
// menu, footer, or public page; reachable only by its direct address.
// Split into subpages 2026-11-23 (home + 8 subpages, each its own file/route).
app.get('/legacy-preview', (req, res) => res.sendFile(path.join(__dirname, 'public', 'legacy-preview.html')));
app.get('/legacy-preview/club', (req, res) => res.sendFile(path.join(__dirname, 'public', 'legacy-preview-club.html')));
app.get('/legacy-preview/yacht', (req, res) => res.sendFile(path.join(__dirname, 'public', 'legacy-preview-yacht.html')));
app.get('/legacy-preview/experiences', (req, res) => res.sendFile(path.join(__dirname, 'public', 'legacy-preview-experiences.html')));
app.get('/legacy-preview/on-board', (req, res) => res.sendFile(path.join(__dirname, 'public', 'legacy-preview-on-board.html')));
app.get('/legacy-preview/membership', (req, res) => res.sendFile(path.join(__dirname, 'public', 'legacy-preview-membership.html')));
app.get('/legacy-preview/gallery', (req, res) => res.sendFile(path.join(__dirname, 'public', 'legacy-preview-gallery.html')));
app.get('/legacy-preview/release', (req, res) => res.redirect(301, '/legacy-preview/register'));
app.get('/legacy-preview/register', (req, res) => res.sendFile(path.join(__dirname, 'public', 'legacy-preview-register.html')));

// ---------------- supply stock photo map (sign-in required) ----------------
// Static copy of the Starship V supply stock photo map, hosted on the hub
// itself so it does not live on anyone's personal Google Drive (added
// 2026-11-12 at Mark's direction). Gated like the programs, since it shows
// where supplies are stowed aboard.
app.use('/supply-map', requireAuth, express.static(path.join(__dirname, 'public', 'supply-map'), { maxAge: '1h' }));

// ---------------- storage: one shared pool, or per-module files ------------
let pool = null;
if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
  });
}
const dataDir = path.join(__dirname, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const deps = name => ({
  pool,
  dataFile: path.join(dataDir, name + '.json'),
  requireAuth,
  reportToken: REPORT_TOKEN,
  sessionLevel,
  passwordLevel,
});

// ---------------- programs ----------------
// The time clock is created first: petty cash and Par Inventory borrow
// its PIN store (manager PIN for cash, employee PINs for count entry).
const timeclock = createTimeClock(deps('timeclock'));
const inventory = createInventory({ ...deps('inventory'), pins: timeclock.pins, gate });
const cash = createCash({ ...deps('cash'), pins: timeclock.pins, gate });
// Company Card Log: purchases on the company credit cards only, kept
// fully separate from petty cash. Same manager gate pattern as cash.
const cardlog = createCardLog({ ...deps('cardlog'), pins: timeclock.pins, gate });
const maintenance = createMaintenance(deps('maintenance'));
const checklist = createChecklist(deps('checklist'), {
  seed: require('./seeds/checklist.json'), tablePrefix: 'ck_', page: 'posttrip',
});
const departure = createChecklist(deps('checklist-departure'), {
  seed: require('./seeds/departure.json'), tablePrefix: 'ck_dep_', page: 'departure',
});
const fuelling = createChecklist(deps('checklist-fuelling'), {
  seed: require('./seeds/fuelling.json'), tablePrefix: 'ck_fuel_', page: 'fuelling',
});
// Friday Fixings: the steward's Friday prep and provisions list (boat
// wash, tanks, staterooms, salon/galley, apartment, weekend covers and
// Saturday food prep), added 2026-12-11 at Mark's direction as its own
// main-menu page for the stewardess. Same checklist machinery, own
// tables (ck_fri_) and own data file.
const friday = createChecklist(deps('checklist-friday'), {
  seed: require('./seeds/friday.json'), tablePrefix: 'ck_fri_', page: 'friday',
});
// Before We Leave: the pre-departure attention screen. Its own items live
// in bw_items (or data/attention.json); it also reads the maintenance and
// departure stores read-only for its auto-pulled sections.
const attention = createAttention(deps('attention'));
// Tides is PUBLIC by Mark's decision (2026-11-09): it serves published NOAA
// predictions and stores nothing, so it gets a pass-through instead of the
// hub sign-in. Every other program stays behind the password.
const tides = createTides({ requireAuth: (req, res, next) => next() });
// Legacy Yacht inquiry form: PUBLIC by design (it is the public contact
// form on /about-legacy-yacht). Stores every submission in the hub database
// and emails it to Mark, cc Shahzain, via the hub's own Gmail login.
const inquiries = createInquiries({
  pool,
  dataFile: path.join(dataDir, 'inquiries.json'),
  reportToken: REPORT_TOKEN,
});
// Queen Bee remote view: the Pi 5 aboard Queen Bee pushes a JSON snapshot
// of battery, temperatures, GPS/depth and tide to /queenbee/api/update
// every few minutes (token-authenticated, see modules/queenbee.js); the
// page itself sits behind the hub sign-in like the other programs.
const queenbee = createQueenBee(deps('queenbee'));

app.use('/inventory', inventory.router);
app.use('/cash', cash.router);
app.use('/cardlog', cardlog.router);
app.use('/maintenance', maintenance.router);
app.use('/posttrip', checklist.router);
app.use('/departure', departure.router);
app.use('/fuelling', fuelling.router);
app.use('/friday', friday.router);
app.use('/before-we-leave', attention.router);
app.use('/timeclock', timeclock.router);
// The Queen Bee dashboard page uses relative URLs (logo.png, state.json,
// api/latest.json), which only resolve under /queenbee/. At the no-slash
// URL they resolve to the site root and 404, leaving the page stuck on
// demo data with a broken logo, so send /queenbee to /queenbee/ first.
// This runs before the router's requireAuth on purpose: the redirect
// itself needs no sign-in.
app.get('/queenbee', (req, res, next) => {
  // Express non-strict routing also matches '/queenbee/' here; only the
  // exact no-slash path redirects, everything else falls through as before.
  if (req.path !== '/queenbee') return next();
  const q = req.originalUrl.slice('/queenbee'.length);
  res.redirect(301, '/queenbee/' + q);
});
app.use('/queenbee', queenbee.router);
app.use('/tides', tides.router);
app.use('/', inquiries.router);

// ---------------- landing page (PUBLIC home screen) ------------------------
// Anyone can land on captain.spurling.net and see the brands and the About
// pages; the password is asked only when a visitor clicks into a program.
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

Promise.all([inventory.ready, cash.ready, cardlog.ready, maintenance.ready, checklist.ready, departure.ready, fuelling.ready, friday.ready, attention.ready, timeclock.ready, tides.ready, inquiries.ready])
  .then(() => app.listen(PORT, () => console.log(`Captain Hub listening on ${PORT} (store: ${pool ? 'pg' : 'file'})`)))
  .catch(e => { console.error('Store init failed', e); process.exit(1); });
