'use strict';
// ---------------------------------------------------------------- tab: notifications
const NOTIFY_EVENTS = [
  ['update', 'A new version is out', 'Checks GitHub every 6 hours while this is on, the same check as the update button, and tells you once per new version.'],
  ['ignored', 'Someone was ignored', 'A banned sender\'s command was ignored, or an automatic ban began. Once per sender per day, and at most 3 an hour.'],
  ['started', 'The bot started', 'When the bot starts or restarts, with the version it runs. Handy to confirm an update took.'],
  ['channels', 'A new channel was found', 'Channel discovery confirmed a hashtag channel active nearby (see the Channels page). Once per channel.'],
  ['problems', 'Something needs attention', 'New config problems after a save (how many, not what they say), the CoreScope region list failing 3 times running, or 3 messages failing to send within 10 minutes. Each kind at most every 6 hours.'],
];
function tabNotify() {
  const n = cfg.notify;
  const contacts = () => (rt && Array.isArray(rt.contacts) ? rt.contacts : []);
  const contactFor = (pk) => contacts().find((c) => String(c.pubkey).toLowerCase() === String(pk).toLowerCase());
  const summary = h('p', { class: 'summary-line' });
  const updLine = h('p', { class: 'hint update-line' });
  const list = h('div', { class: 'stack tight' });
  const picker = h('div', { class: 'row picker', hidden: true });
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
        return h('div', { class: 'target dm' },
          h('span', { class: 'pill', text: 'DM' }),
          h('span', {}, h('b', { text: t.name || 'admin' }), ' ', h('span', { class: 'mono muted small', text: String(t.pubkey).slice(0, 12) })),
          live ? h('span', { class: 'pill ' + (known ? 'ok' : 'warn'), text: known ? 'contact' : 'not a contact',
            title: known ? 'The companion can reach them.' : 'The companion does not have them as a contact, so DMs cannot be sent. Ask them to advertise.' }) : null,
          remove);
      }
      const ch = h('select', { 'aria-label': 'Channel for notification target ' + (i + 1) },
        [...new Set([...openChannels(), t.channel].filter(Boolean))].map((c) => h('option', { value: c, text: c })));
      ch.value = t.channel || '';
      ch.addEventListener('change', () => { t.channel = ch.value; changed(); sync(); });
      return h('div', { class: 'target' },
        h('span', { class: 'pill', text: 'Channel' }),
        h('label', { class: 'field' }, h('span', { class: 'lbl', text: 'Channel' }), ch),
        field('Send in region', textIn(t, 'region', { mono: true, list: 'dl-ntf-rg', ph: 'companion default' })),
        remove);
    }) : [emptyState('Nowhere to send yet', 'Add a channel or an admin to send notifications to. Until then nothing is sent.')]));
  };

  const addChannel = h('button', { type: 'button', text: 'Add a channel', onclick: () => {
    const used = new Set(n.targets.filter((t) => t.kind === 'channel').map((t) => chanNorm(t.channel)));
    const ch = openChannels().find((c) => !used.has(chanNorm(c)));
    if (!ch) { toast(openChannels().length ? 'Every channel slot is already listed.' : 'Add a channel on the Channels page first.', true); return; }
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
    const r = await busyWhile(test, runAction('notify_test', {}));
    sync();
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
      : emptyState('Nothing sent yet', 'Notifications the bot sends show up here. None since the bot started.'));
  };
  renderRecent();

  return { el: h('div', {},
    card('Operator notifications', { desc: 'The bot tells you on a channel or by DM when something needs you.',
      more: ['How notifications work', 'The bot can tell you on a channel or by DM when something needs you, so you don\'t have to log in to find out. Every message costs airtime like any other, so these are off until you choose.'] }, summary),
    card('Send to', { desc: 'Where notifications go.', actions: h('div', { class: 'row' }, addChannel, addAdmin),
      more: ['Who can read them', 'Everyone on a channel sees what is sent there, so use a private channel slot (one with a secret) for notices only operators should read. DMs reach contacts the companion knows; an admin who has not advertised cannot get them.'] },
      list, picker, datalist('dl-ntf-rg', ['*', ...regionNames()])),
    card('What to send', { desc: 'Pick the events worth some airtime.' },
      h('div', {}, ...NOTIFY_EVENTS.flatMap(([k, label, hint]) => [
        setting(label, hint.split(/(?<=\.)\s+/)[0], switchIn('', n.events, k, { aria: label, onchange: sync }), { auto: true }),
        k === 'update' ? updLine : null]),
      setting('At most, per hour', 'Across every kind: one notification to 3 targets counts 3.', unitIn(n, 'max_per_hour', 'messages', { min: 1, max: 60, step: 1, onchange: sync }))),
      explain('What counts as each event', ...NOTIFY_EVENTS.map(([, label, hint]) => label + ': ' + hint), 'The hourly limit is 1 to 60 messages on the air. Extra ones are dropped, not queued.')),
    card('Recently sent', { desc: 'The last few notifications from this run.', actions: test }, recent)),
  refresh: () => { showUpdate(); renderRecent(); } };
}
