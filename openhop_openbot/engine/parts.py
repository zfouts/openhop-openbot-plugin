"""Long texts as numbered, packet-sized parts.

Big packets get lost: on a busy mesh a ~99 B packet arrives far more often
than one of 130-180 B. So a text is cut into parts whose whole packet (node
name prefix, scope bytes and AES padding included) stays within
``limits.max_packet_bytes``. A text that fits goes out as it is. Otherwise:

* each part starts with ``n/N `` (at most 8 parts, so 4 bytes);
* a leading ``@[name]`` mention stays at the very start of part 1;
* parts break between items: after ``, `` ``; `` `` | `` or ``>``, else at a
  space, and only inside a word when there is no other way;
* past ``max_parts`` the last part ends with ``…``.

Pure: no I/O.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Mapping, Tuple

from ..mesh.airtime import text_packet_bytes
from .templates import MAX_TEXT_BYTES, clamp_bytes

# config key -> (default, lowest, highest)
LIMITS: Dict[str, Tuple[float, float, float]] = {
    "max_packet_bytes": (99, 64, 255),
    "max_parts": (4, 1, 8),
    "part_gap_s": (10.0, 0, 60),
}
INTEGER = frozenset({"max_packet_bytes", "max_parts"})
LABEL_BYTES = 4                 # "n/N "
MIN_ROOM = 16
ELLIPSIS = "…"

_MENTION = re.compile(r"^@\[[^\[\]]*\]\s*")
_STRONG = (", ", "; ", " | ", ">")


def _ok(key: str, v: Any) -> bool:
    _, lo, hi = LIMITS[key]
    if not isinstance(v, (int, float)) or isinstance(v, bool) or not lo <= v <= hi:
        return False
    return key not in INTEGER or v == int(v)


def settings(limits: Mapping[str, Any]) -> Tuple[int, int, float]:
    """(max_packet_bytes, max_parts, part_gap_s), defaults for bad values."""
    out = []
    for key, (default, _, _) in LIMITS.items():
        v = (limits or {}).get(key)
        out.append(v if _ok(key, v) else default)
    return int(out[0]), int(out[1]), float(out[2])


def _nbytes(s: str) -> int:
    return len(s.encode("utf-8"))


def text_room(packet_bytes: int, *, node_name: str = "", dm: bool = False,
              scoped: bool = False) -> int:
    """The most text bytes whose packet is at most ``packet_bytes``."""
    room = MIN_ROOM
    for n in range(MAX_TEXT_BYTES, MIN_ROOM - 1, -1):
        if text_packet_bytes("x" * n, node_name=node_name, dm=dm, scoped=scoped) <= packet_bytes:
            room = n
            break
    return room


def budget(room: int, max_parts: int) -> int:
    """Text bytes available across all parts."""
    return room if max_parts <= 1 else max_parts * (room - LABEL_BYTES)


def _cut(text: str, width: int) -> Tuple[str, str]:
    """The head of ``text`` within ``width`` bytes, broken between items, and the rest."""
    raw = text.encode("utf-8")
    if len(raw) <= width:
        return text, ""
    window = clamp_bytes(text, width)
    best = -1
    for sep in _STRONG:
        i = window.rfind(sep)
        if i > 0:
            best = max(best, i + len(sep))
    if best < len(window) // 2:
        sp = window.rfind(" ")
        if sp > 0 and sp + 1 > best:
            best = sp + 1
    if best <= 0:
        best = len(window)
    head, rest = text[:best], text[best:]
    return head.rstrip(" ,;|"), rest.lstrip(" ,;|")


def split(text: str, room: int, max_parts: int) -> List[str]:
    text = text or ""
    if _nbytes(text) <= room:
        return [text]
    if max_parts <= 1:
        return [_cut(text, room - _nbytes(ELLIPSIS))[0] + ELLIPSIS]
    m = _MENTION.match(text)
    mention = text[:m.end()].rstrip() + " " if m else ""
    rest = text[m.end():] if m else text
    if room - LABEL_BYTES - _nbytes(mention) < MIN_ROOM // 2:   # a very long name
        mention, rest = "", text
    bodies: List[str] = []
    while rest and len(bodies) < max_parts:
        width = room - LABEL_BYTES - (_nbytes(mention) if not bodies else 0)
        last = len(bodies) == max_parts - 1
        if last and _nbytes(rest) > width:
            bodies.append(_cut(rest, width - _nbytes(ELLIPSIS))[0] + ELLIPSIS)
            rest = ""
            break
        head, rest = _cut(rest, width)
        bodies.append(head)
    n = len(bodies)
    return [("%s%d/%d %s" % (mention if i == 0 else "", i + 1, n, b)) for i, b in enumerate(bodies)]
