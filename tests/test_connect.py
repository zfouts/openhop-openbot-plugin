"""Turn off, and following the companion to a new address (Connect, Rotate key)."""

import asyncio
import json

import pytest

from openhop_openbot.config import deep_merge, defaults, validate as _validate
from openhop_openbot.hub import Hub
from openhop_openbot.mesh.companion import CompanionClient
from openhop_openbot.mesh.txqueue import TxJob

from .helpers import chan_hash
from .test_hub import FakeClient, deliver


class MovableClient(FakeClient):
    def __init__(self):
        super().__init__()
        self.moves = []

    def retarget(self, host, port):
        self.moves.append((host, port))
        self.host, self.port = host, port
        return True


def write(tmp_path, cfg):
    (tmp_path / "config.json").write_text(json.dumps(cfg))


@pytest.fixture
def hub(tmp_path):
    write(tmp_path, {"limits": {"user_cooldown_s": 0, "quiet_s": 0}})
    h = Hub(tmp_path / "config.json", tmp_path)
    h.client = MovableClient()
    h.slots = {1: {"name": "#bot", "ok": True}}
    h.correlator.channel_hashes[1] = chan_hash("#bot")
    h.node.update(name="openbot")
    return h


def reload(h, tmp_path, **over):
    cfg = json.loads((tmp_path / "config.json").read_text())
    cfg.update(over)
    write(tmp_path, cfg)
    h._cfg_sig = None
    assert h._reload_config()


async def test_a_new_port_moves_the_companion_session(hub, tmp_path):
    reload(hub, tmp_path, companion={"host": "127.0.0.1", "port": 5009})
    assert hub.client.moves == [("127.0.0.1", 5009)]
    reload(hub, tmp_path, log_level="DEBUG")
    assert hub.client.moves == [("127.0.0.1", 5009)]          # unchanged: stays


async def test_turning_off_cancels_what_is_queued_and_waiting(hub, tmp_path):
    hub.tx.put(TxJob(text="queued", channel_idx=1))
    sleeper = asyncio.ensure_future(asyncio.sleep(60))
    hub._follow_ups.add(sleeper)
    reload(hub, tmp_path, active=False)
    await asyncio.sleep(0)
    assert len(hub.tx) == 0 and sleeper.cancelled()
    assert not hub._tx_failures
    outcomes = [r["outcome"] for r in hub.store._q("SELECT outcome FROM tx_log")]
    assert outcomes == ["dropped"]


async def test_off_answers_nothing_and_sends_nothing(hub, tmp_path):
    reload(hub, tmp_path, active=False)
    await deliver(hub, "bob: !ping")
    assert len(hub.tx) == 0
    assert hub.activity[-1]["kind"] == "skip" and "turned off" in hub.activity[-1]["detail"]
    assert hub.send_text(1, "hello") is False
    reload(hub, tmp_path, active=True)
    await deliver(hub, "bob: !ping")
    assert len(hub.tx) == 1


def test_runtime_reports_active_and_address(hub, tmp_path):
    hub._write_runtime()
    st = json.loads((tmp_path / "runtime.json").read_text())["status"]
    assert st["active"] is True and st["companion_port"] == 5001


def test_config_checks_active():
    cfg, problems = _validate(deep_merge(defaults(), {"active": "no"}))
    assert cfg["active"] is True and any("active" in p for p in problems)
    cfg, problems = _validate(deep_merge(defaults(), {}))
    assert cfg["active"] is True and not problems


async def test_client_retarget_switches_address_and_wakes_a_retry():
    c = CompanionClient("127.0.0.1", 1)               # nothing listens: it backs off
    task = asyncio.ensure_future(c.run())
    await asyncio.sleep(0.1)
    assert c.retarget("127.0.0.1", 2) is True
    assert (c.host, c.port) == ("127.0.0.1", 2)
    assert c.retarget("127.0.0.1", 2) is False
    await asyncio.sleep(0.1)
    assert not task.done()                               # still trying, at the new address
    await c.stop()
    await asyncio.wait_for(task, 2)
