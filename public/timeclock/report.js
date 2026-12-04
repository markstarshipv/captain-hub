'use strict';
const TZ = 'America/New_York';
const $ = id => document.getElementById(id);

function etToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function fmtTime(iso) {
  return new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
}
function fmtDay(dateStr) {
  const d = new Date(dateStr + 'T12:00:00');
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' }).format(d);
}
function shiftDate(dateStr, days) {
  const d = new Date(dateStr + 'T12:00:00');
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function run() {
  const from = $('fromDate').value || etToday();
  const to = $('toDate').value || from;
  const r = await fetch('/timeclock/api/report?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to));
  const body = $('reportBody');
  if (!r.ok) { body.innerHTML = '<div class="empty">Could not load the report. Try again.</div>'; return; }
  const rep = await r.json();
  if (!rep.people.length) {
    body.innerHTML = '<div class="empty">No time recorded in this range.</div>';
    return;
  }
  // Pay fields are only present when manager mode is unlocked on this
  // device; without them the report shows hours only.
  const showPay = rep.people.some(p => 'pay' in p);
  const money = n => '$' + n.toFixed(2);
  let html = '';
  for (const p of rep.people) {
    let tot = 'Total: ' + p.totalHours.toFixed(2) + ' hrs';
    if (showPay) {
      tot += ' &middot; ' + (p.pay === null || p.pay === undefined ? 'Pay: -' : 'Pay: ' + money(p.pay));
    }
    html += '<div class="person"><h3>' + esc(p.name) + '<span class="tot">' + tot + '</span></h3>';
    if (showPay) {
      html += '<div class="dayname">' + (p.rate === null || p.rate === undefined ? 'No pay rate set' : 'Rate: ' + money(p.rate) + ' per hour') + '</div>';
    }
    html += '<table><tr><th>Day</th><th>In</th><th>Out</th><th class="hrs">Hours</th></tr>';
    for (const d of p.days) {
      html += '<tr><td>' + fmtDay(d.date) + '</td><td>' + fmtTime(d.clockIn) + '</td><td>' +
        (d.stillClockedIn ? '<span class="open">Still clocked in</span>' : fmtTime(d.clockOut)) +
        '</td><td class="hrs">' + d.hours.toFixed(2) + (d.stillClockedIn ? ' so far' : '') + '</td></tr>';
    }
    html += '</table></div>';
  }
  html += '<div class="grand"><span>Grand total</span><span>' + rep.grandTotalHours.toFixed(2) + ' hrs</span></div>';
  if (showPay && rep.grandTotalPay !== null && rep.grandTotalPay !== undefined) {
    html += '<div class="grand" style="border-top:0;margin-top:4px"><span>Pay total</span><span>' + money(rep.grandTotalPay) + '</span></div>';
  }
  html += '<div class="empty" style="font-size:13px">Shifts still clocked in are counted up to right now and marked as such.</div>';
  body.innerHTML = html;
}

$('presetToday').addEventListener('click', () => {
  $('fromDate').value = etToday();
  $('toDate').value = etToday();
  run();
});
$('presetWeek').addEventListener('click', () => {
  const today = etToday();
  const dow = new Date(today + 'T12:00:00').getDay(); // 0 is Sunday
  $('fromDate').value = shiftDate(today, -dow);
  $('toDate').value = today;
  run();
});
$('runBtn').addEventListener('click', run);

$('fromDate').value = etToday();
$('toDate').value = etToday();
run();
