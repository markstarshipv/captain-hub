// Time Clock module for the Captain Spurling hub.
// Added 2026-12-04 at Mark's direction: crew pick their name from a
// dropdown, clock in and clock out, and a report view totals hours per
// person per day for any date range. Auth is the hub's (the router is
// mounted behind the hub sign-in), Postgres mode uses the hub's shared
// pool (tables prefixed tc_), and with no pool it falls back to its own
// JSON file under data/. Times are stored as ISO timestamps and shown
// in America/New_York.
'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');

const seed = require('../seeds/timeclock.json');
const TZ = 'America/New_York';

function etDateStr(iso) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}
function todayET() { return etDateStr(new Date().toISOString()); }
function validDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }
function hoursBetween(a, b) { return (new Date(b) - new Date(a)) / 3600000; }
function round2(n) { return Math.round(n * 100) / 100; }

function createTimeClock({ pool, dataFile, requireAuth }) {
  const router = express.Router();
  let store;

  async function init() {
    if (pool) {
      await pool.query(`CREATE TABLE IF NOT EXISTS tc_people (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS tc_entries (
        id SERIAL PRIMARY KEY,
        person_id INTEGER NOT NULL REFERENCES tc_people(id),
        person_name TEXT NOT NULL,
        clock_in TIMESTAMPTZ NOT NULL DEFAULT now(),
        clock_out TIMESTAMPTZ
      )`);
      const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM tc_people');
      if (!rows[0].n) {
        for (const name of seed.people) {
          await pool.query('INSERT INTO tc_people (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [name]);
        }
      }
      store = { mode: 'pg', pool };
    } else {
      let data;
      if (fs.existsSync(dataFile)) {
        data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      } else {
        data = {
          nextPersonId: seed.people.length + 1,
          nextEntryId: 1,
          people: seed.people.map((name, i) => ({ id: i + 1, name })),
          entries: [],
        };
        fs.writeFileSync(dataFile, JSON.stringify(data, null, 1));
      }
      store = { mode: 'file', file: dataFile, data };
    }
  }

  function saveFile() {
    if (store.mode === 'file') fs.writeFileSync(store.file, JSON.stringify(store.data, null, 1));
  }

  function rowToPerson(r) { return { id: r.id, name: r.name }; }
  function rowToEntry(r) {
    const ci = r.clock_in !== undefined ? r.clock_in : r.clockIn;
    const co = r.clock_out !== undefined ? r.clock_out : r.clockOut;
    return {
      id: r.id,
      personId: r.person_id !== undefined ? r.person_id : r.personId,
      name: r.person_name !== undefined ? r.person_name : r.name,
      clockIn: ci instanceof Date ? ci.toISOString() : ci,
      clockOut: co ? (co instanceof Date ? co.toISOString() : co) : null,
    };
  }

  async function listPeople() {
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query('SELECT * FROM tc_people ORDER BY name ASC');
      return rows.map(rowToPerson);
    }
    return [...store.data.people].sort((a, b) => a.name.localeCompare(b.name)).map(rowToPerson);
  }

  async function listEntries() {
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query('SELECT * FROM tc_entries ORDER BY clock_in ASC, id ASC');
      return rows.map(rowToEntry);
    }
    return [...store.data.entries]
      .sort((a, b) => (a.clockIn < b.clockIn ? -1 : a.clockIn > b.clockIn ? 1 : a.id - b.id))
      .map(rowToEntry);
  }

  async function findPerson(name) {
    const people = await listPeople();
    return people.find(p => p.name.toLowerCase() === String(name || '').trim().toLowerCase()) || null;
  }

  async function getState() {
    const people = await listPeople();
    const entries = await listEntries();
    const open = entries.filter(e => !e.clockOut)
      .map(e => ({ id: e.id, name: e.name, clockIn: e.clockIn }));
    return { people, open, today: todayET() };
  }

  async function clockIn(name) {
    const person = await findPerson(name);
    if (!person) throw new Error('Pick a name from the list first.');
    const entries = await listEntries();
    if (entries.some(e => e.personId === person.id && !e.clockOut)) {
      throw new Error(person.name + ' is already clocked in.');
    }
    const now = new Date().toISOString();
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query(
        'INSERT INTO tc_entries (person_id, person_name, clock_in) VALUES ($1,$2,$3) RETURNING id',
        [person.id, person.name, now]);
      return { id: rows[0].id, name: person.name, clockIn: now };
    }
    const entry = { id: store.data.nextEntryId++, personId: person.id, name: person.name, clockIn: now, clockOut: null };
    store.data.entries.push(entry);
    saveFile();
    return { id: entry.id, name: entry.name, clockIn: entry.clockIn };
  }

  async function clockOut(name) {
    const person = await findPerson(name);
    if (!person) throw new Error('Pick a name from the list first.');
    const entries = await listEntries();
    const open = entries.find(e => e.personId === person.id && !e.clockOut);
    if (!open) throw new Error(person.name + ' is not clocked in right now.');
    const now = new Date().toISOString();
    if (store.mode === 'pg') {
      await store.pool.query('UPDATE tc_entries SET clock_out=$1 WHERE id=$2', [now, open.id]);
    } else {
      const e = store.data.entries.find(x => x.id === open.id);
      if (e) e.clockOut = now;
      saveFile();
    }
    return { id: open.id, name: person.name, clockIn: open.clockIn, clockOut: now, hours: round2(hoursBetween(open.clockIn, now)) };
  }

  async function addPerson(name) {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Enter a name to add.');
    if (clean.length > 60) throw new Error('That name is too long.');
    if (await findPerson(clean)) throw new Error(clean + ' is already on the list.');
    if (store.mode === 'pg') {
      const { rows } = await store.pool.query('INSERT INTO tc_people (name) VALUES ($1) RETURNING id', [clean]);
      return { id: rows[0].id, name: clean };
    }
    const person = { id: store.data.nextPersonId++, name: clean };
    store.data.people.push(person);
    saveFile();
    return person;
  }

  // Report: per person, per day rows for entries whose clock-in day (ET)
  // falls in [from, to]. Open entries are counted up to now and flagged
  // stillClockedIn so the page can label them clearly.
  async function buildReport(from, to) {
    const f = validDate(from) ? from : todayET();
    const t = validDate(to) ? to : f;
    const nowIso = new Date().toISOString();
    const entries = await listEntries();
    const byPerson = new Map();
    for (const e of entries) {
      const day = etDateStr(e.clockIn);
      if (day < f || day > t) continue;
      const open = !e.clockOut;
      const hours = round2(hoursBetween(e.clockIn, open ? nowIso : e.clockOut));
      if (!byPerson.has(e.name)) byPerson.set(e.name, { name: e.name, days: [], totalHours: 0 });
      const p = byPerson.get(e.name);
      p.days.push({
        date: day, clockIn: e.clockIn, clockOut: e.clockOut,
        hours, stillClockedIn: open,
      });
      p.totalHours = round2(p.totalHours + hours);
    }
    const people = [...byPerson.values()].sort((a, b) => a.name.localeCompare(b.name));
    const grandTotal = round2(people.reduce((s, p) => s + p.totalHours, 0));
    return { from: f, to: t, people, grandTotalHours: grandTotal };
  }

  router.use(requireAuth);

  // ---------------- api ----------------
  router.get('/api/state', async (req, res) => res.json(await getState()));
  router.post('/api/clock-in', async (req, res) => {
    try { res.json({ ok: true, entry: await clockIn(req.body.name) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/clock-out', async (req, res) => {
    try { res.json({ ok: true, entry: await clockOut(req.body.name) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.post('/api/people', async (req, res) => {
    try { res.json({ ok: true, person: await addPerson(req.body.name) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  router.get('/api/report', async (req, res) => res.json(await buildReport(req.query.from, req.query.to)));

  // ---------------- app shell ----------------
  router.get('/report', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'timeclock', 'report.html')));
  router.get('/', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'timeclock', 'index.html')));
  router.use(express.static(path.join(__dirname, '..', 'public', 'timeclock')));

  return { router, ready: init() };
}

module.exports = { createTimeClock };
