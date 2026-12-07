'use strict';
const $ = id => document.getElementById(id);
let items = [], activeCat = null, needsAttention = false;

function fmt(n) {
  if (n === null || n === undefined || n === '') return '';
  const v = Number(n);
  return Number.isInteger(v) ? String(v) : String(v);
}
function chipText(s) {
  return { top_up: 'Top up', under_min: 'Above minimum', stocked: 'Stocked', not_counted: 'Not counted' }[s] || s;
}
async function api(path, body) {
  const opts = body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {};
  const r = await fetch(path, opts);
  if (r.status === 401) { location.href = '/login'; throw new Error('signed out'); }
  const data = await r.json().catch(() => ({}));
  if (r.status === 403 && data.pinRequired) {
    showPinNeeded();
    throw new Error(data.error || 'PIN required');
  }
  return data;
}

// ---- employee PIN bar: entering data asks for a PIN so every entry
// carries the name of the person who made it ----
let pinState = { unlocked: false, person: null, people: [] };
function showPinNeeded() {
  const bar = $('pinBar');
  if (bar) { bar.scrollIntoView({ behavior: 'smooth', block: 'center' }); bar.style.borderColor = '#f5b301'; }
  alert('Enter your employee PIN at the top of the page first, so the entry carries your name.');
}
function renderPinBar() {
  const bar = $('pinBar');
  if (!bar) return;
  bar.style.borderColor = 'rgba(255,255,255,.25)';
  bar.innerHTML = '';
  if (pinState.unlocked && pinState.person) {
    const span = document.createElement('span');
    span.innerHTML = 'Counting as: <strong></strong>. Your entries carry your name.';
    span.querySelector('strong').textContent = pinState.person.name;
    const btn = document.createElement('button');
    btn.type = 'button'; btn.textContent = 'Lock';
    btn.style.cssText = 'margin-left:12px;padding:6px 14px;border:1px solid rgba(255,255,255,.4);border-radius:8px;background:transparent;color:#fff;font-size:13px';
    btn.onclick = async () => { await fetch('/inventory/api/pin/lock', { method: 'POST' }); await loadPin(); };
    bar.appendChild(span); bar.appendChild(btn);
    return;
  }
  const label = document.createElement('span');
  label.textContent = 'To enter counts, pick your name and enter your PIN: ';
  const sel = document.createElement('select');
  sel.id = 'pinPerson';
  sel.style.cssText = 'padding:8px;border-radius:8px;font-size:14px;margin:4px 6px 4px 0';
  for (const p of pinState.people) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.pinSet ? p.name : p.name + ' (no PIN set yet)';
    o.disabled = !p.pinSet;
    sel.appendChild(o);
  }
  if (!pinState.people.length) {
    const o = document.createElement('option');
    o.textContent = 'No employees yet';
    sel.appendChild(o);
  }
  const mo = document.createElement('option');
  mo.value = 'manager';
  mo.textContent = pinState.managerPinSet ? 'Manager' : 'Manager (no PIN set yet)';
  mo.disabled = !pinState.managerPinSet;
  sel.appendChild(mo);
  const input = document.createElement('input');
  input.id = 'pinInput'; input.type = 'password'; input.inputMode = 'numeric'; input.placeholder = 'PIN'; input.autocomplete = 'off';
  input.style.cssText = 'padding:8px;border-radius:8px;font-size:14px;width:90px;margin:4px 6px 4px 0';
  const btn = document.createElement('button');
  btn.type = 'button'; btn.textContent = 'Unlock';
  btn.style.cssText = 'padding:8px 16px;border:0;border-radius:8px;background:#f5b301;color:#14232f;font-weight:700;font-size:14px';
  btn.onclick = async () => {
    const r = await fetch('/inventory/api/pin/unlock', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ personId: sel.value === 'manager' ? 'manager' : Number(sel.value), pin: input.value }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) { alert(data.error || 'That PIN did not work.'); return; }
    input.value = '';
    await loadPin();
  };
  input.onkeydown = (e) => { if (e.key === 'Enter') btn.click(); };
  bar.appendChild(label); bar.appendChild(sel); bar.appendChild(input); bar.appendChild(btn);
}
async function loadPin() {
  try {
    const r = await fetch('/inventory/api/pin/status');
    if (r.ok) pinState = await r.json();
  } catch (e) { /* stay locked */ }
  renderPinBar();
}
async function load() {
  const data = await api('/inventory/api/items');
  items = data.items;
  $('tileCounted').textContent = data.counted + ' of ' + data.total;
  $('tileToOrder').textContent = data.toOrder;
  $('tileHeld').textContent = items.filter(i => i.status === 'under_min').length;
  const carriedN = items.filter(i => i.carried).length;
  const cl = $('carriedLine');
  if (carriedN) { cl.style.display = ''; cl.textContent = carriedN + ' items still showing the last count, tap a value to confirm or adjust it.'; }
  else cl.style.display = 'none';
  renderPills(); renderCards();
}
function categories() {
  const out = [];
  for (const it of items) if (!out.includes(it.category)) out.push(it.category);
  return out;
}
function renderPills() {
  const pills = $('pills');
  pills.innerHTML = '';
  const mk = (label, cat, count) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'pill' + (activeCat === cat ? ' on' : '');
    b.innerHTML = label + '<span class="c">' + count + '</span>';
    b.onclick = () => { activeCat = (activeCat === cat) ? null : cat; renderPills(); renderCards(); window.scrollTo(0, 0); };
    pills.appendChild(b);
  };
  mk('All', null, items.length);
  for (const c of categories()) mk(c, c, items.filter(i => i.category === c).length);
  const attn = items.filter(i => i.status === 'top_up' || i.status === 'under_min').length;
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'pill' + (needsAttention ? ' on' : '');
  b.innerHTML = 'Needs attention<span class="c">' + attn + '</span>';
  b.onclick = () => { needsAttention = !needsAttention; renderPills(); renderCards(); };
  pills.appendChild(b);
  const banner = $('catBanner');
  if (activeCat) { banner.classList.add('show'); $('catBannerText').textContent = 'Showing only: ' + activeCat; }
  else banner.classList.remove('show');
}
function visibleItems() {
  const q = $('search').value.trim().toLowerCase();
  return items.filter(it => {
    if (activeCat && it.category !== activeCat) return false;
    if (needsAttention && it.status !== 'top_up' && it.status !== 'under_min') return false;
    if (q && !it.name.toLowerCase().includes(q)) return false;
    return true;
  });
}
function renderCards() {
  const wrap = $('cards');
  wrap.innerHTML = '';
  const list = visibleItems();
  if (!list.length) { wrap.innerHTML = '<div class="empty">No items match.</div>'; return; }
  let lastCat = null;
  for (const it of list) {
    if (!activeCat && it.category !== lastCat) {
      lastCat = it.category;
      const h = document.createElement('h3');
      h.textContent = lastCat; h.style.cssText = 'margin:16px 0 8px;color:#0d2137;font-size:16px';
      wrap.appendChild(h);
    }
    const card = document.createElement('div');
    card.className = 'card' + (it.carried ? ' carried' : '');
    const note = it.notes ? `<div class="note">${escapeHtml(it.notes)}</div>` : '';
    const countedAt = it.lastCountedAt ? new Date(it.lastCountedAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
    card.innerHTML = `
      <div class="nm">${escapeHtml(it.name)}</div>
      <div class="meta">Par ${fmt(it.parQty)} ${escapeHtml(it.unit)} · ${escapeHtml(it.vendor)}${it.minOrderQty !== null && it.minOrderQty !== undefined ? ' · Min ' + fmt(it.minOrderQty) : ''}${it.reorderText ? ' · ' + escapeHtml(it.reorderText) : ''}</div>
      ${note}
      <div class="row">
        <span class="chip ${it.status}">${chipText(it.status)}</span>
        ${it.status === 'under_min' ? `<span class="meta">Have ${fmt(it.currentCount)}, min ${fmt(it.minOrderQty)}</span>` : ''}
        ${countedAt ? `<span class="meta">${countedAt}${it.lastCountBy ? ' · by ' + escapeHtml(it.lastCountBy) : ''}</span>` : ''}
        ${it.carried ? '<span class="carriedtag">Carried</span>' : ''}
        <button class="editbtn" type="button">Edit</button>
        <div class="stepper">
          <button type="button" data-d="-0.25">−</button>
          <input type="number" step="0.25" min="0" inputmode="decimal" ${it.carried ? 'class="carried" ' : ''}value="${it.currentCount === null ? '' : fmt(it.currentCount)}" placeholder="0">
          <button type="button" data-d="0.25">+</button>
        </div>
      </div>`;
    const input = card.querySelector('input');
    const save = async () => {
      const v = input.value === '' ? null : Number(input.value);
      await api('/inventory/api/count', { id: it.id, count: v });
      await load();
    };
    card.querySelectorAll('.stepper button').forEach(btn => {
      btn.onclick = async () => {
        const cur = input.value === '' ? 0 : Number(input.value);
        const nv = Math.max(0, Math.round((cur + Number(btn.dataset.d)) * 100) / 100);
        input.value = fmt(nv);
        await save();
      };
    });
    input.onchange = save;
    card.querySelector('.editbtn').onclick = () => openEditor(it);
    wrap.appendChild(card);
  }
}
function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// ---- tabs ----
function showTab(report) {
  $('tabCount').classList.toggle('on', !report);
  $('tabReport').classList.toggle('on', report);
  $('viewCount').style.display = report ? 'none' : '';
  $('viewReport').style.display = report ? '' : 'none';
  if (report) { renderReport(); window.scrollTo(0, 0); }
}
$('tabCount').onclick = () => showTab(false);
$('tabReport').onclick = () => showTab(true);
$('tileOrder').onclick = () => showTab(true);
$('showAll').onclick = () => { activeCat = null; renderPills(); renderCards(); };
$('search').oninput = renderCards;
$('newCountBtn').onclick = async () => {
  if (confirm('Start a new count? Last counts carry forward, you only need to enter adjustments.')) { await api('/inventory/api/newcount', {}); await load(); }
};
// ---- order report ----
let lastReport = null;
async function renderReport() {
  const report = await api('/inventory/api/report');
  lastReport = report;
  renderCartStatus();
  const heldN = items.filter(i => i.status === 'under_min').length;
  $('reportSummary').innerHTML = `<p><strong>${report.toOrder} items to order</strong>.${heldN ? ` ${heldN} held above their minimum.` : ''} Counted ${report.counted} of ${report.total} items.</p>`;
  const body = $('reportBody');
  body.innerHTML = '';
  const vendors = Object.keys(report.byVendor);
  if (!vendors.length) { body.innerHTML = '<div class="empty">Nothing to order. Everything counted is at or above par.</div>'; return; }
  for (const v of vendors) {
    const div = document.createElement('div');
    div.className = 'vendor';
    let lines = `<h3>${escapeHtml(v)}</h3>`;
    for (const l of report.byVendor[v]) {
      lines += `<div class="oline"><span class="flag ${l.flag.replace(' ', '')}">${l.flag.toUpperCase()}</span> <strong>${escapeHtml(l.name)}</strong>: order ${fmt(l.order)} ${escapeHtml(l.unit)} (have ${fmt(l.have)} of par ${fmt(l.par)})${l.notes ? `<div class="meta" style="color:#7a5b00">${escapeHtml(l.notes)}</div>` : ''}</div>`;
    }
    lines += `<div class="btnrow"><button class="btn alt" data-copy="${escapeHtml(v)}" type="button">Copy ${escapeHtml(v)} list</button><button class="btn" data-restock="${escapeHtml(v)}" type="button">Received: restock ${escapeHtml(v)}</button></div>`;
    div.innerHTML = lines;
    body.appendChild(div);
  }
  body.querySelectorAll('[data-copy]').forEach(b => b.onclick = () => copyText(vendorText(b.dataset.copy)));
  body.querySelectorAll('[data-restock]').forEach(b => b.onclick = async () => {
    if (confirm('Mark everything ordered from ' + b.dataset.restock + ' as received and restocked to par?')) {
      await api('/inventory/api/restock', { vendor: b.dataset.restock });
      await load(); await renderReport();
    }
  });
}
function vendorText(v) {
  if (!lastReport) return '';
  return (lastReport.byVendor[v] || []).map(l => `${l.name}: order ${fmt(l.order)} ${l.unit} (have ${fmt(l.have)}, par ${fmt(l.par)})${l.notes ? ' Note: ' + l.notes : ''}`).join('\n');
}
function fullText() {
  if (!lastReport) return '';
  return Object.keys(lastReport.byVendor).map(v => v + '\n' + vendorText(v)).join('\n\n');
}
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); alert('Copied.'); }
  catch (e) { prompt('Copy this list:', t); }
}
$('copyAllBtn').onclick = () => copyText(fullText());
async function saveFile(url, filename) {
  const r = await fetch(url);
  const blob = await r.blob();
  const file = new File([blob], filename, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
$('pdfBtn').onclick = () => saveFile('/inventory/export/order.pdf', 'Starship-V-Order-Report.pdf');
$('xlsxBtn').onclick = () => saveFile('/inventory/export/order.xlsx', 'Starship-V-Order-Report.xlsx');
// ---- shopping carts ----
function cartCountsText(counts) {
  return Object.keys(counts || {}).map(v => counts[v] + ' from ' + v).join(', ');
}
async function renderCartStatus() {
  const el = $('cartStatus');
  try {
    const data = await api('/inventory/api/cart-request/latest');
    const r = data.request;
    if (!r) { el.textContent = ''; return; }
    const when = new Date(r.updatedAt || r.createdAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    if (r.status === 'pending') el.innerHTML = '<strong>Carts requested ' + when + '</strong> (' + escapeHtml(cartCountsText(r.counts)) + '). Marley builds them automatically and messages you the cart links. Deliveries: Friday morning, Saturday morning fallback.';
    else if (r.status === 'claimed') el.innerHTML = '<strong>Carts are being built now</strong> (' + escapeHtml(cartCountsText(r.counts)) + ').';
    else if (r.status === 'built') el.innerHTML = '<strong>Carts built ' + when + '.</strong>' + (r.result && r.result.summary ? ' ' + escapeHtml(r.result.summary) : '');
    else if (r.status === 'failed') el.innerHTML = '<strong>Cart build hit a problem ' + when + '.</strong>' + (r.result && r.result.summary ? ' ' + escapeHtml(r.result.summary) : '');
    else el.textContent = '';
  } catch (e) { el.textContent = ''; }
}
$('cartBtn').onclick = async () => {
  if (!lastReport) { await renderReport(); }
  if (!lastReport || !lastReport.toOrder) { alert('Nothing to order yet. Enter counts first; only items below par go in the carts.'); return; }
  // No confirm() gate here: on 2026-11-16 two build requests died silently at
  // the popup and never reached the server. One press now sends the request
  // directly, and the outcome (or the error) is written into the status line.
  $('cartBtn').disabled = true;
  const el = $('cartStatus');
  el.textContent = 'Sending cart request...';
  try {
    const out = await api('/inventory/api/cart-request', {});
    if (out.error) { el.innerHTML = '<strong>Cart request failed:</strong> ' + escapeHtml(out.error); return; }
    el.innerHTML = out.alreadyQueued
      ? '<strong>Carts were already requested and are in the queue.</strong> Marley is on it.'
      : '<strong>Cart request sent.</strong> Marley will build the carts and message you the links.';
  } catch (e) {
    el.innerHTML = '<strong>Cart request failed:</strong> ' + escapeHtml((e && e.message) || 'network error');
  } finally { $('cartBtn').disabled = false; }
};
// ---- item editor ----
function openEditor(it) {
  $('dlgTitle').textContent = it ? 'Edit item' : 'Add item';
  $('f_id').value = it ? it.id : '';
  $('f_name').value = it ? it.name : '';
  $('f_category').value = it ? it.category : '';
  $('f_par').value = it ? it.parQty : '';
  $('f_minOrder').value = it && it.minOrderQty !== null && it.minOrderQty !== undefined ? it.minOrderQty : '';
  $('f_unit').value = it ? it.unit : '';
  $('f_vendor').value = it ? it.vendor : '';
  $('f_reorderText').value = it ? it.reorderText : '';
  $('f_notes').value = it ? it.notes : '';
  $('deleteItemBtn').style.display = it ? '' : 'none';
  $('itemDlg').showModal();
}
$('addItemBtn').onclick = () => openEditor(null);
$('cancelItemBtn').onclick = () => $('itemDlg').close();
$('itemForm').addEventListener('submit', async e => {
  e.preventDefault();
  const cur = items.find(i => i.id === ($('f_id').value ? Number($('f_id').value) : undefined));
  const body = {
    id: $('f_id').value ? Number($('f_id').value) : undefined,
    name: $('f_name').value, category: $('f_category').value,
    parQty: Number($('f_par').value),
    // The reorder point is no longer a UI concept; the API clears the
    // stored value when the field is omitted, so pass it through as-is.
    reorderQty: cur ? cur.reorderQty : null,
    minOrderQty: $('f_minOrder').value === '' ? null : Number($('f_minOrder').value),
    unit: $('f_unit').value, vendor: $('f_vendor').value,
    reorderText: $('f_reorderText').value, notes: $('f_notes').value,
  };
  body.sortOrder = cur ? cur.sortOrder : items.length;
  body.cadence = cur ? cur.cadence : 'monitor';
  await api('/inventory/api/item', body);
  $('itemDlg').close();
  await load();
});
$('deleteItemBtn').onclick = async () => {
  const id = Number($('f_id').value);
  if (id && confirm('Delete this item from the inventory list?')) {
    await api('/inventory/api/item/delete', { id });
    $('itemDlg').close();
    await load();
  }
};
loadPin();
load().catch(e => { $('cards').innerHTML = '<div class="empty">Could not load. ' + escapeHtml(e.message) + '</div>'; });
