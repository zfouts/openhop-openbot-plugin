'use strict';
/* Every node the bot knows, searched and sorted by the bot (store.search_nodes),
 * a page at a time. */
const NODES = { q: '', type: '', sort: 'last', desc: true, offset: 0, data: null, loading: false, err: '' };
const NODE_COLS = [['name', 'Name'], ['type', 'Type'], ['last', 'Last heard'], ['first', 'First heard'],
  ['hops', 'Hops', 'num'], ['snr', 'SNR', 'num'], ['adverts', 'Adverts', 'num'], [null, 'Position']];
const nodeTime = (t) => (t ? new Date(t * 1000).toLocaleString() : '');
function tabNodes() {
  const body = h('div', { class: 'stack' });
  const q = h('input', { type: 'search', placeholder: 'Name, or the start of a key', 'aria-label': 'Search nodes', autocomplete: 'off' });
  q.value = NODES.q;
  const typeSel = h('select', { 'aria-label': 'Node type' });
  const summary = h('span', { class: 'muted small nodes-sum' });
  const topPager = h('div', { class: 'row nodes-pager' });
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
  const search = () => { clearTimeout(timer); NODES.q = q.value.trim(); NODES.offset = 0; load(); };
  q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 500); });
  q.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') search(); });
  typeSel.addEventListener('change', () => { NODES.type = typeSel.value; NODES.offset = 0; load(); });
  const sortBy = (key) => () => {
    if (NODES.sort === key) NODES.desc = !NODES.desc;
    else { NODES.sort = key; NODES.desc = key === 'last' || key === 'adverts'; }
    NODES.offset = 0; load();
  };
  const pagerBtns = (d, to) => [
    h('button', { type: 'button', text: 'Previous', disabled: NODES.loading || d.offset === 0, onclick: () => { NODES.offset = Math.max(0, d.offset - d.limit); load(); } }),
    h('button', { type: 'button', text: 'Next', disabled: NODES.loading || to >= d.total, onclick: () => { NODES.offset = d.offset + d.limit; load(); } })];
  const nodeRow = (n) => {
    const key = String(n.pubkey || '');
    const map = mapLink(n.latitude, n.longitude, 'Map');
    const snr = n.snr == null ? h('span', { class: 'muted', text: '-' }) : h('span', { text: n.snr + ' dB' });
    return h('tr', {},
      h('td', { class: 'n-name', title: key }, h('b', { text: n.name || '(unnamed)' }), h('span', { class: 'mono muted small', text: key.slice(0, 8) })),
      h('td', { class: 'n-type' }, n.type ? pill(n.type) : ''),
      h('td', { class: 'n-last', 'data-l': 'Heard', title: nodeTime(n.last_heard), text: n.last_heard ? ago(n.last_heard) : '' }),
      h('td', { class: 'n-first', title: nodeTime(n.first_heard), text: n.first_heard ? ago(n.first_heard) : '' }),
      h('td', { class: 'num n-hops', 'data-l': 'Hops', text: n.hops ?? '' }),
      h('td', { class: 'num n-snr', 'data-l': 'SNR' }, snr),
      h('td', { class: 'num n-adv', text: n.adverts ?? '' }),
      h('td', { class: 'n-map' }, map));
  };
  const paint = () => {
    const d = NODES.data;
    const types = (d && d.types) || {};
    const all = Object.values(types).reduce((a, b) => a + b, 0);
    typeSel.replaceChildren(h('option', { value: '', text: 'All types' + (d ? ' (' + all + ')' : '') }),
      ...Object.keys(types).sort().map((t) => h('option', { value: t, text: t + ' (' + types[t] + ')' })));
    typeSel.value = NODES.type;
    const rows = (d && d.nodes) || [];
    const from = d ? d.offset + 1 : 0, to = d ? d.offset + rows.length : 0;
    const paged = d && d.total > d.limit;
    summary.textContent = NODES.loading ? 'Searching…' : d && d.total ? 'Showing ' + from + '–' + to + ' of ' + d.total.toLocaleString() : '';
    topPager.replaceChildren(...(paged ? pagerBtns(d, to) : []));
    const head = h('tr', {}, NODE_COLS.map(([key, label, cls]) => {
      const on = key && NODES.sort === key;
      return h('th', { class: cls || '', 'aria-sort': on ? (NODES.desc ? 'descending' : 'ascending') : null },
        key ? h('button', { type: 'button', class: 'th-sort' + (on ? ' on' : ''), onclick: sortBy(key), text: label + (on ? (NODES.desc ? ' ▼' : ' ▲') : '') }) : label);
    }));
    const filtered = NODES.q || NODES.type;
    let main;
    if (rows.length) main = h('div', { class: 'card nodes-card' }, h('div', { class: 'tablewrap nodes-wrap' + (NODES.loading ? ' busy' : '') },
      h('table', { class: 'nodes-table' }, h('thead', {}, head), h('tbody', {}, rows.map(nodeRow)))));
    else if (d && !NODES.loading) main = filtered
      ? emptyState('No nodes match', 'Nothing heard matches that search. Check the spelling, or try the first few characters of a key.',
        h('button', { type: 'button', text: 'Clear search', onclick: () => { q.value = ''; NODES.q = ''; NODES.type = ''; NODES.offset = 0; load(); } }))
      : emptyState('No nodes heard yet', 'They appear here as the radio hears adverts and messages.');
    else main = NODES.loading ? h('p', { class: 'muted', role: 'status', text: 'Loading nodes…' }) : null;
    body.replaceChildren(...[
      NODES.err ? h('div', { class: 'card usage-msg bad row', role: 'alert' }, h('span', { class: 'grow', text: NODES.err }), h('button', { type: 'button', class: 'sm', text: 'Retry', onclick: load })) : null,
      main,
      paged && rows.length ? h('div', { class: 'row end nodes-pager' }, ...pagerBtns(d, to)) : null].filter(Boolean));
  };
  paint();
  load();
  const r = (rt && rt.roster) || {};
  const known = (r.nodes ?? 0).toLocaleString() + ' nodes, ' + (r.repeaters ?? 0).toLocaleString() + ' repeaters';
  return { wide: true, el: h('div', { class: 'stack' },
    h('div', { class: 'card stack' },
      h('div', { class: 'row nodes-tools' }, h('div', { class: 'grow nodes-search' }, q), typeSel, h('button', { type: 'button', text: 'Refresh', onclick: load })),
      h('div', { class: 'row nodes-meta' }, h('span', { class: 'muted small', text: known }), h('span', { class: 'muted small', text: '·', 'aria-hidden': 'true' }), summary, h('span', { class: 'grow' }), topPager)),
    body) };
}
