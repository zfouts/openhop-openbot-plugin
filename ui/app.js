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

// Sections, grouped by what you come to do.
const NAV = [
  ['Monitor', [['status', 'Status'], ['activity', 'Activity'], ['usage', 'Usage'], ['nodes', 'Nodes']]],
  ['Replies', [['commands', 'Commands'], ['announce', 'Announcements'], ['weather', 'Weather'], ['send', 'Send']]],
  ['Mesh', [['scope', 'Scope & Regions'], ['channels', 'Channels'], ['corescope', 'CoreScope']]],
  ['Safety', [['moderation', 'Moderation'], ['notify', 'Notifications']]],
  ['System', [['node', 'Node'], ['advanced', 'Advanced'], ['about', 'About']]],
];
const TABS = NAV.flatMap(([, items]) => items);

let cfg = null;          // working copy
let savedStr = '';       // JSON of last loaded/saved config
let rt = null;           // runtime object ({} when empty)
let rtState = 'loading'; // loading | ok | empty | error
let rtError = '';
let curTab = 'status';
let view = null;         // {el, refresh?}
let authRequired = false;
let lastReplyTA = null;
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
function clock(ts) { return new Date(ts * 1000).toLocaleTimeString([], { hour12: false }); }

let toastTimer = null;
function toast(msg, bad) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'toast' + (bad ? ' error' : ''); t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, bad ? 7000 : 3500);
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
  $('#view').hidden = on;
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
function chrome() {
  const d = isDirty();
  const errs = cfg ? validate() : [];
  $('#dirty').hidden = !d;
  $('#btn-save').disabled = !d;
  $('#btn-revert').disabled = !d;
  const p = $('#problems');
  if (errs.length && d) {
    p.hidden = false;
    p.replaceChildren(h('b', { text: errs.length + (errs.length === 1 ? ' problem' : ' problems') + ' to fix before saving' }), h('ul', {}, errs.map((x) => h('li', { text: x }))));
  } else p.hidden = true;
  // connection pill
  const conn = $('#conn');
  const st = rt && rt.status ? rt.status.companion : null;
  let cls = 'pill', txt = 'Loading';
  if (rtState === 'error') { cls += ' bad'; txt = 'API error'; }
  else if (rtState === 'empty') { cls += ' warn'; txt = 'Bot not running'; }
  else if (rtState === 'ok') {
    if (stale()) { cls += ' warn'; txt = 'Bot not updating'; }
    else if (st === 'connected') { cls += ' ok'; txt = 'Companion connected'; }
    else { cls += ' warn'; txt = 'Companion ' + (st || 'unknown'); }
  }
  conn.className = cls; conn.textContent = txt;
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
  if (rtState === 'error') { msg = 'Cannot read runtime: ' + rtError + '. Retrying every 3 s.'; cls += ' bad'; }
  else if (rtState === 'empty') { msg = 'No runtime data yet. The plugin is probably not running, or has not written runtime.json. You can still edit and save the configuration.'; cls += ' warn'; }
  else if (rtState === 'ok' && stale()) { msg = 'The bot last wrote runtime data ' + ago(rt.timestamp) + '. It may have stopped; values below are stale.'; cls += ' warn'; }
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
      if (!confirm('You have unsaved edits. This action saves the whole configuration together with it.\n\nOK = save edits and run "' + action + '"\nCancel = do nothing')) return null;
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

// ---------------------------------------------------------------- updates
// openHop's plugin manager does the work. GET /api/plugins/updates asks GitHub for
// the latest full release (never a pre-release) of the repository recorded in the
// plugin's state.json and compares versions the way pip does. POST
// /api/plugins/update downloads that release's wheel, stops the bot, installs it
// and starts it again; settings and data are kept.
let upd = { state: 'idle', info: null, error: '', at: 0 }; // idle | checking | ok | error
let run = null; // {phase: installing | restarting | done | failed, target, started, error}

const updRunning = () => !!run && run.phase !== 'failed';
const updAvailable = () => upd.state === 'ok' && !!upd.info && !!upd.info.updateAvailable && !!upd.info.latestVersion;
const safeUrl = (u) => (typeof u === 'string' && /^https:\/\/github\.com\//.test(u) ? u : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const runningVersion = () => (rt && rt.version) || (upd.info && upd.info.installedVersion) || null;

/* -1 / 0 / 1 for X.Y.Z[+local] strings; a +local build sorts above its base, as in pip. */
function cmpVer(a, b) {
  const parse = (v) => { const [base, local] = String(v || '').replace(/^v/, '').split('+'); return [base.split(/[.-]/).map((x) => parseInt(x, 10) || 0), !!local]; };
  const [x, xl] = parse(a), [y, yl] = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0) ? 1 : -1;
  }
  return xl === yl ? 0 : xl ? 1 : -1;
}

/* Rebuild el only when sig changes, so buttons are not swapped out under the pointer. */
function paint(el, sig, build) {
  if (el._sig === sig) return;
  el._sig = sig;
  build();
}

function updRedraw() {
  chrome();
  if (curTab === 'status' && view && view.refresh) view.refresh();
}

async function checkUpdates(force) {
  if (updRunning()) return;
  upd = { ...upd, state: 'checking' };
  updRedraw();
  try {
    const r = await api('GET', API_UPDATES + '?id=' + encodeURIComponent(PLUGIN_ID) + (force ? '&refresh=1' : ''));
    upd = { state: 'ok', info: r, error: '', at: Date.now() / 1000 };
  } catch (e) {
    upd = { state: e.auth ? 'idle' : 'error', info: null, error: e.message, status: e.status || 0, at: Date.now() / 1000 };
  }
  updRedraw();
}

async function startUpdate() {
  if (!updAvailable() || updRunning()) return;
  if (isDirty()) { toast('Save or revert your edits first: the page reloads after the update.', true); return; }
  const target = upd.info.latestVersion;
  if (!confirm('Update OpenBot from ' + (runningVersion() || '?') + ' to ' + target + '?\n\n'
    + 'openHop downloads the release from GitHub, stops the bot, installs it and starts it again. '
    + 'The bot does not answer commands for about a minute. Settings and data are kept.')) return;
  run = { phase: 'installing', target, started: Date.now() / 1000 };
  updRedraw();
  let lost = false;
  try {
    await api('POST', API_UPDATE, { id: PLUGIN_ID, version: target });
  } catch (e) {
    if (e.auth) { run = null; updRedraw(); return; }
    // A gateway timeout or dropped connection does not stop the install: keep watching the bot.
    lost = !!e.network || e.status === 502 || e.status === 504 || e.outcome === 'unknown';
    if (!lost) { run = { phase: 'failed', target, error: e.message }; updRedraw(); return; }
  }
  run.phase = 'restarting';
  updRedraw();
  const deadline = Date.now() + (lost ? 15 * 60 : 3 * 60) * 1000;
  while (Date.now() < deadline) {
    await sleep(2000);
    await fetchRuntime();
    if (rtState === 'ok' && rt.version === target && !stale()) {
      run.phase = 'done';
      updRedraw();
      await sleep(1000);
      location.reload(); // the page itself ships in the new release
      return;
    }
    chrome();
  }
  run = { phase: 'failed', target, error: 'the bot has not reported version ' + target + ' yet. Check the plugin log on the Plugins page.' };
  updRedraw();
}

/* One-line notice above every tab: an update is available, running, or failed. */
function updNotice() {
  const n = $('#update');
  const secs = run && run.started ? Math.round(Date.now() / 1000 - run.started) : 0;
  const i = upd.info || {};
  const sig = JSON.stringify([run && run.phase, run && run.error, updAvailable() && i.latestVersion, runningVersion(), run && run.phase !== 'failed' ? secs : 0]);
  paint(n, sig, () => {
    const show = (cls, ...kids) => { n.className = 'banner update ' + cls; n.replaceChildren(...kids); n.hidden = false; };
    const elapsed = h('span', { class: 'muted', 'aria-hidden': 'true', text: ' (' + secs + ' s)' });
    if (run && run.phase === 'installing') return show('busy', h('b', { text: 'Updating to ' + run.target + '.' }), ' openHop is downloading and installing the release; the bot is offline meanwhile.', elapsed);
    if (run && run.phase === 'restarting') return show('busy', h('b', { text: 'Updating to ' + run.target + '.' }), ' Waiting for the bot to start the new version.', elapsed);
    if (run && run.phase === 'done') return show('ok', h('b', { text: 'Updated to ' + run.target + '.' }), ' Reloading the page.');
    if (run && run.phase === 'failed') {
      return show('bad', h('span', {}, h('b', { text: 'Update to ' + run.target + ' failed: ' }), run.error),
        h('button', { type: 'button', class: 'sm', text: 'Try again', onclick: () => { run = null; startUpdate(); } }),
        h('button', { type: 'button', class: 'sm', text: 'Dismiss', onclick: () => { run = null; updRedraw(); } }));
    }
    if (updAvailable()) {
      const url = safeUrl(i.releaseUrl);
      return show('', h('span', {}, h('b', { text: 'OpenBot ' + i.latestVersion + ' is available' }), ' (running ' + (runningVersion() || '?') + ').'),
        url ? h('a', { href: url, target: '_blank', rel: 'noopener', text: 'Release notes' }) : null,
        h('button', { type: 'button', class: 'sm primary', text: 'Update now', onclick: startUpdate }));
    }
    n.hidden = true;
    n.replaceChildren();
  });
}

/* Status tab card. */
function updCard(box) {
  const i = upd.info || {};
  const running = runningVersion();
  const auto = cfg && cfg.updates && cfg.updates.auto === true;
  const ast = (rt && rt.update && rt.update.auto_state) || null;
  const sig = JSON.stringify([upd, run && run.phase, running, auto, ast]);
  paint(box, sig, () => {
    const pill = (t, c) => h('span', { class: 'pill ' + (c || ''), text: t });
    const latest = i.latestVersion ? (i.releaseTag || 'v' + i.latestVersion) : null;
    const url = safeUrl(i.releaseUrl);
    let state = pill('Checking'), hint = null, notes = null;
    if (updRunning()) state = pill('Updating', 'warn');
    else if (upd.state === 'error') {
      state = pill('Check failed', 'bad');
      hint = /not in catalogue/i.test(upd.error || '')
        ? 'openHop treats this plugin as a catalogue install, but OpenBot is not in its catalogue. This happens after '
          + 'a one-click update when state.json has no "source". Set "source": "local" in the plugin\'s state.json '
          + '(see "Updating" in docs/SETUP.md), then check again.'
        : upd.status === 404
          ? 'GitHub did not find the repository or its releases. openHop asks GitHub without signing in, so a private '
            + 'repository looks the same as a missing one: update checks and one-click updates need a public repository.'
          : 'Could not check for updates: ' + upd.error + '.';
    }
    else if (upd.state === 'ok' && !i.repository) {
      state = pill('Unavailable');
      hint = 'openHop does not know which GitHub repository this plugin comes from, because it was installed from an uploaded wheel '
        + 'rather than the openHop catalogue. Add "repository": "' + REPO + '" and "source": "local" to the plugin\'s '
        + 'state.json once (see "Updating" in docs/SETUP.md); later installs keep both.';
    } else if (updAvailable()) {
      state = pill('Update available', 'warn');
      if (i.releaseNotes) notes = h('div', {}, h('p', { class: 'small muted', style: 'margin:8px 0 4px', text: 'What\'s new in ' + latest }), h('pre', { class: 'notes', text: i.releaseNotes }));
    } else if (upd.state === 'ok' && i.latestVersion) {
      state = pill('Up to date', 'ok');
      if (running && cmpVer(running, i.latestVersion) > 0) hint = 'Running ' + running + ', newer than the latest release ' + latest + '.';
    } else if (upd.state === 'ok') { state = pill('No releases'); hint = 'The repository has no published release yet.'; }
    const kv = (pairs) => h('dl', { class: 'kv' }, pairs.map(([k, v]) => [h('dt', { text: k }), v instanceof Node ? h('dd', {}, v) : h('dd', { text: v == null || v === '' ? '-' : String(v) })]));
    box.replaceChildren(h('div', { class: 'card' }, h('h3', { text: 'Updates' }),
      h('p', {}, state),
      kv([['Running', running ? 'v' + running : null], ['Latest release', latest], ['Checked', upd.at ? clock(upd.at) : null]]),
      hint ? h('p', { class: 'hint', style: 'margin-top:8px', text: hint }) : null,
      notes,
      h('div', { style: 'margin-top:8px' }, check('Install new releases automatically', cfg.updates, 'auto', { onchange: () => paint(box, '', () => {}) })),
      h('p', { class: 'hint', text: auto
        ? 'The bot checks GitHub every 6 hours. A new release is downloaded, its SHA-256 checked against the checksums GitHub publishes, and only then installed and restarted. Save to apply.'
        : 'Off: you update with the button. On: the bot installs new releases itself, after checking their SHA-256.' }),
      ast ? h('p', { class: 'small ' + (ast.state === 'failed' ? 'bad' : 'muted'), text: 'Automatic update to v' + ast.version + ': ' + ast.state + (ast.error ? ' (' + ast.error + ')' : '') + (ast.at ? ', ' + ago(ast.at) : '') }) : null,
      h('div', { class: 'row', style: 'margin-top:8px' },
        updAvailable() && !updRunning() ? h('button', { type: 'button', class: 'primary', text: 'Update to v' + i.latestVersion, onclick: startUpdate }) : null,
        url ? h('a', { href: url, target: '_blank', rel: 'noopener', text: 'Release notes' }) : null,
        h('span', { class: 'grow' }),
        h('button', { type: 'button', text: 'Check again', disabled: upd.state === 'checking' || updRunning(), onclick: () => checkUpdates(true) }))));
  });
}

// ---------------------------------------------------------------- tab: status
function tabStatus() {
  const body = h('div');
  const clear = h('button', { type: 'button', text: 'Clear cooldowns', onclick: async () => {
    clear.disabled = true;
    const r = await runAction('clear_cooldowns', {});
    clear.disabled = false;
    if (r) toast(r.result ? 'Cleared ' + (r.result.cleared ?? 0) + ' cooldowns' : 'Queued; no result yet', !r.result);
  } });
  const advert = (flood) => async (ev) => {
    if (flood && !confirm('Send a flood advert? It is repeated across the whole mesh, so use it sparingly.')) return;
    const b = ev.currentTarget;
    b.disabled = true;
    const r = await runAction('advert', { flood });
    b.disabled = false;
    if (!r) return;
    const res = r.result;
    if (!res) toast('Queued; the bot did not answer yet. Is it running?', true);
    else if (!res.ok) toast('Advert failed: ' + (res.error || 'unknown error'), true);
    else if (!res.sent) toast('The radio did not send the advert.', true);
    else toast(res.flood ? 'Advert sent to the whole mesh' : 'Advert sent to neighbours');
  };
  const advertBox = h('div', { class: 'row advert' }, h('span', { class: 'muted', text: 'Send advert:' }),
    h('button', { type: 'button', text: 'Advert to neighbours', onclick: advert(false) }),
    h('button', { type: 'button', text: 'Advert to whole mesh', onclick: advert(true) }));
  const updBox = h('div'); // kept across refreshes; updCard repaints it only when its data changes
  const compBox = h('div');
  if (!ident.list && !ident.error) loadIdentities().then(() => companionCard(compBox));
  const refresh = () => {
    updCard(updBox);
    if (!ident.busy) companionCard(compBox);
    const s = (rt && rt.status) || {};
    const empty = !rt || !Object.keys(rt).length;
    const c = (rt && rt.counters) || {};
    const kv = (pairs) => h('dl', { class: 'kv' }, pairs.map(([k, v]) => [h('dt', { text: k }), v instanceof Node ? h('dd', {}, v) : h('dd', { text: v == null || v === '' ? '-' : String(v) })]));
    const pill = (txt, good) => h('span', { class: 'pill ' + (good === true ? 'ok' : good === false ? 'warn' : ''), text: txt });
    const seen = (rt && rt.regions_seen) || {};
    const max = Math.max(1, ...Object.values(seen).map(Number));
    const names = { '*': '* unscoped', '?': '? unknown', direct: 'direct' };
    body.replaceChildren(
      compBox,
      h('div', { class: 'grid three' },
        h('div', { class: 'card' }, h('h3', { text: 'Node' }),
          kv([['Name', s.node_name], ['Key', s.pubkey ? s.pubkey.slice(0, 8) + '…' + s.pubkey.slice(-8) : null], ['Position', mapLink(s.latitude, s.longitude) || null], ['Radio', s.radio ? radioLabel(s.radio) : null]])),
        h('div', { class: 'card' }, h('h3', { text: 'CoreScope' }),
          h('p', {}, pill(cfg.corescope.enabled ? 'on' : 'off', cfg.corescope.enabled ? true : undefined)),
          h('p', { class: 'hint', text: cfg.corescope.enabled ? (cfg.corescope.base_url || 'No base URL set.') + ' · links via ' + shortenerLabel(cfg.corescope) + (hasMpath() ? ' · !mpath on' : '') + (cfg.corescope.regions !== false ? ' · region list on' : ' · region list off') : '!path replies with hop hashes only; !mpath is silent; no CoreScope region list.' })),
        updBox),
      airtimeCard(rt && rt.tx),
      h('div', { class: 'card' }, h('h3', { text: 'Counters' }),
        h('div', { class: 'counters' }, Object.entries(c).map(([k, v]) => h('div', { class: 'counter' }, h('b', { text: String(v) }), h('span', { text: k }))))),
      h('div', { class: 'grid wide' },
        h('div', { class: 'card' }, h('h3', { text: 'Channel slots' }),
          (rt && rt.channels && rt.channels.length)
            ? h('div', { class: 'row' }, rt.channels.map((ch) => h('span', { class: 'pill ' + (ch.ok ? 'ok' : 'bad'), title: ch.ok ? 'Provisioned on the radio' : 'Not provisioned or key mismatch' }, '#' + ch.idx + ' ' + ch.name + (ch.ok ? ' ok' : ' not ok'))))
            : h('p', { class: 'muted', text: 'No channel slot data.' })),
        h('div', { class: 'card' }, h('h3', { text: 'Requests by region' }),
          Object.keys(seen).length
            ? Object.entries(seen).sort((a, b) => b[1] - a[1]).map(([k, v]) => h('div', { class: 'bar' }, h('span', { class: 'mono', text: names[k] || k }), h('i', { style: 'width:' + Math.round((v / max) * 100) + '%' }), h('span', { text: String(v) })))
            : h('p', { class: 'muted', text: 'No requests seen yet.' }))));
  };
  refresh();
  return { el: h('div', {}, h('div', { class: 'row status-actions', style: 'margin-bottom:8px' }, advertBox, h('span', { class: 'grow' }), clear), body), refresh };
}

