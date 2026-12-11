"""OpenBots know each other from signed status messages on #openbot."""

import json
import os
import time

import pytest
from openhop_core.protocol import LocalIdentity

from openhop_openbot import __version__
from openhop_openbot.engine.peers import Peers
from openhop_openbot.hub import Hub
from openhop_openbot.mesh.beacon import DATA_TYPE, decode, sign_payload, unsigned_status
from openhop_openbot.store import Store

from .helpers import chan_hash
from .test_hub import FakeClient, deliver

NOW = time.time()


def signed(me, ts=None, **over):
    f = dict(version="2.0.0", uptime_s=3600, active=True, airtime_s=4.0, budget_s=36,
             replies=5, dropped=0)
    f.update(over)
    body = unsigned_status(me.get_public_key(), int(ts or time.time()), **f)
    return sign_payload(body, me.sign(body))


def ident():
    return LocalIdentity(seed=os.urandom(32))


# ------------------------------------------------------------------ Peers

def test_accept_fresh_statuses_from_others_only():
    p = Peers(Store(":memory:"))
    me, other = ident(), ident()
    st = decode(signed(other, ts=NOW))
    assert p.accept(st, me.get_public_key().hex(), NOW)
    assert not p.accept(decode(signed(me, ts=NOW)), me.get_public_key().hex(), NOW)
    assert not p.accept(decode(signed(other, ts=NOW - 2 * 86400)), None, NOW)
    assert not p.accept(decode(signed(other, ts=NOW + 3600)), None, NOW)


def test_an_older_status_does_not_overwrite_a_newer_one():
    p = Peers(Store(":memory:"))
    other = ident()
    p.update(decode(signed(other, ts=NOW, version="2.1.0")), "SaBot", 2, NOW)
    p.update(decode(signed(other, ts=NOW - 60, version="2.0.0")), "SaBot", 2, NOW + 1)
    assert p.rows()[0]["version"] == "2.1.0"


def test_load_is_the_busiest_recent_neighbour():
    p = Peers(Store(":memory:"))
    p.update(decode(signed(ident(), airtime_s=27, budget_s=36)), "A", 1, NOW)
    p.update(decode(signed(ident(), airtime_s=9, budget_s=36)), "B", 1, NOW)
    p.update(decode(signed(ident(), airtime_s=36, budget_s=36)), "Old", 1, NOW - 4 * 3600)
    assert p.load(NOW) == pytest.approx(0.75)


def test_status_due():
    p = Peers(Store(":memory:"))
    assert p.status_due(NOW, start=True)
    p.status_sent(NOW)
    assert not p.status_due(NOW + 1800, start=True)
    assert p.status_due(NOW + 3601, start=True)
    assert not p.status_due(NOW + 3601)
    assert p.status_due(NOW + 3601, busy=True)
    assert p.status_due(NOW + 6 * 3600)


# ------------------------------------------------------------------ hub

class SigningClient(FakeClient):
    def __init__(self, me):
        super().__init__()
        self.me = me
        self.data = []

    async def sign(self, data):
        return self.me.sign(data)

    async def send_channel_data(self, idx, data_type, payload):
        self.data.append((idx, data_type, payload))
        return True


@pytest.fixture
def hub(tmp_path):
    cfg = {"limits": {"user_cooldown_s": 0, "quiet_s": 0, "max_packet_bytes": 255},
           "channels": [{"idx": 1, "name": "#bot"}],
           "notify": {"targets": [{"kind": "channel", "channel": "#bot"}],
                      "events": {"update": True}}}
    (tmp_path / "config.json").write_text(json.dumps(cfg))
    h = Hub(tmp_path / "config.json", tmp_path)
    me = ident()
    h.client = SigningClient(me)
    h.slots = {1: {"name": "#bot", "ok": True}, 4: {"name": "#openbot", "ok": True}}
    h.correlator.channel_hashes[1] = chan_hash("#bot")
    h.node.update(name="LibertyHillBot", pubkey=me.get_public_key().hex())
    return h


