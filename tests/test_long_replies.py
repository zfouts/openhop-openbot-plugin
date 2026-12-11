"""The hub sends long texts as numbered parts and resends a part on request."""

import json
import time

import pytest

from openhop_openbot.hub import Hub
from openhop_openbot.mesh.airtime import text_packet_bytes

from .helpers import chan_hash
from .test_hub import FakeClient, deliver

CMDS = [{"id": "c%d" % i, "trigger": "!command%d" % i, "reply": "x"} for i in range(12)]
CMDS.append({"id": "help", "trigger": "!help", "reply": "@[{sender}] {help}", "yield": True})


@pytest.fixture
def hub(tmp_path):
    cfg = {"limits": {"user_cooldown_s": 0, "quiet_s": 0, "yield_hop_s": 0,
                      "yield_jitter_s": 0, "part_gap_s": 10},
           "commands": CMDS}
    (tmp_path / "config.json").write_text(json.dumps(cfg))
    h = Hub(tmp_path / "config.json", tmp_path)
    h.client = FakeClient()
    h.slots = {1: {"name": "#bot", "ok": True}}
    h.correlator.channel_hashes[1] = chan_hash("#bot")
    h.node.update(name="openbot", self_pos=(32.8, -97.2))
    h._rand = lambda: 0.0
    return h


def jobs(h):
    return list(h.tx._jobs)


async def test_a_long_reply_goes_out_as_spaced_numbered_parts(hub):
    t0 = time.monotonic()
    await deliver(hub, "bob: !help")
    parts = jobs(hub)
    n = len(parts)
    assert n >= 2
    assert parts[0].text.startswith("@[bob] 1/%d " % n)
    for i, job in enumerate(parts):
        assert job.part == (i + 1, n) and job.group == parts[0].group is not None
        if i:
            assert job.text.startswith("%d/%d " % (i + 1, n))
        assert text_packet_bytes(job.text, node_name="openbot", scoped=True) <= 99
        assert job.not_before - t0 == pytest.approx(10 * i, abs=0.5)
        assert job.yield_to == (1, "bob")
    assert parts[0].group_rest == tuple(j.text for j in parts[1:])
    assert all(j.group_rest == () for j in parts[1:])
    assert parts[0].usage and all(j.usage is None for j in parts[1:])
    joined = " ".join(j.text for j in parts)
    assert all("!command%d" % i in joined for i in range(12))


async def test_part_one_costs_the_whole_reply(hub):
    hub.node["radio"] = {"freq_hz": 910525000, "bw_hz": 62500, "sf": 7, "cr": 5}
    await deliver(hub, "bob: !help")
    first, *rest = jobs(hub)
    one = hub._job_airtime_s(rest[0].__class__(text=first.text, channel_idx=1, scope=first.scope))
    assert hub._job_airtime_s(first) > one


async def test_a_dropped_part_cancels_the_rest(hub):
    await deliver(hub, "bob: !help")
    first = jobs(hub)[0]
    hub.tx._jobs.remove(first)
    hub._on_tx_result(first, False, "airtime cap")
    assert jobs(hub) == []
    assert not hub._tx_failures
    outcomes = [r["outcome"] for r in hub.store._q("SELECT outcome FROM tx_log")]
    assert set(outcomes) == {"dropped"}


async def test_once_part_one_is_sent_the_rest_stop_yielding(hub):
    await deliver(hub, "bob: !help")
    first = jobs(hub)[0]
    hub.tx._jobs.remove(first)
    hub._on_tx_result(first, True, "")
    assert jobs(hub) and all(j.yield_to is None for j in jobs(hub))


async def test_a_short_reply_is_one_unlabelled_frame(hub):
    await deliver(hub, "bob: !command1")
    (job,) = jobs(hub)
    assert job.text == "x" and job.group is None and job.part is None


async def test_n_of_n_resends_that_part(hub):
    await deliver(hub, "bob: !help")
    parts = [j.text for j in jobs(hub)]
    n = len(parts)
    hub.tx._jobs.clear()
    await deliver(hub, "bob: 2/%d" % n)
    (job,) = jobs(hub)
    assert job.text == parts[1] and job.yield_to is None and job.group is None
    hub.tx._jobs.clear()
    await deliver(hub, "bob: 2 of %d" % n)           # again within a minute: no
    assert jobs(hub) == []
    await deliver(hub, "bob: 1/%d" % n)
    assert [j.text for j in jobs(hub)] == [parts[0]]


async def test_resend_needs_a_stored_reply_from_that_sender(hub):
    await deliver(hub, "bob: !help")
    n = len(jobs(hub))
    hub.tx._jobs.clear()
    await deliver(hub, "ann: 2/%d" % n)               # someone else
    await deliver(hub, "bob: 2/%d" % (n + 1))         # wrong count
    await deliver(hub, "bob: %d/%d" % (n + 1, n))     # no such part
    await deliver(hub, "bob: 2/%d please" % n)        # not the whole message
    assert jobs(hub) == []


async def test_resend_forgets_after_ten_minutes(hub, monkeypatch):
    await deliver(hub, "bob: !help")
    n = len(jobs(hub))
    hub.tx._jobs.clear()
    real = time.monotonic
    monkeypatch.setattr(time, "monotonic", lambda: real() + 601)
    await deliver(hub, "bob: 2/%d" % n)
    assert jobs(hub) == []


async def test_notifications_and_sends_are_split_too(hub):
    long = " ".join("word%d" % i for i in range(40))
    assert hub.send_text(1, long)
    assert len(jobs(hub)) > 1 and all(j.group == jobs(hub)[0].group for j in jobs(hub))


def test_dry_run_shows_the_parts(hub):
    out = hub.dry_run({"text": "!help", "channel": "#bot"})
    assert len(out["parts"]) >= 2 and out["parts"][0].startswith("@[tester] 1/")