// ---------------------------------------------------------------- tab: commands
const openCmds = new WeakSet();
function inheritChannels() {
  const s = cfg.scope.channels;
  return s.length ? s.join(', ') : 'all channels except protected (' + (cfg.scope.protected_channels.join(', ') || 'none') + ')';
}
const inheritRegions = () => (cfg.scope.regions.length ? cfg.scope.regions.join(', ') : 'any region');

const NUDGE_TEXT = '@[{sender}] your message had no region, so it flooded the whole mesh. Set a region in your app to keep it local.';
// Default commands added after 1.2: saved command lists replace the defaults, so
// configs saved before a command existed lack it. The button offers whichever are missing.
const NEW_CMDS = [
  [/\{about\b/, { id: 'about', enabled: true, trigger: '!about', description: 'What this bot is and the version it runs', reply: '{about}', channels: [], regions: [], dm: null, cooldown_s: 30 }],
  [/\{region_check\b/, { id: 'region', enabled: true, trigger: '!region', description: 'Whether your message carried a region', reply: '{region_check}', channels: [], regions: [], dm: null, cooldown_s: 30 }],
  [/\{me\b/, { id: 'me', enabled: true, trigger: '!me', description: 'What this bot knows about you', reply: '{me}', channels: [], regions: [], dm: null, cooldown_s: 30 }],
];
const missingCmds = () => NEW_CMDS.filter(([re]) => !cfg.commands.some((m) => re.test(m.reply || ''))).map(([, c]) => c);
function aliasField(m) {
  // Only write m.aliases once the operator adds one, so opening a card is not an edit.
  const al = Array.isArray(m.aliases) ? m.aliases : typeof m.aliases === 'string' ? m.aliases.split(',').map((x) => x.trim()).filter(Boolean) : [];
  return h('div', { class: 'field' }, h('span', { class: 'lbl', text: 'Aliases' }),
    chips(al, { aria: 'Add alias for ' + (m.id || 'command'), ph: '!p', onchange: () => { m.aliases = al; } }),
    h('small', { text: 'Other triggers for this command. They share its cooldown and usage; {help} lists only the trigger.' }));
}
function tabCommands() {
  const list = h('div');
  const fires = new Map();
  const builtins = h('div', { class: 'builtins' });
  const rtFor = (id) => (rt && rt.commands || []).find((x) => x.id === id) || {};

  function insertToken(name) {
    const tok = '{' + name + '}';
    const ta = lastReplyTA && document.body.contains(lastReplyTA) ? lastReplyTA : null;
    if (!ta) { toast('Click into a reply template first, then pick a token.', true); return; }
    const a = ta.selectionStart ?? ta.value.length, b = ta.selectionEnd ?? a;
    ta.setRangeText(tok, a, b, 'end');
    ta.dispatchEvent(new Event('input'));
    ta.focus();
  }
  function renderBuiltins() {
    const bi = (rt && rt.builtins) || [];
    builtins.replaceChildren(...(bi.length ? bi.map((b) => h('button', { type: 'button', class: 'sm', title: b.help || '', onclick: () => insertToken(b.name), text: '{' + b.name + '}' }))
      : [h('span', { class: 'muted', text: 'Builtin list appears once the bot is running. See docs/TEMPLATES.md.' })]));
    return bi;
  }

  function card(m, i) {
    const sum = h('summary');
    const fireEl = h('span', { class: 'muted small' });
    const upd = () => {
      d.classList.toggle('off', !m.enabled);
      const r = rtFor(m.id);
      sum.replaceChildren(h('span', { class: 'trig', text: m.trigger || '(no trigger)' }), h('span', { class: 'muted', text: m.id }),
        h('span', { class: 'pill ' + (m.enabled ? 'ok' : ''), text: m.enabled ? 'on' : 'off' }),
        h('span', { class: 'muted small grow', text: m.description || '' }), fireEl);
      fireEl.textContent = r.fires != null ? r.fires + ' fires, last ' + ago(r.last_fired) : '';
      fires.set(m, upd);
    };
    const d = h('details', { class: 'cmd' }, sum);
    if (openCmds.has(m)) d.open = true;
    d.addEventListener('toggle', () => { d.open ? openCmds.add(m) : openCmds.delete(m); });
    const [cnt, updCnt] = byteCounter(() => m.reply);
    const ta = textarea(m, 'reply', { rows: 3, aria: 'Reply template for ' + m.id, onchange: updCnt });
    ta.addEventListener('focus', () => { lastReplyTA = ta; });
    const dm = sel(m, 'dm', [['', 'Inherit (' + (cfg.scope.allow_dm ? 'yes' : 'no') + ')'], ['true', 'Yes, answer DMs'], ['false', 'No, ignore DMs']],
      { map: (v) => (v === '' ? null : v === 'true') });
    dm.value = m.dm == null ? '' : String(m.dm);
    const yl = sel(m, 'yield', [['', 'Default (' + (OWN_VIEW.has(m.id) ? 'no' : 'yes') + ')'], ['true', 'Yes, stand down'], ['false', 'No, always answer']],
      { map: (v) => (v === '' ? null : v === 'true') });
    yl.value = m.yield == null ? '' : String(m.yield);
    const mv = (delta) => () => { const j = i + delta; if (j < 0 || j >= cfg.commands.length) return; [cfg.commands[i], cfg.commands[j]] = [cfg.commands[j], cfg.commands[i]]; openCmds.add(m); changed(); renderList(); };
    d.append(h('div', { class: 'body stack' },
      h('div', { class: 'grid' },
        field('Trigger', textIn(m, 'trigger', { mono: true, ph: '!name', onchange: upd })),
        field('ID', textIn(m, 'id', { mono: true, onchange: upd }), 'Unique; used for stats and announce/test.'),
        field('Cooldown (seconds)', numIn(m, 'cooldown_s', { min: 0 }), 'Per requester, on every channel and region.'),
        h('div', {}, check('Enabled', m, 'enabled', { onchange: upd }))),
      field('Description', textIn(m, 'description', { onchange: upd }), 'Shown by {help}.'),
      aliasField(m),
      h('label', { class: 'field' }, h('span', { class: 'lbl', text: 'Reply template' }), ta,
        h('small', {}, cnt, ' \u00b7 Counts the template text; the rendered reply is capped at ' + MAX_BYTES + ' bytes on air.')),
      h('div', { class: 'grid' },
        h('div', { class: 'field' }, h('span', { class: 'lbl', text: 'Channels' }), chips(m.channels, { suggest: channelNames, inherit: inheritChannels, aria: 'Add channel', ph: 'Channel name' })),
        h('div', { class: 'field' }, h('span', { class: 'lbl', text: 'Regions (* = unscoped)' }), chips(m.regions, { suggest: () => ['*', ...regionNames()], inherit: inheritRegions, aria: 'Add region', ph: '#region or *' })),
        field('Direct messages', dm),
        field('Yield to other bots', yl, 'Skip the reply when another node answers @[sender] first. Replies that yield wait a little per hop, so the nearest bot answers.')),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'sm', text: 'Move up', disabled: i === 0, onclick: mv(-1) }),
        h('button', { type: 'button', class: 'sm', text: 'Move down', disabled: i === cfg.commands.length - 1, onclick: mv(1) }),
        h('button', { type: 'button', class: 'sm', text: 'Duplicate', onclick: () => {
          const c = clone(m); let n = 2;
          while (cfg.commands.some((x) => x.id === m.id + '-' + n)) n++;
          c.id = m.id + '-' + n; c.trigger = (m.trigger || '!cmd') + n;
          cfg.commands.splice(i + 1, 0, c); openCmds.add(c); changed(); renderList();
        } }),
        h('button', { type: 'button', class: 'sm danger', text: 'Delete', onclick: () => {
          if (!confirm('Delete command "' + m.id + '"?')) return;
          cfg.commands.splice(i, 1); changed(); renderList();
        } }))));
    upd();
    return d;
  }
  function renderList() {
    fires.clear();
    const miss = missingCmds();
    addNew.hidden = !miss.length;
    addNew.textContent = 'Add ' + miss.map((c) => c.trigger).join(', ');
    list.replaceChildren(...(cfg.commands.length ? cfg.commands.map(card) : [h('p', { class: 'muted', text: 'No commands defined. Add one to get started.' })]));
  }
  function refresh() { fires.forEach((f) => f()); renderBuiltins(); }

  const add = h('button', { type: 'button', class: 'primary', text: 'Add command', onclick: () => {
    let n = 1; while (cfg.commands.some((x) => x.id === 'cmd' + n)) n++;
    const m = { id: 'cmd' + n, enabled: true, trigger: '!cmd' + n, description: '', reply: '', channels: [], regions: [], dm: null, cooldown_s: 10 };
    cfg.commands.push(m); openCmds.add(m); changed(); renderList();
    list.lastElementChild.querySelector('input').focus();
  } });
  const addNew = h('button', { type: 'button', class: 'sm', title: 'Commands new since your commands were saved', onclick: () => {
    const taken = (c) => cfg.commands.some((m) => m.id === c.id || [m.trigger, ...(Array.isArray(m.aliases) ? m.aliases : [])]
      .some((t) => String(t || '').trim().toLowerCase() === c.trigger));
    const added = [], clash = [];
    missingCmds().forEach((c) => { if (taken(c)) clash.push(c); else { cfg.commands.push(clone(c)); added.push(c.trigger); } });
    if (added.length) { changed(); renderList(); }
    const msg = (added.length ? 'Added ' + added.join(', ') + '. Save to apply.' : '')
      + (clash.length ? ' ' + clash.map((c) => 'A command already uses the ID "' + c.id + '" or trigger ' + c.trigger + '; set its reply to ' + c.reply + '.').join(' ') : '');
    toast(msg.trim(), !added.length);
  } });

  // test box
  const T = { text: '!ping', channel: channelNames()[0] || 'dm', sender: 'alice', region: '*', hops: '' };
  const tres = h('div', { 'aria-live': 'polite' });
  const chSel = h('select', { 'aria-label': 'Test channel' }, [...channelNames(), 'dm'].map((v) => h('option', { value: v, text: v === 'dm' ? 'Direct message' : v })));
  chSel.value = T.channel; chSel.addEventListener('change', () => { T.channel = chSel.value; });
  const rgSel = h('select', { 'aria-label': 'Test region' }, [...['*', ...regionNames(), '?', 'direct']].map((v) => h('option', { value: v, text: v })));
  rgSel.value = T.region; rgSel.addEventListener('change', () => { T.region = rgSel.value; });
  const tb = h('button', { type: 'button', text: 'Run test', onclick: async () => {
    tb.disabled = true; tres.replaceChildren(h('p', { class: 'muted', text: 'Waiting for the bot...' }));
    const args = { text: T.text, channel: T.channel, sender: T.sender, region: T.region };
    if (T.hops.trim()) args.hops = T.hops.trim();
    const r = await runAction('test', args);
    tb.disabled = false;
    if (!r) { tres.replaceChildren(); return; }
    const res = r.result;
    if (res && 'matched' in res) {
      tres.replaceChildren(h('div', { class: 'result' },
        h('p', {}, h('b', { text: res.matched ? 'Matched: ' + res.matched : 'No command matched' }), res.reason ? ' (' + res.reason + ')' : ''),
        res.reply ? h('p', { class: 'mono', text: res.reply }) : null,
        res.reply ? h('span', { class: 'counter-bytes', text: bytes(res.reply) + ' bytes' + ((res.parts || []).length > 1 ? ', sent as ' + res.parts.length + ' parts:' : '') }) : null,
        (res.parts || []).length > 1 ? h('ol', { class: 'mono' }, res.parts.map((p) => h('li', { text: p }))) : null,
        res.nudge ? h('p', {}, h('b', { text: 'Unscoped reply: ' }), h('span', { class: 'mono', text: res.nudge }), h('span', { class: 'muted', text: '  (sent only when the message is heard as a plain, unscoped flood)' })) : null));
    } else tres.replaceChildren(resultNode(r));
  } });
  const tin = (k, lbl, o = {}) => { const el = h('input', { class: o.mono ? 'mono' : '', placeholder: o.ph, autocomplete: 'off' }); el.value = T[k]; el.addEventListener('input', () => { T[k] = el.value; }); return field(lbl, el, o.hint); };

  const el = h('div', {},
    h('div', { class: 'row', style: 'margin-bottom:8px' }, h('h2', { class: 'grow', text: 'Commands' }), addNew, add),
    h('details', { class: 'card' }, h('summary', { text: 'Template reference (click a token to insert at the cursor in the reply you last edited)' }), builtins,
      h('p', { class: 'hint', style: 'margin-top:8px', text: 'Other tokens: {sender} {hops} {snr} {gateway} {region_tag} {args}. Full list in docs/TEMPLATES.md.' })),
    list,
    h('div', { class: 'card' }, h('h2', { text: 'Test a message' }),
      h('p', { class: 'hint', text: 'Dry run: shows which command would match and what it would reply. Nothing is transmitted.' }),
      h('div', { class: 'grid' }, tin('text', 'Message text', { mono: true }), field('Channel', chSel), tin('sender', 'Sender'), field('Region', rgSel),
        tin('hops', 'Hop chain (optional hex)', { mono: true, ph: 'a1,b2c3', hint: 'Comma-separated path hashes.' })),
      h('div', { class: 'row', style: 'margin-top:8px' }, tb), tres));
  renderList(); renderBuiltins();
  return { el, refresh };
}

// ---------------------------------------------------------------- tab: scope
/* '#name' for a usable region name, else null. CoreScope's rules: printable
 * ASCII, no spaces, commas or second '#', at most 32 characters; '$' regions
 * are private and have no key the bot can derive. Case is kept: it changes the key. */
