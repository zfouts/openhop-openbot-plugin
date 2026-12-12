'use strict';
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

// Template values every reply can use, on top of the bot's own list (rt.builtins).
const FIXED_TOKENS = [
  ['sender', 'Name of whoever sent the message'], ['hops', 'How many hops the message took'],
  ['snr', 'Signal-to-noise ratio the message was heard at'], ['gateway', 'This node\'s name'],
  ['region_tag', 'The region the message carried'], ['args', 'Text after the trigger'],
];
const isProtected = (n) => (cfg.scope.protected_channels || []).some((p) => chanNorm(p) === chanNorm(n));
const REGION_LABEL = { '*': 'No region (unscoped flood)', '?': 'Unknown region', direct: 'Direct route' };
const regionLabel = (v) => REGION_LABEL[v] || v;

/* "Insert a value": a button with a filterable list of template tokens; inserts at ta's cursor.
 * The list is built each time it opens, so it always shows the latest rt.builtins. */
function tokenMenu(ta) {
  const pid = 'tok' + (++uid);
  const btn = h('button', { type: 'button', class: 'sm', 'aria-haspopup': 'true', 'aria-expanded': 'false', 'aria-controls': pid, text: 'Insert a value' });
  const q = h('input', { type: 'search', placeholder: 'Filter', 'aria-label': 'Filter values', autocomplete: 'off', spellcheck: 'false' });
  const list = h('ul', { class: 'tok-list' });
  const note = h('p', { class: 'hint' });
  const pop = h('div', { class: 'tok-pop', id: pid, role: 'dialog', 'aria-label': 'Insert a value', hidden: true }, q, list, note);
  const wrap = h('div', { class: 'tok-wrap' }, btn, pop);
  const items = () => [...list.querySelectorAll('button')];

  function insert(name) {
    const tok = '{' + name + '}';
    const a = ta.selectionStart ?? ta.value.length, b = ta.selectionEnd ?? a;
    ta.setRangeText(tok, a, b, 'end');
    ta.dispatchEvent(new Event('input'));
    close(); ta.focus();
  }
  function draw() {
    const bi = (rt && rt.builtins) || [];
    const all = [...bi.map((b) => [b.name, b.help || '']), ...FIXED_TOKENS.filter(([n]) => !bi.some((b) => b.name === n))];
    const want = q.value.trim().toLowerCase();
    const hits = all.filter(([n, help]) => !want || (n + ' ' + help).toLowerCase().includes(want));
    list.replaceChildren(...(hits.length ? hits.map(([n, help]) => h('li', {},
      h('button', { type: 'button', class: 'tok', onclick: () => insert(n) }, h('b', { class: 'mono', text: '{' + n + '}' }), help ? h('span', { text: help }) : null)))
      : [h('li', { class: 'none muted', text: 'Nothing matches "' + q.value.trim() + '".' })]));
    note.textContent = bi.length ? 'Full list with examples: docs/TEMPLATES.md.' : 'The bot\'s own values (weather, path, stats and more) appear here once it is running.';
  }
  const onDoc = (ev) => { if (!wrap.isConnected || !wrap.contains(ev.target)) close(); };
  function open() {
    q.value = ''; draw();
    pop.hidden = false; btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onDoc, true);
    q.focus();
  }
  function close() {
    if (pop.hidden) return;
    pop.hidden = true; btn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onDoc, true);
  }
  btn.addEventListener('click', () => (pop.hidden ? open() : close()));
  q.addEventListener('input', draw);
  pop.addEventListener('keydown', (ev) => {
    const its = items(), i = its.indexOf(document.activeElement);
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); close(); btn.focus(); }
    else if (ev.key === 'ArrowDown') { ev.preventDefault(); (its[i + 1] || its[0] || q).focus(); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); (i > 0 ? its[i - 1] : q).focus(); }
    else if (ev.key === 'Enter' && document.activeElement === q) { ev.preventDefault(); if (its[0]) its[0].click(); }
  });
  wrap.addEventListener('focusout', (ev) => { if (ev.relatedTarget && !wrap.contains(ev.relatedTarget)) close(); });
  return wrap;
}

