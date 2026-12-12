'use strict';
// ---------------------------------------------------------------- shell
const BUILDERS = { about: tabAbout, node: tabNode, channels: tabChannels, status: tabStatus, commands: tabCommands, scope: tabScope, moderation: tabModeration, announce: tabAnnounce, notify: tabNotify, weather: tabWeather, send: tabSend, activity: tabActivity, usage: tabUsage, nodes: tabNodes, corescope: tabCoreScope, advanced: tabAdvanced };

/* The sidebar: a drawer on narrow screens. */
function renderTabs() {
  $('#tabs').replaceChildren(...NAV.map(([group, items]) => h('div', { class: 'side-group' },
    h('h2', { class: 'side-head', id: 'nav-' + group.toLowerCase(), text: group }),
    h('ul', { 'aria-labelledby': 'nav-' + group.toLowerCase() }, items.map(([id, label]) => h('li', {},
      h('button', { type: 'button', id: 'tab-' + id, 'aria-current': id === curTab ? 'page' : null, onclick: () => go(id) }, h('span', { class: 'lbl', text: label }))))))));
}
function setNav(open) {
  $('#app').classList.toggle('nav-open', open);
  $('#scrim').hidden = !open;
  $('#btn-menu').setAttribute('aria-expanded', String(open));
  if (open) { const cur = $('#tab-' + curTab); if (cur) cur.focus(); }
}
nav_keys();
function nav_keys() {
  document.addEventListener('keydown', (ev) => {
    if (document.querySelector('dialog[open]')) return; // a confirmation or the search is open
    const mod = ev.ctrlKey || ev.metaKey;
    if (mod && ev.key.toLowerCase() === 'k') { ev.preventDefault(); openPalette(); return; }
    if (mod && ev.key.toLowerCase() === 's') { ev.preventDefault(); if (isDirty()) save(); return; }
    if (ev.key === 'Escape' && $('#app').classList.contains('nav-open')) { setNav(false); $('#btn-menu').focus(); return; }
    // up/down moves between pages in the sidebar
    if (!ev.target.closest || !ev.target.closest('#tabs') || !['ArrowUp', 'ArrowDown'].includes(ev.key)) return;
    ev.preventDefault();
    const i = TABS.findIndex(([id]) => id === curTab);
    const j = (i + (ev.key === 'ArrowDown' ? 1 : TABS.length - 1)) % TABS.length;
    go(TABS[j][0], true); $('#tab-' + TABS[j][0]).focus();
  });
}
function go(id, keepNav) {
  curTab = BUILDERS[id] ? id : 'status';
  if (location.hash !== '#' + curTab) history.replaceState(null, '', '#' + curTab);
  if (!keepNav) setNav(false);
  renderTabs(); draw();
  window.scrollTo(0, 0);
}
/* A tab returns {el, refresh?, actions?, wide?}: actions go in the page header, wide uses the full width. */
function draw() {
  if (!cfg) return;
  const t = $('#toast');
  if (t.dataset.action) t.hidden = true; // an Undo offered on another page (or before Discard) no longer applies
  view = BUILDERS[curTab]();
  const [, label, desc] = TABS.find(([id]) => id === curTab);
  document.title = label + ' · OpenBot';
  $('#page-title').textContent = label;
  $('#topbar-title').textContent = label;
  $('#page-desc').textContent = desc || '';
  $('#page-actions').replaceChildren(...[].concat(view.actions || []));
  $('#content').classList.toggle('wide', !!view.wide);
  $('#view').setAttribute('aria-labelledby', 'page-title');
  $('#view').replaceChildren(view.el);
  chrome();
}

let saving = false;
async function save() {
  if (saving) return;
  const errs = validate();
  if (errs.length) { showProblems = true; chrome(); toast('Fix ' + plural(errs.length, 'problem') + ' first. They are listed at the bottom.', true); return; }
  const b = $('#btn-save');
  saving = true;
  try {
    const snap = JSON.stringify(cfg); // what is posted; edits made while it is on its way stay unsaved
    const out = JSON.parse(snap); delete out._cmd;
    await busyWhile(b, postConfig(out));
    savedStr = snap;
    toast('Saved. The bot picks it up within 2 seconds.');
  } catch (e) { toast('Could not save: ' + e.message, true); }
  saving = false;
  chrome();
}
async function revert() {
  if (!(await confirmDialog({ title: 'Discard your unsaved changes?', body: 'Every page goes back to what was last saved.', confirm: 'Discard changes', danger: true }))) return;
  cfg = JSON.parse(savedStr); draw();
}
async function boot() {
  try {
    cfg = await fetchConfig();
    savedStr = JSON.stringify(cfg);
    await fetchRuntime();
    draw();
    if (newCommands.length) toast('New built-in command' + (newCommands.length > 1 ? 's' : '') + ': ' + newCommands.join(', ') + '. It is on the Commands page and is saved with your next change.');
    checkUpdates(false);
  } catch (e) {
    if (e.auth) return;
    $('#view').replaceChildren(h('div', { class: 'card' }, h('h2', { text: 'Could not load configuration' }), h('p', { text: e.message }),
      h('button', { type: 'button', text: 'Retry', onclick: boot })));
    rtState = 'error'; rtError = e.message; chrome();
  }
}

let polling = false;
async function poll() {
  if (polling || authRequired) return;
  polling = true;
  try {
    await fetchRuntime();
    chrome();
    if (view && view.refresh) view.refresh();
    if (upd.at && upd.state !== 'checking' && Date.now() / 1000 - upd.at > RECHECK_S) checkUpdates(false);
  } finally { polling = false; }
}

window.addEventListener('beforeunload', (ev) => { if (isDirty()) { ev.preventDefault(); ev.returnValue = ''; } });
$('#btn-save').addEventListener('click', save);
$('#btn-revert').addEventListener('click', revert);
$('#btn-menu').addEventListener('click', () => setNav(!$('#app').classList.contains('nav-open')));
$('#scrim').addEventListener('click', () => setNav(false));
$('#btn-find').addEventListener('click', openPalette);
$('#conn').addEventListener('click', () => go('status'));
$('#conn-m').addEventListener('click', () => go('status'));
if (/Mac|iPhone|iPad/.test(navigator.platform || '')) $('#find-kbd').textContent = '⌘K';
window.addEventListener('hashchange', () => { const t = location.hash.slice(1); if (t !== curTab && BUILDERS[t]) go(t); });
{ const t = location.hash.slice(1); if (BUILDERS[t]) curTab = t; }
renderTabs();
boot();
setInterval(poll, POLL_MS);
