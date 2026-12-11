"""The hub feeds channel discovery and tells the operator about new channels."""

import json

import pytest

from openhop_openbot.hub import Hub

from .helpers import chan_hash, grp_frame
from .test_hub import FakeClient, deliver


@pytest.fixture
def hub(tmp_path):
    cfg = {"limits": {"user_cooldown_s": 0, "quiet_s": 0, "max_packet_bytes": 255},
           "regions": ["#tx-dfw"],
           "discovery": {"names": ["#mine"]},
           "notify": {"targets": [{"kind": "channel", "channel": "#bot"}],
                      "events": {"channels": True}}}
    (tmp_path / "config.json").write_text(json.dumps(cfg))
    h = Hub(tmp_path / "config.json", tmp_path)
    h.client = FakeClient()
    h.slots = {1: {"name": "#bot", "ok": True}}
    h.correlator.channel_hashes[1] = chan_hash("#bot")
    h.node.update(name="openbot")
    return h


async def heard(h, channel, text="hi"):
    raw, _ = grp_frame("x: " + text, channel=channel, real=True)
    await h._on_raw_frame(raw, 5.0, -90)


def notes(h):
    return [j.text for j in h.tx._jobs if j.kind == "notify"]


async def test_a_heard_packet_on_a_candidate_lists_it_and_notifies_once(hub):
    await heard(hub, "#mine")
    await heard(hub, "#mine", "again")
    rows, _ = hub.discovery.listing()
    assert [r["name"] for r in rows] == ["#mine"]
    assert notes(hub) == ["New channel heard nearby: #mine (your list)"]


async def test_region_names_are_candidates(hub):
    await heard(hub, "#tx-dfw")
    assert [r["name"] for r in hub.discovery.listing()[0]] == ["#tx-dfw"]


async def test_the_bots_slots_count_but_are_not_news(hub):
    await heard(hub, "#bot")
    assert [r["source"] for r in hub.discovery.listing()[0]] == ["slot"]
    assert notes(hub) == []


async def test_tags_in_chat_become_candidates(hub):
    await heard(hub, "#lhtx-wx")
    await deliver(hub, "bob: come over to #lhtx-wx")
    assert "#lhtx-wx" in [r["name"] for r in hub.discovery.listing()[0]]
    assert notes(hub) == ["New channel heard nearby: #lhtx-wx (seen in chat)"]


async def test_on_air_add_notifies_with_who(hub):
    await heard(hub, "#houston")
    await deliver(hub, "bob: !channel add #houston")
    texts = [j.text for j in hub.tx._jobs]
    assert "#houston: listed, 1 heard" in texts
    assert "New channel heard nearby: #houston (suggested by bob)" in texts


async def test_mailbox_actions(hub):
    await heard(hub, "#houston")
    assert (await hub.execute("channel_add", {"name": "#houston"}))["status"] == "listed"
    assert (await hub.execute("channel_hide", {"name": "#houston"}))["changed"] is True
    assert hub.discovery.listing()[0] == []
    assert (await hub.execute("channel_show", {"name": "#houston"}))["changed"] is True
    with pytest.raises(ValueError):
        await hub.execute("channel_add", {"name": "nope"})


async def test_corescope_names(hub):
    class CS:
        base = "https://cs.example"

        def channels(self):
            return [{"name": "#fromcs", "count": 3, "last": None}]

    hub.engine.corescope = CS()
    await heard(hub, "#fromcs")
    assert await hub.refresh_channel_names(force=True) == {"names": 1, "listed": 1}
    assert notes(hub) == ["New channel heard nearby: #fromcs (from CoreScope)"]


def test_runtime_block(hub, tmp_path):
    hub._write_runtime()
    rt = json.loads((tmp_path / "runtime.json").read_text())
    assert rt["discovery"]["enabled"] is True
    assert {"channels", "private_7d", "candidates", "samples", "corescope"} <= set(rt["discovery"])


async def test_disabled_listens_to_nothing(hub, tmp_path):
    cfg = json.loads((tmp_path / "config.json").read_text())
    cfg["discovery"]["enabled"] = False
    (tmp_path / "config.json").write_text(json.dumps(cfg))
    hub._reload_config()
    await heard(hub, "#mine")
    assert hub.discovery.listing()[0] == []


async def test_public_traffic_is_public_not_private(hub):
    from openhop_openbot.hub import _public_secret
    raw, _ = grp_frame("x: hi", channel="Public", real=True, secret=_public_secret())
    await hub._on_raw_frame(raw, 5.0, -90)
    rows, private = hub.discovery.listing()
    assert [r["name"] for r in rows] == ["Public"] and private == 0
