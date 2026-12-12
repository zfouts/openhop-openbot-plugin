'use strict';
/* openhop.openbot operator console. Vanilla JS, no build step, no CDN.
 * Every mesh-sourced string is rendered via textContent (see h()); never innerHTML. */

const PLUGIN_ID = 'openhop.openbot';
const MAX_BYTES = 160;
const POLL_MS = 3000;
const STALE_S = 20;
const API_SETTINGS = '/api/plugins/settings';
const API_RUNTIME = '/api/plugins/runtime';
const API_UPDATES = '/api/plugins/updates';
const API_UPDATE = '/api/plugins/update';
// openHop's own API, called with your sign-in (the bot has no token)
const API_IDENTITIES = '/api/identities';
const API_CREATE_ID = '/api/create_identity';
const API_DELETE_ID = '/api/delete_identity';
const API_STATS = '/api/stats';
// Command ids whose answer depends on this bot, so they don't yield by default (mesh/etiquette.py OWN_VIEW).
const OWN_VIEW = new Set(['path', 'ping', 'mpath', 'me', 'region', 'about', 'stats']);
const REPO = 'zfouts/openhop-openbot-plugin';
const REPO_URL = 'https://github.com/' + REPO;
const RECHECK_S = 6 * 3600;

const DEFAULTS = {
  schema_version: 1, log_level: 'INFO',
  companion: { host: '127.0.0.1', port: 5001 },
  node: { name: '', latitude: null, longitude: null, timezone: 'America/Chicago', units: 'imperial', path_hash_bytes: 2, preamble_symbols: 16 },
  channels: [], join: ['#openbot'], regions: [],
  scope: { channels: [], regions: [], allow_dm: true, protected_channels: ['Public'], max_hops: null },
  limits: { tx_gap_s: 2.5, tx_max_per_min: 8, user_cooldown_s: 5, user_max_requests: 8, user_window_s: 600, reply_in_request_region: true, quiet_s: 2, quiet_max_s: 15, yield_hop_s: 2, yield_jitter_s: 2, tx_airtime_s_per_hour: 36, max_packet_bytes: 99, max_parts: 4, part_gap_s: 10 },
  bans: [], admins: [], auto_ban: { enabled: false, strikes: 5, window_s: 600, ban_h: 24 }, nudges: [],
  commands: [], announcements: [],
  weather: { units: 'auto', default_country: 'us', contact: '' },
  corescope: { enabled: false, base_url: '', regions: true, shortener: 'v.gd', shortener_url: '', shortener_key: '', mpath_wait_s: 30 },
  discovery: { enabled: true, admins: [], names: [], corescope: true },
  updates: { auto: false },
  notify: { targets: [], events: { update: false, ignored: false, started: false, problems: false, channels: false }, max_per_hour: 6 },
};

const validChan = (v) => /^#[A-Za-z0-9_-]{1,31}$/.test(String(v || '').trim());

// Sections, grouped by what you come to do: [id, label, one line on what the page is for].
const NAV = [
  ['Monitor', [
    ['status', 'Overview', 'Is the bot up, is it answering, and how much air it uses.'],
    ['activity', 'Activity', 'What the bot heard and what it did about it, newest first.'],
    ['usage', 'Usage', 'Requests, replies and airtime over time.'],
    ['nodes', 'Nodes', 'Every node this radio has heard advertise.']]],
  ['Replies', [
    ['commands', 'Commands', 'What people can ask the bot, and what it answers.'],
    ['announce', 'Announcements', 'Messages the bot posts on a schedule.'],
    ['send', 'Send a message', 'Say something on a channel as the bot, once.']]],
  ['Mesh', [
    ['scope', 'Regions & scope', 'Where the bot answers: which regions, how far, and direct messages.'],
    ['channels', 'Channels', 'The channels on the radio, which ones the bot answers on, and what it hears nearby.']]],
  ['Safety', [
    ['moderation', 'Moderation', 'Admins, bans and per-sender limits.'],
    ['notify', 'Notifications', 'Have the bot tell you when something needs you.']]],
  ['Services', [
    ['corescope', 'CoreScope', 'Map links, !mpath and region lists from a CoreScope analyzer.'],
    ['weather', 'Weather', 'How !wx looks places up and which units it answers in.']]],
  ['System', [
    ['node', 'Node & companion', 'The bot as a node: its name, position, radio link and updates.'],
    ['advanced', 'Advanced', 'Sending limits, backups, logging and the raw configuration.'],
    ['about', 'About', 'Version, licenses and what leaves the repeater.']]],
];
const TABS = NAV.flatMap(([, items]) => items);
const tabLabel = (id) => (TABS.find(([t]) => t === id) || [id, id])[1];

