"""Transmit etiquette: quiet air, yielding to other bots, the hourly airtime budget."""

from dataclasses import dataclass
from typing import Optional, Tuple

import pytest

from openhop_openbot.config import deep_merge, defaults, validate as _validate
from openhop_openbot.mesh.etiquette import (
    LIMITS,
    Etiquette,
    command_yields,
    mentions,
)


@dataclass
class Job:
    yield_to: Optional[Tuple[int, str]] = None
    asked_at: float = 0.0
    quiet_since: Optional[float] = None
    cost: Optional[float] = 0.5


def make(**limits):
    e = Etiquette(cost=lambda job: job.cost)
    e.configure(limits)
    return e


WALL = 1_800_000_000.0


# ---------------------------------------------------------------- quiet air

def test_sends_when_nothing_was_heard():
    assert make().clear(Job(), 100.0, WALL).action == "send"


def test_waits_for_quiet_air():
    e = make(quiet_s=2)
    e.heard(100.0)
    v = e.clear(Job(), 100.5, WALL)
    assert v.action == "wait" and v.wait_s == pytest.approx(1.5)
    assert e.quiet_waits == 1
    assert e.clear(Job(), 102.0, WALL).action == "send"


def test_quiet_zero_turns_it_off():
    e = make(quiet_s=0)
    e.heard(100.0)
    assert e.clear(Job(), 100.0, WALL).action == "send"


def test_a_busy_mesh_holds_a_job_at_most_quiet_max_s():
    e = make(quiet_s=2, quiet_max_s=5)
    job = Job()
    for t in (100.0, 102.0, 104.0):
        e.heard(t)
        assert e.clear(job, t + 0.1, WALL).action == "wait"
    e.heard(105.0)
    assert e.clear(job, 105.2, WALL).action == "send"   # waited 5.1 s since 100.1
    assert e.quiet_waits == 1                           # one job, counted once


# ---------------------------------------------------------------- yielding

def test_another_answer_after_the_request_drops_the_reply():
    e = make()
    e.answered(1, "Bob", "OtherBot", 50.0)
    v = e.clear(Job(yield_to=(1, "bob"), asked_at=49.0), 51.0, WALL)
    assert v.action == "drop" and v.reason == "answered by OtherBot"
    assert e.yielded == 1


def test_names_compare_without_case_or_extra_spaces():
    e = make()
    e.answered(1, "  Mesh   Bob ", "X", 50.0)
    assert e.clear(Job(yield_to=(1, "mesh bob"), asked_at=49.0), 51.0, WALL).action == "drop"


def test_an_answer_before_the_request_does_not_count():
    e = make()
    e.answered(1, "bob", "X", 40.0)
    assert e.clear(Job(yield_to=(1, "bob"), asked_at=49.0), 51.0, WALL).action == "send"


def test_an_answer_on_another_channel_does_not_count():
    e = make()
    e.answered(2, "bob", "X", 50.0)
    assert e.clear(Job(yield_to=(1, "bob"), asked_at=49.0), 51.0, WALL).action == "send"


def test_answers_expire():
    e = make()
    e.answered(1, "bob", "X", 50.0)
    assert e.clear(Job(yield_to=(1, "bob"), asked_at=49.0), 50.0 + 121, WALL).action == "send"


def test_jobs_that_do_not_yield_ignore_answers():
    e = make()
    e.answered(1, "bob", "X", 50.0)
    assert e.clear(Job(asked_at=49.0), 51.0, WALL).action == "send"


def test_reply_delay_grows_with_hops_up_to_six():
    e = make(yield_hop_s=2, yield_jitter_s=2)
    assert e.reply_delay(0, 0.0) == 0
    assert e.reply_delay(3, 0.5) == pytest.approx(7.0)
    assert e.reply_delay(10, 0.0) == 12
    assert e.reply_delay(None, 0.0) == 12


def test_mentions():
    assert mentions("@[Bob] hi @[Mesh Ann]!") == ["Bob", "Mesh Ann"]
    assert mentions("@[] @[open no close") == []
    assert mentions("") == []


