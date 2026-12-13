"""Diff the library against local state and push only changes (or print them in --dry-run)."""
from __future__ import annotations

import collections
import json
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable

from . import extract, media
from .redact import count_redactions, redact
from .state import State, fingerprint


@dataclass
class Plan:
    upserts: list[dict[str, Any]] = field(default_factory=list)
    previews: dict[str, str] = field(default_factory=dict)  # uuid -> local derivative path
    previews_need_photokit: list[str] = field(default_factory=list)
    tombstones: list[str] = field(default_factory=list)
    counts: collections.Counter = field(default_factory=collections.Counter)
    redaction_samples: list[dict[str, str]] = field(default_factory=list)
    # uuid -> fields used to order previews and to record what was uploaded (covers unchanged photos too)
    preview_meta: dict[str, dict[str, Any]] = field(default_factory=dict)


def _plan_preview(plan: Plan, rec: dict[str, Any], path: str | None, px: int) -> None:
    uuid = rec["uuid"]
    plan.preview_meta[uuid] = {
        "hexdigest": rec["hexdigest"],
        "favorite": rec["favorite"],
        "score": (rec.get("scores") or {}).get("overall") or 0,
        "taken_at": rec["taken_at"],
    }
    if path and (px >= media.PREVIEW_PX or rec["kind"] == "video"):
        plan.previews[uuid] = path  # local derivative (or video poster frame)
    else:
        plan.previews_need_photokit.append(uuid)
        if path:
            plan.previews[uuid] = path  # fallback if PhotoKit is unavailable


def enrich(p: Any, rec: dict[str, Any], *, vision: bool, counts: collections.Counter) -> tuple[dict[str, Any], str | None, int]:
    """Adds dhash + redacted OCR text. Returns (record, preview source path, preview source px)."""
    path, px = media.best_local_image(p)
    if path:
        rec["dhash"] = media.dhash_file(path)
    if rec["sensitive"]:
        counts["sensitive_metadata_only"] += 1
        return rec, None, 0
    if extract.wants_ocr(p):
        text, source = None, None
        if vision and path and not rec["kind"] == "video":
            text = media.vision_ocr(path)
            source = "vision" if text else None
        if not text:
            text = extract.photos_text_tokens(p)
            source = "photos" if text else None
        if text:
            red = redact(text)
            n = count_redactions(red)
            counts[f"ocr_{source}"] += 1
            counts["ocr_redactions"] += n
            rec["text"] = {"source": source, "text": red[:20000]}
        else:
            counts["ocr_none"] += 1
    return rec, path, px


def plan_sync(photos: Iterable[Any], state: State, *, excluded_album: str, vision: bool = True,
              limit: int | None = None, progress: Callable[[int], None] | None = None) -> Plan:
    plan = Plan()
    sent = state.all()
    seen: set[str] = set()
    for i, p in enumerate(photos):
        if limit is not None and i >= limit:
            # Unvisited photos are neither upserted nor tombstoned.
            seen.update(sent.keys())
            break
        if progress and i % 500 == 0:
            progress(i)
        plan.counts["library_items"] += 1
        reason = extract.skip_reason(p, excluded_album)
        if reason:
            plan.counts[f"skipped_{reason}"] += 1
            continue
        seen.add(p.uuid)
        rec = extract.build_record(p)
        prev = sent.get(p.uuid)
        hexdigest = rec["hexdigest"]
        if prev and prev[1] == hexdigest and prev[0] == fingerprint({**rec, "dhash": None}):
            plan.counts["unchanged"] += 1
            if not rec["sensitive"] and prev[2] != hexdigest:
                # Metadata already on the server but the preview was deferred (monthly budget): retry it.
                path, px = media.best_local_image(p)
                _plan_preview(plan, rec, path, px)
                plan.counts["previews_backfill"] += 1
            continue
        meta_fp = fingerprint({**rec, "dhash": None})
        rec, path, px = enrich(p, rec, vision=vision, counts=plan.counts)
        rec["_fp"] = meta_fp
        plan.upserts.append(rec)
        plan.counts["location_gps" if rec["lat"] is not None else "location_none"] += 1
        plan.counts[f"kind_{rec['kind']}"] += 1
        if rec["text"] and len(plan.redaction_samples) < 3 and "[REDACTED-" in rec["text"]["text"]:
            plan.redaction_samples.append({"uuid": rec["uuid"], "text": rec["text"]["text"][:400]})
        if not rec["sensitive"] and (not prev or prev[2] != hexdigest):
            _plan_preview(plan, rec, path, px)
    plan.tombstones = sorted(set(sent) - seen)
    plan.counts["upserts"] = len(plan.upserts)
    plan.counts["tombstones"] = len(plan.tombstones)
    plan.counts["previews"] = len(plan.previews) + len([u for u in plan.previews_need_photokit if u not in plan.previews])
    plan.counts["previews_needing_photokit_rendition"] = len(plan.previews_need_photokit)
    return plan


