'use strict';
const TZ = 'America/New_York';
const $ = id => document.getElementById(id);

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function fmtDayTime(iso) {
  return new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
}
function showMsg(el, text, ok) {
  el.textContent = text;
  el.className = 'msg ' + (ok ? 'ok' : 'err');
}

async function call(url, method, body) {
  const opts = { method };
  if (body !== undefined) {
    opts.headers = { 'Content-Type': 'application/json' };
    opts.body = JSON.stringify(body);
  }
  const r = await fetch(url, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(data.error || 'Something went wrong. Try again.');
    err.status = r.status;
    throw err;
  }
  return data;
}

// If the manager session has lapsed, fall back to the unlock view.
function guard(e) {
  if (e && e.status === 401) { showGate(false); return true; }
  return false;
}

let people = [];

function showGate(pinSet) {
  $('mgrPanel').hidden = true;
  $('gatePanel').hidden = false;
  $('setupBox').hidden = pinSet;
  $('unlockBox').hidden = !pinSet;
}
function showManager() {
  $('gatePanel').hidden = true;
  $('mgrPanel').hidden = false;
  loadAll();
}

async function init() {
  try {
    const st = await call('/timeclock/api/manager/status', 'GET');
    if (st.unlocked) showManager();
    else showGate(st.pinSet);
  } catch (e) {
    showMsg($('gateMsg'), 'Could not load. Try refreshing the page.', false);
  }
}

$('setupBtn').addEventListener('click', async () => {
  try {
    await call('/timeclock/api/manager/setup', 'POST', { pin: $('setupPin').value, pinConfirm: $('setupPin2').value });
    $('setupPin').value = ''; $('setupPin2').value = '';
    showMsg($('gateMsg'), '', true);
    showManager();
  } catch (e) { showMsg($('gateMsg'), e.message, false); }
});
$('unlockBtn').addEventListener('click', async () => {
  try {
    await call('/timeclock/api/manager/unlock', 'POST', { pin: $('unlockPin').value });
    $('unlockPin').value = '';
    showMsg($('gateMsg'), '', true);
    showManager();
  } catch (e) { showMsg($('gateMsg'), e.message, false); }
});
$('lockBtn').addEventListener('click', async () => {
  try { await call('/timeclock/api/manager/lock', 'POST', {}); } catch (e) { /* locking is best effort */ }
  showGate(true);
});

async function loadAll() {
  await loadPeople();
  await loadEntries();
}

async function loadPeople() {
  try {
    const d = await call('/timeclock/api/manager/people', 'GET');
    people = d.people;
    renderPeople();
    const sel = $('manPerson');
    const prev = sel.value;
    sel.innerHTML = '';
    for (const p of people) {
      const o = document.createElement('option');
      o.value = p.id; o.textContent = p.name;
      sel.appendChild(o);
    }
    if (prev && people.some(p => String(p.id) === prev)) sel.value = prev;
  } catch (e) { if (!guard(e)) showMsg($('peopleMsg'), e.message, false); }
}

