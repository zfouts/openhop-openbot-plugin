"""Config backups, for roll-back.

Every time the bot loads a changed ``config.json`` (each Save on the plugin
page), and before an automatic update, it keeps a copy in
``data/config_backups/``: the saved config exactly as written (minus the
page's one-off ``_cmd``), the bot version and what changed since the copy
before. It keeps the last ``KEEP_LAST`` copies, and the newest of each day
for ``KEEP_DAYS`` days. The copies hold the same secrets as ``config.json``
(channel keys, a shortener key) and stay in the bot's data folder.

The page lists them and loads one into the form to review and save; the bot
never writes ``config.json`` itself.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

KEEP_LAST = 50
KEEP_DAYS = 30
_ID = re.compile(r"^\d{8}-\d{6}-\d{3}$")
_SKIP = ("_cmd", "_runtime")


def _clean(cfg: Any) -> Dict[str, Any]:
    return {k: v for k, v in (cfg or {}).items() if k not in _SKIP} if isinstance(cfg, dict) else {}


def _ids(cmds: Any) -> List[str]:
    return [str(c.get("id")) for c in cmds or [] if isinstance(c, dict)]


def changes(old: Optional[Dict[str, Any]], new: Dict[str, Any]) -> List[str]:
    """Top-level keys that differ, with commands added (+) and removed (-)."""
    if old is None:
        return ["(first copy)"]
    out = []
    for key in sorted(set(old) | set(new)):
        if old.get(key) == new.get(key):
            continue
        if key == "commands":
            a, b = _ids(old.get(key)), _ids(new.get(key))
            delta = ["+" + i for i in b if i not in a] + ["-" + i for i in a if i not in b]
            out.append("commands" + (" " + " ".join(delta) if delta else ""))
        else:
            out.append(key)
    return out


class Backups:
    def __init__(self, data_dir: Path):
        self.dir = Path(data_dir) / "config_backups"

    def _path(self, backup_id: str) -> Path:
        if not isinstance(backup_id, str) or not _ID.match(backup_id):
            raise ValueError("no such backup")
        return self.dir / (backup_id + ".json")

    def _read(self, path: Path) -> Optional[Dict[str, Any]]:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return data if isinstance(data, dict) and isinstance(data.get("config"), dict) else None

    def _all(self) -> List[Dict[str, Any]]:
        out = []
        for p in sorted(self.dir.glob("*.json"), reverse=True):
            if _ID.match(p.stem):
                data = self._read(p)
                if data is not None:
                    out.append({"id": p.stem, **data})
        return out

    def save(self, cfg: Dict[str, Any], version: str, now: Optional[float] = None,
             reason: str = "", force: bool = False) -> bool:
        """Keep a copy of ``cfg`` unless it equals the newest one (``force``
        keeps one anyway). True when a copy was written."""
        now = time.time() if now is None else now
        cfg = _clean(cfg)
        latest = next(iter(self._all()), None)
        if latest is not None and latest["config"] == cfg and not force:
            return False
        stamp = datetime.fromtimestamp(now, timezone.utc)
        backup_id = stamp.strftime("%Y%m%d-%H%M%S-") + "%03d" % (stamp.microsecond // 1000)
        self.dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.dir, 0o700)
        except OSError:
            pass
        doc = {"saved_at": now, "version": version, "reason": reason,
               "config_changes": changes(latest["config"] if latest else None, cfg),
               "config": cfg}
        fd, tmp = tempfile.mkstemp(dir=str(self.dir), prefix=".backup-")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, indent=1, sort_keys=True)
        os.replace(tmp, self._path(backup_id))
        self.prune(now)
        return True

    def list(self) -> List[Dict[str, Any]]:
        """Newest first, without the configs."""
        return [{k: v for k, v in r.items() if k != "config"} for r in self._all()]

    def get(self, backup_id: str) -> Dict[str, Any]:
        data = self._read(self._path(backup_id))
        if data is None:
            raise ValueError("no such backup")
        return data["config"]

    def prune(self, now: Optional[float] = None) -> None:
        now = time.time() if now is None else now
        rows = self._all()
        keep = {r["id"] for r in rows[:KEEP_LAST]}
        days = set()
        for r in rows:                              # newest first: the day's latest
            day = int(r["saved_at"] // 86400)
            if now - r["saved_at"] <= KEEP_DAYS * 86400 and day not in days:
                days.add(day)
                keep.add(r["id"])
        for r in rows:
            if r["id"] not in keep:
                try:
                    self._path(r["id"]).unlink()
                except OSError:
                    pass
