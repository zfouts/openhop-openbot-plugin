"""updates.auto: the hub installs a verified newer release, once per version."""

import asyncio

import pytest

import openhop_openbot.hub as hubmod
from openhop_openbot.config import deep_merge, defaults, validate
from openhop_openbot.services.selfupdate import UpdateError

from .test_notify_hub import make_hub

LATEST = {"version": "99.0.0", "tag": "v99.0.0", "url": "",
          "wheel": {"name": "openhop_openbot_plugin-99.0.0-py3-none-any.whl",
                    "url": "https://github.com/o/r/x.whl", "sha256": "0" * 64},
          "sums_url": None}


class PM:
    def __init__(self, fail=None):
        self.calls, self.fail = [], fail

    def call(self, op, **kw):
        self.calls.append((op, kw))
        if self.fail == op:
            raise UpdateError("manager said no")
        return {}


@pytest.fixture
def setup(tmp_path, monkeypatch):
    def make(auto=True, fetch_ok=True, fail=None, events=("update", "problems")):
        h = make_hub(tmp_path, events=events, updates={"auto": auto})
        pm = PM(fail)
        monkeypatch.setattr(hubmod, "PluginManager", lambda path: pm)

        def fetch(release, dest, download=None):
            if not fetch_ok:
                raise UpdateError("SHA-256 mismatch")
            p = dest / release["wheel"]["name"]
            dest.mkdir(parents=True, exist_ok=True)
            p.write_bytes(b"x")
            return p

        monkeypatch.setattr(hubmod, "fetch_verified", fetch)
        return h, pm
    return make


async def test_auto_installs_then_restarts(setup):
    h, pm = setup()
    await h._auto_update(LATEST)
    assert [c[0] for c in pm.calls] == ["install", "restart"]
    assert pm.calls[0][1]["wheel_path"].endswith("openhop_openbot_plugin-99.0.0-py3-none-any.whl")
    assert pm.calls[1][1] == {"plugin_id": "openhop.openbot"}
    assert h.update_info["auto_state"]["state"] == "restarting"


async def test_a_bad_checksum_installs_nothing_and_tells_the_operator(setup, monkeypatch):
    h, pm = setup(fetch_ok=False)
    sent = []
    monkeypatch.setattr(h, "notify", lambda *a, **k: sent.append(a) or {"sent": 1})
    await h._auto_update(LATEST)
    assert pm.calls == []
    st = h.update_info["auto_state"]
    assert st["state"] == "failed" and "SHA-256" in st["error"]
    assert sent and sent[-1][0] == "problems"


async def test_tried_once_per_version_then_after_an_hour(setup):
    h, pm = setup(fail="install")
    await h._auto_update(LATEST)
    assert not h._auto_update_due(LATEST)
    h.update_info["auto_state"]["at"] -= 3601
    assert h._auto_update_due(LATEST)


async def test_off_by_default_and_the_check_runs_when_on(setup):
    h, _ = setup(auto=False, events=())
    assert not h._auto_update_due(LATEST)
    assert not h._update_due()                      # no update notices either: no requests
    h2, _ = setup(auto=True, events=())
    assert h2._update_due()


async def test_apply_update_starts_it(setup):
    h, pm = setup()
    h._apply_update(LATEST, None)
    for _ in range(50):
        await asyncio.sleep(0.01)
        if len(pm.calls) == 2:
            break
    assert [c[0] for c in pm.calls] == ["install", "restart"]


def test_config():
    cfg, problems = validate(deep_merge(defaults(), {}))
    assert cfg["updates"] == {"auto": False} and not problems
    cfg, problems = validate(deep_merge(defaults(), {"updates": {"auto": "yes"}}))
    assert cfg["updates"]["auto"] is False and any("updates.auto" in p for p in problems)
