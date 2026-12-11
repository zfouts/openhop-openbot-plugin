"""Built-ins fill the reply's whole budget, not one 160-byte frame."""

from openhop_openbot.engine import builtins
from openhop_openbot.engine.parts import budget, text_room

from .test_engine import make, req


def test_text_budget_follows_the_limits():
    eng, _ = make()
    room = text_room(99, node_name="openbot", scoped=True)
    assert eng.text_budget(req()) == budget(room, 4)
    eng, _ = make({"limits": {**eng.cfg["limits"], "max_parts": 1}})
    assert eng.text_budget(req()) == room
    dm = req(channel="dm", channel_idx=None, sender_prefix=b"\x01" * 6)
    eng, _ = make()
    assert eng.text_budget(dm) == budget(text_room(99, node_name="openbot", dm=True), 4)


def test_help_lists_every_command():
    cmds = [{"id": "c%d" % i, "trigger": "!command%d" % i, "reply": "x"} for i in range(20)]
    cmds.append({"id": "help", "trigger": "!help", "reply": "{help}"})
    eng, _ = make({"commands": cmds})
    out = eng.handle(req("!help")).reply
    assert len(out.encode()) > 160
    assert all("!command%d" % i in out for i in range(20))


def test_path_keeps_every_hop_when_the_budget_allows():
    hops = ["%04x" % (0xa000 + i) for i in range(40)]           # 40 x 5 B > 160
    eng, _ = make()
    out = eng.handle(req("!path", hops=hops, hops_n=40)).reply
    assert "…" not in out and all(h in out for h in hops)


def test_builtins_without_a_budget_keep_one_frame():
    assert builtins.room({}) == 160
    assert builtins.fits("x" * 160) and not builtins.fits("x" * 161)
    assert builtins.fits("x" * 200, {"max_bytes": 220})


def test_part_bytes_in_the_context():
    eng, _ = make()
    room = text_room(99, node_name="openbot", scoped=True)
    assert eng.part_bytes(req()) == room - 4
    eng, _ = make({"limits": {**eng.cfg["limits"], "max_parts": 1}})
    assert eng.part_bytes(req()) == room
