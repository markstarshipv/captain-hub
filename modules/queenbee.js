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
const express = require('express');
const fs = require('fs');
const path = require('path');

const KEEP_DAYS = 7;
const MAX_FILE_ROWS = 2500; // ~7 days at a 4-minute cadence, plus slack
const MAX_PAYLOAD_BYTES = 64 * 1024;

function createQueenBee({ pool, dataFile, requireAuth, reportToken }) {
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
    oilLowPsi: [1, 60] };
  const ALERT_KEYS = Object.keys(ALERT_RANGES);
  // Returns {key: number-or-null} for every known key, or null when
  // the input is not an object or carries an invalid value.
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
    return out;
  }
  // The Pi echoes the limits it loaded as snapshot.alertSettings; a
  // pending alerts command clears when the echo matches it.
  function alertSettingsMatch(echo, settings) {
    if (!echo || typeof echo !== 'object' || !settings) return false;
    return ALERT_KEYS.every(k => {
      const a = typeof echo[k] === 'number' ? echo[k] : null;
      const b = typeof settings[k] === 'number' ? settings[k] : null;
      return a === b || (a !== null && b !== null && Math.abs(a - b) < 1e-9);
    });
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
    } else {
      try { fileRows = JSON.parse(fs.readFileSync(dataFile, 'utf8')); }
      catch { fileRows = []; }
      if (!Array.isArray(fileRows)) fileRows = [];
    }
  }
  const ready = init();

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
      res.json({ ok: true, receivedAt });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // The Pi polls this (token only) for a refresh request and any pending
  // command. Superset of /api/refresh-pending, which stays for the pusher
  // already running aboard.
  router.get('/api/pending', (req, res) => {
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
    res.json({ refreshPending: refreshPending(), command });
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

  // ---- everything below needs the hub sign-in ----
  router.use(requireAuth);

  router.get('/api/latest.json', async (req, res) => {
    try {
      await ready;
      const row = await latest();
      if (!row) return res.json({ receivedAt: null, ageSeconds: null, snapshot: null,
        refreshPending: refreshPending(), commandPending: currentCommand() !== null });
      res.json({
        receivedAt: row.receivedAt,
        ageSeconds: Math.max(0, Math.round((Date.now() - new Date(row.receivedAt).getTime()) / 1000)),
        snapshot: row.snapshot,
        refreshPending: refreshPending(),
        commandPending: currentCommand() !== null,
      });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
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

  router.get('/', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'queenbee', 'index.html')));
  router.use(express.static(path.join(__dirname, '..', 'public', 'queenbee')));

  return { router };
}

module.exports = { createQueenBee };
