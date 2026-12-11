"""Automatic updates (``updates.auto``, off by default): verified, then installed.

When a newer stable release is out (services/github.py), the bot:

1. downloads its wheel from GitHub into ``data/updates/``;
2. checks the file's SHA-256 against GitHub's digest for the asset and the
   release's published ``.sha256`` file. Every one present must match, and at
   least one must be present; otherwise the file is deleted and nothing is
   installed;
3. asks openHop's plugin manager to install it and restart the plugin, over
   the same Unix socket openHop's own Plugins page uses
   (``plugin-manager.sock``: newline-delimited JSON, ``{"id", "op", ...}``).

The update button on the plugin page does not come through here: it uses
openHop's updater, as before.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import socket
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, Optional
from urllib.parse import urlsplit

MAX_WHEEL_BYTES = 20 * 1024 * 1024
MAX_SUMS_BYTES = 64 * 1024
TIMEOUT_S = 30.0
IPC_TIMEOUT_S = 30.0
IPC_INSTALL_TIMEOUT_S = 900.0     # openHop builds the environment: minutes on a Pi
_HOSTS = ("github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com")
_WHEEL = re.compile(r"^openhop_openbot_plugin-[A-Za-z0-9_.+!-]+-py3-none-any\.whl$")
_HEX64 = re.compile(r"^[0-9a-fA-F]{64}$")

Download = Callable[[str, int], bytes]


class UpdateError(RuntimeError):
    pass


def _github_url(url: str) -> bool:
    parts = urlsplit(url or "")
    return parts.scheme == "https" and parts.hostname in _HOSTS


def _default_download(url: str, max_bytes: int, user_agent: str = "openhop-openbot") -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": user_agent}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as r:  # noqa: S310 - GitHub only
            if not _github_url(r.geturl()):
                raise UpdateError("redirected off GitHub: %s" % urlsplit(r.geturl()).hostname)
            data = r.read(max_bytes + 1)
    except urllib.error.HTTPError as exc:
        raise UpdateError("HTTP %s fetching %s" % (exc.code, url)) from None
    except UpdateError:
        raise
    except Exception as exc:
        raise UpdateError("could not fetch %s: %s" % (url, exc or type(exc).__name__)) from None
    if len(data) > max_bytes:
        raise UpdateError("%s is larger than %d bytes" % (url, max_bytes))
    return data


def parse_sums(text: str, name: str) -> Optional[str]:
    """The SHA-256 for ``name`` in a ``sha256sum`` file (or a file holding just
    the hash), lowercase; None when it isn't there."""
    for line in str(text or "").splitlines():
        parts = line.strip().split()
        if not parts or not _HEX64.match(parts[0]):
            continue
        if len(parts) == 1 or parts[-1].lstrip("*") == name:
            return parts[0].lower()
    return None


def fetch_verified(release: Dict[str, Any], dest_dir: Path, *,
                   download: Optional[Download] = None) -> Path:
    """Download the release's wheel into ``dest_dir`` and verify it. Returns
    its path; raises UpdateError (and leaves nothing behind) otherwise."""
    get = download or _default_download
    whl = release.get("wheel") or {}
    name, url = str(whl.get("name") or ""), str(whl.get("url") or "")
    if not _WHEEL.match(name):
        raise UpdateError("the release has no OpenBot wheel (%r)" % name)
    if not _github_url(url):
        raise UpdateError("the wheel is not on GitHub: %s" % url)
    expected = {}
    if whl.get("sha256"):
        expected["GitHub's digest"] = str(whl["sha256"]).lower()
    sums_url = release.get("sums_url")
    if sums_url:
        if not _github_url(sums_url):
            raise UpdateError("the checksum file is not on GitHub: %s" % sums_url)
        sha = parse_sums(get(sums_url, MAX_SUMS_BYTES).decode("utf-8", "replace"), name)
        if sha is None:
            raise UpdateError("the release's checksum file has no hash for %s" % name)
        expected["the release's .sha256 file"] = sha
    if not expected:
        raise UpdateError("the release publishes no SHA-256 for %s; not installing it" % name)
    data = get(url, MAX_WHEEL_BYTES)
    actual = hashlib.sha256(data).hexdigest()
    for source, sha in expected.items():
        if sha != actual:
            raise UpdateError("SHA-256 of %s is %s, but %s says %s; not installing it"
                              % (name, actual, source, sha))
    dest_dir = Path(dest_dir)
    dest_dir.mkdir(parents=True, exist_ok=True)
    for old in dest_dir.glob("*.whl"):
        old.unlink(missing_ok=True)
    path = dest_dir / name
    tmp = path.with_suffix(".part")
    tmp.write_bytes(data)
    os.replace(tmp, path)
    return path


class PluginManager:
    """Just enough of openHop's plugin-manager socket for an install and a restart."""

    def __init__(self, socket_path: Path):
        self.socket_path = Path(socket_path)
        self._id = int(time.time()) % 100000

    def available(self) -> bool:
        return self.socket_path.exists()

    def call(self, op: str, **params: Any) -> Any:
        self._id += 1
        req = {"id": self._id, "op": op, **params}
        install = op in ("install", "update", "catalogue_install")
        if install:
            req["completion_protocol"] = 1
        try:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.settimeout(IPC_TIMEOUT_S)
            sock.connect(str(self.socket_path))
        except OSError as exc:
            raise UpdateError("openHop's plugin manager is not reachable: %s" % exc) from None
        try:
            sock.sendall((json.dumps(req, separators=(",", ":")) + "\n").encode())
            buf = b""
            while True:
                while b"\n" not in buf:
                    chunk = sock.recv(65536)
                    if not chunk:
                        raise UpdateError("the plugin manager closed the connection")
                    buf += chunk
                line, buf = buf.split(b"\n", 1)
                resp = json.loads(line)
                if not isinstance(resp, dict):
                    raise UpdateError("unexpected answer from the plugin manager")
                if not resp.get("ok"):
                    raise UpdateError(str(resp.get("error") or "plugin manager error"))
                if resp.get("processing") is True:
                    sock.settimeout(IPC_INSTALL_TIMEOUT_S)
                    continue
                return resp.get("result")
        except (OSError, ValueError) as exc:
            raise UpdateError("talking to the plugin manager: %s" % exc) from None
        finally:
            sock.close()


def manager_socket(data_dir: Path) -> Path:
    """``plugin-manager.sock`` in openHop's state folder: the plugin's data is
    ``<state>/plugins/<id>/data``. ``OPENHOP_PLUGIN_SOCKET`` overrides it."""
    env = os.environ.get("OPENHOP_PLUGIN_SOCKET")
    if env:
        return Path(env)
    return Path(data_dir).resolve().parents[2] / "plugin-manager.sock"
