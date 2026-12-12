#!/usr/bin/env python3
"""Serve the web console locally against a real bot, without openHop.

    python scripts/dev_ui.py --data /tmp/openbot-dev/data [--fixture runtime.json] [--update]

Starts the bot on DATA (config.json, openbot.db; a copy of a repeater's data
directory works) with no companion, serves ui/ on http://127.0.0.1:8765/, and
stands in for the openHop endpoints the console calls: plugin settings,
runtime, updates and the companion identity API. Saves and mailbox actions
(usage, nodes, test, ...) reach the real bot, so they answer for real.

The bot has no radio here, so the parts of runtime.json that only a live
companion fills (status, channel slots, contacts, counters, activity) are
taken from FIXTURE, a runtime.json saved from a running repeater, when given.
Automatic updates are switched off in DATA's config before the bot starts.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent.parent
UI = ROOT / "ui"
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
         ".css": "text/css; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml"}
# What a bot with no radio cannot report; shown from the fixture instead.
FROM_FIXTURE = ("status", "channels", "contacts", "counters", "activity", "regions_seen",
                "openbots", "tx", "commands", "auto_bans", "notify")


def read_json(path: Path, default=None):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return default


def write_json(path: Path, data) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2))
    os.replace(tmp, path)


class State:
    def __init__(self, args):
        self.data = Path(args.data).resolve()
        self.config = self.data / "config.json"
        self.fixture = read_json(Path(args.fixture), {}) if args.fixture else {}
        self.update = args.update
        self.started = time.time()
        self.version = "0.0.0"
        port = int((read_json(self.config, {}).get("companion") or {}).get("port") or 5001)
        key = ((self.fixture.get("status") or {}).get("pubkey")) or "ab" * 32
        name = ((self.fixture.get("status") or {}).get("node_name")) or "OpenBot"
        self.companions = [{"name": "OpenBot", "public_key": key,
                            "settings": {"node_name": name, "tcp_port": port,
                                         "bind_address": "127.0.0.1"}}]

    def runtime(self) -> dict:
        live = read_json(self.data / "runtime.json", {}) or {}
        if not live:
            return {}
        self.version = live.get("version") or self.version
        fx = self.fixture
        if fx:
            # Shift the fixture's clock so "3m ago" still reads "3m ago".
            shift = time.time() - float(fx.get("timestamp") or time.time())
            for k in FROM_FIXTURE:
                if k in fx:
                    live[k] = json.loads(json.dumps(fx[k]))
            for ev in live.get("activity") or []:
                if isinstance(ev.get("ts"), (int, float)):
                    ev["ts"] += shift
            for c in live.get("commands") or []:
                if c.get("last_fired"):
                    c["last_fired"] += shift
            if fx.get("started_at"):
                live["started_at"] = fx["started_at"] + shift
            cfg = read_json(self.config, {}) or {}
            st = live.setdefault("status", {})
            st["active"] = cfg.get("active") is not False
            st["companion_port"] = (cfg.get("companion") or {}).get("port")
            st["config_problems"] = (read_json(self.data / "runtime.json", {})
                                     .get("status") or {}).get("config_problems") or []
        return live

    def updates(self) -> dict:
        out = {"success": True, "installedVersion": self.version,
               "repository": "zfouts/openhop-openbot-plugin", "latestVersion": self.version,
               "updateAvailable": False, "releaseTag": "v" + self.version,
               "releaseUrl": "https://github.com/zfouts/openhop-openbot-plugin/releases"}
        if self.update:
            out.update(latestVersion="9.9.0", releaseTag="v9.9.0", updateAvailable=True,
                       releaseNotes="## Added\n- A pretend release, for looking at the update "
                                    "notice.\n\n## Fixed\n- Nothing real.")
        return out


class Handler(BaseHTTPRequestHandler):
    state: State

    def log_message(self, *a):  # quiet
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _body(self) -> dict:
        n = int(self.headers.get("Content-Length") or 0)
        try:
            return json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            return {}

    def do_GET(self):
        s, u = self.state, urlparse(self.path)
        if u.path == "/api/plugins/settings":
            return self._json({"success": True, "config": read_json(s.config),
                               "defaults": read_json(ROOT / "config.default.json", {})})
        if u.path == "/api/plugins/runtime":
            return self._json({"success": True, "runtime": s.runtime()})
        if u.path == "/api/plugins/updates":
            return self._json(s.updates())
        if u.path == "/api/identities":
            return self._json({"success": True,
                               "data": {"configured_companions": s.companions}})
        if u.path == "/api/stats":
            return self._json({"success": True,
                               "data": {"uptime_seconds": time.time() - s.started}})
        rel = u.path.lstrip("/") or "index.html"
        f = (UI / rel).resolve()
        if UI not in f.parents or not f.is_file():
            return self._json({"success": False, "error": "not found"}, 404)
        body = f.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", TYPES.get(f.suffix, "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        s, u, body = self.state, urlparse(self.path), self._body()
        if u.path == "/api/plugins/settings":
            cfg = body.get("config")
            if not isinstance(cfg, dict):
                return self._json({"success": False, "error": "config must be an object"}, 400)
            write_json(s.config, cfg)
            return self._json({"success": True})
        if u.path == "/api/create_identity":
            st = body.get("settings") or {}
            comp = {"name": body.get("name") or "OpenBot", "public_key": os.urandom(32).hex(),
                    "settings": st}
            s.companions.append(comp)
            return self._json({"success": True, "data": {"name": comp["name"]},
                               "message": "created"})
        if u.path == "/api/plugins/update":
            return self._json({"success": False,
                               "error": "the dev server cannot install updates"}, 400)
        return self._json({"success": False, "error": "not found"}, 404)

    def do_DELETE(self):
        s, u = self.state, urlparse(self.path)
        if u.path == "/api/delete_identity":
            name = (parse_qs(u.query).get("name") or [""])[0]
            s.companions[:] = [c for c in s.companions if c["name"] != name]
            return self._json({"success": True, "message": "deleted"})
        return self._json({"success": False, "error": "not found"}, 404)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", required=True, help="data directory holding config.json")
    ap.add_argument("--fixture", help="a runtime.json saved from a running repeater")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--update", action="store_true", help="pretend a newer release is out")
    ap.add_argument("--no-bot", action="store_true",
                    help="serve DATA as it is, without starting the bot")
    args = ap.parse_args()
    state = State(args)
    cfg = read_json(state.config)
    if not isinstance(cfg, dict):
        print("no config.json in %s" % state.data, file=sys.stderr)
        return 2
    cfg.setdefault("updates", {})["auto"] = False   # never self-update from a dev copy
    cfg.pop("_cmd", None)
    write_json(state.config, cfg)
    bot = None
    if not args.no_bot:
        env = {**os.environ, "OPENHOP_PLUGIN_DATA": str(state.data), "PYTHONPATH": str(ROOT)}
        bot = subprocess.Popen([sys.executable, "-m", "openhop_openbot.main"], env=env,
                               cwd=str(state.data))
    Handler.state = state
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print("console on http://127.0.0.1:%d/  (data: %s)" % (args.port, state.data))
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        if bot:
            bot.terminate()
    return 0


if __name__ == "__main__":
    sys.exit(main())