function renderPeople() {
  const box = $('peopleList');
  if (!people.length) { box.innerHTML = '<div class="note">Nobody is on the list yet.</div>'; return; }
  box.innerHTML = people.map(p => {
    const st = 'PIN: ' + (p.hasPin ? 'set' : 'not set') +
      ' &middot; Rate: ' + (p.payRate === null || p.payRate === undefined ? 'none' : '$' + Number(p.payRate).toFixed(2) + ' per hour') +
      ' &middot; Email: ' + (p.email ? esc(p.email) : 'not on file') +
      ' &middot; W-9: ' + (p.w9Year ? 'on file, ' + p.w9Year : 'not on file') +
      ' &middot; NDA: ' + (p.ndaYear ? 'on file, ' + p.ndaYear : 'not on file') +
      ' &middot; 1099 consent: ' + (p.consent1099Year ? 'on file, ' + p.consent1099Year : 'not on file');
    return '<div class="person" data-id="' + p.id + '">' +
      '<div class="nm">' + esc(p.name) + '</div>' +
      '<div class="st">' + st + '</div>' +
      '<div class="setrow"><div class="fld"><label>Crew PIN (4 digits)</label>' +
      '<input type="password" class="pinIn" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" placeholder="New PIN"></div>' +
      '<button class="btn small pinBtn" type="button">Set PIN</button></div>' +
      '<div class="setrow"><div class="fld"><label>Pay rate, dollars per hour</label>' +
      '<input type="text" class="rateIn" inputmode="decimal" autocomplete="off" placeholder="Blank for none" value="' + (p.payRate === null || p.payRate === undefined ? '' : esc(p.payRate)) + '"></div>' +
      '<button class="btn small rateBtn" type="button">Save rate</button></div>' +
      '<div class="setrow"><div class="fld"><label>Email address (payroll summaries go here)</label>' +
      '<input type="text" class="emailIn" inputmode="email" autocomplete="off" placeholder="name@example.com" value="' + (p.email ? esc(p.email) : '') + '"></div>' +
      '<button class="btn small emailBtn" type="button">Save email</button></div>' +
      '<div class="setrow"><div class="fld"><label>W-9 year received (blank clears it)</label>' +
      '<input type="text" class="w9In" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" placeholder="Year, for example 2026" value="' + (p.w9Year ? esc(p.w9Year) : '') + '"></div>' +
      '<button class="btn small w9Btn" type="button">Save W-9</button></div>' +
      '<div class="setrow"><div class="fld"><label>NDA year received (blank clears it)</label>' +
      '<input type="text" class="ndaIn" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" placeholder="Year, for example 2026" value="' + (p.ndaYear ? esc(p.ndaYear) : '') + '"></div>' +
      '<button class="btn small ndaBtn" type="button">Save NDA</button></div>' +
      '<div class="setrow"><div class="fld"><label>1099 consent year received (blank clears it)</label>' +
      '<input type="text" class="c1099In" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" placeholder="Year, for example 2026" value="' + (p.consent1099Year ? esc(p.consent1099Year) : '') + '"></div>' +
      '<button class="btn small c1099Btn" type="button">Save 1099 consent</button></div>' +
      '</div>';
  }).join('');
  box.querySelectorAll('.person').forEach(row => {
    const id = row.getAttribute('data-id');
    row.querySelector('.pinBtn').addEventListener('click', async () => {
      try {
        await call('/timeclock/api/manager/people/' + id + '/pin', 'POST', { pin: row.querySelector('.pinIn').value });
        showMsg($('peopleMsg'), 'PIN saved.', true);
        loadPeople();
      } catch (e) { if (!guard(e)) showMsg($('peopleMsg'), e.message, false); }
    });
    row.querySelector('.rateBtn').addEventListener('click', async () => {
      try {
        await call('/timeclock/api/manager/people/' + id + '/rate', 'POST', { rate: row.querySelector('.rateIn').value });
        showMsg($('peopleMsg'), 'Pay rate saved.', true);
        loadPeople();
      } catch (e) { if (!guard(e)) showMsg($('peopleMsg'), e.message, false); }
    });
    row.querySelector('.emailBtn').addEventListener('click', async () => {
      try {
        await call('/timeclock/api/manager/people/' + id + '/email', 'POST', { email: row.querySelector('.emailIn').value });
        showMsg($('peopleMsg'), 'Email saved.', true);
        loadPeople();
      } catch (e) { if (!guard(e)) showMsg($('peopleMsg'), e.message, false); }
    });
    row.querySelector('.w9Btn').addEventListener('click', async () => {
      try {
        const d = await call('/timeclock/api/manager/people/' + id + '/w9', 'POST', { year: row.querySelector('.w9In').value });
        showMsg($('peopleMsg'), d.person.w9Year ? 'W-9 marker saved for ' + d.person.w9Year + '.' : 'W-9 marker cleared.', true);
        loadPeople();
      } catch (e) { if (!guard(e)) showMsg($('peopleMsg'), e.message, false); }
    });
    row.querySelector('.ndaBtn').addEventListener('click', async () => {
      try {
        const d = await call('/timeclock/api/manager/people/' + id + '/nda', 'POST', { year: row.querySelector('.ndaIn').value });
        showMsg($('peopleMsg'), d.person.ndaYear ? 'NDA marker saved for ' + d.person.ndaYear + '.' : 'NDA marker cleared.', true);
        loadPeople();
      } catch (e) { if (!guard(e)) showMsg($('peopleMsg'), e.message, false); }
    });
    row.querySelector('.c1099Btn').addEventListener('click', async () => {
      try {
        const d = await call('/timeclock/api/manager/people/' + id + '/consent1099', 'POST', { year: row.querySelector('.c1099In').value });
        showMsg($('peopleMsg'), d.person.consent1099Year ? '1099 consent marker saved for ' + d.person.consent1099Year + '.' : '1099 consent marker cleared.', true);
        loadPeople();
      } catch (e) { if (!guard(e)) showMsg($('peopleMsg'), e.message, false); }
    });
  });
}

