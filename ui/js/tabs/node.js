'use strict';
/* The bot as a node: its name, where it is, its companion, updates, and its radio link. */
function tabNode() {
  const node = cfg.node;
  const pos = mapLink(node.latitude, node.longitude, 'Show on a map');
  const compBox = h('div'), updBox = h('div'); // kept across refreshes; repainted only when their data changes
  const refresh = () => { companionCard(compBox); updCard(updBox); };
  if (!ident.list && !ident.error) loadIdentities().then(refresh);
  refresh();
  const manual = explain('Connection settings for a companion you set up by hand',
    h('p', { text: 'Connect sets these for you. Change them only for a companion you set up yourself.' }),
    h('div', { class: 'grid' },
      field('Companion host', textIn(cfg.companion, 'host', { mono: true })),
      field('Companion port', numIn(cfg.companion, 'port', { min: 1, max: 65535, step: 1 })),
      field('Path hash bytes', unitIn(node, 'path_hash_bytes', 'bytes', { min: 1, max: 3, step: 1 }), 'Bytes per hop hash (1 to 3). Must match the mesh.'),
      field('Preamble', unitIn(node, 'preamble_symbols', 'symbols', { min: 4, max: 64, step: 1 }), 'Only for the airtime estimate on the Usage page. Most MeshCore radios use 16.')));
  // open when one of these needs fixing, so the problem is not hidden
  if (isDirty() && validate().some((e) => /^(Companion port|path_hash_bytes|Preamble)/.test(e))) manual.open = true;
  return { el: h('div', {},
    card('This node', {},
      h('div', { class: 'grid' },
        field('Node name', textIn(node, 'name'), 'Renames the radio when the bot connects. Empty keeps its current name.'),
        field('Timezone (IANA)', textIn(node, 'timezone', { mono: true, ph: 'America/Chicago' }), 'For {time}, {date} and announcement schedules.'),
        field('Units for distances', sel(node, 'units', [['imperial', 'Imperial'], ['metric', 'Metric']])))),
    card('Position', { actions: pos || null, desc: 'Used for !path distances. Empty uses the position the companion advertises, if any.' },
      h('div', { class: 'grid' },
        field('Latitude', numIn(node, 'latitude', { nullable: true, min: -90, max: 90, ph: 'e.g. 32.9' })),
        field('Longitude', numIn(node, 'longitude', { nullable: true, min: -180, max: 180, ph: 'e.g. -97.3' })))),
    compBox,
    updBox,
    card(null, { cls: 'node-manual' }, manual)),
  refresh };
}
