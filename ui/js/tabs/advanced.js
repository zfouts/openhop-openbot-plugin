'use strict';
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
    if (!(await confirmDialog({ title: 'Load the settings saved ' + when(b.saved_at) + '?', confirm: 'Load backup', body: 'Your companion address stays as it is now. Nothing changes until you press Save.' }))) return;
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
    const r = await busyWhile(showBtn, runAction('backups', {}, { timeout: 15000 }));
    const res = r && r.result;
    if (!res) return;
    if (!res.ok) { toast(res.error || 'Could not list backups', true); return; }
    const rows = res.backups || [];
    list.replaceChildren(rows.length ? h('div', { class: 'stack tight' }, rows.map((b) => {
      const rb = h('button', { type: 'button', class: 'sm', text: 'Restore', 'aria-label': 'Restore the backup from ' + when(b.saved_at), onclick: () => busyWhile(rb, restore(b)()) });
      const db = h('button', { type: 'button', class: 'sm', text: 'Download', 'aria-label': 'Download the backup from ' + when(b.saved_at), onclick: () => busyWhile(db, download(b)()) });
      return h('div', { class: 'backup-item' },
        h('div', {}, h('b', { text: when(b.saved_at) }), b.version ? h('span', { class: 'mono muted', text: '  ' + b.version }) : null,
          h('small', { text: [b.reason, (b.config_changes || []).join(', ')].filter(Boolean).join(': ') })),
        h('div', { class: 'acts' }, rb, db));
    }))
      : emptyState('No backups yet', 'One is made the next time the configuration changes.'));
  };
  const showBtn = h('button', { type: 'button', text: 'Show backups', onclick: show });
  list.append(emptyState('Backups are not loaded', 'Press Show backups to list them.'));
  return card('Backups', { desc: 'Copies of the configuration, kept on the repeater.', actions: showBtn,
    more: ['How backups work', 'The bot keeps a copy of the configuration every time it changes, and before an automatic update: the last 50, and one a day for 30 days. Restore loads a copy into the form (your companion address stays); Save applies it. Copies hold the same secrets as the configuration and stay on the repeater.'] },
    list);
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
  const L = cfg.limits;
  const [txHelp, txUpd] = (() => { const el = h('span'); const u = () => { const v = Number(L.tx_airtime_s_per_hour); el.textContent = 'Counts everything the bot sends, kept across restarts. A frame that would go over is dropped.' + (isFinite(v) && v > 0 ? ' ' + v + ' s = ' + (Math.round(v / 36 * 100) / 100) + '% duty cycle.' : ''); }; u(); return [el, u]; })();
  return { el: h('div', {},
    card('Sending limits', { desc: 'How fast and how much the bot transmits. Per-sender limits are on the Moderation page.' },
      h('h3', { text: 'Pacing' }),
      h('div', {},
        setting('Gap between transmissions', null, unitIn(L, 'tx_gap_s', 'seconds', { min: 0 })),
        setting('Most transmissions per minute', null, unitIn(L, 'tx_max_per_min', 'per minute', { min: 0, step: 1 })),
        setting('Quiet air', 'Wait until nothing has been heard for this long before sending. 0 turns it off.', unitIn(L, 'quiet_s', 'seconds', { min: 0, max: 30 })),
        setting('Longest wait for quiet air', 'Then send anyway, so a busy mesh can\'t silence the bot.', unitIn(L, 'quiet_max_s', 'seconds', { min: 0, max: 60 }))),
      h('h3', { text: 'Airtime' }),
      h('div', {}, setting('Airtime per hour', txHelp, unitIn(L, 'tx_airtime_s_per_hour', 'seconds', { min: 1, max: 3600, onchange: txUpd }))),
      h('h3', { text: 'Yielding to other bots' }),
      h('div', {},
        setting('Wait per hop', 'For replies that yield to other bots (see each command). Up to 6 hops.', unitIn(L, 'yield_hop_s', 'seconds', { min: 0, max: 30 })),
        setting('Random extra wait', null, unitIn(L, 'yield_jitter_s', 'seconds', { min: 0, max: 30 }))),
      h('h3', { text: 'Long messages' }),
      h('div', {},
        setting('Largest packet', 'Longer messages go out as numbered parts (1/3, 2/3, ...). Small packets get through a busy mesh far more often; 99 is a good size.', unitIn(L, 'max_packet_bytes', 'bytes', { min: 64, max: 255, step: 1 })),
        setting('Most parts per message', 'Anything longer is cut and ends with …. A requester can send "2/3" to get part 2 again.', unitIn(L, 'max_parts', 'parts', { min: 1, max: 8, step: 1 })),
        setting('Gap between parts', 'Plus quiet air. Too short and a part collides with repeaters still relaying the one before.', unitIn(L, 'part_gap_s', 'seconds', { min: 0, max: 60 })))),
    backupsCard(),
    card('Logging', { desc: 'What goes in the plugin log.' },
      h('div', {}, setting('Log level', 'DEBUG is noisy.', sel(cfg, 'log_level', ['DEBUG', 'INFO', 'WARNING', 'ERROR'].map((x) => [x, x]))))),
    card('Raw configuration', { desc: 'The whole configuration, including keys this console does not know about.' },
      explain('Edit the configuration as JSON',
        'Applying replaces the form state; nothing is saved until you press Save.',
        h('div', { class: 'raw stack' }, raw,
          h('div', { class: 'row' },
            h('button', { type: 'button', text: 'Apply to the form', onclick: () => {
              try { cfg = deepMerge(DEFAULTS, parse()); draw(); toast('Applied. Review the other pages, then Save.'); }
              catch (e) { toast('Not applied: ' + e.message, true); }
            } }),
            h('button', { type: 'button', text: 'Reset', onclick: load }), status))))) };
}