$('addPersonBtn').addEventListener('click', async () => {
  const name = $('newName').value.trim();
  try {
    await call('/timeclock/api/manager/people', 'POST', { name });
    $('newName').value = '';
    showMsg($('peopleMsg'), name + ' added to the list.', true);
    loadPeople();
  } catch (e) { if (!guard(e)) showMsg($('peopleMsg'), e.message, false); }
});

function locHtml(label, loc) {
  if (!loc || !loc.shared) return '<div class="loc">' + label + ': location not shared</div>';
  const where = loc.inside === false
    ? ' &middot; <span class="locout">outside the marina area</span>'
    : (loc.inside === true ? ' &middot; <span class="locin">inside the marina area</span>' : '');
  const acc = loc.acc !== null && loc.acc !== undefined ? ' &middot; within about ' + Math.round(loc.acc) + ' m' : '';
  return '<div class="loc">' + label + ': <a href="' + esc(loc.mapsUrl) + '" target="_blank" rel="noopener">View on map</a>' + where + acc + '</div>';
}

$('manAddBtn').addEventListener('click', async () => {
  try {
    await call('/timeclock/api/manager/entries', 'POST', {
      personId: Number($('manPerson').value),
      clockIn: $('manIn').value,
      clockOut: $('manOut').value,
    });
    $('manIn').value = ''; $('manOut').value = '';
    showMsg($('manMsg'), 'Shift added.', true);
    loadEntries();
  } catch (e) { if (!guard(e)) showMsg($('manMsg'), e.message, false); }
});

async function loadEntries() {
  try {
    const d = await call('/timeclock/api/manager/entries', 'GET');
    const box = $('entriesList');
    if (!d.entries.length) { box.innerHTML = '<div class="note">No entries yet.</div>'; return; }
    box.innerHTML = d.entries.map(e =>
      '<div class="entry" data-id="' + e.id + '">' +
      '<span class="who">' + esc(e.name) + '</span><br>' +
      'In: ' + fmtDayTime(e.clockIn) + '<br>' +
      (e.stillClockedIn
        ? 'Out: <span class="open">Still clocked in</span>'
        : 'Out: ' + fmtDayTime(e.clockOut) + ' &middot; ' + e.hours.toFixed(2) + ' hrs') +
      (e.outsideFence ? '<div class="locflag">Flag: a clock in or clock out location was outside the marina area.</div>' : '') +
      locHtml('Clock in location', e.inLoc) +
      locHtml('Clock out location', e.outLoc) +
      '<div class="btnrow">' +
      '<button class="btn small editBtn" type="button">Edit</button>' +
      '<button class="btn small red delBtn" type="button">Delete</button>' +
      '</div>' +
      '<div class="editbox" hidden>' +
      '<div class="grid2">' +
      '<div class="fld"><label>Clock in (Eastern)</label><input type="datetime-local" class="inIn" value="' + esc(e.clockInEt) + '"></div>' +
      '<div class="fld"><label>Clock out (Eastern)</label><input type="datetime-local" class="outIn" value="' + esc(e.clockOutEt) + '"></div>' +
      '</div>' +
      '<div class="btnrow"><button class="btn small gold saveBtn" type="button">Save changes</button>' +
      '<button class="btn small alt cancelBtn" type="button">Cancel</button></div>' +
      '</div>' +
      '</div>'
    ).join('');
    box.querySelectorAll('.entry').forEach(row => {
      const id = row.getAttribute('data-id');
      const editbox = row.querySelector('.editbox');
      row.querySelector('.editBtn').addEventListener('click', () => { editbox.hidden = !editbox.hidden; });
      row.querySelector('.cancelBtn').addEventListener('click', () => { editbox.hidden = true; });
      row.querySelector('.saveBtn').addEventListener('click', async () => {
        try {
          await call('/timeclock/api/manager/entries/' + id, 'PUT', {
            clockIn: row.querySelector('.inIn').value,
            clockOut: row.querySelector('.outIn').value,
          });
          showMsg($('entriesMsg'), 'Entry saved.', true);
          loadEntries();
        } catch (e) { if (!guard(e)) showMsg($('entriesMsg'), e.message, false); }
      });
      row.querySelector('.delBtn').addEventListener('click', async () => {
        if (!window.confirm('Delete this entry? This cannot be undone.')) return;
        try {
          await call('/timeclock/api/manager/entries/' + id, 'DELETE');
          showMsg($('entriesMsg'), 'Entry deleted.', true);
          loadEntries();
        } catch (e) { if (!guard(e)) showMsg($('entriesMsg'), e.message, false); }
      });
    });
  } catch (e) { if (!guard(e)) showMsg($('entriesMsg'), e.message, false); }
}

init();