let cfg = null;          // working copy
let savedStr = '';       // JSON of last loaded/saved config
let rt = null;           // runtime object ({} when empty)
let rtState = 'loading'; // loading | ok | empty | error
let rtError = '';
let curTab = 'status';
let view = null;         // {el, refresh?}
let authRequired = false;
let uid = 0;

// ---------------------------------------------------------------- DOM helpers
function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  const late = {};
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled') late[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  const add = (c) => {
    if (c == null || c === false) return;
    if (Array.isArray(c)) c.forEach(add);
    else e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  };
  kids.forEach(add);
  Object.assign(e, late);
  return e;
}
const $ = (s) => document.querySelector(s);
const clone = (o) => JSON.parse(JSON.stringify(o));
const isObj = (o) => o && typeof o === 'object' && !Array.isArray(o);
const bytes = (s) => new TextEncoder().encode(String(s ?? '')).length;
function deepMerge(base, over) {
  const out = clone(base);
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : clone(v);
  }
  return out;
}
function ago(ts) {
  if (!ts) return 'never';
  const s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm ago';
  return Math.floor(s / 86400) + 'd ago';
}
function dur(s) {
  s = Math.max(0, Math.floor(s));
  const d = Math.floor(s / 86400), hh = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return (d ? d + 'd ' : '') + (d || hh ? hh + 'h ' : '') + m + 'm ' + (s % 60) + 's';
}
const plural = (n, one, many) => Number(n).toLocaleString() + ' ' + (n === 1 ? one : (many || one + 's'));
function listText(a) { return a.length <= 2 ? a.join(' and ') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]; }
function clock(ts) { return new Date(ts * 1000).toLocaleTimeString([], { hour12: false }); }

let toastTimer = null;
/* o.action + o.onaction add a button (Undo); the toast then stays a little longer. */
function toast(msg, bad, o = {}) {
  const t = $('#toast');
  const owner = cfg; // Undo applies only to the config it was offered for (not after Discard, Apply or a restore)
  t.replaceChildren(...[h('span', { text: msg }), o.action ? h('button', { type: 'button', text: o.action, onclick: () => { t.hidden = true; if (cfg === owner) o.onaction(); } }) : null].filter(Boolean));
  t.dataset.action = o.action ? '1' : '';
  t.className = 'toast' + (bad ? ' error' : ''); t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, o.action ? 9000 : bad ? 7000 : 3500);
}

