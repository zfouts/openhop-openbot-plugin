"""OpenBots find each other on #openbot.

* **Hello.** On joining #openbot, and after a restart, at most once a day:
  ``Hello #openbot, I am online and ready to help the mesh (OpenBot 2.0.0)``.
* **Welcome.** An OpenBot that hears a hello answers, after a random 5-60 s
  wait, ``@[NewBot] welcome, OpenBot 2.0.0 here``, at most once a day per bot.
* **The list.** Every hello and welcome heard on #openbot records its poster
  as an OpenBot, with its version: on the plugin page and ``!openbots``.

Names are what the posters call themselves on the channel; anyone can type the
same words, so the list is a courtesy, not proof.
"""

from __future__ import annotations

import re
import time
from typing import Any, Dict, List, Optional, Tuple

CHANNEL = "#openbot"
HELLO = "Hello #openbot, I am online and ready to help the mesh"
HELLO_EVERY_S = 86400.0
WELCOME_EVERY_S = 86400.0
WELCOME_DELAY_S = (5.0, 60.0)
RECENT_S = 7 * 86400.0
MAX_PEERS = 500

_VER = r"([0-9][0-9A-Za-z.+_-]{0,31})"
_HELLO = re.compile(re.escape(HELLO) + r"(?: \(OpenBot " + _VER + r"\))?")
_WELCOME = re.compile(r"@\[([^\[\]]{1,64})\] welcome, OpenBot " + _VER + r" here")


def hello_text(version: str) -> str:
    return "%s (OpenBot %s)" % (HELLO, version)


def welcome_text(name: str, version: str) -> str:
    return "@[%s] welcome, OpenBot %s here" % (name, version)


def parse(text: Any) -> Optional[Tuple[str, Optional[str], Optional[str]]]:
    """("hello", None, version) or ("welcome", whom, version); None for anything else."""
    t = str(text or "").strip()
    m = _HELLO.fullmatch(t)
    if m:
        return "hello", None, m.group(1)
    m = _WELCOME.fullmatch(t)
    if m:
        return "welcome", m.group(1), m.group(2)
    return None


def _key(name: str) -> str:
    return " ".join(str(name or "").split()).casefold()


class Peers:
    def __init__(self, store):
        self.store = store

    def seen(self, name: str, version: Optional[str], now: Optional[float] = None,
             hops: Optional[int] = None) -> None:
        if not _key(name):
            return
        self.store.peer_seen(_key(name), name.strip(), version,
                             time.time() if now is None else now, hops, MAX_PEERS)

    def rows(self) -> List[Dict[str, Any]]:
        return self.store.peer_rows()

    def recent(self, now: Optional[float] = None) -> List[Dict[str, Any]]:
        now = time.time() if now is None else now
        return [r for r in self.rows() if now - r["last_seen"] <= RECENT_S]

    def should_welcome(self, name: str, now: Optional[float] = None) -> bool:
        at = self.store.peer_welcomed_at(_key(name))
        return at is None or (time.time() if now is None else now) - at >= WELCOME_EVERY_S

    def welcomed(self, name: str, now: Optional[float] = None) -> None:
        self.store.peer_set_welcomed(_key(name), time.time() if now is None else now)

    def hello_due(self, now: Optional[float] = None) -> bool:
        at = self.store.kv_get("openbot_hello_at")
        try:
            return at is None or (time.time() if now is None else now) - float(at) >= HELLO_EVERY_S
        except ValueError:
            return True

    def said_hello(self, now: Optional[float] = None) -> None:
        self.store.kv_set("openbot_hello_at", str(time.time() if now is None else now))
