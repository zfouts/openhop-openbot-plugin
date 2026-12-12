'use strict';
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
  if ((curTab === 'status' || curTab === 'node') && view && view.refresh) view.refresh();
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
  if (!(await confirmDialog({ title: 'Update OpenBot from ' + (runningVersion() || '?') + ' to ' + target + '?', confirm: 'Update now', body: 'openHop downloads the release from GitHub, stops the bot, installs it and starts it again. '
    + 'The bot does not answer commands for about a minute. Settings and data are kept.' }))) return;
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

/* The update state in a word or two, for a pill: [text, pill kind]. */
function updSummary() {
  if (updRunning()) return ['Updating', 'warn'];
  if (upd.state === 'error') return ['Check failed', 'bad'];
  if (upd.state === 'ok' && !(upd.info || {}).repository) return ['Unavailable', ''];
  if (updAvailable()) return ['Update available', 'warn'];
  if (upd.state === 'ok' && (upd.info || {}).latestVersion) return ['Up to date', 'ok'];
  if (upd.state === 'ok') return ['No releases', ''];
  return ['Checking', ''];
}

const AUTO_ON = 'The bot checks GitHub every 6 hours. A new release is downloaded, its SHA-256 checked against the checksums GitHub publishes, and only then installed and restarted. Save to apply.';
const AUTO_OFF = 'Off: you update with the button. On: the bot installs new releases itself, after checking their SHA-256.';

/* Node & companion: the Updates card. */
function updCard(box) {
  const i = upd.info || {};
  const running = runningVersion();
  const ast = (rt && rt.update && rt.update.auto_state) || null;
  const sig = JSON.stringify([upd, run && run.phase, running, ast]);
  paint(box, sig, () => {
    const latest = i.latestVersion ? (i.releaseTag || 'v' + i.latestVersion) : null;
    const url = safeUrl(i.releaseUrl);
    const [stText, stKind] = updSummary();
    let hint = null, notes = null;
    if (updRunning()) { /* the notice above the page says how far it got */ }
    else if (upd.state === 'error') {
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
      hint = 'openHop does not know which GitHub repository this plugin comes from, because it was installed from an uploaded wheel '
        + 'rather than the openHop catalogue. Add "repository": "' + REPO + '" and "source": "local" to the plugin\'s '
        + 'state.json once (see "Updating" in docs/SETUP.md); later installs keep both.';
    } else if (updAvailable()) {
      if (i.releaseNotes) notes = h('div', { class: 'stack tight' }, h('h3', { text: 'What\'s new in ' + latest }), h('pre', { class: 'notes', text: i.releaseNotes }));
    } else if (upd.state === 'ok' && i.latestVersion) {
      if (running && cmpVer(running, i.latestVersion) > 0) hint = 'Running ' + running + ', newer than the latest release ' + latest + '.';
    } else if (upd.state === 'ok') hint = 'The repository has no published release yet.';
    // the hint follows the switch at once; rebuilding here would move the switch under the pointer
    const autoHint = h('span', { text: cfg.updates.auto === true ? AUTO_ON : AUTO_OFF });
    const auto = switchIn(null, cfg.updates, 'auto', { aria: 'Install new releases automatically',
      onchange: () => { autoHint.textContent = cfg.updates.auto === true ? AUTO_ON : AUTO_OFF; } });
    box.replaceChildren(card('Updates', { actions: pill(stText, stKind) },
      kv([['Running', running ? 'v' + running : null], ['Latest release', latest], ['Checked', upd.at ? clock(upd.at) : null]]),
      hint ? h('p', { class: 'hint', text: hint }) : null,
      notes,
      h('div', { class: 'row' },
        updAvailable() && !updRunning() ? h('button', { type: 'button', class: 'primary', text: 'Update to v' + i.latestVersion, onclick: startUpdate }) : null,
        url ? h('a', { href: url, target: '_blank', rel: 'noopener', text: 'Release notes' }) : null,
        h('span', { class: 'grow' }),
        h('button', { type: 'button', text: upd.state === 'checking' ? 'Checking…' : 'Check again', disabled: upd.state === 'checking' || updRunning(), onclick: () => checkUpdates(true) })),
      h('div', { class: 'upd-auto' }, setting('Install new releases automatically', autoHint, auto, { auto: true })),
      ast ? h('p', { class: 'small ' + (ast.state === 'failed' ? 'bad' : 'muted'), text: 'Automatic update to v' + ast.version + ': ' + ast.state + (ast.error ? ' (' + ast.error + ')' : '') + (ast.at ? ', ' + ago(ast.at) : '') }) : null));
  });
}
