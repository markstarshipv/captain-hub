// Queen Bee dashboard mirror module for the Captain Spurling hub.
// The Raspberry Pi 5 aboard Queen Bee (Hilton Head) collects battery data
// from the Cerbo GX, GPS/depth from NMEA, cabin temperatures and the tide,
// and pushes a small JSON snapshot to POST /queenbee/api/update every few
// minutes over HTTPS. The push answers to a token (the dedicated
// QUEENBEE_PUSH_TOKEN env var when set, otherwise the hub REPORT_TOKEN),
// never to a sign-in cookie, because the Pi has no browser session.
// Snapshots are stored (Postgres table qb_snapshots, or a JSON file in
// local mode) and the newest one is shown on the sign-in-protected page at
// /queenbee, so Mark can check on the boat from anywhere. History is kept
// for 7 days so a gap in pushes is visible, then pruned.
'use strict';
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');

// web-push is required lazily so the module still loads (and the
// command-channel tests still run) in a checkout where the package
// has not been installed yet; sending then fails per-subscription
// and is logged, never fatal to the Pi's push.
let webpushLib = null;
function loadWebPush() {
  if (!webpushLib) webpushLib = require('web-push');
  return webpushLib;
}

const KEEP_DAYS = 7;
const MAX_FILE_ROWS = 2500; // ~7 days at a 4-minute cadence, plus slack
const MAX_PAYLOAD_BYTES = 256 * 1024;

