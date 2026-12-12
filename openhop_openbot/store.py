"""Local state: who this node has heard, what was said, and command cooldowns.

The bot only knows what its own radio has heard, so it keeps a small SQLite
roster built from verified adverts, the companion's contact table and channel
traffic.

One connection, shared across the event loop and the worker threads that
render templates, serialised by a lock. Every method is short; nothing holds
the lock across I/O.
"""

from __future__ import annotations

import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

SCHEMA = """
CREATE TABLE IF NOT EXISTS nodes (
    pubkey      TEXT PRIMARY KEY,      -- lowercase hex, full 64 chars when known
    name        TEXT NOT NULL DEFAULT '',
    type        TEXT NOT NULL DEFAULT 'unknown',
    lat         REAL,
    lon         REAL,
    first_heard INTEGER NOT NULL,
    last_heard  INTEGER NOT NULL,
    last_snr    REAL,
    last_hops   INTEGER,
    last_path   TEXT,
    adverts     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS nodes_name ON nodes (name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS nodes_heard ON nodes (last_heard);

CREATE TABLE IF NOT EXISTS msgs (
    id       INTEGER PRIMARY KEY,
    ts       INTEGER NOT NULL,
    channel  TEXT NOT NULL,            -- '#bot', or 'dm'
    sender   TEXT NOT NULL,
    text     TEXT NOT NULL,
    region   TEXT,
    hops_n   INTEGER,
    path     TEXT
);
CREATE INDEX IF NOT EXISTS msgs_ts ON msgs (ts);
CREATE INDEX IF NOT EXISTS msgs_sender ON msgs (sender COLLATE NOCASE, ts);

-- Relay adjacency seen in hop chains: a forwarded b (hash prefixes).
CREATE TABLE IF NOT EXISTS edges (
    a     TEXT NOT NULL,
    b     TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    last  INTEGER NOT NULL,
    PRIMARY KEY (a, b)
);

CREATE TABLE IF NOT EXISTS fires (
    cmd_id     TEXT NOT NULL,
    scope      TEXT NOT NULL,
    last_fired REAL NOT NULL,
    PRIMARY KEY (cmd_id, scope)
);

CREATE TABLE IF NOT EXISTS usage (
    id      INTEGER PRIMARY KEY,
    ts      REAL NOT NULL,        -- epoch seconds the request was heard
    cmd_id  TEXT NOT NULL,
    outcome TEXT NOT NULL,        -- 'answered' | 'skipped'
    reason  TEXT,                 -- skip category, NULL when answered
    channel TEXT NOT NULL,        -- '#bot' etc., or 'dm'
    region  TEXT,
    sender  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_ts ON usage (ts);

-- Channel messages heard, per hour, channel and how they were scoped.
CREATE TABLE IF NOT EXISTS traffic (
    hour    INTEGER NOT NULL,     -- epoch seconds // 3600
    channel TEXT NOT NULL,
    scope   TEXT NOT NULL,        -- '#region', 'other', '*', '?' or 'direct'
    count   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (hour, channel, scope)
);

-- Answered requests per sender, for the per-sender burst cap.
CREATE TABLE IF NOT EXISTS hits (
    id     INTEGER PRIMARY KEY,
    sender TEXT NOT NULL,         -- lowercase
    ts     REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS hits_sender ON hits (sender, ts);

-- Requests refused by a rate limit, for automatic bans.
CREATE TABLE IF NOT EXISTS strikes (
    id     INTEGER PRIMARY KEY,
    sender TEXT NOT NULL,         -- lowercase
    ts     REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS strikes_sender ON strikes (sender, ts);

CREATE TABLE IF NOT EXISTS auto_bans (
    sender TEXT PRIMARY KEY,      -- lowercase
    since  REAL NOT NULL,
    until  REAL NOT NULL,
    reason TEXT
);

-- Replies sent to senders heard unscoped, for the per-sender and channel caps.
CREATE TABLE IF NOT EXISTS nudges (
    id      INTEGER PRIMARY KEY,
    ts      REAL NOT NULL,
    channel TEXT NOT NULL,        -- normalised: lowercase, no leading '#'
    sender  TEXT NOT NULL         -- lowercase
);
CREATE INDEX IF NOT EXISTS nudges_channel ON nudges (channel, ts);

-- Everything the bot transmitted, or meant to.
CREATE TABLE IF NOT EXISTS tx_log (
    id         INTEGER PRIMARY KEY,
    ts         REAL NOT NULL,
    kind       TEXT NOT NULL,     -- reply, follow-up, nudge, announce, send, advert
    channel    TEXT NOT NULL,     -- '#bot' etc., 'dm', or '' for an advert
    bytes      INTEGER NOT NULL,  -- estimated size on air
    airtime_ms REAL,              -- estimated time on air; NULL when not sent or radio unknown
    outcome    TEXT NOT NULL      -- 'sent', 'failed' (companion refused) or 'dropped'
);
CREATE INDEX IF NOT EXISTS tx_log_ts ON tx_log (ts);

-- Scoped packets this radio heard, per UTC day and region. Each packet counts
-- once, however many relays repeat it. region '' counts every scoped packet,
-- matched or not: it sets how many matches chance alone would produce.
CREATE TABLE IF NOT EXISTS region_heard (
    day     INTEGER NOT NULL,     -- epoch seconds // 86400
    region  TEXT NOT NULL,        -- '#name', or '' for all scoped packets
    packets INTEGER NOT NULL DEFAULT 0,
    last    REAL NOT NULL,        -- when the latest one was heard
    PRIMARY KEY (day, region)
);

-- Channel discovery (mesh/discovery.py). Hashtag channels confirmed by
-- decrypting a packet heard; never any message text.
CREATE TABLE IF NOT EXISTS chan_found (
    name        TEXT PRIMARY KEY, -- '#name', as it decrypts
    source      TEXT NOT NULL,    -- builtin, operator, corescope, chat, onair
    added_by    TEXT NOT NULL DEFAULT '',
    first_heard REAL NOT NULL,
    last_heard  REAL NOT NULL,
    hidden      INTEGER NOT NULL DEFAULT 0,
    notified    INTEGER NOT NULL DEFAULT 0
);
-- Packets heard per hour and channel: '#name', 'slot:<name>' or '?xx' (hash byte).
CREATE TABLE IF NOT EXISTS chan_heard (
    hour    INTEGER NOT NULL,
    name    TEXT NOT NULL,
    packets INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (hour, name)
);
-- Payloads on channels not known yet, to test candidate names against.
CREATE TABLE IF NOT EXISTS chan_samples (
    id      INTEGER PRIMARY KEY,
    hash    INTEGER NOT NULL,
    payload BLOB NOT NULL,
    ts      REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS chan_samples_hash ON chan_samples (hash);
-- Other OpenBots, from their signed status on #openbot (engine/peers.py).
DROP TABLE IF EXISTS openbot_peers;
CREATE TABLE IF NOT EXISTS openbot_bots (
    pubkey     TEXT PRIMARY KEY,  -- verified: the status was signed by this key
    name       TEXT NOT NULL,     -- from its advert, when heard
    version    TEXT NOT NULL,
    first_seen REAL NOT NULL,
    last_seen  REAL NOT NULL,
    status_ts  REAL NOT NULL,     -- the time inside the status
    hops       INTEGER,
    uptime_s   INTEGER NOT NULL,
    active     INTEGER NOT NULL,
    airtime_s  REAL NOT NULL,
    budget_s   INTEGER NOT NULL,
    replies    INTEGER NOT NULL,
    dropped    INTEGER NOT NULL
);
-- Small facts the bot keeps across restarts.
CREATE TABLE IF NOT EXISTS kv (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
-- Names hidden that the radio never confirmed (CoreScope's list).
CREATE TABLE IF NOT EXISTS chan_hidden (
    name TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS chan_names (
    name     TEXT PRIMARY KEY,
    source   TEXT NOT NULL,
    added_by TEXT NOT NULL DEFAULT '',
    ts       REAL NOT NULL
);
"""

