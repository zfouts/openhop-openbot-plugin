"""Config backups: a copy on every change, kept for roll-back."""

import json

import pytest

from openhop_openbot.backups import KEEP_LAST, Backups, changes
from openhop_openbot.hub import Hub

DAY = 86400
T0 = 1_800_000_000.0


def test_a_copy_per_change_and_none_for_no_change(tmp_path):
    b = Backups(tmp_path)
    assert b.save({"a": 1}, "1.0", now=T0)
    assert not b.save({"a": 1, "_cmd": {"id": "x"}}, "1.0", now=T0 + 1)    # mailbox only
    assert b.save({"a": 2}, "1.0", now=T0 + 2)
    rows = b.list()
    assert [r["config_changes"] for r in rows] == [["a"], ["(first copy)"]]
    assert b.get(rows[0]["id"]) == {"a": 2}


def test_changes_name_commands_added_and_removed():
    old = {"commands": [{"id": "ping"}, {"id": "wx"}], "limits": {"x": 1}, "regions": []}
    new = {"commands": [{"id": "ping"}, {"id": "version"}], "limits": {"x": 2}, "regions": []}
    assert changes(old, new) == ["commands +version -wx", "limits"]


def test_retention_keeps_the_last_n_and_one_a_day(tmp_path):
    b = Backups(tmp_path)
    for d in range(40):                         # 40 days, three saves a day
        for k in range(3):
            b.save({"n": d * 10 + k}, "1.0", now=T0 + d * DAY + k * 60)
    now = T0 + 39 * DAY + 200
    b.prune(now)
    rows = b.list()
    days = {int(r["saved_at"] // DAY) for r in rows}
    assert len(rows) <= KEEP_LAST + 30
    assert all(now - r["saved_at"] <= 30 * DAY + DAY or r in rows[:KEEP_LAST] for r in rows)
    assert len(days) >= 30                      # one a day for 30 days survives


def test_reason_and_bad_ids(tmp_path):
    b = Backups(tmp_path)
    b.save({"a": 1}, "1.0", now=T0, reason="before update to 2.0.0")
    assert b.list()[0]["reason"] == "before update to 2.0.0"
    for bad in ("../../etc/passwd", "", "x" * 300):
        with pytest.raises(ValueError):
            b.get(bad)


def test_force_saves_even_unchanged(tmp_path):
    b = Backups(tmp_path)
    b.save({"a": 1}, "1.0", now=T0)
    assert b.save({"a": 1}, "1.0", now=T0 + 5, reason="before update", force=True)


# ------------------------------------------------------------------ hub

def write(tmp_path, cfg):
    (tmp_path / "config.json").write_text(json.dumps(cfg))


async def test_the_hub_backs_up_each_saved_change(tmp_path):
    write(tmp_path, {"limits": {"quiet_s": 1}})
    h = Hub(tmp_path / "config.json", tmp_path)
    write(tmp_path, {"limits": {"quiet_s": 3}})
    h._cfg_sig = None
    h._reload_config()
    rows = (await h.execute("backups", {}))["backups"]
    assert len(rows) == 2 and rows[0]["config_changes"] == ["limits"]
    got = await h.execute("backup_get", {"id": rows[1]["id"]})
    assert got["config"] == {"limits": {"quiet_s": 1}}
