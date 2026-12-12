'use strict';
// ---------------------------------------------------------------- tab: usage
const USAGE_PRESETS = [['24h', '24 h'], ['7d', '7 d'], ['30d', '30 d'], ['90d', '90 d'], ['1y', '1 y']];
const USAGE = { range: '24h', from: '', to: '', key: '', data: null, err: '', loading: false, formErr: '', render: null, view: 'requests' };
const USAGE_VIEWS = [['requests', 'Requests'], ['sent', 'What the bot sent'], ['traffic', 'Channel traffic']];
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
  return card(o.title || 'Requests per ' + d.bucket, { level: 'h3' }, legend, box);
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
  const radio = rt && rt.status && rt.status.radio;
  const how = radio ? 'Estimated from each message\'s size and the companion\'s radio (' + radioLabel(radio) + ', preamble ' + radio.preamble + ').'
    : 'Airtime is estimated once the companion has reported its radio settings.';
  const busy = a.busiest_hour;
  const head = card(null, {}, h('p', { class: 'hint', text: how + ' This is the bot\'s own transmission only: each repeater that forwards a flood sends it again.' + (t.unestimated ? ' ' + t.unestimated + ' sent before the radio settings were known have no estimate.' : '') }),
    h('div', { class: 'stats' }, stat(t.sent ?? 0, 'messages sent'), stat(secs(t.airtime_ms), 'on air'), stat(pct(t.share_pct), 'of the time'),
      stat(busy ? secs(busy.airtime_ms) : '-', busy ? 'busiest hour (' + busy.label + ', ' + pct(busy.share_pct) + ')' : 'busiest hour'),
      stat((t.failed || 0) + (t.dropped || 0), 'not sent')));
  if (!t.sent && !t.failed && !t.dropped) return [head, emptyState('Nothing sent in this window', 'Try a longer range.')];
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
  const head = card(null, {}, h('p', { class: 'lead', text: 'Every channel message the radio heard, by whether it carried a region.' }),
    explain('How to read this', '"No region" is a plain flood, which every repeater forwards across the whole mesh. "Could not tell" means the packet could not be matched to the message; it is left out of the share.'),
    h('div', { class: 'stats' }, stat(tot.messages ?? 0, 'messages'), stat(pct(tot.unscoped_pct), 'with no region'), stat(tot.nudges ?? 0, 'unscoped replies sent')));
  if (!tot.messages) return [head, emptyState('No channel messages heard in this window', 'Try a longer range.')];
  return [head,
    usageChart({ series: t.series, bucket: t.bucket, label: d.label }, host, { ...TRAFFIC_CHART, title: 'Channel messages per ' + t.bucket }),
    h('div', { class: 'grid wide' },
      usageTable('Channels', [['Channel'], ['Messages', true], ['No region', true], ['In a region', true], ['Could not tell', true], ['No-region share', true], ['Replies sent', true]],
        (t.channels || []).map((c) => [c.name, c.messages, c.unscoped, c.scoped, c.unknown, pct(c.unscoped_pct), c.nudges]), 'No channels.'),
      usageTable('Messages in a region', [['Region'], ['Messages', true]], (t.regions || []).map((r) => [r.name, r.requests]), 'No messages carried a region.'))];
}
function usageTable(title, cols, rows, empty) {
  return card(title, { level: 'h3' },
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
  const views = h('div', { class: 'seg-btns usage-views', role: 'group', 'aria-label': 'What to show' });
  const drawViews = () => views.replaceChildren(...USAGE_VIEWS.map(([id, label]) => h('button', { type: 'button', text: label, 'aria-pressed': String(USAGE.view === id),
    onclick: () => { USAGE.view = id; drawViews(); render(); } })));
  const requestsView = (d) => {
    const t = d.totals || {};
    const head = card(null, {}, h('div', { class: 'stats' }, stat(t.requests ?? 0, 'requests'), stat(t.answered ?? 0, 'answered'), stat(t.skipped ?? 0, 'skipped')));
    if (!t.requests) return [head, emptyState('No commands in this window', 'Try a longer range.')];
    return [head, usageChart(d, out),
      h('div', { class: 'grid wide' },
        usageTable('Commands', [['Command'], ['Answered', true], ['Skipped', true]], (d.commands || []).map((c) => [c.trigger || c.id, c.answered, c.skipped]), 'No commands.'),
        usageTable('Skipped by reason', [['Reason'], ['Count', true]], (d.skipped || []).map((s) => [s.reason, s.count]), 'Nothing was skipped.'),
        usageTable('Top requesters', [['Name'], ['Requests', true]], (d.requesters || []).map((x) => [x.name, x.requests]), 'No requesters.'),
        usageTable('Channels', [['Channel'], ['Requests', true]], (d.channels || []).map((x) => [x.name, x.requests]), 'No channels.'),
        usageTable('Regions', [['Region'], ['Requests', true]], (d.regions || []).map((x) => [x.name, x.requests]), 'No regions.'))];
  };
  const render = () => {
    const d = USAGE.data, kids = [];
    if (USAGE.err) kids.push(h('div', { class: 'card usage-msg bad row', role: 'alert' }, h('span', { class: 'grow' }, h('b', { text: 'Could not load usage. ' }), USAGE.err),
      h('button', { type: 'button', class: 'sm', text: 'Retry', onclick: () => usageLoad(true) })));
    if (d) {
      const body = [h('div', { class: 'row usage-head' }, h('b', { class: 'grow', text: (d.label || 'Usage') + (d.tz ? ' · ' + d.tz : '') }))];
      const other = USAGE.view === 'sent' ? usageAirtime(d, out) : USAGE.view === 'traffic' ? usageTraffic(d, out) : null;
      if (other) body.push(...(other.length ? other : [emptyState(USAGE.view === 'sent' ? 'No sending data' : 'No traffic data', 'The bot has not reported this yet.')]));
      else body.push(...requestsView(d));
      kids.push(h('div', { class: 'usage-data stack' + (USAGE.loading ? ' dim' : ''), 'aria-busy': String(USAGE.loading) }, body));
    }
    if (USAGE.loading) kids.unshift(h('p', { class: 'muted usage-loading', role: 'status', text: d ? 'Updating...' : 'Loading usage...' }));
    out.replaceChildren(...kids);
  };
  USAGE.render = render;
  drawPresets(); drawViews(); render(); usageLoad();
  return { wide: true, el: h('div', { class: 'stack' },
    h('div', { class: 'card usage-bar stack' }, h('div', { class: 'row' }, presets,
      h('div', { class: 'usage-custom' },
        h('label', { class: 'date' }, h('span', { class: 'muted small', text: 'From' }), fromIn),
        h('label', { class: 'date' }, h('span', { class: 'muted small', text: 'To' }), toIn), apply)), formErr),
    views, out) };
}
