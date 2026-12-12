'use strict';
// ---------------------------------------------------------------- tab: moderation
// A checkbox for a flag that is on when the key is missing (as the bot reads it). Other tabs use it.
function flagOn(obj, key, label) {
  const el = h('input', { type: 'checkbox', checked: obj[key] !== false, 'aria-label': label });
  el.addEventListener('change', () => { obj[key] = el.checked; changed(); });
  return el;
}
/* Live "600 seconds = 10 minutes" help under a seconds input. */
function spell(s) {
  const part = (n, u) => (n ? plural(n, u) : '');
  const d = Math.floor(s / 86400), hh = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), r = Math.round(s % 60);
  return [part(d, 'day'), part(hh, 'hour'), part(m, 'minute'), part(r, 'second')].filter(Boolean).join(' ');
}
function secHelp(obj, key, base) {
  const el = h('span');
  const upd = () => {
    const v = Number(obj[key]);
    el.textContent = base + (isFinite(v) && v >= 60 ? ' ' + v + ' seconds = ' + spell(v) + '.' : '');
  };
  upd();
  return [el, upd];
}

/* admins: skip cooldowns and per-sender limits; may hide channels by DM. */
function adminsCard() {
  const box = h('div', { class: 'stack tight' });
  const contacts = () => (rt && Array.isArray(rt.contacts) ? rt.contacts : []);
  const pick = h('select', { 'aria-label': 'Add an admin from the companion\'s contacts', class: 'auto' });
  const render = () => {
    pick.replaceChildren(h('option', { value: '', text: 'Add from contacts…' }),
      ...contacts().filter((c) => !cfg.admins.some((a) => a.pubkey === c.pubkey)).map((c) => h('option', { value: c.pubkey, text: c.name + ' (' + c.pubkey.slice(0, 8) + ')' })));
    const addBtn = () => h('button', { type: 'button', text: 'Add an admin', onclick: () => { cfg.admins.push({ name: '', pubkey: '' }); changed(); render(); box.querySelector('.item:last-child input').focus(); } });
    box.replaceChildren(cfg.admins.length ? h('div', { class: 'stack tight' }, cfg.admins.map((a, i) => h('div', { class: 'item admin-item' },
      field('Name (on channels)', textIn(a, 'name', { ph: 'as it appears on channels' })),
      field('Public key (in DMs)', textIn(a, 'pubkey', { mono: true, ph: '64 hex digits' })),
      h('button', { type: 'button', class: 'sm danger', text: 'Remove', 'aria-label': 'Remove admin ' + (i + 1), onclick: () => { cfg.admins.splice(i, 1); changed(); render(); } }))))
      : emptyState('No admins yet', 'Admins skip the limits and can run admin commands. Pick one from the companion\'s contacts above, or add one by hand.', addBtn()));
  };
  pick.addEventListener('change', () => {
    const c = contacts().find((x) => x.pubkey === pick.value);
    if (c) { cfg.admins.push({ name: c.name, pubkey: c.pubkey }); changed(); render(); }
  });
  render();
  const add = h('button', { type: 'button', text: 'Add an admin', onclick: () => { cfg.admins.push({ name: '', pubkey: '' }); changed(); render(); box.querySelector('.item:last-child input').focus(); } });
  return card('Admins', { desc: 'People who skip the limits and can run admin commands.', actions: h('div', { class: 'row' }, pick, add),
    more: ['How admins work', 'Admins skip the cooldowns, the per-sender cap and automatic bans; the hourly airtime budget still applies. In a DM an admin is known by key. On a channel only the name is sent (MeshCore channel messages carry no key), so anyone using an admin\'s name skips the limits there too, but gains nothing else: hiding a channel ("!channel del") takes a DM from the key.'] }, box);
}

