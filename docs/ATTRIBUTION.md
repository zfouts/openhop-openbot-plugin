# Licenses and attribution

OpenBot is free software under the [MIT License](../LICENSE).
Copyright (c) 2026 openhop-openbot-plugin contributors.

The plugin page shows the same information on its **About** tab.

## Data and services

OpenBot fetches data from these services. Each has its own terms; the
attribution each asks for is given here and on the plugin page.

| Service | Used for | License and terms |
|---|---|---|
| [Open-Meteo](https://open-meteo.com/) | `!wx` forecasts | Weather data by [Open-Meteo.com](https://open-meteo.com/), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Free API for non-commercial use ([terms](https://open-meteo.com/en/terms)). |
| [Nominatim](https://nominatim.org/) | Turning the place in `!wx` into a position | Data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), available under the [Open Database License (ODbL)](https://opendatacommons.org/licenses/odbl/). Used under the [Nominatim usage policy](https://operations.osmfoundation.org/policies/nominatim/): at most one request a second, with an identifying User-Agent, and results cached. |
| [OpenStreetMap](https://www.openstreetmap.org/) | Position links on the plugin page | Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) (ODbL). The page only links to openstreetmap.org; it loads no map tiles itself. |
| CoreScope (your choice of server) | `!path` map links, `!mpath`, the region list, channel names | Data from the CoreScope server you configure, under its operator's terms. |
| Link shorteners: [v.gd](https://v.gd/), [is.gd](https://is.gd/), [TinyURL](https://tinyurl.com/), [da.gd](https://da.gd/), or your own | Short `!path` and `!mpath` map links (optional) | Third-party services under their own terms. Only the CoreScope map link is sent. |
| [GitHub](https://github.com/) | Update checks and automatic updates | GitHub's API and release downloads, under [GitHub's terms](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service). |

A `!wx` reply on air has no room for a credit line (packets are under 100
bytes); the attribution for its data is here, on the plugin page and in the
README.

## What leaves the repeater

Nothing is sent anywhere unless a feature that needs it is in use. No
telemetry.

| To | What is sent | When |
|---|---|---|
| Nominatim | The place typed after `!wx`, the default country, and the User-Agent (OpenBot's version and repository, plus `weather.contact` if set) | A `!wx` for a place not looked up in the last 30 days |
| Open-Meteo | The place's latitude and longitude, and the same User-Agent | A `!wx` not answered for that place in the last 10 minutes |
| Your CoreScope server | Hop hashes and packet hashes (`!path`, `!mpath`), and requests for its region and channel lists | When CoreScope is on |
| A link shortener | The CoreScope map link | When a shortener is chosen |
| GitHub | A request for this repository's releases, with `openhop-openbot/<version>` as User-Agent (never your contact); the release wheel | Update notices or automatic updates on |
| The mesh, on #openbot | A signed status: version, uptime, on/off, airtime used and budget, replies and dropped frames in 24 h | When the bot is on #openbot (`join`) |

## Software

OpenBot runs on these libraries (installed by openHop's plugin manager):

| Package | License | Notes |
|---|---|---|
| [openhop-core](https://pypi.org/project/openhop-core/) | MIT | MeshCore protocol, packets and crypto |
| [PyNaCl](https://github.com/pyca/pynacl) | Apache-2.0 | Ed25519 signatures; bundles [libsodium](https://libsodium.org/) (ISC) |
| [cffi](https://github.com/python-cffi/cffi) | MIT-0 | Used by PyNaCl |
| [pycparser](https://github.com/eliben/pycparser) | BSD-3-Clause | Used by cffi |
| [PyCryptodome](https://www.pycryptodome.org/) | BSD-2-Clause, Unlicense and MIT | Used by openhop-core |
| [PyYAML](https://pyyaml.org/) | MIT | Used by openhop-core |

OpenBot speaks the [MeshCore](https://github.com/meshcore-dev/MeshCore)
companion protocol and packet formats (MeshCore is MIT licensed) and runs as a
plugin of openHop Repeater ([openhop-dev](https://github.com/openhop-dev)).
The page loads nothing from other sites: no web fonts, scripts or map tiles.

## Logo

The OpenBot logo (`assets/logo.png`, and the icon cropped from it,
`assets/icon.png` and `ui/icon.png`) was generated with Google Gemini for this
project.

## Acknowledgements

- [Dhovin's meshhub-bot-openhop](https://github.com/Dhovin/meshhub-bot-openhop/)
  set the openHop plugin pattern OpenBot follows.
- [Porchlight](https://github.com/mutiny19/porchlight-openhop-plugin) (GPL-3.0)
  inspired careful sending (quiet air, yielding), packet-sized replies with
  resend, channel discovery, one-click companion setup and verified updates.
  OpenBot borrowed ideas and measurements from it (such as 99-byte packets),
  not code.
- Everyone on the mesh who tested OpenBot and reported what broke.
