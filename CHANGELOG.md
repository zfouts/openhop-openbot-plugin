# Changelog

Each release's section here is copied into its GitHub release notes, which
openHop's update card shows before you update. Releases before 2.0.0 are on
the [releases page](https://github.com/zfouts/openhop-openbot-plugin/releases).

## 2.1.0

A redesigned plugin page, built to be easier to use. The bot itself is
unchanged: settings and data are kept, and nothing behaves differently on the
air.

### Changed

- **New layout:** a sidebar grouped by what you come to do (Monitor, Replies,
  Mesh, Safety, Services, System), with a one-line description on every page.
  On a phone the sidebar becomes a menu.
- **Find a setting** (Ctrl+K, or ⌘K on a Mac) jumps to any page or setting.
- **Saving:** a bar appears at the bottom only when something is unsaved. It
  says which pages have changes, and lists any problems with a link to the
  page that has each one. The pages with changes are also marked in the
  sidebar.
- **Overview** (was Status) opens with the bot's state in plain words and one
  Turn off / Turn on button. Its counters have readable names, airtime is a
  bar, and the latest activity and where requests come from are on the same
  page. Settings the bot skipped as unusable are now shown here.
- **Node & companion** holds the bot's name, position, companion (Rotate key,
  Remove) and updates.
- **Commands:** switch a command on or off from the list, and filter the list.
  Each command has **Insert a value** under its reply, and **Try it** to see
  the answer as it would look on air. ID, cooldown, aliases and yielding are
  under **More options**.
- **Channels** now has every channel setting: the channels on the radio
  (**Write to the radio** reports each slot in words), where the bot answers,
  Also join, and the channels heard nearby, which have an **Add to radio**
  button. **Regions & scope** keeps regions, distance and direct messages.
- **Activity:** search, filter by kind, pause the list while you read it. A
  reply shows under the request it answers.
- **Usage** shows one view at a time: requests, what the bot sent, or channel
  traffic.
- **Nodes:** names with their key underneath, a map link, and one block per
  node on a phone.
- The settings pages use on/off switches and show units beside numbers. Long
  explanations are behind "How this works".
- Confirmations open inside the page instead of the browser's pop-up.
  Deleting a command, an announcement or a channel slot can be undone from the
  message that follows.
- Results from the bot (tests, writing channels, test notifications) are
  plain sentences instead of raw data.

## 2.0.0

A bigger release: the bot is more careful on the air, sends long replies in
small packets, finds the channels active nearby, sets itself up from the
plugin page, and can update itself. The page is reorganised.

### Upgrade notes

Settings and data are kept. Behaviour that changes on its own after updating:

- **Replies go out in packets of at most 99 bytes.** Anything longer is sent
  as numbered parts (`@[bob] 1/3 …`, `2/3 …`), 10 s apart. Set
  `limits.max_packet_bytes` (64-255) to change it.
- **The bot waits for quiet air** (2 s with nothing heard, at most 15 s) and
  keeps an **hourly airtime budget** of 36 s (a 1% duty cycle). A frame that
  would go over it is dropped.
- **Some commands now yield to other bots:** `!wx`, `!help` and your own
  commands wait a moment per hop and stand down when another node answers the
  same person first. `!path`, `!ping` and the other answers that depend on
  this bot never yield. Each command has a **Yield to other bots** setting.
- **The bot joins `#openbot`** in a free channel slot (it never overwrites a
  slot) and shares a small signed status there every 6 hours. Remove it from
  **Also join** on the Scope & Regions tab to stay out.
- **New commands are added to your config once:** `!version`, `!channel`
  (hashtag channels nearby) and `!openbots` (only answers on #openbot).
  Delete any you don't want; they won't come back.
- **Channel names respect the `#`:** `#openbot` in a command's channels, or as
  a notification target, no longer matches a private channel called
  `openbot`. A name without `#` still matches both.

### Added

- **Careful sending:** quiet air, yielding to the nearest bot, and the
  hourly airtime budget (kept across restarts), with an Airtime card on Status.
- **Long replies in packet-sized parts,** all parts or none; anyone who
  missed one can send `2/3` (or `2 of 3`) within 10 minutes to get it again.
  Built-ins fill the parts: `!help` lists every command and `!path` keeps
  every hop. Links are never split across parts.
- **Channel discovery:** the bot confirms which hashtag channels are active
  nearby by decrypting packets it hears (no message text is kept), trying
  names from common ones, your regions, CoreScope's channel list, `#tags` in
  chat and `!channel add #name`. `!channel` lists the 5 busiest; admins can
  hide one by DM. A **Channels** tab and a `channels` notification.
- **OpenBots on #openbot** share a signed status (version, uptime, airtime,
  load) as channel data that chat apps don't show. Each bot lists the others
  (page, `!openbots`), slows down when its neighbours are busy, and tells you
  when a neighbour runs a newer version.
- **One-click companion setup** on Status: **Connect** creates the bot's
  companion (no keygen, no `config.yaml`, no restart), plus **Turn off**,
  **Rotate key** (a new identity without restarting openHop) and **Remove**.
  The bot follows a changed companion address without a restart.
- **Turn off** stops everything going out at once, queued replies included,
  while the bot keeps listening.
- **Admins** (Moderation tab) skip cooldowns and per-sender limits: by key in
  DMs, by name on channels.
- **Config backups** on every change and before an automatic update (the last
  50, plus one a day for 30 days), with Restore and Download on the Advanced
  tab.
- **Optional automatic updates** (off by default): the bot downloads a new
  release, checks its SHA-256 against GitHub's digest and the release's
  checksum file, then installs it. The update button works as before.
- **Nodes tab:** search every node the bot knows, sort by any column, page
  through them; positions link to OpenStreetMap.
- **About tab** and `docs/ATTRIBUTION.md`: licenses, data sources (Open-Meteo,
  OpenStreetMap/Nominatim) and exactly what leaves the repeater.
- New commands `!version`, `!channel`, `!openbots`; new built-ins
  `{channels}` and `{openbots}`.
- New built-in commands now reach configs saved before they existed.
- A new logo.

### Changed

- **The plugin page has a grouped sidebar** (Monitor, Replies, Mesh, Safety,
  System) instead of 14 tabs in a row, and a section menu on phones. Banners
  line up with the cards.
- A **Node** tab holds the bot's name, position, timezone and companion
  settings; Weather has only weather settings.
- Status merges the two companion cards and lays out the rest more evenly.
- The send queue holds 24 messages (was 12); a late part of a long reply is
  never dropped as stale.

### Fixed

- A custom shortener that answers one path segment deeper
  (`https://short.example/s/<code>`) was rejected, so every `!path` fell back
  to the long link.
- A notification for a private channel could go to a hashtag channel with the
  same name (`openbot` sent to `#openbot`). Sends now pick the exact name and
  refuse to guess when two slots fit.
- A command limited to `#name` also answered on a private channel `name`.
