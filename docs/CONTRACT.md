# Plugin contract: config, mailbox, runtime

openHop's plugin manager gives a plugin two files in its data directory
(`$OPENHOP_PLUGIN_DATA`, normally
`/var/lib/openhop_repeater/plugins/openhop.openbot/data/`):

| File | Written by | Read by | API |
|---|---|---|---|
| `config.json` | the web UI (`POST /api/plugins/settings`) or the operator | the bot, re-read within 2 s of any change | `GET/POST /api/plugins/settings?id=openhop.openbot` |
| `runtime.json` | the bot only, every few seconds and on change | the web UI | `GET /api/plugins/runtime?id=openhop.openbot` |

The bot never writes `config.json`, so a save from the UI can never race the
bot. Everything the bot wants to tell the UI goes in `runtime.json`.

## config.json

The shipped `config.default.json` is the complete schema. A saved config is
deep-merged over it, so a partial config is valid. Lists replace, they do
not merge.

### Automatic updates

```json
"updates": {"auto": false}
```

On, the bot checks GitHub for a newer full release every 6 hours (1 hour
after a failure), downloads its wheel, checks its SHA-256 against GitHub's
asset digest and the release's `.whl.sha256` (every one published must match,
at least one must exist), and only then installs it and restarts through
openHop's plugin-manager socket. One try per version, again an hour after a
failure, which also sends a `problems` notification. Off (the default), the
page's update button, which uses openHop's updater, is the only way.

### Companion and on/off

```json
"companion": {"host": "127.0.0.1", "port": 5001}, "active": true
```

A changed `host` or `port` takes effect within seconds: the bot drops its
session and connects to the new address, with no restart. `active: false`
turns the bot off: everything queued or waiting to go out is cancelled
(`tx_log` outcome `dropped`), and from then on it answers nothing and sends
nothing (replies, unscoped replies, announcements, notifications, the `send`
action), while it keeps listening, counting and discovering channels.

`setup` belongs to the page's Companion card on Node & companion (Connect, Rotate key,
Remove, which call openHop's identity API with the operator's sign-in); the
bot ignores it: `{"retired": [{"port": 5003, "at": 1731170000}],
"remove_failed": null | {"name", "port", "error", "at"}}`. `retired` are
ports of companions removed since openHop last started (openHop keeps them
until it restarts), never reused before then.

### Backups

Every time the bot loads a changed `config.json`, and right before an
automatic update installs, it keeps a copy in `data/config_backups/` (the
file as saved, without `_cmd`), with the bot version and the top-level keys
that changed (commands as `+id` / `-id`). It keeps the last 50 and the newest
copy of each day for 30 days. The `backups` and `backup_get` actions read
them; the page's Restore loads one into the form (keeping the current
`companion` and `setup`) to review and save.

### Joining channels

```json
"join": ["#openbot"]
```

Hashtag channels the bot joins without a fixed slot. On every connect, after
writing `channels`, the bot reads every slot back; each `join` name goes in
the slot that already holds it, or else the first slot the radio reports
empty. A slot that holds something else, or doesn't answer, is never
written. With no empty slot the channel is skipped and an `error` activity
says so. `#openbot` is joined by default (a config saved without `join` gets
it); `[]` joins nothing.

**OpenBots on #openbot.** OpenBots on the channel named `#openbot` share a
signed status, as MeshCore channel data (`GRP_DATA`, data type `0x4F42`):
chat apps show channel data nowhere, so people on #openbot see nothing, but
nothing is hidden either. Anyone can read, check or send one:

| Offset | Size | Field |
|---|---|---|
| 0 | 1 | protocol, `1` |
| 1 | 1 | type, `1` = status |
| 2 | 4 | unix time (little-endian, as all integers) |
| 6 | 32 | the sender's MeshCore public key |
| 38 | 1 | flags: bit 0 = turned on |
| 39 | 1 | version length *n* (at most 24), then *n* bytes of ASCII version |
| 40+*n* | 4 | uptime, seconds |
| | 2 | airtime used in the last hour, tenths of a second |
| | 2 | hourly airtime budget, seconds |
| | 2 | replies sent in 24 h |
| | 2 | frames dropped or failed in 24 h |
| | | (later versions may add fields here; readers ignore them) |
| end − 64 | 64 | Ed25519 signature over every byte before it |

The companion signs it with the bot's own identity key (MeshCore
`CMD_SIGN_*`; the private key stays in openHop). A bot accepts a status only
if the signature verifies against the key inside it, its time is within the
last 24 hours and at most 10 minutes ahead, and the key isn't its own. The
name shown is the one in that key's advert, when the radio heard one (else
the key's first 8 hex digits).

A bot sends its status after connecting (unless it sent one in the last
hour), every 6 hours, and when its own airtime passes half its budget (at
most hourly). From what it hears it:

