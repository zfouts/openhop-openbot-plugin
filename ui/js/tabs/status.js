'use strict';
// ---------------------------------------------------------------- tab: status (Overview)
const COUNTER_LABELS = { rx_messages: 'Messages heard', commands: 'Commands received', replies: 'Replies sent', skipped: 'Skipped',
  tx_sent: 'Transmissions', tx_dropped: 'Dropped', tx_queue: 'Waiting to send', rx_frames: 'Packets heard' };
const REGION_NAMES = { '*': 'no region', '?': 'unknown region', direct: 'direct' };
const KIND_WORDS = { rx: 'heard', reply: 'replied', skip: 'skipped', nudge: 'nudged', ban: 'banned', notify: 'notified',
  announce: 'announced', alert: 'alert', tx: 'sent', error: 'error' };

/* A duration, without the seconds once it is past a minute. */
function upFor(s) { const t = dur(s); return s >= 60 ? t.replace(/ \d+s$/, '') : t; }
const fmtNum = (v) => (typeof v === 'number' ? v.toLocaleString() : String(v ?? '-'));

/* The bot's state in the sidebar's words: [text, kind]. */
function botState() {
  if (rtState === 'error') return ['Can\'t reach the repeater', 'bad'];
  if (rtState === 'empty') return ['Bot is not running', 'warn'];
  if (rtState !== 'ok') return ['Loading…', ''];
  if (stale()) return ['Bot stopped reporting', 'warn'];
  if (cfg.active === false) return ['Turned off: listening only', 'warn'];
  if ((rt.status || {}).companion === 'connected') return ['Online and answering', 'ok'];
  return ['Connecting to the radio…', 'warn'];
}

