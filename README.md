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

- Joins `#openbot` in a free channel slot (never overwriting one), where OpenBots share a signed status (version, uptime, airtime, load) that chat apps don't show: each lists the others (`!openbots` there), and backs off when its neighbours are busy; remove it from the list to stay out
- One-click setup: Connect creates the bot's companion from the plugin page (no keygen, no `config.yaml`, no restart), with Turn off, Rotate key and Remove
- Custom commands with reply templates ([docs/TEMPLATES.md](docs/TEMPLATES.md)), and aliases
- Scope commands by channel, region, DM or hop count. The bot never replies on Public.
- A region table that pulls the regions CoreScope knows and marks the ones this radio has verified on air
- Per-sender limits that follow the sender across channels, plus airtime limits
- Polite on air: waits for a quiet channel, keeps an hourly airtime budget that survives restarts, and lets the nearest bot answer when several hear the same request
- Small packets: long replies go out as numbered parts of at most 99 bytes per packet, spaced apart, and anyone who missed one can send `2/3` to get it again
- Channel discovery: lists the hashtag channels active nearby, confirmed by decrypting traffic the radio hears (never storing it), with `!channel`, `!channel add #name` and a notification when a new one turns up
- Admins who skip cooldowns and per-sender limits (by key in DMs, by name on channels)
- Bans by regular expression, and optional automatic bans for senders who keep hitting the limits
- Channel traffic by region: how much of each channel's traffic has no region
- Optional, rate-limited replies telling senders their message had no region
- Scheduled announcements
- Operator notifications by channel or DM: a new release is out, someone was ignored, the bot started, or something needs attention
- Usage charts for each command, user, channel and region
- Config backups on every change, with one-click restore from the plugin page
- One-click updates from GitHub releases, or optional automatic updates that check each release's SHA-256 before installing

## Install

You need openHop Repeater 1.1.4 or newer.

1. Download the wheel from [Releases](https://github.com/zfouts/openhop-openbot-plugin/releases)
   and upload it on the repeater's **Plugins** page.
2. Generate the bot's identity:
   ```bash
   /var/lib/openhop_repeater/plugins/openhop.openbot/current/venv/bin/openhop-openbot keygen
   ```
3. Add that identity under `identities.companions` in the repeater's
   `config.yaml`, then restart the repeater. The bot needs its own companion,
   because a companion accepts only one client at a time.
4. Open the plugin's page. Set the node name, location and channels, then
   save and enable the plugin.

The full walkthrough is in [docs/SETUP.md](docs/SETUP.md).

`v*` releases are stable. The `edge` release is rebuilt on every push to `main`.

## Docs

- [SETUP.md](docs/SETUP.md): install, configuration, troubleshooting
- [TEMPLATES.md](docs/TEMPLATES.md): reply template syntax and examples
- [CONTRACT.md](docs/CONTRACT.md): `config.json`, `runtime.json` and the command mailbox

## Development

```bash
pip install -e ".[dev]"
pytest -q
```

## Credits

- [Dhovin's meshhub-bot-openhop](https://github.com/Dhovin/meshhub-bot-openhop/)
  set the openHop plugin pattern this follows.
- Weather data by [Open-Meteo.com](https://open-meteo.com/) (CC BY 4.0).
- Geocoding by [OpenStreetMap Nominatim](https://nominatim.org/). Data ©
  OpenStreetMap contributors (ODbL).

## License

MIT. See [LICENSE](LICENSE).