def public_record(rec: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in rec.items() if not k.startswith("_")}


def dry_run_report(plan: Plan, manifest_path: Path, sample_previews: int = 50) -> str:
    sizes = []
    for uuid, path in list(plan.previews.items())[:sample_previews]:
        try:
            sizes.append(len(media.make_preview(path)))
        except Exception:
            pass
    avg = int(sum(sizes) / len(sizes)) if sizes else 0
    manifest = {
        "summary": dict(plan.counts),
        "upserts": [public_record(r) for r in plan.upserts],
        "previews": [{"uuid": u, "source": "local derivative" if u in plan.previews and u not in plan.previews_need_photokit else "PhotoKit 512px rendition"} for u in sorted(set(plan.previews) | set(plan.previews_need_photokit))],
        "tombstones": plan.tombstones,
    }
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(manifest, indent=1, default=str))
    c = plan.counts
    lines = [
        "photos-sync --dry-run: nothing was sent. This is exactly what WOULD leave the Mac:",
        "",
        f"  library items scanned        {c['library_items']}",
        f"  skipped (never sent)         hidden={c['skipped_hidden']} recently_deleted={c['skipped_recently_deleted']} shared_album={c['skipped_shared_album']} 'Not for Claude'={c['skipped_not_for_claude_album']}",
        f"  unchanged since last sync    {c['unchanged']}",
        f"  metadata records (upserts)   {c['upserts']}   photos={c['kind_photo']} videos={c['kind_video']} screenshots={c['kind_screenshot']} selfies={c['kind_selfie']} live={c['kind_live']} burst={c['kind_burst']}",
        f"  location                     gps={c['location_gps']} none={c['location_none']} (server infers Sony/no-GPS from iPhone within 3 h)",
        f"  sensitive (ID/passport/card) {c['sensitive_metadata_only']}  -> metadata only, no OCR, no preview",
        f"  OCR text (redacted)          vision={c['ocr_vision']} photos-index={c['ocr_photos']} none={c['ocr_none']}  redactions applied={c['ocr_redactions']}",
        f"  512px previews (EXIF-free)   {c['previews']}  ({c['previews_needing_photokit_rendition']} need a PhotoKit rendition because the local derivative is < 512px)",
        f"  avg preview size (sample)    {avg/1024:.1f} KB  -> est. total {avg * c['previews'] / 1e9:.2f} GB",
        f"  tombstones (delete on server) {c['tombstones']}",
        "",
        f"  full manifest (every record and field): {manifest_path}",
    ]
    if plan.upserts:
        lines += ["", "  sample record:", "  " + json.dumps(public_record(plan.upserts[0]), default=str)[:1500]]
    for s in plan.redaction_samples:
        lines += ["", f"  redacted OCR sample ({s['uuid']}):", "  " + s["text"].replace("\n", " | ")]
    return "\n".join(lines)


def preview_order(plan: Plan) -> list[str]:
    """Best photos first (favorites, then higher aesthetic score, then newest), so a capped backfill
    (e.g. Blob plan write limits) covers the most useful photos first."""
    uuids = list(dict.fromkeys(plan.previews_need_photokit + list(plan.previews)))

    def key(u: str):
        m = plan.preview_meta.get(u, {})
        return (0 if m.get("favorite") else 1, -round(m.get("score") or 0, 1), _neg_time(m.get("taken_at")))

    return sorted(uuids, key=key)


def _neg_time(iso: str | None) -> float:
    import datetime as _dt
    try:
        return -_dt.datetime.fromisoformat(iso).timestamp() if iso else 0.0
    except ValueError:
        return 0.0


def push(plan: Plan, client, state: State, *, me_person: str | None, batch_size: int = 200,
         max_uploads: int = 0, photokit: bool = True, previews: bool = True, monthly_budget: int = 0,
         month: str | None = None, log: Callable[[str], None] = print) -> dict[str, Any]:
    month = month or time.strftime("%Y-%m")
    used_key = f"preview_uploads:{month}"
    used = int(state.get_meta(used_key) or 0)
    if monthly_budget:
        left = max(0, monthly_budget - used)
        max_uploads = min(max_uploads, left) if max_uploads else left
        if left == 0:
            previews = False
    run_id = client.start_run(me_person, dict(plan.counts))
    stats = collections.Counter()
    try:
        if plan.tombstones:
            for i in range(0, len(plan.tombstones), 1000):
                chunk = plan.tombstones[i : i + 1000]
                client.batch(run_id, [], chunk)
                state.forget(chunk)
                stats["tombstones"] += len(chunk)
            state.commit()
        for i in range(0, len(plan.upserts), batch_size):
            chunk = plan.upserts[i : i + batch_size]
            client.batch(run_id, [public_record(r) for r in chunk], [])
            for r in chunk:
                state.mark_sent(r["uuid"], r["_fp"], r["hexdigest"])
            state.commit()
            stats["upserts"] += len(chunk)
        uploads = 0
        for uuid in (preview_order(plan) if previews else []):
            if (max_uploads or monthly_budget) and uploads >= max_uploads:
                stats["previews_deferred"] += 1
                continue
            jpeg = None
            if uuid in plan.previews_need_photokit and photokit:
                try:
                    jpeg = media.photokit_rendition(uuid, media.PREVIEW_PX)
                except Exception:
                    jpeg = None
            if jpeg is None and uuid in plan.previews:
                jpeg = media.make_preview(plan.previews[uuid])
            if jpeg is None:
                stats["previews_failed"] += 1
                continue
            client.preview(uuid, jpeg, run_id)
            state.mark_preview(uuid, plan.preview_meta[uuid]["hexdigest"])
            uploads += 1
            state.set_meta(used_key, str(used + uploads))
        state.commit()
        stats["previews"] = uploads
        client.finish_run(run_id, "ok", dict(stats))
    except Exception as e:
        state.commit()
        client.finish_run(run_id, f"error: {e}"[:200], dict(stats))
        raise
    return dict(stats)


