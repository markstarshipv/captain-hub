'use strict';
const $ = id => document.getElementById(id);

function showMsg(text, ok) {
  const el = $('msg');
  el.textContent = text;
  el.className = 'msg ' + (ok ? 'ok' : 'err');
}
function picked(name) {
  const el = document.querySelector('input[name="' + name + '"]:checked');
  return el ? el.value : '';
}
function etToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

$('fDate').value = etToday();

$('sendBtn').addEventListener('click', async () => {
  const body = {
    name: $('fName').value,
    businessName: $('fBiz').value,
    classification: picked('cls'),
    llcLetter: $('fLlcLetter').value,
    otherText: $('fOther').value,
    address: $('fAddress').value,
    city: $('fCity').value,
    state: $('fState').value,
    zip: $('fZip').value,
    tinType: picked('tinType'),
    tin: $('fTin').value,
    signatureName: $('fSignature').value,
    date: $('fDate').value,
    certify: $('fCertify').checked,
  };
  const btn = $('sendBtn');
  btn.disabled = true;
  try {
    const r = await fetch('/timeclock/api/w9', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Something went wrong. Try again.');
    if (data.emailed) {
      showMsg('Sent. Your completed W-9 is on its way to Captain Mark. Thank you.', true);
      // Clear the sensitive fields now that the form has been sent.
      $('fTin').value = '';
      $('fCertify').checked = false;
    } else {
      showMsg('Your form was filled out, but it could not be emailed. Please tell the captain so he can check the mail setup.', false);
    }
  } catch (e) {
    showMsg(e.message, false);
  }
  btn.disabled = false;
});