- lists the other OpenBots (page, `runtime.openbots`, and `!openbots`, the
  default `openbots` command that answers only on #openbot: `openbots:
  LibertyHillBot 2.0.0 (me), SaBot 2.0.0`, statuses from the last 7 days);
- backs off when a neighbour that reported in the last 3 hours used over half
  its budget: quiet air and the wait before yielding replies grow up to 2x
  (at a full budget);
- tells the operator (`update` event), once per version, when a neighbour runs
  a newer OpenBot.

### Radio

The companion reports the radio it transmits on; the bot shows it as
`runtime.status.radio` (`null` until connected) and uses it to estimate
airtime. The preamble length is not reported: `node.preamble_symbols`
(4-64, default 16, as most MeshCore radios use) sets it for the estimate.
It changes nothing on air.

### Node name

`node.name` is not just a label. If it is set and differs from the
companion's current name, the bot renames the companion (MeshCore
`CMD_SET_ADVERT_NAME`) when it connects and whenever `node.name` changes.
openHop saves the new name into the companion's `node_name` in the
repeater's `config.yaml`, so it survives restarts. Empty leaves the radio's
name alone. The limit is 31 bytes (UTF-8); a longer name is reported in
`config_problems` and not applied. Other nodes see the new name after the
next advert (the `advert` action sends one).

### Scoping

A command fires only when **every** scope check passes. Each command's own
`channels`, `regions` and `dm` override the global `scope` block; an empty
list (or `null` for `dm`) means "inherit the global value".

| Check | Global key | Per-command key | Empty means |
|---|---|---|---|
| Channel the request arrived on | `scope.channels` | `commands[].channels` | every channel slot except `scope.protected_channels` |
| Region the request arrived under | `scope.regions` | `commands[].regions` | any region, including unscoped |
| Direct messages | `scope.allow_dm` | `commands[].dm` | inherit (`null`) |
| Hop count | `scope.max_hops` | | no limit (`null`) |

Channel names compare case-insensitively. A name listed with `#` means that
hashtag channel only (`#openbot` never covers a private channel called
`openbot`, which has its own key); one listed without `#` covers either
(`bot` covers `#bot`). Sends to a named channel (notifications,
announcements, `send`) pick the slot with exactly that name first, and refuse
when the name fits more than one slot.
`scope.protected_channels` always wins: a command never answers on Public
even if it is listed.

### Regions

MeshCore regions are transport-code scopes. A region-scoped flood packet
carries a 16-bit code computed from the region's key
(`sha256("#name")[:16]`) and the packet. The bot learns which region a
request arrived under by checking the code against every name in the
top-level `regions` list. A request's region is one of:

| Value | Meaning |
|---|---|
| `#name` | Arrived scoped to that configured region |
| `*` | Arrived as a plain, unscoped flood |
| `?` | Scoped to a region not in `regions`, or the raw frame was not matched |
| `direct` | Arrived on a direct route (no region applies) |

`scope.regions` / `commands[].regions` take region names and may also list
`*` to allow unscoped floods. When a region list is non-empty, `?` never
matches (the bot fails closed), and `direct` always matches.

Every scoped packet the radio hears (any payload type) is also tested against
`regions` and, with CoreScope on, up to 64 regions from CoreScope's list, and
counted per region and UTC day in `openbot.db` (`region_heard`, 30 days). See
`runtime.regions` below.

With `limits.reply_in_request_region` on, a reply is sent scoped to the
region its request arrived under (unscoped if it arrived unscoped), so a
`#tx-dfw` question gets a `#tx-dfw` answer. Announcements and manual sends take an
explicit `region`: `""` uses the companion's default scope, `*` forces
unscoped, `#name` scopes to that region.

### Commands

```json
{"id": "path", "enabled": true, "trigger": "!path", "aliases": ["!p"],
 "description": "...", "reply": "{path}", "channels": [], "regions": [],
 "dm": null, "cooldown_s": 10}
```

A saved `commands` list replaces the shipped defaults. So that new built-in
commands still reach it, `commands_offered` lists every built-in command id
the config has been offered. When the bot loads the config, and when the page
loads it, a shipped command whose id is in neither `commands_offered` nor
`commands` is added, and `commands_offered` becomes every shipped id (the page
saves it with the next change). A config without `commands_offered` counts as
having been offered the 1.9.0 set (`path ping mpath seen whois stats wx help
about region me`). A built-in command you delete is not added back.

`trigger` is matched case-insensitively against the start of the message
text (after the sender's `name: ` prefix), on a word boundary; the longest
match wins. `aliases` are extra triggers for the same command: they share
its id, cooldown and usage, and `{help}` lists only `trigger`. An alias that
repeats any trigger or earlier alias is dropped and reported in
`config_problems`; triggers always win over aliases. Everything after the
matched trigger or alias is `{args}`.

`yield` (`true`, `false`, or `null`/absent for the default) makes a channel
reply stand down for another bot; see Sending below. The default is `false`
for `path`, `ping`, `mpath`, `me`, `region`, `about`, `stats`, `channel` and
`version`, whose answers depend on this bot's location or its own counts, and `true` for
every other id, custom commands included. Anything else is reported in
`config_problems` and treated as the default.

### Sending

Every frame goes through one queue, with these limits:

| Key | Default | Range | Meaning |
|---|---|---|---|
| `limits.tx_gap_s` | `2.5` | | Gap between transmissions |
| `limits.tx_max_per_min` | `8` | | Transmissions per minute |
| `limits.tx_airtime_s_per_hour` | `36` | 1-3600 | Seconds on air in any hour (36 = 1% duty cycle) |
| `limits.quiet_s` | `2` | 0-30 | Silence needed before sending; `0` turns it off |
| `limits.quiet_max_s` | `15` | 0-60 | Longest a frame waits for silence before it goes anyway |
| `limits.yield_hop_s` | `2` | 0-30 | Extra wait per hop for replies that yield |
| `limits.yield_jitter_s` | `2` | 0-30 | Random extra wait (0 to this) for replies that yield |
| `limits.max_packet_bytes` | `99` | 64-255 | Largest packet the bot sends; longer texts go out in parts |
| `limits.max_parts` | `4` | 1-8 | Most parts per text; anything longer is cut and ends with `…` |
| `limits.part_gap_s` | `10` | 0-60 | Wait between parts (quiet air comes on top) |

**Parts.** Every text the bot sends (replies and their extras, follow-ups,
unscoped replies, announcements, notifications) whose whole packet would be
larger than `max_packet_bytes` (node name, scope bytes and encryption padding
included; a channel reply counts as scoped unless it is forced unscoped) goes
out as numbered parts: `1/3 ...`, `2/3 ...`. A leading `@[name]` stays at the
start of part 1 (`@[bob] 1/3 ...`). Parts break after `, ` `; ` ` | ` or `>`,
else at a space. Part *n* is due `(n-1) * part_gap_s` after part 1. Part 1 is
checked against the airtime budget for all the parts; if any part is not sent
the rest are dropped (`tx_log` outcome `dropped`), and once part 1 is sent the
rest no longer yield. Built-ins such as `{help}` and `{path}` fill all the
parts instead of one frame (`!path` keeps every hop when it fits). A link in
`{path}` or the `!mpath` follow-up is used only if it fits whole in one part.

**Resend.** For 10 minutes after a reply or follow-up went out in parts, its
requester can send exactly `n/N` or `n of N` (same channel, or a DM for a DM
reply) to get part *n* again. Each part is resent at most once a minute;
banned senders get nothing. Anything else is ordinary chat.

**Airtime budget.** Every frame the bot sends counts: replies, follow-ups,
unscoped replies, announcements, notifications and adverts. Frames sent with
the radio settings unknown count 1 s each. The last hour is read back from
`tx_log` at start, so a restart doesn't reset it. A frame that would go over
is dropped (`tx_log` outcome `dropped`), never sent late; the first such drop
in an hour sends a `problems` notification, if it fits the budget.

**Quiet air.** A frame waits until the radio has heard nothing (apart from
the bot's own frames relayed back) for `quiet_s`, but no more than
`quiet_max_s`.

**Yielding.** A channel reply from a command with `yield` on waits
`min(hops, 6) * yield_hop_s` plus a random `0..yield_jitter_s` (unknown hops
count as 6), so the bot nearest the requester answers first. If, before it
goes out, any other node posts a message containing `@[<requester>]` on the
same channel, the reply (all its parts) is dropped. The usage table records
it as `skipped` with reason `yielded`, and the activity log as a `skip`.
DMs, follow-ups, unscoped replies, announcements and notifications never
yield.

### Admins

```json
"admins": [{"name": "zach", "pubkey": "39aacb80...<64 hex>"}]
```

Requests from an admin skip the requester cooldown, each command's
`cooldown_s`, the per-sender cap and automatic bans; the hourly airtime budget
still applies. A DM is from an admin when its sender's 6-byte key prefix
starts an admin `pubkey`. A channel message carries no key in MeshCore (only
the name the sender typed), so on a channel an admin is matched by `name`
(case and spacing ignored); anyone using that name skips the limits there too,
and gains nothing else. Admins' keys may also hide channels by DM (`!channel
del`), as `discovery.admins` may. Each entry needs a name or a pubkey (hex,
12-64 digits); bad ones are reported and skipped.

### Per-sender limits

A request that passes scope must also pass, in order:

| Limit | Key | Default | Refused as |
|---|---|---|---|
| Gap between one sender's commands | `limits.user_cooldown_s` | `5` | `requester cooldown` |
| The command's own cooldown | `commands[].cooldown_s` | per command | `command cooldown` |
| Answered commands per sender per window | `limits.user_max_requests` per `limits.user_window_s` | `8` per `600` | `requester rate limit (N per Ws)` |

Limits are kept per sender identity: on a channel the sender's name,
case-insensitively (a channel message carries nothing else); on a DM
`dm:` and the sender's 6-byte public key prefix in hex. All three follow a
channel sender across channels and regions. `user_max_requests` `0` turns
the cap off; `user_window_s` is 10-86400. A reply that renders empty gives
back what it took. Dry runs (`test`) skip these limits.

### Bans

```json
"bans": [{"pattern": "^spam", "ignore_case": true, "enabled": true, "note": ""}],
"auto_ban": {"enabled": false, "strikes": 5, "window_s": 600, "ban_h": 24}
```

A banned sender gets no command replies and no unscoped replies; the request
is recorded as skipped (`banned (...)`) and holds no cooldown. Their messages
still count in the roster and traffic.

`bans[].pattern` is a Python regular expression searched anywhere in the
sender's name (cut to 64 characters); anchor it (`^bob$`) to match a whole
name. `ignore_case` and `enabled` default to `true`. A pattern that is empty,
does not compile, or matches an empty name (so would match everyone, such as
`spammer|`) is skipped and reported in `config_problems`, as is a `bans`
that is not a list. Rules are numbered by their position as written
(`ban #3`). On a DM the name is the contact's name, or the first 8 hex digits
of its public key when the contact is unknown.

With `auto_ban.enabled`, every request refused by the per-sender cap
(`requester rate limit`) is a strike; cooldown refusals are not, since that
is what a retry over a lossy link looks like. `strikes` (1-1000) within
`window_s` (10-86400) bans that identity for `ban_h` hours (0.1-8760). With
`limits.user_max_requests` `0` nothing is counted, which is reported.
Automatic bans live in `openbot.db`, not in config; they show in
`runtime.auto_bans` (by identity, so a DM sender is `dm:<hex>`) and end on
their own, or with the `unban` action. The bot transmits nothing when it bans
someone. Anyone can type any name on a channel, so a name can be banned by
someone flooding as it; a DM identity can not.

### Unscoped traffic and replies

Every channel message the radio hears (the bot's own excepted) is counted
per hour, channel and scope: a configured `#region`, `other` (scoped to a
region not in `regions`), `*` (a plain flood), `?` (the raw frame could not
be matched) or `direct`. Counts are kept 366 days and reported by `usage`.

```json
"nudges": [{"channel": "#chat", "enabled": true, "region": "",
            "per_sender": 1, "per_channel": 6, "window_h": 24,
            "text": "@[{sender}] your message had no region, ..."}]
```

A `nudges` entry turns on, for one channel, a reply to anyone heard sending
a plain, unscoped flood there. The bot considers a reply only when the frame
it heard was a plain flood **and** decrypts, with that channel's key, to
exactly the message (same text and timestamp); a message it cannot verify is
never answered. It then waits 8 seconds and sends nothing if any copy of the
same packet carrying transport codes was heard meanwhile (or in the 2 minutes
before), since the plain copy may be a replay or a bridge's. The key is the
slot's `secret` or hashtag key from `channels`, or Public's well-known key;
a channel whose key the bot does not have never gets a reply, which is
logged once. Each sender gets at most `per_sender` (1-100) on that channel,
and the channel at most `per_channel` (1-1000), in any `window_h` hours
(0.1-720); both count replies queued, and one the send queue refuses is given
back. `text` is a template, rendered with the message's context.
`region` is where the reply is sent: `""` the companion default, `*`
unscoped, `#name` that region. No reply goes to a banned sender, the bot
itself, a request over `scope.max_hops`, or a protected channel: an entry for
a protected channel is skipped and reported. One entry per channel.

`reply` is a template; see [TEMPLATES.md](TEMPLATES.md). A reply that renders
empty is not sent and does not use the cooldown.

### Announcements

```json
{"id": "morning", "enabled": true, "channel": "#bot", "region": "",
 "schedule": "0 8 * * *", "text": "Good morning, {date}. {forecast 76131}"}
```

`schedule` is a 5-field cron expression in `node.timezone`, or
`every <seconds>`.

### Operator notifications

```json
"notify": {
  "targets": [{"kind": "channel", "channel": "#ops", "region": ""},
              {"kind": "dm", "pubkey": "<64 hex>", "name": "zach"}],
  "events": {"update": false, "ignored": false, "started": false, "problems": false},
  "max_per_hour": 6
}
```

Off until there is a target and an event is on. A `channel` target is a
configured slot (hashtag or private), never a protected channel; `region` as
for announcements. A `dm` target is a companion contact by full public key;
the bot can only DM contacts the companion has, and reports the ones it
can't. Each event goes to every target as one message (in numbered parts
when longer than one packet), through the TX queue (kind `notify`). `max_per_hour` (1-60, at least the
number of targets) caps frames on the air across every event: one event to
three targets counts three, and an event goes to every target or none. Extra
ones are dropped. Events:

| Event | When | Repeats |
|---|---|---|
| `update` | GitHub's newest stable release with a wheel (the repository in openHop's `state.json`, else `zfouts/openhop-openbot-plugin`) is newer than the running version. Checked only while `update` is on: from 1 minute after start, every 6 hours (1 hour after a failure), with a plain `openhop-openbot/<version>` User-Agent. Found while the companion is down, it is sent once it reconnects. | Once per version; remembered in `data/notify_state.json` once queued |
| `ignored` | A banned sender's command was ignored, or an automatic ban began | Once per sender (DM senders by key) per 24 hours, and at most 3 events an hour |
| `started` | The first companion connection after the bot starts | Once per run |
| `channels` | Channel discovery confirmed a new hashtag channel (`New channel heard nearby: #houston (suggested by bob)`); not for hidden channels or the bot's own slots | Once per channel |
| `problems` | New config problems after a save (the count only: problem text can quote config); CoreScope's region list failing 3 times in a row; 3 transmissions failing within 10 minutes (notifications themselves excluded) | Once per kind per 6 hours |

### Channel discovery

```json
"discovery": {"enabled": true, "admins": [], "names": [], "corescope": true}
```

The bot lists the hashtag channels it hears nearby. A hashtag channel's key
is `sha256("#name")[:16]`, so it can test a name against the traffic it hears
on channels it hasn't joined: each group-text packet starts with a 1-byte hash
of its key, and a name whose key decrypts a packet with that hash is a channel
in use. Only payloads and counts are stored (`chan_*` tables in `openbot.db`);
decrypting proves a key and the text is discarded.

- Packets on the bot's own slots and on confirmed channels are counted for
  them (a slot with a private key counts as private). Any other packet counts
  against its hash byte and is kept as a sample: 8 per hash byte, 2048 in all,
  7 days. Each packet counts once, however many relays repeat it.
- Names tried: `#test #bot #emergency #weather #wardriving #general #local`,
  the configured `regions`, `discovery.names`, CoreScope's channel list
  (`GET /api/channels`, names starting with `#`, at start and every 30 minutes
  while `discovery.corescope` and CoreScope are on; an empty or failed answer
  is retried after 10 minutes), `#tags` in channel messages the bot reads
  (not in commands), and `!channel add` / the page. Each is tried as given
  and lowercased. At most 1000; names from chat and on air expire after 30
  days.
- `admins`: public keys (hex, at least 12 digits) allowed to hide a channel on
  air. Only a DM counts: a DM sender matches when a key starts with their
  6-byte prefix.

On air, with the default `channel` command (`!channel`, alias `!channels`,
reply `{channels}`, which does not yield):

| Message | Reply |
|---|---|
| `!channel` | `channels: #wardriving, #test*, #houston, #lhtx-test* (* heard here)`: the top 5 of CoreScope's channels active in the last 24 hours (busiest first by its message count), then channels only this radio heard in the last 7 days; `*` marks the ones this radio heard. Never hidden channels or Public. Without CoreScope's list: `channels heard here: #test, #weather`. Nothing at all: `no channels heard yet` |
| `!channel add #name` (anyone) | `#name: listed, 14 heard` / `already listed` / `not heard yet, will list it when I do` / `not a channel name`; an admin adding a hidden channel gets `shown` |
| `!channel del #name` | In a DM from an admin: `#name: hidden` (not listed, not announced; works for names only CoreScope knows too) or `not listed`; otherwise `admins only, by DM` |

A dry run (`test`) changes nothing (`would list it`, `would hide it`).

### CoreScope

```json
"corescope": {"enabled": false, "base_url": "", "regions": true, "shortener": "v.gd",
              "shortener_url": "", "shortener_key": "", "mpath_wait_s": 30}
```

With `corescope.enabled`, `{path}` appends
`<base_url>/#/map?packet=<PACKET HASH>&hops=<h1>,<h2>,...`, shortened by
`corescope.shortener` (`v.gd`, `is.gd`, `tinyurl.com`, `da.gd`, `custom`, or
`none` for the full link). `custom` calls
`<shortener_url>/create.php?format=simple[&key=<shortener_key>]&url=<link>`
(v.gd's API) and accepts only https links on that host; `shortener_url` must
be https, and a missing or invalid one is reported in `config_problems`. The link needs the request frame's packet hash; without one,
or without CoreScope, `{path}` is the hop count and hashes only. A shortener
failure falls back to the full link if it fits beside every hash, else no
link. An unknown `shortener` is reported in `config_problems` and treated as
`none`.

`{pathnames}` fetches CoreScope's candidates for the chain
(`GET <base_url>/api/resolve-hops?hops=<h1>,<h2>,...`) and adds them to the
roster for that lookup. `corescope.base_url` must be `http://` or `https://`;
an invalid one logs `corescope disabled: ...` (no links, local roster only).
Any CoreScope failure (5 s timeout, non-200, malformed body, over 1 MB)
falls back to the local roster alone.

`corescope.regions` (default `true`; a non-boolean is reported in
`config_problems` and `true` is used) controls only the region list for the
Regions & scope page: the 6-hourly fetch, the `corescope_regions` action and
listening for CoreScope's regions on air. Map links, `{pathnames}` and
`{mpath}` follow `corescope.enabled` alone.

`{mpath}` renders empty without CoreScope (and `{help}` then leaves out any
command whose reply uses it). With CoreScope it renders an acknowledgement
and, `mpath_wait_s` seconds later (5-300, default 30; anything else is
reported in `config_problems` and 30 is used), the bot fetches
`GET <base_url>/api/packets/<packet hash>` and sends a second message to the
same channel or DM, in the same region:
`@[<sender>] <N> routes to <M> observers, <lo>-<hi> hops[, <D> direct] <link>`.
A route is one observer and one distinct hop chain; observations with
`direction: "tx"` or an unreadable `path_json` are skipped. The link is
`<base_url>/#/map?packet=<PACKET HASH>&paths=all` (CoreScope's map with every
observed path drawn; needs CoreScope 3.17.0 or newer, older instances ignore
`paths=all` and draw only the first observation's route), shortened like
`{path}`'s, dropped whole if it does not fit. A 404 answers `no CoreScope
observer reported hearing that`; any other failure answers `CoreScope lookup
failed, try again later`. No packet hash (unmatched frame, or a dry run)
answers `can't trace that copy: no packet hash` with no follow-up. At most 16
follow-ups wait at once; more are dropped with an `error` activity entry.

## The `_cmd` mailbox

The UI triggers one-off actions by saving config with a `_cmd` object:

```json
"_cmd": {"id": "c-1731170000-ab12", "action": "test", "args": {...}}
```

Each `id` runs once. The bot records the result under
`runtime.mailbox.results[id]` and adds the id to `runtime.mailbox.processed`.
The UI should create a fresh id per click and poll the runtime for its
result.

| action | args | result |
|---|---|---|
| `test` | `text`, `channel` (or `"dm"`), `sender`, `region`, `hops` (optional hex chain) | `{"matched": "id" or null, "reply": "...", "reason": "...", "parts": ["1/2 ...", "2/2 ..."]}` (`parts` is the reply as it would go out; one item when it fits one packet), plus `"nudge": "..."` when `region` is `*` and the channel has an unscoped reply. Never transmits. |
| `send` | `channel` (name or idx), `text`, `region` | `{"queued": true}` |
| `announce_now` | `id` | `{"queued": true}` |
| `clear_cooldowns` | | `{"cleared": n}` |
| `ban_test` | `name` | `{"name": "...", "banned": "ban #1 ^spam"}`: the rule or automatic ban that applies, `""` when none. Uses the saved config. |
| `unban` | `sender` | `{"sender": "bob", "lifted": bool}`: lifts an automatic ban and clears that sender's strikes. |
| `provision_channels` | | `{"channels": [...]}` |
| `notify_test` | | `{"sent": n, "failed": ["zach: not a contact ..."]}`. A test message to every target, whatever the event switches; error when nothing could be sent. |
| `corescope_regions` | | `{"regions": n, "partial": null \| "why"}`. Fetches CoreScope's region list now (`/api/scope-stats?window=7d` and `/api/scope-audit?window=1h`) and caches it in `data/corescope_regions.json`. Error when CoreScope or its region list (`corescope.regions`) is off, or the stats fetch fails; `partial` is set when only the repeater counts failed. The bot also fetches on start and every 6 hours. |
| `usage` | `{"range": "24h"\|"7d"\|"30d"\|"90d"\|"1y"}` or `{"from": "YYYY-MM-DD", "to": "YYYY-MM-DD"}` | The usage report below. Dates are in `node.timezone`. |
| `advert` | `{"flood": true\|false}` (default `true`) | `{"sent": bool, "flood": bool}`. Error if the companion is not connected. |
| `nodes` | `q` (name, or the start of a key), `type`, `sort` (`name` `type` `last` `first` `hops` `snr` `adverts`), `desc` (bool; default newest/most first, names A-Z), `offset`, `limit` (at most 200) | `{"nodes": [{"pubkey", "name", "type", "first_heard", "last_heard", "hops", "snr", "path", "adverts", "latitude", "longitude"}], "total": n, "offset": n, "limit": n, "types": {"repeater": n, ...}}`: every node the bot knows, a page at a time. The page sends it with the last saved config, so unsaved edits are untouched. |
| `backups` | | `{"backups": [{"id": "20261211-231500-123", "saved_at": 1797030900.1, "version": "2.0.0", "reason": "" \| "before update to 2.1.0", "config_changes": ["commands +version", "limits"]}]}`, newest first. |
| `backup_get` | `id` | `{"id": "...", "config": {...}}`: that copy of `config.json`. |
| `channel_add` | `name` | `{"status": "listed"\|"already"\|"shown"\|"pending", "name": "#name", "heard": n}`. Tries a channel name (and shows it if hidden). Error for a name that isn't one. |
| `channel_hide`, `channel_show` | `name` | `{"changed": bool, "name": "#name"}`; `changed` is false when the channel isn't listed. |
| `channel_names` | | `{"names": n, "listed": n}`. Fetches CoreScope's channel names now and tries them. Error when discovery, its CoreScope names or CoreScope are off, or the fetch fails. |

`usage` reads the `usage` table in `openbot.db`: one row per request that
matched a command trigger (not messages that matched none, and not `test`
dry runs), kept 366 days. Result:

```json
{"tz": "America/Chicago", "from": 1731000000.0, "to": 1731086400.0,
 "label": "Last 24 hours", "bucket": "hour",
 "totals": {"requests": 12, "answered": 10, "skipped": 2},
 "commands": [{"id": "path", "trigger": "!path", "answered": 6, "skipped": 1}],
 "series": [{"t": 1731000000.0, "label": "14:00", "counts": {"path": 2, "ping": 1}}],
 "requesters": [{"name": "bob", "requests": 5}],
 "channels": [{"name": "#bot", "requests": 9}],
 "regions": [{"name": "*", "requests": 9}],
 "skipped": [{"reason": "cooldown", "count": 2}],
 "traffic": {"bucket": "hour",
             "totals": {"scoped": 30, "unscoped": 60, "unknown": 5, "direct": 0,
                        "messages": 95, "nudges": 2, "unscoped_pct": 66.7},
             "series": [{"t": 1731000000.0, "label": "14:00",
                         "counts": {"scoped": 3, "unscoped": 5, "unknown": 0, "direct": 0}}],
             "channels": [{"name": "#chat", "scoped": 20, "unscoped": 40, "unknown": 3,
                           "direct": 0, "nudges": 2, "messages": 63, "unscoped_pct": 66.7}],
             "regions": [{"name": "#tx-dfw", "requests": 25},
                         {"name": "other regions", "requests": 5}]}}
```

`airtime` covers what the bot transmitted (the `tx_log` table, kept 366
days): every reply, follow-up, unscoped reply, announcement, manual send and
advert, as `sent`, `failed` (the companion refused it) or `dropped` (queue
full, or stale after 60 s):

```json
"airtime": {"bucket": "hour",
            "totals": {"sent": 57, "failed": 0, "dropped": 4, "bytes": 3900,
                       "airtime_ms": 25800.0, "unestimated": 0, "share_pct": 0.03},
            "busiest_hour": {"t": 1731099600.0, "label": "Nov 22 22:00",
                             "airtime_ms": 1800.0, "share_pct": 0.05},
            "kinds": [{"kind": "reply", "sent": 29, "failed": 0, "dropped": 1,
                       "bytes": 2000, "airtime_ms": 13000.0}],
            "series": [{"t": 1731000000.0, "label": "14:00", "counts": {"reply": 2}}]}
```

Sizes and airtime are estimates: the size from the text (the companion builds
the packet: header, region codes when scoped, channel hash, MAC and 16-byte
AES blocks over the timestamp, flags and `name: text`), the airtime from that
size with the radio settings the companion reports (frequency, bandwidth,
SF, CR) and `node.preamble_symbols`, using openhop_core's
`calculate_lora_airtime_ms`. A DM along a known route also carries its hop
hashes, which the bot can not see; they are not counted. `unestimated` counts
messages sent before the radio settings were known. `share_pct` is airtime
over the window; `busiest_hour` is the clock hour with the most. Only the
bot's own transmission is counted, not repeaters forwarding it.

Skip reasons are `banned`, `cooldown`, `rate limit`, `out of scope`,
`empty reply` or `other`. In `traffic`, `scoped` is a configured region or
`other`; `unscoped_pct` is unscoped over scoped plus unscoped, leaving out
`unknown` and `direct` (`null` when both are zero). An hour that straddles
the window's start counts in full.

`bucket` is `hour` for windows up to 48 h, else `day`. An unknown range, bad
dates, `from` after `to`, a window over 366 days, or a `from` in the future
comes back as the action's error.

## runtime.json

```json
{
  "id": "openhop.openbot", "version": "1.0.0",
  "timestamp": 1731170000, "started_at": 1731160000,
  "status": {"companion": "connected", "companion_host": "127.0.0.1",
             "companion_port": 5001, "active": true, "node_name": "alice-bot",
             "pubkey": "ab12...", "latitude": 32.9, "longitude": -97.3,
             "radio": {"freq_khz": 910525, "bw_hz": 250000, "sf": 10, "cr": 5,
                       "preamble": 16},
             "config_problems": []},
  "counters": {"rx_messages": 0, "rx_frames": 0, "commands": 0,
               "replies": 0, "skipped": 0, "tx_sent": 0, "tx_dropped": 0,
               "tx_queue": 0},
  "channels": [{"idx": 1, "name": "#bot", "ok": true}],
  "regions_seen": {"#tx-dfw": 12, "*": 40, "?": 3, "direct": 1},
  "regions": {"window_days": 7, "scoped_packets": 5210,
              "watching": ["#tx-dfw", "#tx-fw"],
              "heard": [{"name": "#tx-dfw", "packets": 412,
                         "last_heard": 1731170000, "verified": true}],
              "corescope": {"enabled": true, "fetched_at": 1731160000,
                            "error": null, "error_at": null, "partial": null,
                            "regions": [{"name": "#tx-dfw", "packets": 1203,
                                         "repeaters": 9}]}},
  "activity": [{"ts": 1731170000, "kind": "reply", "channel": "#bot",
                "region": "#tx-dfw", "sender": "bob", "text": "...",
                "detail": "path"}],
  "roster": {"nodes": 120, "repeaters": 40,
             "recent": [{"pubkey": "ab12cd34", "name": "RptA",
                         "type": "repeater", "last_heard": 1731170000,
                         "hops": 2, "snr": 5.5, "latitude": 32.9,
                         "longitude": -97.3}]},
  "builtins": [{"name": "path", "help": "..."}],
  "commands": [{"id": "path", "fires": 3, "last_fired": 1731170000}],
  "auto_bans": [{"sender": "bob", "since": 1731160000.0, "until": 1731246400.0,
                 "reason": "5 refusals by the per-sender cap in 600s"}],
  "update": {"running": "1.7.0", "latest": "1.7.0", "url": "https://github.com/...",
             "available": false, "checked_at": 1731170000, "error": null,
             "auto_state": null | {"version": "1.8.0", "state": "downloading" | "installing"
                                   | "restarting" | "failed", "error": null, "at": 1731170000}},
  "contacts": [{"name": "zach", "pubkey": "<64 hex>"}],
  "notify": {"sent": 3, "dropped": 0},
  "tx": {"airtime_hour_s": 4.2, "budget_s": 36, "yielded": 1, "capped": 0,
         "quiet_waits": 7},
  "openbots": {"slot": 4, "status_at": 1731170000, "load_factor": 1.0,
               "peers": [{"pubkey": "<64 hex>", "name": "SaBot", "version": "2.0.0",
                          "first_seen": 1731100000, "last_seen": 1731170000,
                          "status_ts": 1731169990, "hops": 3, "uptime_s": 86400,
                          "active": true, "airtime_s": 4.2, "budget_s": 36,
                          "replies": 12, "dropped": 0}]},
  "discovery": {"enabled": true, "private_7d": 2, "candidates": 61, "samples": 40,
                "channels": [{"name": "#houston", "source": "onair", "added_by": "bob",
                              "first_heard": 1731100000, "last_heard": 1731170000,
                              "hidden": false, "day": 4, "week": 31}],
                "corescope": {"enabled": true, "attempt_at": 1731160000,
                              "fetched_at": 1731160000, "error": null, "names": 49}},
  "mailbox": {"processed": ["c-..."], "results": {"c-...": {"ok": true}}}
}
```

`regions.heard` lists every region with a count kept (30 days): `packets` is
the last `window_days` UTC days, `last_heard` the latest packet at all.
`verified` is `packets >= 3` and a Poisson tail below 1e-6, with
`scoped_packets / 65536` expected chance matches. `watching` is every region
the bot tests packets against. `corescope.regions` is empty, and `corescope.enabled`
false, when CoreScope or its region list (config `corescope.regions`) is off;
the list is also empty when the cached one came from another base URL.

`activity.kind` is one of `rx`, `reply`, `skip`, `nudge` (an unscoped
reply), `ban` (an automatic ban began or was lifted), `notify` (an operator
notification was queued), `announce`, `tx`, `error`. `contacts` is the
companion's contact list (up to 300), for picking notification admins.
`update` is the bot's own release check; `notify` counts notifications sent
and dropped by the hourly cap since start. `tx.airtime_hour_s` is airtime
used in the last hour; `yielded`, `capped` and `quiet_waits` count replies
left to another bot, frames dropped at the airtime budget and frames that
waited for quiet air since start. `activity` holds the newest 100 entries, newest last.
`roster.recent` holds up to 50 nodes, newest first.

## Updates (openHop's API, not the bot)

The Updates card's check and **Update now** button (Node & companion page, and the notice above every page) call openHop's plugin
updater directly; the bot is not involved and `runtime.json` only matters
for spotting the new version after a restart.

| Call | What the page uses |
|---|---|
| `GET /api/plugins/updates?id=openhop.openbot[&refresh=1]` | `installedVersion`, `latestVersion`, `updateAvailable`, `repository` (null for a wheel install with no recorded repository; the reply then carries a `reason`), `releaseTag`, `releaseUrl`, `releaseNotes` (only when an update is available). openHop caches GitHub's answer for 10 minutes; `refresh=1` skips the cache. |
| `POST /api/plugins/update {"id": "openhop.openbot", "version": "<latestVersion>"}` | Downloads the release's single `.whl`, stops the plugin, installs it, starts it again. Returns `{"plugin": {...status...}}` when done. The version is pinned to the one the user confirmed. |

After the POST, or if it times out (HTTP 502/504, `outcome: "unknown"`, or a
dropped connection), the page polls `runtime.json` until `version` equals the
target and `timestamp` is fresh, then reloads, because the page itself ships
in the new release.
