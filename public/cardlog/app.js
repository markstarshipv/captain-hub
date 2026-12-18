'use strict';
const $ = id => document.getElementById(id);
let state = null;
let filter = 'all';
let receiptTargetId = null;

function money(cents) {
  const n = Number(cents) || 0;
  const sign = n < 0 ? '-' : '';
  return sign + '$' + (Math.abs(n) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function todayStr() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
async function api(path, body) {
  const opts = body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {};
  const r = await fetch(path, opts);
  if (r.status === 401) {
    const data = await r.json().catch(() => null);
    if (data && data.pinRequired) { location.href = '/cardlog/unlock'; throw new Error('PIN required'); }
    location.href = '/login'; throw new Error('signed out');
  }
  return r.json();
}
async function load() {
  state = await api('/cardlog/api/state');
  $('tileUnsent').textContent = money(state.unsentCents);
  $('tile7615').textContent = money(state.byCard['7615']);
  $('tile1689').textContent = money(state.byCard['1689']);
  const cat = $('f_category');
  if (!cat.options.length) {
    for (const c of state.categories) {
      const o = document.createElement('option');
      o.value = c; o.textContent = c;
      cat.appendChild(o);
    }
  }
  render();
}
function receiptLine(e) {
  if (!e.hasReceipt) return `<div class="receipt"><button class="editbtn" data-receipt="${e.id}" type="button">Attach receipt photo</button></div>`;
  return `<div class="receipt">Receipt: <a href="/cardlog/receipt/${e.id}" target="_blank" rel="noopener">view photo</a> · <button class="editbtn" data-receipt="${e.id}" type="button">Replace</button></div>`;
}
function render() {
  const wrap = $('list');
  const rows = state.entries.filter(e =>
    filter === 'all' || (filter === 'unsent' ? !e.sent : e.sent));
  wrap.innerHTML = '';
  if (!rows.length) { wrap.innerHTML = '<div class="empty">Nothing in this view.</div>'; return; }
  for (const e of rows) {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <div class="top">
        <span class="desc">${escapeHtml(e.vendor || '(no vendor)')}</span>
        <span class="amt">${money(e.amountCents)}</span>
      </div>
      <div class="meta">${escapeHtml(e.entryDate)} · ${escapeHtml(e.category || 'General')}</div>
      ${e.note ? `<div class="note">${escapeHtml(e.note)}</div>` : ''}
      ${receiptLine(e)}
      <div class="row">
        <span class="chip cardchip">Card ${escapeHtml(e.cardLast4)}</span>
        <span class="chip ${e.sent ? 'sent' : 'unsent'}">${e.sent ? 'Sent' : 'Not yet sent'}</span>
        <button class="editbtn" data-edit="${e.id}" type="button">Edit</button>
        <button class="editbtn" data-toggle="${e.id}" type="button">${e.sent ? 'Mark not sent' : 'Mark sent'}</button>
      </div>`;
    card.querySelectorAll('[data-receipt]').forEach(b => {
      b.onclick = () => { receiptTargetId = Number(b.dataset.receipt); $('receiptFile').click(); };
    });
    card.querySelector('[data-edit]').onclick = () => openDlg(e);
    card.querySelector('[data-toggle]').onclick = async () => {
      await api('/cardlog/api/entry/sent', { id: e.id, sent: !e.sent });
      await load();
    };
    wrap.appendChild(card);
  }
}
$('filters').addEventListener('click', ev => {
  if (ev.target.tagName !== 'BUTTON') return;
  filter = ev.target.dataset.f;
  document.querySelectorAll('#filters button').forEach(b => b.classList.toggle('on', b === ev.target));
  render();
});
function openDlg(e) {
  $('dlgTitle').textContent = e ? 'Edit purchase' : 'Add purchase';
  $('f_id').value = e ? e.id : '';
  $('f_date').value = e ? e.entryDate : todayStr();
  $('f_vendor').value = e ? e.vendor : '';
  $('f_amount').value = e ? (e.amountCents / 100).toFixed(2) : '';
  $('f_card').value = e ? e.cardLast4 : '7615';
  $('f_category').value = e ? e.category : 'General';
  $('f_note').value = e ? (e.note || '') : '';
  $('deleteBtn').style.display = e ? '' : 'none';
  $('entryDlg').showModal();
}
$('addBtn').onclick = () => openDlg(null);
$('cancelBtn').onclick = () => $('entryDlg').close();
$('entryForm').addEventListener('submit', async ev => {
  ev.preventDefault();
  const body = {
    entryDate: $('f_date').value,
    vendor: $('f_vendor').value.trim(),
    amount: $('f_amount').value,
    cardLast4: $('f_card').value,
    category: $('f_category').value,
    note: $('f_note').value.trim(),
  };
  const id = $('f_id').value;
  if (id) body.id = Number(id);
  const r = await api('/cardlog/api/entry', body);
  if (!r.ok) { alert(r.error || 'Could not save'); return; }
  $('entryDlg').close();
  await load();
});
$('deleteBtn').onclick = async () => {
  const id = Number($('f_id').value);
  if (id && confirm('Delete this entry?')) {
    await api('/cardlog/api/entry/delete', { id });
    $('entryDlg').close();
    await load();
  }
};
$('batchBtn').onclick = async () => {
  const n = state.entries.filter(e => !e.sent).length;
  if (!n) { alert('Nothing is waiting to be sent.'); return; }
  if (!confirm(`Mark all ${n} unsent ${n === 1 ? 'entry' : 'entries'} as sent in a batch?`)) return;
  await api('/cardlog/api/mark-all-sent', {});
  await load();
};
$('lockLink').onclick = async ev => {
  ev.preventDefault();
  await api('/cardlog/lock', {});
  location.href = '/cardlog/unlock';
};
// ---- receipt upload (same flow as Petty Cash) ----
$('receiptFile').addEventListener('change', async () => {
  const file = $('receiptFile').files[0];
  $('receiptFile').value = '';
  if (!file || !receiptTargetId) return;
  const dataUrl = await new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = reject;
    r.readAsDataURL(file);
  });
  await api('/cardlog/api/receipt', { id: receiptTargetId, dataUrl });
  receiptTargetId = null;
  await load();
});
load();
