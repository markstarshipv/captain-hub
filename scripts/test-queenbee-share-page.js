// Page-contract regression test for the Queen Bee share-link control.
//
// The 25-case module harness exercised POST/GET /api/share in file
// mode, but the Dec 23, 2026 boat failure lived in the gap between
// the API and the page: the create handler discarded the POST
// response and relied on a follow-up list load whose errors were
// swallowed ("the control stays quiet"), so a successful mint could
// render nothing and say nothing. This test drives the REAL script
// blocks from public/queenbee/index.html in a vm with a DOM stub,
// against the REAL queenbee module on a local port, including fault
// injection on the follow-up GET.
//
// It also pins the in-place contract Mark needs in the iOS Home
// Screen (standalone) app: no window.open anywhere in the page, no
// <form> (nothing can submit/navigate), share buttons are
// type="button", SHOW reveals the link inline, and COPY falls back
// to revealing the inline link when the clipboard API rejects.
//
// Run: node scripts/test-queenbee-share-page.js   (exit 0 = pass)
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const express = require('express');
const { createQueenBee } = require('../modules/queenbee');

const PAGE = path.join(__dirname, '..', 'public', 'queenbee', 'index.html');
const html = fs.readFileSync(PAGE, 'utf8');
const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);

let failures = 0;
function check(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name);
  if (!cond) failures++;
}

/* ---------- static in-place contract ---------- */
check('page contains no window.open', !/window\.open/.test(html));
check('page contains no <form> (nothing can submit or navigate)',
  !/<form[\s>]/i.test(html));
check('CREATE button is type="button"',
  /<button[^>]*id="shareCreateBtn"[^>]*type="button"/.test(html) ||
  /<button[^>]*type="button"[^>]*id="shareCreateBtn"/.test(html));

/* ---------- local hub with toggleable auth ---------- */
let denyApi = false;
const app = express();
app.use(express.json({ limit: '12mb' }));
const qb = createQueenBee({
  pool: null,
  dataFile: path.join(__dirname, '..', 'data', 'qb-share-page-test.json'),
  requireAuth: (req, res, next) => {
    if (denyApi && req.path.startsWith('/api/')) {
      return res.status(401).json({ error: 'Not signed in' });
    }
    return next();
  },
  reportToken: 'test-token',
  sessionLevel: () => 'manager',
  passwordLevel: () => 'manager',
  disablePushTimer: true,
});
app.use('/queenbee', qb.router);

/* ---------- DOM stub ---------- */
function makeEl(id) {
  const el = {
    id: id || '', value: '', checked: false, textContent: '', innerHTML: '',
    style: {}, dataset: {}, disabled: false, _handlers: {},
    classList: { _s: new Set(),
      add(...c) { c.forEach(x => this._s.add(x)); },
      remove(...c) { c.forEach(x => this._s.delete(x)); },
      toggle(c) { this._s.has(c) ? this._s.delete(c) : this._s.add(c); },
      contains(c) { return this._s.has(c); } },
    addEventListener(t, fn) { (this._handlers[t] = this._handlers[t] || []).push(fn); },
    removeEventListener() {},
    setAttribute(k, v) { this['_attr_' + k] = v; },
    getAttribute(k) { return this['_attr_' + k] ?? null; },
    closest() { return null; },
    querySelector() { return makeEl(); },
    querySelectorAll() { return []; },
    appendChild() {}, focus() {}, click() {},
  };
  return el;
}

function loadPage(base, fetchWrap, clipboard) {
  const byId = {};
  const documentStub = {
    getElementById(id) { return byId[id] || (byId[id] = makeEl(id)); },
    querySelector() { return makeEl(); },
    querySelectorAll() { return []; },
    createElement() { return makeEl(); },
    addEventListener() {},
    body: makeEl('body'), documentElement: makeEl('html'), hidden: false,
  };
  const realFetch = fetch;
  const ctx = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval,
    document: documentStub,
    location: { origin: base, href: base + '/queenbee/', reload() {} },
    navigator: { clipboard: clipboard || { writeText: async () => {} } },
    fetch: (url, opts) => fetchWrap(new URL(url, base).href, opts, realFetch),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    URL, Date, JSON, Math, Promise, Error, Number, String, Array, Object,
    RegExp, parseInt, parseFloat, isFinite, isNaN,
  };
  ctx.window = ctx; ctx.self = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const b of blocks) vm.runInContext(b, ctx);
  return { documentStub, byId };
}
const settle = () => new Promise(r => setTimeout(r, 500));

async function clickCreate(doc, name) {
  doc.getElementById('shareName').value = name;
  const btn = doc.getElementById('shareCreateBtn');
  for (const fn of btn._handlers.click || []) await fn();
}

