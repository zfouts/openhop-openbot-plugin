"""New built-in commands reach configs saved before they existed."""

import json

from openhop_openbot.config import BASELINE_COMMANDS, defaults, load, offer_new_commands


def ids(cfg):
    return [c["id"] for c in cfg["commands"]]


def test_an_old_config_gets_commands_added_since_1_9_0():
    old = {"commands": [{"id": "ping", "trigger": "!ping", "reply": "pong"}]}
    cfg, added = offer_new_commands(old, defaults())
    assert added == ["version", "channel", "openbots"]
    assert ids(cfg) == ["ping", "version", "channel", "openbots"]
    assert set(cfg["commands_offered"]) == {c["id"] for c in defaults()["commands"]}


def test_a_deleted_built_in_stays_deleted():
    offered = [c["id"] for c in defaults()["commands"]]
    cfg, added = offer_new_commands({"commands": [], "commands_offered": offered}, defaults())
    assert added == [] and cfg["commands"] == []


def test_a_command_with_the_same_id_is_not_doubled():
    cfg, added = offer_new_commands({"commands": [{"id": "channel", "trigger": "!ch"}]}, defaults())
    assert added == ["version", "openbots"] and ids(cfg) == ["channel", "version", "openbots"]


def test_baseline_is_the_1_9_0_set():
    assert "channel" not in BASELINE_COMMANDS and "ping" in BASELINE_COMMANDS


def test_load_applies_it(tmp_path):
    p = tmp_path / "config.json"
    p.write_text(json.dumps({"commands": [{"id": "ping", "trigger": "!ping", "reply": "pong"}]}))
    cfg, problems = load(p)
    assert ids(cfg) == ["ping", "version", "channel", "openbots"] and not problems
    assert "channel" in cfg["commands_offered"]


def test_load_without_saved_commands_uses_the_defaults(tmp_path):
    p = tmp_path / "config.json"
    p.write_text("{}")
    cfg, _ = load(p)
    assert ids(cfg) == ids(defaults())
