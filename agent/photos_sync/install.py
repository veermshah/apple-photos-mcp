"""Builds ~/Applications/PhotosSync.app (so Full Disk Access / Photos permission go to this app only,
not to Terminal) and the LaunchAgent. Granting permissions is done by the user in System Settings."""
from __future__ import annotations

import os
import plistlib
import shutil
import subprocess
import sys
from pathlib import Path

from .config import BUNDLE_ID

APP = Path.home() / "Applications" / "PhotosSync.app"
PLIST = Path.home() / "Library" / "LaunchAgents" / f"{BUNDLE_ID}.plist"
LOGS = Path.home() / "Library" / "Logs" / "photos-sync"
LAUNCHER_SRC = Path(__file__).resolve().parent.parent / "launcher" / "main.swift"


def info_plist() -> dict:
    return {
        "CFBundleIdentifier": BUNDLE_ID,
        "CFBundleName": "PhotosSync",
        "CFBundleExecutable": "PhotosSync",
        "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": "0.1",
        "CFBundleVersion": "1",
        "LSUIElement": True,
        "LSMinimumSystemVersion": "14.0",
        "NSPhotoLibraryUsageDescription": "PhotosSync exports full-resolution photos you ask Claude for. It never changes your library.",
    }


def launch_agent_plist(app: Path = APP) -> dict:
    return {
        "Label": BUNDLE_ID,
        "ProgramArguments": [str(app / "Contents" / "MacOS" / "PhotosSync"), "daemon"],
        "RunAtLoad": True,
        "KeepAlive": True,
        "ProcessType": "Background",
        "StandardOutPath": str(LOGS / "out.log"),
        "StandardErrorPath": str(LOGS / "err.log"),
        "AssociatedBundleIdentifiers": [BUNDLE_ID],
        "EnvironmentVariables": {"PYTHONUNBUFFERED": "1", "PHOTOS_SYNC_BUNDLE_ID": BUNDLE_ID},  # unbuffered so logs appear as they happen; same Keychain id as the CLI
    }


def _build_fingerprint(python: str) -> str:
    import hashlib

    h = hashlib.sha256(LAUNCHER_SRC.read_bytes())
    h.update(plistlib.dumps(info_plist()))
    h.update(python.encode())
    return h.hexdigest()


def build_app(python: str = sys.executable, force: bool = False) -> tuple[Path, bool]:
    """Builds the bundle only when the launcher, Info.plist or Python path changed.

    macOS ties Full Disk Access for ad-hoc-signed apps to the exact binary, so every rebuild means granting
    access again. Skipping no-op rebuilds keeps the grant valid across ordinary updates. Returns (path, rebuilt)."""
    macos = APP / "Contents" / "MacOS"
    res = APP / "Contents" / "Resources"
    fp_file = res / "build-fingerprint"
    fp = _build_fingerprint(python)
    if not force and (macos / "PhotosSync").exists() and fp_file.exists() and fp_file.read_text() == fp:
        return APP, False
    macos.mkdir(parents=True, exist_ok=True)
    res.mkdir(parents=True, exist_ok=True)
    (APP / "Contents" / "Info.plist").write_bytes(plistlib.dumps(info_plist()))
    (res / "python-path").write_text(python)
    subprocess.run(["xcrun", "swiftc", "-O", str(LAUNCHER_SRC), "-o", str(macos / "PhotosSync")], check=True)
    subprocess.run(["codesign", "--force", "--sign", "-", "--identifier", BUNDLE_ID, str(APP)], check=True)
    fp_file.write_text(fp)
    return APP, True


def install(build_only: bool = False) -> None:
    app, rebuilt = build_app()
    if rebuilt:
        print(f"Built {app}")
        print("NOTE: the app binary changed, so macOS needs Full Disk Access granted again:")
        print("      System Settings > Privacy & Security > Full Disk Access > remove PhotosSync, then + add it back.")
    else:
        print(f"{app} unchanged (Full Disk Access grant still valid)")
    LOGS.mkdir(parents=True, exist_ok=True)
    PLIST.parent.mkdir(parents=True, exist_ok=True)
    PLIST.write_bytes(plistlib.dumps(launch_agent_plist(app)))
    print(f"Wrote {PLIST}")
    if build_only:
        print("Not loaded (--build-only). Load with: launchctl bootstrap gui/$(id -u) " + str(PLIST))
        return
    subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}", str(PLIST)], capture_output=True)
    subprocess.run(["launchctl", "bootstrap", f"gui/{os.getuid()}", str(PLIST)], check=True)
    print("LaunchAgent loaded. Logs:", LOGS)


def uninstall() -> None:
    subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}", str(PLIST)], capture_output=True)
    PLIST.unlink(missing_ok=True)
    shutil.rmtree(APP, ignore_errors=True)
    print("Removed LaunchAgent and PhotosSync.app (local state and config kept).")