MSG_RETENTION_S = 7 * 86400
EDGE_RETENTION_S = 14 * 86400
NODE_RETENTION_S = 60 * 86400
USAGE_RETENTION_S = 366 * 86400
TRAFFIC_RETENTION_S = 366 * 86400
LIMIT_RETENTION_S = 2 * 86400       # hits and strikes: longer than any limit window
REGION_RETENTION_S = 30 * 86400


def _row(r: sqlite3.Row) -> Dict[str, Any]:
    return {k: r[k] for k in r.keys()}


class Store:
    def __init__(self, path: str | Path = ":memory:"):
        self._lock = threading.RLock()
        self._db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self._db.row_factory = sqlite3.Row
        with self._lock:
            self._db.execute("PRAGMA journal_mode=WAL")
            self._db.executescript(SCHEMA)

    def close(self) -> None:
        with self._lock:
            self._db.close()

    def _q(self, sql: str, args: Iterable[Any] = ()) -> List[sqlite3.Row]:
        with self._lock:
            return self._db.execute(sql, tuple(args)).fetchall()

    def _x(self, sql: str, args: Iterable[Any] = ()) -> int:
        with self._lock:
            return self._db.execute(sql, tuple(args)).rowcount

    # ------------------------------------------------------------ roster ----

    def upsert_node(
        self,
        pubkey: str,
        *,
        name: str = "",
        type: str = "unknown",
        lat: Optional[float] = None,
        lon: Optional[float] = None,
        heard: Optional[int] = None,
        snr: Optional[float] = None,
        hops: Optional[int] = None,
        path: Optional[str] = None,
        advert: bool = False,
    ) -> None:
        """Insert or refresh a node. Empty/None fields never erase known ones.

        (0, 0) is "no position" in MeshCore, never a real fix.
        """
        pubkey = (pubkey or "").lower()
        if not pubkey:
            return
        if lat is not None and lon is not None and abs(lat) < 1e-6 and abs(lon) < 1e-6:
            lat = lon = None
        now = int(heard or time.time())
        self._x(
            """INSERT INTO nodes (pubkey, name, type, lat, lon, first_heard, last_heard,
                                  last_snr, last_hops, last_path, adverts)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT (pubkey) DO UPDATE SET
                 name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE nodes.name END,
                 type = CASE WHEN excluded.type <> 'unknown' THEN excluded.type
                             ELSE nodes.type END,
                 lat = COALESCE(excluded.lat, nodes.lat),
                 lon = COALESCE(excluded.lon, nodes.lon),
                 last_heard = MAX(nodes.last_heard, excluded.last_heard),
                 last_snr = COALESCE(excluded.last_snr, nodes.last_snr),
                 last_hops = COALESCE(excluded.last_hops, nodes.last_hops),
                 last_path = COALESCE(excluded.last_path, nodes.last_path),
                 adverts = nodes.adverts + excluded.adverts""",
            (pubkey, name or "", type or "unknown", lat, lon, now, now, snr, hops, path,
             1 if advert else 0),
        )

    def candidates(self, prefix: str) -> List[Dict[str, Any]]:
        """Nodes whose pubkey starts with a hop hash, for the path resolver."""
        prefix = prefix.lower()
        rows = self._q(
            """SELECT pubkey, name, type, lat, lon, last_heard FROM nodes
               WHERE substr(pubkey, 1, ?) = ? ORDER BY last_heard DESC LIMIT 50""",
            (len(prefix), prefix),
        )
        return [_row(r) for r in rows]

    def find_name(self, needle: str) -> Optional[Dict[str, Any]]:
        """Best node whose name contains ``needle``: exact match first, then newest."""
        needle = needle.strip()
        if not needle:
            return None
        rows = self._q(
            """SELECT * FROM nodes WHERE name LIKE '%' || ? || '%' ESCAPE '\\'
               ORDER BY (lower(name) = lower(?)) DESC, last_heard DESC LIMIT 1""",
            (needle.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_"), needle),
        )
        return _row(rows[0]) if rows else None

    def nodes_named(self, name: str) -> List[Dict[str, Any]]:
        """Every node with exactly this name (ignoring case), newest first."""
        rows = self._q("SELECT * FROM nodes WHERE name = ? COLLATE NOCASE "
                       "ORDER BY last_heard DESC LIMIT 10", (name.strip(),))
        return [_row(r) for r in rows]

    def nodes_with_key(self, prefix: str) -> List[Dict[str, Any]]:
        """Every node whose public key starts with ``prefix`` (hex), newest first."""
        prefix = prefix.lower()
        rows = self._q("SELECT * FROM nodes WHERE substr(pubkey, 1, ?) = ? "
                       "ORDER BY last_heard DESC LIMIT 10", (len(prefix), prefix))
        return [_row(r) for r in rows]

    def msg_count(self, sender: str, since: int) -> int:
        (n,) = self._q("SELECT count(*) FROM msgs WHERE sender = ? COLLATE NOCASE AND ts >= ?",
                       (sender.strip(), since))[0]
        return int(n)

    def position_of(self, name: str) -> Optional[tuple[float, float]]:
        """A node's position by exact name, only when exactly one pubkey has it.

        Two nodes sharing a name would let one steer the other's distance.
        """
        if not name:
            return None
        rows = self._q(
            "SELECT lat, lon FROM nodes WHERE name = ? COLLATE NOCASE", (name,)
        )
        if len(rows) != 1 or rows[0]["lat"] is None:
            return None
        return (rows[0]["lat"], rows[0]["lon"])

    def whois(self, prefix: str, limit: int = 3) -> List[str]:
        rows = self._q(
            """SELECT DISTINCT name FROM nodes WHERE substr(pubkey, 1, ?) = ? AND name <> ''
               ORDER BY last_heard DESC LIMIT ?""",
            (len(prefix), prefix.lower(), limit),
        )
        return [r["name"] for r in rows]

    def recent_nodes(self, limit: int = 50) -> List[Dict[str, Any]]:
        rows = self._q(
            "SELECT * FROM nodes ORDER BY last_heard DESC LIMIT ?", (limit,)
        )
        return [_row(r) for r in rows]

    # sort key -> column; NULLs (never heard of) always last
    NODE_SORTS = {"name": "lower(name)", "type": "type", "last": "last_heard",
                  "first": "first_heard", "hops": "last_hops", "snr": "last_snr",
                  "adverts": "adverts"}

    def search_nodes(self, q: str = "", type: str = "", sort: str = "last", offset: int = 0,
                     limit: int = 100, desc: Optional[bool] = None) -> Dict[str, Any]:
        """Every node known, filtered by name or key (``q``) and ``type``, a page
        at a time: ``{nodes, total, offset, limit, types}`` (types: counts per
        type for the search, before the type filter)."""
        limit = max(1, min(int(limit or 100), 200))
        offset = max(0, int(offset or 0))
        where, args = [], []
        q = str(q or "").strip().lower()
        if q:
            esc = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            where.append("(lower(name) LIKE ? ESCAPE '\\' OR pubkey LIKE ? ESCAPE '\\')")
            args += ["%" + esc + "%", esc + "%"]
        base = (" WHERE " + " AND ".join(where)) if where else ""
        types = {r["type"]: r["n"] for r in self._q(
            "SELECT type, count(*) AS n FROM nodes%s GROUP BY type" % base, args)}
        if type:
            where.append("type = ?")
            args.append(str(type))
        cond = (" WHERE " + " AND ".join(where)) if where else ""
        if sort not in self.NODE_SORTS:
            sort, desc = "last", True
        if desc is None:                # newest and most first by default, names A-Z
            desc = sort in ("last", "adverts")
        col = self.NODE_SORTS[sort]
        order = "%s IS NULL, %s %s, lower(name), pubkey" % (col, col, "DESC" if desc else "ASC")
        total = self._q("SELECT count(*) AS n FROM nodes" + cond, args)[0]["n"]
        rows = self._q("SELECT * FROM nodes%s ORDER BY %s LIMIT ? OFFSET ?" % (cond, order),
                       args + [limit, offset])
        return {"nodes": [_row(r) for r in rows], "total": total, "offset": offset,
                "limit": limit, "types": types}

    def counts(self) -> Dict[str, int]:
        r = self._q(
            """SELECT (SELECT count(*) FROM nodes) AS nodes,
                      (SELECT count(*) FROM nodes WHERE type = 'repeater') AS repeaters,
                      (SELECT count(*) FROM msgs WHERE ts > ?) AS msgs24""",
            (int(time.time()) - 86400,),
        )[0]
        return {"nodes": r["nodes"], "repeaters": r["repeaters"], "msgs24": r["msgs24"]}

    def heard_since(self, since: int, type: Optional[str] = None) -> int:
        if type:
            return self._q(
                "SELECT count(*) AS n FROM nodes WHERE last_heard >= ? AND type = ?",
                (since, type),
            )[0]["n"]
        return self._q("SELECT count(*) AS n FROM nodes WHERE last_heard >= ?", (since,))[0]["n"]

    def new_since(self, since: int) -> List[str]:
        rows = self._q(
            """SELECT name FROM nodes WHERE first_heard >= ? AND name <> ''
               ORDER BY first_heard DESC LIMIT 10""",
            (since,),
        )
        return [r["name"] for r in rows]

    # ------------------------------------------------------------- traffic --

    def record_msg(
        self,
        *,
        channel: str,
        sender: str,
        text: str,
        region: Optional[str] = None,
        hops_n: Optional[int] = None,
        path: Optional[str] = None,
        ts: Optional[int] = None,
    ) -> None:
        self._x(
            """INSERT INTO msgs (ts, channel, sender, text, region, hops_n, path)
               VALUES (?,?,?,?,?,?,?)""",
            (int(ts or time.time()), channel, sender, text, region, hops_n, path),
        )

    def record_usage(
        self,
        *,
        ts: float,
        cmd_id: str,
        outcome: str,
        reason: Optional[str],
        channel: str,
        region: Optional[str],
        sender: str,
    ) -> None:
        self._x(
            """INSERT INTO usage (ts, cmd_id, outcome, reason, channel, region, sender)
               VALUES (?,?,?,?,?,?,?)""",
            (ts, cmd_id, outcome, reason, channel, region, sender),
        )

    def usage_rows(self, since: float, until: float) -> List[Dict[str, Any]]:
        rows = self._q(
            """SELECT ts, cmd_id, outcome, reason, channel, region, sender FROM usage
               WHERE ts >= ? AND ts < ? ORDER BY ts, id""",
            (since, until),
        )
        return [_row(r) for r in rows]

    def last_msg(self, sender: str) -> Optional[Dict[str, Any]]:
        rows = self._q(
            """SELECT * FROM msgs WHERE sender = ? COLLATE NOCASE
               ORDER BY ts DESC LIMIT 1""",
            (sender.strip(),),
        )
        return _row(rows[0]) if rows else None

    def top_talkers(self, since: int, n: int = 3) -> List[tuple[str, int]]:
        rows = self._q(
            """SELECT sender, count(*) AS c FROM msgs WHERE ts >= ?
               GROUP BY sender COLLATE NOCASE ORDER BY c DESC LIMIT ?""",
            (since, n),
        )
        return [(r["sender"], r["c"]) for r in rows]

    def record_chain(self, hops: List[str], ts: Optional[int] = None) -> None:
        """Record relay adjacency from one hop chain (travel order)."""
        now = int(ts or time.time())
        for a, b in zip(hops, hops[1:]):
            self._x(
                """INSERT INTO edges (a, b, count, last) VALUES (?,?,1,?)
                   ON CONFLICT (a, b) DO UPDATE SET count = count + 1, last = excluded.last""",
                (a.lower(), b.lower(), now),
            )
        if hops:
            # the last relay forwarded to us
            self._x(
                """INSERT INTO edges (a, b, count, last) VALUES (?, '', 1, ?)
                   ON CONFLICT (a, b) DO UPDATE SET count = count + 1, last = excluded.last""",
                (hops[-1].lower(), now),
            )

    def top_relays(self, since: int, n: int = 3) -> List[tuple[str, int]]:
        rows = self._q(
            """SELECT a, sum(count) AS c FROM edges WHERE last >= ?
               GROUP BY a ORDER BY c DESC LIMIT ?""",
            (since, n),
        )
        out = []
        for r in rows:
            names = self.whois(r["a"], 1)
            out.append((names[0] if names else r["a"], r["c"]))
        return out

    # ----------------------------------------------------------- cooldowns --

    def claim(self, cmd_id: str, scope: str, cooldown_s: float,
              now: Optional[float] = None) -> bool:
        """Take one cooldown window for (command, scope). Atomic under the lock."""
        now = time.time() if now is None else now
        with self._lock:
            rows = self._db.execute(
                "SELECT last_fired FROM fires WHERE cmd_id = ? AND scope = ?", (cmd_id, scope)
            ).fetchall()
            if rows and now - rows[0][0] < cooldown_s:
                return False
            self._db.execute(
                """INSERT INTO fires (cmd_id, scope, last_fired) VALUES (?,?,?)
                   ON CONFLICT (cmd_id, scope) DO UPDATE SET last_fired = excluded.last_fired""",
                (cmd_id, scope, now),
            )
            return True

    def release(self, cmd_id: str, scope: str) -> None:
        self._x("DELETE FROM fires WHERE cmd_id = ? AND scope = ?", (cmd_id, scope))

    def clear_fires(self) -> int:
        return self._x("DELETE FROM fires")

    # ------------------------------------------------------- burst limit ---

    def take_hit(self, sender: str, max_n: int, window_s: float,
                 now: Optional[float] = None) -> Optional[int]:
        """Count one answered request for ``sender`` unless they already have
        ``max_n`` in the last ``window_s``. Returns the row id to give back
        with ``drop_hit``, or None when the cap is reached. Atomic."""
        now = time.time() if now is None else now
        with self._lock:
            (n,) = self._db.execute(
                "SELECT count(*) FROM hits WHERE sender = ? AND ts > ?",
                (sender, now - window_s)).fetchone()
            if n >= max_n:
                return None
            return self._db.execute("INSERT INTO hits (sender, ts) VALUES (?,?)",
                                    (sender, now)).lastrowid

    def drop_hit(self, row_id: int) -> None:
        self._x("DELETE FROM hits WHERE id = ?", (row_id,))

    # --------------------------------------------------------------- bans ---

    def add_strike(self, sender: str, window_s: float, now: Optional[float] = None) -> int:
        """Record one rate-limit refusal; return how many ``sender`` has in the
        last ``window_s``, this one included."""
        now = time.time() if now is None else now
        with self._lock:
            self._db.execute("INSERT INTO strikes (sender, ts) VALUES (?,?)", (sender, now))
            (n,) = self._db.execute(
                "SELECT count(*) FROM strikes WHERE sender = ? AND ts > ?",
                (sender, now - window_s)).fetchone()
            return n

    def auto_ban(self, sender: str, until: float, reason: str,
                 now: Optional[float] = None) -> None:
        now = time.time() if now is None else now
        with self._lock:
            self._db.execute(
                """INSERT INTO auto_bans (sender, since, until, reason) VALUES (?,?,?,?)
                   ON CONFLICT (sender) DO UPDATE SET since = excluded.since,
                       until = excluded.until, reason = excluded.reason""",
                (sender, now, until, reason))
            self._db.execute("DELETE FROM strikes WHERE sender = ?", (sender,))

    def auto_ban_until(self, sender: str, now: Optional[float] = None) -> Optional[float]:
        now = time.time() if now is None else now
        rows = self._q("SELECT until FROM auto_bans WHERE sender = ? AND until > ?",
                       (sender, now))
        return rows[0][0] if rows else None

    def auto_bans(self, now: Optional[float] = None) -> List[Dict[str, Any]]:
        now = time.time() if now is None else now
        rows = self._q("""SELECT sender, since, until, reason FROM auto_bans
                          WHERE until > ? ORDER BY until""", (now,))
        return [_row(r) for r in rows]

    def lift_auto_ban(self, sender: str) -> bool:
        with self._lock:
            n = self._db.execute("DELETE FROM auto_bans WHERE sender = ?", (sender,)).rowcount
            self._db.execute("DELETE FROM strikes WHERE sender = ?", (sender,))
            return n > 0

    # ------------------------------------------------------------ traffic ---

    def count_traffic(self, channel: str, scope: str, ts: Optional[float] = None) -> None:
        hour = int((time.time() if ts is None else ts) // 3600)
        self._x(
            """INSERT INTO traffic (hour, channel, scope, count) VALUES (?,?,?,1)
               ON CONFLICT (hour, channel, scope) DO UPDATE SET count = count + 1""",
            (hour, channel, scope))

    def traffic_rows(self, since: float, until: float) -> List[Dict[str, Any]]:
        """Hourly rows overlapping [since, until), with ``ts`` = the hour's start."""
        rows = self._q(
            """SELECT hour * 3600 AS ts, channel, scope, count FROM traffic
               WHERE hour >= ? AND hour * 3600 < ? ORDER BY hour""",
            (int(since // 3600), until))
        return [_row(r) for r in rows]

    def take_nudge(self, channel: str, sender: str, per_sender: int, per_channel: int,
                   window_s: float, now: Optional[float] = None) -> Optional[int]:
        """Record one nudge unless ``sender`` already had ``per_sender`` or the
        channel ``per_channel`` in the last ``window_s``. Returns the row id to
        give back with ``drop_nudge``, or None when a cap is reached. Atomic."""
        now = time.time() if now is None else now
        since = now - window_s
        with self._lock:
            (mine,) = self._db.execute(
                "SELECT count(*) FROM nudges WHERE channel = ? AND sender = ? AND ts > ?",
                (channel, sender, since)).fetchone()
            (all_,) = self._db.execute(
                "SELECT count(*) FROM nudges WHERE channel = ? AND ts > ?",
                (channel, since)).fetchone()
            if mine >= per_sender or all_ >= per_channel:
                return None
            return self._db.execute("INSERT INTO nudges (ts, channel, sender) VALUES (?,?,?)",
                                    (now, channel, sender)).lastrowid

    def drop_nudge(self, row_id: int) -> None:
        self._x("DELETE FROM nudges WHERE id = ?", (row_id,))

    def record_tx(self, *, kind: str, channel: str, nbytes: int, airtime_ms: Optional[float],
                  outcome: str, ts: Optional[float] = None) -> None:
        self._x(
            """INSERT INTO tx_log (ts, kind, channel, bytes, airtime_ms, outcome)
               VALUES (?,?,?,?,?,?)""",
            (time.time() if ts is None else ts, kind, channel, nbytes, airtime_ms, outcome))

    def tx_rows(self, since: float, until: float) -> List[Dict[str, Any]]:
        rows = self._q(
            """SELECT ts, kind, channel, bytes, airtime_ms, outcome FROM tx_log
               WHERE ts >= ? AND ts < ? ORDER BY ts, id""", (since, until))
        return [_row(r) for r in rows]

    def nudge_rows(self, since: float, until: float) -> List[Dict[str, Any]]:
        rows = self._q("SELECT ts, channel, sender FROM nudges WHERE ts >= ? AND ts < ?",
                       (since, until))
        return [_row(r) for r in rows]

    # ------------------------------------------------------------ regions ---

    def count_region(self, region: str, ts: Optional[float] = None) -> None:
        ts = time.time() if ts is None else ts
        self._x(
            """INSERT INTO region_heard (day, region, packets, last) VALUES (?,?,1,?)
               ON CONFLICT (day, region) DO UPDATE
               SET packets = packets + 1, last = max(last, excluded.last)""",
            (int(ts // 86400), region, ts))

    def add_region_counts(self, rows: Iterable[tuple]) -> None:
        """Add ``(day, region, packets, last)`` rows in one transaction."""
        rows = list(rows)
        if not rows:
            return
        with self._lock:
            self._db.execute("BEGIN")
            try:
                self._db.executemany(
                    """INSERT INTO region_heard (day, region, packets, last) VALUES (?,?,?,?)
                       ON CONFLICT (day, region) DO UPDATE
                       SET packets = packets + excluded.packets,
                           last = max(last, excluded.last)""", rows)
                self._db.execute("COMMIT")
            except Exception:
                # Never leave the shared autocommit connection inside a
                # transaction: every later write would join it, uncommitted.
                if self._db.in_transaction:
                    self._db.execute("ROLLBACK")
                raise

    def region_counts(self, since: float) -> Dict[str, Dict[str, Any]]:
        """Per region: packets heard on days from ``since``'s day on, and when
        it was last heard at all (within retention)."""
        rows = self._q(
            """SELECT region,
                      sum(CASE WHEN day >= ? THEN packets ELSE 0 END) AS packets,
                      max(last) AS last
               FROM region_heard GROUP BY region""", (int(since // 86400),))
        return {r["region"]: {"packets": r["packets"], "last": r["last"]} for r in rows}

    # ------------------------------------------------------- discovery ----

    def chan_found_rows(self) -> List[Dict[str, Any]]:
        return [_row(r) for r in self._q("SELECT * FROM chan_found")]

    def chan_found_add(self, name: str, source: str, added_by: str, ts: float) -> None:
        self._x("""INSERT INTO chan_found (name, source, added_by, first_heard, last_heard)
                   VALUES (?,?,?,?,?) ON CONFLICT (name) DO NOTHING""",
                (name, source, added_by or "", ts, ts))

    def chan_found_set(self, name: str, **fields: Any) -> bool:
        cols = [k for k in fields if k in ("last_heard", "hidden", "notified")]
        if not cols:
            return False
        return self._x("UPDATE chan_found SET %s WHERE name = ?"
                       % ", ".join("%s = ?" % c for c in cols),
                       [fields[c] for c in cols] + [name]) > 0

    def chan_count(self, name: str, ts: float, n: int = 1) -> None:
        self._x("""INSERT INTO chan_heard (hour, name, packets) VALUES (?,?,?)
                   ON CONFLICT (hour, name) DO UPDATE SET packets = packets + excluded.packets""",
                (int(ts // 3600), name, n))

    def chan_counts(self, now: float) -> Dict[str, Tuple[int, int]]:
        """name -> (packets in the last 24 h, in the last 7 days)."""
        hour = int(now // 3600)
        rows = self._q("""SELECT name,
                                 sum(CASE WHEN hour > ? THEN packets ELSE 0 END) AS day,
                                 sum(packets) AS week
                          FROM chan_heard WHERE hour > ? AND hour <= ? GROUP BY name""",
                       (hour - 24, hour - 7 * 24, hour))
        return {r["name"]: (int(r["day"]), int(r["week"])) for r in rows}

    def chan_sample_add(self, hash_byte: int, payload: bytes, ts: float, per_hash: int,
                        total: int) -> None:
        with self._lock:
            self._x("INSERT INTO chan_samples (hash, payload, ts) VALUES (?,?,?)",
                    (hash_byte, bytes(payload), ts))
            self._x("""DELETE FROM chan_samples WHERE hash = ? AND id NOT IN
                       (SELECT id FROM chan_samples WHERE hash = ? ORDER BY id DESC LIMIT ?)""",
                    (hash_byte, hash_byte, per_hash))
            self._x("""DELETE FROM chan_samples WHERE id NOT IN
                       (SELECT id FROM chan_samples ORDER BY id DESC LIMIT ?)""", (total,))

    def chan_samples(self, hash_byte: int) -> List[Tuple[int, bytes, float]]:
        return [(r["id"], bytes(r["payload"]), r["ts"]) for r in
                self._q("SELECT id, payload, ts FROM chan_samples WHERE hash = ? ORDER BY id",
                        (hash_byte,))]

    def chan_samples_drop(self, ids: Iterable[int]) -> None:
        for i in ids:
            self._x("DELETE FROM chan_samples WHERE id = ?", (i,))

    def chan_sample_count(self) -> int:
        return int(self._q("SELECT count(*) AS n FROM chan_samples")[0]["n"])

    def kv_get(self, key: str) -> Optional[str]:
        rows = self._q("SELECT value FROM kv WHERE key = ?", (key,))
        return rows[0]["value"] if rows else None

    def kv_set(self, key: str, value: str) -> None:
        self._x("INSERT INTO kv (key, value) VALUES (?,?) "
                "ON CONFLICT (key) DO UPDATE SET value = excluded.value", (key, value))

    def node_name(self, pubkey: str) -> Optional[str]:
        rows = self._q("SELECT name FROM nodes WHERE pubkey = ?", (str(pubkey).lower(),))
        return (rows[0]["name"] or None) if rows else None

    def bot_seen(self, st: Dict[str, Any], name: str, hops: Optional[int], now: float,
                 cap: int) -> None:
        with self._lock:
            self._x("""INSERT INTO openbot_bots (pubkey, name, version, first_seen, last_seen,
                       status_ts, hops, uptime_s, active, airtime_s, budget_s, replies, dropped)
                       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
                       ON CONFLICT (pubkey) DO UPDATE SET name = excluded.name,
                       version = excluded.version, last_seen = excluded.last_seen,
                       status_ts = excluded.status_ts, hops = excluded.hops,
                       uptime_s = excluded.uptime_s, active = excluded.active,
                       airtime_s = excluded.airtime_s, budget_s = excluded.budget_s,
                       replies = excluded.replies, dropped = excluded.dropped
                       WHERE excluded.status_ts >= openbot_bots.status_ts""",
                    (st["pubkey"], name, st["version"], now, now, st["ts"], hops,
                     st["uptime_s"], int(st["active"]), st["airtime_s"], st["budget_s"],
                     st["replies"], st["dropped"]))
            self._x("""DELETE FROM openbot_bots WHERE pubkey NOT IN
                       (SELECT pubkey FROM openbot_bots ORDER BY last_seen DESC LIMIT ?)""",
                    (cap,))

    def bot_rows(self) -> List[Dict[str, Any]]:
        out = []
        for r in self._q("SELECT * FROM openbot_bots ORDER BY last_seen DESC"):
            d = _row(r)
            d["active"] = bool(d["active"])
            out.append(d)
        return out

    def chan_hidden_rows(self) -> List[str]:
        return [r["name"] for r in self._q("SELECT name FROM chan_hidden")]

    def chan_hidden_set(self, name: str, hidden: bool) -> None:
        if hidden:
            self._x("INSERT OR IGNORE INTO chan_hidden (name) VALUES (?)", (name,))
        else:
            self._x("DELETE FROM chan_hidden WHERE name = ?", (name,))

    def chan_name_put(self, name: str, source: str, added_by: str, ts: float) -> None:
        self._x("""INSERT INTO chan_names (name, source, added_by, ts) VALUES (?,?,?,?)
                   ON CONFLICT (name) DO UPDATE SET ts = max(ts, excluded.ts)""",
                (name, source, added_by or "", ts))

    def chan_name_rows(self) -> List[Dict[str, Any]]:
        return [_row(r) for r in self._q("SELECT * FROM chan_names ORDER BY ts")]

    def chan_name_drop(self, name: str) -> None:
        self._x("DELETE FROM chan_names WHERE name = ?", (name,))

    def chan_prune(self, now: float, sample_keep_s: float, name_keep_s: float,
                   expiring: Iterable[str]) -> None:
        self._x("DELETE FROM chan_samples WHERE ts < ?", (now - sample_keep_s,))
        srcs = list(expiring)
        if srcs:
            self._x("DELETE FROM chan_names WHERE ts < ? AND source IN (%s)"
                    % ",".join("?" * len(srcs)), [now - name_keep_s] + srcs)
        self._x("DELETE FROM chan_heard WHERE hour < ?", (int((now - REGION_RETENTION_S) // 3600),))

    # ---------------------------------------------------------- retention --

    def prune(self, now: Optional[int] = None) -> None:
        now = int(now or time.time())
        self._x("DELETE FROM msgs WHERE ts < ?", (now - MSG_RETENTION_S,))
        self._x("DELETE FROM edges WHERE last < ?", (now - EDGE_RETENTION_S,))
        self._x("DELETE FROM nodes WHERE last_heard < ?", (now - NODE_RETENTION_S,))
        self._x("DELETE FROM fires WHERE last_fired < ?", (now - 7 * 86400,))
        self._x("DELETE FROM usage WHERE ts < ?", (now - USAGE_RETENTION_S,))
        self._x("DELETE FROM traffic WHERE hour < ?", ((now - TRAFFIC_RETENTION_S) // 3600,))
        self._x("DELETE FROM nudges WHERE ts < ?", (now - TRAFFIC_RETENTION_S,))
        self._x("DELETE FROM tx_log WHERE ts < ?", (now - TRAFFIC_RETENTION_S,))
        self._x("DELETE FROM hits WHERE ts < ?", (now - LIMIT_RETENTION_S,))
        self._x("DELETE FROM strikes WHERE ts < ?", (now - LIMIT_RETENTION_S,))
        self._x("DELETE FROM region_heard WHERE day < ?", ((now - REGION_RETENTION_S) // 86400,))
        self._x("DELETE FROM auto_bans WHERE until < ?", (now,))
