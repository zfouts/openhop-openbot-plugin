'use strict';
/* Licenses, attribution and what leaves the repeater (docs/ATTRIBUTION.md). */
function tabAbout() {
  const a = (href, text) => h('a', { href, target: '_blank', rel: 'noopener', text });
  const table = (cols, rows) => h('div', { class: 'tablewrap' }, h('table', {}, h('thead', {}, h('tr', {}, cols.map((c) => h('th', { text: c })))),
    h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c) => h('td', {}, c)))))));
  const p = (...kids) => h('p', {}, ...kids);
  return { el: h('div', {},
    card('OpenBot', {},
      p('Version ' + (runningVersion() || '?') + '. Free software under the ', a(REPO_URL + '/blob/main/LICENSE', 'MIT License'), '. Copyright (c) 2026 openhop-openbot-plugin contributors.'),
      p('Source, issues and releases: ', a(REPO_URL, 'github.com/' + REPO), '.'),
      h('p', { class: 'hint', text: 'The logo was generated with Google Gemini for this project.' })),
    card('Data and services', { desc: 'Where the weather and place data come from.' },
      p('Weather data by ', a('https://open-meteo.com/', 'Open-Meteo.com'), ', licensed under ', a('https://creativecommons.org/licenses/by/4.0/', 'CC BY 4.0'), '.'),
      p('Place search by ', a('https://nominatim.org/', 'Nominatim'), '. Data © ', a('https://www.openstreetmap.org/copyright', 'OpenStreetMap contributors'), ', available under the ',
        a('https://opendatacommons.org/licenses/odbl/', 'Open Database License'), '. Position links open ', a('https://www.openstreetmap.org/', 'OpenStreetMap'), '.'),
      table(['Service', 'Used for', 'Terms'], [
        ['Open-Meteo', '!wx forecasts', a('https://open-meteo.com/en/terms', 'Free for non-commercial use; CC BY 4.0')],
        ['Nominatim', 'Turning the place in !wx into a position', a('https://operations.osmfoundation.org/policies/nominatim/', 'Usage policy: one request a second, identified, cached (all kept)')],
        ['CoreScope (your server)', '!path map links, !mpath, region and channel lists', 'Its operator\'s terms'],
        ['v.gd, is.gd, TinyURL, da.gd or your own', 'Short map links (optional)', 'Their own terms; only the map link is sent'],
        ['GitHub', 'Update checks and automatic updates', a('https://docs.github.com/en/site-policy/github-terms/github-terms-of-service', 'GitHub terms')],
      ]),
      h('p', { class: 'hint', text: 'A !wx reply on air has no room for a credit line, so the attribution for its data is here and in the documentation. This page loads nothing from other sites: no web fonts, scripts or map tiles.' })),
    card('What leaves the repeater', { desc: 'Nothing is sent anywhere unless a feature that needs it is in use.' },
      p('No telemetry.'),
      table(['To', 'What is sent', 'When'], [
        ['Nominatim', 'The place typed after !wx, the default country, and the User-Agent (OpenBot version and repository, plus your contact if set)', 'A !wx for a place not looked up in 30 days'],
        ['Open-Meteo', 'The place\'s latitude and longitude, and the same User-Agent', 'A !wx not answered for that place in 10 minutes'],
        ['Your CoreScope server', 'Hop and packet hashes; requests for its region and channel lists', 'When CoreScope is on'],
        ['A link shortener', 'The CoreScope map link', 'When a shortener is chosen'],
        ['GitHub', 'A request for this repository\'s releases (User-Agent: openhop-openbot/version, never your contact); the release wheel', 'Update notices or automatic updates on'],
        ['The mesh, on #openbot', 'A signed status: version, uptime, on/off, airtime and budget, replies and drops in 24 h', 'When the bot is on #openbot'],
      ])),
    card('Software', { desc: 'Open-source packages OpenBot is built on.' },
      table(['Package', 'License', 'Notes'], [
        [a('https://pypi.org/project/openhop-core/', 'openhop-core'), 'MIT', 'MeshCore protocol, packets and crypto'],
        [a('https://github.com/pyca/pynacl', 'PyNaCl'), 'Apache-2.0', 'Ed25519 signatures; bundles libsodium (ISC)'],
        [a('https://github.com/python-cffi/cffi', 'cffi'), 'MIT-0', 'Used by PyNaCl'],
        [a('https://github.com/eliben/pycparser', 'pycparser'), 'BSD-3-Clause', 'Used by cffi'],
        [a('https://www.pycryptodome.org/', 'PyCryptodome'), 'BSD-2-Clause, Unlicense and MIT', 'Used by openhop-core'],
        [a('https://pyyaml.org/', 'PyYAML'), 'MIT', 'Used by openhop-core'],
      ]),
      p('OpenBot speaks the ', a('https://github.com/meshcore-dev/MeshCore', 'MeshCore'), ' companion protocol and packet formats (MIT) and runs as a plugin of openHop Repeater (', a('https://github.com/openhop-dev', 'openhop-dev'), ').')),
    card('Acknowledgements', { desc: 'Thanks to the projects and people who shaped OpenBot.' },
      h('ul', {},
        h('li', {}, a('https://github.com/Dhovin/meshhub-bot-openhop/', 'Dhovin\'s meshhub-bot-openhop'), ' set the openHop plugin pattern OpenBot follows.'),
        h('li', {}, a('https://github.com/mutiny19/porchlight-openhop-plugin', 'Porchlight'), ' (GPL-3.0) inspired careful sending, packet-sized replies with resend, channel discovery, one-click companion setup and verified updates. OpenBot borrowed ideas and measurements from it, not code.'),
        h('li', { text: 'Everyone on the mesh who tested OpenBot and reported what broke.' })))) };
}
