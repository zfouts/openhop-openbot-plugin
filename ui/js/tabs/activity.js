'use strict';
// ---------------------------------------------------------------- tab: activity
const actFilter = new Set();
const ACT = { q: '', paused: false, frozen: null };
const ACT_KINDS = [['rx', 'Heard'], ['reply', 'Replied'], ['skip', 'Skipped'], ['nudge', 'Reminder (nudge)'], ['ban', 'Ban'],
  ['notify', 'Notification'], ['announce', 'Announcement'], ['alert', 'Alert'], ['tx', 'Sent (tx)'], ['error', 'Error']];
const ACT_LABEL = Object.fromEntries(ACT_KINDS);
function tabActivity() {
  const log = h('div', { class: 'act-log', role: 'log', 'aria-label': 'Activity log' });
  const q = h('input', { type: 'search', placeholder: 'Search channel, sender or text', 'aria-label': 'Search activity', autocomplete: 'off' });
  q.value = ACT.q;
  const kindBox = h('div', { class: 'act-kinds', role: 'group', 'aria-label': 'Show these kinds' });
  const pauseBtn = h('button', { type: 'button', class: 'act-pause', 'aria-pressed': 'false' });
  const count = h('span', { class: 'muted small', role: 'status' });
  const live = () => (rt && rt.activity) || [];
  const evKey = (e) => e.ts + '|' + e.kind + '|' + (e.sender || '') + '|' + (e.text || '');
  const drawKinds = () => {
    const all = !actFilter.size;
    kindBox.replaceChildren(
      h('button', { type: 'button', class: 'act-kind all', 'aria-pressed': String(all), text: 'All', onclick: () => { actFilter.clear(); drawKinds(); refresh(); } }),
      ...ACT_KINDS.map(([k, label]) => h('button', { type: 'button', class: 'act-kind', 'aria-pressed': String(actFilter.has(k)),
        onclick: () => { actFilter.has(k) ? actFilter.delete(k) : actFilter.add(k); drawKinds(); refresh(); } },
      h('i', { class: 'dot k-' + k, 'aria-hidden': 'true' }), label)));
  };
  const clearAll = () => { ACT.q = ''; q.value = ''; actFilter.clear(); drawKinds(); refresh(); };
  const drawPause = (fresh) => {
    pauseBtn.setAttribute('aria-pressed', String(ACT.paused));
    pauseBtn.textContent = ACT.paused ? (fresh ? 'Paused: ' + fresh + ' new' : 'Paused') + ' (resume)' : 'Pause';
  };
  pauseBtn.addEventListener('click', () => { ACT.paused = !ACT.paused; ACT.frozen = ACT.paused ? live().slice() : null; refresh(); });
  q.addEventListener('input', () => { ACT.q = q.value; refresh(); });
  let sig = null;
  const row = (e, paired) => {
    const where = [e.channel, e.region && e.region !== '*' ? e.region : null].filter(Boolean).join(' · ');
    return h('div', { class: 'ev' + (paired ? ' pair' : '') },
      h('span', { class: 'ev-time muted', title: new Date(e.ts * 1000).toLocaleString(), text: clock(e.ts) }),
      h('span', { class: 'ev-kind k-' + e.kind, text: ACT_LABEL[e.kind] || e.kind }),
      h('span', { class: 'ev-who' }, where ? h('span', { class: 'muted', text: where }) : null, e.sender ? h('b', { text: e.sender }) : null),
      h('span', { class: 'ev-msg' }, e.text || '', e.detail ? h('span', { class: 'muted ev-detail', text: (e.text ? ' ' : '') + e.detail }) : null));
  };
  const refresh = () => {
    const src = ACT.paused && ACT.frozen ? ACT.frozen : live();
    const fresh = ACT.paused && ACT.frozen ? (() => { const seen = new Set(ACT.frozen.map(evKey)); return live().filter((e) => !seen.has(evKey(e))).length; })() : 0;
    drawPause(fresh);
    const needle = ACT.q.trim().toLowerCase();
    // a reply straight after the request it answers: shown under that request, indented
    const pairOf = new Map();
    src.forEach((e, i) => { const p = src[i - 1]; if (e.kind === 'reply' && p && p.kind === 'rx' && (p.channel || '') === (e.channel || '')) pairOf.set(e, p); });
    const ev = src.filter((e) => (!actFilter.size || actFilter.has(e.kind))
      && (!needle || [e.channel, e.sender, e.text, e.detail].some((x) => x && String(x).toLowerCase().includes(needle)))).reverse();
    for (let i = 0; i + 1 < ev.length; i++) if (pairOf.get(ev[i]) === ev[i + 1]) { [ev[i], ev[i + 1]] = [ev[i + 1], ev[i]]; i++; }
    const s = [ev.length, ev[0] && evKey(ev[0]), ev[1] && evKey(ev[1]), src.length, needle, [...actFilter].join(), rtState].join('#');
    count.textContent = src.length ? 'Showing ' + ev.length + ' of ' + src.length : '';
    if (s === sig) return;
    sig = s;
    if (ev.length) log.replaceChildren(...ev.map((e) => row(e, pairOf.has(e))));
    else if (!src.length) log.replaceChildren(emptyState(rtState === 'ok' ? 'No activity yet' : 'No activity data',
      rtState === 'ok' ? 'Messages the bot hears and sends will appear here as they happen.' : 'The bot is not running or not answering. Start it and activity will appear here.'));
    else log.replaceChildren(emptyState('Nothing matches', 'No activity matches the search or the kinds you picked.',
      h('button', { type: 'button', text: 'Clear filters', onclick: clearAll })));
  };
  drawKinds(); refresh();
  return { wide: true, refresh, el: h('div', { class: 'stack' },
    h('div', { class: 'card stack act-tools' },
      h('div', { class: 'row' }, h('div', { class: 'grow act-search' }, q), pauseBtn, count),
      kindBox),
    h('div', { class: 'card' }, log)) };
}
