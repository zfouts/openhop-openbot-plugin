'use strict';
// ---------------------------------------------------------------- tab: channels
const CHANNEL_SRC = { public: 'well-known key', slot: 'bot slot', builtin: 'common name', operator: 'your list', page: 'added here', corescope: 'CoreScope', chat: 'seen in chat', onair: 'suggested on air' };

/* The live runtime is fresh enough to say what is on the radio. */
const chBotUp = () => rtState === 'ok' && !stale() && !!rt && Array.isArray(rt.channels);

/* First slot 1..39 not used in the config. Slots the radio holds a channel in
 * that the config does not list (joined or added by hand) are skipped while
 * another is free, so a new slot does not overwrite them. null when all are used. */
function chFreeSlot() {
  const used = new Set(cfg.channels.map((c) => Number(c.idx)));
  const onRadio = new Set(((rt && rt.channels) || []).filter((x) => x.name && !used.has(x.idx)).map((x) => x.idx));
  let fallback = null;
  for (let n = 1; n <= 39; n++) {
    if (used.has(n)) continue;
    if (!onRadio.has(n)) return n;
    if (fallback == null) fallback = n;
  }
  return fallback;
}

/* What the radio has in a configured slot: the pill for the slot table. */
function chRadioState(idx, name) {
  if (!chBotUp()) return h('span', { class: 'muted', text: '-', title: 'The bot is not running, so the radio cannot be checked.' });
  const live = rt.channels.find((x) => x.idx === Number(idx));
  if (live && live.name === name && live.ok) return pill('on the radio', 'ok');
  if (live && live.name === name) return h('span', { class: 'pill bad', text: 'the radio refused it', title: 'The last write to this slot failed. Check the name and secret, save, then write to the radio again.' });
  return h('span', { class: 'pill warn', text: 'not on the radio yet', title: live && live.name ? 'The radio has ' + live.name + ' in this slot. Save, then write to the radio.' : 'Save, then write to the radio.' });
}

