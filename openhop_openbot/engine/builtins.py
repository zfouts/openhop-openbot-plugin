"""Built-in template functions.

Each takes ``(ctx, arg)`` and returns a short string. ``ctx`` carries the
request (sender, args, channel, region, hop chain, snr), the node's own
state, the local ``store``, and the ``weather`` (Open-Meteo), ``geocoder``
(Nominatim) and optional ``corescope`` (CoreScope) clients. Built-ins run on
a worker thread, so blocking HTTP is fine; they must not touch asyncio. A
built-in that answers later appends ``(after_s, fn)`` to ``ctx["later"]``;
the hub runs ``fn`` on a worker thread ``after_s`` seconds on and sends what
it returns where the reply went.

Built-ins answer from what this one radio has heard:

* ``{path}`` (alias ``{pathbot}``) answers with the hop hashes and, with
  CoreScope configured, a short link to the route on CoreScope's map.
  ``{pathnames}`` resolves the chain to names and distance instead, against
  this node's roster (plus CoreScope's nodes, when configured).
* ``{seen}``, ``{stats}``, ``{top_relays}`` and the rest count only what this
  radio heard.

The exception is ``{mpath}``, which only works with CoreScope: it answers
later with what every CoreScope observer heard of the request (engine/mpath.py).
"""

from __future__ import annotations

import logging
import random
import re
import time
from datetime import datetime
from typing import Any, Dict, List, Optional

from .. import __version__
from . import mpath, pathresolve
from .templates import MAX_TEXT_BYTES, clamp_bytes

log = logging.getLogger("openbot.builtins")

EIGHTBALL = ["it is certain", "without a doubt", "most likely", "outlook good",
             "ask again later", "cannot predict now", "don't count on it",
             "very doubtful", "my sources say no", "signs point to yes"]


def room(ctx: Optional[Dict[str, Any]]) -> int:
    """Text bytes this reply may use: ``ctx["max_bytes"]`` (all its parts, set
    by the engine), else one frame."""
    v = (ctx or {}).get("max_bytes")
    return int(v) if isinstance(v, int) and v > 0 else MAX_TEXT_BYTES


def fits(text: str, ctx: Optional[Dict[str, Any]] = None) -> bool:
    return len(text.encode("utf-8")) <= room(ctx)


def fmt_dist(km: Optional[float], units: str) -> str:
    if km is None:
        return ""
    return ("%.1fkm" % km) if units == "metric" else ("%.1fmi" % (km * 0.621371))


def rel_age(epoch: Optional[float], now: Optional[float] = None) -> str:
    if not epoch:
        return "never"
    d = max(0, (now or time.time()) - epoch)
    if d < 90:
        return "%ds ago" % d
    if d < 5400:
        return "%dm ago" % (d / 60)
    if d < 172800:
        return "%dh ago" % (d / 3600)
    return "%dd ago" % (d / 86400)


