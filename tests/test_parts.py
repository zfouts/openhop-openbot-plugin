"""Long texts go out as numbered, packet-sized parts."""

import pytest

from openhop_openbot.config import deep_merge, defaults, validate as _validate
from openhop_openbot.engine.parts import LIMITS, budget, settings, split, text_room
from openhop_openbot.mesh.airtime import text_packet_bytes

NAME = "LibertyHillBot"


def nbytes(s):
    return len(s.encode("utf-8"))


def test_text_room_is_the_most_that_fits_the_packet():
    for dm, scoped in ((False, False), (False, True), (True, False)):
        room = text_room(99, node_name=NAME, dm=dm, scoped=scoped)
        assert text_packet_bytes("x" * room, node_name=NAME, dm=dm, scoped=scoped) <= 99
        assert text_packet_bytes("x" * (room + 1), node_name=NAME, dm=dm, scoped=scoped) > 99


def test_text_room_limits():
    assert text_room(255) == 160
    assert text_room(64, node_name="n" * 40, scoped=True) == 16


def test_budget():
    assert budget(59, 1) == 59
    assert budget(59, 4) == 4 * 55


def test_a_text_that_fits_is_unchanged():
    assert split("pong 3 hops", 59, 4) == ["pong 3 hops"]


def test_parts_are_labelled_and_fit():
    text = ", ".join("!cmd%d" % i for i in range(16))
    parts = split(text, 40, 4)
    assert len(parts) > 1
    n = len(parts)
    for i, p in enumerate(parts, 1):
        assert p.startswith("%d/%d " % (i, n))
        assert nbytes(p) <= 40
    # nothing lost: every item is in some part, whole
    joined = " ".join(p[4:] for p in parts)
    for i in range(16):
        assert "!cmd%d" % i in joined.replace(",", " ").split()


def test_breaks_between_items_never_inside():
    text = "commands: !path, !ping, !mpath, !seen, !whois, !stats, !wx, !help"
    for p in split(text, 30, 4):
        body = p[4:]
        assert not body.endswith(",") and not body.startswith(" ")
        for word in body.replace(",", " ").split():
            assert word in text.replace(",", " ").split()


def test_path_breaks_after_a_hop():
    text = ">".join("%04x" % i for i in range(30))
    parts = split(text, 40, 4)
    assert all(p[4:].endswith(">") for p in parts[:-1])


def test_mention_stays_first():
    text = "@[bob] " + " ".join("word%d" % i for i in range(30))
    parts = split(text, 40, 4)
    assert parts[0].startswith("@[bob] 1/")
    assert all(not p.startswith("@[") for p in parts[1:])


def test_a_huge_mention_is_just_text():
    parts = split("@[" + "n" * 40 + "] hello there friend", 40, 4)
    assert parts[0].startswith("1/") and all(nbytes(p) <= 40 for p in parts)


def test_utf8_is_never_cut():
    text = "é" * 100
    for p in split(text, 41, 4):
        p.encode("utf-8")           # decodes cleanly
        assert nbytes(p) <= 41


def test_too_long_ends_with_an_ellipsis():
    text = " ".join("w%d" % i for i in range(200))
    parts = split(text, 40, 3)
    assert len(parts) == 3 and parts[-1].endswith("…") and nbytes(parts[-1]) <= 40
    assert parts[-1].startswith("3/3 ")
    assert parts[-1][4:-1].split()[-1] in text.split()      # cut between words


def test_one_part_allowed_just_clamps():
    text = " ".join("w%d" % i for i in range(200))
    (p,) = split(text, 40, 1)
    assert nbytes(p) <= 40 and p.endswith("…")


def test_empty():
    assert split("", 40, 4) == [""]


def test_settings_ignores_bad_values():
    assert settings({}) == (99, 4, 10.0)
    assert settings({"max_packet_bytes": 1, "max_parts": "x", "part_gap_s": 5}) == (99, 4, 5.0)


def validate(over):
    return _validate(deep_merge(defaults(), over))


def test_config_defaults_and_ranges():
    cfg, problems = validate({"limits": {}})
    assert not problems
    for key, (default, _, _) in LIMITS.items():
        assert cfg["limits"][key] == default
    cfg, problems = validate({"limits": {"max_packet_bytes": 300, "max_parts": 2.5}})
    assert cfg["limits"]["max_packet_bytes"] == 99 and cfg["limits"]["max_parts"] == 4
    assert any("limits.max_packet_bytes" in p for p in problems)
    assert any("limits.max_parts" in p for p in problems)
