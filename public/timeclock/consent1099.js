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
// The recipient name in the form follows the name as it is typed, and
// the date picked below is the signing date that goes in the
// signature block.
function syncForm() {
  const name = $('fName').value.trim();
  $('agreeName').textContent = name || 'Your name';
}

$('fDate').value = etToday();
$('fName').addEventListener('input', syncForm);
syncForm();

$('sendBtn').addEventListener('click', async () => {
  const body = {
    name: $('fName').value,
    consent: $('fConsent').checked,
    signatureName: $('fSignature').value,
    date: $('fDate').value,
  };
  const btn = $('sendBtn');
  btn.disabled = true;
  try {
    const r = await fetch('/timeclock/api/consent1099', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Something went wrong. Try again.');
    if (data.emailed) {
      showMsg('Sent. Your signed consent form is on its way to Captain Mark. Thank you.', true);
      $('fConsent').checked = false;
    } else {
      showMsg('Your consent form was filled out, but it could not be emailed. Please tell the captain so he can check the mail setup.', false);
    }
  } catch (e) {
    showMsg(e.message, false);
  }
  btn.disabled = false;
});