function regionCanon(v) {
  let n = String(v ?? '').trim();
  if (n.startsWith('#')) n = n.slice(1);
  if (!n || n === '*' || n.startsWith('$') || n.length > 32 || !/^[\x21-\x7e]+$/.test(n) || /[,#]/.test(n)) return null;
  return '#' + n;
}
const regionKey = (v) => regionCanon(v) || String(v ?? '').trim();
const plural = (n, one, many) => Number(n).toLocaleString() + ' ' + (n === 1 ? one : (many || one + 's'));
function listText(a) { return a.length <= 2 ? a.join(' and ') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]; }

/* One plain sentence: where the bot answers right now, from the working config. */
function scopeSummary() {
  const s = cfg.scope;
  const prot = s.protected_channels.map((x) => String(x).trim()).filter(Boolean);
  const where = s.channels.length ? 'on ' + listText(s.channels) : 'on every channel' + (prot.length ? ' except ' + listText(prot) : '');
  const regions = s.regions.length ? 'only in ' + listText(s.regions.map((r) => (r === '*' ? 'messages with no region' : r))) : 'in any region';
  const out = ['Answers ' + where + ', ' + regions + (s.allow_dm ? ', and in direct messages.' : '. Ignores direct messages.')];
  if (s.channels.length && prot.length) out.push('Never answers on ' + listText(prot) + '.');
  if (s.max_hops != null && s.max_hops !== '' && isFinite(s.max_hops)) out.push('Ignores requests from more than ' + plural(s.max_hops, 'hop') + ' away.');
  const own = cfg.commands.filter((m) => (m.channels || []).length || (m.regions || []).length || m.dm != null).length;
  if (own) out.push(own === 1 ? 'One command sets its own scope on the Commands tab.' : own + ' commands set their own scope on the Commands tab.');
  return out.join(' ');
}

// Kept across redraws of the tab: rows unticked this session stay listed.
const scopeUI = { filter: '', showAll: false, extra: new Set(), lastOnly: null, refreshing: false };
const ROWS_COLLAPSED = 8;

function tabScope() {
  const s = cfg.scope;
  const summary = h('p', { class: 'summary-line' });
  const sync = () => { summary.textContent = scopeSummary(); drawRegions(true); };

  // ------------------------------------------------------------ regions
  const regionsBox = h('div');
  const statusBox = h('div', { class: 'rg-status', 'aria-live': 'polite' });
  const refreshBtn = h('button', { type: 'button', text: 'Refresh from CoreScope', onclick: async () => {
    scopeUI.refreshing = true; drawRegions(true);
    const r = await runAction('corescope_regions', {}, { timeout: 30000 });
    scopeUI.refreshing = false;
    if (r) {
      const res = r.result;
      if (!res) toast('Asked the bot; no answer yet. Is it running?', true);
      else if (!res.ok) toast(res.error || 'Refresh failed', true);
      else toast('CoreScope lists ' + plural(res.regions, 'region') + '.' + (res.partial ? ' Repeater counts were unavailable.' : ''));
    }
    drawRegions(true);
  } });

  const mode = () => (s.regions.length ? 'only' : 'any');
  const setMode = (m) => {
    if (m === mode()) return;
    if (m === 'any') { scopeUI.lastOnly = [...s.regions]; s.regions.splice(0); }
    else {
      const back = (scopeUI.lastOnly || []).filter((r) => r === '*' || cfg.regions.some((x) => regionKey(x) === regionKey(r)));
      const next = back.length ? back : [...new Set([...cfg.regions, '*'])];
      s.regions.splice(0, s.regions.length, ...next);
    }
    changed(); sync();
  };
  const modeName = 'rg-mode-' + (++uid);
  const radio = (val, label, hint) => {
    const el = h('input', { type: 'radio', name: modeName, value: val, checked: mode() === val, 'data-k': 'mode-' + val });
    el.addEventListener('change', () => { if (el.checked) setMode(val); });
    return h('label', { class: 'radio' }, el, h('span', {}, h('b', { text: label }), h('span', { class: 'muted', text: ' ' + hint })));
  };

  // Use matches names exactly: a region's key depends on its case. Answer
  // matches the way the bot's scope check does, ignoring case.
  const inList = (arr, name) => arr.findIndex((x) => regionKey(x) === name);
  const lc = (v) => regionKey(v).toLowerCase();
  const answerIdx = (name) => s.regions.reduce((a, x, i) => (x !== '*' && lc(x) === lc(name) ? [...a, i] : a), []);
  const usedAnyCase = (name) => cfg.regions.some((x) => lc(x) === lc(name));
  const dropAnswers = (idx) => { idx.slice().reverse().forEach((j) => s.regions.splice(j, 1)); };
  const setUse = (name, on) => {
    const i = inList(cfg.regions, name);
    if (on && i < 0) cfg.regions.push(name);
    if (!on && i >= 0) {
      // Answers for it only go when no other spelling of the name stays in use.
      const orphaned = cfg.regions.filter((x, k) => k !== i && lc(x) === lc(name)).length ? [] : answerIdx(name);
      if (orphaned.length && orphaned.length === s.regions.length) {
        toast(name + ' is the only region the bot answers in. Tick another under Answer first, or choose "Any region".', true);
        return false;
      }
      dropAnswers(orphaned);
      cfg.regions.splice(i, 1);
      scopeUI.extra.add(name);
    }
    changed(); sync(); return true;
  };
  const setAnswer = (name, on) => {
    const idx = name === '*' ? (s.regions.includes('*') ? [s.regions.indexOf('*')] : []) : answerIdx(name);
    if (on && !idx.length) s.regions.push(name);
    if (!on && idx.length) {
      if (idx.length === s.regions.length) { toast('Keep at least one ticked, or choose "Any region".', true); return false; }
      dropAnswers(idx);
    }
    changed(); sync(); return true;
  };

  const addIn = h('input', { class: 'mono', placeholder: '#tx-dfw', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Region to add', 'aria-describedby': 'rg-add-msg', 'data-k': 'add' });
  const addMsg = h('p', { class: 'hint', id: 'rg-add-msg' });
  const addRegion = () => {
    const name = regionCanon(addIn.value);
    addMsg.classList.remove('form-err');
    if (!name) {
      addMsg.textContent = 'Use a name like #tx-dfw: up to 32 characters, no spaces or commas. Private $ regions are not supported.';
      addMsg.classList.add('form-err'); addIn.setAttribute('aria-invalid', 'true'); addIn.focus(); return;
    }
    addIn.setAttribute('aria-invalid', 'false'); addIn.value = '';
    const had = inList(cfg.regions, name) >= 0;
    addMsg.textContent = had ? name + ' is already in use.' : 'Added ' + name + '. Save to apply.';
    scopeUI.extra.add(name);
    if (!had) setUse(name, true); else drawRegions(true);
  };
  addIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); addRegion(); } });

  const filterIn = h('input', { type: 'search', placeholder: 'Filter regions', autocomplete: 'off', 'aria-label': 'Filter regions', 'data-k': 'filter' });
  filterIn.value = scopeUI.filter;
  filterIn.addEventListener('input', () => { scopeUI.filter = filterIn.value; drawRegions(true); });

  function rows() {
    const R = rt && rt.regions;
    const cs = (R && R.corescope) || {};
    const heard = new Map(((R && R.heard) || []).map((x) => [x.name, x]));
    const csRows = new Map((csListOn() ? cs.regions || [] : []).map((x) => [x.name, x]));
    const watching = new Set((R && R.watching) || []);
    const names = new Set(cfg.regions.map(regionKey));
    // An answered name with no region in use under any spelling gets its own row (it never matches).
    s.regions.filter((r) => r !== '*' && !usedAnyCase(r)).forEach((r) => names.add(regionKey(r)));
    [...heard.keys(), ...csRows.keys(), ...scopeUI.extra].forEach((n) => names.add(n));
    return [...names].filter(Boolean).map((name) => {
      const hd = heard.get(name) || null;
      return { name, used: inList(cfg.regions, name) >= 0, usedAnyCase: usedAnyCase(name), answered: answerIdx(name).length > 0,
        heard: hd, cs: csRows.get(name) || null, watching: watching.has(name), live: !!(hd && hd.packets > 0) };
    }).sort((a, b) => (b.used - a.used) || ((b.heard && b.heard.verified ? 1 : 0) - (a.heard && a.heard.verified ? 1 : 0)) || (b.live - a.live)
      || ((b.cs ? b.cs.packets : -1) - (a.cs ? a.cs.packets : -1)) || ((b.cs ? b.cs.repeaters : 0) - (a.cs ? a.cs.repeaters : 0)) || a.name.localeCompare(b.name));
  }

  function heardCell(r) {
    const R = rt && rt.regions;
    if (!R) return h('span', { class: 'muted', text: '-', title: 'The bot has not reported yet.' });
    const hd = r.heard;
    if (hd && hd.verified) return [h('span', { class: 'mark ok', text: '✓ Verified' }), h('span', { class: 'sub', text: plural(hd.packets, 'packet') + ' in 7 days · ' + ago(hd.last_heard) })];
    if (hd && hd.packets > 0) return [h('span', { class: 'mark heard', text: 'Heard, not confirmed', title: 'Too few packets to rule out chance: a region code is 16 bits, so unrelated packets match now and then.' }), h('span', { class: 'sub', text: plural(hd.packets, 'packet') + ' in 7 days · ' + ago(hd.last_heard) })];
    if (hd && hd.last_heard) return [h('span', { class: 'muted', text: 'Not this week' }), h('span', { class: 'sub', text: 'last heard ' + ago(hd.last_heard) })];
    if (!r.watching) return h('span', { class: 'muted', text: 'Not listening', title: r.cs ? 'The bot listens for the 64 busiest regions CoreScope lists. Tick Use to listen for this one.' : 'Tick Use to listen for this region.' });
    return h('span', { class: 'muted', text: 'Not heard yet' });
  }
  function csCell(r, csOn) {
    if (!csOn) return h('span', { class: 'muted', text: '-' });
    if (!r.cs) return h('span', { class: 'muted', text: 'Not listed' });
    return [h('span', { text: r.cs.packets ? plural(r.cs.packets, 'packet') : 'No traffic' }),
      r.cs.repeaters ? h('span', { class: 'sub', text: plural(r.cs.repeaters, 'repeater') + (r.cs.repeaters === 1 ? ' carries it' : ' carry it') }) : null];
  }
  const box = (checked, label, key, onToggle, o = {}) => {
    const el = h('input', { type: 'checkbox', checked, disabled: o.disabled, 'aria-label': label, 'data-k': key, title: o.title });
    el.addEventListener('change', () => { if (!onToggle(el.checked)) el.checked = !el.checked; });
    return h('label', { class: 'hit', title: o.title }, el);
  };

  function drawRegions(force) {
    const R = rt && rt.regions;
    const cs = (R && R.corescope) || {};
    const csOn = csListOn();
    const all = rows();
    const only = mode() === 'only';
    const f = scopeUI.filter.trim().toLowerCase();
    const shown = f ? all.filter((r) => r.name.toLowerCase().includes(f)) : all;
    const key = (r) => r.used || r.answered || r.live || scopeUI.extra.has(r.name);
    let list = shown;
    let hidden = 0;
    if (!f && !scopeUI.showAll) {
      const rest = shown.filter((r) => !key(r));
      const keep = new Set(rest.slice(0, Math.max(0, ROWS_COLLAPSED - shown.filter(key).length)).map((r) => r.name));
      list = shown.filter((r) => key(r) || keep.has(r.name));
      hidden = shown.length - list.length;
    }
    const unknownSeen = Number(((rt && rt.regions_seen) || {})['?'] || 0);
    // Built from what is displayed, so the 3 s poll does not replace the table
    // (and swallow a click) whenever a packet bumps a count nobody sees.
    const sig = JSON.stringify([list.map((r) => [r.name, r.used, r.usedAnyCase, r.answered, r.watching,
      r.heard && [r.heard.verified, r.heard.packets, ago(r.heard.last_heard)], r.cs && [r.cs.packets, r.cs.repeaters]]),
    hidden, all.length, only, csOn, !!R, rtState === 'ok', cs.error || null, cs.error_at ? ago(cs.error_at) : null, cs.fetched_at ? ago(cs.fetched_at) : null,
    cs.partial || null, (cs.regions || []).length, s.regions.includes('*'), scopeUI.filter, scopeUI.showAll, scopeUI.refreshing, only && unknownSeen]);
    if (!force && regionsBox._sig === sig) return;
    regionsBox._sig = sig;
    const focusKey = document.activeElement && regionsBox.contains(document.activeElement) ? document.activeElement.getAttribute('data-k') : null;

    // status line + refresh
    refreshBtn.disabled = !csOn || scopeUI.refreshing;
    refreshBtn.textContent = scopeUI.refreshing ? 'Refreshing…' : 'Refresh from CoreScope';
    let status;
    if (!cfg.corescope.enabled) status = [h('span', { text: 'CoreScope is off, so only regions you add are listed. ' }), h('button', { type: 'button', class: 'link', text: 'Set up CoreScope', onclick: () => go('corescope') })];
    else if (!csOn) status = [h('span', { text: 'CoreScope\'s region list is off, so only regions you add are listed. ' }), h('button', { type: 'button', class: 'link', text: 'Turn it on', onclick: () => go('corescope') })];
    else if (!R) status = h('span', { class: 'muted', text: rtState === 'ok' ? 'This version of the bot does not report regions yet. Save, and let it restart or update.' : 'Waiting for the bot to report.' });
    else if (cs.error) status = h('span', { class: 'notice' }, h('b', { text: 'Last refresh failed' + (cs.error_at ? ' ' + ago(cs.error_at) : '') + ': ' }), String(cs.error).replace(/[.\s]*$/, '.') + (cs.fetched_at ? ' Showing the list from ' + ago(cs.fetched_at) + '.' : ''));
    else if (!cs.fetched_at) status = h('span', { class: 'muted', text: 'Not fetched from CoreScope yet. The bot fetches the list on start and every 6 hours.' });
    else status = h('span', { class: 'muted', text: plural((cs.regions || []).length, 'region') + ' from CoreScope, updated ' + ago(cs.fetched_at) + '.' + (cs.partial ? ' Repeater counts were unavailable (' + cs.partial + ').' : '') });
    statusBox.replaceChildren(h('span', {}, status));

    const head = ['Use', 'Region', 'Heard here', ...(csOn ? ['CoreScope (7 days)'] : []), ...(only ? ['Answer'] : [])];
    const tips = { 'Heard here': 'Packets this radio heard in the region over the last 7 days. Verified: at least 3 separate packets, more than chance could explain.',
      'CoreScope (7 days)': 'Packets CoreScope\'s observers matched to the region, and how many repeaters say they carry it.' };
    const body = list.map((r) => h('tr', { class: r.used ? '' : 'off' },
      h('td', { class: 'c-check c-use' }, box(r.used, 'Use ' + r.name, 'use:' + r.name, (on) => setUse(r.name, on))),
      h('th', { scope: 'row', class: 'mono rg-name' }, r.name,
        r.answered && !r.usedAnyCase ? h('span', { class: 'sub warn-text', text: 'Never matches: tick Use' }) : null),
      h('td', { class: 'c-heard', 'data-label': 'Heard here' }, heardCell(r)),
      csOn ? h('td', { class: 'c-cs', 'data-label': 'CoreScope' }, csCell(r, csOn)) : null,
      only ? h('td', { class: 'c-check c-ans', 'data-label': 'Answer' }, box(r.answered, 'Answer in ' + r.name, 'ans:' + r.name, (on) => setAnswer(r.name, on),
        { disabled: !r.usedAnyCase && !r.answered, title: !r.usedAnyCase ? 'Tick Use first: the bot cannot tell when a message is in this region.' : null })) : null));
    if (only && (!f || 'no region'.includes(f) || f === '*')) {
      body.push(h('tr', { class: 'special' },
        h('td', { class: 'c-check c-use' }),
        h('th', { scope: 'row' }, h('span', { class: 'mono', text: '*' }), ' no region', h('span', { class: 'sub', text: 'A plain flood, which every repeater forwards' })),
        h('td', { class: 'muted c-heard', text: '-' }), csOn ? h('td', { class: 'muted c-cs', text: '-' }) : null,
        h('td', { class: 'c-check c-ans', 'data-label': 'Answer' }, box(s.regions.includes('*'), 'Answer messages with no region', 'ans:*', (on) => setAnswer('*', on)))));
    }

    let table = null;
    const empty = !all.length ? h('div', { class: 'empty' }, h('p', {}, h('b', { text: 'No regions yet.' })),
      h('p', { class: 'muted', text: csOn ? 'Refresh from CoreScope to list the regions it knows, or add one below.' : 'Add the regions your mesh uses below, or turn on CoreScope\'s region list to see the ones it knows.' })) : null;
    if (!body.length) {
      if (all.length) table = h('p', { class: 'muted pad-s', text: 'No region matches "' + scopeUI.filter + '".' });
    } else {
      table = h('div', { class: 'tablewrap' }, h('table', { class: 'rg-table' + (only ? ' with-answer' : '') },
        h('thead', {}, h('tr', {}, head.map((t) => h('th', { scope: 'col', class: t === 'Use' || t === 'Answer' ? 'c-check' : '', title: tips[t] || null, text: t })))),
        h('tbody', {}, body)));
    }
    const more = hidden || scopeUI.showAll
      ? h('button', { type: 'button', class: 'link', 'data-k': 'more', text: scopeUI.showAll ? 'Show fewer' : 'Show ' + plural(hidden, 'more region'), onclick: () => { scopeUI.showAll = !scopeUI.showAll; drawRegions(true); } })
      : null;

    regionsBox.replaceChildren(...[
      h('fieldset', { class: 'modes' }, h('legend', { text: 'Answer requests from' }),
        radio('any', 'Any region', '(and from messages with no region)'),
        radio('only', 'Only the regions ticked under Answer', '(requests that arrive direct-routed are always answered)')),
      only ? h('p', { class: 'hint' }, 'A request in a region the bot can\'t recognise (not ticked under Use) is not answered in this mode'
        + (unknownSeen ? ': ' + plural(unknownSeen, 'request') + ' arrived like that since the bot started.' : '.')) : null,
      all.length > ROWS_COLLAPSED || scopeUI.filter ? h('div', { class: 'row rg-tools' }, filterIn) : null,
      empty, table, more ? h('p', {}, more) : null].filter(Boolean));
    if (focusKey) {
      const el = [...regionsBox.querySelectorAll('[data-k]')].find((x) => x.getAttribute('data-k') === focusKey);
      if (el) el.focus();
    }
  }
  drawRegions(true);

  // ------------------------------------------------------------ channels
  const chRows = h('div');
  const renderCh = () => {
    chRows.replaceChildren(h('div', { class: 'tablewrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Slot', 'Name', 'Secret (optional, 32 hex)', 'On radio', ''].map((t) => h('th', { text: t })))),
      h('tbody', {},
        h('tr', {}, h('td', { class: 'mono', text: '0' }), h('td', { text: 'Public (fixed)' }), h('td', { class: 'muted', text: 'well-known key' }), h('td', {}), h('td', {})),
        cfg.channels.map((ch, i) => {
          const live = (rt && rt.channels || []).find((x) => x.idx === ch.idx);
          return h('tr', {},
            h('td', { style: 'width:80px' }, numIn(ch, 'idx', { min: 1, max: 39, step: 1, aria: 'Slot' })),
            h('td', {}, textIn(ch, 'name', { mono: true, ph: '#name', aria: 'Channel name' })),
            h('td', {}, textIn(ch, 'secret', { mono: true, ph: 'only for non-hashtag channels', aria: 'Secret', nullable: true })),
            h('td', {}, live ? h('span', { class: 'pill ' + (live.ok ? 'ok' : 'bad'), text: live.ok ? 'ok' : 'not ok' }) : h('span', { class: 'muted', text: '-' })),
            h('td', {}, h('button', { type: 'button', class: 'sm danger', text: 'Remove', 'aria-label': 'Remove channel slot ' + ch.idx, onclick: () => { cfg.channels.splice(i, 1); changed(); renderCh(); } })));
        })))));
  };
  renderCh();
  const prov = h('button', { type: 'button', text: 'Provision channels on radio', onclick: async () => {
    prov.disabled = true; pres.replaceChildren(h('p', { class: 'muted', text: 'Waiting for the bot...' }));
    const r = await runAction('provision_channels', {});
    prov.disabled = false; pres.replaceChildren(r ? resultNode(r) : '');
  } });
  const pres = h('div', { 'aria-live': 'polite' });

  // ------------------------------------------------------------ unscoped replies
  const nudgeList = h('div');
  const openChannels = () => channelNames().filter((n) => !cfg.scope.protected_channels.map(chanNorm).includes(chanNorm(n)));
  const renderNudges = () => {
    nudgeList.replaceChildren(...(cfg.nudges.length ? cfg.nudges.map((n, i) => {
      const [cnt, upd] = byteCounter(() => n.text);
      return h('div', { class: 'card stack' },
        h('div', { class: 'grid' },
          h('div', {}, h('label', { class: 'chk' }, flagOn(n, 'enabled', 'Unscoped reply ' + (i + 1) + ': enabled'), h('span', { text: 'Enabled' }))),
          field('Channel', textIn(n, 'channel', { mono: true, list: 'dl-nch', ph: '#bot' })),
          field('Send in region', textIn(n, 'region', { mono: true, list: 'dl-nrg', ph: 'companion default' }), 'Empty = companion default, * = unscoped. A region keeps the reply itself from flooding the mesh.'),
          field('At most, per sender', numIn(n, 'per_sender', { min: 1, max: 100, step: 1, ph: '1' }), 'On this channel.'),
          field('At most, for the channel', numIn(n, 'per_channel', { min: 1, max: 1000, step: 1, ph: '6' })),
          field('In any (hours)', numIn(n, 'window_h', { min: 0.1, max: 720, ph: '24' }))),
        h('label', { class: 'field' }, h('span', { class: 'lbl', text: 'Reply' }), textarea(n, 'text', { rows: 2, aria: 'Reply for ' + (n.channel || 'channel'), onchange: upd }),
          h('small', {}, cnt, ' {sender} and the other template tokens work here. Include @[{sender}] so they see it.')),
        h('div', { class: 'row' }, h('button', { type: 'button', class: 'sm danger', text: 'Remove', onclick: () => { cfg.nudges.splice(i, 1); changed(); renderNudges(); } })));
    }) : [h('p', { class: 'muted', text: 'Off on every channel.' })]));
  };
  renderNudges();
  const addNudge = h('button', { type: 'button', text: 'Add a channel', onclick: () => {
    const used = new Set(cfg.nudges.map((x) => chanNorm(x.channel)));
    const ch = openChannels().find((x) => !used.has(chanNorm(x))) || '';
    cfg.nudges.push({ channel: ch, enabled: true, region: regionNames()[0] || '', per_sender: 1, per_channel: 6, window_h: 24, text: NUDGE_TEXT });
    changed(); renderNudges();
  } });

  summary.textContent = scopeSummary();
  return { el: h('div', {},
    h('div', { class: 'card stack' }, h('h2', { text: 'Where the bot answers' }), summary,
      h('details', { class: 'explain' }, h('summary', { text: 'How region scoping works' }),
        h('p', { text: 'MeshCore regions are transport-code scopes. A region-scoped flood packet carries a 16-bit code derived from the region name, so repeaters can filter traffic by region. A radio cannot read the name off the air: the bot tests each packet against the regions ticked under Use to learn which one it arrived in.' }),
        h('p', { class: 'hint', text: 'A request arrives in #name (a region ticked under Use), * (a plain flood with no region), ? (a region the bot cannot name: never answered while you answer only in ticked regions) or direct (always answered). With "Reply in the region the request arrived in" on, answers go out in that same region. Each command can narrow all of this on the Commands tab.' }))),
    h('div', { class: 'card stack' },
      h('div', { class: 'row' }, h('h2', { class: 'grow', text: 'Regions' }), refreshBtn),
      statusBox,
      h('p', { class: 'hint', text: 'Tick Use for each region the bot should recognise.' + (csListOn() ? ' The bot also listens for the regions CoreScope lists, so you can see one is live before you use it.' : '') }),
      regionsBox,
      h('div', { class: 'rg-add' },
        h('label', { class: 'field' }, h('span', { class: 'lbl', text: 'Add a region' }), h('div', { class: 'row' }, addIn, h('button', { type: 'button', text: 'Add', onclick: addRegion }))),
        addMsg)),
    h('div', { class: 'card stack' }, h('h2', { text: 'Channels' }),
      h('div', { class: 'grid wide' },
        h('div', { class: 'field' }, h('span', { class: 'lbl', text: 'Answer on channels' }), chips(s.channels, { suggest: channelNames, aria: 'Add channel', ph: 'Channel name', inherit: 'all channels except protected', onchange: sync })),
        h('div', { class: 'field' }, h('span', { class: 'lbl', text: 'Protected channels (never answered)' }), chips(s.protected_channels, { suggest: () => ['Public'], aria: 'Add protected channel', ph: 'Public', onchange: sync }))),
      h('div', { class: 'row sub-head' }, h('h3', { class: 'grow', text: 'Channel slots on the radio' }),
        h('button', { type: 'button', text: 'Add channel slot', onclick: () => { let n = 1; const used = new Set(cfg.channels.map((c) => c.idx)); while (used.has(n) && n < 40) n++; cfg.channels.push({ idx: n, name: '#' }); changed(); renderCh(); } }), prov),
      h('p', { class: 'hint', text: 'Slot 1 to 39 on the companion radio. Hashtag channels (#name) derive their key from the name; anything else needs a 32-hex secret. Save, then provision to write them to the radio.' }),
      chRows, pres,
      field('Also join, in any free slot', chips(cfg.join, { ph: '#name, then Enter', aria: 'Add a channel to join' }),
        'Hashtag channels the bot joins in the slot that already has them, or else the first empty slot. It never overwrites a slot. #openbot is where OpenBot operators meet; remove it to stay out.')),
    h('div', { class: 'card stack' }, h('h2', { text: 'Other rules' }),
      h('div', { class: 'checks' },
        check('Answer direct messages by default', s, 'allow_dm', { onchange: sync }),
        check('Reply in the region the request arrived in', cfg.limits, 'reply_in_request_region')),
      field('Max hops', numIn(s, 'max_hops', { nullable: true, min: 0, step: 1, ph: 'no limit', onchange: sync }), 'Ignore requests that travelled further than this. Empty = no limit.', 'narrow')),
    h('div', { class: 'card stack' }, h('div', { class: 'row' }, h('h2', { class: 'grow', text: 'Replies to unscoped senders' }), addNudge),
      h('p', { text: 'Off unless you turn it on for a channel. When the radio hears someone on that channel send a message with no region (a plain flood, which every repeater forwards across the whole mesh), the bot replies to suggest they set one.' }),
      h('p', { class: 'hint', text: 'The bot replies only when the packet it heard was a plain flood that decrypts to exactly that message, and waits a few seconds first: if any copy of the packet turns out to carry a region, it stays quiet. Messages it cannot match are never answered. It needs the channel\'s key, so the channel must be a slot listed under Channels (or Public). Banned senders and protected channels never get one. The Usage tab shows how much of each channel\'s traffic is unscoped.' }),
      nudgeList, datalist('dl-nch', openChannels()), datalist('dl-nrg', ['*', ...regionNames()]))),
  refresh: () => drawRegions(false) };
}