async def test_a_verified_status_is_recorded_with_its_advert_name(hub):
    other = ident()
    hub.store.upsert_node(other.get_public_key().hex(), name="SaBot", type="chat")
    await hub._on_channel_data(4, DATA_TYPE, signed(other), 6.0, 2)
    (row,) = hub.peers.rows()
    assert (row["name"], row["version"], row["hops"]) == ("SaBot", "2.0.0", 2)


async def test_an_unknown_key_is_named_by_its_prefix(hub):
    other = ident()
    await hub._on_channel_data(4, DATA_TYPE, signed(other), 6.0, 0)
    assert hub.peers.rows()[0]["name"] == other.get_public_key().hex()[:8]


@pytest.mark.parametrize("idx,dtype", [(1, DATA_TYPE), (4, 0x1234)])
async def test_other_channels_and_types_are_ignored(hub, idx, dtype):
    await hub._on_channel_data(idx, dtype, signed(ident()), 6.0, 0)
    assert hub.peers.rows() == []


async def test_forged_and_own_statuses_are_ignored(hub):
    bad = bytearray(signed(ident()))
    bad[45] ^= 1
    await hub._on_channel_data(4, DATA_TYPE, bytes(bad), 6.0, 0)
    await hub._on_channel_data(4, DATA_TYPE, signed(hub.client.me), 6.0, 0)
    assert hub.peers.rows() == []


async def test_a_busy_neighbour_slows_this_bot_down(hub):
    await hub._on_channel_data(4, DATA_TYPE, signed(ident(), airtime_s=36, budget_s=36), 6.0, 1)
    assert hub.etiquette.load_factor == 2.0


async def test_a_newer_version_nearby_tells_the_operator_once(hub):
    for _ in range(2):
        await hub._on_channel_data(4, DATA_TYPE, signed(ident(), version="99.0.0"), 6.0, 1)
    notes = [j.text for j in hub.tx._jobs if j.kind == "notify"]
    assert len(notes) == 1 and "99.0.0" in notes[0] and __version__ in notes[0]


async def test_sends_a_signed_status_on_openbot(hub):
    await hub._send_status(start=True)
    (job,) = list(hub.tx._jobs)
    assert job.channel_idx == 4 and job.data_type == DATA_TYPE and job.kind == "status"
    st = decode(job.data)
    assert st["pubkey"] == hub.node["pubkey"] and st["version"] == __version__
    assert st["budget_s"] == 36 and st["active"] is True
    await hub._send_status(start=True)                     # not again within the hour
    assert len(hub.tx) == 1
    assert await hub._transmit(job)
    assert hub.client.data == [(4, DATA_TYPE, job.data)]


async def test_no_status_without_the_channel(hub):
    del hub.slots[4]
    await hub._send_status(start=True)
    assert len(hub.tx) == 0


async def test_openbots_command_lists_verified_bots_only_on_openbot(hub):
    from .helpers import channel_msg, grp_frame
    other = ident()
    hub.store.upsert_node(other.get_public_key().hex(), name="SaBot", type="chat")
    await hub._on_channel_data(4, DATA_TYPE, signed(other), 6.0, 1)
    hub.correlator.channel_hashes[4] = chan_hash("#openbot")
    raw, pl = grp_frame("bob: !openbots", channel="#openbot")
    await hub._on_raw_frame(raw, 6.0, -90)
    await hub._on_message(channel_msg("bob: !openbots", pl, idx=4))
    assert [j.text for j in hub.tx._jobs] == [
        "openbots: LibertyHillBot %s (me), SaBot 2.0.0" % __version__]
    hub.tx._jobs.clear()
    await deliver(hub, "bob: !openbots")
    assert len(hub.tx) == 0


def test_runtime(hub, tmp_path):
    hub._write_runtime()
    ob = json.loads((tmp_path / "runtime.json").read_text())["openbots"]
    assert ob["slot"] == 4 and ob["peers"] == [] and ob["load_factor"] == 1.0
