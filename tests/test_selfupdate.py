"""Automatic updates: download, verify SHA-256, install through openHop's plugin manager."""

import hashlib
import json
import socket
import threading

import pytest

from openhop_openbot.services.github import latest_release
from openhop_openbot.services.selfupdate import (
    PluginManager,
    UpdateError,
    fetch_verified,
    parse_sums,
)

WHEEL = b"PK\x03\x04 pretend wheel"
SHA = hashlib.sha256(WHEEL).hexdigest()
NAME = "openhop_openbot_plugin-2.0.0-py3-none-any.whl"
BASE = "https://github.com/o/r/releases/download/v2.0.0/"


def release(digest="sha256:" + SHA, sums=True):
    assets = [{"name": NAME, "browser_download_url": BASE + NAME, "digest": digest}]
    if sums:
        assets.append({"name": NAME + ".sha256", "browser_download_url": BASE + NAME + ".sha256"})
    return {"tag_name": "v2.0.0", "draft": False, "prerelease": False, "assets": assets,
            "html_url": "https://github.com/o/r/releases/tag/v2.0.0"}


def test_latest_release_carries_the_wheel_and_its_checksums():
    out = latest_release("o/r", get=lambda url, h, t: (200, [release()]))
    assert out["wheel"] == {"name": NAME, "url": BASE + NAME, "sha256": SHA}
    assert out["sums_url"] == BASE + NAME + ".sha256"


def test_parse_sums():
    assert parse_sums("%s  %s\n" % (SHA, NAME), NAME) == SHA
    assert parse_sums(SHA.upper() + "\n", NAME) == SHA          # a bare hash
    assert parse_sums("%s  other.whl\n" % SHA, NAME) is None
    assert parse_sums("junk", NAME) is None


class Download:
    def __init__(self, files):
        self.files, self.urls = files, []

    def __call__(self, url, max_bytes):
        self.urls.append(url)
        data = self.files[url]
        if isinstance(data, Exception):
            raise data
        return data


def latest(**kw):
    return latest_release("o/r", get=lambda url, h, t: (200, [release(**kw)]))


def test_a_wheel_matching_both_checksums_is_kept(tmp_path):
    dl = Download({BASE + NAME: WHEEL, BASE + NAME + ".sha256": ("%s  %s" % (SHA, NAME)).encode()})
    path = fetch_verified(latest(), tmp_path, download=dl)
    assert path == tmp_path / NAME and path.read_bytes() == WHEEL


def test_the_digest_alone_is_enough(tmp_path):
    dl = Download({BASE + NAME: WHEEL})
    assert fetch_verified(latest(sums=False), tmp_path, download=dl).exists()


@pytest.mark.parametrize("kw,files", [
    ({}, {BASE + NAME + ".sha256": ("0" * 64 + "  " + NAME).encode()}),     # sums disagree
    ({"digest": "sha256:" + "0" * 64}, {}),                                 # digest disagrees
    ({"digest": None, "sums": False}, {}),                                   # nothing to check
])
def test_a_wheel_that_does_not_check_out_is_refused(tmp_path, kw, files):
    dl = Download({BASE + NAME: WHEEL, BASE + NAME + ".sha256": ("%s  %s" % (SHA, NAME)).encode(),
                   **files})
    with pytest.raises(UpdateError):
        fetch_verified(latest(**kw), tmp_path, download=dl)
    assert list(tmp_path.iterdir()) == []


def test_only_github_urls_are_fetched(tmp_path):
    rel = latest()
    rel["wheel"]["url"] = "https://evil.example/" + NAME
    with pytest.raises(UpdateError):
        fetch_verified(rel, tmp_path, download=Download({}))


def test_only_this_plugins_wheel(tmp_path):
    rel = latest()
    rel["wheel"]["name"] = "../../x.whl"
    with pytest.raises(UpdateError):
        fetch_verified(rel, tmp_path, download=Download({}))


# ------------------------------------------------------- plugin manager IPC

def serve(sock_path, replies):
    """A one-shot fake of openHop's plugin-manager socket."""
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(str(sock_path))
    srv.listen(4)
    seen = []

    def run():
        for reply in replies:
            conn, _ = srv.accept()
            buf = b""
            while not buf.endswith(b"\n"):
                buf += conn.recv(4096)
            req = json.loads(buf)
            seen.append(req)
            for line in reply(req):
                conn.sendall((json.dumps(line) + "\n").encode())
            conn.close()
        srv.close()

    t = threading.Thread(target=run, daemon=True)
    t.start()
    return seen, t


@pytest.fixture
def short_dir():
    import shutil
    import tempfile
    from pathlib import Path
    d = Path(tempfile.mkdtemp(dir="/tmp"))      # AF_UNIX paths are short on macOS
    yield d
    shutil.rmtree(d, ignore_errors=True)


def test_install_waits_for_completion_then_restart(short_dir):
    sock = short_dir / "pm.sock"
    seen, t = serve(sock, [
        lambda r: [{"id": r["id"], "ok": True, "processing": True},
                   {"id": r["id"], "ok": True, "result": {"version": "2.0.0"}}],
        lambda r: [{"id": r["id"], "ok": True, "result": {"state": "RUNNING"}}],
    ])
    pm = PluginManager(sock)
    assert pm.call("install", wheel_path="/x.whl") == {"version": "2.0.0"}
    assert pm.call("restart", plugin_id="openhop.openbot") == {"state": "RUNNING"}
    t.join(2)
    assert seen[0]["op"] == "install" and seen[0]["wheel_path"] == "/x.whl"
    assert seen[0]["completion_protocol"] == 1 and seen[1]["plugin_id"] == "openhop.openbot"


def test_manager_errors_raise(short_dir):
    sock = short_dir / "pm.sock"
    serve(sock, [lambda r: [{"id": r["id"], "ok": False, "error": "nope", "code": 400}]])
    with pytest.raises(UpdateError, match="nope"):
        PluginManager(sock).call("install", wheel_path="/x.whl")
    with pytest.raises(UpdateError):
        PluginManager(short_dir / "missing.sock").call("list")
