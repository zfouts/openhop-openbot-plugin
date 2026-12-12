'use strict';
/* Shared building blocks. Every tab is made of these, so pages read alike.
 *
 *   card(title, {desc, actions, more, cls}, ...kids)   a titled section
 *   setting(label, help, control, {auto})              one setting: text left, control right
 *   switchIn(label, obj, key, {onchange, aria})        on/off for a config flag
 *   unitIn(obj, key, unit, o)                          number input with its unit after it
 *   stat(value, label, kind)                           a number tile; wrap several in h('div', {class: 'stats'})
 *   pill(text, kind)                                   ok | warn | bad | info | ''
 *   kv([[label, value], ...])                          label/value list
 *   emptyState(title, text, action)                    what belongs here, and the button that adds it
 *   explain(summary, ...paragraphs)                    long explanation, closed by default
 *   meter(fraction, kind)                              thin progress bar, 0..1
 *   confirmDialog({title, body, confirm, danger})      Promise<boolean>; use instead of confirm()
 *   busyWhile(button, promise)                         spinner on the button, no double submit
 *   toast(msg, bad, {action, onaction})                in core.js; action adds an Undo-style button
 */

function card(title, o = {}, ...kids) {
  const head = title || o.actions
    ? h('div', { class: 'card-head' }, title ? h(o.level || 'h2', { text: title }) : h('span', { class: 'grow' }), o.actions || null)
    : null;
  return h('section', { class: 'card stack ' + (o.cls || '') }, head,
    o.desc ? h('p', { class: 'lead', text: o.desc }) : null,
    o.more ? explain(o.more[0], ...o.more.slice(1)) : null, ...kids);
}

function setting(label, help, control, o = {}) {
  const id = 'st' + (++uid);
  const ctl = control && control.matches && control.matches('input,select,textarea') ? control : control && control.querySelector && control.querySelector('input,select,textarea');
  if (ctl && !ctl.getAttribute('aria-label') && !ctl.closest('label')) ctl.setAttribute('aria-labelledby', id);
  return h('div', { class: 'setting' },
    h('div', { class: 'txt' }, h('b', { id, text: label }), help ? h('span', {}, help) : null),
    h('div', { class: 'ctl' + (o.auto ? ' auto' : '') }, control));
}

/* A switch bound to obj[key]. o.missingOn: a missing key reads as on (how the bot reads it). */
function switchIn(label, obj, key, o = {}) {
  const on = o.missingOn ? obj[key] !== false : !!obj[key];
  const el = h('input', { type: 'checkbox', role: 'switch', checked: on, 'aria-label': o.aria || (label ? null : key) });
  el.addEventListener('change', () => { obj[key] = el.checked; changed(o.onchange); });
  return h('label', { class: 'switch' }, el, label ? h('span', { text: label }) : null);
}

function unitIn(obj, key, unit, o = {}) {
  return h('div', { class: 'unit' }, numIn(obj, key, o), h('span', { text: unit }));
}

function stat(value, label, kind) {
  return h('div', { class: 'stat ' + (kind || '') }, h('b', {}, value == null || value === '' ? '-' : value), h('span', { text: label }));
}
function pill(text, kind) { return h('span', { class: 'pill ' + (kind || ''), text }); }
function kv(pairs) {
  return h('dl', { class: 'kv' }, pairs.filter(Boolean).map(([k, v]) => [h('dt', { text: k }),
    v instanceof Node || Array.isArray(v) ? h('dd', {}, v) : h('dd', { text: v == null || v === '' ? '-' : String(v) })]));
}
function emptyState(title, text, action) {
  return h('div', { class: 'empty' }, h('b', { text: title }), text ? h('p', { text }) : null, action || null);
}
function explain(summary, ...paras) {
  return h('details', { class: 'explain' }, h('summary', { text: summary }), paras.map((p) => (p instanceof Node ? p : h('p', { text: p }))));
}
function meter(frac, kind) {
  const pc = Math.max(0, Math.min(100, Math.round((Number(frac) || 0) * 100)));
  return h('div', { class: 'meter ' + (kind || ''), role: 'img', 'aria-label': pc + '%' }, h('i', { style: 'width:' + pc + '%' }));
}

async function busyWhile(btn, promise) {
  btn.disabled = true; btn.classList.add('busy'); btn.setAttribute('aria-busy', 'true');
  try { return await promise; } finally { btn.disabled = false; btn.classList.remove('busy'); btn.removeAttribute('aria-busy'); }
}

/* In-page confirmation. Resolves true only on the confirm button; Esc and the backdrop cancel. */
function confirmDialog(o) {
  return new Promise((resolve) => {
    const dlg = h('dialog', { 'aria-labelledby': 'dlg-title' });
    const done = (v) => { dlg.close(); dlg.remove(); resolve(v); };
    const ok = h('button', { type: 'button', class: o.danger ? 'danger solid' : 'primary', text: o.confirm || 'OK', onclick: () => done(true) });
    const cancel = h('button', { type: 'button', text: o.cancel || 'Cancel', onclick: () => done(false) });
    dlg.append(h('div', { class: 'dlg' }, h('h2', { id: 'dlg-title', text: o.title }),
      o.body ? h('div', { class: 'body' }, o.body) : null,
      h('div', { class: 'row' }, cancel, ok)));
    dlg.addEventListener('cancel', (ev) => { ev.preventDefault(); done(false); });
    dlg.addEventListener('click', (ev) => { if (ev.target === dlg) done(false); });
    document.body.append(dlg);
    dlg.showModal();
    (o.danger ? cancel : ok).focus();
  });
}

/* ---------------------------------------------------------------- find a setting
 * Ctrl/Cmd+K. FIND lists what people look for by name: [what, tab id, extra words].
 * Choosing one opens the tab and flashes the first heading or label containing `what`. */
