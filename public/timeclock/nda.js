'use strict';
const $ = id => document.getElementById(id);

function showMsg(text, ok) {
  const el = $('msg');
  el.textContent = text;
  el.className = 'msg ' + (ok ? 'ok' : 'err');
}
function etToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function longDate(ymd) {
  const p = String(ymd || '').split('-');
  if (p.length !== 3 || !MONTHS[Number(p[1]) - 1]) return '';
  return MONTHS[Number(p[1]) - 1] + ' ' + Number(p[2]) + ', ' + p[0];
}
// The agreement header shows the signing date, and the Receiving Party
// line shows the name as it is typed, so the text being signed always
// matches what goes into the PDF.
function syncAgreement() {
  $('agreeDate').textContent = longDate($('fDate').value) || longDate(etToday());
  const name = $('fName').value.trim();
  $('agreeName').textContent = name || 'Receiving Party name';
}

$('fDate').value = etToday();
$('fDate').addEventListener('change', syncAgreement);
$('fName').addEventListener('input', syncAgreement);
syncAgreement();

$('sendBtn').addEventListener('click', async () => {
  const body = {
    name: $('fName').value,
    signatureName: $('fSignature').value,
    date: $('fDate').value,
    certify: $('fCertify').checked,
  };
  const btn = $('sendBtn');
  btn.disabled = true;
  try {
    const r = await fetch('/timeclock/api/nda', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Something went wrong. Try again.');
    if (data.emailed) {
      showMsg('Sent. Your signed agreement is on its way to Captain Mark. Thank you.', true);
      $('fCertify').checked = false;
    } else {
      showMsg('Your agreement was filled out, but it could not be emailed. Please tell the captain so he can check the mail setup.', false);
    }
  } catch (e) {
    showMsg(e.message, false);
  }
  btn.disabled = false;
});