// ---------------------------------------------------------------- tab: moderation
// A checkbox for a flag that is on when the key is missing (as the bot reads it).
function flagOn(obj, key, label) {
  const el = h('input', { type: 'checkbox', checked: obj[key] !== false, 'aria-label': label });
  el.addEventListener('change', () => { obj[key] = el.checked; changed(); });
  return el;
}
/* admins: skip cooldowns and per-sender limits; may hide channels by DM. */
function adminsCard() {
  const box = h('div', { class: 'stack' });
  const contacts = () => (rt && Array.isArray(rt.contacts) ? rt.contacts : []);
  const pick = h('select', { 'aria-label': 'Add an admin from the companion\'s contacts', style: 'width:auto;max-width:260px' });
  const render = () => {
    pick.replaceChildren(h('option', { value: '', text: 'Add from contacts…' }),
      ...contacts().filter((c) => !cfg.admins.some((a) => a.pubkey === c.pubkey)).map((c) => h('option', { value: c.pubkey, text: c.name + ' (' + c.pubkey.slice(0, 8) + ')' })));
    box.replaceChildren(cfg.admins.length ? h('div', { class: 'stack' }, cfg.admins.map((a, i) => h('div', { class: 'row', style: 'align-items:flex-end' },
      field('Name (on channels)', textIn(a, 'name', { ph: 'as it appears on channels' }), null, 'grow'),
      field('Public key (in DMs)', textIn(a, 'pubkey', { mono: true, ph: '64 hex digits' }), null, 'grow'),
      h('button', { type: 'button', class: 'sm danger', text: 'Remove', 'aria-label': 'Remove admin ' + (i + 1), onclick: () => { cfg.admins.splice(i, 1); changed(); render(); } }))))
      : h('p', { class: 'muted', text: 'No admins.' }));
  };
  pick.addEventListener('change', () => {
    const c = contacts().find((x) => x.pubkey === pick.value);
    if (c) { cfg.admins.push({ name: c.name, pubkey: c.pubkey }); changed(); render(); }
  });
  render();
  return h('div', { class: 'card stack' }, h('div', { class: 'row' }, h('h2', { class: 'grow', text: 'Admins' }), pick,
      h('button', { type: 'button', text: 'Add admin', onclick: () => { cfg.admins.push({ name: '', pubkey: '' }); changed(); render(); } })),
    h('p', { class: 'hint', text: 'Admins skip the cooldowns, the per-sender cap and automatic bans; the hourly airtime budget still applies. In a DM an admin is known by key. On a channel only the name is sent (MeshCore channel messages carry no key), so anyone using an admin\'s name skips the limits there too, but gains nothing else: hiding a channel ("!channel del") takes a DM from the key.' }),
    box);
}

function tabModeration() {
  const ab = cfg.auto_ban, lim = cfg.limits;
  const list = h('div');
  const render = () => {
    list.replaceChildren(cfg.bans.length ? h('div', { class: 'stack' }, cfg.bans.map((b, i) => h('div', { class: 'row ban-row' },
      field('Pattern', textIn(b, 'pattern', { mono: true, ph: '^spammer$' }), null, 'ban-pat'),
      field('Note', textIn(b, 'note', { ph: 'optional' }), null, 'ban-note'),
      h('label', { class: 'chk' }, flagOn(b, 'ignore_case', 'Ban ' + (i + 1) + ': ignore case'), h('span', { text: 'Ignore case' })),
      h('label', { class: 'chk' }, flagOn(b, 'enabled', 'Ban ' + (i + 1) + ': on'), h('span', { text: 'On' })),
      h('button', { type: 'button', class: 'sm danger', text: 'Remove', 'aria-label': 'Remove ban ' + (i + 1), onclick: () => { cfg.bans.splice(i, 1); changed(); render(); } }))))
      : h('p', { class: 'muted', text: 'No bans. Add a pattern to ignore a sender.' }));
  };
  render();
  const add = h('button', { type: 'button', text: 'Add ban', onclick: () => {
    cfg.bans.push({ pattern: '', ignore_case: true, enabled: true, note: '' }); changed(); render();
    list.querySelector('.ban-row:last-child input').focus();
  } });

  const tname = h('input', { placeholder: 'Sender name', 'aria-label': 'Sender name to test', autocomplete: 'off', style: 'flex:1 1 12em;max-width:24em' });
  const tres = h('div', { 'aria-live': 'polite' });
  const tbtn = h('button', { type: 'button', text: 'Test', onclick: async () => {
    const name = tname.value.trim();
    if (!name) { tres.replaceChildren(h('p', { class: 'form-err', text: 'Type a sender name first.' })); return; }
    tbtn.disabled = true; tres.replaceChildren(h('p', { class: 'muted', text: 'Waiting for the bot...' }));
    const r = await runAction('ban_test', { name });
    tbtn.disabled = false;
    const res = r && r.result;
    if (res && res.ok !== false && 'banned' in res) tres.replaceChildren(h('p', {}, res.banned ? h('span', { class: 'pill bad', text: 'banned' }) : h('span', { class: 'pill ok', text: 'not banned' }), ' ', h('span', { class: 'mono', text: res.name }), res.banned ? h('span', { class: 'muted', text: '  by ' + res.banned }) : null));
    else tres.replaceChildren(r ? resultNode(r) : '');
  } });
  tname.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); tbtn.click(); } });

  const active = h('div');
  const refresh = () => {
    const bans = (rt && rt.auto_bans) || [];
    paint(active, rtState + JSON.stringify(bans), () => active.replaceChildren(bans.length ? h('div', { class: 'tablewrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Sender', 'Since', 'Until', 'Why', ''].map((t) => h('th', { text: t })))),
      h('tbody', {}, bans.map((b) => {
        const lift = h('button', { type: 'button', class: 'sm', text: 'Lift', 'aria-label': 'Lift the ban on ' + b.sender, onclick: async () => {
          lift.disabled = true;
          const r = await runAction('unban', { sender: b.sender });
          lift.disabled = false;
          if (r && r.result && r.result.ok !== false) toast(r.result.lifted ? 'Lifted the ban on ' + b.sender + '.' : b.sender + ' was not banned.');
        } });
        return h('tr', {}, h('td', { class: 'mono', text: b.sender }), h('td', { text: ago(b.since) }),
          h('td', { text: new Date(b.until * 1000).toLocaleString() }), h('td', { class: 'muted', text: b.reason || '' }), h('td', {}, lift));
      }))))
      : h('p', { class: 'muted', text: rtState === 'ok' ? 'Nobody is banned automatically right now.' : 'Shown once the bot is running.' })));
  };
  refresh();

  return { el: h('div', {},
    adminsCard(),
    h('div', { class: 'card stack' }, h('div', { class: 'row' }, h('h2', { class: 'grow', text: 'Bans' }), add),
      h('p', { text: 'The bot ignores a banned sender: no command replies and no unscoped replies. Their messages still count in the roster and traffic, since that is what the radio heard.' }),
      h('p', { class: 'hint', text: 'Each pattern is a regular expression (Python syntax) searched anywhere in the sender\'s name, so anchor it to match a whole name: ^bob$. A channel sender is only a name, so anyone can use any name; on a DM the name is the contact name, or the first 8 hex digits of its key. Names are cut to 64 characters before matching. Avoid nested repeats such as (a+)+.' }),
      list),
    h('div', { class: 'card stack' }, h('h2', { text: 'Test a name' }),
      h('p', { class: 'hint', text: 'Checked by the bot against the saved bans and automatic bans. Save first to test edits.' }),
      h('div', { class: 'row', style: 'flex-wrap:nowrap' }, tname, tbtn), tres),
    h('div', { class: 'card stack' }, h('h2', { text: 'Per-sender limits' }),
      h('div', { class: 'grid' },
        field('Gap between one sender\'s commands (s)', numIn(lim, 'user_cooldown_s', { min: 0 }), 'Across all commands.'),
        field('Most answered commands per sender', numIn(lim, 'user_max_requests', { min: 0, max: 1000, step: 1 }), '0 turns this off.'),
        field('In any (seconds)', numIn(lim, 'user_window_s', { min: 10, max: 86400 }), '600 = 10 minutes.')),
      h('p', { class: 'hint', text: 'A command\'s own cooldown also follows the sender: asking again on another channel or in another region waits it out too. A channel sender is counted by name; a DM sender by their key.' })),
    h('div', { class: 'card stack' }, h('h2', { text: 'Automatic bans' }),
      check('Ban a sender who keeps hitting the limits', ab, 'enabled'),
      h('div', { class: 'grid' },
        field('Refusals before a ban', numIn(ab, 'strikes', { min: 1, max: 1000, step: 1 }), 'Requests refused by the per-sender cap. Cooldowns do not count: that is what a retry looks like.'),
        field('Within (seconds)', numIn(ab, 'window_s', { min: 10, max: 86400 })),
        field('Ban for (hours)', numIn(ab, 'ban_h', { min: 0.1, max: 8760 }))),
      h('p', { class: 'hint', text: 'Needs the per-sender cap above. The bot sends nothing when it bans someone; it shows here and in the activity log, and ends on its own. On a channel anyone can type anyone\'s name, so someone could get a name banned there by flooding as it. DMs are counted by key (dm:...), so that never reaches the real owner\'s DMs.' }),
      active)), refresh };
}

// ---------------------------------------------------------------- tab: announcements
function tabAnnounce() {
  const list = h('div');
  const render = () => {
    list.replaceChildren(...(cfg.announcements.length ? cfg.announcements.map((a, i) => {
      const [cnt, upd] = byteCounter(() => a.text);
      const res = h('div', { 'aria-live': 'polite' });
      const now = h('button', { type: 'button', class: 'sm', text: 'Announce now', onclick: async () => {
        now.disabled = true;
        const r = await runAction('announce_now', { id: a.id });
        now.disabled = false; if (r) res.replaceChildren(resultNode(r));
      } });
      return h('div', { class: 'card stack' },
        h('div', { class: 'grid' },
          h('div', {}, check('Enabled', a, 'enabled')),
          field('ID', textIn(a, 'id', { mono: true })),
          field('Channel', textIn(a, 'channel', { mono: true, list: 'dl-ch', ph: '#bot' })),
          field('Region', textIn(a, 'region', { mono: true, list: 'dl-rg', ph: 'default scope' }), 'Empty = companion default, * = unscoped.'),
          field('Schedule', textIn(a, 'schedule', { mono: true, ph: '0 8 * * *  or  every 3600' }), 'Cron (5 fields, node timezone) or every <seconds>.')),
        h('label', { class: 'field' }, h('span', { class: 'lbl', text: 'Text' }), textarea(a, 'text', { rows: 2, aria: 'Announcement text', onchange: upd }), h('small', {}, cnt, ' Template tokens such as {date} and {forecast 76131} work here.')),
        h('div', { class: 'row' }, now,
          h('button', { type: 'button', class: 'sm', text: 'Duplicate', onclick: () => { const c = clone(a); c.id += '-copy'; cfg.announcements.splice(i + 1, 0, c); changed(); render(); } }),
          h('button', { type: 'button', class: 'sm danger', text: 'Delete', onclick: () => { if (confirm('Delete announcement "' + a.id + '"?')) { cfg.announcements.splice(i, 1); changed(); render(); } } })), res);
    }) : [h('p', { class: 'muted', text: 'No announcements. Add one to post on a schedule.' })]));
  };
  render();
  return { el: h('div', {}, h('div', { class: 'row', style: 'margin-bottom:8px' }, h('h2', { class: 'grow', text: 'Announcements' }),
    h('button', { type: 'button', class: 'primary', text: 'Add announcement', onclick: () => { let n = 1; while (cfg.announcements.some((x) => x.id === 'ann' + n)) n++; cfg.announcements.push({ id: 'ann' + n, enabled: true, channel: channelNames()[0] || '#bot', region: '', schedule: 'every 3600', text: '' }); changed(); render(); } })),
    list, datalist('dl-ch', channelNames()), datalist('dl-rg', ['*', ...regionNames()])) };
}

