"""Local state: what was last sent for each uuid, so only changes leave the Mac."""
from __future__ import annotations

import hashlib
import json
import sqlite3
from pathlib import Path
from typing import Any


def fingerprint(record: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps(record, sort_keys=True, default=str).encode()).hexdigest()


class State:
    def __init__(self, path: Path | str):
        if str(path) != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(str(path))
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS sent (uuid TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, hexdigest TEXT, preview_hexdigest TEXT)"
        )
        self.db.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)")
        self.db.commit()

    def all(self) -> dict[str, tuple[str, str | None, str | None]]:
        return {r[0]: (r[1], r[2], r[3]) for r in self.db.execute("SELECT uuid, fingerprint, hexdigest, preview_hexdigest FROM sent")}

    def mark_sent(self, uuid: str, fp: str, hexdigest: str | None) -> None:
        self.db.execute(
            "INSERT INTO sent (uuid, fingerprint, hexdigest) VALUES (?, ?, ?) "
            "ON CONFLICT(uuid) DO UPDATE SET fingerprint = excluded.fingerprint, hexdigest = excluded.hexdigest",
            (uuid, fp, hexdigest),
        )

    def mark_preview(self, uuid: str, hexdigest: str | None) -> None:
        self.db.execute("UPDATE sent SET preview_hexdigest = ? WHERE uuid = ?", (hexdigest, uuid))

    def forget(self, uuids: list[str]) -> None:
        self.db.executemany("DELETE FROM sent WHERE uuid = ?", [(u,) for u in uuids])

    def commit(self) -> None:
        self.db.commit()

    def get_meta(self, key: str) -> str | None:
        r = self.db.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        return r[0] if r else None

    def set_meta(self, key: str, value: str) -> None:
        self.db.execute("INSERT INTO meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", (key, value))
        self.db.commit()

    def reset(self) -> None:
        self.db.execute("DELETE FROM sent")
        self.db.commit()