function tabChannels() {
  const d = cfg.discovery;
  const s = cfg.scope;
  const contacts = () => (rt && Array.isArray(rt.contacts) ? rt.contacts : []);
  const nameOf = (pk) => { const c = contacts().find((x) => String(x.pubkey).toLowerCase().startsWith(String(pk).toLowerCase())); return c ? c.name : ''; };

  // ------------------------------------------------------------ channels on the radio
  const slotsBox = h('div');
  const stateCells = [];           // [{cell, ch}] repainted by refresh() without touching inputs
  const paintState = (x) => paint(x.cell, JSON.stringify([chBotUp(), x.ch.idx, x.ch.name, ((rt && rt.channels) || []).find((c) => c.idx === Number(x.ch.idx)) || null]),
    () => x.cell.replaceChildren(chRadioState(x.ch.idx, x.ch.name)));

  const addSlotBtn = h('button', { type: 'button', text: 'Add a channel', onclick: () => {
    const n = chFreeSlot();
    if (n == null) { toast('All 39 slots are in use. Remove a channel first.', true); return; }
    cfg.channels.push({ idx: n, name: '#' });
    changed(); renderSlots(); drawEffect(); paintFound(true);
    const inp = slotsBox.querySelector('tbody tr:last-child input[aria-label^="Channel name"]');
    if (inp) inp.focus();
  } });

  const secretCell = (ch, i) => {
    const want = !String(ch.name || '').startsWith('#') || !!ch.secret;
    if (!want) return h('span', { class: 'muted small', text: 'key comes from the name' });
    return textIn(ch, 'secret', { mono: true, ph: '32 hex digits', aria: 'Secret for slot ' + (ch.idx || i + 1), nullable: true });
  };

  function renderSlots() {
    stateCells.length = 0;
    const publicState = h('td', { class: 'c-state', 'data-label': 'On the radio' });
    stateCells.push({ cell: publicState, ch: { idx: 0, name: 'Public' } });
    const rows = cfg.channels.map((ch, i) => {
      const sec = h('td', { class: 'c-secret', 'data-label': 'Secret' }, secretCell(ch, i));
      const state = h('td', { class: 'c-state', 'data-label': 'On the radio' });
      const x = { cell: state, ch };
      stateCells.push(x);
      let hadOwnKey = !String(ch.name || '').startsWith('#') || !!ch.secret;
      const onName = () => {
        const own = !String(ch.name || '').startsWith('#') || !!ch.secret;
        if (own !== hadOwnKey) { hadOwnKey = own; sec.replaceChildren(secretCell(ch, i)); }
        paintState(x); drawEffect(); paintFound(true);
      };
      return h('tr', {},
        h('td', { class: 'c-slot', 'data-label': 'Slot' }, numIn(ch, 'idx', { min: 1, max: 39, step: 1, aria: 'Slot number', onchange: () => { paintState(x); paintFound(true); } })),
        h('td', { class: 'c-name', 'data-label': 'Name' }, textIn(ch, 'name', { mono: true, ph: '#name', aria: 'Channel name, row ' + (i + 1), onchange: onName })),
        sec, state,
        h('td', { class: 'c-remove' }, h('button', { type: 'button', class: 'sm danger', text: 'Remove', 'aria-label': 'Remove ' + (ch.name || 'channel') + ' from slot ' + ch.idx, onclick: () => {
          const [gone] = cfg.channels.splice(i, 1);
          changed(); renderSlots(); drawEffect(); paintFound(true);
          toast('Removed ' + (gone.name || 'the channel') + ' from slot ' + gone.idx + '. Save, then write to the radio.', false, { action: 'Undo', onaction: () => {
            cfg.channels.splice(Math.min(i, cfg.channels.length), 0, gone); changed(); renderSlots(); drawEffect(); paintFound(true);
          } });
        } })));
    });
    slotsBox.replaceChildren(...[
      h('div', { class: 'tablewrap' }, h('table', { class: 'ch-table' },
        h('thead', {}, h('tr', {}, ['Slot', 'Name', 'Secret', 'On the radio', ''].map((t, k) => h('th', { scope: 'col', text: t, class: k === 4 ? 'c-remove' : '' }, k === 4 ? h('span', { class: 'ch-sr', text: 'Remove' }) : null)))),
        h('tbody', {},
          h('tr', { class: 'fixed' }, h('td', { class: 'c-slot mono', 'data-label': 'Slot', text: '0' }),
            h('th', { scope: 'row', class: 'c-name' }, 'Public', h('span', { class: 'sub', text: 'Fixed: every MeshCore radio has it' })),
            h('td', { class: 'c-secret muted small', 'data-label': 'Secret', text: 'well-known key' }), publicState, h('td', { class: 'c-remove' })),
          rows))),
      cfg.channels.length ? null : emptyState('No channels of your own yet', 'Add a hashtag channel such as #bot for the bot to listen and answer on.',
        h('button', { type: 'button', text: 'Add a channel', onclick: () => addSlotBtn.click() }))].filter(Boolean));
    stateCells.forEach(paintState);
  }

  const writeOut = h('div', { class: 'ch-write', 'aria-live': 'polite' });
  const writeBtn = h('button', { type: 'button', class: 'primary', text: 'Write to the radio', onclick: async () => {
    writeOut.replaceChildren(h('p', { class: 'muted small', text: 'Writing the channels to the radio…' }));
    const r = await busyWhile(writeBtn, runAction('provision_channels', {}));
    writeOut.replaceChildren(...writeResult(r));
    stateCells.forEach(paintState);
  } });
  function writeResult(r) {
    if (!r) return [];                       // cancelled, or the request failed (already toasted)
    const res = r.result;
    if (!res) return [h('p', { class: 'form-err', text: 'No answer from the bot after 10 seconds. It may not be running; the request stays queued and runs when it starts.' })];
    if (!res.ok) return [h('p', { class: 'form-err', text: 'The radio was not written: ' + String(res.error || 'unknown error').replace(/[.\s]*$/, '.') })];
    const list = (res.channels || []).filter((x) => x && x.idx != null);
    const bad = list.filter((x) => !x.ok);
    const head = bad.length
      ? 'Written, but the radio refused ' + plural(bad.length, 'slot') + ': ' + listText(bad.map((x) => 'slot ' + x.idx + ' (' + (x.name || 'no name') + ')')) + '.'
      : 'Done. The radio now has ' + plural(list.length, 'channel') + '.';
    return [h('div', { class: 'result' }, h('p', { class: bad.length ? 'form-err' : '', text: head }),
      list.length ? h('ul', { class: 'plain ch-written' }, list.map((x) => h('li', {},
        h('span', { class: 'mono', text: 'Slot ' + x.idx }), h('span', { class: 'grow', text: x.name || '(empty)' }),
        pill(x.ok ? 'on the radio' : 'refused', x.ok ? 'ok' : 'bad')))) : null)];
  }
  renderSlots();

  // ------------------------------------------------------------ where the bot answers
  const effect = h('p', { class: 'ch-effect', 'aria-live': 'polite' });
  function drawEffect() {
    const prot = s.protected_channels.map((x) => String(x).trim()).filter(Boolean);
    const protN = new Set(prot.map(chanNorm));
    const out = [];
    if (s.channels.length) {
      out.push('The bot answers on ' + listText(s.channels) + '.');
      if (prot.length) out.push('It never answers on ' + listText(prot) + '.');
      const both = s.channels.filter((c) => protN.has(chanNorm(c)));
      if (both.length) out.push(listText(both) + (both.length === 1 ? ' is' : ' are') + ' also protected, so never answered.');
    } else out.push('The bot answers on every channel on the radio' + (prot.length ? ' except ' + listText(prot) : '') + '.');
    const known = new Set(['public', ...channelNames(), ...cfg.join, ...((rt && rt.channels) || []).map((x) => x.name)].map(chanNorm));
    const missing = s.channels.filter((c) => !known.has(chanNorm(c)));
    if (missing.length) out.push(listText(missing) + (missing.length === 1 ? ' is not a channel' : ' are not channels') + ' on the radio, so the bot never hears ' + (missing.length === 1 ? 'it' : 'them') + '.');
    effect.textContent = out.join(' ');
  }
  drawEffect();

  // ------------------------------------------------------------ channels heard nearby
  const foundBox = h('div', { class: 'stack' });
  const act = async (action, name) => { const r = await runAction(action, { name }); if (r && r.result && !r.result.ok) toast(r.result.error || 'Failed', true); };
  const fetchBtn = h('button', { type: 'button', class: 'sm', text: 'Fetch names now', onclick: async () => {
    const r = await busyWhile(fetchBtn, runAction('channel_names', {}, { timeout: 30000 }));
    const res = r && r.result;
    if (res) toast(res.ok ? 'CoreScope knows ' + plural(res.names, 'name') + '; ' + res.listed + ' newly listed.' : res.error, !res.ok);
  } });
  const addToRadio = (name) => {
    const n = chFreeSlot();
    if (n == null) return;
    cfg.channels.push({ idx: n, name });
    changed(); renderSlots(); drawEffect(); paintFound(true);
    toast('Added ' + name + ' to slot ' + n + '. Save, then write to the radio.');
  };
  // Why a heard channel cannot be added, or null when it can.
  const whyNotAdd = (name) => {
    const k = chanNorm(name);
    if (k === 'public') return 'Public is always slot 0.';
    const mine = cfg.channels.find((c) => chanNorm(c.name) === k);
    if (mine) return 'Already in slot ' + mine.idx + '.';
    const live = ((rt && rt.channels) || []).find((c) => chanNorm(c.name) === k);
    if (live) return 'Already on the radio in slot ' + live.idx + '.';
    if (chFreeSlot() == null) return 'All 39 slots are in use. Remove a channel first.';
    return null;
  };
  const tryFocus = () => { addIn.focus(); addIn.scrollIntoView({ block: 'center', behavior: 'smooth' }); };
  function paintFound(force) {
    const x = (rt && rt.discovery) || {};
    const rows = x.channels || [];
    const cs = x.corescope || {};
    const sig = JSON.stringify([rows.map((r) => [r.name, r.day, r.week, r.source, r.added_by, r.hidden, ago(r.first_heard), ago(r.last_heard), whyNotAdd(r.name)]),
      x.private_7d, x.candidates, x.samples, x.enabled, cs.enabled, cs.error, cs.names, cs.fetched_at ? ago(cs.fetched_at) : null, d.enabled]);
    if (force) foundBox._sig = null;
    paint(foundBox, sig, () => {
      const focusKey = document.activeElement && foundBox.contains(document.activeElement) ? document.activeElement.getAttribute('data-k') : null;
      const table = rows.length ? h('div', { class: 'tablewrap' }, h('table', { class: 'dc-table' },
        h('thead', {}, h('tr', {}, ['Channel', '24 h', '7 days', 'Found by', 'First heard', 'Last heard', ''].map((t, i) => h('th', { scope: 'col', class: i === 1 || i === 2 ? 'num' : i === 6 ? 'c-act' : '', text: t }, i === 6 ? h('span', { class: 'ch-sr', text: 'Actions' }) : null)))),
        h('tbody', {}, rows.map((r) => {
          const why = whyNotAdd(r.name);
          const full = why && why.startsWith('All 39');
          const fixed = r.source === 'slot' || r.source === 'public';
          return h('tr', { class: r.hidden ? 'is-hidden' : '' },
            h('th', { scope: 'row', class: 'mono c-chan' }, r.name, r.hidden ? h('span', { class: 'sub', text: 'hidden' }) : null),
            h('td', { class: 'num c-day', 'data-label': '24 h', text: r.day }), h('td', { class: 'num c-week', 'data-label': '7 days', text: r.week }),
            h('td', { class: 'c-src', 'data-label': 'Found by', text: (CHANNEL_SRC[r.source] || r.source) + (r.added_by ? ' (' + r.added_by + ')' : '') }),
            h('td', { class: 'c-first', 'data-label': 'First heard', text: r.first_heard ? ago(r.first_heard) : '-' }),
            h('td', { class: 'c-last', 'data-label': 'Last heard', text: r.last_heard ? ago(r.last_heard) : '-' }),
            h('td', { class: 'c-act' }, h('div', { class: 'row end' },
              fixed ? null : why && !full ? h('span', { class: 'muted small', text: why.replace(/\.$/, '') })
                : h('button', { type: 'button', class: 'sm', 'data-k': 'add:' + r.name, text: 'Add to radio', disabled: !!why, title: why,
                  'aria-label': 'Add ' + r.name + ' to the radio' + (why ? '. ' + why : ''), onclick: () => addToRadio(r.name) }),
              fixed ? null : h('button', { type: 'button', class: 'sm ghost', 'data-k': 'hide:' + r.name, text: r.hidden ? 'Show' : 'Hide', 'aria-label': (r.hidden ? 'Show ' : 'Hide ') + r.name,
                onclick: () => act(r.hidden ? 'channel_show' : 'channel_hide', r.name) }),
              fixed ? h('span', { class: 'muted small', text: 'on the radio' }) : null)));
        }))))
        : x.enabled === false || !d.enabled
          ? emptyState('Channel discovery is off', 'Turn it on under Discovery settings to list the hashtag channels the radio hears.',
            d.enabled ? null : h('button', { type: 'button', text: 'Turn discovery on', onclick: () => { if (!findSw.checked) findSw.click(); } }))
          : emptyState('No channels heard yet', 'They appear as the radio hears traffic on a channel whose name the bot has tried.',
            h('button', { type: 'button', text: 'Try a name', onclick: tryFocus }));
      foundBox.replaceChildren(
        h('div', { class: 'row' },
          pill(plural(rows.filter((r) => !r.hidden).length, 'channel') + ' found', 'info'),
          pill((x.private_7d ?? 0) + ' private or unknown (7 days)'),
          h('span', { class: 'muted small', text: plural(x.candidates ?? 0, 'name') + ' being tried, ' + plural(x.samples ?? 0, 'packet') + ' kept to test them on' })),
        table,
        h('p', { class: 'hint', text: cs.enabled ? 'Names from CoreScope: ' + (cs.error ? 'failed (' + String(cs.error).replace(/[.\s]*$/, '') + ').' : cs.fetched_at ? plural(cs.names || 0, 'name') + ', fetched ' + ago(cs.fetched_at) + '.' : 'not fetched yet.') : 'Names from CoreScope are off (or CoreScope is).' }));
      fetchBtn.hidden = !cs.enabled;
      if (focusKey) { const el = [...foundBox.querySelectorAll('[data-k]')].find((e) => e.getAttribute('data-k') === focusKey); if (el) el.focus(); }
    });
  }

  // ------------------------------------------------------------ OpenBots on #openbot
  const peersBox = h('div', { class: 'stack' });
  function paintPeers() {
    const ob = (rt && rt.openbots) || {};
    const running = runningVersion();
    const peers = ob.peers || [];
    const sig = JSON.stringify([ob.slot, ob.status_at ? ago(ob.status_at) : null, ob.load_factor, running, peers.map((p) => [p.pubkey, p.name, p.version, p.active, dur(p.uptime_s), p.airtime_s, p.budget_s, p.replies, p.dropped, p.hops, ago(p.last_seen)])]);
    paint(peersBox, sig, () => peersBox.replaceChildren(
      h('p', { class: 'lead', text: ob.slot == null
        ? 'Not on #openbot. Add it under Also join above to meet other OpenBots there.'
        : 'On #openbot (slot ' + ob.slot + '). Last status sent ' + (ob.status_at ? ago(ob.status_at) : 'not yet') + '.' + (ob.load_factor > 1 ? ' Neighbours are busy: this bot waits ' + ob.load_factor.toFixed(1) + 'x as long for quiet air.' : '') }),
      peers.length ? h('div', { class: 'tablewrap' }, h('table', {}, h('thead', {}, h('tr', {}, ['OpenBot', 'Version', 'On', 'Up', 'Airtime (last h)', 'Replies 24 h', 'Dropped 24 h', 'Hops', 'Last status'].map((t) => h('th', { scope: 'col', text: t })))),
        h('tbody', {}, peers.map((p) => {
          const rel = running && p.version ? cmpVer(p.version, running) : 0;
          return h('tr', {}, h('td', { title: p.pubkey, text: p.name }),
            h('td', { class: 'mono' + (rel > 0 ? ' warn-text' : ''), text: p.version + (rel > 0 ? ' (newer)' : rel < 0 ? ' (older)' : '') }),
            h('td', { text: p.active ? 'yes' : 'off' }), h('td', { text: dur(p.uptime_s) }),
            h('td', { text: p.airtime_s.toFixed(1) + ' / ' + p.budget_s + ' s' }), h('td', { text: p.replies }), h('td', { text: p.dropped }),
            h('td', { text: p.hops ?? '' }), h('td', { text: ago(p.last_seen) }));
        }))))
        : emptyState('No other OpenBots heard yet', ob.slot == null ? 'Join #openbot to hear them.' : 'They show up here when one shares its status on #openbot.')));
  }

  // ------------------------------------------------------------ try a name
  const addIn = h('input', { class: 'mono', placeholder: '#name', 'aria-label': 'Channel name to try', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'ch-try-msg' });
  const tryMsg = h('p', { class: 'hint ch-try-msg', id: 'ch-try-msg', 'aria-live': 'polite' });
  const say = (text, bad) => { tryMsg.textContent = text; tryMsg.classList.toggle('form-err', !!bad); addIn.setAttribute('aria-invalid', bad ? 'true' : 'false'); };
  const tryBtn = h('button', { type: 'button', text: 'Try this name', onclick: async () => {
    const v = addIn.value.trim();
    if (!validChan(v)) { say('A channel name is # then up to 31 letters, digits, _ or -.', true); addIn.focus(); return; }
    say('');
    const r = await busyWhile(tryBtn, runAction('channel_add', { name: v }));
    if (!r) return;
    const res = r.result;
    if (!res) { say('No answer from the bot after 10 seconds. It may not be running.', true); return; }
    if (!res.ok) { say(String(res.error || 'That did not work.'), true); return; }
    const o = res;      // mailbox results are flat: {ok, status, name, heard}
    say({ listed: o.name + ' is in use nearby: listed, ' + plural(o.heard || 0, 'packet') + ' heard.', already: o.name + ' is already listed.', shown: o.name + ' is shown again.',
      pending: o.name + ' has not been heard yet. It will be listed when it is.' }[o.status] || o.name + ': ' + o.status + '.');
    addIn.value = '';
    paintFound(true);
  } });
  addIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); tryBtn.click(); } });

  // ------------------------------------------------------------ discovery settings
  const findSwLabel = switchIn(null, d, 'enabled', { aria: 'Find channels', onchange: () => paintFound(true) });
  const findSw = findSwLabel.querySelector('input');

  const refresh = () => { stateCells.forEach(paintState); paintFound(false); paintPeers(); };
  paintFound(true); paintPeers();

  return { el: h('div', {},
    card('Channels on the radio', { desc: 'The channels the bot listens on. Add them here, save, then write them to the radio.',
      actions: h('div', { class: 'row' }, addSlotBtn, writeBtn),
      more: ['How channel slots work',
        'The companion radio has slots 1 to 39; slot 0 is Public and never changes.',
        'Hashtag channels (#name) derive their key from the name, so anyone who knows the name can join. Anything else is a private channel and needs its 32-hex secret.',
        'Writing adds and updates only the slots listed here: channels already on the radio in other slots stay as they are.'] },
    slotsBox, writeOut),
    card('Where the bot answers', { desc: 'Pick the channels the bot answers commands on. Each command can narrow this on the Commands page.' },
      h('div', { class: 'grid wide' },
        h('div', { class: 'field' }, h('span', { class: 'lbl', text: 'Answer on channels' }),
          chips(s.channels, { suggest: channelNames, aria: 'Add a channel to answer on', ph: 'Channel name', inherit: 'every channel except the protected ones', onchange: drawEffect }),
          h('small', { text: 'Leave empty to answer on every channel.' })),
        h('div', { class: 'field' }, h('span', { class: 'lbl', text: 'Never answer on (protected channels)' }),
          chips(s.protected_channels, { suggest: () => ['Public', ...channelNames()], aria: 'Add a protected channel', ph: 'Public', onchange: drawEffect }),
          h('small', { text: 'The bot never sends anything here.' }))),
      effect),
    card('Also join', { desc: 'Hashtag channels the bot joins in a free slot, without listing them above.',
      more: ['How joining works', 'The bot uses the slot that already has the channel, or else the first empty slot. It never overwrites a slot.', '#openbot is where OpenBot operators meet; remove it to stay out.'] },
    chips(cfg.join, { ph: '#name, then Enter', aria: 'Add a channel to join' })),
    card('Channels heard nearby', { actions: fetchBtn, desc: 'Hashtag channels the radio has heard traffic on. Add one to the radio to listen and answer there.' }, foundBox),
    card('OpenBots on #openbot', {}, peersBox,
      explain('How this works', 'OpenBots on #openbot share a signed status (version, uptime, airtime, load) at start and every 6 hours, as channel data that chat apps do not show. Only statuses whose signature checks out are listed.')),
    card('Try a name', { desc: 'Check whether a hashtag channel is in use nearby. Nothing is sent on air.',
      more: ['How this works', 'Hashtag channels have a key anyone can work out from the name. The bot keeps a few packets from channels it does not know and lists a name once its key decrypts one. No message text is kept.', 'Anyone can also send "!channel add #name".'] },
    h('div', { class: 'row ch-try' }, h('div', { class: 'grow' }, addIn), tryBtn), tryMsg),
    card('Discovery settings', {},
      h('div', {},
        setting('Find channels', 'Listen for hashtag channels on traffic the radio hears.', findSwLabel, { auto: true }),
        setting('Try the channel names CoreScope knows', 'Every 30 minutes, from CoreScope\'s channel list. Needs CoreScope on.', switchIn(null, d, 'corescope', { aria: 'Try the channel names CoreScope knows' }), { auto: true })),
      field('Your names to try', chips(d.names, { ph: '#name, then Enter', aria: 'Add a channel name to try' }), 'Common names and your regions are always tried too.'),
      explain('How discovery works',
        'Common names (#test, #bot, #weather...) and your regions are always tried, as are #tags people mention in chat. "!channel" also lists the ones CoreScope saw active in the last 24 hours.',
        'Hiding a channel on air ("!channel del #name") takes a DM from an admin: set admins on the Moderation page.' + (d.admins.length ? ' These keys, set here before, can too: ' + d.admins.map((a) => nameOf(a) || a.slice(0, 12)).join(', ') + '.' : ''))),
  ), refresh };
}
