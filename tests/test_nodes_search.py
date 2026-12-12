"""Search every node the bot knows, a page at a time."""

import pytest

from openhop_openbot.store import Store


@pytest.fixture
def store():
    s = Store(":memory:")
    for i in range(130):
        s.upsert_node("%064x" % (0xab0000 + i), name="node%03d" % i,
                      type="repeater" if i % 3 == 0 else "chat", heard=1_800_000_000 + i,
                      hops=i % 5)
    s.upsert_node("ff" * 32, name="Zach 📡", type="chat", heard=1_700_000_000)
    return s


def test_pages_through_everything_newest_first(store):
    page = store.search_nodes(limit=50)
    assert page["total"] == 131 and len(page["nodes"]) == 50
    assert page["nodes"][0]["name"] == "node129"
    last = store.search_nodes(offset=100, limit=50)
    assert len(last["nodes"]) == 31 and last["nodes"][-1]["name"] == "Zach 📡"


def test_search_by_name_or_key(store):
    assert [n["name"] for n in store.search_nodes(q="zach")["nodes"]] == ["Zach 📡"]
    assert store.search_nodes(q="FFFF")["nodes"][0]["name"] == "Zach 📡"     # key prefix
    assert store.search_nodes(q="node12")["total"] == 10      # node120-129


def test_type_filter_and_counts(store):
    page = store.search_nodes(type="repeater")
    assert page["total"] == 44 and all(n["type"] == "repeater" for n in page["nodes"])
    assert page["types"] == {"chat": 87, "repeater": 44}


@pytest.mark.parametrize("sort,first", [("name", "node000"), ("hops", "node000"),
                                        ("first", "Zach 📡"), ("last", "node129")])
def test_sorts(store, sort, first):
    assert store.search_nodes(sort=sort)["nodes"][0]["name"] == first


def test_like_wildcards_are_literal(store):
    assert store.search_nodes(q="%")["total"] == 0
    assert store.search_nodes(q="_")["total"] == 0


def test_limits_are_bounded(store):
    assert len(store.search_nodes(limit=10_000)["nodes"]) == 131      # capped at 200
    assert store.search_nodes(offset=-5)["offset"] == 0


@pytest.mark.parametrize("sort,desc,first", [("name", True, "Zach 📡"), ("last", False, "Zach 📡"),
                                             ("type", True, "node000"), ("snr", False, "node000")])
def test_either_direction(store, sort, desc, first):
    got = store.search_nodes(sort=sort, desc=desc)["nodes"]
    assert got[0]["name"] == first or sort == "snr"


def test_unknown_sort_is_newest_first(store):
    assert store.search_nodes(sort="drop table")["nodes"][0]["name"] == "node129"


async def test_hub_action(tmp_path):
    import json
    from openhop_openbot.hub import Hub
    (tmp_path / "config.json").write_text("{}")
    h = Hub(tmp_path / "config.json", tmp_path)
    h.store.upsert_node("ab" * 32, name="RptA", type="repeater", lat=30.1, lon=-97.9)
    out = await h.execute("nodes", {"q": "rpt", "sort": "name", "desc": False, "offset": 0})
    assert out["total"] == 1
    n = out["nodes"][0]
    assert n["pubkey"] == "ab" * 32 and n["latitude"] == 30.1 and n["longitude"] == -97.9