function tabStatus() {
  const probBox = h('div'), heroBox = h('div'), statsBox = h('div'), airBox = h('div'), actBox = h('div'), whereBox = h('div'), svcBox = h('div');
  // text that changes every poll lives outside the painted parts, so nothing is rebuilt for it
  const heroLive = h('p', { class: 'hero-meta' });
  const since = h('p', { class: 'lead' });
  const linkBtn = (text, tab) => h('button', { type: 'button', class: 'link', text, onclick: () => go(tab) });

  const refresh = () => {
    const s = (rt && rt.status) || {};

    // config problems
    const probs = Array.isArray(s.config_problems) ? s.config_problems : [];
    paint(probBox, JSON.stringify(probs), () => probBox.replaceChildren(...(probs.length ? [card('The bot skipped ' + plural(probs.length, 'setting') + ' it could not use',
      { cls: 'ov-problems', desc: 'It runs with the rest of the configuration. Fix these and save to use them.' },
      h('ul', { class: 'ov-problem-list' }, probs.map((p) => h('li', { text: String(p) }))))] : [])));

    // hero: the state, and the one control
    const [stText, stKind] = botState();
    const cs = compState();
    const radio = s.radio ? radioLabel(s.radio) : null;
    paint(heroBox, JSON.stringify([stText, stKind, cs, ident.busy, ident.error, cfg.active, s.node_name, radio, cfg.companion.host, cfg.companion.port]), () => {
      const dot = h('span', { class: 'hero-dot ' + stKind, 'aria-hidden': 'true' });
      const onAir = s.node_name || radio ? h('p', { class: 'hero-meta' },
        s.node_name ? ['On air as ', h('b', { text: s.node_name })] : null, s.node_name && radio ? ' · ' : null, radio) : null;
      let main, side;
      if (cs === 'none') {
        main = [h('p', { class: 'hero-kicker' }, dot, stText), h('h2', { class: 'hero-state', text: 'Connect the bot to this repeater' }), h('p', { class: 'hero-text' }, compNoneText())];
        side = connectButton(refresh);
      } else {
        main = [h('h2', { class: 'hero-state' }, dot, stText), onAir, heroLive];
        const toggleHint = h('span', { class: 'hint', text: cfg.active === false ? 'Lets the bot answer and send again.' : 'Stops everything going out. It keeps listening.' });
        // On/off is the bot's own setting, so it works whichever host runs the companion.
        if (cs === 'ours') side = [toggleButton(refresh), toggleHint];
        else if (cs === 'remote') side = [toggleButton(refresh), toggleHint, h('p', { class: 'hint', text: compRemoteText() })];
        else if (cs === 'error') side = [h('p', { class: 'hint', text: compErrorText() }), identRetryButton(refresh)];
        else side = h('p', { class: 'muted', text: 'Checking openHop…' });
      }
      heroBox.replaceChildren(h('section', { class: 'card hero', 'aria-label': 'Bot status' }, h('div', { class: 'hero-main' }, main), h('div', { class: 'hero-side' }, side)));
    });
    const now = Date.now() / 1000;
    heroLive.textContent = [rt && rt.started_at ? 'Up ' + upFor(now - rt.started_at) : null, rt && rt.timestamp ? 'updated ' + ago(rt.timestamp) : null].filter(Boolean).join(' · ');
    since.textContent = rt && rt.started_at ? 'Since the bot started ' + upFor(now - rt.started_at) + ' ago.' : 'Since the bot started.';

    // counters
    const c = (rt && rt.counters) || {};
    const keys = [...Object.keys(COUNTER_LABELS).filter((k) => k in c), ...Object.keys(c).filter((k) => !(k in COUNTER_LABELS))];
    paint(statsBox, JSON.stringify(c), () => statsBox.replaceChildren(card('Traffic', {},
      since,
      keys.length
        ? h('div', { class: 'stats ov-traffic' }, keys.map((k) => stat(fmtNum(c[k]), COUNTER_LABELS[k] || k.replace(/_/g, ' '), k === 'tx_dropped' && Number(c[k]) > 0 ? 'warn' : '')))
        : emptyState('No numbers yet', 'Messages, replies and transmissions are counted here once the bot is running.'))));

    // airtime
    const tx = rt && rt.tx;
    paint(airBox, JSON.stringify(tx || null), () => {
      const change = linkBtn('Change the budget', 'advanced');
      if (!tx) { airBox.replaceChildren(card('Airtime this hour', { actions: change }, h('p', { class: 'muted', text: 'No airtime figures yet. The bot reports them once it is running.' }))); return; }
      const used = Number(tx.airtime_hour_s) || 0, budget = Number(tx.budget_s) || 0;
      const frac = budget ? used / budget : 0;
      const n1 = (v) => String(Math.round(v * 10) / 10);
      airBox.replaceChildren(card('Airtime this hour', { actions: change },
        h('div', { class: 'stack tight' },
          h('p', { class: 'ov-air' }, h('b', { text: n1(used) + ' s' }), budget ? ' of ' + n1(budget) + ' s used (' + Math.round(frac * 100) + '%)' : ' used. No hourly budget is set.'),
          budget ? meter(frac, frac >= 1 ? 'bad' : frac >= 0.75 ? 'warn' : '') : null,
          frac >= 1 ? h('p', { class: 'small bad', text: 'The budget is used up: anything that would go over it is dropped.' }) : null),
        h('div', { class: 'stack tight' }, h('h3', { text: 'Since the bot started' }),
          h('div', { class: 'stats ov-mini' },
            stat(fmtNum(tx.yielded || 0), 'replies left to another bot'),
            stat(fmtNum(tx.capped || 0), 'dropped at the cap', Number(tx.capped) > 0 ? 'warn' : ''),
            stat(fmtNum(tx.quiet_waits || 0), 'waited for quiet air')))));
    });

    // latest activity
    const ev = ((rt && rt.activity) || []).slice(-6).reverse();
    paint(actBox, JSON.stringify(ev), () => actBox.replaceChildren(card('Latest activity', { actions: linkBtn('See all activity', 'activity') },
      ev.length
        ? h('ul', { class: 'ov-events' }, ev.map((e) => {
          const kind = KIND_WORDS[e.kind] || String(e.kind || '');
          const where = [e.channel, e.region && e.region !== '*' ? e.region : null].filter(Boolean).join(' ');
          const who = [e.sender, where ? (e.sender ? 'in ' : '') + where : null].filter(Boolean).join(' ');
          const text = e.text || e.detail || '';
          return h('li', { class: 'ov-ev', title: [clock(e.ts), kind, who, text, e.text && e.detail ? '(' + e.detail + ')' : null].filter(Boolean).join('  ') },
            h('span', { class: 'ov-time', text: clock(e.ts) }), h('span', { class: 'ov-kind k-' + e.kind, text: kind }),
            h('span', { class: 'ov-line' }, who ? h('span', { class: 'ov-who', text: who + ': ' }) : null, text));
        }))
        : emptyState('Nothing yet', 'Messages the bot hears and the replies it sends show up here as they happen.'))));

    // where requests come from, and the channels on the radio
    const seen = (rt && rt.regions_seen) || {};
    const chans = (rt && rt.channels) || [];
    paint(whereBox, JSON.stringify([seen, chans]), () => {
      const rows = Object.entries(seen).sort((a, b) => b[1] - a[1]);
      const max = Math.max(1, ...rows.map(([, v]) => Number(v) || 0));
      whereBox.replaceChildren(card('Where requests come from', {},
        rows.length
          ? h('div', { class: 'ov-regions' }, rows.map(([k, v]) => {
            const name = REGION_NAMES[k] || k;
            return h('div', { class: 'bar' }, h('span', { class: 'ov-region', title: name, text: name }),
              h('i', { style: 'width:' + Math.round(((Number(v) || 0) / max) * 100) + '%', 'aria-hidden': 'true' }), h('span', { text: fmtNum(v) }));
          }))
          : emptyState('No requests yet', 'Each command the bot answers is counted here by the region it came from.'),
        h('div', { class: 'stack tight' },
          h('div', { class: 'card-head' }, h('h3', { text: 'Channels on the radio' }), linkBtn('Manage channels', 'channels')),
          chans.length
            ? h('div', { class: 'row ov-chans' }, chans.map((ch) => pill(ch.ok ? ch.name : ch.name + ': not set on the radio', ch.ok ? 'ok' : 'bad')))
            : h('p', { class: 'muted', text: 'The bot lists its channel slots once it is connected to the radio.' }))));
    });

    // services
    const cso = cfg.corescope;
    const [uText, uKind] = updSummary();
    const latest = upd.info && upd.info.latestVersion;
    paint(svcBox, JSON.stringify([cso.enabled, cso.base_url, cso.shortener, cso.shortener_url, cso.regions, hasMpath(), uText, runningVersion(), latest]), () => {
      const csSum = cso.enabled
        ? [cso.base_url || 'No base URL set', 'links via ' + shortenerLabel(cso), hasMpath() ? '!mpath on' : null, cso.regions !== false ? 'region list on' : 'region list off'].filter(Boolean).join(' · ')
        : '!path replies with hop hashes only; !mpath is silent; no CoreScope region list.';
      const ver = runningVersion();
      svcBox.replaceChildren(h('div', { class: 'grid two ov-pair' },
        card('CoreScope', { actions: pill(cso.enabled ? 'On' : 'Off', cso.enabled ? 'ok' : '') },
          h('p', { class: 'hint ov-sum', text: csSum }),
          h('div', { class: 'row' }, h('button', { type: 'button', class: 'sm', text: cso.enabled ? 'Change' : 'Set up', onclick: () => go('corescope') }))),
        card('Updates', { actions: pill(uText, uKind) },
          h('p', { class: 'hint ov-sum', text: (ver ? 'Running v' + ver : 'Running version unknown') + (updAvailable() ? '; v' + latest + ' is available.' : '.') }),
          h('div', { class: 'row' }, h('button', { type: 'button', class: 'sm', text: 'Details', onclick: () => go('node') })))));
    });
  };

  // actions: built once, they do not depend on live data
  const advert = (flood) => async (ev) => {
    const b = ev.currentTarget;
    if (flood && !(await confirmDialog({ title: 'Advertise to the whole mesh?', body: 'Every repeater forwards a flood advert, so it costs airtime everywhere. Use it sparingly.', confirm: 'Send advert' }))) return;
    const r = await busyWhile(b, runAction('advert', { flood }));
    if (!r) return;
    const res = r.result;
    if (!res) toast('Queued; the bot did not answer yet. Is it running?', true);
    else if (!res.ok) toast('Advert failed: ' + (res.error || 'unknown error'), true);
    else if (!res.sent) toast('The radio did not send the advert.', true);
    else toast(res.flood ? 'Advert sent to the whole mesh' : 'Advert sent to neighbours');
  };
  const clear = async (ev) => {
    const r = await busyWhile(ev.currentTarget, runAction('clear_cooldowns', {}));
    if (r) toast(r.result ? 'Cleared ' + (r.result.cleared ?? 0) + ' cooldowns' : 'Queued; no result yet', !r.result);
  };
  const actions = card('Actions', {}, h('div', {},
    setting('Advertise to neighbours', 'Tells radios in direct range that the bot is here. Use it after renaming the bot, or when a nearby node cannot see it.',
      h('button', { type: 'button', text: 'Send advert', 'aria-label': 'Advertise to neighbours', onclick: advert(false) }), { auto: true }),
    setting('Advertise to the whole mesh', 'Every repeater passes it on, so it costs airtime everywhere. Use it rarely, such as when the bot is new.',
      h('button', { type: 'button', text: 'Send flood advert', onclick: advert(true) }), { auto: true }),
    setting('Clear cooldowns', 'Lets every command answer again straight away. Use it while testing, when a command stays quiet because it just answered.',
      h('button', { type: 'button', text: 'Clear cooldowns', onclick: clear }), { auto: true })));

  if (!ident.list && !ident.error) loadIdentities().then(refresh);
  refresh();
  return { el: h('div', { class: 'ov' }, probBox, heroBox, statsBox, airBox, h('div', { class: 'grid two ov-pair' }, actBox, whereBox), svcBox, actions), refresh };
}
