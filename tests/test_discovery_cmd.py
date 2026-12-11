"""!channel on air, CoreScope's channel names, the discovery config."""

import pytest

from openhop_openbot.config import deep_merge, defaults, validate as _validate
from openhop_openbot.engine.bot import Request
from openhop_openbot.engine.notify import EVENTS
from openhop_openbot.mesh.discovery import Discovery
from openhop_openbot.mesh.etiquette import command_yields
from openhop_openbot.services.corescope import CoreScope, CoreScopeError

from .helpers import grp_payload
from .test_engine import make

ADMIN = "ab" * 32


def setup(admins=(ADMIN,)):
    eng, store = make({"discovery": {"enabled": True, "admins": list(admins), "names": [],
                                     "corescope": True}})
    for c in eng.cfg["commands"]:
        c["cooldown_s"] = 0
    d = Discovery(store)
    d.configure(enabled=True, names=[], regions=[])
    eng.discovery = d
    return eng, d


def ask(eng, text, dm=None, sender="bob"):
    if dm is not None:
        r = Request(sender=sender, text=text, channel="dm", sender_prefix=bytes.fromhex(dm)[:6])
    else:
        r = Request(sender=sender, text=text, channel="#bot", channel_idx=1, region="*")
    return eng.handle(r).reply


def hear(d, channel, n=1):
    for i in range(n):
        d.heard("%s-%d" % (channel, i), grp_payload("m%d" % i, channel))


def test_the_default_command_lists_channels():
    eng, d = setup()
    assert ask(eng, "!channel") == "no channels heard yet"
    hear(d, "#test", 3)
    hear(d, "#weather", 1)
    hear(d, "#zzprivate", 2)
    assert ask(eng, "!channels") == "channels heard here: #test, #weather"


def test_corescope_seeds_the_list_and_marks_what_was_heard_here():
    import time
    eng, d = setup()
    now = time.time()
    d.set_remote([{"name": "#wardriving", "count": 900, "last": now - 60},
                  {"name": "#test", "count": 500, "last": now - 600},
                  {"name": "#old", "count": 9999, "last": now - 2 * 86400}], now)
    hear(d, "#test")
    hear(d, "#local")
    d.suggest("#local", "onair")
    assert ask(eng, "!channel") == "channels: #wardriving, #test*, #local* (* heard here)"
    d.hide("#wardriving")
    assert ask(eng, "!channel") == "channels: #test*, #local* (* heard here)"


def test_only_the_top_five_go_on_air():
    import time
    eng, d = setup()
    now = time.time()
    d.set_remote([{"name": "#c%d" % i, "count": 100 - i, "last": now} for i in range(9)], now)
    assert ask(eng, "!channel") == "channels: #c0, #c1, #c2, #c3, #c4"


def test_anyone_can_add():
    eng, d = setup()
    hear(d, "#houston", 2)
    assert ask(eng, "!channel add #houston") == "#houston: listed, 2 heard"
    assert ask(eng, "!channel add #houston") == "#houston: already listed"
    assert ask(eng, "!channel add #later") == "#later: not heard yet, will list it when I do"
    assert ask(eng, "!channel add houston") == "houston: not a channel name"
    assert d.take_new()[0][:3] == ("#houston", "onair", "bob")


def test_del_needs_an_admin_dm():
    eng, d = setup()
    hear(d, "#houston")
    d.suggest("#houston", "onair")
    assert ask(eng, "!channel del #houston") == "admins only, by DM"
    assert ask(eng, "!channel del #houston", dm="cd" * 32) == "admins only, by DM"
    assert ask(eng, "!channel del #houston", dm=ADMIN) == "#houston: hidden"
    assert "#houston" not in ask(eng, "!channel")
    assert ask(eng, "!channel add #houston") == "#houston: already listed"
    assert ask(eng, "!channel add #houston", dm=ADMIN) == "#houston: shown"
    assert ask(eng, "!channel del #nope", dm=ADMIN) == "#nope: not listed"


def test_dry_run_changes_nothing():
    eng, d = setup()
    hear(d, "#houston")
    r = Request(sender="bob", text="!channel add #houston", channel="#bot", channel_idx=1,
                region="*")
    assert eng.handle(r, dry_run=True).reply == "#houston: would list it, 1 heard"
    assert d.listing()[0] == []


def test_without_discovery():
    eng, _ = make()
    assert ask(eng, "!channel") == "channel discovery is off"


def test_channel_does_not_yield():
    assert command_yields({"id": "channel"}) is False


def test_channels_event():
    assert "channels" in EVENTS


class Get:
    def __init__(self, status, data):
        self.status, self.data = status, data

    def __call__(self, url, headers, timeout):
        self.url = url
        return self.status, self.data


def test_corescope_channel_names():
    data = {"channels": [{"name": "#wardriving", "messageCount": 9,
                          "lastActivity": "2026-12-11T22:18:40Z"},
                         {"name": "Public"}, {"name": "#a b"},
                         {"hash": "x"}, {"name": "#Houston", "messageCount": "x"}]}
    get = Get(200, data)
    cs = CoreScope("https://cs.example", get=get)
    assert cs.channel_names() == ["#wardriving", "#Houston"]
    assert get.url == "https://cs.example/api/channels"
    rows = cs.channels()
    assert rows[0] == {"name": "#wardriving", "count": 9, "last": 1797027520.0}
    assert rows[1] == {"name": "#Houston", "count": 0, "last": None}


@pytest.mark.parametrize("status,data", [(200, {"channels": []}), (500, {}), (200, [])])
def test_corescope_channel_names_empty_or_failed(status, data):
    with pytest.raises(CoreScopeError):
        CoreScope("https://cs.example", get=Get(status, data)).channel_names()


def validate(over):
    return _validate(deep_merge(defaults(), over))


def test_config_defaults():
    cfg, problems = validate({})
    assert not problems
    assert cfg["discovery"] == {"enabled": True, "admins": [], "names": [], "corescope": True}
    assert any(c["id"] == "channel" for c in cfg["commands"])
    assert cfg["notify"]["events"]["channels"] is False


def test_config_checks_admins_and_names():
    cfg, problems = validate({"discovery": {"admins": [ADMIN, "zz", "abcd"],
                                            "names": ["#ok", "bad name"], "enabled": "yes"}})
    assert cfg["discovery"]["admins"] == [ADMIN]
    assert cfg["discovery"]["names"] == ["#ok"]
    assert cfg["discovery"]["enabled"] is True
    assert sum("discovery" in p for p in problems) == 4
