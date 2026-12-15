'use strict';
const $ = id => document.getElementById(id);

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function say(text, ok) {
  const m = $('msg');
  m.textContent = text || '';
  m.className = 'msg ' + (ok === true ? 'ok' : ok === false ? 'err' : '');
}
async function api(path, opts) {
  const r = await fetch(path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Something went wrong. Try again.');
  return j;
}
function personId() { return Number($('personSel').value); }

function renderList(ul, tasks) {
  if (!tasks.length) {
    ul.innerHTML = '<li class="empty" style="border-bottom:0">Nothing here yet.</li>';
    return;
  }
  ul.innerHTML = tasks.map(t =>
    '<li class="' + (t.done ? 'done' : '') + '">' +
    '<input type="checkbox" data-id="' + t.id + '"' + (t.done ? ' checked' : '') + '>' +
    '<span class="txt">' + esc(t.text) + '</span>' +
    '<button class="del" data-id="' + t.id + '" title="Remove" type="button">&times;</button>' +
    '</li>').join('');
  ul.querySelectorAll('input[type=checkbox]').forEach(cb => {
    cb.addEventListener('change', async () => {
      try {
        await api('/timeclock/api/employees/' + personId() + '/tasks/' + cb.dataset.id + '/done', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ done: cb.checked }),
        });
        load();
      } catch (e) { say(e.message, false); load(); }
    });
  });
  ul.querySelectorAll('.del').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        await api('/timeclock/api/employees/' + personId() + '/tasks/' + btn.dataset.id, { method: 'DELETE' });
        load();
      } catch (e) { say(e.message, false); }
    });
  });
}

async function load() {
  const id = personId();
  if (!id) return;
  try {
    const page = await api('/timeclock/api/employees/' + id);
    renderList($('todoList'), page.todos);
    renderList($('checkList'), page.checklist);
    $('notesBox').value = page.notes || '';
  } catch (e) { say(e.message, false); }
}

async function add(kind, input) {
  const text = input.value.trim();
  if (!text) return;
  try {
    await api('/timeclock/api/employees/' + personId() + '/tasks', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, text }),
    });
    input.value = '';
    load();
  } catch (e) { say(e.message, false); }
}

async function init() {
  try {
    const state = await api('/timeclock/api/state');
    $('personSel').innerHTML = state.people.map(p =>
      '<option value="' + p.id + '">' + esc(p.name) + '</option>').join('');
    load();
  } catch (e) { say(e.message, false); }
}

$('personSel').addEventListener('change', () => { say(''); load(); });
$('todoAdd').addEventListener('click', () => add('todo', $('todoInput')));
$('checkAdd').addEventListener('click', () => add('check', $('checkInput')));
$('todoInput').addEventListener('keydown', e => { if (e.key === 'Enter') add('todo', $('todoInput')); });
$('checkInput').addEventListener('keydown', e => { if (e.key === 'Enter') add('check', $('checkInput')); });
$('notesSave').addEventListener('click', async () => {
  try {
    await api('/timeclock/api/employees/' + personId() + '/notes', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: $('notesBox').value }),
    });
    say('Saved.', true);
  } catch (e) { say(e.message, false); }
});

init();