// ---------------------------------------------------------------- API / auth
// Token discovery and Bearer header copied from the Dhovin plugin UI approach:
// ?token= query param, then common storage keys, same-origin cookies as fallback.
const TOKEN_KEYS = ['pymc_jwt_token', 'openhop_token', 'auth_token', 'access_token', 'jwt', 'token'];
function getToken() {
  try {
    const q = new URLSearchParams(location.search).get('token');
    if (q && q.trim()) { saveToken(q.trim()); return q.trim(); }
  } catch (_) { /* ignore */ }
  const stores = [];
  for (const get of [() => localStorage, () => sessionStorage, () => parent.localStorage, () => parent.sessionStorage]) {
    try { stores.push(get()); } catch (_) { /* cross-origin or blocked */ }
  }
  for (const s of stores) for (const k of TOKEN_KEYS) {
    try { const v = s.getItem(k); if (v && v.trim()) return v.trim().replace(/^["']|["']$/g, ''); } catch (_) { /* ignore */ }
  }
  return '';
}
function saveToken(t) {
  try { sessionStorage.setItem('pymc_jwt_token', t); } catch (_) { /* ignore */ }
  try { localStorage.setItem('pymc_jwt_token', t); } catch (_) { /* ignore */ }
}
function headers() {
  const hd = { Accept: 'application/json', 'Content-Type': 'application/json' };
  const t = getToken();
  if (t) hd.Authorization = 'Bearer ' + t;
  return hd;
}
async function api(method, url, body) {
  let res;
  try {
    res = await fetch(url, { method, headers: headers(), credentials: 'same-origin', cache: 'no-store',
      body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (e) {
    const err = new Error('Cannot reach the repeater (' + e.message + ')');
    err.network = true;
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { showAuth(true); const e = new Error('Sign-in required'); e.auth = true; throw e; }
  if (!res.ok || data.success === false) {
    const err = new Error(data.error || data.message || 'HTTP ' + res.status);
    err.status = res.status; err.outcome = data.outcome;
    throw err;
  }
  if (authRequired) showAuth(false);
  return data;
}

function showAuth(on, err) {
  authRequired = on;
  const box = $('#auth');
  box.hidden = !on;
  $('#page').hidden = on;
  if (!on) { box.replaceChildren(); return; }
  const u = h('input', { id: 'au', autocomplete: 'username', required: true });
  const p = h('input', { id: 'ap', type: 'password', autocomplete: 'current-password', required: true });
  const msg = h('p', { class: 'hint', role: 'alert', text: err || '' });
  const form = h('form', { class: 'card stack', onsubmit: async (ev) => {
    ev.preventDefault();
    try {
      const r = await fetch('/auth/login', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ username: u.value, password: p.value }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.token) throw new Error(d.error || d.message || 'Login failed (HTTP ' + r.status + ')');
      saveToken(d.token); showAuth(false); await boot();
    } catch (e) { msg.textContent = e.message; }
  } },
  h('h2', { text: 'Sign in to the repeater' }),
  h('p', { class: 'muted', text: 'The repeater API requires authentication.' }),
  field('Username', u), field('Password', p), msg,
  h('button', { type: 'submit', class: 'primary', text: 'Sign in' }));
  box.replaceChildren(form);
}

/* Built-in commands a config saved before commands_offered existed has been
 * offered (the 1.9.0 set). Newer ones are added once; one you delete stays
 * deleted. The bot applies the same rule (config.offer_new_commands). */
const BASELINE_COMMANDS = ['path', 'ping', 'mpath', 'seen', 'whois', 'stats', 'wx', 'help', 'about', 'region', 'me'];
let newCommands = [];    // triggers added by offerNewCommands on the last load
function offerNewCommands(out, saved, dflt) {
  const shipped = ((dflt && dflt.commands) || []).filter((c) => isObj(c) && c.id);
  if (!saved || !Array.isArray(saved.commands) || !shipped.length) return [];
  const offered = Array.isArray(out.commands_offered) ? out.commands_offered : BASELINE_COMMANDS;
  const have = new Set(out.commands.map((c) => String(c.id)));
  const added = shipped.filter((c) => !offered.includes(c.id) && !have.has(c.id));
  added.forEach((c) => out.commands.push(clone(c)));
  out.commands_offered = [...new Set([...offered, ...shipped.map((c) => c.id)])].sort();
  return added.map((c) => c.trigger || c.id);
}
async function fetchConfig() {
  const r = await api('GET', API_SETTINGS + '?id=' + encodeURIComponent(PLUGIN_ID));
  const saved = r.config || r.saved || null;
  const c = saved || r.defaults || {};
  const out = deepMerge(DEFAULTS, c);
  delete out._cmd; delete out._runtime;
  newCommands = offerNewCommands(out, saved, r.defaults);
  return out;
}
async function fetchRuntime() {
  try {
    const r = await api('GET', API_RUNTIME + '?id=' + encodeURIComponent(PLUGIN_ID));
    const run = isObj(r.runtime) ? r.runtime : {};
    if (!Object.keys(run).length) { rt = {}; rtState = 'empty'; }
    else { rt = run; rtState = 'ok'; }
    rtError = '';
  } catch (e) {
    if (e.auth) return;
    rtState = 'error'; rtError = e.message;
    if (!rt) rt = {};
  }
}
async function postConfig(config) {
  const body = clone(config); delete body._runtime;
  return api('POST', API_SETTINGS, { id: PLUGIN_ID, config: body, restart: false });
}

// ---------------------------------------------------------------- dirty / validation
const isDirty = () => cfg && JSON.stringify(cfg) !== savedStr;

function validate() {
  const e = [];
  const c = cfg;
  const ids = new Set(), trigs = new Set();
  c.commands.forEach((m, i) => {
    const n = 'Command ' + (i + 1) + (m.id ? ' (' + m.id + ')' : '');
    if (!m.id || !String(m.id).trim()) e.push(n + ': id is required');
    else if (ids.has(m.id)) e.push(n + ': duplicate id "' + m.id + '"');
    ids.add(m.id);
    const t = String(m.trigger || '').trim().toLowerCase();
    if (!t) e.push(n + ': trigger is required');
    else if (trigs.has(t)) e.push(n + ': duplicate trigger "' + m.trigger + '"');
    trigs.add(t);
    if (typeof m.cooldown_s !== 'number' || !isFinite(m.cooldown_s) || m.cooldown_s < 0) e.push(n + ': cooldown must be a number of 0 or more');
  });
  c.commands.forEach((m, i) => (Array.isArray(m.aliases) ? m.aliases : []).forEach((a) => {
    const t = String(a || '').trim().toLowerCase();
    if (!t) return;
    if (trigs.has(t)) e.push('Command ' + (i + 1) + (m.id ? ' (' + m.id + ')' : '') + ': alias "' + a + '" is already a trigger or alias');
    trigs.add(t);
  }));
  const idx = new Set();
  c.channels.forEach((ch, i) => {
    const n = 'Channel slot ' + (ch.idx === '' ? '?' : ch.idx);
    if (!Number.isInteger(ch.idx) || ch.idx < 1 || ch.idx > 39) e.push('Channel row ' + (i + 1) + ': slot must be an integer from 1 to 39');
    else if (idx.has(ch.idx)) e.push(n + ': duplicate slot');
    idx.add(ch.idx);
    const sec = String(ch.secret || '').trim();
    if (sec && !/^[0-9a-f]{32}$/i.test(sec)) e.push(n + ': secret must be 32 hex characters');
    if (!sec && !String(ch.name || '').startsWith('#')) e.push(n + ': name must start with # (or give a 32-hex secret)');
  });
  const rn = new Set();
  c.regions.forEach((r) => {
    if (!String(r).startsWith('#')) e.push('Region "' + r + '" must start with #');
    if (rn.has(r)) e.push('Duplicate region "' + r + '"');
    rn.add(r);
  });
  const aid = new Set();
  c.announcements.forEach((a, i) => {
    const n = 'Announcement ' + (i + 1) + (a.id ? ' (' + a.id + ')' : '');
    if (!a.id || !String(a.id).trim()) e.push(n + ': id is required');
    else if (aid.has(a.id)) e.push(n + ': duplicate id');
    aid.add(a.id);
    if (!String(a.channel || '').trim()) e.push(n + ': channel is required');
    if (!validSchedule(a.schedule)) e.push(n + ': schedule must be a 5-field cron expression or "every <seconds>"');
  });
  const num = (v, lbl, min, max, whole) => {
    if (typeof v !== 'number' || !isFinite(v) || v < min || (max != null && v > max) || (whole && !Number.isInteger(v))) e.push(lbl + ' must be a ' + (whole ? 'whole number' : 'number') + (max != null ? ' from ' + min + ' to ' + max : ' of ' + min + ' or more'));
  };
  const opt = (v, ...a) => { if (v != null && v !== '') num(v, ...a); };  // missing = the bot's default
  num(c.companion.port, 'Companion port', 1, 65535);
  num(c.node.path_hash_bytes, 'path_hash_bytes', 1, 3);
  opt(c.node.preamble_symbols, 'Preamble', 4, 64, true);
  num(c.limits.tx_gap_s, 'tx_gap_s', 0); num(c.limits.tx_max_per_min, 'tx_max_per_min', 0); num(c.limits.user_cooldown_s, 'user_cooldown_s', 0);
  opt(c.limits.quiet_s, 'Quiet air', 0, 30); opt(c.limits.quiet_max_s, 'Longest wait for quiet air', 0, 60);
  opt(c.limits.yield_hop_s, 'Wait per hop', 0, 30); opt(c.limits.yield_jitter_s, 'Random extra wait', 0, 30);
  opt(c.limits.tx_airtime_s_per_hour, 'Airtime per hour', 1, 3600);
  opt(c.limits.max_packet_bytes, 'Largest packet', 64, 255, true); opt(c.limits.max_parts, 'Most parts per message', 1, 8, true);
  opt(c.limits.part_gap_s, 'Gap between parts', 0, 60);
  (c.join || []).forEach((n) => { if (!validChan(n)) e.push('Also join: ' + n + ' is not a hashtag channel (#name)'); });
  if (c.discovery) {
    (c.discovery.names || []).forEach((n) => { if (!validChan(n)) e.push('Channels: ' + n + ' is not a channel name (# then up to 31 letters, digits, _ or -)'); });
    (c.discovery.admins || []).forEach((a) => { if (!/^[0-9a-fA-F]{12,64}$/.test(a)) e.push('Channels: admin ' + a + ' is not a public key (12 to 64 hex digits)'); });
  }
  (c.admins || []).forEach((a, i) => {
    if (!String(a.name || '').trim() && !String(a.pubkey || '').trim()) e.push('Admin ' + (i + 1) + ': needs a name or a public key');
    else if (a.pubkey && !/^[0-9a-fA-F]{12,64}$/.test(a.pubkey)) e.push('Admin ' + (i + 1) + ': public key must be 12 to 64 hex digits');
  });
  opt(c.limits.user_max_requests, 'Most answered commands per sender', 0, 1000, true); opt(c.limits.user_window_s, 'Per-sender window', 10, 86400);
  c.bans.forEach((b, i) => { if (!String(b.pattern || '')) e.push('Ban ' + (i + 1) + ': pattern is required (an empty one would match everyone)'); });
  opt(c.auto_ban.strikes, 'Refusals before an automatic ban', 1, 1000, true); opt(c.auto_ban.window_s, 'Automatic ban window', 10, 86400); opt(c.auto_ban.ban_h, 'Automatic ban length', 0.1, 8760);
  if (c.auto_ban.enabled && c.limits.user_max_requests === 0) e.push('Automatic bans count refusals by the per-sender cap, which is off (0): set "Most answered commands per sender"');
  const prot = new Set(c.scope.protected_channels.map(chanNorm)), nch = new Set();
  c.nudges.forEach((x, i) => {
    const n = 'Unscoped reply ' + (i + 1) + (x.channel ? ' (' + x.channel + ')' : '');
    const k = chanNorm(x.channel);
    if (!k) e.push(n + ': channel is required');
    else if (prot.has(k)) e.push(n + ': ' + x.channel + ' is protected; the bot never sends there');
    else if (nch.has(k)) e.push(n + ': a channel can have only one');
    nch.add(k);
    if ('text' in x && !String(x.text || '').trim()) e.push(n + ': reply text is empty');
    if (String(x.region || '').trim().startsWith('$')) e.push(n + ': region must be empty, * or a region name');
    opt(x.per_sender, n + ': per sender', 1, 100, true); opt(x.per_channel, n + ': per channel', 1, 1000, true); opt(x.window_h, n + ': hours', 0.1, 720);
  });
  if ((c.corescope.enabled || c.corescope.base_url) && !/^https?:\/\/[^\/\s]+/.test(c.corescope.base_url || '')) e.push('CoreScope base URL must start with http:// or https://');
  if (c.corescope.shortener === 'custom' && !/^https:\/\/[^\/\s?#]+[^\s?#]*$/.test(c.corescope.shortener_url || '')) e.push('Custom shortener URL must be an https:// address');
  num(c.corescope.mpath_wait_s, '!mpath wait', 5, 300);
  const nseen = new Set();
  c.notify.targets.forEach((t, i) => {
    const n = 'Notification target ' + (i + 1);
    if (t.kind === 'channel') {
      const k = chanNorm(t.channel);
      if (!k) e.push(n + ': pick a channel');
      else if (prot.has(k)) e.push(n + ': ' + t.channel + ' is protected; the bot never sends there');
      else if (nseen.has('c:' + k)) e.push(n + ': ' + t.channel + ' is listed twice');
      nseen.add('c:' + k);
      if (String(t.region || '').trim().startsWith('$')) e.push(n + ': region must be empty, * or a region name');
    } else if (t.kind === 'dm') {
      if (!/^[0-9a-f]{64}$/i.test(String(t.pubkey || ''))) e.push(n + ': pick the admin from the contact list');
      else if (nseen.has('d:' + t.pubkey.toLowerCase())) e.push(n + ': ' + (t.name || 'admin') + ' is listed twice');
      nseen.add('d:' + String(t.pubkey).toLowerCase());
    }
  });
  num(c.notify.max_per_hour, 'Notifications per hour', 1, 60, true);
  if (c.notify.max_per_hour < c.notify.targets.length) e.push('Notifications per hour must be at least the number of targets (' + c.notify.targets.length + '): each notification goes to all of them');
  if (c.weather.default_country && !/^[A-Za-z]{2}$/.test(c.weather.default_country)) e.push('Default country must be a 2-letter code such as us, gb or de');
  if (c.node.latitude != null) num(c.node.latitude, 'Latitude', -90, 90);
  if (c.node.longitude != null) num(c.node.longitude, 'Longitude', -180, 180);
  if (c.scope.max_hops != null) num(c.scope.max_hops, 'max_hops', 0);
  return e;
}
function validSchedule(s) {
  s = String(s || '').trim();
  if (/^every\s+\d+(\.\d+)?$/i.test(s)) return parseFloat(s.split(/\s+/)[1]) > 0;
  const f = s.split(/\s+/);
  return f.length === 5 && f.every((x) => /^[0-9a-zA-Z*,/\-?]+$/.test(x));
}

function changed(cb) { if (cb) cb(); chrome(); }

/* Which page a top-level config key is edited on (limits is split by key). */
const KEY_TAB = { commands: 'commands', commands_offered: 'commands', announcements: 'announce', weather: 'weather', scope: 'scope', regions: 'scope', nudges: 'scope',
  channels: 'channels', join: 'channels', discovery: 'channels', corescope: 'corescope', bans: 'moderation', admins: 'moderation', auto_ban: 'moderation',
  notify: 'notify', node: 'node', companion: 'node', updates: 'node', setup: 'node', active: 'status', log_level: 'advanced', limits: 'advanced' };
const LIMIT_TAB = { user_cooldown_s: 'moderation', user_max_requests: 'moderation', user_window_s: 'moderation', reply_in_request_region: 'scope' };
const SCOPE_TAB = { channels: 'channels', protected_channels: 'channels' };
function dirtyTabs() {
  const out = new Set();
  if (!cfg || !isDirty()) return out;
  const saved = JSON.parse(savedStr);
  const diff = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
  for (const k of new Set([...Object.keys(cfg), ...Object.keys(saved)])) {
    if (!diff(cfg[k], saved[k])) continue;
    const split = k === 'limits' ? LIMIT_TAB : k === 'scope' ? SCOPE_TAB : null;
    if (split && isObj(cfg[k]) && isObj(saved[k])) {
      for (const j of new Set([...Object.keys(cfg[k]), ...Object.keys(saved[k])])) if (diff(cfg[k][j], saved[k][j])) out.add(split[j] || KEY_TAB[k]);
    } else out.add(KEY_TAB[k] || 'advanced');
  }
  return out;
}
/* The page a validate() message belongs to, from how the message starts. */
const ERR_TAB = [[/^Command /, 'commands'], [/^Announcement /, 'announce'], [/^(Channel |Channels: |Also join)/, 'channels'],
  [/^(Region |Duplicate region|Unscoped reply|max_hops)/, 'scope'], [/^(Admin |Ban |Automatic ban|Refusals|Most answered|Per-sender|user_cooldown)/, 'moderation'],
  [/^Notification/, 'notify'], [/^(CoreScope|Custom shortener|!mpath)/, 'corescope'], [/^Default country/, 'weather'],
  [/^(Companion port|path_hash_bytes|Preamble|Latitude|Longitude)/, 'node']];
const errTab = (msg) => (ERR_TAB.find(([re]) => re.test(msg)) || [0, 'advanced'])[1];

let showProblems = false;
function chrome() {
  const d = isDirty();
  const errs = cfg && d ? validate() : [];
  const dt = dirtyTabs();
  const et = new Set(errs.map(errTab));
  // save bar
  const bar = $('#savebar');
  bar.hidden = !d;
  document.body.classList.toggle('dirty', d);
  bar.classList.toggle('err', errs.length > 0);
  if (d) {
    const where = [...dt].map(tabLabel);
    $('#save-title').textContent = errs.length ? plural(errs.length, 'problem') + ' to fix before you can save' : 'Unsaved changes';
    $('#save-sub').replaceChildren(errs.length
      ? h('button', { type: 'button', class: 'link', 'aria-expanded': String(showProblems), text: showProblems ? 'Hide the list' : 'Show what to fix', onclick: () => { showProblems = !showProblems; chrome(); } })
      : (where.length ? 'In ' + listText(where) + '. ' : '') + 'The bot keeps its saved settings until you save.');
    $('#btn-save').disabled = errs.length > 0;
    const p = $('#problems');
    p.hidden = !(errs.length && showProblems);
    if (!p.hidden) {
      p.replaceChildren(...errs.map((x) => h('li', {},
        h('button', { type: 'button', class: 'link where', text: tabLabel(errTab(x)), onclick: () => go(errTab(x)) }), h('span', { text: x }))));
    }
  } else showProblems = false;
  // sidebar marks
  TABS.forEach(([id]) => {
    const b = $('#tab-' + id);
    if (!b) return;
    const old = b.querySelector('.nav-dot');
    if (old) old.remove();
    if (dt.has(id) || et.has(id)) b.append(h('span', { class: 'nav-dot' + (et.has(id) ? ' err' : ''), role: 'img', 'aria-label': et.has(id) ? 'has a problem' : 'unsaved changes', title: et.has(id) ? 'Has a problem to fix' : 'Unsaved changes' }));
  });
  // bot state
  const st = rt && rt.status ? rt.status.companion : null;
  let cls = 'conn', txt = 'Loading…';
  if (rtState === 'error') { cls += ' bad'; txt = 'Can\'t reach the repeater'; }
  else if (rtState === 'empty') { cls += ' warn'; txt = 'Bot is not running'; }
  else if (rtState === 'ok') {
    if (stale()) { cls += ' warn'; txt = 'Bot stopped reporting'; }
    else if (cfg && cfg.active === false) { cls += ' warn'; txt = 'Turned off: listening only'; }
    else if (st === 'connected') { cls += ' ok'; txt = 'Online and answering'; }
    else { cls += ' warn'; txt = 'Connecting to the radio…'; }
  }
  for (const id of ['#conn', '#conn-m']) { const c = $(id); c.className = cls; if (id === '#conn') c.textContent = txt; else c.setAttribute('aria-label', txt); }
  $('#ver').textContent = rt && rt.version ? 'v' + rt.version : '';
  banner();
  updNotice();
}
const stale = () => rt && rt.timestamp && Date.now() / 1000 - rt.timestamp > STALE_S;
function banner() {
  const b = $('#banner');
  // While an update runs the bot is down on purpose; the update notice says so.
  if (updRunning()) { b.hidden = true; return; }
  let msg = '', cls = 'banner';
  if (rtState === 'error') { msg = 'Can\'t read the bot\'s status: ' + rtError + '. Trying again every 3 seconds.'; cls += ' bad'; }
  else if (rtState === 'empty') { msg = 'The bot is not running, so there is nothing live to show. Start the plugin on openHop\'s Plugins page. You can still change and save settings here.'; cls += ' warn'; }
  else if (rtState === 'ok' && stale()) { msg = 'The bot last reported ' + ago(rt.timestamp) + '. It may have stopped; what you see here is from then.'; cls += ' warn'; }
  b.hidden = !msg; b.className = cls; b.textContent = msg;
}

// ---------------------------------------------------------------- form builders
function field(label, control, hint, cls) {
  return h('label', { class: 'field ' + (cls || '') }, h('span', { class: 'lbl', text: label }), control, hint ? h('small', { text: hint }) : null);
}
function textIn(obj, key, o = {}) {
  const el = h('input', { type: o.type || 'text', class: o.mono ? 'mono' : '', placeholder: o.ph, autocomplete: 'off', spellcheck: 'false',
    list: o.list, min: o.min, max: o.max, step: o.step, 'aria-label': o.aria });
  el.value = obj[key] == null ? '' : obj[key];
  el.addEventListener('input', () => {
    let v = el.value;
    if (o.num) v = v === '' ? (o.nullable ? null : '') : Number(v);
    else if (o.nullable && v === '') v = null;
    obj[key] = v;
    const bad = o.num && v !== null && (typeof v !== 'number' || !isFinite(v));
    el.setAttribute('aria-invalid', bad ? 'true' : 'false');
    changed(o.onchange);
  });
  return el;
}
function numIn(obj, key, o = {}) { return textIn(obj, key, { ...o, type: 'number', num: true, step: o.step || 'any' }); }
function check(label, obj, key, o = {}) {
  const el = h('input', { type: 'checkbox', checked: !!obj[key] });
  el.addEventListener('change', () => { obj[key] = el.checked; changed(o.onchange); });
  return h('label', { class: 'chk' }, el, h('span', { text: label }));
}
function sel(obj, key, opts, o = {}) {
  const el = h('select', {}, opts.map(([v, l]) => h('option', { value: v, text: l })));
  el.value = obj[key] == null ? '' : String(obj[key]);
  el.addEventListener('change', () => { obj[key] = o.map ? o.map(el.value) : el.value; changed(o.onchange); });
  return el;
}
function datalist(id, vals) { return h('datalist', { id }, [...new Set(vals)].map((v) => h('option', { value: v }))); }
function byteCounter(getText) {
  const s = h('span', { class: 'counter-bytes' });
  const upd = () => {
    const n = bytes(getText());
    s.textContent = n + ' / ' + MAX_BYTES + ' bytes' + (n > MAX_BYTES ? ' (over: will be truncated on air)' : '');
    s.classList.toggle('over', n > MAX_BYTES);
  };
  upd();
  return [s, upd];
}
function textarea(obj, key, o = {}) {
  const el = h('textarea', { class: 'mono', rows: o.rows || 3, spellcheck: 'false', 'aria-label': o.aria });
  el.value = obj[key] ?? '';
  el.addEventListener('input', () => { obj[key] = el.value; changed(o.onchange); });
  return el;
}

/* chips: edits array `arr` in place. `inherit` is shown as a muted chip when the array is empty. */
function chips(arr, o = {}) {
  const wrap = h('div', { class: 'chips' });
  const id = 'dl' + (++uid);
  const inp = h('input', { placeholder: o.ph || 'Add and press Enter', list: id, 'aria-label': o.aria || 'Add value', autocomplete: 'off' });
  const render = () => {
    wrap.replaceChildren();
    if (!arr.length && o.inherit) wrap.append(h('span', { class: 'chip inherit', text: 'inherits: ' + (typeof o.inherit === 'function' ? o.inherit() : o.inherit) }));
    arr.forEach((v, i) => wrap.append(h('span', { class: 'chip' }, v,
      h('button', { type: 'button', 'aria-label': 'Remove ' + v, text: '×', onclick: () => { arr.splice(i, 1); render(); changed(o.onchange); } }))));
    wrap.append(inp, datalist(id, (o.suggest ? o.suggest() : []).filter((s) => !arr.includes(s))));
  };
  const add = () => {
    const v = inp.value.trim().replace(/,$/, '');
    inp.value = '';
    if (v && !arr.includes(v)) { arr.push(v); render(); changed(o.onchange); inp.focus(); }
  };
  inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ',') { ev.preventDefault(); add(); } else if (ev.key === 'Backspace' && !inp.value && arr.length) { arr.pop(); render(); changed(o.onchange); inp.focus(); } });
  inp.addEventListener('change', add);
  render();
  return wrap;
}

/* A position as a link to it on OpenStreetMap, or '' when there is none. */
function mapLink(lat, lon, label) {
  if (lat == null || lon == null || (Math.abs(lat) < 1e-6 && Math.abs(lon) < 1e-6)) return '';
  const la = Number(lat).toFixed(5), lo = Number(lon).toFixed(5);
  return h('a', { href: 'https://www.openstreetmap.org/?mlat=' + la + '&mlon=' + lo + '#map=14/' + la + '/' + lo,
    target: '_blank', rel: 'noopener', title: 'Open on OpenStreetMap', text: label || (Number(lat).toFixed(4) + ', ' + Number(lon).toFixed(4)) });
}
const channelNames = () => [...(cfg.channels || []).map((c) => c.name).filter(Boolean)];
const chanNorm = (n) => String(n || '').trim().replace(/^#/, '').trim().toLowerCase();
const regionNames = () => [...(cfg.regions || [])];

// ---------------------------------------------------------------- actions (mailbox)
async function waitResult(id, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 700));
    await fetchRuntime();
    const res = rt && rt.mailbox && rt.mailbox.results && rt.mailbox.results[id];
    if (res !== undefined) { chrome(); return res; }
  }
  return null;
}
/* A read-only action (a search): sent with the last saved config, so unsaved
 * edits are neither saved nor lost, and no confirmation is needed. */
async function runQuery(action, args, o = {}) {
  try {
    const payload = await fetchConfig();
    const id = 'q-' + Math.floor(Date.now() / 1000) + '-' + Math.random().toString(36).slice(2, 6);
    payload._cmd = { id, action, args: args || {} };
    await postConfig(payload);
    return { id, result: await waitResult(id, o.timeout || 10000) };
  } catch (e) {
    if (!e.auth) toast('Action failed: ' + e.message, true);
    return null;
  }
}
/* Returns {id, result|null} or null when aborted/failed. */
async function runAction(action, args, o = {}) {
  if (o.readOnly) return runQuery(action, args, o);
  try {
    if (isDirty()) {
      const errs = validate();
      if (errs.length) { toast('Fix the listed problems first; this action also saves your edits.', true); return null; }
      if (!(await confirmDialog({ title: 'Save your changes too?', body: 'This runs on the bot, which reads the saved settings. Your unsaved changes are saved along with it.', confirm: 'Save and continue' }))) return null;
    }
    const wasDirty = isDirty();
    const base = wasDirty ? clone(cfg) : await fetchConfig();
    const id = 'c-' + Math.floor(Date.now() / 1000) + '-' + Math.random().toString(36).slice(2, 6);
    const payload = clone(base);
    payload._cmd = { id, action, args: args || {} };
    await postConfig(payload);
    delete base._cmd;
    // Keep the live cfg object: rendered controls hold references into it.
    const external = !wasDirty && JSON.stringify(base) !== JSON.stringify(cfg);
    if (external) cfg = base;
    savedStr = JSON.stringify(cfg);
    if (external) draw(); else chrome();
    const result = await waitResult(id, o.timeout || 10000);
    return { id, result };
  } catch (e) {
    toast('Action failed: ' + e.message, true);
    return null;
  }
}
function resultNode(r) {
  if (!r) return h('div', { class: 'result' }, h('b', { text: 'No result after 10 s. ' }), 'The bot may not be running; the command stays queued in config.');
  return h('div', { class: 'result' }, h('pre', { text: JSON.stringify(r.result, null, 2) }));
}
