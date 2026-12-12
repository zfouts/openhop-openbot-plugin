'use strict';
// ---------------------------------------------------------------- tab: announcements
/* "every 3600" -> "Every hour"; cron -> "Cron: 0 8 * * * (America/Chicago)". */
function scheduleText(s) {
  s = String(s || '').trim();
  if (!s) return 'No schedule set';
  if (!validSchedule(s)) return 'Schedule not understood';
  const ev = s.match(/^every\s+(\d+(?:\.\d+)?)$/i);
  if (!ev) return 'Cron: ' + s.split(/\s+/).join(' ') + ' (' + ((cfg.node && cfg.node.timezone) || 'node timezone') + ')';
  const n = parseFloat(ev[1]);
  const unit = [[86400, 'day'], [3600, 'hour'], [60, 'minute'], [1, 'second']].find(([u]) => n >= u && n % u === 0) || [1, 'second'];
  const k = n / unit[0];
  return 'Every ' + (k === 1 ? unit[1] : k.toLocaleString() + ' ' + unit[1] + 's');
}

function tabAnnounce() {
  const list = h('div');
  const add = () => {
    let n = 1; while (cfg.announcements.some((x) => x.id === 'ann' + n)) n++;
    cfg.announcements.push({ id: 'ann' + n, enabled: true, channel: channelNames()[0] || '#bot', region: '', schedule: 'every 3600', text: '' });
    changed(); render();
    const last = list.lastElementChild, ta = last && last.querySelector('textarea');
    if (last) last.scrollIntoView({ block: 'nearest' });
    if (ta) ta.focus();
  };
  const addBtn = () => h('button', { type: 'button', class: 'primary', text: 'Add announcement', onclick: add });

  function annCard(a, i) {
    const [cnt, updCnt] = byteCounter(() => a.text);
    const ta = textarea(a, 'text', { rows: 2, onchange: updCnt });
    ta.id = 'an' + (++uid);
    const title = h('h2', { class: 'mono' });
    const when = h('span', { class: 'ann-when' });
    const sw = switchIn('', a, 'enabled', { onchange: () => upd() });
    const swIn = sw.querySelector('input');
    const c = h('section', { class: 'card stack ann' });
    function upd() {
      title.textContent = a.id || '(no ID)';
      const t = scheduleText(a.schedule);
      when.textContent = t;
      when.classList.toggle('bad', !validSchedule(a.schedule));
      swIn.setAttribute('aria-label', 'Post ' + (a.id || 'this announcement') + ' on schedule');
      c.classList.toggle('off', !a.enabled);
    }
    const now = h('button', { type: 'button', class: 'sm', text: 'Post now' });
    now.addEventListener('click', async () => {
      const r = await busyWhile(now, runAction('announce_now', { id: a.id }));
      if (!r) return;
      const res = r.result;
      if (!res) toast('No answer from the bot after 10 seconds. It may not be running.', true);
      else if (res.ok === false) toast(res.error ? 'Not posted: ' + res.error + '.' : 'Not queued.', true);
      else if (res.queued) toast('Queued on ' + (a.channel || 'its channel') + '.');
      else toast('Not queued.', true);
    });
    c.append(
      h('div', { class: 'ann-head' }, sw, h('div', { class: 'ann-title' }, title, when)),
      h('div', { class: 'grid three ann-fields' },
        field('Channel', textIn(a, 'channel', { mono: true, list: 'dl-ch', ph: '#bot' })),
        field('Region', textIn(a, 'region', { mono: true, list: 'dl-rg', ph: 'default scope' }), 'Empty = companion default, * = unscoped.'),
        field('Schedule', textIn(a, 'schedule', { mono: true, ph: '0 8 * * *  or  every 3600', onchange: upd }), 'Cron (5 fields, node timezone) or every <seconds>.')),
      h('div', { class: 'field' }, h('label', { class: 'lbl', for: ta.id, text: 'Text' }), ta,
        h('small', {}, cnt, ' · Template values such as {date} and {forecast 76131} work here.')),
      explain('More options', h('div', { class: 'grid two' }, field('ID', textIn(a, 'id', { mono: true, onchange: upd }), 'Unique name for this announcement.'))),
      h('div', { class: 'row' }, now,
        h('button', { type: 'button', class: 'sm', text: 'Duplicate', onclick: () => { const d = clone(a); d.id += '-copy'; cfg.announcements.splice(i + 1, 0, d); changed(); render(); } }),
        h('span', { class: 'grow' }),
        h('button', { type: 'button', class: 'sm danger', text: 'Delete', onclick: () => { cfg.announcements.splice(i, 1); changed(); render(); toast('Deleted announcement ' + a.id + '.', false, { action: 'Undo', onaction: () => { cfg.announcements.splice(i, 0, a); changed(); render(); } }); } })));
    upd();
    return c;
  }

  function render() {
    list.replaceChildren(...(cfg.announcements.length ? cfg.announcements.map(annCard)
      : [emptyState('No announcements yet', 'An announcement is a message the bot posts by itself on a schedule, like a daily forecast on #bot at 8:00 or a net reminder every hour.', addBtn())]));
  }
  render();
  return { el: h('div', { class: 'replies' }, list, datalist('dl-ch', channelNames()), datalist('dl-rg', ['*', ...regionNames()])), actions: [addBtn()] };
}
