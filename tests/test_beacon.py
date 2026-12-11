"""Signed OpenBot status messages on #openbot."""

import os

import pytest
from openhop_core.protocol import LocalIdentity

from openhop_openbot.mesh.beacon import DATA_TYPE, decode, sign_payload, unsigned_status

NOW = 1_800_000_000


def ident():
    return LocalIdentity(seed=os.urandom(32))


def status(me, **over):
    fields = dict(version="2.0.0", uptime_s=3600, active=True, airtime_s=4.2, budget_s=36,
                  replies=12, dropped=1)
    fields.update(over)
    body = unsigned_status(me.get_public_key(), NOW, **fields)
    return sign_payload(body, me.sign(body))


def test_round_trip():
    me = ident()
    payload = status(me)
    assert len(payload) <= 165 and DATA_TYPE == 0x4F42
    got = decode(payload)
    assert got == {"type": "status", "ts": NOW, "pubkey": me.get_public_key().hex(),
                   "version": "2.0.0", "uptime_s": 3600, "active": True, "airtime_s": 4.2,
                   "budget_s": 36, "replies": 12, "dropped": 1}


def test_a_changed_byte_fails_verification():
    payload = bytearray(status(ident()))
    payload[45] ^= 1
    assert decode(bytes(payload)) is None


def test_another_key_cannot_sign_for_it():
    me, other = ident(), ident()
    body = unsigned_status(me.get_public_key(), NOW, version="2.0.0", uptime_s=1, active=True,
                           airtime_s=0, budget_s=36, replies=0, dropped=0)
    assert decode(sign_payload(body, other.sign(body))) is None


@pytest.mark.parametrize("payload", [b"", b"\x01", b"\x02" + b"\x00" * 140, os.urandom(130)])
def test_junk_is_none(payload):
    assert decode(payload) is None


def test_values_are_clamped_and_long_versions_cut():
    got = decode(status(ident(), version="9" * 40, uptime_s=-5, airtime_s=99999,
                        replies=10 ** 9))
    assert len(got["version"]) == 24 and got["uptime_s"] == 0
    assert got["airtime_s"] == 6553.5 and got["replies"] == 65535


def test_newer_fields_are_ignored():
    me = ident()
    body = unsigned_status(me.get_public_key(), NOW, version="3.0.0", uptime_s=1, active=False,
                           airtime_s=0, budget_s=36, replies=0, dropped=0) + b"future"
    got = decode(sign_payload(body, me.sign(body)))
    assert got["version"] == "3.0.0" and got["active"] is False
