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
function mondayOf(dateStr) {
  const dow = new Date(dateStr + 'T12:00:00').getDay(); // 0 is Sunday
  return shiftDate(dateStr, -((dow + 6) % 7));
}
// The last completed Monday to Sunday week relative to today.
function prevWeekRange() {
  const thisMon = mondayOf(etToday());
  return { from: shiftDate(thisMon, -7), to: shiftDate(thisMon, -1) };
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
  const hrs = n => (Math.round(n * 100) / 100).toString();
  let html = '<div class="dayname" style="margin-bottom:8px">Showing ' + fmtDay(rep.from) + ' to ' + fmtDay(rep.to) + '</div>';
  for (const p of rep.people) {
    html += '<div class="person"><h3>' + esc(p.name) + '</h3>';
    if (showPay) {
      html += '<div class="dayname">' + (p.rate === null || p.rate === undefined ? 'No pay rate set' : 'Rate: ' + money(p.rate) + ' an hour') + '</div>';
    }
    for (const d of p.days) {
      let line = '<div class="shift"><span>' + fmtDay(d.date) + ': ' + fmtTime(d.clockIn) + ' to ' +
        (d.stillClockedIn ? 'now' : fmtTime(d.clockOut)) + ', ' + hrs(d.hours) + ' hrs' +
        (d.stillClockedIn ? ' so far' : '') + '</span>';
      if (showPay) {
        line += '<span class="amt">' + (d.pay === null || d.pay === undefined ? '-' : money(d.pay)) + '</span>';
      }
      line += '</div>';
      html += line;
    }
    let tot = '<div class="ptotal"><span>Total: ' + hrs(p.totalHours) + ' hrs</span>';
    if (showPay) {
      tot += '<span class="amt">' + (p.pay === null || p.pay === undefined ? '-' : money(p.pay)) + '</span>';
    }
    tot += '</div>';
    html += tot;
    if (showPay) {
      if (p.email) {
        html += '<div class="btnrow"><button class="btn gold procBtn" data-id="' + p.id + '" type="button">Process: email this summary to ' + esc(p.name) + '</button></div>' +
          '<div class="procMsg" data-for="' + p.id + '"></div>';
      } else {
        html += '<div class="dayname">No email on file for ' + esc(p.name) + '. Add it on the Manager page to email the summary.</div>';
      }
    }
    html += '</div>';
  }
  html += '<div class="grand"><span>Grand total</span><span>' + hrs(rep.grandTotalHours) + ' hrs</span></div>';
  if (showPay && rep.grandTotalPay !== null && rep.grandTotalPay !== undefined) {
    html += '<div class="grand" style="border-top:0;margin-top:4px"><span>Pay total</span><span>' + money(rep.grandTotalPay) + '</span></div>';
  }
  html += '<div class="empty" style="font-size:13px">Shifts still clocked in are counted up to right now and marked as such.</div>';
  body.innerHTML = html;
  body.querySelectorAll('.procBtn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const msg = body.querySelector('.procMsg[data-for="' + btn.dataset.id + '"]');
      btn.disabled = true;
      const label = btn.textContent;
      btn.textContent = 'Sending...';
      if (msg) { msg.textContent = ''; msg.className = 'procMsg'; }
      try {
        const r = await fetch('/timeclock/api/manager/payroll-email', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ personId: Number(btn.dataset.id), from: rep.from, to: rep.to }),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || 'The email could not be sent.');
        if (msg) { msg.textContent = 'Sent to ' + j.emailedTo + ', with copies to you and Shahzain.'; msg.className = 'procMsg ok'; }
        btn.textContent = 'Processed';
      } catch (e) {
        if (msg) { msg.textContent = e.message; msg.className = 'procMsg err'; }
        btn.disabled = false;
        btn.textContent = label;
      }
    });
  });
}

$('presetToday').addEventListener('click', () => {
  $('fromDate').value = etToday();
  $('toDate').value = etToday();
  run();
});
$('presetWeek').addEventListener('click', () => {
  const today = etToday();
  $('fromDate').value = mondayOf(today);
  $('toDate').value = today;
  run();
});
$('presetPrevWeek').addEventListener('click', () => {
  const r = prevWeekRange();
  $('fromDate').value = r.from;
  $('toDate').value = r.to;
  run();
});
$('runBtn').addEventListener('click', run);

// Default view: the previous completed week, Monday through Sunday.
const initialRange = prevWeekRange();
$('presetPrevWeek').textContent = 'Previous week (Mon to Sun): ' + fmtDay(initialRange.from) + ' to ' + fmtDay(initialRange.to);
$('fromDate').value = initialRange.from;
$('toDate').value = initialRange.to;
run();
