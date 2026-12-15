'use strict';
const $ = id => document.getElementById(id);
const QUICK = ['Netflix', 'Hulu', 'Peacock', 'Disney+', 'Max', 'Paramount+', 'Apple TV+', 'YouTube TV', 'Amazon Prime Video', 'Spotify'];
let editingId = null;

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function say(id, text, ok) {
  const m = $(id);
  m.textContent = text || '';
  m.className = 'msg ' + (ok === true ? 'ok' : ok === false ? 'err' : '');
}
async function api(path, opts) {
  const r = await fetch(path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Something went wrong. Try again.');
  return j;
}

function render(items) {
  const list = $('list');
  if (!items.length) {
    list.innerHTML = '<div class="empty">No streaming logins saved yet. Add the first one below.</div>';
    return;
  }
  list.innerHTML = items.map(it =>
    '<div class="entry">' +
    '<div class="svc">' + esc(it.service) + '</div>' +
    '<div class="row"><span class="k">Username</span>' + esc(it.username || '-') + '</div>' +
    '<div class="row"><span class="k">Password</span><span class="pw" data-pw="' + esc(it.password) + '">&#8226;&#8226;&#8226;&#8226;&#8226;&#8226;&#8226;&#8226;</span> ' +
    '<button class="btn alt small" data-show="' + it.id + '" type="button">Show</button></div>' +
    (it.notes ? '<div class="row"><span class="k">Notes</span>' + esc(it.notes) + '</div>' : '') +
    '<div class="btnrow"><button class="btn small" data-edit="' + it.id + '" type="button">Edit</button>' +
    '<button class="btn red small" data-del="' + it.id + '" type="button">Delete</button></div>' +
    '</div>').join('');
  list.querySelectorAll('[data-show]').forEach(btn => {
    btn.addEventListener('click', () => {
      const pw = btn.parentElement.querySelector('.pw');
      const showing = btn.textContent === 'Hide';
      pw.textContent = showing ? '••••••••' : pw.dataset.pw;
      btn.textContent = showing ? 'Show' : 'Hide';
    });
  });
  list.querySelectorAll('[data-edit]').forEach(btn => {
    btn.addEventListener('click', () => {
      const it = items.find(x => x.id === Number(btn.dataset.edit));
      if (!it) return;
      editingId = it.id;
      $('fService').value = it.service;
      $('fUser').value = it.username;
      $('fPass').value = it.password;
      $('fNotes').value = it.notes;
      $('formTitle').textContent = 'Edit ' + it.service;
      $('cancelBtn').hidden = false;
      $('fService').focus();
    });
  });
  list.querySelectorAll('[data-del]').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        await api('/timeclock/api/manager/streaming/' + btn.dataset.del, { method: 'DELETE' });
        if (editingId === Number(btn.dataset.del)) resetForm();
        load();
      } catch (e) { say('msg', e.message, false); }
    });
  });
}

function resetForm() {
  editingId = null;
  $('fService').value = '';
  $('fUser').value = '';
  $('fPass').value = '';
  $('fNotes').value = '';
  $('formTitle').textContent = 'Add a service';
  $('cancelBtn').hidden = true;
}

async function load() {
  try {
    const j = await api('/timeclock/api/manager/streaming');
    render(j.items);
  } catch (e) {
    showUnlock();
  }
}

function showUnlock() {
  $('unlockPanel').hidden = false;
  $('mgrPanel').hidden = true;
}
function showPanel() {
  $('unlockPanel').hidden = true;
  $('mgrPanel').hidden = false;
}

async function init() {
  $('chips').innerHTML = QUICK.map(q => '<button class="chip" type="button" data-q="' + esc(q) + '">' + esc(q) + '</button>').join('');
  $('chips').querySelectorAll('[data-q]').forEach(c => {
    c.addEventListener('click', () => { $('fService').value = c.dataset.q; $('fUser').focus(); });
  });
  try {
    const st = await api('/timeclock/api/manager/status');
    if (st.unlocked) { showPanel(); load(); } else { showUnlock(); }
  } catch (e) { showUnlock(); }
}

$('unlockBtn').addEventListener('click', async () => {
  try {
    await api('/timeclock/api/manager/unlock', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: $('unlockPin').value }),
    });
    $('unlockPin').value = '';
    say('unlockMsg', '');
    showPanel();
    load();
  } catch (e) { say('unlockMsg', e.message, false); }
});
$('unlockPin').addEventListener('keydown', e => { if (e.key === 'Enter') $('unlockBtn').click(); });

$('saveBtn').addEventListener('click', async () => {
  const body = {
    service: $('fService').value, username: $('fUser').value,
    password: $('fPass').value, notes: $('fNotes').value,
  };
  try {
    if (editingId) {
      await api('/timeclock/api/manager/streaming/' + editingId, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      say('msg', 'Saved.', true);
    } else {
      await api('/timeclock/api/manager/streaming', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      say('msg', 'Added.', true);
    }
    resetForm();
    load();
  } catch (e) { say('msg', e.message, false); }
});
$('cancelBtn').addEventListener('click', resetForm);
$('lockBtn').addEventListener('click', async () => {
  try { await api('/timeclock/api/manager/lock', { method: 'POST' }); } catch (e) { /* already locked */ }
  resetForm();
  showUnlock();
});

init();
