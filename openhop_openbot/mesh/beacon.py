"""Signed status messages between OpenBots on #openbot.

Sent as MeshCore group data (``PAYLOAD_TYPE_GRP_DATA``, data type ``0x4F42``,
"OB") on the #openbot channel: chat apps don't show channel data, so people on
the channel see nothing, while every OpenBot reads them. Nothing is hidden:
the format is below, and anyone can read, check or send one. The signature is
the bot's own MeshCore identity (its companion signs; the private key never
leaves openHop), so a status can't be forged or altered.

Status, version 1 (all integers little-endian)::

    0      proto        1 byte   1
    1      type         1 byte   1 = status
    2      ts           4 bytes  unix seconds
    6      pubkey       32 bytes the sender's MeshCore public key
    38     flags        1 byte   bit 0: turned on
    39     vlen         1 byte   then vlen bytes of ASCII version (at most 24)
    ..     uptime_s     4 bytes
    ..     airtime_ds   2 bytes  airtime used in the last hour, tenths of a second
    ..     budget_s     2 bytes  its hourly airtime budget
    ..     replies      2 bytes  replies sent in the last 24 h
    ..     dropped      2 bytes  frames dropped or failed in the last 24 h
    ..     (later versions may add fields here; readers ignore them)
    -64    signature    64 bytes Ed25519 over every byte before it
"""

from __future__ import annotations

import struct
from typing import Any, Dict, Optional

DATA_TYPE = 0x4F42
PROTO = 1
T_STATUS = 1
SIG = 64
MAX_PAYLOAD = 165               # MeshCore MAX_GROUP_DATA_LENGTH
MAX_VERSION = 24


def _u16(v: float) -> int:
    return max(0, min(0xFFFF, int(v)))


def unsigned_status(pubkey: bytes, ts: int, *, version: str, uptime_s: float, active: bool,
                    airtime_s: float, budget_s: float, replies: int, dropped: int) -> bytes:
    """The bytes to sign for a status."""
    ver = str(version).encode("ascii", "replace")[:MAX_VERSION]
    if len(pubkey) != 32:
        raise ValueError("pubkey must be 32 bytes")
    return (bytes([PROTO, T_STATUS]) + struct.pack("<I", int(ts) & 0xFFFFFFFF) + bytes(pubkey)
            + bytes([1 if active else 0, len(ver)]) + ver
            + struct.pack("<IHHHH", max(0, min(0xFFFFFFFF, int(uptime_s))),
                          _u16(round(airtime_s * 10)), _u16(budget_s), _u16(replies),
                          _u16(dropped)))


def sign_payload(unsigned: bytes, signature: bytes) -> bytes:
    if len(signature) != SIG:
        raise ValueError("signature must be 64 bytes")
    out = bytes(unsigned) + bytes(signature)
    if len(out) > MAX_PAYLOAD:
        raise ValueError("status too large (%d bytes)" % len(out))
    return out


def _verify(pubkey: bytes, body: bytes, sig: bytes) -> bool:
    try:
        from openhop_core.protocol import Identity

        return bool(Identity(pubkey).verify(body, sig))
    except Exception:
        return False


def decode(payload: bytes) -> Optional[Dict[str, Any]]:
    """A verified status as a dict, or None (unknown, malformed or forged)."""
    p = bytes(payload or b"")
    if len(p) < 40 + SIG or p[0] != PROTO or p[1] != T_STATUS:
        return None
    body, sig = p[:-SIG], p[-SIG:]
    try:
        ts = struct.unpack_from("<I", body, 2)[0]
        pubkey = body[6:38]
        flags, vlen = body[38], body[39]
        if vlen > MAX_VERSION:
            return None
        version = body[40:40 + vlen].decode("ascii")
        uptime, air, budget, replies, dropped = struct.unpack_from("<IHHHH", body, 40 + vlen)
    except (struct.error, UnicodeDecodeError, IndexError):
        return None
    if not _verify(pubkey, body, sig):
        return None
    return {"type": "status", "ts": ts, "pubkey": pubkey.hex(), "version": version,
            "uptime_s": uptime, "active": bool(flags & 1), "airtime_s": air / 10.0,
            "budget_s": budget, "replies": replies, "dropped": dropped}