PREVIEW_RETRY_S = 3600


def serve_previews(client, uuids: list[str], render: Callable[[str], bytes | None], log: Callable[[str], None] = print,
                   failed: dict[str, float] | None = None, now: Callable[[], float] = time.time) -> int:
    """On-demand previews Claude asked to see. Stored in the server's Postgres cache (no Blob write).

    `failed` (uuid -> last failure time) is kept by the daemon so a photo the Mac can't render (offline iCloud
    original, deleted asset) is retried hourly instead of every poll."""
    done = 0
    for uuid in uuids:
        if failed is not None and now() - failed.get(uuid, -PREVIEW_RETRY_S) < PREVIEW_RETRY_S:
            continue
        try:
            jpeg = render(uuid)
            if jpeg:
                client.preview(uuid, jpeg, None, cache=True)
                done += 1
                if failed is not None:
                    failed.pop(uuid, None)
                continue
            log(f"preview {uuid}: could not render")
        except Exception as e:
            log(f"preview {uuid} failed: {e}")
        if failed is not None:
            failed[uuid] = now()
    return done


def serve_originals(client, export: Callable[[str, bool], bytes | None], log: Callable[[str], None] = print,
                    requests: list[dict[str, Any]] | None = None) -> int:
    done = 0
    for r in (requests if requests is not None else client.requests()):
        try:
            jpeg = export(r["uuid"], bool(r.get("strip_location", True)))
            if not jpeg:
                client.complete_original(r["id"], False, error="export failed (asset not found or iCloud download failed)")
                continue
            client.upload_original(r["id"], jpeg)
            client.complete_original(r["id"], True, len(jpeg))
            done += 1
        except Exception as e:
            log(f"original {r['id']} failed: {e}")
            try:
                client.complete_original(r["id"], False, error=str(e)[:400])
            except Exception:
                pass
    return done


class WakeDetector:
    """macOS monotonic time stops during sleep; a jump in wall-clock vs monotonic means we woke up."""

    def __init__(self, wall=time.time, mono=time.monotonic, threshold_s: float = 120):
        self.wall, self.mono, self.threshold = wall, mono, threshold_s
        self._w, self._m = wall(), mono()

    def woke(self) -> bool:
        w, m = self.wall(), self.mono()
        jumped = (w - self._w) - (m - self._m) > self.threshold
        self._w, self._m = w, m
        return jumped


def rescan_previews(client, state: State, render: Callable[[str], tuple[bytes, int] | None],
                    version: int, log: Callable[[str], None] = print) -> dict[str, int]:
    """Re-renders every preview already uploaded with visual masking; replaces only those that had sensitive
    text. Replacements go to the server's Postgres cache (no Blob write) and the old Blob object is removed."""
    key = "preview_redaction_version"
    if state.get_meta(key) == str(version):
        return {"skipped": 1}
    stats = collections.Counter()
    done_key = f"preview_rescan_done:{version}"
    done = set(filter(None, (state.get_meta(done_key) or "").split(",")))
    uuids = [u for u, (_fp, _hx, prev) in state.all().items() if prev and u not in done]
    for i, uuid in enumerate(uuids):
        try:
            out = render(uuid)
            if out is None:
                # Can't verify it's free of sensitive numbers -> remove it; it can be fetched on demand later.
                client.delete_preview(uuid)
                state.mark_preview(uuid, None)
                stats["removed_unverifiable"] += 1
            elif out[1] > 0:
                client.preview(uuid, out[0], None, cache=True, replace=True)
                stats["replaced"] += 1
            else:
                stats["clean"] += 1
        except Exception as e:
            stats["failed"] += 1
            log(f"rescan {uuid} failed: {e}")
        done.add(uuid)
        if i % 100 == 99:
            state.set_meta(done_key, ",".join(done))
    state.set_meta(key, str(version))
    return dict(stats)
