"""The hub: one companion session, everything the bot does around it.

    companion ──► on_raw_frame ──► correlator (hop chain, region) + roster
              └─► on_message ───► Request ──► Engine (worker thread) ──► TxQueue ──► companion
                                                 └─► follow-ups (`!mpath`) ──(wait)──┘
    config.json ──(mtime poll)──► reload + `_cmd` mailbox
    runtime.json ◄── snapshot every few seconds and on change
    scoped frames ──► RegionWatch (which regions this radio hears) ◄── CoreScope's region list

Nothing here blocks the event loop: template rendering (which may call NWS)
runs in a worker thread, and the companion reader only ever enqueues.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import copy
import dataclasses
import itertools
import json
import re
import logging
import math
import os
import random
import tempfile
import time
from collections import Counter, deque
from datetime import datetime
from pathlib import Path
from typing import Any, Deque, Dict, List, Optional

from . import __version__
from .backups import Backups
from .config import PLUGIN_ID, load, read_json
from .engine import parts
from .engine import peers as openbots
from .engine.bot import DM, Engine, FollowUp, Request, chan_norm
from .engine.builtins import BUILTINS, builtin_help
from .engine.pathresolve import split_chain
from .engine.schedule import Schedule
from .engine.templates import clamp_bytes, render
from .engine.moderation import sender_key
from .engine.notify import Notifier
from .engine.usage import (
    parse_window,
    skip_category,
    summarize,
    summarize_airtime,
    summarize_traffic,
)
from .mesh import airtime
from .mesh.companion import Advert, CompanionClient, Message
from .mesh.correlate import FrameCorrelator, region_of
from .mesh.frames import (
    PAYLOAD_TYPE_GRP_TXT,
    REGION_UNKNOWN,
    REGION_UNSCOPED,
    canonical_region,
    channel_hash_byte,
    decode_advert_frame,
    decode_frame_header,
    frame_scope,
    group_text_plain,
    hashtag_secret,
    region_key,
)
from .mesh import beacon
from .mesh.discovery import Discovery, tags
from .mesh.etiquette import HOUR_S, Etiquette, command_yields, mentions, name_key
from .mesh.regionwatch import RegionWatch
from .mesh.txqueue import EXTRA_GAP_S, TxJob, TxQueue
from .services.geocode import Geocoder
from .services.openmeteo import OpenMeteo
from .services.corescope import CoreScope, CoreScopeError, region_name
from .services.github import GitHubError, latest_release, newer, repository
from .services.selfupdate import PluginManager, UpdateError, fetch_verified, manager_socket
from .services.shortener import DEFAULT as DEFAULT_SHORTENER
from .services.shortener import make_shortener
from .store import Store

logger = logging.getLogger("openbot")

ACTIVITY_MAX = 100
CONFIG_POLL_S = 2.0
RUNTIME_HEARTBEAT_S = 5.0
CONTACTS_INTERVAL_S = 300
ANNOUNCE_TICK_S = 15
MAX_FOLLOW_UPS = 16
# Multi-part replies kept so a requester can ask for one part again ("2/3").
RESEND_KEEP_S = 600.0
RESEND_MAX = 64
RESEND_EVERY_S = 60.0           # the same part to the same requester
_RESEND = re.compile(r"\s*([1-8])\s*(?:/|of)\s*([1-8])\s*", re.IGNORECASE)
# Wait this long before replying to an unscoped sender: copies of the same
# packet keep arriving, and one that carries a region means the sender did
# scope it (the plain copy came from a replay or a bridge). At most this many
# wait at once.
NUDGE_SETTLE_S = 8.0
MAX_NUDGES_WAITING = 16
SCOPED_SEEN_S = 120.0
# CoreScope's region list: fetched at start, then this often; a failed fetch
# is retried sooner. The loop looks this often whether one is due.
CS_REGIONS_EVERY_S = 6 * 3600
CS_REGIONS_RETRY_S = 15 * 60
CS_REGIONS_TICK_S = 60.0
CS_REGIONS_MAX = 200
# CoreScope's channel names, for channel discovery (mesh/discovery.py).
CS_NAMES_EVERY_S = 30 * 60     # also what !channel lists: CoreScope's last 24 h
CS_NAMES_RETRY_S = 10 * 60
# Why a channel was a candidate, for the new-channel notification.
CHANNEL_SOURCES = {"chat": "seen in chat", "corescope": "from CoreScope",
                   "operator": "your list", "builtin": "a common name",
                   "page": "added on the page"}
# Operator notifications (engine/notify.py).
UPDATE_EVERY_S = 6 * 3600
UPDATE_RETRY_S = 3600           # after a failed check
UPDATE_FIRST_S = 60.0           # first check this long after start
UPDATE_TICK_S = 60.0
IGNORED_EVERY_S = 24 * 3600     # per sender
PROBLEM_EVERY_S = 6 * 3600      # per kind of problem
TX_FAIL_N, TX_FAIL_WINDOW_S = 3, 600.0
AIRTIME_CAP_EVERY_S = 3600     # 'hit the airtime cap' at most this often
CS_FAIL_N = 3
CONTACTS_MAX = 300


def _public_secret() -> bytes:
    from openhop_core.companion.constants import PUBLIC_GROUP_PSK

    return base64.b64decode(PUBLIC_GROUP_PSK)


def atomic_write_json(path: Path, data: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix="." + path.name + ".", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=1, default=str)
        os.replace(tmp, path)
    finally:
        with contextlib.suppress(OSError):
            os.unlink(tmp)


def split_sender(text: str) -> tuple[str, str]:
    """Channel text arrives as '<sender>: <body>'."""
    name, sep, body = text.partition(": ")
    if not sep or not name or len(name) > 32:
        return "", text
    return name.strip(), body.strip()


class Hub:
    def __init__(self, config_path: Path, data_dir: Path):
        self.config_path = config_path
        self.data_dir = data_dir
        self.runtime_path = data_dir / "runtime.json"
        self.started_at = int(time.time())

        self.cfg: Dict[str, Any] = {}
        self.problems: List[str] = []
        self._cfg_sig: Optional[tuple] = None
        self._reload_config(initial=True)

        self.store = Store(data_dir / "openbot.db")
        self.regionwatch = RegionWatch(self.store)
        self.cs_regions_path = data_dir / "corescope_regions.json"
        self.cs_regions: Dict[str, Any] = self._load_cs_regions()
        self._cs_lock = asyncio.Lock()
        self._cs_seq = 0                                  # fetches finished
        self._cs_last: Optional[tuple] = None             # (ok, result or error) of the last one
        self.node: Dict[str, Any] = {"started_at": self.started_at}
        self.engine = Engine(self.cfg, self.store, node=self.node)
        self.discovery = Discovery(self.store)
        self.engine.discovery = self.discovery
        self.peers = openbots.Peers(self.store)
        self.engine.peers = self.peers
        self._configure_discovery()
        self._known_sig: Any = None
        self.cs_names: Dict[str, Any] = {"attempt_at": None, "fetched_at": None,
                                         "error": None, "names": 0}
        self.user_agent = "openhop-openbot/%s" % __version__
        self._build_services()

        self.notifier = Notifier(self._send_notify)
        self.notifier.configure(self.cfg.get("notify") or {})
        self.notify_state_path = data_dir / "notify_state.json"
        self.notify_state: Dict[str, Any] = self._load_notify_state()
        self.update_info: Dict[str, Any] = {"running": __version__, "latest": None, "url": None,
                                            "available": False, "checked_at": None,
                                            "error": None}
        self._started_notified = False
        self._update_unsent: Optional[Dict[str, str]] = None   # found while the radio was down
        self._tx_failures: Deque[float] = deque(maxlen=TX_FAIL_N)
        self._cs_failures = 0
        self._contacts_list: List[Dict[str, str]] = []

        comp = self.cfg.get("companion") or {}
        self.client = CompanionClient(comp.get("host", "127.0.0.1"), int(comp.get("port", 5001)))
        self.client.on_connected = self._on_connected
        self.client.on_message = self._on_message
        self.client.on_advert = self._on_advert
        self.client.on_raw_frame = self._on_raw_frame
        self.client.on_channel_data = self._on_channel_data

        self.correlator = FrameCorrelator()
        self.region_keys: Dict[str, bytes] = {}
        self._rebuild_regions()
        self.slots: Dict[int, Dict[str, Any]] = {}       # idx -> {name, ok}
        self.channel_secrets: Dict[int, bytes] = {}      # idx -> key, for configured slots
        self._contacts: Dict[bytes, str] = {}            # 6-byte prefix -> name
        self._last_rssi: Optional[int] = None

        limits = self.cfg.get("limits") or {}
        self.etiquette = Etiquette(cost=self._job_airtime_s)
        self.etiquette.configure(limits)
        self._load_budget()
        self._rand = random.random
        self._groups = itertools.count(1)
        # (channel idx or DM key, requester) -> [{t, texts, job, resent}], newest last
        self._resend: Dict[Any, List[Dict[str, Any]]] = {}
        self.tx = TxQueue(self._transmit, gap_s=float(limits.get("tx_gap_s", 2.5)),
                          max_per_min=int(limits.get("tx_max_per_min", 8)),
                          on_result=self._on_tx_result, etiquette=self.etiquette)

        self.counters = Counter()
        self.regions_seen: Counter = Counter()
        self.activity: Deque[Dict[str, Any]] = deque(maxlen=ACTIVITY_MAX)
        self.cmd_stats: Dict[str, Dict[str, Any]] = {}
        self.mailbox_done: Deque[str] = deque(maxlen=50)
        self.mailbox_results: Dict[str, Any] = {}
        self._dirty = asyncio.Event()
        self._stop = asyncio.Event()
        self._ann_minute: Dict[str, str] = {}
        self._follow_ups: set = set()
        self._nudges_waiting: set = set()
        self.nudge_settle_s = NUDGE_SETTLE_S
        self._scoped_seen: Dict[str, float] = {}   # packet hash -> when a scoped copy was heard
        self._keyless_warned: set = set()

    # ------------------------------------------------------------ config ----

    def _cfg_signature(self) -> Optional[tuple]:
        try:
            st = self.config_path.stat()
            return (st.st_mtime_ns, st.st_size)
        except FileNotFoundError:
            return None

    def _reload_config(self, initial: bool = False) -> bool:
        sig = self._cfg_signature()
        if not initial and sig == self._cfg_sig:
            return False
        self._cfg_sig = sig
        try:
            cfg, problems = load(self.config_path)
        except (OSError, ValueError) as exc:
            logger.error("config.json unreadable, keeping the last good config: %s", exc)
            self.problems = [f"config.json unreadable: {exc}"]
            return False
        except Exception as exc:
            logger.error("config.json could not be validated, keeping the last good config: "
                         "%s", exc, exc_info=True)
            self.problems = [f"config.json could not be validated: {exc}"]
            return False
        for p in problems:
            logger.warning("config: %s", p)
        old, old_problems = self.cfg, getattr(self, "_good_problems", [])
        self.cfg, self.problems = cfg, problems
        self._good_problems = list(problems)
        self._backup_config()
        logging.getLogger().setLevel(str(cfg.get("log_level") or "INFO").upper())
        if not initial:
            self.engine.cfg = cfg
            self.notifier.configure(cfg.get("notify") or {})
            new = [p for p in problems if p not in old_problems]
            if new:
                # A count, never the text: a problem can quote config the operator
                # would not want on the air (a ban pattern, a channel's details).
                self.notify("problems", "%d new config problem%s after a save; see the plugin "
                            "page." % (len(new), "" if len(new) == 1 else "s"),
                            key="config", every_s=PROBLEM_EVERY_S)
            self._rebuild_regions()
            self._configure_discovery()
            limits = cfg.get("limits") or {}
            self.tx.gap_s = float(limits.get("tx_gap_s", 2.5))
            self.tx.max_per_min = int(limits.get("tx_max_per_min", 8))
            self.etiquette.configure(limits)
            if (old.get("weather"), old.get("corescope")) != \
                    (cfg.get("weather"), cfg.get("corescope")):
                self._build_services()
            oc, nc = old.get("companion") or {}, cfg.get("companion") or {}
            if (oc.get("host"), oc.get("port")) != (nc.get("host"), nc.get("port")) \
                    and hasattr(self.client, "retarget"):
                host, port = str(nc.get("host") or "127.0.0.1"), int(nc.get("port") or 5001)
                if self.client.retarget(host, port):
                    logger.info("companion moved to %s:%s", host, port)
                    self.log_activity("info", detail="companion now %s:%s" % (host, port))
            if old.get("active", True) is not False and cfg.get("active") is False:
                self._turn_off()
            elif old.get("active") is False and cfg.get("active") is not False:
                logger.info("turned on")
                self.log_activity("info", detail="turned on")
            if (old.get("node") or {}).get("name") != (cfg.get("node") or {}).get("name"):
                asyncio.ensure_future(self._apply_node_name())
            if self._strip_cmd(old.get("channels")) != self._strip_cmd(cfg.get("channels")) \
                    or old.get("join") != cfg.get("join"):
                if self.client.is_connected():
                    asyncio.ensure_future(self._provision_channels())
            logger.info("config reloaded (%d commands)", len(cfg.get("commands") or []))
            self._dirty.set()
        return True

    def _build_services(self) -> None:
        """Open-Meteo and Nominatim clients from `weather`, the optional
        CoreScope client from `corescope`, and the link shortener
        (`corescope.shortener`) for the CoreScope map links in `!path` replies.

        `weather.contact` goes into the User-Agent: Nominatim's policy asks
        heavy users to be reachable, and it costs nothing to say who we are.
        """
        w = self.cfg.get("weather") or {}
        contact = str(w.get("contact") or "").strip()
        ua = "openhop-openbot/%s (https://github.com/zfouts/openhop-openbot-plugin%s)" % (
            __version__, "; " + contact if contact else "")
        self.user_agent = ua
        self.engine.weather = OpenMeteo(ua)
        self.engine.geocoder = Geocoder(ua, default_country=str(w.get("default_country") or ""))
        cs = self.cfg.get("corescope") or {}
        self.engine.corescope = None
        if cs.get("enabled"):
            try:
                self.engine.corescope = CoreScope(str(cs.get("base_url") or ""), user_agent=ua)
            except ValueError as exc:
                logger.error("corescope disabled: %s", exc)
        try:
            self.engine.shortener = make_shortener(
                cs.get("shortener", DEFAULT_SHORTENER), user_agent=ua,
                base_url=str(cs.get("shortener_url") or ""),
                key=str(cs.get("shortener_key") or ""))
        except ValueError as exc:
            self.engine.shortener = None
            logger.error("no link shortener: %s", exc)
        if self.engine.corescope is not None:
            logger.info("CoreScope at %s: !path map links and !mpath (shortener: %s), "
                        "region list %s", self.engine.corescope.base,
                        self.engine.shortener.label if self.engine.shortener else "none",
                        "off" if cs.get("regions") is False else "on")
        self._apply_cs_regions()

    @staticmethod
    def _strip_cmd(v: Any) -> str:
        return json.dumps(v, sort_keys=True)

    def _rebuild_regions(self) -> None:
        keys = {}
        for name in self.cfg.get("regions") or []:
            canon = canonical_region(str(name))
            try:
                keys[canon] = region_key(canon)
            except ValueError:
                logger.warning("region %r has no auto key (private '$' regions are not "
                               "supported); it can never match", name)
        self.region_keys = keys
        self.regionwatch.set_enabled(keys)

    # ------------------------------------------------- CoreScope regions ----

    def _load_cs_regions(self) -> Dict[str, Any]:
        """The last region list fetched from CoreScope, from data/. A missing,
        unreadable or malformed file is an empty cache: the next fetch
        rewrites it. Only known fields of the right type are kept."""
        try:
            data = json.loads(self.cs_regions_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        if not isinstance(data, dict):
            return {}

        def count(v: Any) -> int:
            return v if isinstance(v, int) and not isinstance(v, bool) and v > 0 else 0

        def when(v: Any) -> Optional[int]:
            ok = isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)
            return int(v) if ok else None

        def text(v: Any) -> Optional[str]:
            return v[:300] if isinstance(v, str) and v else None

        rows, seen = [], set()
        raw = data.get("regions")
        for r in raw if isinstance(raw, list) else []:
            name = region_name(r.get("name")) if isinstance(r, dict) else None
            if name is not None and name not in seen:
                seen.add(name)
                rows.append({"name": name, "packets": count(r.get("packets")),
                             "repeaters": count(r.get("repeaters"))})
            if len(rows) >= CS_REGIONS_MAX:
                break
        return {"base_url": text(data.get("base_url")), "attempt_at": when(data.get("attempt_at")),
                "fetched_at": when(data.get("fetched_at")), "error": text(data.get("error")),
                "error_at": when(data.get("error_at")), "partial": text(data.get("partial")),
                "regions": rows}

    def _cs_regions_for(self, cs: Any) -> Dict[str, Any]:
        """The cache, when it came from this CoreScope; else nothing."""
        if cs is None or self.cs_regions.get("base_url") != cs.base:
            return {}
        return self.cs_regions

    def _cs_list_client(self) -> Any:
        """The CoreScope client while its region list is on (``corescope.regions``,
        on by default); else None. Map links and !mpath do not depend on it."""
        if (self.cfg.get("corescope") or {}).get("regions") is False:
            return None
        return self.engine.corescope

    def _apply_cs_regions(self) -> None:
        cache = self._cs_regions_for(self._cs_list_client())
        self.regionwatch.set_candidates(r["name"] for r in cache.get("regions") or [])

    def _cs_regions_due(self, cs: Any, now: Optional[float] = None) -> bool:
        now = time.time() if now is None else now
        cache = self._cs_regions_for(cs)
        at = cache.get("attempt_at")
        if not isinstance(at, (int, float)) or not math.isfinite(at) or at > now:
            return True                 # never tried, or a time that cannot be right
        return now - at >= (CS_REGIONS_RETRY_S if cache.get("error") else CS_REGIONS_EVERY_S)

    async def refresh_corescope_regions(self, force: bool = True) -> Optional[Dict[str, Any]]:
        """Fetch CoreScope's region list, cache it, and start watching for its
        regions on air. Returns ``{"regions": n, "partial": ...}``.

        ``force`` (the Refresh button) always fetches; otherwise (the
        background loop) it fetches only when one is due and returns None
        when not. A call that waited while another fetch ran takes that
        fetch's outcome rather than asking CoreScope again. Raises ValueError
        when CoreScope is off or the fetch fails; a failure keeps the last
        list and records why."""
        if self.engine.corescope is None:
            raise ValueError("CoreScope is off. Turn it on, with a base URL, on the "
                             "CoreScope tab.")
        cs = self._cs_list_client()
        if cs is None:
            raise ValueError("CoreScope's region list is off. Turn it on on the "
                             "CoreScope tab.")
        seq = self._cs_seq
        async with self._cs_lock:
            if self._cs_seq != seq and self._cs_last is not None:
                ok, outcome = self._cs_last
                if ok:
                    return outcome
                raise ValueError(outcome)
            if not force and not self._cs_regions_due(cs):
                return None
            now = int(time.time())
            cache = dict(self._cs_regions_for(cs)) or {"base_url": cs.base, "regions": []}
            cache["attempt_at"] = now
            try:
                res = await asyncio.to_thread(cs.regions)
            except CoreScopeError as exc:
                cache.update(error=str(exc), error_at=now)
                self._save_cs_regions(cache)
                logger.warning("CoreScope region list failed: %s", exc)
                msg = "CoreScope region list failed: %s" % exc
                self._cs_seq, self._cs_last = self._cs_seq + 1, (False, msg)
                self._cs_failures += 1
                if self._cs_failures >= CS_FAIL_N:
                    self.notify("problems", "CoreScope region list failed %d times: %s"
                                % (self._cs_failures, exc), key="corescope",
                                every_s=PROBLEM_EVERY_S)
                raise ValueError(msg) from exc
            cache = {"base_url": cs.base, "attempt_at": now, "fetched_at": now,
                     "error": None, "error_at": None, "partial": res["partial"],
                     "regions": res["regions"]}
            self._save_cs_regions(cache)
            logger.info("CoreScope knows %d regions%s", len(res["regions"]),
                        " (%s)" % res["partial"] if res["partial"] else "")
            out = {"regions": len(res["regions"]), "partial": res["partial"]}
            self._cs_seq, self._cs_last = self._cs_seq + 1, (True, out)
            self._cs_failures = 0
            return out

    def _save_cs_regions(self, cache: Dict[str, Any]) -> None:
        self.cs_regions = cache
        try:
            atomic_write_json(self.cs_regions_path, cache)
        except OSError as exc:
            logger.error("could not save CoreScope's region list: %s", exc)
        self._apply_cs_regions()
        self._dirty.set()

    async def _corescope_loop(self) -> None:
        while not self._stop.is_set():
            if self._cs_list_client() is not None:
                try:
                    await self.refresh_corescope_regions(force=False)
                except ValueError:
                    pass                    # logged and recorded by the refresh
                except Exception as exc:
                    logger.error("CoreScope region refresh failed: %s", exc, exc_info=True)
            if await self._sleep(CS_REGIONS_TICK_S):
                return

    def _regions_runtime(self) -> Dict[str, Any]:
        cs = self._cs_list_client()
        cache = self._cs_regions_for(cs)
        return {**self.regionwatch.summary(),
                "corescope": {"enabled": cs is not None,
                              "fetched_at": cache.get("fetched_at"),
                              "error": cache.get("error"),
                              "error_at": cache.get("error_at"),
                              "partial": cache.get("partial"),
                              "regions": cache.get("regions") or []}}

    # ----------------------------------------------------------- lifecycle --

    async def run(self) -> None:
        logger.info("openbot %s starting: companion %s:%s, data %s", __version__,
                    self.client.host, self.client.port, self.data_dir)
        tasks = [
            asyncio.create_task(self.client.run(), name="companion"),
            asyncio.create_task(self.tx.run(), name="txqueue"),
            asyncio.create_task(self._config_loop(), name="config"),
            asyncio.create_task(self._runtime_loop(), name="runtime"),
            asyncio.create_task(self._announce_loop(), name="announce"),
            asyncio.create_task(self._maintenance_loop(), name="maintenance"),
            asyncio.create_task(self._corescope_loop(), name="corescope-regions"),
            asyncio.create_task(self._update_loop(), name="update-check"),
            asyncio.create_task(self._discovery_loop(), name="channel-discovery"),
            asyncio.create_task(self._status_loop(), name="openbot-status"),
        ]
        try:
            await self._stop.wait()
        finally:
            self.tx.stop()
            await self.client.stop()
            tasks += list(self._follow_ups) + list(self._nudges_waiting)
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            self._write_runtime()
            self.store.close()

    def stop(self) -> None:
        self._stop.set()

    async def _sleep(self, secs: float) -> bool:
        """Sleep unless stopped; True if stopping."""
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(self._stop.wait(), timeout=secs)
        return self._stop.is_set()

    # ---------------------------------------------------------- activity ----

    def log_activity(self, kind: str, **fields: Any) -> None:
        entry = {"ts": int(time.time()), "kind": kind}
        entry.update({k: v for k, v in fields.items() if v not in (None, "")})
        self.activity.append(entry)
        self._dirty.set()

    # ---------------------------------------------------------- companion ---

    async def _on_connected(self) -> None:
        si = self.client.self_info
        node = self.cfg.get("node") or {}
        if si is not None:
            self.node["name"] = si.name
            self.node["pubkey"] = si.public_key.hex()
            radio = {"freq_khz": si.radio_freq_khz, "bw_hz": si.radio_bw_hz,
                     "sf": si.radio_sf, "cr": si.radio_cr}
            self.node["radio"] = radio if airtime.radio_known(radio) else None
        lat, lon = node.get("latitude"), node.get("longitude")
        if lat is None and si is not None and (si.latitude or si.longitude):
            lat, lon = si.latitude, si.longitude
        self.node["self_pos"] = (float(lat), float(lon)) if lat is not None and lon is not None \
            else None
        try:
            ok = await self.client.set_device_time()
            logger.info("device clock sync -> %s", "ok" if ok else "REFUSED")
        except Exception as exc:
            logger.error("device clock sync failed: %s", exc)
        hb = node.get("path_hash_bytes")
        if hb in (1, 2, 3):
            try:
                ok = await self.client.set_path_hash_mode(int(hb))
                logger.info("path hash: %d-byte -> %s", hb, "ok" if ok else "REFUSED")
            except Exception as exc:
                logger.error("path hash mode failed: %s", exc)
        await self._apply_node_name()
        await self._provision_channels()
        await self._refresh_contacts()
        self.log_activity("tx", detail="companion connected as %s" % self.node.get("name", "?"))
        self._notify_started()

    async def _apply_node_name(self) -> None:
        """Make the radio's name match `node.name` from the plugin page.

        Empty means "leave the radio's name alone". openHop saves a rename to
        the companion's node_name in config.yaml, so it survives restarts."""
        want = str((self.cfg.get("node") or {}).get("name") or "").strip()
        have = self.node.get("name")
        if not want or want == have or not self.client.is_connected():
            return
        try:
            ok = await self.client.set_advert_name(want)
        except Exception as exc:
            logger.error("rename %r -> %r failed: %s", have, want, exc)
            return
        logger.info("node name %r -> %r: %s", have, want, "ok" if ok else "REFUSED")
        if ok:
            self.node["name"] = want
            self.log_activity("tx", detail="renamed %s -> %s" % (have, want))

    async def _provision_channels(self) -> List[Dict[str, Any]]:
        """Write configured slots to the companion, then read every slot back.

        Additive: slots not in config are left exactly as they are, so an
        operator's hand-added channels survive. Slot 0 (Public) is never set.
        """
        for entry in self.cfg.get("channels") or []:
            idx, name = int(entry["idx"]), str(entry["name"])
            try:
                secret = bytes.fromhex(entry["secret"]) if entry.get("secret") \
                    else hashtag_secret(name)
                self.channel_secrets[idx] = secret
                self.correlator.channel_hashes[idx] = channel_hash_byte(secret)
                ok = await self.client.set_channel(idx, name, secret)
                logger.info("channel slot %s = %r -> %s", idx, name, "ok" if ok else "REFUSED")
            except Exception as exc:
                ok = False
                logger.error("channel slot %s (%r) rejected: %s", idx, name, exc)
            self.slots[idx] = {"name": name, "ok": bool(ok)}
        empty: List[int] = []           # slots the radio said are empty (not just silent)
        for idx in range(40):
            if idx in self.slots:
                continue
            with contextlib.suppress(Exception):
                name = await self.client.get_channel(idx)
                if name == "" and idx > 0:
                    empty.append(idx)
                if name:
                    self.slots[idx] = {"name": name, "ok": True}
                    if name.startswith("#"):
                        self.correlator.channel_hashes.setdefault(
                            idx, channel_hash_byte(hashtag_secret(name)))
        await self._join_channels(empty)
        asyncio.ensure_future(self._send_status(start=True))   # on #openbot, at most hourly
        self._dirty.set()
        return [{"idx": i, **s} for i, s in sorted(self.slots.items())]

    async def _join_channels(self, empty: List[int]) -> None:
        """``join``: hashtag channels (#openbot by default) in the slot that
        already holds one, else the first slot the radio reported empty. Never
        overwrites a slot, nor one that didn't answer."""
        free = [i for i in empty if i not in self.slots]
        for name in self.cfg.get("join") or []:
            if any(s.get("name") == name for s in self.slots.values()):
                continue
            idx = free.pop(0) if free else None
            if idx is None:
                logger.warning("can't join %s: no free channel slot", name)
                self.log_activity("error", detail="can't join %s: no free channel slot" % name)
                continue
            try:
                secret = hashtag_secret(name)
                ok = await self.client.set_channel(idx, name, secret)
            except Exception as exc:
                logger.error("joining %s in slot %s failed: %s", name, idx, exc)
                continue
            logger.info("channel slot %s = %r (joined) -> %s", idx, name, "ok" if ok else "REFUSED")
            if ok:
                self.channel_secrets[idx] = secret
                self.correlator.channel_hashes[idx] = channel_hash_byte(secret)
            self.slots[idx] = {"name": name, "ok": bool(ok)}

    async def _refresh_contacts(self) -> None:
        try:
            contacts = await self.client.get_contacts()
        except Exception as exc:
            logger.warning("contact walk failed: %s", exc)
            return
        types = {1: "chat", 2: "repeater", 3: "room", 4: "sensor"}
        for c in contacts:
            self.store.upsert_node(
                c.public_key.hex(), name=c.name, type=types.get(c.type, "unknown"),
                lat=c.latitude or None, lon=c.longitude or None,
                heard=c.last_advert or None,
            )
        self._contacts = {c.public_key[:6]: c.name for c in contacts}
        self._contacts_list = sorted(
            ({"name": str(c.name or "")[:32], "pubkey": c.public_key.hex()} for c in contacts
             if len(c.public_key) == 32), key=lambda c: c["name"].lower())[:CONTACTS_MAX]

    async def _on_advert(self, advert: Advert) -> None:
        # bare pubkey push; the rich advert comes through the raw frame
        self.store.upsert_node(advert.public_key.hex())

    async def _on_raw_frame(self, raw: bytes, snr: float, rssi: int) -> None:
        self.counters["rx_frames"] += 1
        self._last_rssi = rssi
        frame = None
        with contextlib.suppress(Exception):
            frame = self.correlator.remember(raw, snr, rssi)
        if frame is not None and frame.type == PAYLOAD_TYPE_GRP_TXT \
                and frame.hdr.get("transport_codes"):
            now = time.monotonic()
            self._scoped_seen[frame.hash] = now
            if len(self._scoped_seen) > 512:
                self._scoped_seen = {h: t for h, t in self._scoped_seen.items()
                                     if now - t < SCOPED_SEEN_S}
        try:
            adv = decode_advert_frame(raw)
        except Exception:
            adv = None
        hdr = frame.hdr if frame is not None else None
        if hdr is None:
            with contextlib.suppress(Exception):
                hdr = decode_frame_header(raw)
        own = hdr is not None and self._is_own(hdr, adv)
        if not own:
            self.etiquette.heard(time.monotonic())
        if frame is not None and frame.type == PAYLOAD_TYPE_GRP_TXT and not own \
                and self.discovery.enabled:
            try:
                self._sync_known_channels()
                self.discovery.heard(frame.hash, frame.hdr.get("payload") or b"")
            except Exception as exc:
                logger.warning("channel discovery failed: %s", exc, exc_info=True)
            self._announce_channels()
        if hdr is not None and hdr.get("transport_codes") and not own:
            try:
                self.regionwatch.observe(hdr)      # runtime.json picks it up on its heartbeat
            except Exception as exc:
                logger.warning("region count failed: %s", exc)
        if adv is not None:
            hs = adv.get("hash_size") or 1
            path = adv.get("path") or b""
            hops = [path[i:i + hs].hex() for i in range(0, len(path), hs)]
            self.store.upsert_node(
                adv["pubkey"].hex(), name=adv.get("node_name", ""),
                type=adv.get("contact_type", "unknown"),
                lat=adv.get("latitude"), lon=adv.get("longitude"),
                snr=snr, hops=len(hops), path=">".join(hops) or None, advert=True,
            )
            if hops:
                self.store.record_chain(hops)

    def _is_own(self, hdr: Dict[str, Any], adv: Optional[Dict[str, Any]]) -> bool:
        """The bot's own packet, relayed back: its advert, or a channel message
        that decrypts to "<our name>: ...". Hearing a repeater relay the bot's
        own reply would otherwise verify a region nobody else uses."""
        me = self.node.get("pubkey")
        if adv is not None:
            return bool(me) and adv.get("pubkey", b"").hex() == me
        name = str(self.node.get("name") or "")
        payload = hdr.get("payload") or b""
        if not name or hdr.get("payload_type") != PAYLOAD_TYPE_GRP_TXT or not payload:
            return False
        for idx, hb in list(self.correlator.channel_hashes.items()):
            if hb != payload[0]:
                continue
            secret = self._secret_for(idx)
            plain = group_text_plain(secret, payload) if secret else None
            if plain is not None:
                return plain[1].startswith(name + ": ")
        return False

    async def _on_message(self, msg: Message) -> None:
        self.counters["rx_messages"] += 1
        asked_at = time.monotonic()
        try:
            req = self._request_from(msg)
        except Exception as exc:
            logger.error("could not decode message: %s", exc, exc_info=True)
            return
        if req is None:
            return
        self.regions_seen[req.region] += 1
        self.store.record_msg(channel=req.channel, sender=req.sender, text=req.text,
                              region=req.region, hops_n=req.hops_n,
                              path=">".join(req.hops) or None, ts=req.ts)
        if req.hops:
            self.store.record_chain(req.hops)
        cmd = self.engine.find_command(req.text)
        if not req.is_dm and not self._is_me(req.sender):
            for name in mentions(req.text):
                self.etiquette.answered(req.channel_idx, name, req.sender, asked_at)
            if self.discovery.enabled and not cmd:      # a command's #name is its own
                for tag in tags(req.text):
                    with contextlib.suppress(Exception):
                        self.discovery.suggest(tag, "chat", by=req.sender)
                self._announce_channels()
            self.store.count_traffic(req.channel, req.scope, req.heard_at)
            # Someone asking !region gets that answer, not an unprompted one as well.
            if not (cmd and "{region_check" in str(cmd.get("reply") or "")):
                await self._maybe_nudge(req)
        if not self.active:
            if cmd:
                self.log_activity("skip", channel=req.channel, region=req.region,
                                  sender=req.sender, detail="%s: turned off" % cmd.get("id"))
            return
        if not cmd:
            self._maybe_resend(req)
            return
        self.counters["commands"] += 1
        self.log_activity("rx", channel=req.channel, region=req.region, sender=req.sender,
                          text=req.text)
        result = await asyncio.to_thread(self.engine.handle, req)
        self._announce_channels()           # !channel add may have found one
        if result.auto_banned:
            self.log_activity("ban", channel=req.channel, region=req.region,
                              sender=req.sender, detail=result.reason)
            self.notify("ignored", "Banned %s for now: %s" % (req.sender, result.reason),
                        key=self.engine.identity(req), every_s=IGNORED_EVERY_S)
        elif result.reason.startswith("banned"):
            self.notify("ignored", "Ignored %s on %s: %s" % (req.sender, req.channel,
                                                             result.reason),
                        key=self.engine.identity(req), every_s=IGNORED_EVERY_S)
        # A reply that may stand down for another bot's answer: its usage is
        # recorded once the transmit queue has decided (_on_tx_result).
        yields = bool(result.reply) and not req.is_dm and command_yields(cmd or {})
        usage = None
        if result.matched:
            answered = bool(result.reply)
            usage = dict(ts=req.heard_at or time.time(), cmd_id=result.matched,
                         channel=req.channel, region=req.region, sender=req.sender)
            if not yields:
                self._record_usage(usage, "answered" if answered else "skipped",
                                   None if answered else skip_category(result.reason))
        if not result.reply:
            self.counters["skipped"] += 1
            self.log_activity("skip", channel=req.channel, region=req.region,
                              sender=req.sender, detail="%s: %s" % (result.matched or "-",
                                                                    result.reason))
            return
        st = self.cmd_stats.setdefault(result.matched, {"fires": 0, "last_fired": None})
        st["fires"] += 1
        st["last_fired"] = int(time.time())
        self.counters["replies"] += 1
        delay = self.etiquette.reply_delay(req.hops_n, self._rand()) if yields else 0.0
        step = max(self._part_gap_s(), EXTRA_GAP_S)
        for i, text in enumerate([result.reply] + result.extra):
            job = self._reply_job(req, result.matched, text, delay)
            if yields:
                job.yield_to = (req.channel_idx, req.sender)
                job.asked_at = asked_at
                job.usage = usage if i == 0 else None
            # each text after the parts of the one before it
            delay += step * max(1, len(self._put_text(job, remember=req)))
        self.log_activity("reply", channel=req.channel, region=req.region, sender=req.sender,
                          text=result.reply, detail=result.matched)
        for follow_up in result.later:
            self._schedule_follow_up(req, result.matched, follow_up)

    # ---------------------------------------------------------- parts ----

    def _part_gap_s(self) -> float:
        return parts.settings(self.cfg.get("limits") or {})[2]

    def _split(self, text: str, *, dm: bool, scope: Optional[bytes]) -> List[str]:
        """``text`` as the parts it goes out as (engine/parts.py). Counted as
        scoped unless forced unscoped: the companion may add its default."""
        packet, max_parts, _ = parts.settings(self.cfg.get("limits") or {})
        room = parts.text_room(packet, node_name=str(self.node.get("name") or ""),
                               dm=dm, scoped=not dm and scope != b"")
        return parts.split(text, room, max_parts)

    def _put_text(self, job: TxJob, remember: Optional[Request] = None) -> List[TxJob]:
        """Queue ``job``, as numbered parts when its text is too long for one
        packet. The parts share a group: part 1 is budgeted for all of them,
        and if any is not sent the rest are cancelled (_on_tx_result).
        Returns the jobs queued, [] when the queue refused them. With
        ``remember``, a multi-part text is kept so that requester can ask for
        a part again."""
        if not self.active:
            return []
        texts = self._split(job.text, dm=job.dm_prefix is not None, scope=job.scope)
        if len(texts) == 1:
            job.text = texts[0]
            return [job] if self.tx.put(job) else []
        gid, n, gap = next(self._groups), len(texts), self._part_gap_s()
        start = max(job.not_before, time.monotonic())
        out = [dataclasses.replace(
            job, text=t, group=gid, part=(i + 1, n), not_before=start + i * gap,
            group_rest=tuple(texts[1:]) if i == 0 else (),
            usage=job.usage if i == 0 else None) for i, t in enumerate(texts)]
        for p in out:
            if not self.tx.put(p):          # its report cancels the parts already queued
                return []
        if remember is not None:
            self._remember(remember, out[0], texts)
        return out

    def _resend_key(self, req: Request) -> Any:
        if req.is_dm:
            return ("dm", bytes(req.sender_prefix).hex())
        return (req.channel_idx, name_key(req.sender))

    def _remember(self, req: Request, job: TxJob, texts: List[str]) -> None:
        now = time.monotonic()
        key = self._resend_key(req)
        entries = [e for e in self._resend.pop(key, []) if now - e["t"] <= RESEND_KEEP_S]
        entries.append({"t": now, "texts": list(texts), "job": job, "resent": {}})
        self._resend[key] = entries[-4:]
        while len(self._resend) > RESEND_MAX:
            self._resend.pop(next(iter(self._resend)))

    def _maybe_resend(self, req: Request) -> bool:
        """``req`` is exactly ``n/N`` (or ``n of N``) from someone the bot
        recently sent an N-part reply: send part n again. True when handled."""
        m = _RESEND.fullmatch(req.text or "")
        if not m or self._is_me(req.sender):
            return False
        n, total = int(m.group(1)), int(m.group(2))
        now = time.monotonic()
        entries = [e for e in self._resend.get(self._resend_key(req), [])
                   if now - e["t"] <= RESEND_KEEP_S and len(e["texts"]) == total]
        if not entries or not 1 <= n <= total:
            return False
        if self.engine.ban_reason(req.sender, time.time(), self.engine.identity(req)):
            return True
        entry = entries[-1]
        if now - entry["resent"].get(n, -RESEND_EVERY_S) < RESEND_EVERY_S:
            self.log_activity("skip", channel=req.channel, sender=req.sender,
                              detail="resend %d/%d: sent again under a minute ago" % (n, total))
            return True
        entry["resent"][n] = now
        tmpl: TxJob = entry["job"]
        job = TxJob(text=entry["texts"][n - 1], channel_idx=tmpl.channel_idx,
                    dm_prefix=tmpl.dm_prefix, scope=tmpl.scope, kind=tmpl.kind,
                    label="%s resend %d/%d" % (tmpl.label, n, total), part=(n, total))
        self.tx.put(job)
        self.log_activity("reply", channel=req.channel, region=req.region, sender=req.sender,
                          text=job.text, detail="resend %d/%d" % (n, total))
        return True

    # ----------------------------------------------------- #openbot peers ---

    def _openbot_slot(self) -> Optional[int]:
        return next((i for i, s in sorted(self.slots.items())
                     if str(s.get("name") or "").lower() == openbots.CHANNEL and s.get("ok")),
                    None)

    def _status_fields(self, now: float) -> Dict[str, Any]:
        """What this bot reports about itself (mesh/beacon.py)."""
        replies = dropped = 0
        with contextlib.suppress(Exception):
            for r in self.store.tx_rows(now - 86400, now + 1):
                if r["outcome"] == "sent" and r["kind"] in ("reply", "follow-up"):
                    replies += 1
                elif r["outcome"] in ("dropped", "failed"):
                    dropped += 1
        return {"version": __version__, "uptime_s": now - self.started_at,
                "active": self.active, "airtime_s": self.etiquette.used(now),
                "budget_s": self.etiquette.tx_airtime_s_per_hour, "replies": replies,
                "dropped": dropped}

    async def _send_status(self, start: bool = False) -> bool:
        """A signed status on #openbot: at start (at most hourly), every 6 h, and
        when this bot passes half its airtime budget (at most hourly)."""
        idx = self._openbot_slot()
        pub = self.node.get("pubkey")
        if idx is None or not self.active or not pub or not self.client.is_connected():
            return False
        now = time.time()
        fields = self._status_fields(now)
        busy = fields["airtime_s"] >= openbots.BUSY_SHARE * max(fields["budget_s"], 1)
        if not self.peers.status_due(now, start=start, busy=busy):
            return False
        try:
            body = beacon.unsigned_status(bytes.fromhex(pub), int(now), **fields)
            sig = await self.client.sign(body)
            if sig is None:
                logger.warning("the companion would not sign the #openbot status")
                return False
            payload = beacon.sign_payload(body, sig)
        except Exception as exc:
            logger.error("#openbot status failed: %s", exc, exc_info=True)
            return False
        if not self.tx.put(TxJob(text="", data=payload, data_type=beacon.DATA_TYPE,
                                 channel_idx=idx, label="openbot:status", kind="status")):
            return False
        self.peers.status_sent(now)
        logger.info("#openbot status queued (%d bytes)", len(payload))
        return True

    async def _status_loop(self) -> None:
        while not await self._sleep(60.0):
            with contextlib.suppress(Exception):
                await self._send_status()

    async def _on_channel_data(self, idx: int, data_type: int, payload: bytes, snr: float,
                               path_len: int) -> None:
        """Another OpenBot's signed status on #openbot (mesh/beacon.py)."""
        if data_type != beacon.DATA_TYPE or idx != self._openbot_slot():
            return
        st = beacon.decode(payload)
        if st is None:
            logger.info("#openbot: a status that does not verify; ignored")
            return
        if not self.peers.accept(st, self.node.get("pubkey")):
            return
        name = self.store.node_name(st["pubkey"]) or st["pubkey"][:8]
        hops = 0 if path_len in (0, 0xFF) else path_len & 0x3F
        self.peers.update(st, name, hops)
        self.etiquette.set_load(self.peers.load())
        self.log_activity("info", channel=openbots.CHANNEL, sender=name,
                          detail="OpenBot %s status (verified)" % st["version"])
        self._peer_version_notice(name, st["version"])
        self._dirty.set()

    def _peer_version_notice(self, name: str, version: str) -> None:
        """Tell the operator, once per version, that a neighbour runs a newer OpenBot."""
        if not newer(version, __version__):
            return
        told = self.notify_state.get("peer_version")
        if told and not newer(version, told):
            return
        out = self.notify("update", "OpenBot %s is running nearby (%s); you're on %s."
                          % (version, name, __version__), key="peer:" + version)
        if out.get("sent"):
            self.notify_state["peer_version"] = version
            with contextlib.suppress(OSError):
                atomic_write_json(self.notify_state_path, self.notify_state)

    # ----------------------------------------------------------- backups ---

    def _backup_config(self, reason: str = "", force: bool = False) -> None:
        """A copy of config.json as saved, for roll-back (backups.py)."""
        try:
            if not hasattr(self, "backups"):
                self.backups = Backups(self.data_dir)
            if self.backups.save(read_json(self.config_path), __version__, reason=reason,
                                 force=force):
                logger.info("config backed up%s", " (%s)" % reason if reason else "")
        except Exception as exc:
            logger.error("config backup failed: %s", exc)

    # ------------------------------------------------------------ on/off ---

    @property
    def active(self) -> bool:
        """Turned on (``active``): when off the bot listens but sends nothing."""
        return self.cfg.get("active", True) is not False

    def _turn_off(self) -> None:
        """Cancel everything queued or waiting to go out."""
        n = self.tx.cancel(lambda j: True, "turned off")
        waiting = list(self._follow_ups) + list(self._nudges_waiting)
        for task in waiting:
            task.cancel()
        logger.info("turned off: %d queued message(s) and %d waiting reply(ies) cancelled",
                    n, len(waiting))
        self.log_activity("info", detail="turned off; %d queued and %d waiting cancelled"
                          % (n, len(waiting)))

    # --------------------------------------------------- channel discovery --

    def _configure_discovery(self) -> None:
        d = self.cfg.get("discovery") or {}
        self.discovery.configure(enabled=d.get("enabled", True) is not False,
                                 names=d.get("names") or [],
                                 regions=self.cfg.get("regions") or [])

    def _sync_known_channels(self) -> None:
        """Tell discovery the bot's own slots and their keys, when they change."""
        sig = (tuple(sorted((i, str(s.get("name") or "")) for i, s in self.slots.items())),
               tuple(sorted(self.channel_secrets.items())))
        if sig == self._known_sig:
            return
        self._known_sig = sig
        known = {}
        for idx, slot in self.slots.items():
            secret = self._secret_for(idx)
            name = str(slot.get("name") or "")
            if secret and name:
                known[name] = secret
        public = None
        with contextlib.suppress(Exception):
            public = _public_secret()
        self.discovery.set_known(known, public=public)

    def _announce_channels(self) -> None:
        """Tell the operator about channels discovery just confirmed (once each)."""
        try:
            new = self.discovery.take_new()
        except Exception as exc:
            logger.error("channel discovery notices failed: %s", exc, exc_info=True)
            return
        for name, source, by in new:
            if source == "onair":
                why = "suggested by %s" % by if by else "suggested on air"
            else:
                why = CHANNEL_SOURCES.get(source, source)
            logger.info("channel discovered: %s (%s)", name, why)
            self.log_activity("channel", channel=name, detail=why)
            self.notify("channels", "New channel heard nearby: %s (%s)" % (name, why), key=name)

    def _cs_names_client(self) -> Any:
        d = self.cfg.get("discovery") or {}
        if not self.discovery.enabled or d.get("corescope") is False:
            return None
        return self.engine.corescope

    async def refresh_channel_names(self, force: bool = True) -> Optional[Dict[str, Any]]:
        """Fetch CoreScope's channel names and try each. ``{"names": n,
        "listed": newly listed}``, None when not due (``force`` False).
        Raises ValueError when off or the fetch fails (empty counts as failed:
        CoreScope answers empty while loading)."""
        cs = self._cs_names_client()
        if cs is None:
            raise ValueError("channel discovery or its CoreScope names are off, or CoreScope is")
        now = time.time()
        at = self.cs_names.get("attempt_at")
        wait = CS_NAMES_RETRY_S if self.cs_names.get("error") else CS_NAMES_EVERY_S
        if not force and at is not None and 0 <= now - at < wait:
            return None
        self.cs_names["attempt_at"] = now
        try:
            rows = await asyncio.to_thread(cs.channels)
        except Exception as exc:
            self.cs_names.update(error=str(exc) or type(exc).__name__)
            logger.warning("CoreScope channel names failed: %s", exc)
            self._dirty.set()
            raise ValueError("CoreScope channel names failed: %s" % exc) from exc
        names = [r["name"] for r in rows]
        self.discovery.set_remote(rows, now)
        listed = await asyncio.to_thread(self.discovery.suggest_many, names, "corescope")
        self.cs_names.update(fetched_at=now, error=None, names=len(names))
        logger.info("CoreScope knows %d channel names; %d newly listed", len(names), listed)
        self._announce_channels()
        self._dirty.set()
        return {"names": len(names), "listed": listed}

    async def _discovery_loop(self) -> None:
        while not self._stop.is_set():
            if self._cs_names_client() is not None:
                try:
                    await self.refresh_channel_names(force=False)
                except ValueError:
                    pass                    # logged and recorded
                except Exception as exc:
                    logger.error("CoreScope channel names failed: %s", exc, exc_info=True)
            if await self._sleep(CS_REGIONS_TICK_S):
                return

    def _reply_job(self, req: Request, cid: str, text: str, delay_s: float = 0.0,
                   kind: str = "reply") -> TxJob:
        """A frame answering ``req``: back where it came from, in its region."""
        return TxJob(
            text=text,
            channel_idx=None if req.is_dm else req.channel_idx,
            dm_prefix=req.sender_prefix if req.is_dm else None,
            scope=None if req.is_dm else self.engine.reply_scope(req.region),
            label="%s:%s" % (cid, req.region),
            kind=kind,
            not_before=time.monotonic() + delay_s,
        )

    def _record_usage(self, usage: Dict[str, Any], outcome: str, reason: Optional[str]) -> None:
        try:
            self.store.record_usage(outcome=outcome, reason=reason, **usage)
        except Exception as exc:
            logger.error("could not record usage: %s", exc, exc_info=True)

    def _schedule_follow_up(self, req: Request, cid: str, follow_up: FollowUp) -> None:
        if len(self._follow_ups) >= MAX_FOLLOW_UPS:
            self.log_activity("error", channel=req.channel, sender=req.sender,
                              detail="%s: follow-up dropped, %d already waiting"
                              % (cid, MAX_FOLLOW_UPS))
            return
        task = asyncio.ensure_future(self._follow_up(req, cid, *follow_up))
        self._follow_ups.add(task)
        task.add_done_callback(self._follow_ups.discard)

    async def _follow_up(self, req: Request, cid: str, after_s: float, fn) -> None:
        """Wait, build the text on a worker thread, and send it like a reply."""
        if await self._sleep(after_s):
            return
        try:
            text = await asyncio.to_thread(fn)
        except Exception as exc:
            logger.error("%s follow-up failed: %s", cid, exc, exc_info=True)
            return
        if not text:
            return
        text = str(text)
        self._put_text(self._reply_job(req, cid, text, kind="follow-up"), remember=req)
        self.log_activity("reply", channel=req.channel, region=req.region, sender=req.sender,
                          text=text, detail="%s (follow-up)" % cid)

    def _is_me(self, sender: str) -> bool:
        me = (self.node.get("name") or "").strip().lower()
        return bool(me) and sender.strip().lower() == me

    def _secret_for(self, idx: Optional[int]) -> Optional[bytes]:
        if idx is None:
            return None
        if idx in self.channel_secrets:
            return self.channel_secrets[idx]
        name = (self.slots.get(idx) or {}).get("name") or ""
        if name.startswith("#"):
            with contextlib.suppress(ValueError):
                return hashtag_secret(name)
        if idx == 0 and name.lower() in ("", "public"):
            with contextlib.suppress(Exception):
                return _public_secret()
        return None

    def _verify_unscoped(self, msg: Message, frame) -> bool:
        """The frame is a plain flood that decrypts, with this slot's key, to
        exactly this message: the evidence a nudge needs. The structural match
        the correlator makes is good enough to count traffic, not to tell
        someone their message had no region."""
        if frame is None or msg.channel_idx is None:
            return False
        if frame_scope(frame.hdr, self.region_keys) != REGION_UNSCOPED:
            return False
        secret = self._secret_for(msg.channel_idx)
        if secret is None:
            if msg.channel_idx not in self._keyless_warned:
                self._keyless_warned.add(msg.channel_idx)
                logger.warning("unscoped replies on slot %s need its key: list the channel "
                               "under channels with its secret", msg.channel_idx)
                self.log_activity("error", detail="unscoped replies on slot %s need the "
                                  "channel's key; add it under Channel slots" % msg.channel_idx)
            return False
        plain = group_text_plain(secret, frame.hdr.get("payload") or b"")
        return plain is not None and plain[0] == msg.timestamp \
            and plain[1].strip() == msg.text.strip()

    async def _maybe_nudge(self, req: Request) -> None:
        if not req.unscoped_verified or not self.active:
            return
        if len(self._nudges_waiting) >= MAX_NUDGES_WAITING:
            logger.info("unscoped reply to %s dropped: %d already waiting", req.sender,
                        MAX_NUDGES_WAITING)
            return
        task = asyncio.ensure_future(self._nudge_later(req))
        self._nudges_waiting.add(task)
        task.add_done_callback(self._nudges_waiting.discard)

    async def _nudge_later(self, req: Request) -> None:
        """Reply to an unscoped sender once copies of the packet have settled,
        unless a copy that carried a region was heard after all."""
        if await self._sleep(self.nudge_settle_s):
            return
        if req.packet_hash and req.packet_hash in self._scoped_seen:
            logger.info("no unscoped reply to %s: a copy of %s carried a region",
                        req.sender, req.packet_hash)
            return
        try:
            rule, text, row = await asyncio.to_thread(self.engine.nudge, req)
        except Exception as exc:
            logger.error("unscoped reply failed: %s", exc, exc_info=True)
            return
        if rule is None:
            return
        if not self._put_text(TxJob(text=text, channel_idx=req.channel_idx,
                                    scope=self.scope_for(str(rule.get("region") or "")),
                                    label="nudge:%s" % req.channel, kind="nudge")):
            self.store.drop_nudge(row)      # not sent, so it does not count
            return
        self.log_activity("nudge", channel=req.channel, region=req.region,
                          sender=req.sender, text=text)

    def _request_from(self, msg: Message) -> Optional[Request]:
        frame = self.correlator.claim(msg)
        # When the radio heard it: the frame's receive time (monotonic) moved
        # onto the wall clock, or now when the frame could not be matched.
        heard_at = time.time()
        if frame is not None:
            heard_at -= max(0.0, time.monotonic() - frame.t)
        hops_n = 0 if msg.path_len in (0, 0xFF) else msg.path_len & 0x3F
        hops: List[str] = []
        hash_size = None
        if frame is not None:
            hash_size = frame.hash_size
            if frame.path:
                with contextlib.suppress(ValueError):
                    hops = split_chain(frame.path.hex(), len(frame.path) // frame.hash_size)
        region = region_of(frame, self.region_keys)
        snr = msg.snr if msg.snr else (frame.snr if frame else None)
        rssi = frame.rssi if frame else None
        if msg.channel_idx is None:
            sender = self._contacts.get(bytes(msg.sender_prefix[:6]))
            if not sender:
                sender = msg.sender_prefix.hex()[:8]
            return Request(sender=sender, text=msg.text.strip(), channel=DM, region=region,
                           hops_n=hops_n, hops=hops, hash_size=hash_size, snr=snr, rssi=rssi,
                           ts=msg.timestamp, sender_prefix=bytes(msg.sender_prefix[:6]),
                           packet_hash=frame.hash if frame else None, heard_at=heard_at,
                           scope=frame_scope(frame.hdr if frame else None, self.region_keys))
        sender, body = split_sender(msg.text)
        if not sender:
            return None
        slot = self.slots.get(msg.channel_idx)
        channel = slot["name"] if slot else str(msg.channel_idx)
        if msg.channel_idx == 0 and not slot:
            channel = "Public"
        scope = frame_scope(frame.hdr if frame else None, self.region_keys)
        verified = (scope == REGION_UNSCOPED and self.engine.nudge_rule(channel) is not None
                    and self._verify_unscoped(msg, frame))
        return Request(sender=sender, text=body, channel=channel, channel_idx=msg.channel_idx,
                       region=region, hops_n=hops_n, hops=hops, hash_size=hash_size, snr=snr,
                       rssi=rssi, ts=msg.timestamp, packet_hash=frame.hash if frame else None,
                       heard_at=heard_at, scope=scope, unscoped_verified=verified)

    # ---------------------------------------------------------- transmit ----

    async def _transmit(self, job: TxJob) -> bool:
        if not self.client.is_connected():
            return False
        if job.data is not None:
            return await self.client.send_channel_data(job.channel_idx, job.data_type, job.data)
        if job.dm_prefix is not None:
            return await self.client.send_text_message(job.dm_prefix, job.text)
        return await self.client.send_channel_message(job.channel_idx, job.text, scope=job.scope)

    def _on_tx_result(self, job: TxJob, ok: bool, why: str) -> None:
        yielded = not ok and why.startswith("answered by")
        capped = not ok and why == "airtime cap"
        cancelled = not ok and why in ("cancelled", "turned off")
        if job.group is not None:
            if not ok and not cancelled:        # all of a long reply or none of it
                self.tx.cancel(lambda j: j.group == job.group)
            elif ok and job.part and job.part[0] == 1:
                for j in self.tx.find(lambda j: j.group == job.group):
                    j.yield_to = None           # it has started answering: finish
        if job.usage is not None:
            self._record_usage(job.usage, "skipped" if yielded else "answered",
                               "yielded" if yielded else None)
        if cancelled:
            logger.debug("tx %s part %s cancelled", job.label, job.part)
        elif yielded:
            self.log_activity("skip", text=job.text, detail="%s: %s" % (job.label, why))
        elif capped:
            self.log_activity("error", text=job.text, detail="tx %s: %s" % (job.label, why))
            if job.kind != "notify":
                self.notify("problems", "Hit the hourly airtime cap (%g s); replies are being "
                            "dropped." % self.etiquette.tx_airtime_s_per_hour,
                            key="airtime", every_s=AIRTIME_CAP_EVERY_S)
        elif not ok:
            self.log_activity("error", text=job.text, detail="tx %s: %s" % (job.label, why))
            if job.kind != "notify":            # a failed notification never notifies
                now = time.time()
                self._tx_failures.append(now)
                if len(self._tx_failures) == TX_FAIL_N \
                        and now - self._tx_failures[0] <= TX_FAIL_WINDOW_S:
                    self.notify("problems", "%d messages failed to send in %d min, last: %s"
                                % (TX_FAIL_N, TX_FAIL_WINDOW_S // 60, why), key="tx",
                                every_s=PROBLEM_EVERY_S)
        dm = job.dm_prefix is not None
        nbytes = self._job_bytes(job)
        channel = "dm" if dm else str((self.slots.get(job.channel_idx) or {}).get("name")
                                      or job.channel_idx)
        outcome = "sent" if ok else ("dropped" if why in ("queue full", "stale") or yielded
                                     or capped or cancelled else "failed")
        self._record_tx(job.kind, channel, nbytes, outcome)

    def _preamble(self) -> int:
        return int((self.cfg.get("node") or {}).get("preamble_symbols")
                   or airtime.DEFAULT_PREAMBLE)

    def _record_tx(self, kind: str, channel: str, nbytes: int, outcome: str) -> None:
        air = airtime.airtime_ms(nbytes, self.node.get("radio"), self._preamble()) \
            if outcome == "sent" else None
        if outcome == "sent":
            self.etiquette.spend(None if air is None else air / 1000.0, time.time())
        try:
            self.store.record_tx(kind=kind, channel=channel, nbytes=nbytes, airtime_ms=air,
                                 outcome=outcome)
        except Exception as exc:
            logger.error("could not record a transmission: %s", exc)

    def _job_bytes(self, job: TxJob, text: Optional[str] = None) -> int:
        """The packet size of ``job`` (or of another part's ``text``)."""
        if job.data is not None and text is None:
            return airtime.data_packet_bytes(len(job.data), scoped=bool(job.scope))
        return airtime.text_packet_bytes(job.text if text is None else text,
                                         node_name=str(self.node.get("name") or ""),
                                         dm=job.dm_prefix is not None, scoped=bool(job.scope))

    def _job_airtime_s(self, job: TxJob) -> Optional[float]:
        """Estimated time on air for ``job``, None when the radio is not known."""
        total = 0.0
        sizes = [self._job_bytes(job)] + [self._job_bytes(job, t) for t in job.group_rest]
        for nbytes in sizes:                         # part 1 pays for the whole reply
            ms = airtime.airtime_ms(nbytes, self.node.get("radio"), self._preamble())
            if ms is None:
                return None
            total += ms / 1000.0
        return total

    def _load_budget(self) -> None:
        """The last hour's transmissions, so a restart doesn't reset the airtime budget."""
        now = time.time()
        try:
            rows = self.store.tx_rows(now - HOUR_S, now + 1)
        except Exception as exc:
            logger.error("could not read the last hour's transmissions: %s", exc)
            return
        self.etiquette.load_spent(
            (r["ts"], None if r["airtime_ms"] is None else r["airtime_ms"] / 1000.0)
            for r in rows if r["outcome"] == "sent")

    def resolve_channel(self, token: Any) -> Optional[int]:
        if isinstance(token, int) or (isinstance(token, str) and token.strip().isdigit()):
            idx = int(token)
            return idx if idx in self.slots or idx == 0 else None
        # The '#' matters: '#openbot' (hashtag key) and 'openbot' (a private
        # key) are different channels, and sending a private notice to the
        # public one leaks it. Exact name first, then without case, then the
        # loose match ('bot' for '#bot') only when it is unambiguous.
        tok = str(token or "").strip()
        names = sorted((idx, str(slot.get("name") or "").strip())
                       for idx, slot in self.slots.items())
        for same in (lambda n: n == tok, lambda n: n.lower() == tok.lower(),
                     lambda n: chan_norm(n) == chan_norm(tok)):
            hits = [idx for idx, n in names if same(n)]
            if len(hits) == 1:
                return hits[0]
            if hits:
                return None             # several fit: never guess
        return None

    def scope_for(self, region: str) -> Optional[bytes]:
        """Scope for an announcement/alert/manual send: '' default, '*' unscoped."""
        region = (region or "").strip()
        if not region:
            return None
        if region == "*":
            return b""
        try:
            return region_key(region)
        except ValueError:
            return None

    def send_text(self, channel: Any, text: str, region: str = "", label: str = "",
                  kind: str = "send") -> bool:
        idx = self.resolve_channel(channel)
        if idx is None:
            self.log_activity("error", text=text, detail="no channel %r" % channel)
            return False
        return bool(self._put_text(TxJob(text=text, channel_idx=idx,
                                         scope=self.scope_for(region),
                                         label=label or "send", kind=kind)))

    # ------------------------------------------------------- announcements --

    async def _announce(self, ann: Dict[str, Any]) -> bool:
        """Render in a worker thread (templates may call web services), then
        queue on the event loop: the TX queue and its callbacks, notifications
        among them, are not thread-safe."""
        text = await asyncio.to_thread(
            render, str(ann.get("text") or ""), self.engine.context(), BUILTINS)
        if not text:
            return False
        ok = self.send_text(ann.get("channel"), text, ann.get("region") or "",
                            label="announce:%s" % ann.get("id"), kind="announce")
        if ok:
            self.log_activity("announce", channel=ann.get("channel"),
                              region=ann.get("region"), text=text, detail=ann.get("id"))
        return ok

    def _local_now(self) -> datetime:
        try:
            from zoneinfo import ZoneInfo

            return datetime.now(ZoneInfo((self.cfg.get("node") or {}).get("timezone") or "UTC"))
        except Exception:
            return datetime.now()

    async def _announce_loop(self) -> None:
        while not await self._sleep(ANNOUNCE_TICK_S):
            if not self.client.is_connected():
                continue
            now = self._local_now()
            minute = now.strftime("%Y%m%d%H%M")
            for ann in self.cfg.get("announcements") or []:
                if not ann.get("enabled", True):
                    continue
                try:
                    sched = Schedule.parse(str(ann.get("schedule")))
                    if sched.every_s:
                        due = self.store.claim("_ann:" + ann["id"], "*", sched.every_s)
                    else:
                        due = sched.matches(now) and self._ann_minute.get(ann["id"]) != minute
                        if due:
                            self._ann_minute[ann["id"]] = minute
                    if due:
                        await self._announce(ann)
                except Exception as exc:
                    logger.error("announcement %s failed: %s", ann.get("id"), exc)

    # ------------------------------------------------------ notifications --

    def notify(self, event: str, text: str, *, key: Optional[str] = None,
               every_s: float = 0.0) -> Dict[str, Any]:
        """Tell the operator, if they asked for ``event`` (engine/notify.py)."""
        try:
            out = self.notifier.notify(event, text, key=key, every_s=every_s)
        except Exception as exc:
            logger.error("notification failed: %s", exc, exc_info=True)
            return {"sent": 0, "failed": [str(exc)]}
        if out["sent"]:
            self.log_activity("notify", text=clamp_bytes(text), detail=event)
        elif out.get("why") == "hourly cap":
            logger.info("notification dropped (hourly cap): %s", text)
        for f in out["failed"]:
            self.log_activity("error", detail="notification to %s" % f)
        return out

    def _send_notify(self, target: Dict[str, Any], text: str) -> Optional[str]:
        if not self.active:
            return "the bot is turned off"
        if target.get("kind") == "dm":
            try:
                prefix = bytes.fromhex(str(target.get("pubkey") or ""))[:6]
            except ValueError:
                return "bad key"
            if len(prefix) < 6 or prefix not in self._contacts:
                return "not a contact of the companion (they need to advertise)"
            job = TxJob(text=text, dm_prefix=prefix, label="notify:dm", kind="notify")
        else:
            idx = self.resolve_channel(target.get("channel"))
            if idx is None:
                return "no such channel slot on the radio"
            job = TxJob(text=text, channel_idx=idx, kind="notify",
                        scope=self.scope_for(str(target.get("region") or "")),
                        label="notify:%s" % target.get("channel"))
        return None if self._put_text(job) else "send queue full"

    def _notify_started(self) -> None:
        if self._started_notified:
            return
        self._started_notified = True
        self.notify("started", "OpenBot %s started on %s" % (
            __version__, self.node.get("name") or "the companion"))

    def _load_notify_state(self) -> Dict[str, Any]:
        try:
            data = json.loads(self.notify_state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    def _fetch_latest(self) -> Optional[Dict[str, str]]:
        # A plain User-Agent: the one for the weather services carries the
        # operator's contact, which GitHub has no need for.
        return latest_release(repository(self.data_dir),
                              user_agent="openhop-openbot/%s" % __version__)

    @property
    def auto_update(self) -> bool:
        return (self.cfg.get("updates") or {}).get("auto") is True

    def _update_due(self, now: Optional[float] = None) -> bool:
        """Only while the operator wants update notices or automatic updates:
        both off means no requests."""
        if not self.notifier.wants("update") and not self.auto_update:
            return False
        at = self.update_info.get("checked_at")
        if not isinstance(at, (int, float)):
            return True
        return (now or time.time()) - at >= (UPDATE_RETRY_S if self.update_info.get("error")
                                             else UPDATE_EVERY_S)

    def check_update(self, fetch: Optional[Any] = None) -> None:
        """Ask GitHub now and apply the answer (blocking; for tests)."""
        try:
            latest = (fetch or self._fetch_latest)()
        except GitHubError as exc:
            self._apply_update(None, str(exc))
            return
        self._apply_update(latest, None)

    def _apply_update(self, latest: Optional[Dict[str, str]], error: Optional[str]) -> None:
        info = self.update_info
        info["checked_at"] = int(time.time())
        info["error"] = error
        if error is not None:
            logger.warning("update check failed: %s", error)
            self._dirty.set()
            return
        info["latest"] = latest["version"] if latest else None
        info["url"] = latest.get("url") if latest else None
        info["available"] = bool(latest) and newer(latest["version"], __version__)
        self._dirty.set()
        if info["available"] and self._auto_update_due(latest):
            with contextlib.suppress(RuntimeError):         # no running loop (a test)
                asyncio.get_running_loop()
                asyncio.ensure_future(self._auto_update(latest))
        self._update_unsent = None
        if not info["available"] or self.notify_state.get("update_version") == info["latest"]:
            return
        if not self.client.is_connected():
            self._update_unsent = latest            # told once the companion is back
            return
        out = self.notify("update", "OpenBot %s is out (running %s). Update from the plugin "
                          "page." % (info["latest"], __version__))
        if out["sent"]:
            self.notify_state["update_version"] = info["latest"]
            try:
                atomic_write_json(self.notify_state_path, self.notify_state)
            except OSError as exc:
                logger.error("could not save notification state: %s", exc)

    def _auto_update_due(self, latest: Optional[Dict[str, Any]]) -> bool:
        """``updates.auto`` is on, and this version wasn't tried in the last hour."""
        if not self.auto_update or not latest:
            return False
        st = self.update_info.get("auto_state") or {}
        if st.get("version") != latest.get("version"):
            return True
        return st.get("state") == "failed" and time.time() - float(st.get("at") or 0) >= \
            UPDATE_RETRY_S

    async def _auto_update(self, latest: Dict[str, Any]) -> None:
        """Download, verify (services/selfupdate.py), install, restart."""
        version = str(latest.get("version"))
        st = {"version": version, "state": "downloading", "error": None, "at": time.time()}
        self.update_info["auto_state"] = st
        self._dirty.set()
        try:
            path = await asyncio.to_thread(
                fetch_verified, latest, self.data_dir / "updates")
            self._backup_config("before update to %s" % version, force=True)
            st.update(state="installing", at=time.time())
            logger.info("automatic update: installing %s (SHA-256 verified)", path.name)
            self.log_activity("info", detail="updating to %s (SHA-256 verified)" % version)
            self._write_runtime()
            pm = PluginManager(manager_socket(self.data_dir))
            await asyncio.to_thread(pm.call, "install", wheel_path=str(path))
            st.update(state="restarting", at=time.time())
            self._write_runtime()
            self.notify("update", "OpenBot %s installed automatically (SHA-256 verified); "
                        "restarting." % version)
            await asyncio.to_thread(pm.call, "restart", plugin_id=PLUGIN_ID)
        except (UpdateError, OSError) as exc:
            st.update(state="failed", error=str(exc), at=time.time())
            logger.error("automatic update to %s failed: %s", version, exc)
            self.log_activity("error", detail="automatic update to %s failed: %s"
                              % (version, exc))
            self.notify("problems", "Automatic update to OpenBot %s failed: %s"
                        % (version, exc), key="autoupdate", every_s=PROBLEM_EVERY_S)
        self._dirty.set()

    async def _update_loop(self) -> None:
        if await self._sleep(UPDATE_FIRST_S):
            return
        while True:
            try:
                if self._update_unsent is not None and self.client.is_connected():
                    self._apply_update(self._update_unsent, None)
                elif self._update_due():
                    latest = await asyncio.to_thread(self._fetch_latest)
                    self._apply_update(latest, None)
            except GitHubError as exc:
                self._apply_update(None, str(exc))
            except Exception as exc:
                logger.error("update check failed: %s", exc, exc_info=True)
            if await self._sleep(UPDATE_TICK_S):
                return

    # ------------------------------------------------------- maintenance ----

    async def _maintenance_loop(self) -> None:
        while not await self._sleep(CONTACTS_INTERVAL_S):
            if self.client.is_connected():
                await self._refresh_contacts()
            with contextlib.suppress(Exception):
                self.store.prune()
            with contextlib.suppress(Exception):
                self.discovery.prune()

    # ----------------------------------------------------------- mailbox ----

    async def _config_loop(self) -> None:
        while not await self._sleep(CONFIG_POLL_S):
            try:
                if self._reload_config():
                    await self._run_mailbox()
            except Exception as exc:
                logger.error("config reload failed: %s", exc, exc_info=True)

    async def _run_mailbox(self) -> None:
        cmd = self.cfg.get("_cmd")
        if not isinstance(cmd, dict) or not cmd.get("id"):
            return
        cid = str(cmd["id"])
        if cid in self.mailbox_done:
            return
        self.mailbox_done.append(cid)
        try:
            result = await self.execute(str(cmd.get("action")), cmd.get("args") or {})
            self.mailbox_results[cid] = {"ok": True, **result}
        except Exception as exc:
            logger.warning("mailbox %s failed: %s", cmd.get("action"), exc)
            self.mailbox_results[cid] = {"ok": False, "error": str(exc)}
        while len(self.mailbox_results) > 20:
            self.mailbox_results.pop(next(iter(self.mailbox_results)))
        self._dirty.set()

    async def execute(self, action: str, args: Dict[str, Any]) -> Dict[str, Any]:
        if action == "test":
            return await asyncio.to_thread(self.dry_run, args)
        if action == "usage":
            tz = (self.cfg.get("node") or {}).get("timezone") or "America/Chicago"
            window = parse_window(args, time.time(), tz)
            rows = await asyncio.to_thread(self.store.usage_rows, window["from"], window["to"])
            out = summarize(rows, window, tz, self.engine.commands())
            traffic = await asyncio.to_thread(self.store.traffic_rows, window["from"],
                                              window["to"])
            nudges = await asyncio.to_thread(self.store.nudge_rows, window["from"],
                                             window["to"])
            out["traffic"] = summarize_traffic(traffic, nudges, window, tz)
            sent = await asyncio.to_thread(self.store.tx_rows, window["from"], window["to"])
            out["airtime"] = summarize_airtime(sent, window, tz)
            return out
        if action == "advert":
            flood = args.get("flood", True)
            if not isinstance(flood, bool):
                flood = str(flood).strip().lower() in ("1", "true", "yes", "on")
            if not self.client.is_connected():
                raise RuntimeError("companion not connected")
            sent = bool(await self.client.send_self_advert(flood=flood))
            self._record_tx("advert", "", airtime.advert_packet_bytes(
                str(self.node.get("name") or ""), self.node.get("self_pos") is not None),
                "sent" if sent else "failed")
            self.log_activity("tx", detail="advert to %s -> %s" % (
                "the whole mesh" if flood else "neighbours", "ok" if sent else "refused"))
            return {"sent": sent, "flood": flood}
        if action == "send":
            text = str(args.get("text") or "").strip()
            if not text:
                raise ValueError("empty text")
            if not self.active:
                raise ValueError("the bot is turned off; turn it on to send")
            if not self.send_text(args.get("channel"), text, args.get("region") or "",
                                  label="manual"):
                raise ValueError("not queued (unknown channel or queue full)")
            self.log_activity("tx", channel=str(args.get("channel")), text=text,
                              detail="manual send")
            return {"queued": True}
        if action == "announce_now":
            ann = next((a for a in self.cfg.get("announcements") or []
                        if a.get("id") == args.get("id")), None)
            if ann is None:
                raise ValueError("no announcement %r" % args.get("id"))
            return {"queued": await self._announce(ann)}
        if action == "clear_cooldowns":
            return {"cleared": self.store.clear_fires()}
        if action == "ban_test":
            name = str(args.get("name") or "").strip()
            if not name:
                raise ValueError("give a name to test")
            return {"name": name,
                    "banned": await asyncio.to_thread(self.engine.ban_reason, name)}
        if action == "nodes":
            desc = args.get("desc")
            page = await asyncio.to_thread(
                self.store.search_nodes, str(args.get("q") or ""), str(args.get("type") or ""),
                str(args.get("sort") or "last"), int(args.get("offset") or 0),
                int(args.get("limit") or 100), desc if isinstance(desc, bool) else None)
            page["nodes"] = [{"pubkey": r["pubkey"], "name": r["name"], "type": r["type"],
                              "first_heard": r["first_heard"], "last_heard": r["last_heard"],
                              "hops": r["last_hops"], "snr": r["last_snr"], "path": r["last_path"],
                              "adverts": r["adverts"], "latitude": r["lat"], "longitude": r["lon"]}
                             for r in page["nodes"]]
            return page
        if action == "backups":
            return {"backups": await asyncio.to_thread(self.backups.list)}
        if action == "backup_get":
            return {"id": str(args.get("id") or ""),
                    "config": await asyncio.to_thread(self.backups.get, args.get("id"))}
        if action == "channel_add":
            status, name, n = await asyncio.to_thread(
                self.discovery.suggest, args.get("name"), "page", "", None, True)
            if status == "invalid":
                raise ValueError("%r is not a channel name (#name)" % name)
            self._announce_channels()
            self._dirty.set()
            return {"status": status, "name": name, "heard": n}
        if action in ("channel_hide", "channel_show"):
            fn = self.discovery.hide if action == "channel_hide" else self.discovery.show
            ok = await asyncio.to_thread(fn, args.get("name"))
            self._dirty.set()
            return {"changed": ok, "name": str(args.get("name") or "")}
        if action == "channel_names":
            return await self.refresh_channel_names(force=True)
        if action == "unban":
            sender = sender_key(args.get("sender"))
            if not sender:
                raise ValueError("give the sender to unban")
            lifted = self.store.lift_auto_ban(sender)
            if lifted:
                self.log_activity("ban", sender=sender, detail="automatic ban lifted")
            return {"sender": sender, "lifted": lifted}
        if action == "notify_test":
            out = self.notifier.test("Test notification from OpenBot %s" % __version__)
            if not out["sent"]:
                raise ValueError("nothing sent: %s" % out.get("why", "no targets"))
            self.log_activity("notify", detail="test: sent to %d" % out["sent"])
            return out
        if action == "corescope_regions":
            return await self.refresh_corescope_regions()
        if action == "provision_channels":
            if not self.client.is_connected():
                raise ValueError("companion not connected")
            return {"channels": await self._provision_channels()}
        raise ValueError("unknown action %r" % action)

    def dry_run(self, args: Dict[str, Any]) -> Dict[str, Any]:
        """Render what the bot would answer, on the real code path, without sending."""
        text = str(args.get("text") or "")
        channel = str(args.get("channel") or "")
        chain = str(args.get("hops") or "").replace(">", "").replace(",", "").strip().lower()
        hops: List[str] = []
        hash_size = None
        if chain:
            hash_size = int(args.get("hash_size") or (self.cfg.get("node") or {})
                            .get("path_hash_bytes") or 2)
            hops = split_chain(chain, len(chain) // (2 * hash_size))
        hops_n = args.get("hops_n")
        req = Request(
            sender=str(args.get("sender") or "tester"), text=text,
            channel=DM if channel.lower() == DM else (channel or "#bot"),
            region=canonical_region(str(args.get("region") or "*")) or REGION_UNKNOWN,
            hops_n=int(hops_n) if hops_n is not None else len(hops),
            hops=hops, hash_size=hash_size, snr=args.get("snr"),
        )
        req.scope = req.region
        res = self.engine.handle(req, dry_run=True)
        scope = None if req.is_dm else self.engine.reply_scope(req.region)
        out = {"matched": res.matched, "reply": res.reply, "extra": res.extra,
               "reason": res.reason,
               "bytes": len(res.reply.encode("utf-8")),
               "parts": self._split(res.reply, dm=req.is_dm, scope=scope) if res.reply else []}
        if req.region == REGION_UNSCOPED:
            nudge = self.engine.nudge_preview(req)
            if nudge:
                out["nudge"] = clamp_bytes(nudge)
        return out

    # ----------------------------------------------------------- runtime ----

    def runtime_payload(self) -> Dict[str, Any]:
        counts = self.store.counts()
        recent = []
        for r in self.store.recent_nodes(50):
            recent.append({"pubkey": r["pubkey"][:8], "name": r["name"], "type": r["type"],
                           "last_heard": r["last_heard"], "hops": r["last_hops"],
                           "snr": r["last_snr"], "latitude": r["lat"], "longitude": r["lon"]})
        pos = self.node.get("self_pos")
        return {
            "id": os.environ.get("OPENHOP_PLUGIN_ID", PLUGIN_ID),
            "version": __version__,
            "timestamp": int(time.time()),
            "started_at": self.started_at,
            "status": {
                "companion": "connected" if self.client.is_connected() else "connecting",
                "companion_host": getattr(self.client, "host", None),
                "companion_port": getattr(self.client, "port", None),
                "active": self.active,
                "node_name": self.node.get("name"),
                "pubkey": self.node.get("pubkey"),
                "latitude": pos[0] if pos else None,
                "longitude": pos[1] if pos else None,
                "radio": {**self.node["radio"], "preamble": self._preamble()}
                if self.node.get("radio") else None,
                "config_problems": self.problems,
            },
            "counters": {**{k: self.counters.get(k, 0) for k in
                            ("rx_messages", "rx_frames", "commands", "replies", "skipped")},
                         "tx_sent": self.tx.sent, "tx_dropped": self.tx.dropped,
                         "tx_queue": len(self.tx)},
            "channels": [{"idx": i, **s} for i, s in sorted(self.slots.items())],
            "regions_seen": dict(self.regions_seen),
            "regions": self._regions_runtime(),
            "openbots": {"slot": self._openbot_slot(),
                         "status_at": self.peers.status_at(),
                         "load_factor": self.etiquette.load_factor,
                         "peers": self.peers.rows()},
            "discovery": {**self.discovery.summary(),
                          "corescope": {"enabled": self._cs_names_client() is not None,
                                        **self.cs_names}},
            "activity": list(self.activity),
            "roster": {"nodes": counts["nodes"], "repeaters": counts["repeaters"],
                       "recent": recent},
            "builtins": builtin_help(),
            "commands": [{"id": k, **v} for k, v in self.cmd_stats.items()],
            "auto_bans": self.store.auto_bans(),
            "update": dict(self.update_info),
            "contacts": list(self._contacts_list),
            "notify": {"sent": self.notifier.sent, "dropped": self.notifier.dropped},
            "tx": {"airtime_hour_s": round(self.etiquette.used(time.time()), 1),
                   "budget_s": self.etiquette.tx_airtime_s_per_hour,
                   "yielded": self.etiquette.yielded, "capped": self.etiquette.capped,
                   "quiet_waits": self.etiquette.quiet_waits},
            "mailbox": {"processed": list(self.mailbox_done),
                        "results": copy.deepcopy(self.mailbox_results)},
        }

    def _write_runtime(self) -> None:
        try:
            atomic_write_json(self.runtime_path, self.runtime_payload())
        except Exception as exc:
            logger.error("runtime.json write failed: %s", exc)

    async def _runtime_loop(self) -> None:
        while not self._stop.is_set():
            self._write_runtime()
            self._dirty.clear()
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(self._dirty.wait(), timeout=RUNTIME_HEARTBEAT_S)
            await asyncio.sleep(0.5)    # coalesce bursts
