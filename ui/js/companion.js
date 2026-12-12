'use strict';
// ---------------------------------------------------------------- companion setup
/* Connect, Turn off/on, Rotate key and Remove, through openHop's identity API.
 * openHop starts a new companion at once, but a deleted one keeps its port
 * until openHop restarts, so every new companion gets a port nobody used
 * since then (setup.retired). A Remove that fails stays shown, with Retry,
 * until it succeeds or the companion is gone. */
const ident = { list: null, error: '', started: null, busy: '' };
const isLocalHost = (host) => ['127.0.0.1', 'localhost', '::1', ''].includes(String(host || '').trim());
/* setup as it stands now (read only): ports freed by an openHop restart and
 * a failed remove whose companion is gone are left out. */
function readSetup() {
  const raw = isObj(cfg.setup) ? cfg.setup : {};
  const retired = (Array.isArray(raw.retired) ? raw.retired : []).filter((r) => isObj(r) && (!ident.started || r.at > ident.started));
  let failed = isObj(raw.remove_failed) ? raw.remove_failed : null;
  if (failed && ident.list && !ident.list.some((c) => c.name === failed.name)) failed = null;
  return { retired, remove_failed: failed };
}
/* For an action that saves: setup, tidied, to change. */
function setupState() { cfg.setup = clone(readSetup()); return cfg.setup; }
async function loadIdentities() {
  try {
    const r = await api('GET', API_IDENTITIES);
    ident.list = ((r.data || {}).configured_companions) || [];
    ident.error = '';
  } catch (e) {
    if (e.auth) return;
    ident.error = e.message;
  }
  try {
    const r = await api('GET', API_STATS);
    const st = isObj(r.data) ? r.data : r;
    if (typeof st.uptime_seconds === 'number') ident.started = Date.now() / 1000 - st.uptime_seconds;
  } catch (e) { /* only frees held ports sooner */ }
}
const compPort = (c) => Number((c.settings || {}).tcp_port);
function ourCompanion() {
  if (!ident.list || !isLocalHost(cfg.companion.host)) return null;
  return ident.list.find((c) => compPort(c) === Number(cfg.companion.port)) || null;
}
function freePort() {
  const used = new Set([...(ident.list || []).map(compPort), ...readSetup().retired.map((r) => r.port)]);
  for (let p = 5001; p < 5100; p++) if (!used.has(p)) return p;
  throw new Error('No free port from 5001 to 5099. Restart openHop to free the ports of removed companions.');
}
function freeName(base) {
  const names = new Set((ident.list || []).map((c) => c.name));
  base = String(base || 'OpenBot').replace(/-\d+$/, '');
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) if (!names.has(base + '-' + i)) return base + '-' + i;
}
async function commitSetup() {
  await postConfig(cfg);
  savedStr = JSON.stringify(cfg);
  chrome();
}
async function createCompanion(nodeName, name) {
  const port = freePort();
  const r = await api('POST', API_CREATE_ID, { name: freeName(name), type: 'companion',
    settings: { node_name: nodeName, tcp_port: port, bind_address: '127.0.0.1' } });
  return { port, name: (r.data || {}).name, later: /restart required/i.test(r.message || '') };
}
async function removeCompanion(name, port) {
  const st = setupState();
  try {
    const r = await api('DELETE', API_DELETE_ID + '?name=' + encodeURIComponent(name) + '&type=companion');
    st.remove_failed = null;
    st.retired.push({ port, at: Date.now() / 1000 });
    return { ok: true, later: /restart required/i.test(r.message || '') };
  } catch (e) {
    if (e.auth) throw e;
    st.remove_failed = { name, port, error: e.message, at: Date.now() / 1000 };
    return { ok: false, error: e.message };
  }
}
async function waitConnected(port, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 1500));
    await fetchRuntime();
    const s = (rt && rt.status) || {};
    if (Number(s.companion_port) === port && s.companion === 'connected') return true;
  }
  return false;
}