@pytest.mark.parametrize("cmd,want", [
    ({"id": "wx"}, True),
    ({"id": "help"}, True),
    ({"id": "mycmd"}, True),
    ({"id": "path"}, False),
    ({"id": "stats"}, False),
    ({"id": "path", "yield": True}, True),
    ({"id": "wx", "yield": False}, False),
    ({"id": "wx", "yield": None}, True),
])
def test_command_yields(cmd, want):
    assert command_yields(cmd) is want


# ---------------------------------------------------------------- budget

def test_budget_rolls_off_after_an_hour():
    e = make()
    e.spend(10.0, WALL)
    e.spend(5.0, WALL + 1800)
    assert e.used(WALL + 1800) == pytest.approx(15.0)
    assert e.used(WALL + 3600) == pytest.approx(5.0)


def test_load_spent_counts_unknown_airtime_as_one_second():
    e = make()
    e.load_spent([(WALL - 10, None), (WALL - 20, 2.5), (WALL - 4000, 9.0)])
    assert e.used(WALL) == pytest.approx(3.5)


def test_a_frame_over_the_budget_is_dropped():
    e = make(tx_airtime_s_per_hour=10)
    e.spend(9.8, WALL)
    v = e.clear(Job(cost=0.5), 1.0, WALL + 1)
    assert v.action == "drop" and v.reason == "airtime cap"
    assert e.capped == 1
    assert e.clear(Job(cost=0.1), 1.0, WALL + 1).action == "send"


def test_unknown_cost_counts_as_one_second():
    e = make(tx_airtime_s_per_hour=10)
    e.spend(9.5, WALL)
    assert e.clear(Job(cost=None), 1.0, WALL).action == "drop"


def test_a_yielded_job_is_not_counted_as_capped():
    e = make(tx_airtime_s_per_hour=1)
    e.spend(1.0, WALL)
    e.answered(1, "bob", "X", 50.0)
    res = e.clear(Job(yield_to=(1, "bob"), asked_at=49.0), 51.0, WALL)
    assert res.reason.startswith("answered")
    assert e.capped == 0


def test_configure_ignores_bad_values():
    e = make(quiet_s="x", tx_airtime_s_per_hour=99999)
    assert e.quiet_s == LIMITS["quiet_s"][0]
    assert e.tx_airtime_s_per_hour == LIMITS["tx_airtime_s_per_hour"][0]


# ---------------------------------------------------------------- config

def validate(over):
    return _validate(deep_merge(defaults(), over))


def test_config_defaults_the_new_limits():
    cfg, problems = validate({"limits": {}})
    assert not problems
    for key, (default, _, _) in LIMITS.items():
        assert cfg["limits"][key] == default


def test_config_reports_out_of_range_limits():
    cfg, problems = validate({"limits": {"quiet_s": 99, "tx_airtime_s_per_hour": 0}})
    assert cfg["limits"]["quiet_s"] == 2
    assert cfg["limits"]["tx_airtime_s_per_hour"] == 36
    assert any("limits.quiet_s" in p for p in problems)
    assert any("limits.tx_airtime_s_per_hour" in p for p in problems)


def test_config_checks_command_yield():
    cfg, problems = validate({"commands": [
        {"id": "a", "trigger": "!a", "yield": "yes"},
        {"id": "b", "trigger": "!b", "yield": False},
    ]})
    by_id = {c["id"]: c for c in cfg["commands"]}
    assert by_id["a"]["yield"] is None and by_id["b"]["yield"] is False
    assert any("command a" in p and "yield" in p for p in problems)


# ---------------------------------------------------------------- neighbours' load

def test_a_busy_neighbourhood_stretches_quiet_air_and_reply_delay():
    e = make(quiet_s=2, yield_hop_s=2, yield_jitter_s=0)
    e.set_load(0.4)
    assert e.load_factor == 1.0
    e.set_load(0.75)
    assert e.load_factor == pytest.approx(1.5)
    assert e.reply_delay(2, 0.0) == pytest.approx(6.0)
    e.heard(100.0)
    assert e.clear(Job(), 102.5, WALL).action == "wait"          # 3 s of quiet needed now
    e.set_load(5)
    assert e.load_factor == 2.0