const FIND = [
  ['Turn off', 'status', 'turn on disable pause stop mute'],
  ['Advertise', 'status', 'advert flood neighbours'],
  ['Clear cooldowns', 'status', 'reset'],
  ['Updates', 'node', 'version upgrade release automatic'],
  ['Airtime', 'status', 'duty cycle budget'],
  ['Add command', 'commands', 'new trigger reply'],
  ['Test a message', 'commands', 'dry run try preview'],
  ['Insert a value', 'commands', 'template reference tokens builtins placeholders'],
  ['Cooldown', 'commands', 'rate'],
  ['Aliases', 'commands', 'other trigger'],
  ['Add announcement', 'announce', 'schedule cron beacon'],
  ['Send a message', 'send', 'transmit manual'],
  ['Regions', 'scope', 'scope transport code'],
  ['Add a region', 'scope', 'new'],
  ['Furthest request to answer', 'scope', 'max hops distance far'],
  ['Direct messages', 'scope', 'dm'],
  ['Replies to unscoped senders', 'scope', 'nudge flood reminder'],
  ['Channels on the radio', 'channels', 'slots provision write secret key'],
  ['Protected channels', 'channels', 'never answer public'],
  ['Answer on channels', 'channels', 'scope where'],
  ['Channels heard nearby', 'channels', 'discovery found hashtag'],
  ['Also join', 'channels', '#openbot'],
  ['Admins', 'moderation', 'operator trusted'],
  ['Bans', 'moderation', 'block ignore spammer'],
  ['Per-sender limits', 'moderation', 'rate limit cap'],
  ['Automatic bans', 'moderation', 'auto ban strikes'],
  ['Notifications', 'notify', 'alert operator dm'],
  ['CoreScope', 'corescope', 'analyzer map base url'],
  ['Link shortener', 'corescope', 'v.gd tinyurl short'],
  ['!mpath', 'corescope', 'routes observers'],
  ['Weather', 'weather', 'wx units country forecast'],
  ['Node name', 'node', 'rename'],
  ['Timezone', 'node', 'clock time'],
  ['Position', 'node', 'latitude longitude location'],
  ['Companion', 'node', 'host port connect rotate key remove identity'],
  ['Path hash bytes', 'node', ''],
  ['Log level', 'advanced', 'debug logging'],
  ['Limits', 'advanced', 'tx gap packet parts quiet air yield airtime'],
  ['Backups', 'advanced', 'restore previous config'],
  ['Raw configuration', 'advanced', 'export import edit config'],
  ['Licenses', 'about', 'attribution privacy what leaves'],
];

function flashText(text) {
  const want = text.toLowerCase();
  const el = [...$('#view').querySelectorAll('h2, h3, .lbl, .setting b, summary, button, legend')]
    .find((x) => x.textContent.toLowerCase().includes(want));
  if (!el) return;
  // open every disclosure around it (a field can sit in "More options" inside a closed card)
  for (let d = el.parentElement && el.parentElement.closest('details'); d; d = d.parentElement && d.parentElement.closest('details')) {
    if (!d.open && !(el.matches('summary') && el.parentElement === d)) d.open = true;
  }
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
}

function openPalette() {
  if (document.querySelector('dialog.palette')) return;
  const dlg = h('dialog', { class: 'palette', 'aria-label': 'Find a setting' });
  const inp = h('input', { type: 'search', placeholder: 'Find a page or setting…', autocomplete: 'off', spellcheck: 'false',
    role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'pal-list', 'aria-autocomplete': 'list' });
  const list = h('ul', { id: 'pal-list', role: 'listbox' });
  const all = [...TABS.map(([id, label, desc]) => ({ what: label, tab: id, words: desc || '', page: true })),
    ...FIND.map(([what, tab, words]) => ({ what, tab, words }))];
  let hits = [], cur = 0;
  const close = () => { dlg.close(); dlg.remove(); };
  const pick = (x) => { close(); go(x.tab); if (!x.page) setTimeout(() => flashText(x.what), 60); };
  const draw = () => {
    const q = inp.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    hits = all.filter((x) => q.every((w) => (x.what + ' ' + x.words + ' ' + tabLabel(x.tab)).toLowerCase().includes(w)));
    cur = Math.min(cur, Math.max(0, hits.length - 1));
    list.replaceChildren(...(hits.length ? hits.map((x, i) => h('li', { role: 'option', id: 'pal-' + i, 'aria-selected': i === cur ? 'true' : 'false',
      onclick: () => pick(x), onmousemove: () => { if (cur !== i) { cur = i; draw(); } } },
    h('b', { text: x.what }), h('span', { text: x.page ? 'Page' : tabLabel(x.tab) })))
      : [h('li', { class: 'none', text: 'Nothing matches "' + inp.value.trim() + '". Try a shorter word.' })]));
    inp.setAttribute('aria-activedescendant', hits.length ? 'pal-' + cur : '');
    const sel = list.querySelector('[aria-selected="true"]');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
  };
  inp.addEventListener('input', () => { cur = 0; draw(); });
  inp.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown') { ev.preventDefault(); cur = (cur + 1) % Math.max(1, hits.length); draw(); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); cur = (cur - 1 + hits.length) % Math.max(1, hits.length); draw(); }
    else if (ev.key === 'Enter') { ev.preventDefault(); if (hits[cur]) pick(hits[cur]); }
  });
  dlg.addEventListener('cancel', (ev) => { ev.preventDefault(); close(); });
  dlg.addEventListener('click', (ev) => { if (ev.target === dlg) close(); });
  dlg.append(inp, list);
  document.body.append(dlg);
  dlg.showModal(); draw(); inp.focus();
}
