"""Channel discovery: which hashtag channels are active nearby.

A hashtag channel's key is ``sha256("#name")[:16]``, so anyone can make one
and nobody has a list. The radio hears every group-text packet, including
channels the bot hasn't joined; each starts with a 1-byte hash of its key.

* A packet on a channel with a known key (the bot's slots, channels already
  confirmed) is counted for it.
* Any other packet is counted against its hash byte and kept as a sample.
* Candidate names (built-in, the operator's, CoreScope's, ``#tags`` in chat,
  ``!channel add``) are tested against the samples with their hash byte. A
  name whose key decrypts one confirms the channel.

Only payloads and counts are stored; decrypting proves a key, the text is
thrown away. Thread-safe: the hub feeds it from the event loop, the
``{channels}`` built-in runs on a worker thread.
"""

from __future__ import annotations

import re
import threading
import time
from collections import OrderedDict
from typing import Any, Dict, Iterable, List, Mapping, Optional, Tuple

from .frames import channel_hash_byte, group_text_plain, hashtag_secret

BUILTIN_NAMES = ("#test", "#bot", "#emergency", "#weather", "#wardriving", "#general", "#local")
MAX_SAMPLES_PER_HASH = 8
MAX_SAMPLES = 2048
SAMPLE_KEEP_S = 7 * 86400
MAX_CANDIDATES = 1000
NAME_KEEP_S = 30 * 86400
EXPIRING = ("chat", "onair")
PERSISTED = ("chat", "onair", "corescope", "page")
RECENT_KEEP_S = 600.0
RECENT_MAX = 1024
MIN_PAYLOAD = 1 + 2 + 16           # hash byte, MAC, one AES block

_NAME = re.compile(r"#[A-Za-z0-9_-]{1,31}")
_TAG = re.compile(r"(?<![\w#])(#[A-Za-z0-9_-]{1,31})(?![\w#-])")


def valid_name(s: Any) -> Optional[str]:
    """``s`` as a hashtag channel name, or None."""
    s = str(s or "").strip()
    return s if _NAME.fullmatch(s) else None


def tags(text: Any) -> List[str]:
    """The ``#name`` tags in a message."""
    return _TAG.findall(str(text or ""))


def _variants(name: str) -> List[str]:
    """The key depends on case: try the name as given, then lowercased."""
    return [name] if name == name.lower() else [name, name.lower()]


def _key(name: str) -> Tuple[bytes, int]:
    secret = hashtag_secret(name)
    return secret, channel_hash_byte(secret)


def _decrypts(secret: bytes, payload: bytes) -> bool:
    try:
        return group_text_plain(secret, payload) is not None
    except Exception:
        return False