const server = app.listen(0, async () => {
  const base = 'http://localhost:' + server.address().port;
  try {
    /* A: happy path — mint renders a row with SHOW / COPY / REVOKE */
    {
      const { documentStub } = loadPage(base, (u, o, f) => f(u, o));
      await settle();
      await clickCreate(documentStub, 'Alpha Buddy');
      const list = documentStub.getElementById('shareList');
      check('A: minted row renders', list.innerHTML.includes('Alpha Buddy')
        && list.innerHTML.includes('share-row'));
      check('A: row carries SHOW, COPY, REVOKE buttons',
        list.innerHTML.includes('data-act="show"')
        && list.innerHTML.includes('data-act="copy"')
        && list.innerHTML.includes('data-act="revoke"'));
      check('A: row buttons are type="button"',
        (list.innerHTML.match(/<button/g) || []).length > 0
        && !/<button(?![^>]*type="button")/.test(list.innerHTML));
      check('A: no error message on success',
        documentStub.getElementById('shareInfo').textContent === '');
    }

    /* B: the Dec 23 failure — follow-up GET fails after a good POST.
       The row must STILL appear, rendered from the POST response. */
    {
      let postDone = false;
      const wrap = (u, o, f) => {
        const isPost = u.includes('/api/share') && o && o.method === 'POST';
        const isGet = u.includes('/api/share') && (!o || !o.method);
        if (isPost) { postDone = true; return f(u, o); }
        if (isGet && postDone) return Promise.reject(new Error('network down'));
        return f(u, o);
      };
      const { documentStub } = loadPage(base, wrap);
      await settle();
      await clickCreate(documentStub, 'Bravo Buddy');
      const list = documentStub.getElementById('shareList');
      check('B: row renders from POST response when list reload fails',
        list.innerHTML.includes('Bravo Buddy') && list.innerHTML.includes('COPY'));
      const serverList = await (await fetch(base + '/queenbee/api/share')).json();
      check('B: link really exists server-side',
        serverList.links.some(l => l.name === 'Bravo Buddy'));
    }

    /* C: POST rejected (expired session, 401) — loud, no phantom row */
    {
      denyApi = true;
      const { documentStub } = loadPage(base, (u, o, f) => f(u, o));
      await settle();
      await clickCreate(documentStub, 'Charlie Buddy');
      denyApi = false;
      const info = documentStub.getElementById('shareInfo');
      const list = documentStub.getElementById('shareList');
      check('C: failed mint shows a visible message',
        /Failed:/.test(info.textContent));
      check('C: failed mint renders no row',
        !list.innerHTML.includes('Charlie Buddy'));
    }

    /* D: initial list load fails — the control says so, not silence */
    {
      const wrap = (u, o, f) => {
        if (u.includes('/api/share') && (!o || !o.method)) {
          return Promise.reject(new Error('network down'));
        }
        return f(u, o);
      };
      const { documentStub } = loadPage(base, wrap);
      await settle();
      check('D: failed initial list load is announced',
        /Links unavailable/.test(documentStub.getElementById('shareInfo').textContent));
    }

    /* E: SHOW reveals inline; COPY clipboard failure reveals inline */
    {
      const clip = { writeText: async () => { throw new Error('denied'); } };
      const { documentStub } = loadPage(base, (u, o, f) => f(u, o), clip);
      await settle();
      await clickCreate(documentStub, 'Echo Buddy');
      const listEl = documentStub.getElementById('shareList');
      const links = await (await fetch(base + '/queenbee/api/share')).json();
      const mine = links.links.find(l => l.name === 'Echo Buddy');
      check('E: link minted for click tests', !!mine);
      const urlSpan = makeEl(); urlSpan.classList.add('url');
      const row = makeEl();
      row.getAttribute = k => (k === 'data-id' ? mine.id : null);
      row.querySelector = () => urlSpan;
      const mkBtn = act => {
        const b = makeEl(); b.textContent = act.toUpperCase();
        b.getAttribute = k => (k === 'data-act' ? act : null);
        b.closest = sel => (sel.includes('button') ? b : row);
        return b;
      };
      const fire = async act => {
        for (const fn of listEl._handlers.click || []) {
          await fn({ target: mkBtn(act) });
        }
      };
      await fire('show');
      check('E: SHOW reveals the link inline (no navigation)',
        urlSpan.classList.contains('show'));
      await fire('copy');
      check('E: COPY with clipboard denied falls back to inline reveal',
        urlSpan.classList.contains('show'));
    }
  } catch (e) {
    console.log('FAIL  harness error: ' + (e && e.stack || e));
    failures++;
  } finally {
    server.close();
    console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)');
    process.exit(failures === 0 ? 0 : 1);
  }
});