// ---------------------------------------------------------------- tab: notifications
const NOTIFY_EVENTS = [
  ['update', 'A new version is out', 'Checks GitHub every 6 hours while this is on, the same check as the update button, and tells you once per new version.'],
  ['ignored', 'Someone was ignored', 'A banned sender\'s command was ignored, or an automatic ban began. Once per sender per day, and at most 3 an hour.'],
  ['started', 'The bot started', 'When the bot starts or restarts, with the version it runs. Handy to confirm an update took.'],
  ['channels', 'A new channel was found', 'Channel discovery confirmed a hashtag channel active nearby (see the Channels tab). Once per channel.'],
  ['problems', 'Something needs attention', 'New config problems after a save (how many, not what they say), the CoreScope region list failing 3 times running, or 3 messages failing to send within 10 minutes. Each kind at most every 6 hours.'],
];
function tabNotify() {
  const n = cfg.notify;
  const contacts = () => (rt && Array.isArray(rt.contacts) ? rt.contacts : []);
  const contactFor = (pk) => contacts().find((c) => String(c.pubkey).toLowerCase() === String(pk).toLowerCase());
  const summary = h('p', { class: 'summary-line' });
  const updLine = h('p', { class: 'hint' });
  const list = h('div', { class: 'stack' });
  const picker = h('div', { class: 'row', hidden: true });
  const openChannels = () => channelNames().filter((c) => !cfg.scope.protected_channels.map(chanNorm).includes(chanNorm(c)));

  const describe = () => {
    const on = NOTIFY_EVENTS.filter(([k]) => n.events[k]).map(([, label]) => label.toLowerCase());
    const where = n.targets.map((t) => (t.kind === 'dm' ? (t.name || 'an admin') + ' (DM)' : t.channel)).filter(Boolean);
    if (!where.length && !on.length) return 'Off. Add somewhere to send notifications, then pick what to send.';
    if (!where.length) return 'Off until you add somewhere to send them.';
    if (!on.length) return 'Off until you turn on at least one kind below.';
    return 'Sends to ' + listText(where) + ' when: ' + listText(on) + '. At most ' + plural(n.max_per_hour, 'message') + ' on the air an hour.';
  };
  const sync = () => {
    summary.textContent = describe();
    test.disabled = !n.targets.length;
    test.title = n.targets.length ? '' : 'Add somewhere to send notifications first.';
    showUpdate();                       // declared below; sync only runs after it is
  };

  const updateText = () => {
    const u = rt && rt.update;
    if (!n.events.update) return 'Off: the bot does not check for updates.';
    if (!u) return 'The bot reports its update check once it is running this version.';
    if (u.error) return 'Last update check failed' + (u.checked_at ? ' ' + ago(u.checked_at) : '') + ': ' + u.error;
    if (!u.checked_at) return 'The bot checks for updates a minute after it starts.';
    if (u.available) return 'OpenBot ' + u.latest + ' is out (running ' + u.running + '), checked ' + ago(u.checked_at) + '.';
    return 'Up to date: ' + (u.latest ? 'the latest release is ' + u.latest + ', ' : '') + 'checked ' + ago(u.checked_at) + '.';
  };

  const renderList = () => {
    list.replaceChildren(...(n.targets.length ? n.targets.map((t, i) => {
      const remove = h('button', { type: 'button', class: 'sm danger', text: 'Remove', 'aria-label': 'Remove notification target ' + (i + 1),
        onclick: () => { n.targets.splice(i, 1); changed(); renderList(); sync(); } });
      if (t.kind === 'dm') {
        const known = !!contactFor(t.pubkey);
        const live = rt && Array.isArray(rt.contacts);
        return h('div', { class: 'row target' },
          h('span', { class: 'pill', text: 'DM' }),
          h('span', { class: 'grow' }, h('b', { text: t.name || 'admin' }), ' ', h('span', { class: 'mono muted small', text: String(t.pubkey).slice(0, 12) })),
          live ? h('span', { class: 'pill ' + (known ? 'ok' : 'warn'), text: known ? 'contact' : 'not a contact',
            title: known ? 'The companion can reach them.' : 'The companion does not have them as a contact, so DMs cannot be sent. Ask them to advertise.' }) : null,
          remove);
      }
      const ch = h('select', { 'aria-label': 'Channel for notification target ' + (i + 1) },
        [...new Set([...openChannels(), t.channel].filter(Boolean))].map((c) => h('option', { value: c, text: c })));
      ch.value = t.channel || '';
      ch.addEventListener('change', () => { t.channel = ch.value; changed(); sync(); });
      return h('div', { class: 'row target' },
        h('span', { class: 'pill', text: 'Channel' }),
        h('label', { class: 'field grow' }, h('span', { class: 'lbl', text: 'Channel' }), ch),
        field('Send in region', textIn(t, 'region', { mono: true, list: 'dl-ntf-rg', ph: 'companion default' }), null, 'region-in'),
        remove);
    }) : [h('p', { class: 'muted', text: 'Nowhere yet.' })]));
  };

  const addChannel = h('button', { type: 'button', text: 'Add a channel', onclick: () => {
    const used = new Set(n.targets.filter((t) => t.kind === 'channel').map((t) => chanNorm(t.channel)));
    const ch = openChannels().find((c) => !used.has(chanNorm(c)));
    if (!ch) { toast(openChannels().length ? 'Every channel slot is already listed.' : 'Add a channel slot on the Scope & Regions tab first.', true); return; }
    n.targets.push({ kind: 'channel', channel: ch, region: '' }); changed(); renderList(); sync();
  } });
  const addAdmin = h('button', { type: 'button', text: 'Add an admin', onclick: () => {
    const taken = new Set(n.targets.filter((t) => t.kind === 'dm').map((t) => String(t.pubkey).toLowerCase()));
    const opts = contacts().filter((c) => !taken.has(String(c.pubkey).toLowerCase()));
    if (!opts.length) {
      toast(contacts().length ? 'Every contact is already listed.' : 'The companion has no contacts yet. Ask the admin to advertise, then try again.', true);
      return;
    }
    const sel = h('select', { 'aria-label': 'Admin to notify' }, opts.map((c) => h('option', { value: c.pubkey, text: (c.name || '(no name)') + '  ' + String(c.pubkey).slice(0, 8) })));
    picker.replaceChildren(h('label', { class: 'field grow' }, h('span', { class: 'lbl', text: 'Admin (from the companion\'s contacts)' }), sel),
      h('button', { type: 'button', class: 'primary', text: 'Add', onclick: () => {
        const c = opts.find((x) => x.pubkey === sel.value);
        if (c) { n.targets.push({ kind: 'dm', pubkey: String(c.pubkey).toLowerCase(), name: String(c.name || '').slice(0, 32) }); changed(); renderList(); sync(); }
        picker.hidden = true;
      } }),
      h('button', { type: 'button', text: 'Cancel', onclick: () => { picker.hidden = true; } }));
    picker.hidden = false; sel.focus();
  } });

  const test = h('button', { type: 'button', text: 'Send a test notification', onclick: async () => {
    test.disabled = true; test.textContent = 'Sending…';
    const r = await runAction('notify_test', {});
    test.textContent = 'Send a test notification'; sync();
    if (!r) return;
    const res = r.result;
    if (!res) toast('Asked the bot; no answer yet. Is it running?', true);
    else if (!res.ok) toast(res.error || 'Nothing was sent.', true);
    else toast('Queued for ' + plural(res.sent, 'target') + '.' + (res.failed && res.failed.length ? ' Not sent: ' + res.failed.join('; ') : ''), !!(res.failed && res.failed.length));
  } });

  const showUpdate = () => { updLine.textContent = updateText(); updLine.classList.toggle('mark', !!(n.events.update && rt && rt.update && rt.update.available)); };
  renderList(); sync(); showUpdate();
  const recent = h('div');
  const renderRecent = () => {
    const items = ((rt && rt.activity) || []).filter((a) => a.kind === 'notify').slice(-5).reverse();
    recent.replaceChildren(items.length
      ? h('ul', { class: 'plain' }, items.map((a) => h('li', {}, h('span', { class: 'muted small', text: ago(a.ts) + ' · ' + (a.detail || '') + ' · ' }), a.text || '')))
      : h('p', { class: 'muted', text: 'None sent since the bot started.' }));
  };
  renderRecent();

  return { el: h('div', {},
    h('div', { class: 'card stack' }, h('h2', { text: 'Operator notifications' }), summary,
      h('p', { class: 'hint', text: 'The bot can tell you on a channel or by DM when something needs you, so you don\'t have to log in to find out. Every message costs airtime like any other, so these are off until you choose.' })),
    h('div', { class: 'card stack' }, h('div', { class: 'row' }, h('h2', { class: 'grow', text: 'Send to' }), addChannel, addAdmin),
      h('p', { class: 'hint', text: 'Everyone on a channel sees what is sent there, so use a private channel slot (one with a secret) for notices only operators should read. DMs reach contacts the companion knows; an admin who has not advertised cannot get them.' }),
      list, picker, datalist('dl-ntf-rg', ['*', ...regionNames()])),
    h('div', { class: 'card stack' }, h('h2', { text: 'What to send' }),
      h('div', { class: 'checks' }, NOTIFY_EVENTS.map(([k, label, hint]) => h('div', { class: 'event' },
        check(label, n.events, k, { onchange: sync }), h('small', { class: 'hint', text: hint }),
        k === 'update' ? updLine : null))),
      field('At most, per hour', numIn(n, 'max_per_hour', { min: 1, max: 60, step: 1, onchange: sync }), '1 to 60 messages on the air, across every kind: one notification to 3 targets counts 3. Extra ones are dropped, not queued.', 'narrow')),
    h('div', { class: 'card stack' }, h('div', { class: 'row' }, h('h2', { class: 'grow', text: 'Recently sent' }), test), recent)),
  refresh: () => { showUpdate(); renderRecent(); } };
}

// ---------------------------------------------------------------- tab: weather
function tabWeather() {
  const w = cfg.weather;
  return { el: h('div', {},
    h('div', { class: 'card stack' }, h('h2', { text: 'Weather (!wx)' }),
      h('p', { class: 'hint', text: 'Users ask for a place: !wx 76131, !wx Karlsruhe, !wx 32.9,-97.3. Places are looked up with OpenStreetMap Nominatim and forecasts come from Open-Meteo. Both are free, need no key, and work worldwide.' }),
      h('div', { class: 'grid' },
        field('Units', sel(w, 'units', [['auto', 'Auto (by the place asked about)'], ['imperial', 'Imperial (F, mph)'], ['metric', 'Metric (C, km/h)']])),
        field('Default country for bare postal codes', textIn(w, 'default_country', { mono: true, ph: 'us' }), 'A bare 76131 is Fort Worth in the US and Karlsruhe in Germany. This picks which one; users can still type "76131 DE". Empty = worldwide.'),
        field('Contact (optional)', textIn(w, 'contact', { mono: true, ph: 'you@example.com' }), 'Added to the User-Agent sent to Nominatim and Open-Meteo, as their usage policies ask.')))) };
}

/* Licenses, attribution and what leaves the repeater (docs/ATTRIBUTION.md). */
function tabAbout() {
  const a = (href, text) => h('a', { href, target: '_blank', rel: 'noopener', text });
  const table = (cols, rows) => h('div', { class: 'tablewrap' }, h('table', {}, h('thead', {}, h('tr', {}, cols.map((c) => h('th', { text: c })))),
    h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c) => h('td', {}, c)))))));
  const p = (...kids) => h('p', {}, ...kids);
  return { el: h('div', {},
    h('div', { class: 'card stack' }, h('h2', { text: 'OpenBot' }),
      p('Version ' + (runningVersion() || '?') + '. Free software under the ', a(REPO_URL + '/blob/main/LICENSE', 'MIT License'), '. Copyright (c) 2026 openhop-openbot-plugin contributors.'),
      p('Source, issues and releases: ', a(REPO_URL, 'github.com/' + REPO), '.'),
      h('p', { class: 'hint', text: 'The logo was generated with Google Gemini for this project.' })),
    h('div', { class: 'card stack' }, h('h2', { text: 'Data and services' }),
      p('Weather data by ', a('https://open-meteo.com/', 'Open-Meteo.com'), ', licensed under ', a('https://creativecommons.org/licenses/by/4.0/', 'CC BY 4.0'), '.'),
      p('Place search by ', a('https://nominatim.org/', 'Nominatim'), '. Data © ', a('https://www.openstreetmap.org/copyright', 'OpenStreetMap contributors'), ', available under the ',
        a('https://opendatacommons.org/licenses/odbl/', 'Open Database License'), '. Position links open ', a('https://www.openstreetmap.org/', 'OpenStreetMap'), '.'),
      table(['Service', 'Used for', 'Terms'], [
        ['Open-Meteo', '!wx forecasts', a('https://open-meteo.com/en/terms', 'Free for non-commercial use; CC BY 4.0')],
        ['Nominatim', 'Turning the place in !wx into a position', a('https://operations.osmfoundation.org/policies/nominatim/', 'Usage policy: one request a second, identified, cached (all kept)')],
        ['CoreScope (your server)', '!path map links, !mpath, region and channel lists', 'Its operator\'s terms'],
        ['v.gd, is.gd, TinyURL, da.gd or your own', 'Short map links (optional)', 'Their own terms; only the map link is sent'],
        ['GitHub', 'Update checks and automatic updates', a('https://docs.github.com/en/site-policy/github-terms/github-terms-of-service', 'GitHub terms')],
      ]),
      h('p', { class: 'hint', text: 'A !wx reply on air has no room for a credit line, so the attribution for its data is here and in the documentation. This page loads nothing from other sites: no web fonts, scripts or map tiles.' })),
    h('div', { class: 'card stack' }, h('h2', { text: 'What leaves the repeater' }),
      p('Nothing is sent anywhere unless a feature that needs it is in use. No telemetry.'),
      table(['To', 'What is sent', 'When'], [
        ['Nominatim', 'The place typed after !wx, the default country, and the User-Agent (OpenBot version and repository, plus your contact if set)', 'A !wx for a place not looked up in 30 days'],
        ['Open-Meteo', 'The place\'s latitude and longitude, and the same User-Agent', 'A !wx not answered for that place in 10 minutes'],
        ['Your CoreScope server', 'Hop and packet hashes; requests for its region and channel lists', 'When CoreScope is on'],
        ['A link shortener', 'The CoreScope map link', 'When a shortener is chosen'],
        ['GitHub', 'A request for this repository\'s releases (User-Agent: openhop-openbot/version, never your contact); the release wheel', 'Update notices or automatic updates on'],
        ['The mesh, on #openbot', 'A signed status: version, uptime, on/off, airtime and budget, replies and drops in 24 h', 'When the bot is on #openbot'],
      ])),
    h('div', { class: 'card stack' }, h('h2', { text: 'Software' }),
      table(['Package', 'License', 'Notes'], [
        [a('https://pypi.org/project/openhop-core/', 'openhop-core'), 'MIT', 'MeshCore protocol, packets and crypto'],
        [a('https://github.com/pyca/pynacl', 'PyNaCl'), 'Apache-2.0', 'Ed25519 signatures; bundles libsodium (ISC)'],
        [a('https://github.com/python-cffi/cffi', 'cffi'), 'MIT-0', 'Used by PyNaCl'],
        [a('https://github.com/eliben/pycparser', 'pycparser'), 'BSD-3-Clause', 'Used by cffi'],
        [a('https://www.pycryptodome.org/', 'PyCryptodome'), 'BSD-2-Clause, Unlicense and MIT', 'Used by openhop-core'],
        [a('https://pyyaml.org/', 'PyYAML'), 'MIT', 'Used by openhop-core'],
      ]),
      p('OpenBot speaks the ', a('https://github.com/meshcore-dev/MeshCore', 'MeshCore'), ' companion protocol and packet formats (MIT) and runs as a plugin of openHop Repeater (', a('https://github.com/openhop-dev', 'openhop-dev'), ').')),
    h('div', { class: 'card stack' }, h('h2', { text: 'Acknowledgements' }),
      h('ul', {},
        h('li', {}, a('https://github.com/Dhovin/meshhub-bot-openhop/', 'Dhovin\'s meshhub-bot-openhop'), ' set the openHop plugin pattern OpenBot follows.'),
        h('li', {}, a('https://github.com/mutiny19/porchlight-openhop-plugin', 'Porchlight'), ' (GPL-3.0) inspired careful sending, packet-sized replies with resend, channel discovery, one-click companion setup and verified updates. OpenBot borrowed ideas and measurements from it, not code.'),
        h('li', { text: 'Everyone on the mesh who tested OpenBot and reported what broke.' })))) };
}

/* The bot as a node: its name, where it is, its clock, and its radio link. */
function tabNode() {
  const node = cfg.node;
  const pos = mapLink(node.latitude, node.longitude, 'Show on a map');
  return { el: h('div', {},
    h('div', { class: 'card stack' }, h('h2', { text: 'This node' }),
      h('div', { class: 'grid' },
        field('Node name', textIn(node, 'name'), 'Renames the radio when the bot connects. Empty keeps its current name.'),
        field('Timezone (IANA)', textIn(node, 'timezone', { mono: true, ph: 'America/Chicago' }), 'For {time}, {date} and announcement schedules.'),
        field('Units for distances', sel(node, 'units', [['imperial', 'Imperial'], ['metric', 'Metric']])))),
    h('div', { class: 'card stack' }, h('div', { class: 'row' }, h('h2', { class: 'grow', text: 'Position' }), pos || null),
      h('p', { class: 'hint', text: 'Used for !path distances. Empty uses the position the companion advertises, if any.' }),
      h('div', { class: 'grid' },
        field('Latitude', numIn(node, 'latitude', { nullable: true, min: -90, max: 90, ph: 'e.g. 32.9' })),
        field('Longitude', numIn(node, 'longitude', { nullable: true, min: -180, max: 180, ph: 'e.g. -97.3' })))),
    h('div', { class: 'card stack' }, h('h2', { text: 'Companion and radio' }),
      h('p', { class: 'hint', text: 'Connect, Rotate key and Remove are on the Status tab. Change these only for a companion you set up by hand.' }),
      h('div', { class: 'grid' },
        field('Companion host', textIn(cfg.companion, 'host', { mono: true })), field('Companion port', numIn(cfg.companion, 'port', { min: 1, max: 65535, step: 1 })),
        field('Path hash bytes', numIn(node, 'path_hash_bytes', { min: 1, max: 3, step: 1 }), 'Bytes per hop hash (1 to 3). Must match the mesh.'),
        field('Preamble (symbols)', numIn(node, 'preamble_symbols', { min: 4, max: 64, step: 1 }), 'Only for the airtime estimate on the Usage tab. Most MeshCore radios use 16.')))) };
}

// ---------------------------------------------------------------- tab: send
const sendState = { channel: '', region: '', text: '' };
function tabSend() {
  const S = sendState;
  if (!S.channel) S.channel = channelNames()[0] || '';
  const [cnt, upd] = byteCounter(() => S.text);
  const ta = h('textarea', { class: 'mono', rows: 3, 'aria-label': 'Message text' }); ta.value = S.text;
  ta.addEventListener('input', () => { S.text = ta.value; upd(); });
  const ch = h('input', { class: 'mono', list: 'dl-ch', autocomplete: 'off' }); ch.value = S.channel; ch.addEventListener('input', () => { S.channel = ch.value; });
  const rg = h('input', { class: 'mono', list: 'dl-rg', autocomplete: 'off', placeholder: 'default scope' }); rg.value = S.region; rg.addEventListener('input', () => { S.region = rg.value; });
  const res = h('div', { 'aria-live': 'polite' });
  const btn = h('button', { type: 'button', class: 'primary', text: 'Send message', onclick: async () => {
    if (!S.channel.trim() || !S.text.trim()) { toast('Pick a channel and enter text.', true); return; }
    if (bytes(S.text) > MAX_BYTES && !confirm('Text is over ' + MAX_BYTES + ' bytes and will be truncated. Send anyway?')) return;
    btn.disabled = true; res.replaceChildren(h('p', { class: 'muted', text: 'Queuing...' }));
    const r = await runAction('send', { channel: S.channel.trim(), text: S.text, region: S.region.trim() });
    btn.disabled = false; res.replaceChildren(r ? resultNode(r) : '');
  } });
  return { el: h('div', { class: 'card stack' }, h('h2', { text: 'Send a message' }),
    h('p', { class: 'hint', text: 'Transmits from this node, subject to the TX rate limits in Advanced.' }),
    h('div', { class: 'grid' }, field('Channel (name or slot number)', ch), field('Region', rg, 'Empty = default, * = unscoped, or #name.')),
    h('label', { class: 'field' }, h('span', { class: 'lbl', text: 'Text' }), ta, h('small', {}, cnt)),
    h('div', { class: 'row' }, btn), res, datalist('dl-ch', channelNames()), datalist('dl-rg', ['*', ...regionNames()])) };
}