def fmt_span(s: float) -> str:
    s = int(max(0, s))
    if s < 3600:
        return "%dm" % (s // 60)
    if s < 86400:
        return "%dh%02dm" % (s // 3600, (s % 3600) // 60)
    return "%dd%02dh" % (s // 86400, (s % 86400) // 3600)


def _arg(ctx: Dict[str, Any], arg: Optional[str]) -> str:
    return (arg if arg is not None else ctx.get("args") or "").strip()


def _now_local(ctx: Dict[str, Any]) -> datetime:
    try:
        from zoneinfo import ZoneInfo

        return datetime.now(ZoneInfo(ctx.get("tz") or "UTC"))
    except Exception:
        return datetime.utcnow()


# ----------------------------------------------------------------- path ----

def _hop_label(hop: Dict[str, Any], width: int) -> str:
    name = hop.get("name")
    if not name:
        return hop["hash"] + ("?" if hop.get("candidates") else "")
    return name[:width] if width else name


ELLIPSIS = "\u2026"


def _path_start(ctx: Dict[str, Any]):
    """The shared start of {path} and {pathnames}.

    Returns (sender, hops_n, hops, reply). A reply that is not None answers
    the request outright: no path info, heard direct, or hashes unavailable."""
    sender = ctx.get("sender") or "?"
    hops_n = ctx.get("hops_n")
    hops = [str(h).lower() for h in ctx.get("hops") or []]
    if hops_n is None:
        return sender, hops_n, hops, "@[%s] no path info on that message" % sender
    if hops_n == 0:
        snr = ctx.get("snr")
        return sender, hops_n, hops, "@[%s] heard you direct, no relays%s" % (
            sender, "" if snr is None else " (snr %s)" % snr)
    if not hops:
        return sender, hops_n, hops, "@[%s] [%dh] hop hashes unavailable for that copy" % (
            sender, hops_n)
    return sender, hops_n, hops, None


def map_link(ctx: Dict[str, Any], hops: List[str]) -> Optional[str]:
    """CoreScope's map view of this request's route, or None without a
    CoreScope URL or a packet hash (the map loads the packet by its hash)."""
    cs, pkt = ctx.get("corescope"), ctx.get("packet_hash")
    if cs is None or not pkt:
        return None
    return "%s/#/map?packet=%s&hops=%s" % (cs.base, str(pkt).upper(), ",".join(hops))


def _fit_hashes(head: str, hops: List[str], link: Optional[str], elide: bool,
                ctx: Optional[Dict[str, Any]] = None) -> Optional[str]:
    """``head h1,h2,... link`` in one frame. With ``elide``, hashes are dropped
    from the middle (first and last kept, joined by an ellipsis) until it fits.
    None when it cannot fit."""
    tail = " " + link if link else ""
    out = "%s %s%s" % (head, ",".join(hops), tail)
    if fits(out, ctx) or not elide:
        return out if fits(out, ctx) else None
    n = len(hops)
    for keep in range(n - 1, 1, -1):
        a = (keep + 1) // 2
        chain = ",".join(hops[:a]) + ELLIPSIS + ",".join(hops[n - (keep - a):])
        out = "%s %s%s" % (head, chain, tail)
        if fits(out, ctx):
            return out
    return None


def fn_path(ctx: Dict[str, Any], arg: Optional[str]) -> str:
    """The request's own RF path: hop count, hop hashes in travel order and,
    with CoreScope configured, a short link to the route on its map.

    Link fallbacks: the short link may cost hashes from the middle of the
    chain; the long URL (no shortener selected, or shortening failed) is used
    only if it fits beside every hash; otherwise the reply goes without a
    link."""
    sender, hops_n, hops, early = _path_start(ctx)
    if early is not None:
        return early
    head = "@[%s] [%dh]" % (sender, hops_n)
    attempts = []
    long_url = map_link(ctx, hops)
    shortener = ctx.get("shortener")
    if long_url and shortener is None:
        attempts.append((long_url, False))
    elif long_url:
        try:
            attempts.append((shortener.shorten(long_url), True))
        except Exception as exc:
            log.warning("link shortening failed, trying the long link: %s", exc)
            attempts.append((long_url, False))
    attempts.append((None, True))
    # a link split across two parts is no link: it has to fit in one
    whole = ctx.get("part_bytes")
    attempts = [(link, elide) for link, elide in attempts
                if link is None or not isinstance(whole, int) or len(link.encode()) <= whole]
    for link, elide in attempts:
        out = _fit_hashes(head, hops, link, elide, ctx)
        if out:
            return out
    return clamp_bytes("%s %s" % (head, ",".join(hops)), room(ctx))


def fn_pathnames(ctx: Dict[str, Any], arg: Optional[str]) -> str:
    """Trace the request's own RF path: hop names, hop count, distance."""
    sender, hops_n, hops, early = _path_start(ctx)
    if early is not None:
        return early
    store = ctx["store"]
    candidates = store.candidates
    if ctx.get("corescope") is not None:
        candidates = _with_corescope(ctx["corescope"], hops, store.candidates)
    res = pathresolve.resolve(
        hops, candidates,
        start=store.position_of(sender),
        end=ctx.get("self_pos"),
    )
    head = "@[%s] [%dh]" % (sender, hops_n)
    km = res.get("total_km")
    if km is not None:
        head += " ~" + fmt_dist(km, ctx.get("units", "imperial"))
    elif res.get("partial_km"):
        head += " >" + fmt_dist(res["partial_km"], ctx.get("units", "imperial"))
    # Widest labels that still fit one frame: full names, then 10, then 6
    # characters, then bare hashes.
    for width in (0, 10, 6):
        chain = ">".join(_hop_label(h, width) for h in res["hops"])
        out = "%s %s" % (head, chain)
        if fits(out, ctx):
            return out
    return clamp_bytes("%s %s" % (head, ">".join(h["hash"] for h in res["hops"])), room(ctx))


def _with_corescope(corescope, hops: List[str], local):
    """The local roster plus CoreScope's candidates for this chain, fetched in
    one request. What this radio heard wins on name, role and recency;
    CoreScope adds the nodes it never heard and fills positions it lacks.
    On any failure, the local roster alone."""
    try:
        remote = corescope.resolve_hops(hops)
    except Exception as exc:
        log.warning("CoreScope lookup failed, resolving from the local roster: %s", exc)
        return local

    def candidates(prefix: str) -> List[Dict[str, Any]]:
        rows = [dict(r) for r in local(prefix) or []]
        mine = {str(r.get("pubkey") or "").lower(): r for r in rows}
        for c in remote.get(prefix) or []:
            row = mine.get(c["pubkey"])
            if row is None:
                rows.append(dict(c))
                continue
            if (row.get("lat") is None or row.get("lon") is None) and c["lat"] is not None:
                row["lat"], row["lon"] = c["lat"], c["lon"]
            if not row.get("name") and c["name"]:
                row["name"] = c["name"]
        return rows

    return candidates


def fn_mpath(ctx: Dict[str, Any], arg: Optional[str]) -> str:
    """Acknowledge now, and queue the CoreScope lookup that answers later.

    Empty without CoreScope, so the command stays silent (and `{help}` leaves
    it out) until CoreScope is turned on. Needs the request frame's packet
    hash, which is what CoreScope files every copy under."""
    cs = ctx.get("corescope")
    if cs is None:
        return ""
    sender = ctx.get("sender") or "?"
    pkt, later = ctx.get("packet_hash"), ctx.get("later")
    if not pkt or later is None:
        return "@[%s] can't trace that copy: no packet hash" % sender
    wait = mpath.wait_s(ctx.get("cfg") or {})
    if not ctx.get("_mpath_queued"):
        ctx["_mpath_queued"] = True
        shortener = ctx.get("shortener")
        whole = ctx.get("part_bytes")
        later.append((wait, lambda: mpath.report(cs, shortener, sender, pkt, part_bytes=whole)))
    return mpath.ack(sender, wait)


TOOK_MAX_S = 3600


def fn_took(ctx: Dict[str, Any], arg: Optional[str]) -> str:
    """Seconds from the sender's own timestamp on the message to when this
    node heard it, to one decimal.

    The sender's timestamp is whole seconds from the sender's clock, so this
    is good to about a second. "?" when there is no timestamp, or when the
    sender's clock is plainly wrong: ahead of ours, or over an hour behind."""
    sent, heard = ctx.get("sent_ts"), ctx.get("heard_at")
    if not sent or heard is None:
        return "?"
    took = float(heard) - float(sent)
    if took < 0 or took > TOOK_MAX_S:
        return "?"
    return "%.1f" % took


def fn_route(ctx: Dict[str, Any], arg: Optional[str]) -> str:
    hops = ctx.get("hops") or []
    if ctx.get("hops_n") == 0:
        return "direct"
    return ">".join(hops) if hops else "?"


# --------------------------------------------------------------- roster ----

def fn_seen(ctx, arg):
    name = _arg(ctx, arg)
    if not name:
        return "seen who?"
    row = ctx["store"].find_name(name)
    if not row:
        return "no node matching '%s'" % name[:24]
    extra = ""
    if row.get("last_hops") is not None:
        extra = " %dh" % row["last_hops"]
    return "%s (%s) %s%s" % (row["name"], row["type"] or "?", rel_age(row["last_heard"]), extra)


def fn_whois(ctx, arg):
    h = _arg(ctx, arg).lower()
    if not re.fullmatch(r"[0-9a-f]{2,8}", h):
        return "whois <hex-prefix>"
    names = ctx["store"].whois(h)
    return ", ".join(names) if names else h + ": no match"


def fn_stats(ctx, arg):
    c = ctx["store"].counts()
    return "%d nodes / %d repeaters / %d msgs 24h" % (c["nodes"], c["repeaters"], c["msgs24"])


def fn_online(ctx, arg):
    since = int(time.time()) - 3600
    s = ctx["store"]
    return "%d nodes heard in 1h (%d repeaters)" % (
        s.heard_since(since), s.heard_since(since, "repeater"))


def fn_new_nodes(ctx, arg):
    names = ctx["store"].new_since(int(time.time()) - 86400)
    if not names:
        return "no new nodes in 24h"
    return clamp_bytes("new 24h: " + ", ".join(names), room(ctx) - 20)


def fn_lastmsg(ctx, arg):
    name = _arg(ctx, arg)
    if not name:
        return "lastmsg who?"
    m = ctx["store"].last_msg(name)
    if not m:
        return "nothing heard from '%s'" % name[:24]
    return clamp_bytes("%s %s in %s: %s" % (m["sender"], rel_age(m["ts"]), m["channel"], m["text"]),
                       room(ctx))


def fn_top_talkers(ctx, arg):
    n = min(int(arg), 5) if (arg or "").strip().isdigit() else 3
    rows = ctx["store"].top_talkers(int(time.time()) - 86400, n)
    return " / ".join("%s(%d)" % r for r in rows) if rows else "no traffic 24h"


def fn_top_relays(ctx, arg):
    n = min(int(arg), 5) if (arg or "").strip().isdigit() else 3
    rows = ctx["store"].top_relays(int(time.time()) - 86400, n)
    return " / ".join("%s(%d)" % r for r in rows) if rows else "no relay data"


# -------------------------------------------------------------- weather ----

WX_USAGE = "wx <zip, city or place>"


def fn_forecast(ctx, arg):
    """`!wx 76131` / `!wx Karlsruhe` / `!wx 32.9,-97.3`: Open-Meteo forecast there."""
    w, geo = ctx.get("weather"), ctx.get("geocoder")
    if w is None or geo is None:
        return "weather disabled"
    q = _arg(ctx, arg)
    if not q:
        return WX_USAGE
    try:
        place = geo.lookup(q)
    except Exception:
        return "location lookup unavailable, try later"
    if place is None:
        return "couldn't find '%s'" % q[:32]
    from ..services.openmeteo import pick_units

    wcfg = (ctx.get("cfg") or {}).get("weather") or {}
    units = pick_units(wcfg.get("units") or "auto", place.country, ctx.get("units") or "metric")
    out = w.forecast_text(place.lat, place.lon, units=units,
                          limit_bytes=room(ctx) - len(place.label.encode()) - 2)
    return "%s: %s" % (place.label, out)


# -------------------------------------------------------------- utility ----

def fn_roll(ctx, arg):
    a = _arg(ctx, arg).lower() or "1d6"
    m = re.fullmatch(r"(\d{0,2})d(\d{1,4})", a)
    if m:
        n, sides = int(m.group(1) or 1), int(m.group(2))
        if not 1 <= n <= 20 or sides < 2:
            return "roll NdM (N<=20)"
        rolls = [random.randint(1, sides) for _ in range(n)]
        return "%s: %s" % (a, rolls[0] if n == 1 else "%s = %d" % (
            "+".join(map(str, rolls)), sum(rolls)))
    if a.isdigit() and int(a) >= 2:
        return str(random.randint(1, int(a)))
    return "roll NdM or roll N"


def fn_pick(ctx, arg):
    a = _arg(ctx, arg)
    opts = [o.strip() for o in (a.split(",") if "," in a else a.split()) if o.strip()]
    return random.choice(opts) if opts else "pick a, b, c"


def needs_corescope(cmd: Dict[str, Any]) -> bool:
    return "{mpath" in str(cmd.get("reply") or "")


def fn_help(ctx, arg):
    off = ctx.get("corescope") is None
    cmds = [c.get("trigger", "") for c in ctx.get("commands") or []
            if c.get("trigger") and not (off and needs_corescope(c))]
    if not cmds:
        return "no commands"
    out = "cmds: " + " ".join(cmds)
    return out if fits(out, ctx) else clamp_bytes(out, room(ctx))


def fn_uptime(ctx, arg):
    return "up " + fmt_span(time.time() - (ctx.get("started_at") or time.time()))


def _fit_parts(head: str, parts: List[str]) -> str:
    """``head`` and as many of ``parts`` (most important first) as fit one frame."""
    while parts:
        out = head + ", ".join(parts)
        if fits(out):
            return out
        parts = parts[:-1]
    return clamp_bytes(head.rstrip(", "))


def fn_region_check(ctx, arg):
    """How the request was scoped, as the radio heard it: a configured region,
    a region this node does not know, no region (a plain flood), a direct
    route, or not known because the packet was not matched."""
    head = "@[%s] " % (ctx.get("sender") or "?")
    scope = ctx.get("scope") or "?"
    if scope == "direct":
        return head + "heard on a direct route: no region applies"
    if scope == "*":
        for body in ("heard with no region: every repeater passes it on, across the whole "
                     "mesh. Set a region in your app to keep it local",
                     "heard with no region: it floods the whole mesh. Set a region to keep "
                     "it local", "heard with no region"):
            if fits(head + body):
                return head + body
    if scope == "?":
        return clamp_bytes(head + "couldn't tell: your message wasn't matched to the "
                           "packet the radio heard")
    if scope == "other":
        known = [str(r) for r in (ctx.get("cfg") or {}).get("regions") or []]
        body = "heard with a region this bot doesn't know"
        if known and fits(head + body + " (it knows %s)" % ", ".join(known)):
            body += " (it knows %s)" % ", ".join(known)
        return clamp_bytes(head + body)
    return clamp_bytes(head + "heard with region %s: only repeaters that carry it pass it "
                       "on" % scope)


def fn_me(ctx, arg):
    """What this node knows about the sender: how this message arrived, their
    adverts (first and last heard), where they are relative to this node, and
    how many messages it heard from them in 24 h. A DM sender is looked up by
    key, a channel sender by exact name; several nodes with that name are
    flagged, since the details are then the newest one's."""
    sender = ctx.get("sender") or "?"
    store = ctx["store"]
    head = "@[%s] " % sender
    parts: List[str] = []
    hops, snr = ctx.get("hops_n"), ctx.get("snr")
    if hops is not None:
        route = "direct" if hops == 0 else "%d hop%s" % (hops, "" if hops == 1 else "s")
        parts.append("this msg %s%s" % (route, "" if snr is None else ", SNR %s" % snr))
    prefix = ctx.get("sender_prefix") or b""
    rows = store.nodes_with_key(bytes(prefix).hex()) if prefix else store.nodes_named(sender)
    if rows:
        row = rows[0]
        keys = {r["pubkey"] for r in rows}
        if not prefix and len(keys) > 1:
            parts.append("%d nodes use this name" % len(keys))
        if (row.get("adverts") or 0) > 1 and row["first_heard"] != row["last_heard"]:
            parts.append("first advert %s, last %s" % (rel_age(row["first_heard"]),
                                                       rel_age(row["last_heard"])))
        else:
            parts.append("advert heard %s" % rel_age(row["last_heard"]))
        here = ctx.get("self_pos")
        if row.get("lat") is not None and row.get("lon") is not None:
            if here:
                km = pathresolve.haversine_km(here[0], here[1], row["lat"], row["lon"])
                parts.append("%s from here" % fmt_dist(km, ctx.get("units", "imperial")))
            else:
                parts.append("position on file")
        else:
            parts.append("no position in your adverts")
    else:
        parts.append("no advert from you heard yet")
    parts.append("%d msgs in 24h" % store.msg_count(sender, int(time.time()) - 86400))
    return _fit_parts(head, parts)


ABOUT_LINK = "github.com/zfouts/openhop-openbot-plugin"


def _help_trigger(ctx: Dict[str, Any]) -> Optional[str]:
    """Trigger of the first enabled command whose reply uses {help}."""
    for c in ctx.get("commands") or []:
        trig = str(c.get("trigger") or "").strip()
        if trig and re.search(r"\{help\b", str(c.get("reply") or "")):
            return trig
    return None


def fn_about(ctx, arg):
    """What is answering: OpenBot and its version, uptime, the help command
    (when one is on) and the repository. When that is too long for one
    message, uptime goes first, then the help pointer, then the link."""
    head = "OpenBot %s: MeshCore command bot for openHop Repeater." % __version__
    started = ctx.get("started_at")
    up = " Up %s." % fmt_span(time.time() - started) if started else ""
    trig = _help_trigger(ctx)
    hint = " %s for commands." % trig if trig else ""
    link = " " + ABOUT_LINK
    for out in (head + up + hint + link, head + hint + link, head + link, head):
        if fits(out):
            return out
    return clamp_bytes(head)


def _ctx(key: str, default: str = ""):
    def fn(ctx, arg):
        v = ctx.get(key)
        return default if v is None else str(v)
    return fn


def _channel_admin(ctx) -> bool:
    """A DM from a key in ``admins`` or ``discovery.admins``. Only a DM counts:
    anyone can take an admin's name on a channel, not their key."""
    prefix = bytes(ctx.get("sender_prefix") or b"").hex()
    if ctx.get("channel") != "dm" or len(prefix) < 12:
        return False
    cfg = ctx.get("cfg") or {}
    keys = list((cfg.get("discovery") or {}).get("admins") or [])
    keys += [a.get("pubkey") for a in cfg.get("admins") or [] if isinstance(a, dict)]
    return any(str(k or "").lower().startswith(prefix) for k in keys)


CHANNELS_ON_AIR = 5             # the busiest; the page lists them all


def fn_channels(ctx, arg):
    """`!channel`: hashtag channels heard nearby. `!channel add #name` (anyone)
    and `!channel del #name` (admins, by DM). See mesh/discovery.py."""
    d = ctx.get("discovery")
    if d is None or not d.enabled:
        return "channel discovery is off"
    words = _arg(ctx, arg).split()
    if not words:
        names = d.on_air_names()[:CHANNELS_ON_AIR]
        if not names:
            return "no channels heard yet"
        if not d.has_remote:
            return "channels heard here: " + ", ".join(n for n, _ in names)
        mark = any(here for _, here in names)
        return "channels: " + ", ".join(n + ("*" if here else "") for n, here in names) \
            + (" (* heard here)" if mark else "")
    verb, name = words[0].lower(), (words[1] if len(words) > 1 else "")
    admin, dry = _channel_admin(ctx), bool(ctx.get("dry_run"))
    if verb == "add":
        status, name, n = d.suggest(name, "onair", by=str(ctx.get("sender") or ""),
                                    admin=admin, dry=dry)
        return {
            "listed": (
                "%s: would list it, %d heard" if dry else "%s: listed, %d heard"
            ) % (name, n),
            "already": "%s: already listed" % name,
            "shown": "%s: %s" % (name, "would show it" if dry else "shown"),
            "pending": "%s: not heard yet, will list it when I do" % name,
        }.get(status, "%s: not a channel name" % name)
    if verb in ("del", "hide", "rm"):
        if not admin:
            return "admins only, by DM"
        if dry:
            return "%s: would hide it" % name
        return "%s: %s" % (name, "hidden" if d.hide(name) else "not listed")
    return "!channel, !channel add #name, !channel del #name"


def fn_openbots(ctx, arg):
    """The OpenBots whose signed status was heard on #openbot in the last 7 days,
    this one first."""
    peers = ctx.get("peers")
    me = str(ctx.get("gateway") or "this bot")
    items = ["%s %s (me)" % (me, __version__)]
    if peers is not None:
        for r in peers.recent():
            items.append("%s %s" % (r["name"], r["version"]))
    return "openbots: " + ", ".join(items)


def fn_region_tag(ctx, arg):
    r = ctx.get("region") or ""
    return " [%s]" % r if r.startswith(("#", "$")) else ""


BUILTINS = {
    # request context
    "sender": _ctx("sender"),
    "args": _ctx("args"),
    "channel": _ctx("channel"),
    "region": _ctx("region"),
    "region_tag": fn_region_tag,
    "gateway": _ctx("gateway"),
    "snr": _ctx("snr", "?"),
    "rssi": _ctx("rssi", "?"),
    "hops": _ctx("hops_n", "?"),
    "time": lambda ctx, a: _now_local(ctx).strftime("%H:%M %Z").strip(),
    "date": lambda ctx, a: _now_local(ctx).strftime("%Y-%m-%d"),
    # path
    "path": fn_path,
    "pathbot": fn_path,
    "pathnames": fn_pathnames,
    "mpath": fn_mpath,
    "took": fn_took,
    "route": fn_route,
    # roster
    "seen": fn_seen,
    "whois": fn_whois,
    "stats": fn_stats,
    "online": fn_online,
    "new_nodes": fn_new_nodes,
    "lastmsg": fn_lastmsg,
    "top_talkers": fn_top_talkers,
    "top_relays": fn_top_relays,
    # weather
    "forecast": fn_forecast,
    "wx": fn_forecast,
    # utility
    "roll": fn_roll,
    "pick": fn_pick,
    "8ball": lambda ctx, a: random.choice(EIGHTBALL),
    "help": fn_help,
    "uptime": fn_uptime,
    "version": lambda ctx, a: "openbot " + __version__,
    "about": fn_about,
    "region_check": fn_region_check,
    "me": fn_me,
    "channels": fn_channels,
    "openbots": fn_openbots,
}

HELP = {
    "sender": "Name of whoever sent the command",
    "args": "Text after the trigger",
    "channel": "Channel the request arrived on ('dm' for direct)",
    "region": "Region it arrived under: #name, * (unscoped), ? or direct",
    "region_tag": "' [#name]' when the request was region-scoped, else empty",
    "gateway": "This bot's node name",
    "snr": "SNR the request was heard at",
    "rssi": "RSSI the request was heard at",
    "hops": "Hop count of the request",
    "time": "Local time (node timezone)",
    "date": "Local date",
    "path": "Hop count and hop hashes of the request (!path); with CoreScope configured,"
            " plus a short link to the route on its map",
    "pathbot": "Alias of {path}",
    "pathnames": "Resolve the request's hop chain to names + distance; with CoreScope"
                 " configured, against every node it has heard",
    "mpath": "Needs CoreScope (silent without it): acknowledges, then after"
             " corescope.mpath_wait_s answers with every route the request took to"
             " CoreScope's observers and a short link to the packet",
    "took": "Seconds from the sender's message timestamp to when this node heard it"
            " (? if the sender's clock is off)",
    "route": "Raw hop hash chain, e.g. a1b2>c3d4",
    "seen": "{seen NAME}: when a node was last heard",
    "whois": "{whois HEX}: node names for a hop hash prefix",
    "stats": "Nodes, repeaters and messages heard in 24h",
    "online": "Nodes heard in the last hour",
    "new_nodes": "Nodes first heard in 24h",
    "lastmsg": "{lastmsg NAME}: last thing a node said",
    "top_talkers": "{top_talkers N}: busiest senders, 24h",
    "top_relays": "{top_relays N}: busiest relays in heard paths, 24h",
    "forecast": "{forecast PLACE}: Open-Meteo forecast for a postal code, city or lat,lon"
                " anywhere (!wx 76131, !wx Karlsruhe)",
    "wx": "Alias of {forecast}",
    "roll": "{roll 2d6} or {roll 100}",
    "pick": "{pick a, b, c}: choose one",
    "8ball": "Magic 8-ball",
    "help": "List enabled command triggers",
    "uptime": "Bot uptime",
    "version": "Plugin version",
    "about": "What this bot is: OpenBot version, uptime, the help command and a link"
             " to the repository",
    "region_check": "Whether the request carried a region, as the radio heard it (!region)",
    "openbots": "The OpenBots heard on #openbot in the last 7 days, with their versions"
                " (!openbots)",
    "channels": "Hashtag channels heard nearby, busiest first (!channel); 'add #name' tries"
                " a name (anyone), 'del #name' hides one (discovery admins, by DM)",
    "me": "What this bot knows about the sender: this message's hops and SNR, their"
          " adverts, distance, and messages in 24h (!me)",
}


def builtin_help() -> List[Dict[str, str]]:
    return [{"name": k, "help": HELP.get(k, "")} for k in BUILTINS]
