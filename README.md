<p align="center"><img src="assets/logo.png" alt="OpenBot" width="360"></p>

# openhop-openbot-plugin

**OpenBot** is a MeshCore command bot that runs as a plugin on your
[openHop](https://openhop.dev) Repeater. It shares the repeater's radio, joins
the mesh as its own node, and answers commands. It runs entirely on the
repeater, with no server.

## Commands

| Command | Reply |
|---|---|
| `!path` | The hops your message took, with an optional map link |
| `!ping` | Hop count and time in flight |
| `!mpath` | Every route your message took to CoreScope's observers, with a link (needs CoreScope) |
| `!seen <name>` | When a node was last heard |
| `!whois <hash>` | Node names for a hop hash |
| `!stats` | Roster and traffic counts |
| `!wx <place>` | Weather forecast (off by default) |
| `!help` | The list of commands |
| `!about` | What the bot is and the version it runs |
| `!version` | Just the version: `openbot 2.0.0` |
| `!region` | Whether your message carried a region, as the bot heard it |
| `!me` | What the bot knows about you: this message's hops and SNR, your adverts, distance |
| `!channel` | Hashtag channels active nearby (`add #name` to suggest one) |
| `!openbots` | The other OpenBots on #openbot, from their signed status (answers only there) |

You can switch each one on or off and add your own commands from the
plugin's page in the openHop web UI.

## Features

**Setup and control**

- One-click setup: **Connect** creates the bot's own companion from the plugin page (no keygen, no `config.yaml`, no restart), with **Turn off**, **Rotate key** and **Remove**
- One-click updates from GitHub releases, or optional automatic updates that check each release's SHA-256 before installing
- Config backups on every change, with one-click restore from the plugin page

**Answering**

- Custom commands with reply templates ([docs/TEMPLATES.md](docs/TEMPLATES.md)), and aliases; new built-in commands reach existing installs
- Scope commands by channel, region, DM or hop count. The bot never replies on Public.
- Small packets: long replies go out as numbered parts of at most 99 bytes, spaced apart, and anyone who missed one can send `2/3` to get it again
- Scheduled announcements

**Good on the air**

- Waits for a quiet channel, keeps an hourly airtime budget that survives restarts, and lets the nearest bot answer when several hear the same request
- Joins `#openbot` in a free channel slot (never overwriting one), where OpenBots share a signed status that chat apps don't show: each lists the others (`!openbots`), backs off when its neighbours are busy, and says when a neighbour runs a newer version
- Per-sender limits that follow the sender across channels; admins who skip them
- Bans by regular expression, and optional automatic bans for senders who keep hitting the limits
- Optional, rate-limited replies telling senders their message had no region

**Seeing the mesh**

- Channel discovery: the hashtag channels active nearby, confirmed by decrypting traffic the radio hears (never storing it), with `!channel` and a notification when a new one turns up
- Every node the bot has heard: search, sort, page through, positions on a map
- A region table that pulls the regions CoreScope knows and marks the ones this radio has verified on air
- Channel traffic by region: how much of each channel's traffic has no region
- Usage charts for each command, user, channel and region, and the airtime the bot uses
- Operator notifications by channel or DM: a new release, someone ignored, the bot started, a new channel found, or something that needs attention

## Install

You need openHop Repeater 1.1.4 or newer.

1. Download the wheel from [Releases](https://github.com/zfouts/openhop-openbot-plugin/releases)
   and upload it on the repeater's **Plugins** page.
2. Enable the plugin and open its page. On **Overview** (or the **Companion** card on **Node & companion**), press **Connect**: it
   creates the bot's own companion (a companion accepts only one client at a
   time) with a new key, and points the bot at it. No `config.yaml` edit, no
   restart.
3. On **Node & companion**, set the node name and position; on **Regions &
   scope**, the regions; on **Channels**, the channels. Save.

The full walkthrough is in [docs/SETUP.md](docs/SETUP.md).

`v*` releases are stable. The `edge` release is rebuilt on every push to `main`.

## Docs

- [SETUP.md](docs/SETUP.md): install, configuration, troubleshooting
- [TEMPLATES.md](docs/TEMPLATES.md): reply template syntax and examples
- [CONTRACT.md](docs/CONTRACT.md): `config.json`, `runtime.json` and the command mailbox
- [ATTRIBUTION.md](docs/ATTRIBUTION.md): licenses, data sources and what leaves the repeater
- [CHANGELOG.md](CHANGELOG.md): what changed in each release

## Development

```bash
pip install -e ".[dev]"
pytest -q
```

## Credits

- Weather data by [Open-Meteo.com](https://open-meteo.com/), licensed under
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- Place search by [Nominatim](https://nominatim.org/). Data ©
  [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), under
  the [ODbL](https://opendatacommons.org/licenses/odbl/).
- [Dhovin's meshhub-bot-openhop](https://github.com/Dhovin/meshhub-bot-openhop/)
  set the openHop plugin pattern this follows.
- [Porchlight](https://github.com/mutiny19/porchlight-openhop-plugin) inspired
  several 2.0 features (ideas, not code).

Every service, library and license, and what data leaves the repeater, is in
[docs/ATTRIBUTION.md](docs/ATTRIBUTION.md) and on the plugin page's **About**
page.

## License

MIT. See [LICENSE](LICENSE).