// ---------------------------------------------------------------- tab: usage
const USAGE_PRESETS = [['24h', '24 h'], ['7d', '7 d'], ['30d', '30 d'], ['90d', '90 d'], ['1y', '1 y']];
const USAGE = { range: '24h', from: '', to: '', key: '', data: null, err: '', loading: false, formErr: '', render: null };
const SVGNS = 'http://www.w3.org/2000/svg';
function svg(tag, props, ...kids) {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(props || {})) if (v != null && v !== false) e.setAttribute(k, v);
  kids.forEach((c) => { if (c != null) e.append(c instanceof Node ? c : document.createTextNode(String(c))); });
  return e;
}
const usageArgs = () => (USAGE.range ? { range: USAGE.range } : { from: USAGE.from, to: USAGE.to });
async function usageLoad(force) {
  const args = usageArgs();
  const key = JSON.stringify(args);
  if (!force && key === USAGE.key && USAGE.data) return;
  if (USAGE.loading && key === USAGE.key) return;
  USAGE.key = key; USAGE.loading = true; USAGE.err = '';
  if (USAGE.render) USAGE.render();
  const r = await runAction('usage', args, { timeout: 20000 });
  if (USAGE.key !== key) return; // superseded by a newer request
  USAGE.loading = false;
  if (!r || !r.result) { USAGE.err = r ? "The bot didn't answer; is it running?" : 'The request was not sent.'; if (!r) USAGE.key = ''; }
  else if (!r.result.ok) { USAGE.err = r.result.error || 'The bot rejected this request.'; USAGE.key = ''; }
  else { USAGE.data = r.result; }
  if (USAGE.render) USAGE.render();
}
function niceStep(max) { // tick step giving ~4 whole-number ticks
  const raw = Math.max(1, max) / 4, p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p;
  return Math.max(1, (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p);
}
// o (optional): fixed series keys with colors and names, instead of the top commands.
// { keys: [...], colors: {key: '--c1'}, names: {key: 'label'}, title, what, legend, none }
function usageChart(d, host, o = {}) {
  const series = d.series || [];
  const totalBy = {};
  series.forEach((b) => Object.entries(b.counts || {}).forEach(([k, n]) => { totalBy[k] = (totalBy[k] || 0) + n; }));
  const trig = {}; (d.commands || []).forEach((c) => { trig[c.id] = c.trigger || c.id; });
  const ranked = o.keys ? o.keys.filter((k) => totalBy[k] > 0) : Object.keys(totalBy).filter((k) => totalBy[k] > 0).sort((a, b) => totalBy[b] - totalBy[a]);
  const top = o.keys ? ranked : ranked.slice(0, 6);
  const hasOther = !o.keys && ranked.length > 6;
  const keys = hasOther ? [...top, 'other'] : top;
  const colorOf = (k) => 'var(' + (o.colors ? o.colors[k] : k === 'other' ? '--c-other' : '--c' + (top.indexOf(k) + 1)) + ')';
  const nameOf = (k) => (o.names ? o.names[k] || k : k === 'other' ? 'other (' + (ranked.length - 6) + (ranked.length === 7 ? ' command)' : ' commands)') : trig[k] || k);
  const bucketCounts = (b) => {
    const out = {}; let other = 0;
    Object.entries(b.counts || {}).forEach(([k, n]) => { if (!n) return; if (top.includes(k)) out[k] = n; else other += n; });
    if (other) out.other = other;
    return out;
  };
  const sums = series.map((b) => Object.values(b.counts || {}).reduce((a, n) => a + n, 0));
  const peak = Math.max(1, ...sums), tstep = niceStep(peak), ymax = Math.ceil(peak / tstep) * tstep;
  const tip = h('div', { class: 'chart-tip', hidden: true, role: 'presentation' });
  const legend = h('ul', { class: 'legend', 'aria-label': o.legend || 'Commands' }, keys.map((k) => h('li', {}, h('i', { style: 'background:' + colorOf(k) }), h('span', { class: 'mono', text: nameOf(k) }), h('span', { class: 'muted', text: String(k === 'other' ? ranked.slice(6).reduce((a, x) => a + totalBy[x], 0) : totalBy[k]) }))));
  const box = h('div', { class: 'chart-box' });
  let lastW = 0;
  const draw = () => {
    const W = Math.max(280, Math.floor(box.clientWidth));
    if (W === lastW) return;
    lastW = W;
    const H = W < 480 ? 200 : 240, L = 34, R = 6, T = 8, B = 24;
    const pw = W - L - R, ph = H - T - B, n = series.length || 1;
    const step = pw / n, bw = Math.max(1, Math.min(28, step * 0.72));
    const y = (v) => T + ph - (v / ymax) * ph;
    const el = svg('svg', { width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': 'Stacked bars of ' + (o.what || 'command requests') + ' per ' + d.bucket + ', ' + d.label + '. Exact numbers are in the tables below.' });
    for (let v = 0; v <= ymax; v += tstep) {
      const i = v;
      el.append(svg('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), class: i ? 'grid-line' : 'axis-line' }),
        svg('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end', class: 'ax' }, v));
    }
    const maxLabels = Math.max(2, Math.floor(pw / (d.bucket === 'hour' ? 44 : 64)));
    const every = Math.ceil(n / maxLabels);
    series.forEach((b, i) => {
      const cx = L + step * i + step / 2, x0 = cx - bw / 2;
      if (i % every === 0) el.append(svg('text', { x: cx, y: H - 6, 'text-anchor': 'middle', class: 'ax' }, b.label));
      let acc = 0;
      const cnt = bucketCounts(b);
      keys.forEach((k) => {
        const v = cnt[k]; if (!v) return;
        const y1 = y(acc + v), y0 = y(acc); acc += v;
        el.append(svg('rect', { x: x0, y: y1, width: bw, height: Math.max(0.5, y0 - y1), fill: colorOf(k), class: 'seg' }));
      });
      const desc = b.label + ': ' + (sums[i] ? Object.entries(cnt).map(([k, v]) => nameOf(k) + ' ' + v).join(', ') + ' (total ' + sums[i] + ')' : (o.none || 'No requests').toLowerCase());
      const hit = svg('rect', { x: L + step * i, y: T, width: step, height: ph, class: 'hit' }, svg('title', {}, desc));
      const show = () => {
        tip.replaceChildren(h('b', { text: b.label }), ...(sums[i] ? Object.entries(cnt).map(([k, v]) => h('div', {}, h('i', { style: 'background:' + colorOf(k) }), h('span', { class: 'mono', text: nameOf(k) }), h('span', { text: String(v) }))) : [h('div', { class: 'muted', text: o.none || 'No requests' })]));
        tip.hidden = false;
        const tw = tip.offsetWidth;
        tip.style.left = Math.max(0, Math.min(W - tw, cx - tw / 2)) + 'px';
        tip.style.top = Math.max(0, y(sums[i]) - tip.offsetHeight - 6) + 'px';
      };
      hit.addEventListener('mouseenter', show); hit.addEventListener('mouseleave', () => { tip.hidden = true; });
      hit.addEventListener('touchstart', show, { passive: true });
      el.append(hit);
    });
    box.replaceChildren(el, tip);
  };
  if (window.ResizeObserver) new ResizeObserver(draw).observe(box);
  requestAnimationFrame(draw);
  return h('div', { class: 'card' }, h('h3', { text: o.title || 'Requests per ' + d.bucket }), legend, box);
}
const TRAFFIC_CHART = { keys: ['unscoped', 'scoped', 'unknown', 'direct'],
  colors: { unscoped: '--c2', scoped: '--c3', unknown: '--c-other', direct: '--c1' },
  names: { unscoped: 'no region', scoped: 'in a region', unknown: 'could not tell', direct: 'direct' },
  what: 'channel messages', legend: 'How messages were scoped', none: 'No messages' };
function radioLabel(r) {
  const cr = r.cr <= 4 ? r.cr + 4 : r.cr;
  return (r.freq_khz / 1000).toFixed(3) + ' MHz · SF' + r.sf + ' · ' + (r.bw_hz / 1000) + ' kHz · CR 4/' + cr;
}
const TX_CHART = { keys: ['reply', 'follow-up', 'nudge', 'announce', 'send', 'advert', 'notify'],
  colors: { reply: '--c1', 'follow-up': '--c5', nudge: '--c2', announce: '--c3', send: '--c4', advert: '--c6', notify: '--c-other' },
  names: { reply: 'replies', 'follow-up': 'follow-ups', nudge: 'unscoped replies', announce: 'announcements', send: 'manual sends', advert: 'adverts', notify: 'notifications' },
  what: 'messages the bot sent', legend: 'What the bot sent', none: 'Nothing sent' };
function usageAirtime(d, host) {
  const a = d.airtime;
  if (!a) return [];
  const t = a.totals || {};
  const secs = (ms) => (ms == null ? '-' : ms < 10000 ? (ms / 1000).toFixed(1) + ' s' : Math.round(ms / 1000) + ' s');
  const pct = (v) => (v == null ? '-' : v > 0 && v < 0.01 ? '<0.01%' : v.toFixed(2) + '%');
  const stat = (v, l) => h('div', { class: 'counter' }, h('b', { text: String(v ?? 0) }), h('span', { text: l }));
  const radio = rt && rt.status && rt.status.radio;
  const how = radio ? 'Estimated from each message\'s size and the companion\'s radio (' + radioLabel(radio) + ', preamble ' + radio.preamble + ').'
    : 'Airtime is estimated once the companion has reported its radio settings.';
  const busy = a.busiest_hour;
  const head = h('div', { class: 'card' }, h('h2', { text: 'What the bot sent' }),
    h('p', { class: 'hint', text: how + ' This is the bot\'s own transmission only: each repeater that forwards a flood sends it again.' + (t.unestimated ? ' ' + t.unestimated + ' sent before the radio settings were known have no estimate.' : '') }),
    h('div', { class: 'counters' }, stat(t.sent, 'messages sent'), stat(secs(t.airtime_ms), 'on air'), stat(pct(t.share_pct), 'of the time'),
      stat(busy ? secs(busy.airtime_ms) : '-', busy ? 'busiest hour (' + busy.label + ', ' + pct(busy.share_pct) + ')' : 'busiest hour'),
      stat((t.failed || 0) + (t.dropped || 0), 'not sent')));
  if (!t.sent && !t.failed && !t.dropped) return [head, h('div', { class: 'card usage-msg' }, h('b', { text: 'Nothing sent in this window.' }))];
  return [head,
    usageChart({ series: a.series, bucket: a.bucket, label: d.label }, host, { ...TX_CHART, title: 'Messages sent per ' + a.bucket }),
    usageTable('By kind', [['Kind'], ['Sent', true], ['Not sent', true], ['On air', true], ['Per message', true]],
      (a.kinds || []).map((k) => [TX_CHART.names[k.kind] || k.kind, k.sent, k.failed + k.dropped, secs(k.airtime_ms), k.sent && k.airtime_ms ? Math.round(k.airtime_ms / k.sent) + ' ms' : '-']), 'Nothing sent.')];
}
function usageTraffic(d, host) {
  const t = d.traffic;
  if (!t) return [];
  const tot = t.totals || {};
  const pct = (v) => (v == null ? '-' : v + '%');
  const stat = (v, l) => h('div', { class: 'counter' }, h('b', { text: String(v ?? 0) }), h('span', { text: l }));
  const head = h('div', { class: 'card' }, h('h2', { text: 'Channel traffic by region' }),
    h('p', { class: 'hint', text: 'Every channel message the radio heard, by whether it carried a region. "No region" is a plain flood, which every repeater forwards across the whole mesh. "Could not tell" means the packet could not be matched to the message; it is left out of the share.' }),
    h('div', { class: 'counters' }, stat(tot.messages, 'messages'), stat(pct(tot.unscoped_pct), 'with no region'), stat(tot.nudges, 'unscoped replies sent')));
  if (!tot.messages) return [head, h('div', { class: 'card usage-msg' }, h('b', { text: 'No channel messages heard in this window.' }))];
  return [head,
    usageChart({ series: t.series, bucket: t.bucket, label: d.label }, host, { ...TRAFFIC_CHART, title: 'Channel messages per ' + t.bucket }),
    h('div', { class: 'grid wide' },
      usageTable('Channels', [['Channel'], ['Messages', true], ['No region', true], ['In a region', true], ['Could not tell', true], ['No-region share', true], ['Replies sent', true]],
        (t.channels || []).map((c) => [c.name, c.messages, c.unscoped, c.scoped, c.unknown, pct(c.unscoped_pct), c.nudges]), 'No channels.'),
      usageTable('Messages in a region', [['Region'], ['Messages', true]], (t.regions || []).map((r) => [r.name, r.requests]), 'No messages carried a region.'))];
}
function usageTable(title, cols, rows, empty) {
  return h('div', { class: 'card' }, h('h3', { text: title }),
    rows.length ? h('div', { class: 'tablewrap' }, h('table', {}, h('thead', {}, h('tr', {}, cols.map(([t, num]) => h('th', { class: num ? 'num' : '', text: t })))),
      h('tbody', {}, rows.map((r) => h('tr', {}, r.map((v, i) => h('td', { class: (cols[i][1] ? 'num ' : '') + (cols[i][2] || ''), text: String(v) })))))))
      : h('p', { class: 'muted', text: empty || 'Nothing to show.' }));
}
function tabUsage() {
  const out = h('div', { class: 'usage-out' });
  const presets = h('div', { class: 'row seg-btns', role: 'group', 'aria-label': 'Time window' });
  const fromIn = h('input', { type: 'date', 'aria-label': 'From date', value: USAGE.from });
  const toIn = h('input', { type: 'date', 'aria-label': 'To date', value: USAGE.to });
  const formErr = h('p', { class: 'form-err', role: 'alert', hidden: true });
  const apply = h('button', { type: 'button', text: 'Apply', onclick: () => {
    if (!fromIn.value || !toIn.value) { formErr.textContent = 'Pick both a From and a To date.'; formErr.hidden = false; return; }
    if (fromIn.value > toIn.value) { formErr.textContent = 'From must be on or before To.'; formErr.hidden = false; return; }
    formErr.hidden = true;
    USAGE.range = ''; USAGE.from = fromIn.value; USAGE.to = toIn.value;
    drawPresets(); usageLoad();
  } });
  const drawPresets = () => presets.replaceChildren(...USAGE_PRESETS.map(([id, label]) => h('button', { type: 'button', text: label, class: USAGE.range === id ? 'sel' : '', 'aria-pressed': String(USAGE.range === id),
    onclick: () => { USAGE.range = id; formErr.hidden = true; drawPresets(); usageLoad(); } })));
  const render = () => {
    const d = USAGE.data, kids = [];
    if (USAGE.err) kids.push(h('div', { class: 'card usage-msg bad', role: 'alert' }, h('b', { text: 'Could not load usage. ' }), USAGE.err, ' ', h('button', { type: 'button', class: 'sm', text: 'Retry', onclick: () => usageLoad(true) })));
    if (d) {
      const t = d.totals || {};
      const stat = (v, l) => h('div', { class: 'counter' }, h('b', { text: String(v ?? 0) }), h('span', { text: l }));
      const body = [h('div', { class: 'card' }, h('div', { class: 'row' }, h('h2', { class: 'grow', text: d.label || 'Usage' }), h('span', { class: 'muted small', text: d.tz || '' })),
        h('div', { class: 'counters' }, stat(t.requests, 'requests'), stat(t.answered, 'answered'), stat(t.skipped, 'skipped')))];
      if (!t.requests) body.push(h('div', { class: 'card usage-msg' }, h('b', { text: 'No commands in this window.' }), ' Try a longer range.'));
      else {
        body.push(usageChart(d, out));
        body.push(h('div', { class: 'grid wide' },
          usageTable('Commands', [['Command'], ['Answered', true], ['Skipped', true]], (d.commands || []).map((c) => [c.trigger || c.id, c.answered, c.skipped]).map((r) => r), 'No commands.'),
          usageTable('Skipped by reason', [['Reason'], ['Count', true]], (d.skipped || []).map((s) => [s.reason, s.count]), 'Nothing was skipped.'),
          usageTable('Top requesters', [['Name'], ['Requests', true]], (d.requesters || []).map((x) => [x.name, x.requests]), 'No requesters.'),
          usageTable('Channels', [['Channel'], ['Requests', true]], (d.channels || []).map((x) => [x.name, x.requests]), 'No channels.'),
          usageTable('Regions', [['Region'], ['Requests', true]], (d.regions || []).map((x) => [x.name, x.requests]), 'No regions.')));
      }
      body.push(...usageAirtime(d, out));
      body.push(...usageTraffic(d, out));
      kids.push(h('div', { class: 'usage-data' + (USAGE.loading ? ' dim' : ''), 'aria-busy': String(USAGE.loading) }, body));
    }
    if (USAGE.loading) kids.unshift(h('p', { class: 'muted usage-loading', role: 'status', text: d ? 'Updating...' : 'Loading usage...' }));
    out.replaceChildren(...kids);
  };
  USAGE.render = render;
  drawPresets(); render(); usageLoad();
  return { el: h('div', {},
    h('div', { class: 'card usage-bar' }, h('div', { class: 'row' }, presets,
      h('span', { class: 'grow' }),
      h('label', { class: 'row date' }, h('span', { class: 'muted small', text: 'From' }), fromIn),
      h('label', { class: 'row date' }, h('span', { class: 'muted small', text: 'To' }), toIn), apply), formErr),
    out) };
}

// ---------------------------------------------------------------- tab: activity / nodes
const actFilter = new Set();
function tabActivity() {
  const KINDS = ['rx', 'reply', 'skip', 'nudge', 'ban', 'notify', 'announce', 'alert', 'tx', 'error'];
  const log = h('div', { class: 'log', role: 'log', 'aria-label': 'Activity log' });
  const filters = h('div', { class: 'row' }, h('span', { class: 'muted', text: 'Show:' }), KINDS.map((k) => {
    const cb = h('input', { type: 'checkbox', checked: !actFilter.size || actFilter.has(k) });
    cb.addEventListener('change', () => {
      const cur = new Set(actFilter.size ? actFilter : KINDS);
      cb.checked ? cur.add(k) : cur.delete(k);
      actFilter.clear(); if (cur.size !== KINDS.length) cur.forEach((x) => actFilter.add(x));
      refresh();
    });
    return h('label', { class: 'chk k-' + k }, cb, h('span', { text: k }));
  }));
  const refresh = () => {
    const ev = ((rt && rt.activity) || []).filter((e) => !actFilter.size || actFilter.has(e.kind)).slice().reverse();
    log.replaceChildren(...(ev.length ? ev.map((e) => h('div', { class: 'ev' },
      h('span', { class: 'muted', text: clock(e.ts) }), h('span', { class: 'kind k-' + e.kind, text: e.kind }),
      h('span', { class: 'msg' },
        [e.channel, e.region && e.region !== '*' ? e.region : null, e.sender ? e.sender + ':' : null].filter(Boolean).map((x, i, a) => h('span', { class: 'muted', text: x + (i < a.length - 1 && !x.endsWith(':') ? ' ' : ' ') })),
        e.text || '', e.detail ? h('span', { class: 'muted', text: '  [' + e.detail + ']' }) : null)))
      : [h('p', { class: 'muted', text: rtState === 'ok' ? 'No matching activity yet.' : 'No activity data.' })]));
  };
  refresh();
  return { el: h('div', {}, h('div', { class: 'row', style: 'margin-bottom:8px' }, h('h2', { class: 'grow', text: 'Activity' }), filters), h('div', { class: 'card' }, log)), refresh };
}
/* Every node the bot knows, searched and sorted by the bot (store.search_nodes),
 * a page at a time. */
const NODES = { q: '', type: '', sort: 'last', desc: true, offset: 0, data: null, loading: false, err: '' };
const NODE_COLS = [['name', 'Name'], ['type', 'Type'], [null, 'Key'], ['last', 'Last heard'], ['first', 'First heard'],
  ['hops', 'Hops', 'num'], ['snr', 'SNR', 'num'], ['adverts', 'Adverts', 'num'], [null, 'Position']];
function tabNodes() {
  const body = h('div');
  const q = h('input', { type: 'search', placeholder: 'Name, or the start of a key', 'aria-label': 'Search nodes', autocomplete: 'off' });
  q.value = NODES.q;
  const typeSel = h('select', { 'aria-label': 'Node type', style: 'width:auto' });
  let timer = null;
  const load = async () => {
    NODES.loading = true; NODES.err = ''; paint();
    const r = await runAction('nodes', { q: NODES.q, type: NODES.type, sort: NODES.sort, desc: NODES.desc, offset: NODES.offset, limit: 100 }, { readOnly: true, timeout: 15000 });
    NODES.loading = false;
    const res = r && r.result;
    if (!res) NODES.err = r ? 'The bot did not answer. Is it running?' : 'Could not ask the bot.';
    else if (!res.ok) NODES.err = res.error || 'The search failed.';
    else NODES.data = res;
    paint();
  };
  q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { NODES.q = q.value.trim(); NODES.offset = 0; load(); }, 500); });
  q.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { clearTimeout(timer); NODES.q = q.value.trim(); NODES.offset = 0; load(); } });
  typeSel.addEventListener('change', () => { NODES.type = typeSel.value; NODES.offset = 0; load(); });
  const sortBy = (key) => () => {
    if (NODES.sort === key) NODES.desc = !NODES.desc;
    else { NODES.sort = key; NODES.desc = key === 'last' || key === 'adverts'; }
    NODES.offset = 0; load();
  };
  const paint = () => {
    const d = NODES.data;
    const types = (d && d.types) || {};
    const all = Object.values(types).reduce((a, b) => a + b, 0);
    typeSel.replaceChildren(h('option', { value: '', text: 'All types' + (d ? ' (' + all + ')' : '') }),
      ...Object.keys(types).sort().map((t) => h('option', { value: t, text: t + ' (' + types[t] + ')' })));
    typeSel.value = NODES.type;
    const head = h('tr', {}, NODE_COLS.map(([key, label, cls]) => {
      const on = key && NODES.sort === key;
      return h('th', { class: cls || '', 'aria-sort': on ? (NODES.desc ? 'descending' : 'ascending') : null },
        key ? h('button', { type: 'button', class: 'th-sort' + (on ? ' on' : ''), onclick: sortBy(key), text: label + (on ? (NODES.desc ? ' ▼' : ' ▲') : '') }) : label);
    }));
    const rows = (d && d.nodes) || [];
    const from = d ? d.offset + 1 : 0, to = d ? d.offset + rows.length : 0;
    const pager = d && d.total > d.limit ? h('div', { class: 'row' },
      h('button', { type: 'button', text: 'Previous', disabled: NODES.loading || d.offset === 0, onclick: () => { NODES.offset = Math.max(0, d.offset - d.limit); load(); } }),
      h('button', { type: 'button', text: 'Next', disabled: NODES.loading || to >= d.total, onclick: () => { NODES.offset = d.offset + d.limit; load(); } })) : null;
    body.replaceChildren(...[      // the DOM prints null as "null": drop empty slots
      h('div', { class: 'row', style: 'margin-bottom:8px' },
        h('span', { class: 'muted small grow', text: NODES.loading ? 'Searching…' : d ? (d.total ? 'Showing ' + from + '–' + to + ' of ' + d.total.toLocaleString() : '') : '' }), pager),
      NODES.err ? h('p', { class: 'bad', text: NODES.err }) : null,
      rows.length ? h('div', { class: 'tablewrap card' + (NODES.loading ? ' busy' : '') }, h('table', {}, h('thead', {}, head),
        h('tbody', {}, rows.map((n) => h('tr', {},
          h('td', { text: n.name || '(unnamed)' }), h('td', { text: n.type || '' }),
          h('td', { class: 'mono', title: n.pubkey, text: String(n.pubkey || '').slice(0, 8) }),
          h('td', { title: n.last_heard ? new Date(n.last_heard * 1000).toLocaleString() : '', text: n.last_heard ? ago(n.last_heard) : '' }),
          h('td', { title: n.first_heard ? new Date(n.first_heard * 1000).toLocaleString() : '', text: n.first_heard ? ago(n.first_heard) : '' }),
          h('td', { class: 'num', text: n.hops ?? '' }), h('td', { class: 'num', text: n.snr ?? '' }), h('td', { class: 'num', text: n.adverts ?? '' }),
          h('td', {}, mapLink(n.latitude, n.longitude)))))))
        : d && !NODES.loading ? h('p', { class: 'muted', text: NODES.q || NODES.type ? 'No nodes match.' : 'No nodes heard yet. They appear as the radio hears adverts and messages.' })
          : NODES.loading ? null : h('p', { class: 'muted', text: 'Loading nodes…' }),
      pager ? h('div', { style: 'margin-top:8px' }, pager.cloneNode(true)) : null].filter(Boolean));
    // cloneNode drops listeners: rebuild the bottom pager's handlers
    if (pager) {
      const [prev, next] = body.lastChild.querySelectorAll('button');
      prev.onclick = () => { NODES.offset = Math.max(0, d.offset - d.limit); load(); };
      next.onclick = () => { NODES.offset = d.offset + d.limit; load(); };
    }
  };
  paint();
  load();
  const r = (rt && rt.roster) || {};
  return { el: h('div', {},
    h('div', { class: 'row', style: 'margin-bottom:8px' }, h('h2', { class: 'grow', text: 'Nodes' }),
      h('span', { class: 'pill', text: (r.nodes ?? 0) + ' nodes known' }), h('span', { class: 'pill', text: (r.repeaters ?? 0) + ' repeaters' })),
    h('div', { class: 'row', style: 'margin-bottom:8px' }, h('div', { class: 'grow' }, q), typeSel,
      h('button', { type: 'button', text: 'Refresh', onclick: load })),
    body) };
}

