"""The hub feeds the etiquette: answers heard, frames heard, airtime spent."""

import json
import time

import pytest

from openhop_openbot.hub import Hub

from .helpers import chan_hash, channel_msg, grp_frame
from .test_hub import FakeClient, deliver


@pytest.fixture
def hub(tmp_path):
    cfg = {"limits": {"user_cooldown_s": 0, "yield_hop_s": 2, "yield_jitter_s": 2,
                      "max_packet_bytes": 255}}
    (tmp_path / "config.json").write_text(json.dumps(cfg))
    h = Hub(tmp_path / "config.json", tmp_path)
    h.client = FakeClient()
    h.slots = {1: {"name": "#bot", "ok": True}}
    h.correlator.channel_hashes[1] = chan_hash("#bot")
    h.node.update(name="openbot", self_pos=(32.8, -97.2))
    h._rand = lambda: 0.5
    return h


def usage_rows(h):
    return [dict(r) for r in h.store._q("SELECT cmd_id, outcome, reason FROM usage")]


async def test_yielding_reply_is_held_back_per_hop(hub):
    t0 = time.monotonic()
    await deliver(hub, "bob: !help", path=bytes.fromhex("a1b2c3d4"))   # 2 hops
    (job,) = list(hub.tx._jobs)
    assert job.yield_to == (1, "bob")
    assert job.not_before - t0 == pytest.approx(2 * 2 + 0.5 * 2, abs=0.5)
    assert job.usage and job.usage["cmd_id"] == "help"
    assert usage_rows(hub) == []                 # recorded once its fate is known


async def test_non_yielding_reply_goes_at_once(hub):
    t0 = time.monotonic()
    await deliver(hub, "bob: !ping", path=bytes.fromhex("a1b2c3d4"))
    (job,) = list(hub.tx._jobs)
    assert job.yield_to is None and job.usage is None
    assert job.not_before - t0 < 0.5
    assert usage_rows(hub) == [{"cmd_id": "ping", "outcome": "answered", "reason": None}]


async def test_another_bots_answer_cancels_the_reply(hub):
    await deliver(hub, "bob: !help")
    (job,) = list(hub.tx._jobs)
    await deliver(hub, "OtherBot: @[bob] commands: !wx !path")
    v = hub.etiquette.clear(job, time.monotonic(), time.time())
    assert v.action == "drop" and v.reason == "answered by OtherBot"
    hub._on_tx_result(job, False, v.reason)
    assert usage_rows(hub) == [{"cmd_id": "help", "outcome": "skipped", "reason": "yielded"}]
    assert hub.activity[-1]["kind"] == "skip"
    assert not hub._tx_failures
    tx = [dict(r) for r in hub.store._q("SELECT outcome FROM tx_log")]
    assert tx == [{"outcome": "dropped"}]


async def test_a_sent_yielding_reply_records_answered(hub):
    await deliver(hub, "bob: !help")
    (job,) = list(hub.tx._jobs)
    hub._on_tx_result(job, True, "")
    assert usage_rows(hub) == [{"cmd_id": "help", "outcome": "answered", "reason": None}]


async def test_the_bots_own_mention_is_not_an_answer(hub):
    await deliver(hub, "bob: !help")
    (job,) = list(hub.tx._jobs)
    await deliver(hub, "openbot: @[bob] hello")
    assert hub.etiquette.clear(job, time.monotonic(), time.time()).action != "drop"


async def test_dm_replies_never_yield(hub):
    from openhop_openbot.mesh.companion import Message
    hub._contacts[b"\x01" * 6] = "bob"
    await hub._on_message(Message(text="!help", timestamp=1, snr=5.0, path_len=0,
                                  channel_idx=None, sender_prefix=b"\x01" * 6))
    (job,) = list(hub.tx._jobs)
    assert job.yield_to is None


async def test_heard_frames_mean_busy_air(hub):
    raw, _ = grp_frame("x: hi", channel="#other")
    await hub._on_raw_frame(raw, 5.0, -90)
    assert hub.etiquette._last_heard is not None


def test_budget_survives_a_restart(tmp_path):
    (tmp_path / "config.json").write_text("{}")
    h = Hub(tmp_path / "config.json", tmp_path)
    h.node["radio"] = None
    h._record_tx("reply", "#bot", 40, "sent")         # radio unknown: 1 s
    h.store.record_tx(kind="reply", channel="#bot", nbytes=40, airtime_ms=2500.0,
                      outcome="sent")
    h.store.record_tx(kind="reply", channel="#bot", nbytes=40, airtime_ms=900.0,
                      outcome="dropped")
    assert h.etiquette.used(time.time()) == pytest.approx(1.0)
    h2 = Hub(tmp_path / "config.json", tmp_path)
    assert h2.etiquette.used(time.time()) == pytest.approx(3.5)


async def test_hitting_the_cap_notifies_once(hub, monkeypatch):
    calls = []
    monkeypatch.setattr(hub, "notify", lambda *a, **k: calls.append((a, k)) or {"sent": 1})
    await deliver(hub, "bob: !ping")
    (job,) = list(hub.tx._jobs)
    hub._on_tx_result(job, False, "airtime cap")
    assert calls and calls[0][0][0] == "problems" and calls[0][1]["key"] == "airtime"
    assert not hub._tx_failures


async def test_runtime_reports_tx(hub, tmp_path):
    hub._write_runtime()
    rt = json.loads((tmp_path / "runtime.json").read_text())
    assert set(rt["tx"]) == {"airtime_hour_s", "budget_s", "yielded", "capped", "quiet_waits"}
    assert rt["tx"]["budget_s"] == 36
