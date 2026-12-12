'use strict';
// ---------------------------------------------------------------- tab: send
const sendState = { channel: '', region: '', text: '' };
function tabSend() {
  const S = sendState;
  const prot = (n) => (cfg.scope.protected_channels || []).some((p) => chanNorm(p) === chanNorm(n));
  const sentList = h('div');
  function refresh() {
    const mine = ((rt && rt.activity) || []).filter((e) => e.kind === 'tx' && e.detail === 'manual send').slice(-5).reverse();
    paint(sentList, JSON.stringify([Math.floor(Date.now() / 60000), mine.map((e) => [e.ts, e.channel, e.text])]), () => {
      sentList.replaceChildren(mine.length
        ? h('ul', { class: 'plain sent' }, mine.map((e) => h('li', {},
          h('span', { class: 'sent-meta' }, h('b', { class: 'mono', text: e.channel || '' }), h('span', { class: 'muted', text: ago(e.ts) })),
          h('span', { class: 'sent-text', text: e.text || '' }))))
        : emptyState('Nothing sent yet', 'Nothing sent from this page since the bot started.'));
    });
  }
  const sentCard = card('Sent from here', { desc: 'The last five messages sent from this page.' }, sentList);

  // Anything the bot can resolve: configured slots, joined channels, what the radio reports, Public, or a slot number.
  const OTHER = '\u0000other';
  const known = [...new Set([...channelNames(), ...(cfg.join || []), ...((rt && rt.channels) || []).map((c) => c.name).filter(Boolean), 'Public'])];
  const chanLabel = (n) => n + (prot(n) ? ' (protected: the bot never answers here)' : '');
  const ch = h('select', { 'aria-label': 'Channel' }, known.map((v) => h('option', { value: v, text: chanLabel(v) })), h('option', { value: OTHER, text: 'Another channel or slot number…' }));
  const chOther = h('input', { class: 'mono', placeholder: '#name or slot number', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Channel name or slot number' });
  const chWrap = h('div', { class: 'stack tight' }, ch, chOther);
  if (!S.channel) S.channel = known.find((n) => !prot(n)) || known[0];
  const chSync = () => { const other = ch.value === OTHER; chOther.hidden = !other; S.channel = other ? chOther.value : ch.value; };
  if (known.includes(S.channel)) ch.value = S.channel; else { ch.value = OTHER; chOther.value = S.channel; }
  ch.addEventListener('change', () => { chSync(); if (ch.value === OTHER) chOther.focus(); });
  chOther.addEventListener('input', chSync);
  chSync();

  const rgOpts = [['', 'Radio default'], ['*', 'No region (floods the whole mesh)'], ...regionNames().map((r) => [r, r]), [OTHER, 'Another region…']];
  const rg = h('select', { 'aria-label': 'Region' }, rgOpts.map(([v, l]) => h('option', { value: v, text: l })));
  const rgOther = h('input', { class: 'mono', placeholder: '#region', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Region name' });
  const rgWrap = h('div', { class: 'stack tight' }, rg, rgOther);
  const rgSync = () => { const other = rg.value === OTHER; rgOther.hidden = !other; S.region = other ? rgOther.value : rg.value; };
  if (rgOpts.some(([v]) => v === S.region)) rg.value = S.region; else { rg.value = OTHER; rgOther.value = S.region; }
  rg.addEventListener('change', () => { rgSync(); if (rg.value === OTHER) rgOther.focus(); });
  rgOther.addEventListener('input', rgSync);
  rgSync();

  const [cnt, upd] = byteCounter(() => S.text);
  const ta = h('textarea', { rows: 3, id: 'send-text', placeholder: 'What should the bot say?' }); ta.value = S.text;
  ta.addEventListener('input', () => { S.text = ta.value; upd(); });
  const res = h('p', { class: 'send-res', 'aria-live': 'polite' });
  const say = (msg, bad) => { res.textContent = msg; res.className = 'send-res ' + (bad ? 'bad' : 'ok'); };
  const btn = h('button', { type: 'button', class: 'primary', text: 'Send message', onclick: async () => {
    if (!S.channel.trim()) { say('Pick a channel first.', true); chOther.focus(); return; }
    if (!S.text.trim()) { say('Type a message first.', true); ta.focus(); return; }
    if (bytes(S.text) > MAX_BYTES && !(await confirmDialog({ title: 'Send a cut-off message?', body: 'The text is over ' + MAX_BYTES + ' bytes, so the end will be cut off on air.', confirm: 'Send anyway' }))) return;
    res.textContent = '';
    const channel = S.channel.trim();
    const r = await busyWhile(btn, runAction('send', { channel, text: S.text, region: S.region.trim() }));
    if (!r) return;
    if (!r.result) say('No answer from the bot after 10 seconds. It may not be running.', true);
    else if (r.result.ok === false) say('Not sent: ' + (r.result.error || 'unknown error') + '.', true);
    else if (r.result.queued) { say('Queued for ' + channel + '.'); S.text = ''; ta.value = ''; upd(); }
    else say('Not queued.', true);
  } });

  const form = card('Message', { desc: 'Transmits once from this node, subject to the TX rate limits in Advanced.' },
    h('div', { class: 'grid two' }, h('div', { class: 'field' }, h('span', { class: 'lbl', text: 'Channel' }), chWrap), h('div', { class: 'field' }, h('span', { class: 'lbl', text: 'Region' }), rgWrap, h('small', { text: 'Radio default uses the companion\'s own region setting.' }))),
    h('div', { class: 'field' }, h('label', { class: 'lbl', for: 'send-text', text: 'Text' }), ta, h('small', {}, cnt)),
    h('div', { class: 'row' }, btn, res));
  refresh();
  return { el: h('div', { class: 'replies' }, form, sentCard), refresh };
}