function createQueenBee({ pool, dataFile, requireAuth, reportToken, sessionLevel,
                          passwordLevel, pushSender, nowFn, vapidSubject, disablePushTimer,
                          mailSender }) {
  const now = typeof nowFn === 'function' ? nowFn : () => Date.now();
  const router = express.Router();
  const pushToken = process.env.QUEENBEE_PUSH_TOKEN || reportToken || '';
  let fileRows = null;
  // On-demand refresh: the /queenbee page's Refresh button sets this stamp;
  // the Pi polls /api/refresh-pending and pushes a fresh snapshot at once
  // when one is requested. A push clears it. Requests expire after 10 min.
  let refreshRequestedAt = 0;
  const REFRESH_TTL_MS = 10 * 60 * 1000;
  function refreshPending() {
    return refreshRequestedAt > 0 && (Date.now() - refreshRequestedAt) < REFRESH_TTL_MS;
  }
  // Command channel: the page POSTs a command (anchor arm/disarm,
  // boat-moved watch enable/disable, or new alert limits), the Pi picks
  // it up from /api/pending on its 15-second poll and acknowledges it
  // via /api/command-ack; a snapshot whose state already matches the
  // command also clears it. In-memory only, one pending command at a
  // time (a newer command replaces an older one), 10-minute expiry,
  // same as the refresh flag.
  let pendingCommand = null; // { id, type, ...command fields, at }
  let commandSeq = 0;
  const COMMAND_TTL_MS = 10 * 60 * 1000;
  function currentCommand() {
    if (pendingCommand && (Date.now() - pendingCommand.at) < COMMAND_TTL_MS) return pendingCommand;
    pendingCommand = null;
    return null;
  }
  // User alert limits: the known keys and their sane ranges, mirroring
  // the Pi's web.py / push.py validation.
  const ALERT_RANGES = { socLowPct: [1, 99], voltsLow: [8, 16],
    voltsHigh: [12, 18], blackHighPct: [1, 100], freshLowPct: [0, 99],
    fuelLowPct: [0, 99], roomTempHighF: [40, 140],
    humidityHighPct: [10, 100], coolantHighF: [120, 260],
    oilLowPsi: [1, 60], bilgeCyclePerHour: [1, 120] };
  const ALERT_KEYS = Object.keys(ALERT_RANGES);
  const ENERGY_VIEWS = ['total', 'week', 'month', 'trend'];
  // Returns the sanitized settings (every limit key as number-or-null,
  // plus the energyView display setting as string-or-null), or null
  // when the input is not an object or carries an invalid value.
  function sanitizeAlertSettings(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const out = {};
    for (const key of ALERT_KEYS) {
      const v = input[key];
      if (v === null || v === undefined) { out[key] = null; continue; }
      const [lo, hi] = ALERT_RANGES[key];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) return null;
      out[key] = v;
    }
    const view = input.energyView;
    if (view === null || view === undefined) out.energyView = null;
    else if (ENERGY_VIEWS.includes(view)) out.energyView = view;
    else return null;
    return out;
  }
  // ---- weather relay ------------------------------------------------
  // The Pi's own Open-Meteo fetch cannot get out through the marina
  // network: direct DNS is refused and the marina DNS returns nothing
  // for api.open-meteo.com (diagnosed aboard 2026-12-23, the same wall
  // that blocks Raspberry Pi Connect). The hub therefore fetches the
  // weather server-side for the boat's position and hands it to the
  // Pi on the pending poll; push.py files it as weather.json and the
  // collector falls back to it while its own fetch fails. The payload
  // is shaped EXACTLY like the state.json "weather" section collect.py
  // produces (same keys, imperial units, same WMO wording), so the
  // pages cannot tell the two sources apart. Fetched at most every
  // 30 minutes, and only when the latest snapshot carries a GPS fix.
  const WEATHER_CONDITIONS = {
    0: 'Clear', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
    45: 'Fog', 48: 'Fog',
    51: 'Light drizzle', 53: 'Drizzle', 55: 'Drizzle',
    56: 'Freezing drizzle', 57: 'Freezing drizzle',
    61: 'Light rain', 63: 'Rain', 65: 'Heavy rain',
    66: 'Freezing rain', 67: 'Freezing rain',
    71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains',
    80: 'Light showers', 81: 'Showers', 82: 'Heavy showers',
    85: 'Snow showers', 86: 'Snow showers',
    95: 'Thunderstorm', 96: 'Thunderstorm, hail', 99: 'Thunderstorm, hail',
  };
  const WEATHER_TTL_MS = 30 * 60 * 1000;   // refresh cadence, as on the Pi
  const WEATHER_RETRY_MS = 5 * 60 * 1000;  // first-success retry cadence
  let weatherCache = null;    // last good payload (a weather section)
  let weatherAttemptAt = 0;   // wall-clock ms of the last fetch attempt
  function roundN(val, nd) {
    const f = Math.pow(10, nd);
    return Math.round(val * f) / f;
  }
  // Mirror of collect.py's parse_weather: Open-Meteo 'current'
  // payloads -> the state.json weather section, or null when the
  // forecast carries no usable conditions.
  function parseWeather(forecast, marine) {
    if (!forecast || typeof forecast !== 'object') return null;
    const cur = forecast.current;
    if (!cur || typeof cur !== 'object' ||
        typeof cur.temperature_2m !== 'number') return null;
    const out = {};
    const put = (key, val, nd = 1) => {
      if (typeof val === 'number' && Number.isFinite(val)) out[key] = roundN(val, nd);
    };
    put('tempF', cur.temperature_2m);
    put('feelsF', cur.apparent_temperature);
    if (typeof cur.relative_humidity_2m === 'number') {
      out.humidityPct = Math.round(cur.relative_humidity_2m);
    }
    if (typeof cur.weather_code === 'number') {
      out.conditions = WEATHER_CONDITIONS[Math.trunc(cur.weather_code)] || 'Unknown';
    }
    put('windMph', cur.wind_speed_10m);
    if (typeof cur.wind_direction_10m === 'number') {
      out.windDirDeg = ((Math.round(cur.wind_direction_10m) % 360) + 360) % 360;
    }
    put('gustMph', cur.wind_gusts_10m);
    if (typeof cur.pressure_msl === 'number') {
      out.pressureInHg = roundN(cur.pressure_msl / 33.8639, 2); // hPa -> inHg
    }
    if (marine && typeof marine === 'object' &&
        marine.current && typeof marine.current === 'object') {
      const mc = marine.current;
      if (typeof mc.wave_height === 'number') {
        out.waveFt = roundN(mc.wave_height * 3.28084, 1); // m -> ft
      }
      put('wavePeriodSec', mc.wave_period);
    }
    out.fetchedAt = new Date().toISOString();
    return out;
  }
  async function getJson(url) {
    const resp = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!resp.ok) throw new Error('HTTP ' + resp.status + ' from ' + url.split('?')[0]);
    return resp.json();
  }
  // Mirror of collect.py's fetch_weather: same endpoints, same fields.
  async function fetchHubWeather(lat, lon) {
    const fparams = new URLSearchParams({
      latitude: lat.toFixed(4), longitude: lon.toFixed(4),
      current: 'temperature_2m,relative_humidity_2m,apparent_temperature,' +
               'weather_code,wind_speed_10m,wind_direction_10m,' +
               'wind_gusts_10m,pressure_msl',
      temperature_unit: 'fahrenheit', wind_speed_unit: 'mph',
    });
    const forecast = await getJson('https://api.open-meteo.com/v1/forecast?' + fparams);
    let marine = null;
    try {
      const mparams = new URLSearchParams({
        latitude: lat.toFixed(4), longitude: lon.toFixed(4),
        current: 'wave_height,wave_period',
      });
      marine = await getJson('https://marine-api.open-meteo.com/v1/marine?' + mparams);
    } catch { marine = null; } // inland point or marine API hiccup: no waves
    return parseWeather(forecast, marine);
  }
  // The weather section for the pending poll, or null when none is
  // available (no GPS fix yet, or every fetch so far has failed).
  // Attempts are throttled: 30 min once a payload exists, 5 min while
  // the first success is still outstanding. A failed attempt keeps
  // the last good payload, exactly as the Pi's own loop does.
  async function pendingWeather() {
    const waitMs = weatherCache ? WEATHER_TTL_MS : WEATHER_RETRY_MS;
    if (Date.now() - weatherAttemptAt < waitMs) return weatherCache;
    let row = null;
    try { await ready; row = await latest(); } catch { return weatherCache; }
    const gps = row && row.snapshot && row.snapshot.gps;
    if (!gps || typeof gps.lat !== 'number' || typeof gps.lon !== 'number') {
      return weatherCache; // no fix known: never fetch
    }
    weatherAttemptAt = Date.now();
    try {
      const payload = await fetchHubWeather(gps.lat, gps.lon);
      if (payload) weatherCache = payload;
    } catch (e) {
      console.error('queenbee weather relay:', e.message);
    }
    return weatherCache;
  }

  // The Pi echoes the settings it loaded as snapshot.alertSettings; a
  // pending alerts command clears when the echo matches it.
  function alertSettingsMatch(echo, settings) {
    if (!echo || typeof echo !== 'object' || !settings) return false;
    const nums = ALERT_KEYS.every(k => {
      const a = typeof echo[k] === 'number' ? echo[k] : null;
      const b = typeof settings[k] === 'number' ? settings[k] : null;
      return a === b || (a !== null && b !== null && Math.abs(a - b) < 1e-9);
    });
    const view = v => (typeof v === 'string' && ENERGY_VIEWS.includes(v)) ? v : null;
    return nums && view(echo.energyView) === view(settings.energyView);
  }

  // ---- Web Push storage -------------------------------------------
  // Postgres: queenbee_meta (key/value) + queenbee_push_subs.
  // File mode: a sidecar JSON file next to the snapshot file.
  // VAPID keys live in meta under 'vapid' (generated on first use,
  // never committed, the private key never leaves the server);
  // watcher state lives under 'watcher' so Render restarts do not
  // re-send old alerts.
  const pushFile = dataFile ? dataFile + '.push.json' : null;
  let pushCache = null; // file mode: { meta: {}, subs: [] }
  function loadPushFile() {
    if (pushCache) return pushCache;
    try { pushCache = JSON.parse(fs.readFileSync(pushFile, 'utf8')); }
    catch { pushCache = null; }
    if (!pushCache || typeof pushCache !== 'object') pushCache = { meta: {}, subs: [], shares: [] };
    if (!pushCache.meta || typeof pushCache.meta !== 'object') pushCache.meta = {};
    if (!Array.isArray(pushCache.subs)) pushCache.subs = [];
    if (!Array.isArray(pushCache.shares)) pushCache.shares = [];
    return pushCache;
  }
  function savePushFile() { fs.writeFileSync(pushFile, JSON.stringify(pushCache, null, 2)); }
  const pushStore = {
    async getMeta(key) {
      if (pool) {
        const { rows } = await pool.query('SELECT value FROM queenbee_meta WHERE key = $1', [key]);
        return rows.length ? rows[0].value : null;
      }
      const c = loadPushFile();
      return Object.prototype.hasOwnProperty.call(c.meta, key) ? c.meta[key] : null;
    },
    async setMeta(key, value) {
      if (pool) {
        await pool.query(`INSERT INTO queenbee_meta (key, value) VALUES ($1, $2)
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [key, JSON.stringify(value)]);
        return;
      }
      loadPushFile().meta[key] = value;
      savePushFile();
    },
    async listSubs() {
      if (pool) {
        const { rows } = await pool.query(
          'SELECT endpoint, p256dh, auth, label, created_at FROM queenbee_push_subs ORDER BY created_at');
        return rows.map(r => ({ endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth,
          label: r.label, createdAt: new Date(r.created_at).toISOString() }));
      }
      return loadPushFile().subs.slice();
    },
    async putSub(sub) {
      if (pool) {
        await pool.query(`INSERT INTO queenbee_push_subs (endpoint, p256dh, auth, label)
          VALUES ($1, $2, $3, $4)
          ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh,
            auth = EXCLUDED.auth, label = EXCLUDED.label`,
          [sub.endpoint, sub.p256dh, sub.auth, sub.label || null]);
        return;
      }
      const c = loadPushFile();
      const i = c.subs.findIndex(s => s.endpoint === sub.endpoint);
      if (i >= 0) c.subs[i] = sub; else c.subs.push(sub);
      savePushFile();
    },
    async deleteSub(endpoint) {
      if (pool) {
        await pool.query('DELETE FROM queenbee_push_subs WHERE endpoint = $1', [endpoint]);
        return;
      }
      const c = loadPushFile();
      c.subs = c.subs.filter(s => s.endpoint !== endpoint);
      savePushFile();
    },
  };

  // ---- camera stills storage ---------------------------------------
  // The Pi uploads one still per boat camera on its push cycle (POST
  // /api/camstill, push token); only the newest still per camera is
  // kept. Postgres: queenbee_stills (image BYTEA). File mode: a
  // sidecar JSON next to the snapshot file holding base64 images, the
  // same pattern as the push sidecar. Stills are served ONLY behind
  // the hub sign-in (/api/cams.json and /api/cam/<name>.jpg below);
  // they never ride in a snapshot payload, so the share viewer's
  // view.json cannot carry them to a link holder.
  const stillsFile = dataFile ? dataFile + '.stills.json' : null;
  let stillsCache = null;
  function loadStillsFile() {
    if (stillsCache) return stillsCache;
    try { stillsCache = JSON.parse(fs.readFileSync(stillsFile, 'utf8')); }
    catch { stillsCache = null; }
    if (!stillsCache || typeof stillsCache !== 'object' || Array.isArray(stillsCache)) {
      stillsCache = {};
    }
    return stillsCache;
  }
  function saveStillsFile() { fs.writeFileSync(stillsFile, JSON.stringify(stillsCache)); }
  const stillStore = {
    async put(camera, caption, capturedAt, mime, buf) {
      if (pool) {
        await pool.query(`INSERT INTO queenbee_stills (camera, caption, captured_at, mime, image)
          VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (camera) DO UPDATE SET caption = EXCLUDED.caption,
            captured_at = EXCLUDED.captured_at, mime = EXCLUDED.mime,
            image = EXCLUDED.image, received_at = now()`,
          [camera, caption, capturedAt, mime, buf]);
        return;
      }
      const c = loadStillsFile();
      c[camera] = { caption, capturedAt, mime, imageB64: buf.toString('base64') };
      saveStillsFile();
    },
    async get(camera) {
      if (pool) {
        const { rows } = await pool.query(
          'SELECT caption, captured_at, mime, image FROM queenbee_stills WHERE camera = $1',
          [camera]);
        if (!rows.length) return null;
        return { caption: rows[0].caption, mime: rows[0].mime,
          capturedAt: new Date(rows[0].captured_at).toISOString(),
          image: rows[0].image };
      }
      const rec = loadStillsFile()[camera];
      if (!rec) return null;
      return { caption: rec.caption, mime: rec.mime, capturedAt: rec.capturedAt,
        image: Buffer.from(rec.imageB64, 'base64') };
    },
    async list() {
      if (pool) {
        const { rows } = await pool.query(
          'SELECT camera, caption, captured_at FROM queenbee_stills ORDER BY camera');
        return rows.map(r => ({ camera: r.camera, caption: r.caption,
          capturedAt: new Date(r.captured_at).toISOString() }));
      }
      const c = loadStillsFile();
      return Object.keys(c).sort().map(k => ({ camera: k,
        caption: c[k].caption, capturedAt: c[k].capturedAt }));
    },
  };

  let vapidKeys = null;
  async function ensureVapid() {
    if (vapidKeys) return vapidKeys;
    let stored = await pushStore.getMeta('vapid');
    if (!stored || !stored.publicKey || !stored.privateKey) {
      stored = loadWebPush().generateVAPIDKeys();
      await pushStore.setMeta('vapid', stored);
    }
    vapidKeys = stored;
    return vapidKeys;
  }

  const PUSH_SUBJECT = vapidSubject || process.env.VAPID_SUBJECT || 'mailto:mark@spurling.net';
  async function defaultSend(sub, payloadText) {
    const wp = loadWebPush();
    const keys = await ensureVapid();
    wp.setVapidDetails(PUSH_SUBJECT, keys.publicKey, keys.privateKey);
    await wp.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payloadText);
  }
  const sendOne = typeof pushSender === 'function' ? pushSender : defaultSend;
  // Sends to every subscription; subscriptions the push service has
  // dropped (404/410) are pruned. Returns how many were delivered.
  async function notifyAll(title, body, tag) {
    const subs = await pushStore.listSubs();
    if (!subs.length) return 0;
    const payloadText = JSON.stringify({ title, body, tag });
    let sent = 0;
    for (const sub of subs) {
      try { await sendOne(sub, payloadText); sent++; }
      catch (e) {
        if (e && (e.statusCode === 404 || e.statusCode === 410)) {
          await pushStore.deleteSub(sub.endpoint);
        }
      }
    }
    return sent;
  }

  // ---- alert watcher ------------------------------------------------
  const COOLDOWN_MS = 6 * 60 * 60 * 1000; // same key: at most one
  // notification per 6 h unless it cleared in between
  const STALE_MS = 15 * 60 * 1000;
  async function loadWatcher() {
    const w = await pushStore.getMeta('watcher');
    const base = { seenEvents: [], active: {}, lastNotified: {},
                   offlineOutstanding: false, offlinePushover: false,
                   offlineEmail: false, seeded: false, lastPushover: null };
    return (w && typeof w === 'object') ? Object.assign(base, w) : base;
  }
  async function saveWatcher(w) { await pushStore.setMeta('watcher', w); }
  function eventId(e) { return [e && e.t, e && e.kind, e && e.text].join('|'); }

  async function evaluateUpdate(payload) {
    const w = await loadWatcher();
    let dirty = false;
    const notes = [];
    // (a) events the watcher has not seen before. The first snapshot
    // after a fresh start only seeds the seen list, so a hub restart
    // never replays the boat's whole event history as notifications.
    const events = Array.isArray(payload.events) ? payload.events : [];
    if (!w.seeded) {
      w.seeded = true;
      dirty = true;
      for (const e of events) {
        const id = eventId(e);
        if (!w.seenEvents.includes(id)) w.seenEvents.push(id);
      }
    } else {
      for (const e of events) {
        const id = eventId(e);
        if (!w.seenEvents.includes(id)) {
          w.seenEvents.push(id);
          dirty = true;
          notes.push({ title: 'Queen Bee', body: String((e && e.text) || 'New event'),
                       tag: String((e && e.kind) || 'event') });
        }
      }
    }
    if (w.seenEvents.length > 120) { w.seenEvents = w.seenEvents.slice(-120); dirty = true; }
    // (b) inactive -> active transitions of the snapshot's own alert
    // state: limit breaches, anchor alarm, boat-moved alarm.
    const activeNow = {};
    const texts = {};
    if (Array.isArray(payload.alerts)) {
      for (const a of payload.alerts) {
        if (a && a.key) {
          activeNow[a.key] = true;
          // Bilge high water is an alarm, not a limit breach: its
          // breach carries no numeric value/limit, so the generic
          // text would read nonsense. Name the zone instead.
          texts[a.key] = String(a.key).startsWith('bilgeHighWater')
            ? 'Bilge high water: ' + (a.label || 'bilge')
            : 'Alert: ' + (a.label || a.key) + ' is ' + a.value +
              ' (limit ' + a.limit + ')';
        }
      }
    }
    if (payload.anchor && payload.anchor.alarm === true) {
      activeNow.anchor = true;
      texts.anchor = 'Anchor alarm: the boat is ' +
        Math.round(payload.anchor.distanceFt || 0) + ' ft from the anchor (limit ' +
        Math.round(payload.anchor.radiusFt || 0) + ' ft)';
    }
    if (payload.moved && payload.moved.alarm === true) {
      activeNow.moved = true;
      texts.moved = 'Boat moved: ' + Math.round(payload.moved.distanceFt || 0) +
        ' ft from its rest position (limit ' +
        Math.round(payload.moved.thresholdFt || 0) + ' ft)';
    }
    for (const key of Object.keys(activeNow)) {
      if (!w.active[key]) {
        if (now() - (w.lastNotified[key] || 0) >= COOLDOWN_MS) {
          notes.push({ title: 'Queen Bee', body: texts[key], tag: key });
          w.lastNotified[key] = now();
        }
        w.active[key] = true;
        dirty = true;
      }
    }
    for (const key of Object.keys(w.active)) {
      if (w.active[key] && !activeNow[key]) {
        w.active[key] = false;
        delete w.lastNotified[key]; // cleared: the cooldown resets
        dirty = true;
      }
    }
    if (w.offlineOutstanding) { w.offlineOutstanding = false; dirty = true; }
    const pushoverBack = !!w.offlinePushover;
    if (pushoverBack) { w.offlinePushover = false; dirty = true; }
    const emailBack = !!w.offlineEmail;
    if (emailBack) { w.offlineEmail = false; dirty = true; }
    if (dirty) await saveWatcher(w);
    for (const n of notes) await notifyAll(n.title, n.body, n.tag);
    if (pushoverBack) await notifyPushover('Queen Bee is back online.');
    if (emailBack) {
      await sendAlertEmail('Queen Bee back online', [
        'Queen Bee is reporting again.',
        '',
        'The latest push reached the hub at ' +
          etStamp(new Date(now()).toISOString()) + '.',
      ].join('\n'));
    }
  }

  // Pushover delivery for the Pi-offline alert, beside Web Push: the
  // one alert the Pi cannot send itself. Keys live only in the hub's
  // environment (PUSHOVER_USER_KEY / PUSHOVER_API_TOKEN); with either
  // unset the send is skipped. Every real attempt records its outcome
  // in the watcher state as lastPushover ({ at, ok, detail }: the HTTP
  // status and, on failure, Pushover's own error text or the network
  // error), so a silent failure is diagnosable after the fact from
  // /queenbee/api/view.json instead of vanishing. The key and token
  // values themselves are never recorded.
  async function recordPushover(rec) {
    try {
      const w = await loadWatcher();
      w.lastPushover = rec;
      await saveWatcher(w);
    } catch (e) { console.error('queenbee pushover record failed:', e.message); }
  }
  async function notifyPushover(message) {
    const user = (process.env.PUSHOVER_USER_KEY || '').trim();
    const token = (process.env.PUSHOVER_API_TOKEN || '').trim();
    if (!user || !token) return false;
    let rec;
    try {
      const resp = await fetch('https://api.pushover.net/1/messages.json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token, user, title: 'Queen Bee', message }),
        signal: AbortSignal.timeout(20000),
      });
      let detail = 'HTTP ' + resp.status;
      if (!resp.ok) {
        try {
          const data = await resp.json();
          const errs = data && Array.isArray(data.errors) ? data.errors : [];
          if (errs.length) detail += ': ' + errs.join('; ');
        } catch (e) { /* failure body was not JSON; status alone stands */ }
      }
      rec = { at: new Date(now()).toISOString(), ok: !!resp.ok,
              detail: detail.slice(0, 200) };
      await recordPushover(rec);
      return resp.ok;
    } catch (e) {
      rec = { at: new Date(now()).toISOString(), ok: false,
              detail: String((e && e.message) || e).slice(0, 200) };
      await recordPushover(rec);
      return false;
    }
  }

  // One-shot Pushover connectivity test per process start: proves the
  // hub's keys work (or records exactly why not) without waiting for
  // a real offline episode. The in-memory flag caps it at one send
  // per boot no matter how often stale checks run; tests, which pass
  // disablePushTimer, never fire it.
  let pushoverBootTested = false;
  async function pushoverBootTest() {
    if (pushoverBootTested) return;
    pushoverBootTested = true;
    if (disablePushTimer) return;
    if (!(process.env.PUSHOVER_USER_KEY || '').trim() || !(process.env.PUSHOVER_API_TOKEN || '').trim()) return;
    await notifyPushover('Queen Bee hub test: Pushover is connected.');
  }

  // ---- alert email --------------------------------------------------
  // The offline and back-online emails are sent by the hub itself, so
  // they go out with no approval step on anyone's phone (the earlier
  // watch-hook path asked Mark to approve mail addressed to himself,
  // which defeated the alert; retired Dec 27, 2026). Transport is the
  // inquiries.js pattern: Gmail SMTP with an App Password, created
  // lazily. Credentials come from the environment only: GMAIL_USER
  // (defaults to n4128r@gmail.com) and GMAIL_APP_PASSWORD; with the
  // password unset the send is skipped silently, exactly like inquiry
  // mail. A mail failure is logged and reported as false, never
  // thrown into the stale-check or push flows.
  const ALERT_EMAIL_TO = 'mark@spurling.net';
  function etStamp(iso) {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', year: 'numeric', month: 'short',
      day: 'numeric', hour: 'numeric', minute: '2-digit',
      timeZoneName: 'short',
    }).format(new Date(iso));
  }
  let alertTransporter = null;
  function alertMailer() {
    const pass = process.env.GMAIL_APP_PASSWORD || '';
    if (!pass) return null;
    if (!alertTransporter) {
      const user = process.env.GMAIL_USER || 'n4128r@gmail.com';
      const nodemailer = require('nodemailer');
      alertTransporter = nodemailer.createTransport({
        host: 'smtp.gmail.com', port: 465, secure: true,
        auth: { user, pass },
      });
      alertTransporter._fromUser = user;
    }
    return alertTransporter;
  }
  // Tests inject mailSender (the pushSender pattern) to capture mail
  // instead of sending it; production passes none and uses Gmail.
  async function sendAlertEmail(subject, text) {
    try {
      if (typeof mailSender === 'function') {
        await mailSender({ to: ALERT_EMAIL_TO, subject, text });
        return true;
      }
      const t = alertMailer();
      if (!t) {
        console.log('queenbee alert email skipped: GMAIL_APP_PASSWORD not set');
        return false;
      }
      await t.sendMail({
        from: '"Queen Bee alerts" <' + t._fromUser + '>',
        to: ALERT_EMAIL_TO,
        subject,
        text,
      });
      return true;
    } catch (e) {
      console.error('queenbee alert email failed:', e.message);
      return false;
    }
  }

  // Pi comms loss: one notification when the newest snapshot passes
  // 15 minutes old, reset by the next fresh push. Web Push, Pushover
  // and email each track their own outstanding flag, so a channel
  // that starts working mid-episode still gets its one message.
  async function checkStale() {
    const row = await latest();
    if (!row) return false;
    if (now() - new Date(row.receivedAt).getTime() < STALE_MS) return false;
    const w = await loadWatcher();
    let fired = false;
    if (!w.offlineOutstanding) {
      const sent = await notifyAll('Queen Bee',
        'No data from the Pi for over 15 minutes. The boat may be offline.', 'pi-offline');
      if (sent > 0) { w.offlineOutstanding = true; fired = true; }
    }
    if (!w.offlinePushover) {
      const sent = await notifyPushover(
        'Queen Bee is offline: no data from the Pi for over 15 minutes.');
      if (sent) { w.offlinePushover = true; fired = true; }
    }
    if (!w.offlineEmail) {
      const sent = await sendAlertEmail('Queen Bee offline alert', [
        'Queen Bee has stopped reporting.',
        '',
        'No data from the Pi for over 15 minutes. The last push reached ' +
          'the hub at ' + etStamp(row.receivedAt) + '.',
        '',
        'Usual causes: the marina internet is down, the Pi or router ' +
          'lost power, or the push service on the Pi stopped.',
      ].join('\n'));
      if (sent) { w.offlineEmail = true; fired = true; }
    }
    if (fired) {
      // notifyPushover persisted its own outcome in the watcher state
      // while this copy was in flight; keep that record rather than
      // overwriting it with the older value this copy still holds.
      const cur = await loadWatcher();
      w.lastPushover = cur.lastPushover;
      await saveWatcher(w);
    }
    return fired;
  }
  let staleTimer = null;
  if (!disablePushTimer) {
    staleTimer = setInterval(() => { checkStale().catch(() => {}); }, 5 * 60 * 1000);
    if (staleTimer.unref) staleTimer.unref();
  }

  async function init() {
    if (pool) {
      await pool.query(`CREATE TABLE IF NOT EXISTS qb_snapshots (
        id SERIAL PRIMARY KEY,
        received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        payload JSONB NOT NULL
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS qb_snapshots_received_idx
        ON qb_snapshots (received_at DESC)`);
      await pool.query(`CREATE TABLE IF NOT EXISTS queenbee_meta (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS queenbee_push_subs (
        endpoint TEXT PRIMARY KEY,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        label TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS queenbee_shares (
        token TEXT PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        hide_location BOOLEAN NOT NULL DEFAULT false,
        expires_at TIMESTAMPTZ NOT NULL
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS queenbee_stills (
        camera TEXT PRIMARY KEY,
        caption TEXT,
        captured_at TIMESTAMPTZ NOT NULL,
        received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        mime TEXT NOT NULL DEFAULT 'image/jpeg',
        image BYTEA NOT NULL
      )`);
    } else {
      try { fileRows = JSON.parse(fs.readFileSync(dataFile, 'utf8')); }
      catch { fileRows = []; }
      if (!Array.isArray(fileRows)) fileRows = [];
    }
  }
  const ready = init();
  // One Pushover connectivity test per process start, once storage is
  // up; its outcome lands in the watcher state as lastPushover.
  ready.then(() => { pushoverBootTest().catch(() => {}); }, () => {});

  function saveFile() { fs.writeFileSync(dataFile, JSON.stringify(fileRows, null, 2)); }

  async function store(payload) {
    const receivedAt = new Date().toISOString();
    if (pool) {
      await pool.query('INSERT INTO qb_snapshots (payload) VALUES ($1)', [JSON.stringify(payload)]);
      await pool.query(`DELETE FROM qb_snapshots WHERE received_at < now() - interval '${KEEP_DAYS} days'`);
    } else {
      fileRows.push({ received_at: receivedAt, payload });
      if (fileRows.length > MAX_FILE_ROWS) fileRows = fileRows.slice(-MAX_FILE_ROWS);
      saveFile();
    }
    return receivedAt;
  }

  async function latest() {
    if (pool) {
      const { rows } = await pool.query(
        'SELECT received_at, payload FROM qb_snapshots ORDER BY id DESC LIMIT 1'
      );
      if (!rows.length) return null;
      return { receivedAt: new Date(rows[0].received_at).toISOString(), snapshot: rows[0].payload };
    }
    if (!fileRows.length) return null;
    const last = fileRows[fileRows.length - 1];
    return { receivedAt: last.received_at, snapshot: last.payload };
  }

  function tokenOk(req) {
    if (!pushToken) return false;
    const auth = String(req.headers.authorization || '');
    if (auth.startsWith('Bearer ') && auth.slice(7) === pushToken) return true;
    return req.query.token === pushToken;
  }

  // ---- push endpoint: token only, registered before the hub sign-in ----
  router.post('/api/update', async (req, res) => {
    if (!tokenOk(req)) return res.status(403).json({ error: 'Forbidden' });
    const payload = req.body;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return res.status(400).json({ error: 'Body must be a JSON object' });
    }
    if (JSON.stringify(payload).length > MAX_PAYLOAD_BYTES) {
      return res.status(413).json({ error: 'Snapshot too large' });
    }
    try {
      await ready;
      const receivedAt = await store(payload);
      if (refreshRequestedAt > 0) refreshRequestedAt = 0;
      // Belt and suspenders: a snapshot that already reflects a pending
      // command clears it, even if the ack was lost.
      const cmd = currentCommand();
      if (cmd && cmd.type === 'anchor' && payload.anchor &&
          typeof payload.anchor === 'object' && payload.anchor.armed === cmd.armed) {
        pendingCommand = null;
      }
      if (cmd && cmd.type === 'moved' && payload.moved &&
          typeof payload.moved === 'object' && payload.moved.enabled === cmd.enabled &&
          (typeof payload.moved.thresholdFt !== 'number' ||
           payload.moved.thresholdFt === cmd.thresholdFt)) {
        pendingCommand = null;
      }
      if (cmd && cmd.type === 'alerts' &&
          alertSettingsMatch(payload.alertSettings, cmd.settings)) {
        pendingCommand = null;
      }
      // Web Push watcher: new events + alert transitions. A watcher
      // failure must never fail the Pi's push.
      try { await evaluateUpdate(payload); }
      catch (e) { console.error('queenbee watcher:', e.message); }
      res.json({ ok: true, receivedAt });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // Camera still upload: token only, like /api/update, registered
  // before the hub sign-in. The Pi POSTs the raw image bytes (no JSON
  // envelope) with the camera's stream name, display caption and
  // capture time in headers. One still per camera per push cycle;
  // only the newest is kept (see stillStore above).
  router.post('/api/camstill',
    express.raw({ type: ['image/jpeg', 'image/png'], limit: '2mb' }),
    async (req, res) => {
      if (!tokenOk(req)) return res.status(403).json({ error: 'Forbidden' });
      const camera = String(req.headers['x-qb-camera'] || '');
      if (!/^[a-z0-9_]{1,64}$/.test(camera)) {
        return res.status(400).json({ error: 'X-QB-Camera header must be a camera stream name' });
      }
      const body = req.body;
      const isJpeg = Buffer.isBuffer(body) && body.length >= 100 &&
        body[0] === 0xff && body[1] === 0xd8;
      const isPng = Buffer.isBuffer(body) && body.length >= 100 &&
        body[0] === 0x89 && body[1] === 0x50 && body[2] === 0x4e && body[3] === 0x47;
      if (!isJpeg && !isPng) {
        return res.status(400).json({ error: 'Body must be a JPEG or PNG image' });
      }
      let caption = '';
      try { caption = decodeURIComponent(String(req.headers['x-qb-caption'] || '')); }
      catch { caption = String(req.headers['x-qb-caption'] || ''); }
      caption = caption.slice(0, 80) || camera;
      const capMs = Date.parse(String(req.headers['x-qb-captured-at'] || ''));
      const capturedAt = Number.isFinite(capMs)
        ? new Date(capMs).toISOString() : new Date().toISOString();
      try {
        await ready;
        await stillStore.put(camera, caption, capturedAt,
          isPng ? 'image/png' : 'image/jpeg', body);
        res.json({ ok: true, camera, capturedAt });
      } catch (e) {
        res.status(500).json({ error: e.message });
      }
    });

  // The Pi polls this (token only) for a refresh request and any pending
  // command. Superset of /api/refresh-pending, which stays for the pusher
  // already running aboard. Also carries the hub-relayed weather section
  // when one is available (see the weather relay above).
  router.get('/api/pending', async (req, res) => {
    if (!tokenOk(req)) return res.status(403).json({ error: 'Forbidden' });
    const cmd = currentCommand();
    let command = null;
    if (cmd) {
      command = { id: cmd.id, type: cmd.type };
      if (cmd.type === 'anchor') {
        command.armed = cmd.armed; command.radiusFt = cmd.radiusFt;
      } else if (cmd.type === 'moved') {
        command.enabled = cmd.enabled; command.thresholdFt = cmd.thresholdFt;
      } else if (cmd.type === 'alerts') {
        command.settings = cmd.settings;
      }
    }
    const out = { refreshPending: refreshPending(), command };
    try {
      const w = await pendingWeather();
      if (w) out.weather = w;
    } catch (e) { console.error('queenbee weather relay:', e.message); }
    res.json(out);
  });

  // The Pi acknowledges a command (token only) once it has applied it.
  router.post('/api/command-ack', (req, res) => {
    if (!tokenOk(req)) return res.status(403).json({ error: 'Forbidden' });
    const id = req.body && req.body.id;
    const cmd = currentCommand();
    if (cmd && id === cmd.id) pendingCommand = null;
    res.json({ ok: true });
  });

  // The Pi polls this (token only) to learn a refresh was requested.
  router.get('/api/refresh-pending', (req, res) => {
    if (!tokenOk(req)) return res.status(403).json({ error: 'Forbidden' });
    res.json({ pending: refreshPending(),
               requestedAt: refreshPending() ? new Date(refreshRequestedAt).toISOString() : null });
  });

  // ---- share links -------------------------------------------------
  // Read-only viewer links so Mark can show the boat to a friend.
  // Multiple links can be live at once; each is named, expires 2 h
  // after creation (or never, when minted with noExpiry for a demo),
  // and is independently revocable. Links persist in
  // the hub store (Postgres queenbee_shares, or the sidecar file in
  // local mode) so they survive hub restarts and deploys; only the
  // 2-hour expiry or an explicit revoke ends one. Expired links are
  // refused everywhere and pruned lazily on read. A link opens ONLY
  // /view and /api/view.json; it is not the Pi push token and no
  // command or settings endpoint accepts it. A link minted with
  // hideLocation gets a payload sanitized HERE, server-side: no
  // precise GPS, no anchor track; the position is reduced to a
  // general area label. Ordinary hide-location links lose the AIS
  // section entirely; permanent demo links get a fabricated,
  // coordinate-free AIS section instead (demoAisSection below).
  let shareSeq = 0;
  const SHARE_TTL_MS = 2 * 60 * 60 * 1000;
  // No-expiry (demo) links store this far-future sentinel as their
  // expiresAt; anything at or beyond SHARE_PERMANENT_AFTER counts as
  // permanent in listings. Revoking is the only way a demo link ends.
  const SHARE_PERMANENT_MS = Date.UTC(9999, 0, 1);
  const SHARE_PERMANENT_AFTER = Date.UTC(9000, 0, 1);
  const SHARE_AREA_LABEL = 'Palmetto Bay Marina, Hilton Head Island';
  const shareStore = {
    // Returns every unexpired link as { token, id, name,
    // hideLocation, expiresAt(ms) }, pruning expired rows lazily.
    async list() {
      const t = now();
      if (pool) {
        await pool.query('DELETE FROM queenbee_shares WHERE expires_at <= $1',
          [new Date(t).toISOString()]);
        const { rows } = await pool.query(
          'SELECT token, id, name, hide_location, expires_at FROM queenbee_shares ORDER BY expires_at');
        return rows.map(r => ({ token: r.token, id: r.id, name: r.name,
          hideLocation: !!r.hide_location,
          expiresAt: new Date(r.expires_at).getTime() }));
      }
      const c = loadPushFile();
      const before = c.shares.length;
      c.shares = c.shares.filter(l => t < l.expiresAt);
      if (c.shares.length !== before) savePushFile();
      return c.shares.slice();
    },
    async put(token, link) {
      if (pool) {
        await pool.query(`INSERT INTO queenbee_shares (token, id, name, hide_location, expires_at)
          VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (token) DO UPDATE SET id = EXCLUDED.id, name = EXCLUDED.name,
            hide_location = EXCLUDED.hide_location, expires_at = EXCLUDED.expires_at`,
          [token, link.id, link.name, !!link.hideLocation,
           new Date(link.expiresAt).toISOString()]);
        return;
      }
      const c = loadPushFile();
      const rec = { token, id: link.id, name: link.name,
        hideLocation: !!link.hideLocation, expiresAt: link.expiresAt };
      const i = c.shares.findIndex(l => l.token === token);
      if (i >= 0) c.shares[i] = rec; else c.shares.push(rec);
      savePushFile();
    },
    async deleteById(id) {
      if (pool) {
        await pool.query('DELETE FROM queenbee_shares WHERE id = $1', [id]);
        return;
      }
      const c = loadPushFile();
      c.shares = c.shares.filter(l => l.id !== id);
      savePushFile();
    },
    async clear() {
      if (pool) {
        await pool.query('DELETE FROM queenbee_shares');
        return;
      }
      loadPushFile().shares = [];
      savePushFile();
    },
  };
  async function shareByToken(t) {
    if (typeof t !== 'string' || !t) return null;
    const links = await shareStore.list();
    for (const l of links) {
      const a = Buffer.from(t);
      const b = Buffer.from(l.token);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return l;
    }
    return null;
  }
  async function shareTokenOk(t) { return (await shareByToken(t)) != null; }
  async function shareList() {
    const links = await shareStore.list();
    return links.map(l => ({
      id: l.id, name: l.name, hideLocation: l.hideLocation,
      permanent: l.expiresAt >= SHARE_PERMANENT_AFTER,
      url: '/queenbee/view?t=' + l.token,
      expiresAt: new Date(l.expiresAt).toISOString() }));
  }
  async function shareActive() { // kept for the module's _share export
    return (await shareStore.list()).length > 0;
  }
  // Fabricated AIS section for permanent demo links (Mark, Dec 25,
  // 2026): plausible traffic around the marina so the demo page looks
  // alive, with NO coordinates anywhere. Each target carries a
  // precomputed range/bearing from the general area; the viewer plots
  // and tables those, badged DEMO DATA like every other demo section.
  // MMSIs use the unassigned 999 MID block so no real vessel matches.
  const DEMO_AIS_TARGETS = [
    { mmsi: 999100201, name: 'FV Miss Emily', shipType: 'Fishing',
      rangeNm: 0.07, brgDeg: 140, sogKn: 0.0, cogDeg: 85, ageSec: 42 },
    { mmsi: 999100202, name: 'SV Wanderer', shipType: 'Sailing',
      rangeNm: 0.42, brgDeg: 65, sogKn: 4.6, cogDeg: 210, ageSec: 74 },
    { mmsi: 999100203, name: 'MY Lowcountry', shipType: 'Pleasure Craft',
      rangeNm: 0.95, brgDeg: 250, sogKn: 7.8, cogDeg: 130, ageSec: 121 },
    { mmsi: 999100204, name: 'FV Carolina Girl', shipType: 'Fishing',
      rangeNm: 1.7, brgDeg: 305, sogKn: 6.1, cogDeg: 95, ageSec: 58 },
    { mmsi: 999100205, name: 'Palmetto Tug', shipType: 'Tug',
      rangeNm: 3.3, brgDeg: 180, sogKn: 5.0, cogDeg: 15, ageSec: 166 },
  ];
  function demoAisSection() {
    return { demo: true, updatedAt: new Date().toISOString(),
      targets: DEMO_AIS_TARGETS.map(t => ({ ...t })) };
  }
  // Strip precise location from a snapshot for a hide-location link.
  // Permanent (demo) links get the fabricated AIS section instead of
  // no AIS at all; ordinary hide-location links still lose AIS whole.
  function sanitizeSnapshot(snap, fakeAis) {
    if (!snap || typeof snap !== 'object') return snap;
    const s = JSON.parse(JSON.stringify(snap));
    s.gps = { areaLabel: SHARE_AREA_LABEL };
    if (fakeAis) s.ais = demoAisSection(); else delete s.ais;
    if (s.anchor && typeof s.anchor === 'object') {
      s.anchor = { armed: !!s.anchor.armed, alarm: !!s.anchor.alarm,
        radiusFt: typeof s.anchor.radiusFt === 'number' ? s.anchor.radiusFt : null };
    }
    if (s.moved && typeof s.moved === 'object') {
      s.moved = { enabled: !!s.moved.enabled, alarm: !!s.moved.alarm,
        thresholdFt: typeof s.moved.thresholdFt === 'number' ? s.moved.thresholdFt : null };
    }
    return s;
  }

  // ---- share viewer: share-token only, no hub sign-in ----
  router.get('/view', async (req, res) => {
    try {
      await ready;
      if (!(await shareTokenOk(req.query.t))) return res.status(404).json({ error: 'Not found' });
      res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'view.html'));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  router.get('/api/view.json', async (req, res) => {
    try {
      await ready;
      const link = await shareByToken(req.query.t);
      if (!link) return res.status(403).json({ error: 'Forbidden' });
      const row = await latest();
      const w = await loadWatcher();
      const lastPushover = w.lastPushover || null;
      if (!row) return res.json({ receivedAt: null, ageSeconds: null, snapshot: null,
        lastPushover });
      const snapshot = link.hideLocation
        ? sanitizeSnapshot(row.snapshot, link.expiresAt >= SHARE_PERMANENT_AFTER)
        : row.snapshot;
      res.json({ receivedAt: row.receivedAt,
        ageSeconds: Math.max(0, Math.round((Date.now() - new Date(row.receivedAt).getTime()) / 1000)),
        snapshot, lastPushover,
        hideLocation: !!link.hideLocation,
        locationLabel: link.hideLocation ? SHARE_AREA_LABEL : null });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // ---- Pi update package: public, no hub sign-in ----
  // The consolidated dashboard update tarball, served at the short
  // address /queenbee/update.tgz so Mark can curl it from the Pi's
  // small screen without typing a long file-hosting link (his request,
  // 2026-12-23). The package holds only dashboard code (collect.py,
  // web.py, index.html, update script): no credentials, no token, no
  // config secrets. This route serves exactly this one file and
  // nothing else; everything else under /queenbee still needs the
  // hub sign-in below.
  router.get('/update.tgz', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'update.tgz'));
  });

  // ---- Helm ESPHome config: public, no hub sign-in ----
  // The helm node's ESPHome YAML, served at
  // /queenbee/queen-bee-helm.yaml so the Pi can curl it for a local
  // compile and over-the-air reflash (Mark's request, 2026-12-29).
  // The config carries no compiled WiFi credentials and no keys; the
  // only secret-shaped value is the node's own fallback hotspot
  // password, already known to Mark. This route serves exactly this
  // one file and nothing else.
  router.get('/queen-bee-helm.yaml', (req, res) => {
    res.type('text/plain');
    res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'queen-bee-helm.yaml'));
  });

  // ---- Temporary helm + PZEM merged ESPHome config: public ----
  // Same treatment as the helm config above: the merged helm node
  // config carrying the two PZEM-004T shore power meters, served at
  // /queenbee/queen-bee-helm-power-temp.yaml so the Pi can curl it
  // for the Dec 29, 2026 temporary shore power test (Mark's request).
  // No compiled WiFi credentials or keys in the file.
  router.get('/queen-bee-helm-power-temp.yaml', (req, res) => {
    res.type('text/plain');
    res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'queen-bee-helm-power-temp.yaml'));
  });

  // ---- MikroTik WiFi manager script: public, no hub sign-in ----
  // mikrotik_wifi.py was in the Pi bundle but never landed on the Pi
  // itself (found Dec 29, 2026, when the 2 p.m. WiFi profile session
  // could not find it). Served at /queenbee/mikrotik_wifi.py so the
  // Pi can curl it like the configs above. The script holds no
  // credentials; passwords are prompted on the Pi at runtime.
  router.get('/mikrotik_wifi.py', (req, res) => {
    res.type('text/plain');
    res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'mikrotik_wifi.py'));
  });

  // ---- Camera patcher script: public, no hub sign-in ----
  // The single patch_cameras.py from the Queen Bee camera add-on,
  // served at /queenbee/patch_cameras.py for the same reason as the
  // update package above: Mark can curl just this one file onto the
  // Pi to pick up patcher fixes (e.g. the cameras-show.txt filter)
  // without re-downloading the whole camera package. It is a plain
  // script with no credentials or secrets in it. This route serves
  // exactly this one file and nothing else.
  router.get('/patch_cameras.py', (req, res) => {
    res.type('text/plain');
    res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'patch_cameras.py'));
  });

  // ---- Logo: public, no hub sign-in ----
  // The share viewer page (token-only, above) displays the Queen Bee
  // logo, but the static mount below sits behind the hub sign-in, so
  // share viewers got a sign-in redirect and a broken image (Mark,
  // Dec 25, 2026). The logo is a public brand image; this route
  // serves exactly this one file and nothing else.
  router.get('/logo.png', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'logo.png'));
  });

  // ---- Queen Bee 2 story page: public, no hub sign-in ----
  // Mark's article "Queen Bee 2: Giving a Classic Boat a Digital
  // Nervous System" (December 2026), published at /queenbee/story so
  // he can share it with the boating community without handing out a
  // site password (his request, 2026-12-27). The page links onward to
  // the token-only Demo Day viewer; it carries no live data, no
  // position and no credentials of its own. These routes serve
  // exactly the story page and its two diagram figures, nothing else;
  // everything else under /queenbee still needs the hub sign-in below.
  router.get('/story', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'story.html'));
  });
  router.get('/system-architecture.png', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'system-architecture.png'));
  });
  router.get('/defense-in-depth.png', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'defense-in-depth.png'));
  });

  // ---- everything below needs the hub sign-in ----
  router.use(requireAuth);

  router.get('/api/latest.json', async (req, res) => {
    try {
      await ready;
      const row = await latest();
      const w = await loadWatcher();
      const lastPushover = w.lastPushover || null;
      if (!row) return res.json({ receivedAt: null, ageSeconds: null, snapshot: null,
        lastPushover,
        refreshPending: refreshPending(), commandPending: currentCommand() !== null });
      res.json({
        receivedAt: row.receivedAt,
        ageSeconds: Math.max(0, Math.round((Date.now() - new Date(row.receivedAt).getTime()) / 1000)),
        snapshot: row.snapshot, lastPushover,
        refreshPending: refreshPending(),
        commandPending: currentCommand() !== null,
      });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // ---- camera stills (hub sign-in) ---------------------------------
  // The list carries names and capture times only; the images are
  // served one per request so the page can cache-bust on capturedAt.
  router.get('/api/cams.json', async (req, res) => {
    try {
      await ready;
      const cams = await stillStore.list();
      res.json({ cameras: cams.map(c => ({ camera: c.camera, caption: c.caption,
        capturedAt: c.capturedAt,
        url: '/queenbee/api/cam/' + c.camera + '.jpg' })) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  router.get('/api/cam/:file', async (req, res) => {
    try {
      await ready;
      const name = String(req.params.file || '').replace(/\.jpg$/i, '');
      if (!/^[a-z0-9_]{1,64}$/.test(name)) {
        return res.status(404).json({ error: 'Not found' });
      }
      const still = await stillStore.get(name);
      if (!still) return res.status(404).json({ error: 'Not found' });
      res.set('Content-Type', still.mime || 'image/jpeg');
      res.set('Cache-Control', 'no-store');
      res.set('X-QB-Captured-At', still.capturedAt);
      res.send(still.image);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // ---- Web Push endpoints (hub sign-in) ----
  router.get('/api/push/key', async (req, res) => {
    try {
      await ready;
      const keys = await ensureVapid();
      res.json({ publicKey: keys.publicKey });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  router.post('/api/push/subscribe', async (req, res) => {
    try {
      await ready;
      const body = req.body || {};
      const keys = body.keys || {};
      if (typeof body.endpoint !== 'string' || !/^https:\/\//.test(body.endpoint) ||
          typeof keys.p256dh !== 'string' || !keys.p256dh ||
          typeof keys.auth !== 'string' || !keys.auth) {
        return res.status(400).json({ error: 'Body must be a push subscription {endpoint, keys:{p256dh, auth}}' });
      }
      const label = (typeof body.label === 'string' && body.label)
        ? body.label.slice(0, 200)
        : String(req.headers['user-agent'] || '').slice(0, 200);
      await pushStore.putSub({ endpoint: body.endpoint, p256dh: keys.p256dh,
        auth: keys.auth, label, createdAt: new Date().toISOString() });
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  router.post('/api/push/unsubscribe', async (req, res) => {
    try {
      await ready;
      const endpoint = req.body && req.body.endpoint;
      if (typeof endpoint !== 'string' || !endpoint) {
        return res.status(400).json({ error: 'Body must be {endpoint}' });
      }
      await pushStore.deleteSub(endpoint);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Test notification to the caller's own subscription (the page
  // passes its endpoint), or to every subscription when none is given.
  router.post('/api/push/test', async (req, res) => {
    try {
      await ready;
      const endpoint = req.body && typeof req.body.endpoint === 'string' ? req.body.endpoint : null;
      let subs = await pushStore.listSubs();
      if (endpoint) subs = subs.filter(s => s.endpoint === endpoint);
      if (!subs.length) return res.status(404).json({ error: 'No subscription found for this device' });
      const payloadText = JSON.stringify({ title: 'Queen Bee',
        body: 'Test notification: alerts from Queen Bee will arrive like this.', tag: 'test' });
      let sent = 0;
      for (const sub of subs) {
        try { await sendOne(sub, payloadText); sent++; }
        catch (e) {
          if (e && (e.statusCode === 404 || e.statusCode === 410)) {
            await pushStore.deleteSub(sub.endpoint);
          } else throw e;
        }
      }
      res.json({ ok: true, sent });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // ---- share link controls (hub sign-in) ----
  router.post('/api/share', async (req, res) => {
    try {
      await ready;
      const body = req.body || {};
      const name = (typeof body.name === 'string' && body.name.trim())
        ? body.name.trim().slice(0, 40) : 'Link';
      const token = crypto.randomBytes(32).toString('base64url');
      const permanent = !!body.noExpiry;
      const link = { id: 's' + (++shareSeq) + '-' + crypto.randomBytes(3).toString('hex'),
        name, hideLocation: !!body.hideLocation,
        expiresAt: permanent ? SHARE_PERMANENT_MS : now() + SHARE_TTL_MS };
      await shareStore.put(token, link);
      res.json({ ok: true, id: link.id, name: link.name,
        hideLocation: link.hideLocation, permanent,
        url: '/queenbee/view?t=' + token,
        expiresAt: new Date(link.expiresAt).toISOString() });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  router.get('/api/share', async (req, res) => {
    try {
      await ready;
      res.json({ links: await shareList() });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  router.post('/api/share/revoke', async (req, res) => {
    try {
      await ready;
      const body = req.body || {};
      if (typeof body.id === 'string' && body.id) {
        await shareStore.deleteById(body.id);
      } else {
        await shareStore.clear(); // no id: revoke all (previous behavior)
      }
      res.json({ ok: true, links: await shareList() });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // The page's Refresh button: ask the boat for a fresh snapshot now.
  router.post('/api/refresh', (req, res) => {
    refreshRequestedAt = Date.now();
    res.json({ ok: true, requestedAt: new Date(refreshRequestedAt).toISOString() });
  });

  // The page's controls: queue a command for the Pi to pick up.
  router.post('/api/command', (req, res) => {
    const body = req.body || {};
    if (body.type === 'anchor') {
      if (typeof body.armed !== 'boolean') {
        return res.status(400).json({ error: 'Body must be {"type":"anchor","armed":bool,"radiusFt":int}' });
      }
      let radiusFt = Number(body.radiusFt);
      if (!Number.isFinite(radiusFt)) radiusFt = 150;
      radiusFt = Math.max(25, Math.min(2000, Math.round(radiusFt)));
      pendingCommand = { id: ++commandSeq, type: 'anchor', armed: body.armed, radiusFt, at: Date.now() };
      return res.json({ ok: true, id: pendingCommand.id });
    }
    if (body.type === 'moved') {
      if (typeof body.enabled !== 'boolean') {
        return res.status(400).json({ error: 'Body must be {"type":"moved","enabled":bool,"thresholdFt":int}' });
      }
      let thresholdFt = Number(body.thresholdFt);
      if (!Number.isFinite(thresholdFt)) thresholdFt = 300;
      thresholdFt = Math.max(25, Math.min(10000, Math.round(thresholdFt)));
      pendingCommand = { id: ++commandSeq, type: 'moved', enabled: body.enabled, thresholdFt, at: Date.now() };
      return res.json({ ok: true, id: pendingCommand.id });
    }
    if (body.type === 'alerts') {
      const settings = sanitizeAlertSettings(body.settings);
      if (!settings) {
        return res.status(400).json({ error: 'Body must be {"type":"alerts","settings":{limit: number-or-null}} with values in range' });
      }
      pendingCommand = { id: ++commandSeq, type: 'alerts', settings, at: Date.now() };
      return res.json({ ok: true, id: pendingCommand.id });
    }
    return res.status(400).json({ error: 'Unknown command type' });
  });

  // ---- Docs page WiFi passwords -----------------------------------
  // The two boat WiFi passwords live in the same meta store as the
  // VAPID keys ('wifi_pw_24' / 'wifi_pw_5g'). They are never in the
  // served HTML or any client script: the Docs page renders blanked
  // dots, and the values cross the wire only in the reveal response.
  // Setting them needs a manager session; revealing them needs a
  // manager session AND the manager password again, rate-limited to
  // 5 attempts per 10 minutes per session. The Pi push token is never
  // accepted here (these routes sit behind the hub sign-in and check
  // the session level explicitly).
  function isManager(req) {
    return typeof sessionLevel === 'function' && sessionLevel(req) === 'manager';
  }
  const revealAttempts = new Map(); // session key -> [timestamps]
  function revealAttemptAllowed(req) {
    const raw = String((req.headers && req.headers.cookie) || 'nosession');
    const key = crypto.createHash('sha256').update(raw).digest('hex');
    const t = now();
    const arr = (revealAttempts.get(key) || []).filter(x => t - x < 10 * 60 * 1000);
    if (arr.length >= 5) { revealAttempts.set(key, arr); return false; }
    arr.push(t);
    revealAttempts.set(key, arr);
    return true;
  }
  router.get('/api/docs/passwords-status', async (req, res) => {
    try {
      await ready;
      const v24 = await pushStore.getMeta('wifi_pw_24');
      const v5g = await pushStore.getMeta('wifi_pw_5g');
      res.json({ set24: typeof v24 === 'string' && v24.length > 0,
                 set5g: typeof v5g === 'string' && v5g.length > 0 });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  router.post('/api/docs/set-passwords', async (req, res) => {
    if (!isManager(req)) return res.status(403).json({ error: 'Manager sign-in required' });
    try {
      await ready;
      const body = req.body || {};
      const clean = v => {
        if (v === undefined) return undefined; // leave unchanged
        if (v === null || v === '') return null; // clear
        if (typeof v !== 'string' || v.length > 200) return false;
        return v;
      };
      const v24 = clean(body.queenbee2);
      const v5g = clean(body.queenbee2_5g);
      if (v24 === false || v5g === false) {
        return res.status(400).json({ error: 'Passwords must be strings of at most 200 characters' });
      }
      if (v24 !== undefined) await pushStore.setMeta('wifi_pw_24', v24);
      if (v5g !== undefined) await pushStore.setMeta('wifi_pw_5g', v5g);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  router.post('/api/docs/reveal', async (req, res) => {
    if (!isManager(req)) return res.status(403).json({ error: 'Manager sign-in required' });
    if (!revealAttemptAllowed(req)) {
      return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
    }
    const pw = req.body && req.body.password;
    if (typeof passwordLevel !== 'function' || passwordLevel(pw) !== 'manager') {
      return res.status(403).json({ error: 'That password did not match' });
    }
    try {
      await ready;
      const v24 = await pushStore.getMeta('wifi_pw_24');
      const v5g = await pushStore.getMeta('wifi_pw_5g');
      res.json({ queenbee2: typeof v24 === 'string' ? v24 : null,
                 queenbee2_5g: typeof v5g === 'string' ? v5g : null });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  router.get('/alerts', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'alerts.html')));
  router.get('/system', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'system.html')));
  router.get('/trips', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'trips.html')));
  router.get('/tv', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'tv.html')));
  router.get('/tv-anchor', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'tv-anchor.html')));
  router.get('/docs', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'docs.html')));
  router.get('/', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'index.html')));
  router.use(express.static(path.join(__dirname, '..', 'public', 'queenbee')));

  return { router, _push: { evaluateUpdate, checkStale, notifyAll, notifyPushover, pushoverBootTest, sendAlertEmail, pushStore, ensureVapid },
           _share: { active: shareActive },
           _cams: { stillStore },
           _weather: { parseWeather, fetchHubWeather, pendingWeather } };
}

module.exports = { createQueenBee };