/* A dry-run result, drawn as it would look on air. args: what was sent to runAction('test'). */
function testResultNode(r, args) {
  if (!r || !r.result) return h('p', { class: 'test-msg bad', text: 'No answer from the bot after 10 seconds. It may not be running.' });
  const res = r.result;
  if (res.ok === false) return h('p', { class: 'test-msg bad', text: 'The bot could not run the test: ' + (res.error || 'unknown error') + '.' });
  const trig = (id) => { const c = cfg.commands.find((x) => x.id === id); return c && c.trigger ? c.trigger : id; };
  const where = args.channel === 'dm' ? 'in a direct message' : 'on ' + args.channel + (args.region ? ', ' + ({ '*': 'no region', '?': 'unknown region', direct: 'direct route' }[args.region] || 'region ' + args.region) : '');
  const ctx = h('p', { class: 'test-ctx', text: 'From ' + (args.sender || 'tester') + ' ' + where + ': ' + args.text });
  const out = [ctx];
  if (res.reply) {
    const parts = (res.parts || []).length > 1 ? res.parts : [res.reply];
    const n = res.bytes != null ? res.bytes : bytes(res.reply);
    out.push(h('p', { class: 'test-head' }, h('b', { text: 'Answered by ' + trig(res.matched) })),
      h('div', { class: 'bubbles' }, parts.map((p) => h('div', { class: 'bubble', text: p }))),
      h('p', { class: 'test-meta' }, plural(n, 'byte') + (parts.length > 1 ? ', sent as ' + parts.length + ' parts' : '')));
  } else if (!res.matched) {
    out.push(h('p', { class: 'test-head' }, h('b', { text: res.reason === 'own message' ? 'No answer: the sender has this node\'s name.' : 'No command matches this message.' })));
  } else {
    out.push(h('p', { class: 'test-head' }, h('b', { text: trig(res.matched) + ' matches, but the bot would not answer' }), res.reason ? ': ' + res.reason + '.' : '.'));
  }
  if (res.nudge) {
    out.push(h('div', { class: 'test-nudge' }, h('p', { class: 'test-meta' }, h('b', { text: 'Unscoped reply. ' }), 'Sent only when the message is heard as a plain, unscoped flood:'),
      h('div', { class: 'bubble alt', text: res.nudge })));
  }
  return h('div', { class: 'test-result' }, out);
}