/* Where the bot's companion stands: remote (not on this repeater), error (openHop's
 * list unreadable), loading, none (nothing on the configured port) or ours. */
function compState() {
  if (!isLocalHost(cfg.companion.host)) return 'remote';
  if (ident.error) return 'error';
  if (!ident.list) return 'loading';
  return ourCompanion() ? 'ours' : 'none';
}
const compRemoteText = () => 'The companion is at ' + cfg.companion.host + ':' + cfg.companion.port + ', not on this repeater. Manage its key there.';
const compErrorText = () => 'Could not read openHop\'s companions: ' + ident.error;
const compNoneText = () => ['No companion on port ' + cfg.companion.port + '. ', h('b', { text: 'Connect' }),
  ' creates one for the bot (named OpenBot, on a free port, only reachable from this repeater) and points the bot at it.'];

/* A companion action: refused while there are unsaved edits (it saves the configuration),
 * marked busy while it runs, then openHop's companions are read again. redraw repaints
 * whatever shows the buttons (Overview or Node & companion). */
function compAction(label, fn, redraw) {
  return async (ev) => {
    if (isDirty()) { toast('Save or discard your changes first: this saves the configuration.', true); return; }
    ident.busy = label; redraw();
    try { await fn(ev); } catch (e) { if (!e.auth) toast(label + ' failed: ' + e.message, true); }
    ident.busy = '';
    await loadIdentities(); redraw();
  };
}
/* Every companion button is disabled while any companion action runs; the running one spins. */
function compButton(text, fn, cls) {
  const mine = ident.busy === text;
  return h('button', { type: 'button', class: (cls || '') + (mine ? ' busy' : ''), 'aria-busy': mine ? 'true' : null, text, disabled: !!ident.busy, onclick: fn });
}

async function doConnect() {
  await loadIdentities();
  setupState();
  const made = await createCompanion((cfg.node.name || '').trim() || 'OpenBot', 'OpenBot');
  cfg.companion.host = '127.0.0.1'; cfg.companion.port = made.port; cfg.active = true;
  await commitSetup();
  toast(made.later ? 'Companion ' + made.name + ' created; openHop must restart to start it.' : 'Companion ' + made.name + ' created on port ' + made.port + '. The bot connects within a few seconds.');
}
async function doToggle() {
  cfg.active = cfg.active === false;
  await commitSetup();
  toast(cfg.active ? 'Turned on.' : 'Turned off: nothing more goes out, and anything queued was cancelled. The bot keeps listening.');
}
async function doRotate() {
  const old = ourCompanion();
  if (!old) return;
  if (!(await confirmDialog({ title: 'Give the bot a new key?', confirm: 'Rotate key', danger: true, body: 'The mesh sees it as a new node: DMs to the old key stop working, and anyone who saved it as a contact has to add it again. The bot moves to a new companion (same name on air, new port) and the old one is removed.' }))) return;
  await loadIdentities();
  setupState();
  const made = await createCompanion((old.settings || {}).node_name || cfg.node.name || 'OpenBot', old.name);
  if (made.later) { toast('The new companion needs an openHop restart before it works. The bot stays on the old one; remove ' + made.name + ' or restart openHop and rotate again.', true); return; }
  const oldPort = compPort(old);
  cfg.companion.port = made.port;
  await commitSetup();
  if (!(await waitConnected(made.port, 30000))) {
    toast('The bot did not connect to the new companion within 30 s; the old one is kept. Check the Activity page.', true);
    return;
  }
  const res = await removeCompanion(old.name, oldPort);
  await commitSetup();
  toast(res.ok ? 'New key in use. The old companion ' + old.name + ' is removed.' : 'New key in use, but removing ' + old.name + ' failed: ' + res.error, !res.ok);
}
async function doRemove() {
  const old = ourCompanion();
  if (!old || !(await confirmDialog({ title: 'Remove the bot\'s companion ' + old.name + '?', confirm: 'Remove companion', danger: true, body: 'The bot turns off and its key is gone for good. Connect makes a new one.' }))) return;
  cfg.active = false;
  setupState();
  const res = await removeCompanion(old.name, compPort(old));
  await commitSetup();
  toast(res.ok ? 'Removed ' + old.name + (res.later ? '; openHop frees its port when it restarts.' : '.') : 'Remove failed: ' + res.error, !res.ok);
}
async function doRetryRemove() {
  const f = readSetup().remove_failed;
  if (!f) return;
  setupState();
  const res = await removeCompanion(f.name, f.port);
  await commitSetup();
  toast(res.ok ? 'Removed ' + f.name + '.' : 'Still failing: ' + res.error, !res.ok);
}

