// Company Card Log module for the Captain Spurling hub.
// Logs purchases made on the company credit cards only. It is fully
// separate from Petty Cash: its own tables (cc_ prefix), its own page at
// /cardlog, and it never reads or writes the petty cash balance.
// Each entry carries a sent flag so the receipts can be marked as sent
// in a batch once a batch has gone out for review.
// Money is stored in cents everywhere. Dates are America/New_York.
// Auth mirrors Petty Cash exactly: the hub sign-in first, then the
// manager gate (manager-level session, or the time clock manager PIN).
'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');

const TZ = 'America/New_York';
const CARDS = ['7615', '1689'];
const CATEGORIES = ['General', 'Parts', 'Fuel', 'Provisions', 'Dockage', 'Services'];

// The two company card charges found in the December 17, 2026 petty cash
// review: purchases that were paid on the company card ending 7615. They
// seed the log so it opens with real entries, both not yet sent.
const SEED_ENTRIES = [
  { entryDate: '2026-12-12', vendor: 'Budget Ace Hardware', amountCents: 1281, cardLast4: '7615', category: 'General', sent: false },
  { entryDate: '2026-11-18', vendor: 'Ideal Nutrition', amountCents: 5634, cardLast4: '7615', category: 'General', sent: false },
];

// ---------------- helpers ----------------
function fmtMoney(cents) {
  const n = Number(cents) || 0;
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return sign + '$' + (abs / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function toCents(v) {
  const n = Number(v);
  if (v === '' || v === null || v === undefined || isNaN(n) || n < 0) throw new Error('Bad amount');
  return Math.round(n * 100);
}
function todayET() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function validDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }

function createCardLog({ pool, dataFile, requireAuth, pins, gate, sessionLevel }) {
  const router = express.Router();
  let store;

  async function seedPg(p) {
    const { rows } = await p.query("SELECT value FROM cc_meta WHERE key='seeded'");
    if (rows.length) return;
    for (const e of SEED_ENTRIES) {
      await p.query(
        `INSERT INTO cc_entries (entry_date, vendor, amount_cents, card_last4, category, sent)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [e.entryDate, e.vendor, e.amountCents, e.cardLast4, e.category, e.sent]);
    }
    await p.query('INSERT INTO cc_meta (key, value) VALUES ($1,$2)', ['seeded', 'true']);
  }

  async function init() {
    if (pool) {
      await pool.query(`CREATE TABLE IF NOT EXISTS cc_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS cc_entries (
        id SERIAL PRIMARY KEY,
        entry_date TEXT NOT NULL,
        vendor TEXT NOT NULL DEFAULT '',
        amount_cents INTEGER NOT NULL,
        card_last4 TEXT NOT NULL,
        category TEXT DEFAULT 'General',
        sent BOOLEAN NOT NULL DEFAULT false,
        has_receipt INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await pool.query(`ALTER TABLE cc_entries ADD COLUMN IF NOT EXISTS note TEXT NOT NULL DEFAULT ''`);
      await pool.query(`CREATE TABLE IF NOT EXISTS cc_receipts (
        entry_id INTEGER PRIMARY KEY REFERENCES cc_entries(id) ON DELETE CASCADE,
        mime TEXT NOT NULL,
        data BYTEA NOT NULL
      )`);
      await seedPg(pool);
      store = { mode: 'pg', pool };
    } else {
      let data;
      if (fs.existsSync(dataFile)) {
        data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      } else {
        data = {
          nextId: SEED_ENTRIES.length + 1,
          entries: SEED_ENTRIES.map((e, i) => ({
            id: i + 1, ...e,
            hasReceipt: false, receiptMime: null, receiptData: null,
            createdAt: new Date().toISOString(),
          })),
        };
        fs.writeFileSync(dataFile, JSON.stringify(data, null, 1));
      }
      store = { mode: 'file', file: dataFile, data };
    }
  }

  function saveFile() {
    if (store.mode === 'file') fs.writeFileSync(store.file, JSON.stringify(store.data, null, 1));
  }

  function rowToEntry(r, hasBytes) {
    return {
      id: r.id,
      entryDate: r.entry_date !== undefined ? r.entry_date : r.entryDate,
      vendor: r.vendor || '',
      amountCents: Number(r.amount_cents !== undefined ? r.amount_cents : r.amountCents),
      cardLast4: String(r.card_last4 !== undefined ? r.card_last4 : r.cardLast4),
      category: r.category || 'General',
      note: r.note || '',
      sent: !!(r.sent !== undefined ? r.sent : r.sent),
      hasReceipt: !!(r.has_receipt !== undefined ? r.has_receipt : r.hasReceipt),
      hasReceiptBytes: !!hasBytes,
      createdAt: (r.created_at !== undefined ? r.created_at : r.createdAt) instanceof Date
        ? (r.created_at !== undefined ? r.created_at : r.createdAt).toISOString()
        : (r.created_at !== undefined ? r.created_at : r.createdAt),
    };
  }

  async function listEntries() {
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query(
        `SELECT e.*, (r.entry_id IS NOT NULL) AS has_bytes FROM cc_entries e
         LEFT JOIN cc_receipts r ON r.entry_id = e.id
         ORDER BY e.entry_date DESC, e.id DESC`
      );
      return rows.map(r => rowToEntry(r, r.has_bytes));
    }
    return [...store.data.entries]
      .sort((a, b) => (a.entryDate < b.entryDate ? 1 : a.entryDate > b.entryDate ? -1 : b.id - a.id))
      .map(e => rowToEntry(e, !!e.receiptData));
  }

  async function getState() {
    const entries = await listEntries();
    let unsentCents = 0, totalCents = 0;
    const byCard = { '7615': 0, '1689': 0 };
    for (const e of entries) {
      totalCents += e.amountCents;
      if (!e.sent) unsentCents += e.amountCents;
      if (byCard[e.cardLast4] !== undefined) byCard[e.cardLast4] += e.amountCents;
    }
    return { entries, cards: CARDS, categories: CATEGORIES, unsentCents, totalCents, byCard };
  }

  function cleanEntry(body) {
    const card = String(body.cardLast4 || body.card || '');
    if (!CARDS.includes(card)) throw new Error('Unknown card');
    const category = String(body.category || 'General').trim() || 'General';
    return {
      entryDate: validDate(body.entryDate || body.date) ? (body.entryDate || body.date) : todayET(),
      vendor: String(body.vendor || '').trim(),
      amountCents: toCents(body.amount),
      cardLast4: card,
      category: CATEGORIES.includes(category) ? category : 'General',
      note: (body.note === undefined || body.note === null) ? undefined : String(body.note).trim().slice(0, 500),
    };
  }

  async function upsertEntry(body, id) {
    const vals = cleanEntry(body);
    if (!vals.vendor) throw new Error('Vendor is required');
    if (store.mode === 'pg') {
      if (id) {
        if (vals.note === undefined) {
          await store.pool.query(
            `UPDATE cc_entries SET entry_date=$1, vendor=$2, amount_cents=$3, card_last4=$4, category=$5 WHERE id=$6`,
            [vals.entryDate, vals.vendor, vals.amountCents, vals.cardLast4, vals.category, id]);
        } else {
          await store.pool.query(
            `UPDATE cc_entries SET entry_date=$1, vendor=$2, amount_cents=$3, card_last4=$4, category=$5, note=$6 WHERE id=$7`,
            [vals.entryDate, vals.vendor, vals.amountCents, vals.cardLast4, vals.category, vals.note, id]);
        }
        return id;
      }
      const { rows } = await store.pool.query(
        `INSERT INTO cc_entries (entry_date, vendor, amount_cents, card_last4, category, note)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [vals.entryDate, vals.vendor, vals.amountCents, vals.cardLast4, vals.category, vals.note || '']);
      return rows[0].id;
    }
    if (id) {
      const e = store.data.entries.find(x => x.id === id);
      if (e) {
        const patch = { ...vals };
        if (patch.note === undefined) delete patch.note;
        Object.assign(e, patch);
      }
      saveFile();
      return id;
    }
    const nid = store.data.nextId++;
    store.data.entries.push({
      id: nid, ...vals, note: vals.note || '', sent: false, hasReceipt: false,
      receiptMime: null, receiptData: null, createdAt: new Date().toISOString(),
    });
    saveFile();
    return nid;
  }

  async function deleteEntry(id) {
    if (store.mode === 'pg') {
      await store.pool.query('DELETE FROM cc_entries WHERE id=$1', [id]);
    } else {
      store.data.entries = store.data.entries.filter(e => e.id !== id);
      saveFile();
    }
  }

  async function setSent(id, sent) {
    if (store.mode === 'pg') {
      await store.pool.query('UPDATE cc_entries SET sent=$1 WHERE id=$2', [!!sent, id]);
    } else {
      const e = store.data.entries.find(x => x.id === id);
      if (e) e.sent = !!sent;
      saveFile();
    }
  }

  async function markAllSent() {
    if (store.mode === 'pg') {
      const r = await store.pool.query('UPDATE cc_entries SET sent=true WHERE sent=false');
      return r.rowCount;
    }
    let n = 0;
    for (const e of store.data.entries) if (!e.sent) { e.sent = true; n++; }
    saveFile();
    return n;
  }

  async function saveReceipt(id, mime, buffer) {
    if (store.mode === 'pg') {
      await store.pool.query(
        `INSERT INTO cc_receipts (entry_id, mime, data) VALUES ($1,$2,$3)
         ON CONFLICT (entry_id) DO UPDATE SET mime=EXCLUDED.mime, data=EXCLUDED.data`,
        [id, mime, buffer]);
      await store.pool.query('UPDATE cc_entries SET has_receipt=1 WHERE id=$1', [id]);
    } else {
      const e = store.data.entries.find(x => x.id === id);
      if (!e) throw new Error('Entry not found');
      e.hasReceipt = true;
      e.receiptMime = mime; e.receiptData = buffer.toString('base64');
      saveFile();
    }
  }

  async function getReceipt(id) {
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query('SELECT mime, data FROM cc_receipts WHERE entry_id=$1', [id]);
      if (!rows.length) return null;
      return { mime: rows[0].mime, data: rows[0].data };
    }
    const e = store.data.entries.find(x => x.id === id);
    if (!e || !e.receiptData) return null;
    return { mime: e.receiptMime || 'image/jpeg', data: Buffer.from(e.receiptData, 'base64') };
  }

  router.use(requireAuth);

  // ---------------- manager gate (same pattern as Petty Cash) ------------
  // Behind the hub sign-in, the company card log also asks for the time
  // clock's manager PIN before it opens. A manager-level hub sign-in opens
  // it directly; guest-code sign-ins never open it. The unlock lasts 12
  // hours on that device. If the PIN service was not wired in, the gate
  // stays open rather than locking the book.
  const GATE_COOKIE = 'svcardgate';
  function cardUnlocked(req) {
    if (!pins || !gate) return true;
    if (gate.read(req, GATE_COOKIE) === 'cardlog') return true;
    if (sessionLevel && sessionLevel(req) === 'manager') return true;
    return false;
  }
  function unlockPage(error) {
    const err = error ? `<div style="background:#5a1f1f;border:1px solid #a04444;color:#ffd7d7;padding:10px 12px;border-radius:8px;margin-bottom:12px;font-size:14px">${error}</div>` : '';
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Company Card Log, PIN</title><style>body{font-family:-apple-system,system-ui,sans-serif;background:#0d2137;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#12314f;padding:28px;border-radius:14px;width:min(92vw,340px)}h1{font-size:19px;margin:0 0 8px}p{font-size:14px;color:#c8d6e2;margin:0 0 14px;line-height:1.45}input{width:100%;padding:12px;border-radius:8px;border:1px solid #3a5a78;background:#0a1a2c;color:#fff;font-size:16px;box-sizing:border-box}
button{width:100%;margin-top:12px;padding:12px;border:0;border-radius:8px;background:#f5b301;color:#14232f;font-weight:700;font-size:16px}a{color:#c8d6e2}</style></head>
<body><form class="card" method="POST" action="/cardlog/unlock"><h1>Company Card Log</h1>
<p>Enter the manager PIN to open the company card log. It is the same PIN as the time clock manager PIN.</p>
${err}
<input type="password" name="pin" inputmode="numeric" autocomplete="off" placeholder="Manager PIN" required>
<button type="submit">Open company card log</button>
<div style="text-align:center;margin-top:16px;font-size:13.5px"><a href="/">Back to programs</a></div></form></body></html>`;
  }
  router.get('/unlock', async (req, res) => {
    if (cardUnlocked(req)) return res.redirect('/cardlog/');
    if (pins && !(await pins.managerPinSet())) {
      return res.send(unlockPage('No manager PIN is set yet. Create it first in the Time Clock manager page, then come back here.'));
    }
    res.send(unlockPage(req.query.err ? 'That PIN does not match. Please try again.' : ''));
  });
  router.post('/unlock', async (req, res) => {
    if (!pins || !gate) return res.redirect('/cardlog/');
    if (!(await pins.managerPinSet())) return res.redirect('/cardlog/unlock');
    if (!(await pins.verifyManagerPin(req.body.pin))) return res.redirect('/cardlog/unlock?err=1');
    res.setHeader('Set-Cookie', `${GATE_COOKIE}=${gate.make('cardlog', 12)}; Path=/cardlog; HttpOnly; SameSite=Lax; Max-Age=${12 * 3600}`);
    res.redirect('/cardlog/');
  });
  router.post('/lock', (req, res) => {
    res.setHeader('Set-Cookie', `${GATE_COOKIE}=; Path=/cardlog; HttpOnly; SameSite=Lax; Max-Age=0`);
    res.json({ ok: true });
  });
  router.use((req, res, next) => {
    if (req.path === '/unlock' || req.path === '/lock') return next();
    if (cardUnlocked(req)) return next();
    if (req.path.startsWith('/api/') || req.path.startsWith('/receipt/')) {
      return res.status(401).json({ error: 'Company card log is locked. Enter the manager PIN.', pinRequired: true });
    }
    return res.redirect('/cardlog/unlock');
  });

  // ---------------- api ----------------
  router.get('/api/state', async (req, res) => res.json(await getState()));
  router.post('/api/entry', async (req, res) => {
    try {
      const id = await upsertEntry(req.body, req.body.id ? Number(req.body.id) : null);
      res.json({ ok: true, id });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/entry/delete', async (req, res) => {
    await deleteEntry(Number(req.body.id));
    res.json({ ok: true });
  });
  router.post('/api/entry/sent', async (req, res) => {
    try {
      await setSent(Number(req.body.id), req.body.sent);
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/mark-all-sent', async (req, res) => {
    try { res.json({ ok: true, marked: await markAllSent() }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/receipt', async (req, res) => {
    try {
      const id = Number(req.body.id);
      const m = /^data:([^;]+);base64,(.+)$/.exec(String(req.body.dataUrl || ''));
      if (!id || !m) return res.status(400).json({ error: 'Bad receipt upload' });
      await saveReceipt(id, m[1], Buffer.from(m[2], 'base64'));
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.get('/receipt/:id', async (req, res) => {
    const r = await getReceipt(Number(req.params.id));
    if (!r) return res.status(404).send('No receipt photo stored for this entry.');
    res.setHeader('Content-Type', r.mime);
    res.send(r.data);
  });

  // ---------------- app shell ----------------
  router.get('/', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'cardlog', 'index.html')));
  router.use(express.static(path.join(__dirname, '..', 'public', 'cardlog')));

  return { router, ready: init() };
}

module.exports = { createCardLog };
