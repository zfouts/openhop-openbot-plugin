"""OpenBots find each other on #openbot: a hello, welcomes, a list."""

import json

import pytest

from openhop_openbot.engine.peers import (
    HELLO,
    Peers,
    hello_text,
    parse,
    welcome_text,
)
from openhop_openbot.hub import Hub
from openhop_openbot.store import Store

from .helpers import chan_hash
from .test_hub import FakeClient, deliver

NOW = 1_800_000_000.0


def test_texts_and_parsing():
    assert hello_text("2.0.0") == HELLO + " (OpenBot 2.0.0)"
    assert parse(hello_text("2.0.0")) == ("hello", None, "2.0.0")
    assert parse(HELLO) == ("hello", None, None)
    assert welcome_text("Sa Bot", "2.0.0") == "@[Sa Bot] welcome, OpenBot 2.0.0 here"
    assert parse(welcome_text("Sa Bot", "2.0.0")) == ("welcome", "Sa Bot", "2.0.0")
    assert parse("hello there") is None
    assert parse(HELLO + " please") is None


def test_peers_are_recorded_and_listed():
    p = Peers(Store(":memory:"))
    p.seen("SaBot", "2.0.0", NOW - 100, hops=2)
    p.seen("SaBot", None, NOW)                       # a hello without a version keeps it
    p.seen("OldBot", "1.9.0", NOW - 10 * 86400)
    rows = p.rows()
    assert rows[0]["name"] == "SaBot" and rows[0]["version"] == "2.0.0"
    assert rows[0]["last_seen"] == NOW and rows[0]["hops"] == 2
    assert [r["name"] for r in p.recent(NOW)] == ["SaBot"]      # last 7 days


def test_welcome_once_a_day_per_peer():
    p = Peers(Store(":memory:"))
    assert p.should_welcome("SaBot", NOW)
    p.welcomed("SaBot", NOW)
    assert not p.should_welcome("sabot", NOW + 3600)
    assert p.should_welcome("SaBot", NOW + 86401)


def test_hello_at_most_once_a_day_and_kept_across_restarts():
    store = Store(":memory:")
    p = Peers(store)
    assert p.hello_due(NOW)
    p.said_hello(NOW)
    assert not Peers(store).hello_due(NOW + 3600)
    assert Peers(store).hello_due(NOW + 86401)


# ------------------------------------------------------------------ hub

@pytest.fixture
def hub(tmp_path):
    cfg = {"limits": {"user_cooldown_s": 0, "quiet_s": 0, "max_packet_bytes": 255},
           "channels": [{"idx": 1, "name": "#bot"}]}
    (tmp_path / "config.json").write_text(json.dumps(cfg))
    h = Hub(tmp_path / "config.json", tmp_path)
    h.client = FakeClient()
    h.slots = {1: {"name": "#bot", "ok": True}, 4: {"name": "#openbot", "ok": True}}
    h.correlator.channel_hashes[1] = chan_hash("#bot")
    h.correlator.channel_hashes[4] = chan_hash("#openbot")
    h.node.update(name="LibertyHillBot")
    h._rand = lambda: 0.0
    return h


def texts(h):
    return [(j.channel_idx, j.text) for j in h.tx._jobs]


async def on_openbot(h, text):
    from .helpers import channel_msg, grp_frame
    raw, pl = grp_frame(text, channel="#openbot")
    await h._on_raw_frame(raw, 6.0, -90)
    await h._on_message(channel_msg(text, pl, idx=4))


async def test_says_hello_once_on_connect(hub):
    hub._say_hello()
    hub._say_hello()
    from openhop_openbot import __version__
    assert texts(hub) == [(4, hello_text(__version__))]


async def test_no_hello_without_the_channel(hub):
    del hub.slots[4]
    hub._say_hello()
    assert texts(hub) == []


async def test_a_hello_is_welcomed_once_and_recorded(hub):
    from openhop_openbot import __version__
    await on_openbot(hub, "SaBot: " + hello_text("2.0.0"))
    await on_openbot(hub, "SaBot: " + hello_text("2.0.0"))
    jobs = list(hub.tx._jobs)
    assert [(j.channel_idx, j.text) for j in jobs] == [(4, welcome_text("SaBot", __version__))]
    assert jobs[0].yield_to is None
    assert 5 <= jobs[0].not_before - __import__("time").monotonic() + 0.5 <= 61
    assert hub.peers.rows()[0]["name"] == "SaBot"


async def test_a_welcome_records_the_bot_that_sent_it(hub):
    await on_openbot(hub, "SaBot: " + welcome_text("LibertyHillBot", "2.0.0"))
    assert [(r["name"], r["version"]) for r in hub.peers.rows()] == [("SaBot", "2.0.0")]
    assert texts(hub) == []


async def test_a_hello_on_another_channel_is_ignored(hub):
    await deliver(hub, "SaBot: " + hello_text("2.0.0"))
    assert hub.peers.rows() == [] and texts(hub) == []


async def test_openbots_command_only_on_openbot(hub):
    from openhop_openbot import __version__
    hub.peers.seen("SaBot", "2.0.0", __import__("time").time())
    await on_openbot(hub, "bob: !openbots")
    assert texts(hub) == [(4, "openbots: LibertyHillBot %s (me), SaBot 2.0.0" % __version__)]
    hub.tx._jobs.clear()
    await deliver(hub, "bob: !openbots")
    assert texts(hub) == []


def test_runtime(hub, tmp_path):
    hub._write_runtime()
    rt = json.loads((tmp_path / "runtime.json").read_text())
    assert rt["openbots"]["slot"] == 4 and rt["openbots"]["peers"] == []


async def test_hello_and_welcome_are_never_split(hub, tmp_path):
    from openhop_openbot import __version__
    hub.cfg["limits"]["max_packet_bytes"] = 64           # would split anything long
    hub.node["name"] = "A Rather Long Bot Name Here"
    hub._say_hello()
    await on_openbot(hub, "SaBot: " + hello_text("2.0.0"))
    got = [j.text for j in hub.tx._jobs]
    assert got == [hello_text(__version__), welcome_text("SaBot", __version__)]
    assert all(j.part is None for j in hub.tx._jobs)
