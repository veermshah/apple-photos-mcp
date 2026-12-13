"""photos-sync: read-only Apple Photos -> photos-mcp agent."""
from __future__ import annotations

import argparse
import datetime as dt
import os
import sys
import time
from pathlib import Path

from . import media
from .config import APP_SUPPORT, config_path, get_token, load_config, set_token, write_default_config
from .state import State
from .client import VISUAL_REDACTION_VERSION
from .sync import WakeDetector, dry_run_report, plan_sync, push, rescan_previews, serve_originals, serve_previews


def _photos(cfg):
    import osxphotos

    db = osxphotos.PhotosDB(dbfile=cfg.library_path) if cfg.library_path else osxphotos.PhotosDB()
    # intrash=True returns *only* Recently Deleted items; include them so they are skipped/tombstoned explicitly.
    return db, db.photos(movies=True) + db.photos(intrash=True, movies=True)


def _client(cfg):
    from .client import Client

    token = get_token()
    if not token:
        sys.exit("No device token. Run: photos-sync set-token")
    return Client(cfg.server_url, token)


def cmd_sync(args) -> int:
    cfg = load_config()
    t0 = time.time()
    _db, photos = _photos(cfg)
    if args.dry_run:
        # A throwaway copy of state: a dry run never changes what the next real sync sends.
        state = State(cfg.state_db) if Path(cfg.state_db).exists() else State(":memory:")
    else:
        state = State(cfg.state_db)
    progress = (lambda i: print(f"  scanned {i}...", file=sys.stderr)) if args.verbose else None
    plan = plan_sync(photos, state, excluded_album=cfg.excluded_album, vision=cfg.vision_ocr and not args.skip_vision,
                     limit=args.limit, progress=progress)
    if args.dry_run:
        manifest = Path(args.manifest or APP_SUPPORT / f"dry-run-{dt.datetime.now():%Y%m%d-%H%M%S}.json")
        print(dry_run_report(plan, manifest))
        print(f"\n  ({time.time() - t0:.0f}s)")
        return 0
    stats = push(plan, _client(cfg), state, me_person=cfg.me_person, batch_size=cfg.batch_size,
                 max_uploads=args.max_uploads if args.max_uploads is not None else cfg.max_uploads_per_run,
                 previews=not getattr(args, "no_previews", False), monthly_budget=cfg.monthly_preview_budget)
    state.set_meta("last_sync", dt.datetime.now(dt.timezone.utc).isoformat())
    print(f"sync done in {time.time() - t0:.0f}s: {stats}")
    return 0


def _rescan(cfg, client) -> dict:
    stats = rescan_previews(client, State(cfg.state_db), lambda u: media.photokit_rendition_counted(u, media.PREVIEW_PX),
                            VISUAL_REDACTION_VERSION)
    print(f"{dt.datetime.now().isoformat()} preview rescan: {stats}")
    return stats


def cmd_rescan(_args) -> int:
    cfg = load_config()
    _rescan(cfg, _client(cfg))
    return 0


def _single_instance_lock():
    """Exclusive lock so only one daemon ever runs (a second one exits immediately)."""
    import fcntl

    APP_SUPPORT.mkdir(parents=True, exist_ok=True)
    fh = open(APP_SUPPORT / "daemon.lock", "w")
    try:
        fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("another photos-sync daemon is already running; exiting", file=sys.stderr)
        sys.exit(0)
    fh.write(str(os.getpid()))
    fh.flush()
    return fh


def cmd_daemon(_args) -> int:
    _lock = _single_instance_lock()  # held for the life of the process
    cfg = load_config()
    client = _client(cfg)
    wake = WakeDetector()
    last_sync = 0.0
    rescanned = False
    preview_failures: dict[str, float] = {}
    while True:
        try:
            if wake.woke() or time.time() - last_sync >= cfg.sync_interval_s:
                cmd_sync(argparse.Namespace(dry_run=False, limit=None, skip_vision=False, verbose=False, max_uploads=None, manifest=None, no_previews=False))
                last_sync = time.time()
            if not rescanned:
                # After the first sync (which lets the server drop pre-masking cached previews):
                # one-time per masking version, re-mask previews uploaded before it.
                _rescan(cfg, client)
                rescanned = True
            pending = client.pending()
            serve_previews(client, pending.get("previews", []), lambda u: media.photokit_rendition(u, media.PREVIEW_PX),
                           failed=preview_failures)
            serve_originals(client, media.photokit_original_jpeg, requests=pending.get("requests", []))
        except Exception as e:  # keep running; launchd restarts us if we crash anyway
            print(f"{dt.datetime.now().isoformat()} error: {e}", file=sys.stderr)
        time.sleep(cfg.poll_interval_s)


