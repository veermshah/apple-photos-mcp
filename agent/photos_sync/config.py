from __future__ import annotations

import os
import subprocess
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

APP_SUPPORT = Path.home() / "Library" / "Application Support" / "photos-sync"
# Reverse-DNS id used for the app bundle, the LaunchAgent label and the Keychain service.
# Override with PHOTOS_SYNC_BUNDLE_ID (set it the same way for every photos-sync command).
BUNDLE_ID = os.environ.get("PHOTOS_SYNC_BUNDLE_ID", "com.example.photos-sync")
KEYCHAIN_SERVICE = BUNDLE_ID


@dataclass
class Config:
    server_url: str = field(default_factory=lambda: os.environ.get("PHOTOS_SYNC_SERVER_URL", "https://photos.example.com"))
    me_person: str | None = None
    excluded_album: str = "Not for Claude"
    library_path: str | None = None
    state_db: Path = field(default_factory=lambda: APP_SUPPORT / "state.sqlite")
    sync_interval_s: int = 1800
    poll_interval_s: int = 30  # on-demand previews + full-res requests
    batch_size: int = 200
    max_uploads_per_run: int = 0  # 0 = unlimited; use to backfill previews gradually
    # Vercel Blob Hobby includes 2,000 writes/month; keep headroom for originals and deletes. 0 = unlimited.
    monthly_preview_budget: int = 1800
    vision_ocr: bool = True


def config_path() -> Path:
    return Path(os.environ.get("PHOTOS_SYNC_CONFIG", APP_SUPPORT / "config.toml"))


def load_config() -> Config:
    cfg = Config()
    p = config_path()
    if p.exists():
        data = tomllib.loads(p.read_text())
        for k, v in data.items():
            if hasattr(cfg, k):
                setattr(cfg, k, Path(v) if k == "state_db" else v)
    return cfg


def write_default_config() -> Path:
    p = config_path()
    if not p.exists():
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(
            '# photos-sync configuration\n'
            '# Your deployment, e.g. https://photos.example.com (or set PHOTOS_SYNC_SERVER_URL)\n'
            'server_url = "https://photos.example.com"\n'
            '# Your name exactly as tagged in Photos > People\n'
            '# me_person = "Your Name"\n'
            'excluded_album = "Not for Claude"\n'
            'max_uploads_per_run = 0\n'
            '# Vercel Blob Hobby: 2,000 writes/month. Previews upload best-first within this budget.\n'
            'monthly_preview_budget = 1800\n'
        )
    return p


def get_token() -> str | None:
    if tok := os.environ.get("PHOTOS_SYNC_TOKEN"):
        return tok
    try:
        out = subprocess.run(
            ["security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", "device-token", "-w"],
            capture_output=True, text=True, timeout=10,
        )
        return out.stdout.strip() or None if out.returncode == 0 else None
    except Exception:
        return None


def set_token(token: str) -> None:
    subprocess.run(
        ["security", "add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", "device-token", "-w", token],
        check=True, capture_output=True,
    )