/* Shared with Overview: the on/off switch for everything the bot sends, Connect, and
 * a second try at reading openHop's companions. */
function toggleButton(redraw) {
  const label = cfg.active === false ? 'Turn on' : 'Turn off';
  return compButton(label, compAction(label, doToggle, redraw), cfg.active === false ? 'primary' : '');
}
function connectButton(redraw) { return compButton('Connect', compAction('Connect', doConnect, redraw), 'primary'); }
function identRetryButton(redraw) { return compButton('Try again', compAction('Try again', async () => {}, redraw)); }

/* Node & companion: who the bot is on the mesh, Rotate key, and Remove apart at the bottom. */
function companionCard(box) {
  const s = (rt && rt.status) || {};
  const st = readSetup();
  const ours = ourCompanion();
  const state = compState();
  const on = cfg.active !== false;
  const sig = JSON.stringify([state, ident.busy, ident.error, ours, on, s.companion, cfg.companion.host, cfg.companion.port, st]);
  paint(box, sig, () => {
    const redraw = () => { box._sig = ''; companionCard(box); };
    let main = [], remove = null;
    if (state === 'remote') main = h('p', { class: 'hint', text: compRemoteText() });
    else if (state === 'error') main = h('div', { class: 'row' }, h('p', { class: 'muted grow', text: compErrorText() }), identRetryButton(redraw));
    else if (state === 'loading') main = h('p', { class: 'muted', text: 'Checking openHop…' });
    else if (state === 'none') main = h('div', { class: 'stack tight' }, h('p', {}, compNoneText()), h('div', { class: 'row' }, connectButton(redraw)));
    else {
      const air = (ours.settings || {}).node_name || '?';
      const key = String(ours.public_key || '').slice(0, 12);
      const p = on ? (s.companion === 'connected' ? pill('On, connected', 'ok') : pill('On, connecting', 'warn')) : pill('Turned off', 'warn');
      main = [
        h('div', { class: 'comp-id' }, h('div', { class: 'row' }, h('b', { class: 'comp-name', text: ours.name }), p),
          kv([['On air as', air], ['Port', String(compPort(ours))], ['Key', key ? h('span', { class: 'mono', text: key + '…' }) : null]])),
        setting('Rotate key', 'Gives the bot a new identity on the mesh without restarting openHop. Anyone who saved the old key has to add the bot again.',
          compButton('Rotate key', compAction('Rotate key', doRotate, redraw)), { auto: true })];
      remove = h('div', { class: 'comp-danger' }, setting('Remove the companion', 'Turns the bot off and deletes its key for good. Connect makes a new one.',
        compButton('Remove', compAction('Remove', doRemove, redraw), 'danger'), { auto: true }));
    }
    box.replaceChildren(card('Companion', { desc: 'The identity the bot speaks through on the mesh, run by openHop on this repeater.' }, main,
      st.remove_failed ? h('div', { class: 'row comp-failed' }, pill('Remove failed', 'bad'), h('span', { class: 'grow', text: st.remove_failed.name + ': ' + st.remove_failed.error }),
        compButton('Retry', compAction('Retry', doRetryRemove, redraw))) : null,
      st.retired.length ? h('p', { class: 'hint', text: 'Held until openHop restarts (removed companions): port ' + st.retired.map((r) => r.port).join(', ') + '.' }) : null,
      remove));
  });
}