def cmd_doctor(_args) -> int:
    cfg = load_config()
    ok = True

    def check(name: str, passed: bool, detail: str = "") -> None:
        nonlocal ok
        ok &= passed
        print(f"  [{'ok' if passed else '!!'}] {name}{': ' + detail if detail else ''}")

    print("photos-sync doctor")
    print(f"  python: {sys.executable}")
    print(f"  config: {config_path()} ({'exists' if config_path().exists() else 'missing; run photos-sync init'})")
    try:
        db, photos = _photos(cfg)
        check("Photos library readable (Full Disk Access)", True, f"{db.library_path}, {len(photos)} items")
        albums = {a.title for a in db.album_info}
        check(f"excluded album '{cfg.excluded_album}' exists", cfg.excluded_album in albums,
              "" if cfg.excluded_album in albums else "create it in Photos to keep photos away from Claude")
        persons = set(db.persons)
        if cfg.me_person:
            check(f"me_person '{cfg.me_person}' tagged in Photos", cfg.me_person in persons,
                  "" if cfg.me_person in persons else f"named people: {sorted(p for p in persons if p != '_UNKNOWN_')}")
        else:
            check("me_person configured", False, "set me_person in config.toml after tagging yourself in Photos > People")
        missing = sum(1 for p in photos if p.ismissing)
        print(f"  [i] originals not on this Mac (Optimize Storage): {missing}/{len(photos)} -> full-res requests download via PhotoKit")
    except Exception as e:
        check("Photos library readable (Full Disk Access)", False, f"{type(e).__name__}: {e}")
    status = media.photokit_authorized()
    check("PhotoKit (Photos) permission", status in ("authorized", "limited"), status)
    token = get_token()
    check("device token in Keychain", bool(token))
    if token:
        try:
            from .client import Client

            Client(cfg.server_url, token, retries=0).requests()
            check(f"server reachable + token valid ({cfg.server_url})", True)
        except Exception as e:
            check(f"server reachable + token valid ({cfg.server_url})", False, str(e))
    if Path(cfg.state_db).exists():
        st = State(cfg.state_db)
        print(f"  [i] synced items: {len(st.all())}, last sync: {st.get_meta('last_sync')}")
    from .install import PLIST as plist
    check("LaunchAgent installed", plist.exists(), str(plist))
    return 0 if ok else 1


def cmd_set_token(args) -> int:
    token = args.token or input("Paste device token (pst_...): ").strip()
    if not token.startswith("pst_"):
        sys.exit("That doesn't look like a device token.")
    set_token(token)
    print("Saved to Keychain.")
    return 0


def cmd_reset(_args) -> int:
    State(load_config().state_db).reset()
    print("Local state cleared; the next sync re-sends everything.")
    return 0


def cmd_init(_args) -> int:
    print(f"Config: {write_default_config()}")
    return 0


def cmd_install(args) -> int:
    from .install import install

    install(build_only=args.build_only)
    return 0


def cmd_uninstall(_args) -> int:
    from .install import uninstall

    uninstall()
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="photos-sync", description=__doc__)
    ap.add_argument("--dry-run", action="store_true", help="shorthand for `sync --dry-run`")
    sub = ap.add_subparsers(dest="cmd")
    s = sub.add_parser("sync", help="sync changes to the server")
    for p in (ap, s):
        p.add_argument("--limit", type=int, help="only scan the first N items (no tombstones)")
        p.add_argument("--skip-vision", action="store_true", help="don't run Vision OCR (use Photos' text index only)")
        p.add_argument("--max-uploads", type=int, help="cap preview uploads this run")
        p.add_argument("--no-previews", action="store_true", help="send metadata/text only; upload no previews")
        p.add_argument("--manifest", help="where --dry-run writes the full manifest")
        p.add_argument("-v", "--verbose", action="store_true")
    s.add_argument("--dry-run", action="store_true", help="print exactly what would leave the Mac; send nothing")
    sub.add_parser("doctor", help="check permissions, config, server")
    sub.add_parser("daemon", help="run forever (LaunchAgent entry point)")
    t = sub.add_parser("set-token", help="store the device token in Keychain")
    t.add_argument("token", nargs="?")
    sub.add_parser("reset", help="forget local sync state")
    sub.add_parser("rescan-previews", help="re-mask previews already uploaded (account/card/ID numbers)")
    sub.add_parser("init", help="write a default config file")
    i = sub.add_parser("install", help="build PhotosSync.app + LaunchAgent")
    i.add_argument("--build-only", action="store_true", help="build the app bundle but don't load the LaunchAgent")
    sub.add_parser("uninstall", help="unload and remove the LaunchAgent")
    args = ap.parse_args(argv)
    if args.cmd in (None, "sync"):
        if args.cmd is None and not args.dry_run:
            ap.print_help()
            return 0
        return cmd_sync(args)
    return {
        "doctor": cmd_doctor, "daemon": cmd_daemon, "set-token": cmd_set_token, "reset": cmd_reset,
        "init": cmd_init, "install": cmd_install, "uninstall": cmd_uninstall, "rescan-previews": cmd_rescan,
    }[args.cmd](args)


if __name__ == "__main__":
    sys.exit(main())