function tabCommands() {
  const list = h('div', { class: 'cmd-list' });
  const rows = new Map();     // command -> {usage(), match(q), d}
  const rtFor = (id) => (rt && rt.commands || []).find((x) => x.id === id) || {};
  const T = { text: '!ping', channel: (channelNames().find((n) => !isProtected(n)) || channelNames()[0] || 'dm'), sender: 'alice', region: '*', hops: '' };

  function usageText(m) {
    const r = rtFor(m.id);
    return r.fires ? plural(r.fires, 'use') + ', last ' + ago(r.last_fired) : 'not used yet';
  }
  // Where "Try it" sends its test: the first channel this command answers on that is not protected.
  function tryWhere(m) {
    const pool = channelNames().filter((n) => !isProtected(n));
    const want = (m.channels || []).length ? m.channels : cfg.scope.channels;
    const ch = (want.length ? pool.find((n) => want.some((w) => chanNorm(w) === chanNorm(n))) : pool[0]) || pool[0] || 'dm';
    const rw = (m.regions || []).length ? m.regions : cfg.scope.regions;
    return { channel: ch, region: ch === 'dm' ? '' : (rw[0] || regionNames()[0] || '*') };
  }

  function cmdRow(m, i) {
    const trigEl = h('span', { class: 'cmd-trig mono' });
    const descEl = h('span', { class: 'cmd-desc' });
    const useEl = h('span', { class: 'cmd-use' });
    const sw = switchIn('', m, 'enabled', { onchange: () => { upd(); count(); } });
    const swIn = sw.querySelector('input');
    const sum = h('summary', {}, sw, trigEl, descEl, useEl);
    const d = h('details', { class: 'cmd' }, sum);
    function upd() {
      d.classList.toggle('off', !m.enabled);
      trigEl.textContent = m.trigger || '(no trigger)';
      descEl.textContent = m.description || '';
      swIn.setAttribute('aria-label', 'Answer ' + (m.trigger || m.id || 'this command'));
      useEl.textContent = usageText(m);
    }
    if (openCmds.has(m)) d.open = true;
    d.addEventListener('toggle', () => { d.open ? openCmds.add(m) : openCmds.delete(m); });

    // Reply and its tools
    const [cnt, updCnt] = byteCounter(() => m.reply);
    const ta = textarea(m, 'reply', { rows: 3, aria: 'Reply for ' + (m.trigger || m.id), onchange: updCnt });

    // Try it
    const withIn = h('input', { type: 'text', class: 'mono', placeholder: 'e.g. 76131', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Text after the trigger (optional)' });
    const trigPre = h('span', { class: 'mono' });
    const tryRes = h('div', { 'aria-live': 'polite' });
    const tryBtn = h('button', { type: 'button', text: 'Try it' });
    const runTry = async () => {
      const trig = String(m.trigger || '').trim();
      if (!trig) { toast('Give the command a trigger first.', true); return; }
      const w = tryWhere(m);
      const args = { text: trig + (withIn.value.trim() ? ' ' + withIn.value.trim() : ''), channel: w.channel, sender: T.sender || 'alice', region: w.region };
      const r = await busyWhile(tryBtn, runAction('test', args));
      if (r) tryRes.replaceChildren(testResultNode(r, args));
    };
    tryBtn.addEventListener('click', runTry);
    withIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); if (!tryBtn.disabled) runTry(); } });
    const updTrig = () => { trigPre.textContent = m.trigger || '!cmd'; };
    updTrig();

    const dm = sel(m, 'dm', [['', 'Inherit (' + (cfg.scope.allow_dm ? 'yes' : 'no') + ')'], ['true', 'Yes, answer DMs'], ['false', 'No, ignore DMs']],
      { map: (v) => (v === '' ? null : v === 'true') });
    dm.value = m.dm == null ? '' : String(m.dm);
    const yl = sel(m, 'yield', [['', 'Default (' + (OWN_VIEW.has(m.id) ? 'no' : 'yes') + ')'], ['true', 'Yes, stand down'], ['false', 'No, always answer']],
      { map: (v) => (v === '' ? null : v === 'true') });
    yl.value = m.yield == null ? '' : String(m.yield);
    const mv = (delta) => () => { const j = i + delta; if (j < 0 || j >= cfg.commands.length) return; [cfg.commands[i], cfg.commands[j]] = [cfg.commands[j], cfg.commands[i]]; openCmds.add(m); changed(); renderList(); };
    const trigIn = textIn(m, 'trigger', { mono: true, ph: '!name', onchange: () => { upd(); updTrig(); } });

    d.append(h('div', { class: 'cmd-body stack' },
      h('div', { class: 'grid two cmd-names' },
        field('Trigger', trigIn),
        field('Description', textIn(m, 'description', { onchange: upd, ph: 'What it does, in a few words' }), 'Listed by !help.')),
      h('div', { class: 'field' }, h('label', { class: 'lbl', for: (ta.id = 'rp' + (++uid)), text: 'Reply' }), ta,
        h('div', { class: 'reply-tools' }, tokenMenu(ta), cnt),
        h('small', { text: 'Counts the template text; the finished reply is capped at ' + MAX_BYTES + ' bytes on air.' })),
      h('div', { class: 'try' },
        h('div', { class: 'try-row' },
          h('div', { class: 'try-in' }, trigPre, withIn), tryBtn),
        h('small', { class: 'hint', text: 'Shows what the bot would answer. Nothing is sent. The bot tests saved settings, so unsaved changes are saved first.' }),
        tryRes),
      h('div', { class: 'cmd-where' }, h('h3', { text: 'Where it answers' }),
        h('div', { class: 'grid three' },
          h('div', { class: 'field' }, h('span', { class: 'lbl', text: 'Channels' }), chips(m.channels, { suggest: channelNames, inherit: inheritChannels, aria: 'Add channel', ph: 'Channel name' })),
          h('div', { class: 'field' }, h('span', { class: 'lbl', text: 'Regions (* = unscoped)' }), chips(m.regions, { suggest: () => ['*', ...regionNames()], inherit: inheritRegions, aria: 'Add region', ph: '#region or *' })),
          field('Direct messages', dm))),
      explain('More options', h('div', { class: 'grid two' },
        field('ID', textIn(m, 'id', { mono: true, onchange: upd }), 'Unique; used for stats and announce/test.'),
        field('Cooldown', unitIn(m, 'cooldown_s', 'seconds', { min: 0 }), 'Per requester, on every channel and region.'),
        aliasField(m),
        field('Yield to other bots', yl, 'Skip the reply when another node answers @[sender] first. Replies that yield wait a little per hop, so the nearest bot answers.'))),
      h('div', { class: 'row cmd-foot' },
        h('button', { type: 'button', class: 'sm', text: 'Move up', disabled: i === 0, onclick: mv(-1) }),
        h('button', { type: 'button', class: 'sm', text: 'Move down', disabled: i === cfg.commands.length - 1, onclick: mv(1) }),
        h('button', { type: 'button', class: 'sm', text: 'Duplicate', onclick: () => {
          const c = clone(m); let n = 2;
          while (cfg.commands.some((x) => x.id === m.id + '-' + n)) n++;
          c.id = m.id + '-' + n; c.trigger = (m.trigger || '!cmd') + n;
          cfg.commands.splice(i + 1, 0, c); openCmds.add(c); changed(); renderList();
        } }),
        h('span', { class: 'grow' }),
        h('button', { type: 'button', class: 'sm danger', text: 'Delete', onclick: () => {
          cfg.commands.splice(i, 1); changed(); renderList();
          toast('Deleted ' + (m.trigger || m.id) + '.', false, { action: 'Undo', onaction: () => { cfg.commands.splice(i, 0, m); changed(); renderList(); } });
        } }))));
    upd();
    const al = () => (Array.isArray(m.aliases) ? m.aliases : typeof m.aliases === 'string' ? [m.aliases] : []);
    rows.set(m, { d, trigIn, usage: () => { useEl.textContent = usageText(m); },
      match: (q) => [m.trigger, m.description, ...al()].some((x) => String(x || '').toLowerCase().includes(q)) });
    return d;
  }

  // filter and count
  const filt = h('input', { type: 'search', placeholder: 'Filter by trigger, alias or description', 'aria-label': 'Filter commands', autocomplete: 'off', spellcheck: 'false' });
  const countEl = h('p', { class: 'cmd-count', 'aria-live': 'polite' });
  const noMatch = h('div', { hidden: true });
  const tools = h('div', { class: 'cmd-tools' }, filt, countEl);
  function count() {
    const n = cfg.commands.length, on = cfg.commands.filter((m) => m.enabled).length;
    const q = filt.hidden ? '' : filt.value.trim().toLowerCase();
    let shown = 0;
    rows.forEach((r) => { const vis = !q || r.match(q); r.d.hidden = !vis; if (vis) shown++; });
    countEl.textContent = q ? shown + ' of ' + plural(n, 'command') + ' match' : plural(n, 'command') + ', ' + on + ' on';
    noMatch.hidden = !q || shown > 0;
    list.hidden = !noMatch.hidden;
    if (!noMatch.hidden) {
      noMatch.replaceChildren(emptyState('No command matches "' + filt.value.trim() + '"', 'The filter looks at triggers, aliases and descriptions.',
        h('button', { type: 'button', class: 'sm', text: 'Clear filter', onclick: () => { filt.value = ''; count(); filt.focus(); } })));
    }
  }
  filt.addEventListener('input', count);

  function renderList() {
    rows.clear();
    const miss = missingCmds();
    addNew.hidden = !miss.length;
    addNew.textContent = 'Add ' + miss.map((c) => c.trigger).join(', ');
    tools.hidden = !cfg.commands.length;
    filt.hidden = cfg.commands.length <= 6;
    list.replaceChildren(...(cfg.commands.length ? cfg.commands.map(cmdRow)
      : [emptyState('No commands yet', 'A command is a word people send on the mesh, like !ping, and the reply the bot sends back.', addBtn('Add command'))]));
    count();
  }
  function refresh() { rows.forEach((r) => r.usage()); }

  function addCommand() {
    let n = 1; while (cfg.commands.some((x) => x.id === 'cmd' + n)) n++;
    const m = { id: 'cmd' + n, enabled: true, trigger: '!cmd' + n, description: '', reply: '', channels: [], regions: [], dm: null, cooldown_s: 10 };
    cfg.commands.push(m); openCmds.add(m); filt.value = ''; changed(); renderList();
    const r = rows.get(m);
    r.d.scrollIntoView({ block: 'nearest' });
    r.trigIn.focus(); r.trigIn.select();
  }
  const addBtn = (text) => h('button', { type: 'button', class: 'primary', text, onclick: addCommand });
  const addNew = h('button', { type: 'button', title: 'Commands new since your commands were saved', onclick: () => {
    const taken = (c) => cfg.commands.some((m) => m.id === c.id || [m.trigger, ...(Array.isArray(m.aliases) ? m.aliases : [])]
      .some((t) => String(t || '').trim().toLowerCase() === c.trigger));
    const added = [], clash = [];
    missingCmds().forEach((c) => { if (taken(c)) clash.push(c); else { cfg.commands.push(clone(c)); added.push(c.trigger); } });
    if (added.length) { changed(); renderList(); }
    const msg = (added.length ? 'Added ' + added.join(', ') + '. Save to apply.' : '')
      + (clash.length ? ' ' + clash.map((c) => 'A command already uses the ID "' + c.id + '" or trigger ' + c.trigger + '; set its reply to ' + c.reply + '.').join(' ') : '');
    toast(msg.trim(), !added.length);
  } });

  // test any message
  const tres = h('div', { 'aria-live': 'polite' });
  const chSel = h('select', {}, [...channelNames(), 'dm'].map((v) => h('option', { value: v, text: v === 'dm' ? 'Direct message' : v + (isProtected(v) ? ' (protected)' : '') })));
  chSel.value = T.channel; chSel.addEventListener('change', () => { T.channel = chSel.value; });
  const rgSel = h('select', {}, ['*', ...regionNames(), '?', 'direct'].map((v) => h('option', { value: v, text: regionLabel(v) })));
  rgSel.value = T.region; rgSel.addEventListener('change', () => { T.region = rgSel.value; });
  const tb = h('button', { type: 'button', text: 'Run test' });
  const runTest = async () => {
    if (!T.text.trim()) { toast('Type a message to test.', true); return; }
    const args = { text: T.text, channel: T.channel, sender: T.sender, region: T.region };
    if (T.hops.trim()) args.hops = T.hops.trim();
    const r = await busyWhile(tb, runAction('test', args));
    if (r) tres.replaceChildren(testResultNode(r, args));
  };
  tb.addEventListener('click', runTest);
  const tin = (k, lbl, o = {}) => {
    const el = h('input', { type: 'text', class: o.mono ? 'mono' : '', placeholder: o.ph, autocomplete: 'off', spellcheck: 'false' });
    el.value = T[k]; el.addEventListener('input', () => { T[k] = el.value; });
    if (o.enter) el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); if (!tb.disabled) runTest(); } });
    return field(lbl, el, o.hint);
  };

  const testCard = card('Test a message', { desc: 'Type any message to see which command answers it and what the reply would be. Nothing is sent.' },
    h('div', { class: 'grid test-grid' }, tin('text', 'Message', { mono: true, enter: true, ph: '!wx 76131' }), field('Channel', chSel), field('Region', rgSel)),
    explain('More options', h('div', { class: 'grid two' },
      tin('sender', 'Sender'),
      tin('hops', 'Hop chain (optional hex)', { mono: true, ph: 'a1,b2c3', hint: 'Comma-separated path hashes.' }))),
    h('div', { class: 'row' }, tb), tres);

  const el = h('div', { class: 'replies' }, tools, list, noMatch, testCard);
  renderList();
  return { el, refresh, actions: [addNew, addBtn('Add command')] };
}