class Discovery:
    def __init__(self, store):
        self.store = store
        self._lock = threading.RLock()
        self.enabled = False
        self._static: Dict[str, Tuple[str, str]] = {}           # name -> (source, by)
        self._cands: Dict[str, Tuple[str, str, float]] = {}     # name -> (source, by, ts)
        # slot name -> (secret, byte, count key)
        self._known: Dict[str, Tuple[bytes, int, str]] = {}
        self._found: Dict[str, Dict[str, Any]] = {}
        self._index: Dict[int, Dict[str, Tuple[bytes, str, str]]] = {}
        self._recent: "OrderedDict[str, float]" = OrderedDict()
        self._notices: List[Tuple[str, str, str]] = []
        self._remote: List[Dict[str, Any]] = []      # CoreScope's channels, set_remote
        self._remote_at: Optional[float] = None
        self._hidden = {n.lower() for n in store.chan_hidden_rows()}   # names never confirmed
        for row in store.chan_found_rows():
            secret, b = _key(row["name"])
            self._found[row["name"]] = {**row, "secret": secret, "hash": b,
                                        "hidden": bool(row["hidden"])}
            if not row["notified"] and not row["hidden"]:
                self._notices.append((row["name"], row["source"], row["added_by"]))
        for row in store.chan_name_rows():
            self._cands[row["name"]] = (row["source"], row["added_by"], row["ts"])

    # ------------------------------------------------------------ config ----

    def configure(self, *, enabled: bool, names: Iterable[str], regions: Iterable[str]) -> None:
        with self._lock:
            self.enabled = bool(enabled)
            static: Dict[str, Tuple[str, str]] = {}
            for n in list(BUILTIN_NAMES) + [str(r) for r in regions or []]:
                if valid_name(n):
                    static[n] = ("builtin", "")
            for n in names or []:
                if valid_name(n):
                    static[valid_name(n)] = ("operator", "")
            self._static = static
            self._reindex()

    def set_known(self, channels: Mapping[str, bytes], public: Optional[bytes] = None) -> None:
        """The bot's own slots, name -> key, and Public's well-known key. A
        hashtag slot and Public are listed; a slot with any other key is
        counted as private."""
        with self._lock:
            known = {}
            if public:
                known["Public"] = (bytes(public), channel_hash_byte(bytes(public)), "Public")
            for name, secret in channels.items():
                if not secret or (public and bytes(secret) == bytes(public)):
                    continue
                public = bool(valid_name(name)) and bytes(secret) == hashtag_secret(name)
                known[name] = (bytes(secret), channel_hash_byte(bytes(secret)),
                               name if public else "slot:" + name)
            if known != self._known:
                self._known = known
                self._reindex()

    def _reindex(self) -> None:
        index: Dict[int, Dict[str, Tuple[bytes, str, str]]] = {}
        taken = set(self._found) | set(self._known)
        merged = {n: (s, b) for n, (s, b, _) in self._cands.items()}
        merged.update(self._static)
        for name, (source, by) in merged.items():
            for var in _variants(name):
                if var in taken:
                    continue
                secret, b = _key(var)
                index.setdefault(b, {})[var] = (secret, source, by)
        self._index = index

    # -------------------------------------------------------------- radio ---

    def heard(self, pkt_hash: str, payload: bytes, now: Optional[float] = None) -> None:
        """A group-text packet (not the bot's own) was heard."""
        now = time.time() if now is None else now
        payload = bytes(payload or b"")
        if not self.enabled or len(payload) < MIN_PAYLOAD:
            return
        with self._lock:
            seen = self._recent.get(pkt_hash)
            if seen is not None and now - seen < RECENT_KEEP_S:
                return
            self._recent[pkt_hash] = now
            self._recent.move_to_end(pkt_hash)
            while len(self._recent) > RECENT_MAX:
                self._recent.popitem(last=False)
            h = payload[0]
            for secret, b, key in self._known.values():
                if b == h and _decrypts(secret, payload):
                    self.store.chan_count(key, now)
                    return
            for name, f in self._found.items():
                if f["hash"] == h and _decrypts(f["secret"], payload):
                    self.store.chan_count(name, now)
                    self.store.chan_found_set(name, last_heard=now)
                    f["last_heard"] = now
                    return
            for var, (secret, source, by) in list(self._index.get(h, {}).items()):
                if _decrypts(secret, payload):
                    self._confirm(var, source, by, now)
                    self.store.chan_count(var, now)
                    return
            self.store.chan_count("?%02x" % h, now)
            self.store.chan_sample_add(h, payload, now, MAX_SAMPLES_PER_HASH, MAX_SAMPLES)

    def _matching_samples(self, secret: bytes, b: int) -> List[Tuple[int, bytes, float]]:
        return [s for s in self.store.chan_samples(b) if _decrypts(secret, s[1])]

    def _confirm(self, name: str, source: str, by: str, now: float) -> int:
        """``name``'s key decrypts traffic: list it, and move its samples' counts."""
        secret, b = _key(name)
        hits = self._matching_samples(secret, b)
        self.store.chan_found_add(name, source, by, now)
        for _, _, ts in hits:
            self.store.chan_count("?%02x" % b, ts, -1)
            self.store.chan_count(name, ts)
        self.store.chan_samples_drop(i for i, _, _ in hits)
        first = min([ts for _, _, ts in hits] + [now])
        self._found[name] = {"name": name, "source": source, "added_by": by or "",
                             "first_heard": first, "last_heard": now, "hidden": False,
                             "notified": 0, "secret": secret, "hash": b}
        for n in list(self._cands):
            if name in _variants(n):
                self._cands.pop(n)
                self.store.chan_name_drop(n)
        self._notices.append((name, source, by or ""))
        self._reindex()
        return len(hits)

    # ------------------------------------------------------- suggestions ----

    def suggest(self, name: Any, source: str, by: str = "", now: Optional[float] = None,
                admin: bool = False, dry: bool = False) -> Tuple[str, str, int]:
        """Try a name: ``(status, name, packets matched)``, status one of
        listed, already, shown (an admin un-hid it), pending, invalid."""
        now = time.time() if now is None else now
        v = valid_name(name)
        if v is None:
            return "invalid", str(name or ""), 0
        with self._lock:
            for var in _variants(v):
                f = self._found.get(var)
                if f is not None:
                    if f["hidden"] and admin:
                        if not dry:
                            self.show(var)
                        return "shown", var, 0
                    return "already", var, 0
                if var in self._known and not self._known[var][2].startswith("slot:"):
                    return "already", var, 0
            for var in _variants(v):
                secret, b = _key(var)
                hits = self._matching_samples(secret, b)
                if hits:
                    if dry:
                        return "listed", var, len(hits)
                    return "listed", var, self._confirm(var, source, by, now)
            if not dry and v not in self._static:
                old = self._cands.get(v)
                if old is None or old[2] < now:
                    self._cands[v] = (old[0], old[1], now) if old else (source, by or "", now)
                    if source in PERSISTED or (old and old[0] in PERSISTED):
                        self.store.chan_name_put(v, self._cands[v][0], self._cands[v][1], now)
                self._cap()
                self._reindex()
            return "pending", v, 0

    def suggest_many(self, names: Iterable[str], source: str,
                     now: Optional[float] = None) -> int:
        """Try many names; how many were newly listed."""
        return sum(1 for n in names if self.suggest(n, source, now=now)[0] == "listed")

    def _cap(self) -> None:
        if len(self._cands) <= MAX_CANDIDATES:
            return
        drop = sorted(self._cands, key=lambda n: (self._cands[n][0] not in EXPIRING,
                                                  self._cands[n][2]))
        for n in drop[:len(self._cands) - MAX_CANDIDATES]:
            self._cands.pop(n)
            self.store.chan_name_drop(n)

    def _set_hidden(self, name: Any, hidden: bool) -> bool:
        v = valid_name(name)
        if v is None:
            return False
        with self._lock:
            for var in _variants(v):
                f = self._found.get(var)
                if f is not None:
                    f["hidden"] = hidden
                    self.store.chan_found_set(var, hidden=int(hidden))
                    return True
            if v.lower() in self._hidden or any(r["name"].lower() == v.lower()
                                                for r in self._remote):
                if hidden:
                    self._hidden.add(v.lower())
                else:
                    self._hidden.discard(v.lower())
                self.store.chan_hidden_set(v.lower(), hidden)
                return True
        return False

    # ----------------------------------------------------------- CoreScope ---

    def set_remote(self, rows: Iterable[Mapping[str, Any]], now: Optional[float] = None) -> None:
        """CoreScope's channels (``CoreScope.channels``): its view of the whole mesh."""
        with self._lock:
            self._remote = [dict(r) for r in rows if valid_name(r.get("name"))]
            self._remote_at = time.time() if now is None else now

    @property
    def has_remote(self) -> bool:
        return self._remote_at is not None

    def on_air_names(self, now: Optional[float] = None) -> List[Tuple[str, bool]]:
        """What ``!channel`` lists: (name, heard here). CoreScope's channels
        active in the last 24 h, busiest first, then channels only this radio
        heard (last 7 days). Never hidden ones, never Public."""
        now = time.time() if now is None else now
        rows, _ = self.listing(now)
        with self._lock:
            hidden = set(self._hidden) | {n.lower() for n, f in self._found.items()
                                          if f["hidden"]}
            remote = sorted((r for r in self._remote
                             if r.get("last") is not None and now - r["last"] <= 86400),
                            key=lambda r: -int(r.get("count") or 0))
        here = {r["name"].lower() for r in rows}
        out, seen = [], set()
        for r in remote:
            low = r["name"].lower()
            if low not in hidden and low not in seen:
                seen.add(low)
                out.append((r["name"], low in here))
        for r in rows:
            low = r["name"].lower()
            if r["name"] != "Public" and low not in seen and low not in hidden:
                seen.add(low)
                out.append((r["name"], True))
        return out

    def hide(self, name: Any) -> bool:
        return self._set_hidden(name, True)

    def show(self, name: Any) -> bool:
        return self._set_hidden(name, False)

    def take_new(self) -> List[Tuple[str, str, str]]:
        """Channels confirmed since the last call, to announce once (not hidden ones)."""
        with self._lock:
            out = []
            for name, source, by in self._notices:
                f = self._found.get(name)
                if f is None or f["hidden"] or f["notified"]:
                    continue
                f["notified"] = 1
                self.store.chan_found_set(name, notified=1)
                out.append((name, source, by))
            self._notices = []
            return out

    # ------------------------------------------------------------ reports ---

    def listing(self, now: Optional[float] = None) -> Tuple[List[Dict[str, Any]], int]:
        """(channels heard in the last 7 days, busiest first; how many private
        or unknown channels were heard then)."""
        now = time.time() if now is None else now
        counts = self.store.chan_counts(now)
        with self._lock:
            rows = []
            for name, f in self._found.items():
                day, week = counts.get(name, (0, 0))
                if f["hidden"] or week <= 0:
                    continue
                rows.append({k: f[k] for k in ("name", "source", "added_by", "first_heard",
                                               "last_heard")} | {"day": day, "week": week})
            for name, (_, _, key) in self._known.items():
                day, week = counts.get(key, (0, 0))
                if key == name and name not in self._found and week > 0:
                    rows.append({"name": name, "source": "public" if name == "Public" else "slot",
                                 "added_by": "",
                                 "first_heard": None, "last_heard": None,
                                 "day": day, "week": week})
        rows.sort(key=lambda r: (-r["day"], -r["week"], r["name"]))
        private = sum(1 for k, (_, w) in counts.items()
                      if w > 0 and (k.startswith("?") or k.startswith("slot:")))
        return rows, private

    def summary(self, now: Optional[float] = None) -> Dict[str, Any]:
        now = time.time() if now is None else now
        counts = self.store.chan_counts(now)
        with self._lock:
            chans = [{"name": n, "source": f["source"], "added_by": f["added_by"],
                      "first_heard": f["first_heard"], "last_heard": f["last_heard"],
                      "hidden": f["hidden"], "day": counts.get(n, (0, 0))[0],
                      "week": counts.get(n, (0, 0))[1]} for n, f in self._found.items()]
            n_cands = len(set(self._cands) | set(self._static))
        listed, private = self.listing(now)
        chans += [dict(r, hidden=False) for r in listed if r["source"] in ("slot", "public")]
        chans.sort(key=lambda r: (-r["day"], -r["week"], r["name"]))
        return {"enabled": self.enabled, "channels": chans,
                "private_7d": private, "candidates": n_cands,
                "samples": self.store.chan_sample_count()}

    def prune(self, now: Optional[float] = None) -> None:
        now = time.time() if now is None else now
        self.store.chan_prune(now, SAMPLE_KEEP_S, NAME_KEEP_S, EXPIRING)
        with self._lock:
            for n, (source, _, ts) in list(self._cands.items()):
                if source in EXPIRING and now - ts > NAME_KEEP_S:
                    self._cands.pop(n)
            for h, t in list(self._recent.items()):
                if now - t >= RECENT_KEEP_S:
                    self._recent.pop(h)
            self._reindex()