function tabModeration() {
  const ab = cfg.auto_ban, lim = cfg.limits;
  const list = h('div', { class: 'stack tight' });
  const render = () => {
    list.replaceChildren(cfg.bans.length ? h('div', { class: 'stack tight' }, cfg.bans.map((b, i) => h('div', { class: 'item ban-item' },
      field('Pattern', textIn(b, 'pattern', { mono: true, ph: '^spammer$' })),
      field('Note', textIn(b, 'note', { ph: 'optional' })),
      h('div', { class: 'opts' },
        switchIn('Ignore case', b, 'ignore_case', { missingOn: true, aria: 'Ban ' + (i + 1) + ': ignore case' }),
        switchIn('On', b, 'enabled', { missingOn: true, aria: 'Ban ' + (i + 1) + ': on' })),
      h('button', { type: 'button', class: 'sm danger', text: 'Remove', 'aria-label': 'Remove ban ' + (i + 1), onclick: () => { cfg.bans.splice(i, 1); changed(); render(); } }))))
      : emptyState('Nobody is banned', 'Add a pattern to make the bot ignore a sender.', addBan()));
  };
  function addBan() {
    return h('button', { type: 'button', text: 'Add a ban', onclick: () => {
      cfg.bans.push({ pattern: '', ignore_case: true, enabled: true, note: '' }); changed(); render();
      list.querySelector('.item:last-child input').focus();
    } });
  }
  render();

  const tname = h('input', { placeholder: 'Sender name', 'aria-label': 'Sender name to test', autocomplete: 'off' });
  const tres = h('div', { 'aria-live': 'polite' });
  const tbtn = h('button', { type: 'button', text: 'Test', onclick: async () => {
    const name = tname.value.trim();
    if (!name) { tres.replaceChildren(h('p', { class: 'form-err', text: 'Type a sender name first.' })); return; }
    tres.replaceChildren(h('p', { class: 'muted', text: 'Waiting for the bot...' }));
    const r = await busyWhile(tbtn, runAction('ban_test', { name }));
    const res = r && r.result;
    if (res && res.ok !== false && 'banned' in res) tres.replaceChildren(h('p', {}, res.banned ? h('span', { class: 'pill bad', text: 'banned' }) : h('span', { class: 'pill ok', text: 'not banned' }), ' ', h('span', { class: 'mono', text: res.name }), res.banned ? h('span', { class: 'muted', text: '  by ' + res.banned }) : null));
    else if (res) tres.replaceChildren(h('p', { class: 'form-err', text: res.error || 'The bot could not test that name.' }));
    else tres.replaceChildren(h('p', { class: 'muted', text: 'No answer from the bot. Is it running?' }));
  } });
  tname.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); tbtn.click(); } });

  const active = h('div');
  const refresh = () => {
    const bans = (rt && rt.auto_bans) || [];
    paint(active, rtState + JSON.stringify(bans), () => active.replaceChildren(bans.length ? h('div', { class: 'tablewrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Sender', 'Since', 'Until', 'Why', ''].map((t) => h('th', { text: t })))),
      h('tbody', {}, bans.map((b) => {
        const lift = h('button', { type: 'button', class: 'sm', text: 'Lift', 'aria-label': 'Lift the ban on ' + b.sender, onclick: async () => {
          const r = await busyWhile(lift, runAction('unban', { sender: b.sender }));
          if (r && r.result && r.result.ok !== false) toast(r.result.lifted ? 'Lifted the ban on ' + b.sender + '.' : b.sender + ' was not banned.');
        } });
        return h('tr', {}, h('td', { class: 'mono', text: b.sender }), h('td', { text: ago(b.since) }),
          h('td', { text: new Date(b.until * 1000).toLocaleString() }), h('td', { class: 'muted', text: b.reason || '' }), h('td', {}, lift));
      }))))
      : emptyState('Nobody is banned automatically right now', rtState === 'ok' ? 'Senders the bot bans for hitting the limits show up here.' : 'Shown once the bot is running.')));
  };
  refresh();

  const [cdHelp, cdUpd] = secHelp(lim, 'user_cooldown_s', 'Across all commands. 0 means no wait.');
  const [wnHelp, wnUpd] = secHelp(lim, 'user_window_s', 'The time the cap above is counted over.');
  const [abWinHelp, abWinUpd] = secHelp(ab, 'window_s', 'Refusals are counted over this time.');
  const abState = h('p', { class: 'hint' });
  const showAb = () => { abState.textContent = ab.enabled ? '' : 'Automatic bans are off. These values are kept and apply when you turn them on.'; abState.hidden = !!ab.enabled; };
  showAb();
  const [banHelp, banUpd] = secHelp(ab, 'ban_h', '');
  banHelp.textContent = 'How long the ban lasts. It ends on its own.';

  return { el: h('div', {},
    card('Per-sender limits', { desc: 'Keeps one sender from using up the bot\'s airtime.',
      more: ['How limits are counted', 'A command\'s own cooldown also follows the sender: asking again on another channel or in another region waits it out too. A channel sender is counted by name; a DM sender by their key.'] },
      h('div', {},
        setting('Wait between one sender\'s commands', cdHelp, unitIn(lim, 'user_cooldown_s', 'seconds', { min: 0, onchange: cdUpd })),
        setting('Most commands answered per sender', '0 turns this off.', unitIn(lim, 'user_max_requests', 'commands', { min: 0, max: 1000, step: 1 })),
        setting('…counted over', wnHelp, unitIn(lim, 'user_window_s', 'seconds', { min: 10, max: 86400, onchange: wnUpd })))),
    card('Automatic bans', { desc: 'Ban a sender who keeps hitting the per-sender cap.',
      more: ['How automatic bans work', 'Needs the per-sender cap above. Requests refused by that cap count as refusals; cooldowns do not, because that is what a retry looks like. The bot sends nothing when it bans someone; it shows here and in the activity log, and ends on its own. On a channel anyone can type anyone\'s name, so someone could get a name banned there by flooding as it. DMs are counted by key (dm:...), so that never reaches the real owner\'s DMs.'] },
      h('div', {},
        setting('Ban senders who keep hitting the limits', null, switchIn('', ab, 'enabled', { aria: 'Ban senders who keep hitting the limits', onchange: showAb }), { auto: true })),
      abState,
      h('div', {},
        setting('Refusals before a ban', 'Refused by the per-sender cap.', unitIn(ab, 'strikes', 'refusals', { min: 1, max: 1000, step: 1 })),
        setting('…within', abWinHelp, unitIn(ab, 'window_s', 'seconds', { min: 10, max: 86400, onchange: abWinUpd })),
        setting('Ban for', banHelp, unitIn(ab, 'ban_h', 'hours', { min: 0.1, max: 8760 }))),
      h('h3', { text: 'Banned right now' }), active),
    card('Bans', { desc: 'The bot ignores a banned sender: no command replies and no unscoped replies.', actions: addBan(),
      more: ['How bans match', 'Their messages still count in the roster and traffic, since that is what the radio heard. Each pattern is a regular expression (Python syntax) searched anywhere in the sender\'s name, so anchor it to match a whole name: ^bob$. A channel sender is only a name, so anyone can use any name; on a DM the name is the contact name, or the first 8 hex digits of its key. Names are cut to 64 characters before matching. Avoid nested repeats such as (a+)+.'] },
      list,
      h('div', { class: 'test-name stack tight' }, h('h3', { text: 'Test a name' }),
        h('p', { class: 'hint', text: 'Checked by the bot against the saved bans and automatic bans. Save first to test edits.' }),
        h('div', { class: 'row nowrap' }, tname, tbtn), tres)),
    adminsCard()), refresh };
}