// ---------------------------------------------------------------- tab: channels
const CHANNEL_SRC = { public: 'well-known key', slot: 'bot slot', builtin: 'common name', operator: 'your list', page: 'added here', corescope: 'CoreScope', chat: 'seen in chat', onair: 'suggested on air' };
function tabChannels() {
  const d = cfg.discovery;
  const contacts = () => (rt && Array.isArray(rt.contacts) ? rt.contacts : []);
  const nameOf = (pk) => { const c = contacts().find((x) => String(x.pubkey).toLowerCase().startsWith(String(pk).toLowerCase())); return c ? c.name : ''; };
  const body = h('div');
  const peersBox = h('div');
  const addIn = h('input', { class: 'mono', placeholder: '#name', 'aria-label': 'Channel name to try', autocomplete: 'off' });
  const addBtn = h('button', { type: 'button', text: 'Try this name', onclick: async () => {
    const v = addIn.value.trim();
    if (!validChan(v)) { toast('A channel name is # then up to 31 letters, digits, _ or -.', true); return; }
    addBtn.disabled = true;
    const r = await runAction('channel_add', { name: v });
    addBtn.disabled = false;
    const res = r && r.result;
    if (!res) return;
    if (!res.ok) { toast(res.error || 'Failed', true); return; }
    const o = res;      // mailbox results are flat: {ok, status, name, heard}
    toast({ listed: o.name + ': listed, ' + o.heard + ' packets heard', already: o.name + ' is already listed', shown: o.name + ' is shown again', pending: o.name + ': not heard yet; it will be listed when it is' }[o.status] || o.status);
    addIn.value = '';
  } });
  const act = async (action, name) => { const r = await runAction(action, { name }); if (r && r.result && !r.result.ok) toast(r.result.error || 'Failed', true); };
  const fetchBtn = h('button', { type: 'button', class: 'sm', text: 'Fetch now', onclick: async () => {
    fetchBtn.disabled = true;
    const r = await runAction('channel_names', {}, { timeout: 30000 });
    fetchBtn.disabled = false;
    const res = r && r.result;
    if (res) toast(res.ok ? 'CoreScope knows ' + res.names + ' names; ' + res.listed + ' newly listed' : res.error, !res.ok);
  } });
  const refresh = () => {
    const ob = (rt && rt.openbots) || {};
    const running = runningVersion();
    const peers = ob.peers || [];
    peersBox.replaceChildren(h('div', { class: 'card stack' }, h('h2', { text: 'OpenBots on #openbot' }),
      h('p', { class: 'hint', text: ob.slot == null
        ? 'Not on #openbot. Add it under "Also join" on the Scope & Regions tab to meet other OpenBots there.'
        : 'On #openbot (slot ' + ob.slot + '). OpenBots there share a signed status (version, uptime, airtime, load) at start and every 6 hours, as channel data that chat apps do not show. Only statuses whose signature checks out are listed. Last status sent: ' + (ob.status_at ? ago(ob.status_at) : 'not yet') + '.' + (ob.load_factor > 1 ? ' Neighbours are busy: this bot waits ' + ob.load_factor.toFixed(1) + 'x as long for quiet air.' : '') }),
      peers.length ? h('div', { class: 'tablewrap' }, h('table', {}, h('thead', {}, h('tr', {}, ['OpenBot', 'Version', 'On', 'Up', 'Airtime (last h)', 'Replies 24 h', 'Dropped 24 h', 'Hops', 'Last status'].map((t) => h('th', { text: t })))),
        h('tbody', {}, peers.map((p) => {
          const rel = running && p.version ? cmpVer(p.version, running) : 0;
          return h('tr', {}, h('td', { title: p.pubkey, text: p.name }),
            h('td', { class: 'mono' + (rel > 0 ? ' warn' : ''), text: p.version + (rel > 0 ? ' (newer)' : rel < 0 ? ' (older)' : '') }),
            h('td', { text: p.active ? 'yes' : 'off' }), h('td', { text: dur(p.uptime_s) }),
            h('td', { text: p.airtime_s.toFixed(1) + ' / ' + p.budget_s + ' s' }), h('td', { text: p.replies }), h('td', { text: p.dropped }),
            h('td', { text: p.hops ?? '' }), h('td', { text: ago(p.last_seen) }));
        }))))
        : h('p', { class: 'muted', text: 'No other OpenBots heard yet.' })));
    const x = (rt && rt.discovery) || {};
    const rows = x.channels || [];
    const cs = x.corescope || {};
    body.replaceChildren(h('div', { class: 'card stack' },
      h('div', { class: 'row' }, h('h2', { class: 'grow', text: 'Channels heard nearby' }), cs.enabled ? fetchBtn : null),
      h('div', { class: 'row' },
        h('span', { class: 'pill', text: rows.filter((r) => !r.hidden).length + ' channels found' }),
        h('span', { class: 'pill', text: (x.private_7d ?? 0) + ' private or unknown (7 days)' }),
        h('span', { class: 'muted small', text: (x.candidates ?? 0) + ' names being tried, ' + (x.samples ?? 0) + ' packets kept to test them on' })),
      rows.length ? h('div', { class: 'tablewrap' }, h('table', {}, h('thead', {}, h('tr', {}, ['Channel', '24 h', '7 days', 'Found by', 'First heard', 'Last heard', ''].map((t, i) => h('th', { class: i === 1 || i === 2 ? 'num' : '', text: t })))),
        h('tbody', {}, rows.map((r) => h('tr', { class: r.hidden ? 'muted' : '' },
          h('td', { class: 'mono', text: r.name + (r.hidden ? ' (hidden)' : '') }), h('td', { class: 'num', text: r.day }), h('td', { class: 'num', text: r.week }),
          h('td', { text: (CHANNEL_SRC[r.source] || r.source) + (r.added_by ? ' (' + r.added_by + ')' : '') }),
          h('td', { text: r.first_heard ? ago(r.first_heard) : '' }), h('td', { text: r.last_heard ? ago(r.last_heard) : '' }),
          h('td', {}, r.source === 'slot' || r.source === 'public' ? null : h('button', { type: 'button', class: 'sm', text: r.hidden ? 'Show' : 'Hide', 'aria-label': (r.hidden ? 'Show ' : 'Hide ') + r.name, onclick: () => act(r.hidden ? 'channel_show' : 'channel_hide', r.name) })))))))
        : h('p', { class: 'muted', text: x.enabled === false ? 'Channel discovery is off.' : 'No channels found yet. They appear as the radio hears traffic on a channel whose name the bot has tried.' }),
      h('p', { class: 'hint', text: cs.enabled ? 'Names from CoreScope: ' + (cs.error ? 'failed (' + cs.error + ')' : cs.fetched_at ? cs.names + ', fetched ' + ago(cs.fetched_at) : 'not fetched yet') + '.' : 'CoreScope names are off (or CoreScope is).' })));
  };
  refresh();
  return { el: h('div', {},
    body,
    peersBox,
    h('div', { class: 'card stack' }, h('h2', { text: 'Try a name' }),
      h('p', { class: 'hint', text: 'Hashtag channels have a key anyone can work out from the name. The bot keeps a few packets from channels it does not know and lists a name once its key decrypts one. Nothing is said on air, and no message text is kept. Anyone can also send "!channel add #name".' }),
      h('div', { class: 'row' }, h('div', { class: 'grow' }, addIn), addBtn)),
    h('div', { class: 'card stack' }, h('h2', { text: 'Discovery settings' }),
      h('div', {}, check('Find channels', d, 'enabled'), h('p', { class: 'hint', text: 'Listen for hashtag channels on traffic the radio hears.' })),
      h('div', {}, check('Try the channel names CoreScope knows', d, 'corescope'), h('p', { class: 'hint', text: 'Every 30 minutes, from CoreScope\'s channel list (needs CoreScope on). "!channel" also lists the ones CoreScope saw active in the last 24 hours.' })),
      field('Your names to try', chips(d.names, { ph: '#name, then Enter', aria: 'Add a channel name' }), 'Common names (#test, #bot, #weather...) and your regions are always tried, as are #tags people mention in chat.'),
      h('p', { class: 'hint', text: 'Hiding a channel on air ("!channel del #name") takes a DM from an admin: set admins on the Moderation tab.' + (d.admins.length ? ' These keys, set here before, can too: ' + d.admins.map((a) => nameOf(a) || a.slice(0, 12)).join(', ') + '.' : '') })),
  ), refresh };
}

// ---------------------------------------------------------------- config backups
/* The bot keeps a copy of config.json on every change and before an automatic
 * update (backups.py). Restore loads one into the form; nothing changes until
 * Save. The companion address and the setup state stay as they are now: an old
 * copy may point at a companion that was rotated away. */
function backupsCard() {
  const list = h('div');
  const when = (t) => new Date(t * 1000).toLocaleString();
  const fetchOne = async (id) => {
    const r = await runAction('backup_get', { id }, { timeout: 15000 });
    const res = r && r.result;
    if (!res) return null;
    if (!res.ok) { toast(res.error || 'Could not read the backup', true); return null; }
    return res.config;
  };
  const restore = (b) => async () => {
    if (!confirm('Load the configuration saved ' + when(b.saved_at) + ' into the form?\n\nYour companion address stays as it is now. Nothing changes until you press Save.')) return;
    const c = await fetchOne(b.id);
    if (!c) return;
    const keep = { companion: clone(cfg.companion), setup: clone(cfg.setup || {}) };
    cfg = deepMerge(DEFAULTS, c);
    Object.assign(cfg, keep);
    draw();
    toast('Loaded the backup from ' + when(b.saved_at) + '. Review the tabs, then Save to apply it.');
  };
  const download = (b) => async () => {
    const c = await fetchOne(b.id);
    if (!c) return;
    const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(c, null, 2)], { type: 'application/json' })), download: 'openbot-config-' + b.id + '.json' });
    document.body.append(a); a.click(); a.remove();
  };
  const show = async () => {
    showBtn.disabled = true;
    const r = await runAction('backups', {}, { timeout: 15000 });
    showBtn.disabled = false;
    const res = r && r.result;
    if (!res) return;
    if (!res.ok) { toast(res.error || 'Could not list backups', true); return; }
    const rows = res.backups || [];
    list.replaceChildren(rows.length ? h('div', { class: 'tablewrap' }, h('table', {}, h('thead', {}, h('tr', {}, ['Saved', 'Version', 'What changed', ''].map((t) => h('th', { text: t })))),
      h('tbody', {}, rows.map((b) => h('tr', {}, h('td', { text: when(b.saved_at) }), h('td', { class: 'mono', text: b.version || '' }),
        h('td', { text: [b.reason, (b.config_changes || []).join(', ')].filter(Boolean).join(': ') }),
        h('td', {}, h('div', { class: 'row' }, h('button', { type: 'button', class: 'sm', text: 'Restore', onclick: restore(b) }), h('button', { type: 'button', class: 'sm', text: 'Download', onclick: download(b) }))))))))
      : h('p', { class: 'muted', text: 'No backups yet. One is made the next time the configuration changes.' }));
  };
  const showBtn = h('button', { type: 'button', text: 'Show backups', onclick: show });
  return h('div', { class: 'card stack' }, h('h2', { text: 'Backups' }),
    h('p', { class: 'hint', text: 'The bot keeps a copy of the configuration every time it changes, and before an automatic update: the last 50, and one a day for 30 days. Restore loads a copy into the form (your companion address stays); Save applies it. Copies hold the same secrets as the configuration and stay on the repeater.' }),
    h('div', { class: 'row' }, showBtn), list);
}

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
function companionCard(box) {
  const s = (rt && rt.status) || {};
  const st = readSetup();
  const ours = ourCompanion();
  const pill = (txt, good) => h('span', { class: 'pill ' + (good === true ? 'ok' : good === false ? 'warn' : ''), text: txt });
  const run = (label, fn) => async (ev) => {
    if (isDirty()) { toast('Save or revert your edits first: this saves the configuration.', true); return; }
    ident.busy = label; companionCard(box);
    try { await fn(ev); } catch (e) { if (!e.auth) toast(label + ' failed: ' + e.message, true); }
    ident.busy = '';
    await loadIdentities(); companionCard(box);
  };
  const connect = run('Connect', async () => {
    await loadIdentities();
    setupState();
    const made = await createCompanion((cfg.node.name || '').trim() || 'OpenBot', 'OpenBot');
    cfg.companion.host = '127.0.0.1'; cfg.companion.port = made.port; cfg.active = true;
    await commitSetup();
    toast(made.later ? 'Companion ' + made.name + ' created; openHop must restart to start it.' : 'Companion ' + made.name + ' created on port ' + made.port + '. The bot connects within a few seconds.');
  });
  const toggle = run(cfg.active === false ? 'Turn on' : 'Turn off', async () => {
    cfg.active = cfg.active === false;
    await commitSetup();
    toast(cfg.active ? 'Turned on.' : 'Turned off: nothing more goes out, and anything queued was cancelled. The bot keeps listening.');
  });
  const rotate = run('Rotate key', async () => {
    const old = ourCompanion();
    if (!old) return;
    if (!confirm('Give the bot a new key?\n\nThe mesh sees it as a new node: DMs to the old key stop working, and anyone who saved it as a contact has to add it again. The bot moves to a new companion (same name on air, new port) and the old one is removed.')) return;
    await loadIdentities();
    setupState();
    const made = await createCompanion((old.settings || {}).node_name || cfg.node.name || 'OpenBot', old.name);
    if (made.later) { toast('The new companion needs an openHop restart before it works. The bot stays on the old one; remove ' + made.name + ' or restart openHop and rotate again.', true); return; }
    const oldPort = compPort(old);
    cfg.companion.port = made.port;
    await commitSetup();
    if (!(await waitConnected(made.port, 30000))) {
      toast('The bot did not connect to the new companion within 30 s; the old one is kept. Check the Activity tab.', true);
      return;
    }
    const res = await removeCompanion(old.name, oldPort);
    await commitSetup();
    toast(res.ok ? 'New key in use. The old companion ' + old.name + ' is removed.' : 'New key in use, but removing ' + old.name + ' failed: ' + res.error, !res.ok);
  });
  const remove = run('Remove', async () => {
    const old = ourCompanion();
    if (!old || !confirm('Remove the bot\'s companion ' + old.name + ' from openHop?\n\nThe bot turns off and its key is gone for good. Connect makes a new one.')) return;
    cfg.active = false;
    setupState();
    const res = await removeCompanion(old.name, compPort(old));
    await commitSetup();
    toast(res.ok ? 'Removed ' + old.name + (res.later ? '; openHop frees its port when it restarts.' : '.') : 'Remove failed: ' + res.error, !res.ok);
  });
  const retry = run('Retry', async () => {
    const f = st.remove_failed;
    if (!f) return;
    setupState();
    const res = await removeCompanion(f.name, f.port);
    await commitSetup();
    toast(res.ok ? 'Removed ' + f.name + '.' : 'Still failing: ' + res.error, !res.ok);
  });
  const busy = !!ident.busy;
  const btn = (text, fn, cls) => h('button', { type: 'button', class: cls || '', text: ident.busy === text ? text + '…' : text, disabled: busy, onclick: fn });
  let main;
  if (!isLocalHost(cfg.companion.host)) {
    main = h('p', { class: 'hint', text: 'The companion is at ' + cfg.companion.host + ':' + cfg.companion.port + ', not on this repeater. Manage it there.' });
  } else if (ident.error) {
    main = h('div', {}, h('p', { class: 'muted', text: 'Could not read openHop\'s companions: ' + ident.error }), btn('Try again', run('Try again', async () => {})));
  } else if (!ident.list) {
    main = h('p', { class: 'muted', text: 'Checking openHop…' });
  } else if (!ours) {
    main = h('div', { class: 'stack' },
      h('p', {}, 'No companion on port ' + cfg.companion.port + '. ', h('b', { text: 'Connect' }), ' creates one for the bot (named OpenBot, on a free port, only reachable from this repeater) and points the bot at it.'),
      h('div', { class: 'row' }, btn('Connect', connect, 'primary')));
  } else {
    const on = cfg.active !== false;
    main = h('div', { class: 'stack' },
      h('p', {}, pill(on ? (s.companion === 'connected' ? 'on, connected' : 'on, connecting') : 'turned off', on ? s.companion === 'connected' : false), ' ',
        h('b', { text: ours.name }), ' · on air as ', h('b', { text: (ours.settings || {}).node_name || '?' }), ' · port ' + compPort(ours) + ' · key ',
        h('span', { class: 'mono', text: String(ours.public_key || '').slice(0, 12) || '?' })),
      h('div', { class: 'row' }, btn(on ? 'Turn off' : 'Turn on', toggle), btn('Rotate key', rotate), h('span', { class: 'grow' }), btn('Remove', remove, 'danger')),
      h('p', { class: 'hint', text: 'Turn off stops everything going out at once (queued replies included) but keeps listening. Rotate key gives the bot a new identity on the mesh without restarting openHop.' }));
  }
  const conn = h('dl', { class: 'kv' }, [['Address', cfg.companion.host + ':' + cfg.companion.port],
    ['Uptime', rt && rt.started_at ? dur(Date.now() / 1000 - rt.started_at) : '-'], ['Last update', rt && rt.timestamp ? ago(rt.timestamp) : '-']]
    .map(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })]));
  box.replaceChildren(h('div', { class: 'card stack' }, h('h3', { text: 'Bot companion' }), main, conn,
    st.remove_failed ? h('div', { class: 'row' }, pill('remove failed', false), h('span', { class: 'grow', text: st.remove_failed.name + ': ' + st.remove_failed.error }), btn('Retry', retry)) : null,
    st.retired.length ? h('p', { class: 'hint', text: 'Held until openHop restarts (removed companions): port ' + st.retired.map((r) => r.port).join(', ') + '.' }) : null));
}

