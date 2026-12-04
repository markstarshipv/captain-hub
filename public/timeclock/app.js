'use strict';
const TZ = 'America/New_York';
const $ = id => document.getElementById(id);

function fmtTime(iso) {
  return new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
}
function fmtDayTime(iso) {
  return new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
}
function showMsg(el, text, ok) {
  el.textContent = text;
  el.className = 'msg ' + (ok ? 'ok' : 'err');
}

let state = null;
async function load() {
  const r = await fetch('/timeclock/api/state');
  if (!r.ok) { showMsg($('msg'), 'Could not load. Try refreshing the page.', false); return; }
  state = await r.json();
  const sel = $('personSel');
  const prev = sel.value;
  sel.innerHTML = '';
  for (const p of state.people) {
    const o = document.createElement('option');
    o.value = p.name; o.textContent = p.name;
    sel.appendChild(o);
  }
  if (prev && state.people.some(p => p.name === prev)) sel.value = prev;
  updatePinHint();
  const now = $('nowOn');
  if (!state.open.length) {
    now.innerHTML = '<span class="empty">Nobody is clocked in right now.</span>';
  } else {
    now.innerHTML = state.open.map(e =>
      '<div><span class="who">' + e.name + '</span> · since ' + fmtDayTime(e.clockIn) + '</div>'
    ).join('');
  }
}

async function post(url, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'Something went wrong. Try again.');
  return data;
}

// Ask the phone for its location once, with a short timeout so the
// button never hangs. Resolves to { lat, lng, acc } or to null when
// location is unavailable or not shared; clocking in or out never
// depends on it.
function getLocation() {
  return new Promise(resolve => {
    if (!navigator.geolocation) { resolve(null); return; }
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    try {
      navigator.geolocation.getCurrentPosition(
        pos => finish({ lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy }),
        () => finish(null),
        { enableHighAccuracy: true, timeout: 5000, maximumAge: 60000 }
      );
    } catch (e) { finish(null); }
    setTimeout(() => finish(null), 6000);
  });
}

function updatePinHint() {
  if (!state) return;
  const p = state.people.find(x => x.name === $('personSel').value);
  $('pinHint').textContent = p && !p.hasPin
    ? 'No PIN set for ' + p.name + ' yet. See the manager to get one set up.'
    : '';
}
$('personSel').addEventListener('change', updatePinHint);

$('clockInBtn').addEventListener('click', async () => {
  const name = $('personSel').value;
  const pin = $('pinInput').value;
  try {
    const location = await getLocation();
    const d = await post('/timeclock/api/clock-in', { name, pin, location });
    showMsg($('msg'), name + ' clocked in at ' + fmtTime(d.entry.clockIn) + '. ' + (d.entry.locationShared ? 'Location recorded.' : 'Location not shared.'), true);
    $('locPop').hidden = false;
  } catch (e) { showMsg($('msg'), e.message, false); }
  $('pinInput').value = '';
  load();
});
$('clockOutBtn').addEventListener('click', async () => {
  const name = $('personSel').value;
  const pin = $('pinInput').value;
  try {
    const location = await getLocation();
    const d = await post('/timeclock/api/clock-out', { name, pin, location });
    showMsg($('msg'), name + ' clocked out at ' + fmtTime(d.entry.clockOut) + '. Hours this shift: ' + d.entry.hours.toFixed(2) + '. ' + (d.entry.locationShared ? 'Location recorded.' : 'Location not shared.'), true);
  } catch (e) { showMsg($('msg'), e.message, false); }
  $('pinInput').value = '';
  load();
});
$('locPopBtn').addEventListener('click', () => { $('locPop').hidden = true; });
$('locPop').addEventListener('click', ev => { if (ev.target === $('locPop')) $('locPop').hidden = true; });
$('addNameBtn').addEventListener('click', async () => {
  const name = $('newName').value.trim();
  try {
    await post('/timeclock/api/people', { name });
    $('newName').value = '';
    showMsg($('addMsg'), name + ' added to the list.', true);
    await load();
    $('personSel').value = name;
  } catch (e) { showMsg($('addMsg'), e.message, false); }
});

load();
