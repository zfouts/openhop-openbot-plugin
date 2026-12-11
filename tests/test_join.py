"""join: channels the bot joins in any free slot (#openbot by default)."""

import json

import pytest

from openhop_openbot.config import deep_merge, defaults, validate
from openhop_openbot.hub import Hub

from .test_hub import FakeClient


class SlotClient(FakeClient):
    """A radio with some slots already in use."""

    def __init__(self, slots):
        super().__init__()
        self.radio = dict(slots)
        self.writes = []
        self.silent = set()

    async def set_channel(self, idx, name, secret):
        self.writes.append((idx, name))
        self.radio[idx] = name
        return True

    async def get_channel(self, idx):
        if idx in self.silent:
            return None                      # no answer (timeout)
        return self.radio.get(idx, "")


def make(tmp_path, radio, **cfg):
    (tmp_path / "config.json").write_text(json.dumps(cfg))
    h = Hub(tmp_path / "config.json", tmp_path)
    h.client = SlotClient(radio)
    return h


async def test_joins_the_first_free_slot_without_touching_others(tmp_path):
    h = make(tmp_path, {2: "#mine", 3: "Ops"}, channels=[{"idx": 1, "name": "#bot"}])
    await h._provision_channels()
    assert h.client.writes == [(1, "#bot"), (4, "#openbot")]
    assert h.slots[4] == {"name": "#openbot", "ok": True}
    assert h.slots[2]["name"] == "#mine" and h.slots[3]["name"] == "Ops"


async def test_a_slot_already_holding_it_is_reused(tmp_path):
    h = make(tmp_path, {7: "#openbot"})
    await h._provision_channels()
    assert (7, "#openbot") not in h.client.writes and all(w[1] != "#openbot" for w in h.client.writes)
    assert h.slots[7]["name"] == "#openbot"


async def test_a_configured_slot_for_it_counts(tmp_path):
    h = make(tmp_path, {}, channels=[{"idx": 5, "name": "#openbot"}])
    await h._provision_channels()
    assert h.client.writes == [(5, "#openbot")]


async def test_no_free_slot_is_reported_not_forced(tmp_path):
    h = make(tmp_path, {i: "#c%d" % i for i in range(1, 40)}, channels=[])
    await h._provision_channels()
    assert h.client.writes == []
    assert any("no free channel slot" in a.get("detail", "") for a in h.activity)


async def test_a_slot_that_did_not_answer_is_not_taken(tmp_path):
    h = make(tmp_path, {}, channels=[])
    h.client.silent = {1, 2}
    await h._provision_channels()
    assert h.client.writes == [(3, "#openbot")]


async def test_join_can_be_emptied(tmp_path):
    h = make(tmp_path, {}, join=[], channels=[])
    await h._provision_channels()
    assert h.client.writes == []


def test_config():
    cfg, problems = validate(deep_merge(defaults(), {}))
    assert cfg["join"] == ["#openbot"] and not problems
    cfg, problems = validate(deep_merge(defaults(), {"join": ["#ok", "nope", "#ok"]}))
    assert cfg["join"] == ["#ok"] and any("join" in p for p in problems)