// ---------------------------------------------------------------- tab: corescope
const SHORTENERS = [['v.gd', 'v.gd'], ['is.gd', 'is.gd'], ['tinyurl.com', 'TinyURL'], ['da.gd', 'da.gd'], ['custom', 'Custom (v.gd API)'], ['none', 'None (full link)']];
function shortenerLabel(cs) {
  if (cs.shortener !== 'custom') return cs.shortener || 'v.gd';
  try { return new URL(cs.shortener_url).host; } catch (_) { return 'custom shortener'; }
}
const MPATH_CMD = { id: 'mpath', enabled: true, trigger: '!mpath', description: 'Every route your message took to CoreScope\'s observers (needs CoreScope)', reply: '{mpath}', channels: [], regions: [], dm: null, cooldown_s: 30 };
/* CoreScope's region list feeds the Scope & Regions tab: on with CoreScope unless switched off. */
function csListOn() { return !!cfg.corescope.enabled && cfg.corescope.regions !== false; }
function hasMpath() { return cfg.commands.some((m) => m.enabled !== false && /\{mpath\b/.test(m.reply || '')); }
function tabCoreScope() {
  const cs = cfg.corescope;
  const mpathNote = h('span', { class: 'hint' });
  const addMpath = h('button', { type: 'button', class: 'sm', text: 'Add the !mpath command', onclick: () => {
    if (cfg.commands.some((m) => m.id === 'mpath' || String(m.trigger || '').trim().toLowerCase() === '!mpath')) {
      toast('A command with ID "mpath" or trigger !mpath already exists. On the Commands tab, enable it and set its reply to {mpath}.', true);
      return;
    }
    cfg.commands.push(clone(MPATH_CMD)); changed(); showMpath();
    toast('Added !mpath. Save to apply.');
  } });
  const showMpath = () => {
    const has = hasMpath();
    addMpath.hidden = has;
    mpathNote.textContent = has ? 'A command using {mpath} is enabled.' : 'No enabled command uses {mpath} yet.';
  };
  showMpath();
  const custom = h('div', { class: 'grid' },
    field('Shortener URL', textIn(cs, 'shortener_url', { mono: true, ph: 'https://short.example.org' }), 'Your own service with v.gd\'s API. The bot calls <URL>/create.php?format=simple&key=…&url=… and accepts only links back on this host.'),
    field('Shortener key', textIn(cs, 'shortener_key', { mono: true, type: 'password', ph: 'optional' }), 'Sent as the key parameter. Leave empty if your service needs none.'));
  const showCustom = () => { custom.hidden = cs.shortener !== 'custom'; };
  showCustom();
  const offNote = h('p', { class: 'hint', hidden: !!cs.enabled, text: 'Needs Use CoreScope on, with a base URL, at the top of this tab.' });
  const showOff = () => { offNote.hidden = !!cs.enabled; };
  return { el: h('div', {},
    h('div', { class: 'card stack' }, h('h2', { text: 'CoreScope' }),
      h('p', { text: 'CoreScope is a MeshCore analyzer: observers around the mesh send it the packets they hear. With it on, the bot links !path replies to CoreScope\'s map, answers !mpath, and lists the regions CoreScope knows on the Scope & Regions tab.' }),
      check('Use CoreScope', cs, 'enabled', { onchange: showOff }),
      h('div', { class: 'grid' },
        field('CoreScope base URL', textIn(cs, 'base_url', { mono: true, ph: 'https://analyzer.example.net' }), 'The address you open CoreScope at, without /api.'))),
    h('div', { class: 'card stack' }, h('h2', { text: 'Map links in !path' }),
      h('p', { text: '!path answers with the hop count and the hop hashes in travel order. With CoreScope on, it adds a short link to that route on CoreScope\'s map: "@[bob] [3h] 03b9,4216,d924 https://v.gd/AbC123". The map opens the packet by its hash, so it draws the route when CoreScope\'s observers heard the same packet.' }),
      h('p', { class: 'hint', text: 'The shortener gets the full map link (the packet hash and hop hashes); nothing else leaves the node. If shortening fails, !path uses the full link when it fits in one message, otherwise just the hashes. The {pathnames} template token still resolves hops to names and distance, using CoreScope\'s node list when this is on (that sends only the hop hashes to CoreScope).' }),
      h('div', { class: 'grid' },
        field('Link shortener', sel(cs, 'shortener', SHORTENERS, { onchange: showCustom }), '"Custom" is your own v.gd-compatible service. "None" sends the full link, which only fits short paths.')),
      custom),
    h('div', { class: 'card stack' }, h('h2', { text: '!mpath' }),
      h('p', { text: '!mpath shows every route a message took, as CoreScope\'s observers heard it. The bot answers at once ("@[bob] asking CoreScope\'s observers, back in 30s"), waits for the flood to finish, then asks CoreScope for every copy of that packet and replies: "@[bob] 9 routes to 6 observers, 1-5 hops, 2 direct https://v.gd/AbC123". The link opens CoreScope\'s map with every observed path of the packet drawn (needs CoreScope 3.17.0 or newer).' }),
      h('p', { class: 'hint', text: 'Without CoreScope, !mpath stays silent and !help leaves it out. A route is one observer and one distinct hop chain. Only the packet hash is sent to CoreScope; the shortener gets the packet link.' }),
      h('div', { class: 'grid' },
        field('Wait before answering (seconds)', numIn(cs, 'mpath_wait_s', { min: 5, max: 300, step: 1 }), '5 to 300. Copies keep reaching observers for tens of seconds after the first; 30 catches most of them.')),
      h('div', { class: 'row' }, addMpath, mpathNote)),
    h('div', { class: 'card stack' }, h('h2', { text: 'Region list' }),
      h('p', { text: 'Lists the regions CoreScope knows on the Scope & Regions tab, with the packets its observers matched to each over 7 days and how many repeaters say they carry it. The bot also listens on air for the 64 busiest, so you can see a region is live here before you use it.' }),
      h('p', { class: 'hint', text: 'The bot fetches the list when it starts and every 6 hours, from CoreScope\'s scope statistics; nothing about this node is sent. Turned off, the Scope & Regions tab lists only the regions you add, and the bot listens only for those.' }),
      offNote,
      check('List CoreScope\'s regions on the Scope & Regions tab', cs, 'regions'),
      h('div', { class: 'row' }, h('button', { type: 'button', class: 'link', text: 'Open Scope & Regions', onclick: () => go('scope') })))) };
}

// ---------------------------------------------------------------- tab: advanced
function tabAdvanced() {
  const raw = h('textarea', { class: 'mono', rows: 18, spellcheck: 'false', 'aria-label': 'Raw configuration JSON' });
  const status = h('span', { class: 'hint', role: 'status' });
  const load = () => { raw.value = JSON.stringify(cfg, null, 2); raw.setAttribute('aria-invalid', 'false'); status.textContent = 'Mirrors the form. Apply to use your edits.'; };
  const parse = () => { const o = JSON.parse(raw.value); if (!isObj(o)) throw new Error('top level must be an object'); return o; };
  raw.addEventListener('input', () => {
    try { parse(); raw.setAttribute('aria-invalid', 'false'); status.textContent = 'Valid JSON.'; }
    catch (e) { raw.setAttribute('aria-invalid', 'true'); status.textContent = 'Invalid JSON: ' + e.message; }
  });
  load();
  return { el: h('div', {},
    h('div', { class: 'card stack' }, h('h2', { text: 'Logging' }),
      h('div', { class: 'grid' },
        field('Log level', sel(cfg, 'log_level', ['DEBUG', 'INFO', 'WARNING', 'ERROR'].map((x) => [x, x])), 'What goes in the plugin log. DEBUG is noisy.'))),
    h('div', { class: 'card stack' }, h('h2', { text: 'Limits' }),
      h('div', { class: 'grid' },
        field('Gap between transmissions (s)', numIn(cfg.limits, 'tx_gap_s', { min: 0 })), field('Max transmissions per minute', numIn(cfg.limits, 'tx_max_per_min', { min: 0, step: 1 })),
        field('Airtime per hour (s)', numIn(cfg.limits, 'tx_airtime_s_per_hour', { min: 1, max: 3600 }), '36 = a 1% duty cycle. Counts everything the bot sends, kept across restarts. A frame that would go over is dropped.'),
        field('Quiet air (s)', numIn(cfg.limits, 'quiet_s', { min: 0, max: 30 }), 'Wait until nothing has been heard for this long before sending. 0 turns it off.'),
        field('Longest wait for quiet air (s)', numIn(cfg.limits, 'quiet_max_s', { min: 0, max: 60 }), 'Then send anyway, so a busy mesh can\'t silence the bot.'),
        field('Yield: wait per hop (s)', numIn(cfg.limits, 'yield_hop_s', { min: 0, max: 30 }), 'For replies that yield to other bots (see each command). Up to 6 hops.'),
        field('Yield: random extra wait (s)', numIn(cfg.limits, 'yield_jitter_s', { min: 0, max: 30 })),
        field('Largest packet (bytes)', numIn(cfg.limits, 'max_packet_bytes', { min: 64, max: 255, step: 1 }), 'Longer messages go out as numbered parts (1/3, 2/3, ...). Small packets get through a busy mesh far more often; 99 is a good size.'),
        field('Most parts per message', numIn(cfg.limits, 'max_parts', { min: 1, max: 8, step: 1 }), 'Anything longer is cut and ends with \u2026. A requester can send "2/3" to get part 2 again.'),
        field('Gap between parts (s)', numIn(cfg.limits, 'part_gap_s', { min: 0, max: 60 }), 'Plus quiet air. Too short and a part collides with repeaters still relaying the one before.')),
      h('p', { class: 'hint', text: 'Per-sender limits are on the Moderation tab.' })),
    backupsCard(),
    h('div', { class: 'card stack' }, h('h2', { text: 'Raw JSON' }),
      h('p', { class: 'hint', text: 'The whole configuration, including keys this console does not know about. Applying replaces the form state; nothing is saved until you press Save.' }),
      raw, h('div', { class: 'row' },
        h('button', { type: 'button', text: 'Apply to form', onclick: () => {
          try { cfg = deepMerge(DEFAULTS, parse()); chrome(); toast('Applied. Review the other tabs, then Save.'); load(); }
          catch (e) { toast('Not applied: ' + e.message, true); }
        } }),
        h('button', { type: 'button', text: 'Reset from form', onclick: load }), status))) };
}

function airtimeCard(tx) {
  if (!tx) return null;
  const used = Number(tx.airtime_hour_s) || 0, budget = Number(tx.budget_s) || 0;
  const pctUsed = budget ? Math.min(100, Math.round((used / budget) * 100)) : 0;
  return h('div', { class: 'card' }, h('h3', { text: 'Airtime, last hour' }),
    h('div', { class: 'bar' }, h('span', { class: 'mono', text: used.toFixed(1) + ' / ' + budget + ' s' }),
      h('i', { style: 'width:' + pctUsed + '%' }), h('span', { text: pctUsed + '%' })),
    h('p', { class: 'hint', text: (tx.yielded || 0) + ' replies left to another bot, ' + (tx.capped || 0) + ' dropped at the cap, '
      + (tx.quiet_waits || 0) + ' waited for quiet air (since the bot started).' }));
}

// ---------------------------------------------------------------- shell
const BUILDERS = { about: tabAbout, node: tabNode, channels: tabChannels, status: tabStatus, commands: tabCommands, scope: tabScope, moderation: tabModeration, announce: tabAnnounce, notify: tabNotify, weather: tabWeather, send: tabSend, activity: tabActivity, usage: tabUsage, nodes: tabNodes, corescope: tabCoreScope, advanced: tabAdvanced };

/* Sidebar on wide screens, a grouped menu on narrow ones (CSS shows one). */
function renderTabs() {
  $('#tabs').replaceChildren(...NAV.map(([group, items]) => h('div', { class: 'side-group' },
    h('h2', { class: 'side-head', id: 'nav-' + group.toLowerCase(), text: group }),
    h('ul', { 'aria-labelledby': 'nav-' + group.toLowerCase() }, items.map(([id, label]) => h('li', {},
      h('button', { type: 'button', id: 'tab-' + id, 'aria-current': id === curTab ? 'page' : null, text: label, onclick: () => go(id) })))))));
  const sel = $('#navsel');
  sel.replaceChildren(...NAV.map(([group, items]) => h('optgroup', { label: group },
    items.map(([id, label]) => h('option', { value: id, text: label })))));
  sel.value = curTab;
  sel.onchange = () => go(sel.value);
}
nav_keys();
function nav_keys() {   // up/down moves between sections in the sidebar
  document.addEventListener('keydown', (ev) => {
    if (!ev.target.closest || !ev.target.closest('#tabs') || !['ArrowUp', 'ArrowDown'].includes(ev.key)) return;
    ev.preventDefault();
    const i = TABS.findIndex(([id]) => id === curTab);
    const j = (i + (ev.key === 'ArrowDown' ? 1 : TABS.length - 1)) % TABS.length;
    go(TABS[j][0]); $('#tab-' + TABS[j][0]).focus();
  });
}
function go(id) {
  curTab = BUILDERS[id] ? id : 'status';
  if (location.hash !== '#' + curTab) history.replaceState(null, '', '#' + curTab);
  renderTabs(); draw();
}
function draw() {
  if (!cfg) return;
  view = BUILDERS[curTab]();
  $('#view').setAttribute('aria-labelledby', 'tab-' + curTab);
  $('#view').replaceChildren(view.el);
  chrome();
}

async function save() {
  const errs = validate();
  if (errs.length) { toast('Fix ' + errs.length + ' problem(s) before saving.', true); return; }
  const b = $('#btn-save'); b.disabled = true;
  try {
    const out = clone(cfg); delete out._cmd;
    await postConfig(out);
    savedStr = JSON.stringify(cfg);
    toast('Saved. The bot reloads the config within 2 seconds.');
  } catch (e) { toast('Save failed: ' + e.message, true); }
  chrome();
}
function revert() {
  if (!confirm('Discard all unsaved edits?')) return;
  cfg = JSON.parse(savedStr); draw();
}

async function boot() {
  try {
    cfg = await fetchConfig();
    savedStr = JSON.stringify(cfg);
    await fetchRuntime();
    draw();
    if (newCommands.length) toast('New built-in command' + (newCommands.length > 1 ? 's' : '') + ': ' + newCommands.join(', ') + '. It is on the Commands tab and is saved with your next change.');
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
window.addEventListener('hashchange', () => { const t = location.hash.slice(1); if (t !== curTab && BUILDERS[t]) go(t); });
{ const t = location.hash.slice(1); if (BUILDERS[t]) curTab = t; }
renderTabs();
boot();
setInterval(poll, POLL_MS);
