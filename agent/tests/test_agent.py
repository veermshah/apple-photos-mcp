from __future__ import annotations

import datetime as dt
import io
import json
import urllib.error
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from PIL import Image

from photos_sync import extract, media
from photos_sync.client import ApiError, Client
from photos_sync.config import BUNDLE_ID
from photos_sync.install import info_plist, launch_agent_plist
from photos_sync.redact import redact
from photos_sync.state import State
from photos_sync.sync import WakeDetector, dry_run_report, plan_sync, push, serve_originals


# ---------- fakes ----------

@dataclass
class FakePhoto:
    uuid: str
    date: dt.datetime = dt.datetime(2025, 6, 1, 10, 0, tzinfo=dt.timezone(dt.timedelta(hours=-5)))
    tzoffset: int = -18000
    date_added: dt.datetime | None = None
    location: tuple = (None, None)
    place: Any = None
    labels: list = field(default_factory=list)
    search_info: Any = None
    persons: list = field(default_factory=list)
    albums: list = field(default_factory=list)
    favorite: bool = False
    title: str | None = None
    description: str | None = None
    keywords: list = field(default_factory=list)
    ismovie: bool = False
    screenshot: bool = False
    selfie: bool = False
    live_photo: bool = False
    burst: bool = False
    score: Any = None
    exif_info: Any = None
    ismissing: bool = True
    width: int = 4000
    height: int = 3000
    face_info: list = field(default_factory=list)
    hidden: bool = False
    intrash: bool = False
    shared: bool = False
    hexdigest: str = "h1"
    path_derivatives: list = field(default_factory=list)


def si(**kw):
    base = dict(detected_text=None, document_types=[], id_document_types=[], activities=[], venues=[])
    base.update(kw)
    return SimpleNamespace(**base)


@pytest.fixture
def deriv(tmp_path: Path):
    def make(name="d.jpg", size=(1024, 768), color=(200, 30, 30)):
        p = tmp_path / name
        im = Image.new("RGB", size, color)
        exif = Image.Exif()
        exif[0x8825] = {2: (30, 15, 0)}  # GPS IFD
        im.save(p, "JPEG", exif=exif)
        return str(p)
    return make


# ---------- redaction ----------

def test_redact_matches_server_rules():
    out = redact("VISA 4111 1111 1111 1111\nTOTAL $42.17\n06/01/2025\nSSN 123-45-6789\nPassport No: X1234567\nacct 9876543210")
    assert "[REDACTED-CARD]" in out and "4111" not in out
    assert "$42.17" in out and "06/01/2025" in out
    assert "[REDACTED-SSN]" in out and "[REDACTED-ID]" in out and "9876543210" not in out
    assert redact("Table 12, 3 guests, room 512") == "Table 12, 3 guests, room 512"
    assert "Z08785894" not in redact("Brokerage: Z08785894 Routing Number")
    assert "[REDACTED-ACCOUNT]" in redact("Account number: 12345-678")
    assert "123456" not in redact("order 123456 shipped")
    assert redact("Paid $1,234.56 on 2025-06-01 at 10:30") == "Paid $1,234.56 on 2025-06-01 at 10:30"
    assert "8841" not in redact("Account number:\n8841 2290")
    assert redact("confirmation ABC123") == "confirmation ABC123"


# ---------- extraction ----------

def test_skip_reasons():
    assert extract.skip_reason(FakePhoto("a", hidden=True), "Not for Claude") == "hidden"
    assert extract.skip_reason(FakePhoto("a", intrash=True), "Not for Claude") == "recently_deleted"
    assert extract.skip_reason(FakePhoto("a", shared=True), "Not for Claude") == "shared_album"
    assert extract.skip_reason(FakePhoto("a", albums=["Not for Claude"]), "Not for Claude") == "not_for_claude_album"
    assert extract.skip_reason(FakePhoto("a"), "Not for Claude") is None


def test_record_fields_kinds_faces_place():
    place = SimpleNamespace(name="Zilker Park, Austin", country_code="US",
                            names=SimpleNamespace(city=["Austin"], state_province=["Texas"], country=["United States"], area_of_interest=["Zilker Park"]))
    p = FakePhoto("u1", location=(30.2669, -97.7729), place=place, labels=["Park"], persons=["Alex Rivera", "_UNKNOWN_"],
                  selfie=True, live_photo=True, score=SimpleNamespace(overall=0.8, curation=0.5),
                  exif_info=SimpleNamespace(camera_model="iPhone 15 Pro ", camera_make="Apple", duration=None),
                  face_info=[SimpleNamespace(name="Alex Rivera", center=(2000, 1000), size_pixels=400)])
    r = extract.build_record(p)
    assert r["kind"] == "selfie" and r["kinds"] == ["selfie", "live"]
    assert r["persons"] == ["Alex Rivera"]
    assert r["tz_offset_min"] == -300
    assert r["taken_at"].endswith("-05:00")
    assert r["place"] == {"name": "Zilker Park", "city": "Austin", "state": "Texas", "country": "United States", "country_code": "US", "address": None}
    assert r["faces"] == [{"name": "Alex Rivera", "cx": 0.5, "cy": 0.3333, "s": 0.1}]
    assert r["scores"] == {"overall": 0.8, "curation": 0.5}
    assert r["camera"] == "iPhone 15 Pro" and r["cloud_only"] is True


def test_sony_without_gps_has_no_place():
    r = extract.build_record(FakePhoto("s", exif_info=SimpleNamespace(camera_model="ILCE-6400", camera_make="SONY", duration=None)))
    assert r["lat"] is None and r["place"] is None and r["camera"] == "ILCE-6400"


def test_sensitive_and_document_detection():
    assert extract.is_sensitive(FakePhoto("p", labels=["Passport"]))
    assert extract.is_sensitive(FakePhoto("p", labels=["Driver’s License"]))
    assert extract.is_sensitive(FakePhoto("p", search_info=si(id_document_types=["Passport"])))
    assert not extract.is_sensitive(FakePhoto("p", labels=["Beach"]))
    assert extract.is_document(FakePhoto("r", search_info=si(document_types=["Receipts"])))
    assert not extract.is_document(FakePhoto("r", search_info=si(document_types=["Illustrations"])))
    assert extract.wants_ocr(FakePhoto("s", screenshot=True))
    assert not extract.wants_ocr(FakePhoto("b", labels=["Beach"]))


# ---------- media ----------

def test_preview_is_512_and_has_no_exif(deriv):
    jpeg = media.make_preview(deriv())
    im = Image.open(io.BytesIO(jpeg))
    assert max(im.size) == 512
    assert not im.getexif()


def test_best_local_image_and_dhash(deriv):
    small, big = deriv("s.jpg", (300, 200)), deriv("b.jpg", (2048, 1536))
    path, px = media.best_local_image(FakePhoto("x", path_derivatives=[small, big, "/nope.jpg"]))
    assert path == big and px == 2048
    h = media.dhash_file(big)
    assert h is not None and len(h) == 16


# ---------- planning / diffing ----------

def test_plan_dry_run_counts_skips_sensitive_and_tombstones(deriv, tmp_path):
    state = State(":memory:")
    state.mark_sent("gone", "fp", "h")  # deleted since last sync
    state.mark_sent("now-hidden", "fp", "h")
    photos = [
        FakePhoto("ok-1", location=(30.0, -97.0), path_derivatives=[deriv("a.jpg")]),
        FakePhoto("small-1", path_derivatives=[deriv("b.jpg", (360, 270))]),
        FakePhoto("now-hidden", hidden=True),
        FakePhoto("pp", labels=["Passport"], search_info=si(detected_text=["PASSPORT", "123456789"]), path_derivatives=[deriv("c.jpg")]),
        FakePhoto("rcpt", labels=["Receipt"], search_info=si(detected_text=["TOTAL", "42.17", "4111111111111111"])),
        FakePhoto("nfc", albums=["Not for Claude"]),
    ]
    plan = plan_sync(photos, state, excluded_album="Not for Claude", vision=False)
    by = {r["uuid"]: r for r in plan.upserts}
    assert set(by) == {"ok-1", "small-1", "pp", "rcpt"}
    assert by["pp"]["sensitive"] and by["pp"]["text"] is None and by["pp"]["faces"] == []
    assert "pp" not in plan.previews and "pp" not in plan.previews_need_photokit
    assert by["rcpt"]["text"]["source"] == "photos"
    assert "4111111111111111" not in by["rcpt"]["text"]["text"]
    assert "small-1" in plan.previews_need_photokit and "ok-1" in plan.previews
    assert plan.tombstones == ["gone", "now-hidden"]
    assert plan.counts["skipped_not_for_claude_album"] == 1
    report = dry_run_report(plan, tmp_path / "m.json")
    assert "nothing was sent" in report
    manifest = json.loads((tmp_path / "m.json").read_text())
    assert len(manifest["upserts"]) == 4 and "_fp" not in manifest["upserts"][0]


def test_second_run_sends_only_changes(deriv):
    state = State(":memory:")
    photos = [FakePhoto("a", path_derivatives=[deriv("a.jpg")]), FakePhoto("b", path_derivatives=[deriv("b.jpg")])]
    plan = plan_sync(photos, state, excluded_album="X", vision=False)
    client = FakeClient()
    push(plan, client, state, me_person="Alex Rivera", photokit=False)
    assert [len(b[1]) for b in client.batches] == [2]
    assert set(client.previews) == {"a", "b"}
    photos[1].favorite = True
    plan2 = plan_sync(photos, state, excluded_album="X", vision=False)
    assert [r["uuid"] for r in plan2.upserts] == ["b"]
    assert plan2.previews == {}  # same hexdigest -> no new preview
    photos[1].hexdigest = "h2"  # edited
    plan3 = plan_sync(photos, state, excluded_album="X", vision=False)
    assert list(plan3.previews) == ["b"]


def test_limit_never_tombstones():
    state = State(":memory:")
    state.mark_sent("old", "fp", "h")
    plan = plan_sync([FakePhoto("a"), FakePhoto("b")], state, excluded_album="X", vision=False, limit=1)
    assert plan.tombstones == []


def test_max_uploads_defers_previews(deriv):
    state = State(":memory:")
    photos = [FakePhoto(f"p{i}", path_derivatives=[deriv(f"{i}.jpg")]) for i in range(3)]
    client = FakeClient()
    stats = push(plan_sync(photos, state, excluded_album="X", vision=False), client, state, me_person=None, max_uploads=2, photokit=False)
    assert stats["previews"] == 2 and stats["previews_deferred"] == 1


# ---------- client / originals ----------

class FakeClient:
    def __init__(self):
        self.batches, self.previews, self.runs, self.completed, self.uploaded = [], {}, [], [], []
        self.pending = []

    def start_run(self, me, stats):
        self.runs.append(("start", me))
        return "run1"

    def finish_run(self, run_id, status, stats):
        self.runs.append(("finish", status))

    def batch(self, run_id, upserts, tombstones):
        self.batches.append((run_id, upserts, tombstones))

    def preview(self, uuid, jpeg, run_id, cache=False, replace=False):
        if replace:
            self.replaced = getattr(self, "replaced", []) + [uuid]
        self.previews[uuid] = jpeg
        if cache:
            self.cached = getattr(self, "cached", []) + [uuid]

    def delete_preview(self, uuid):
        self.deleted = getattr(self, "deleted", []) + [uuid]

    def requests(self):
        return self.pending

    def upload_original(self, rid, jpeg):
        self.uploaded.append(rid)

    def complete_original(self, rid, ok, bytes_=0, error=None):
        self.completed.append((rid, ok, error))


def test_serve_originals_uploads_and_reports_failures():
    c = FakeClient()
    c.pending = [{"id": "r1", "uuid": "u1", "strip_location": True}, {"id": "r2", "uuid": "missing", "strip_location": True}]
    n = serve_originals(c, lambda uuid, strip: b"jpeg" if uuid == "u1" else None, log=lambda _m: None)
    assert n == 1 and c.uploaded == ["r1"]
    assert c.completed[0] == ("r1", True, None) and c.completed[1][1] is False


class FakeResp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_client_retries_5xx_but_not_4xx():
    calls = []

    def opener(req, timeout):
        calls.append((req.get_method(), req.full_url, dict(req.header_items())))
        if len(calls) < 3:
            raise urllib.error.HTTPError(req.full_url, 503, "busy", {}, io.BytesIO(b"busy"))
        return FakeResp(b'{"requests": []}')

    c = Client("https://photos.test/", "pst_abc", opener=opener, sleep=lambda s: None)
    assert c.requests() == []
    assert len(calls) == 3 and calls[0][2]["Authorization"] == "Bearer pst_abc"

    def bad(req, timeout):
        raise urllib.error.HTTPError(req.full_url, 401, "no", {}, io.BytesIO(b"unauthorized"))

    with pytest.raises(ApiError):
        Client("https://photos.test", "pst_abc", opener=bad, sleep=lambda s: None).requests()


def test_direct_blob_upload_does_not_send_device_token():
    seen = []

    def opener(req, timeout):
        seen.append((req.full_url, dict(req.header_items())))
        if req.full_url.endswith("/token"):
            return FakeResp(json.dumps({"upload": {"method": "PUT", "url": "https://vercel.com/api/blob/?pathname=originals/r1.jpg", "headers": {"authorization": "Bearer vercel_blob_client_x"}}}).encode())
        return FakeResp(b"{}")

    Client("https://photos.test", "pst_secret", opener=opener).upload_original("r1", b"jpeg")
    blob_headers = seen[1][1]
    assert "pst_secret" not in json.dumps(blob_headers)
    assert blob_headers["Authorization"] == "Bearer vercel_blob_client_x"


# ---------- daemon / install ----------

def test_wake_detection():
    t = {"wall": 1000.0, "mono": 50.0}
    w = WakeDetector(wall=lambda: t["wall"], mono=lambda: t["mono"])
    t["wall"] += 60; t["mono"] += 60
    assert not w.woke()
    t["wall"] += 3600; t["mono"] += 5  # slept an hour
    assert w.woke()


def test_bundle_and_launch_agent_plists():
    info = info_plist()
    assert info["CFBundleIdentifier"] == BUNDLE_ID and info["LSUIElement"]
    assert "NSPhotoLibraryUsageDescription" in info
    la = launch_agent_plist(Path("/Apps/PhotosSync.app"))
    assert la["ProgramArguments"] == ["/Apps/PhotosSync.app/Contents/MacOS/PhotosSync", "daemon"]
    assert la["KeepAlive"] and la["RunAtLoad"]
    assert la["EnvironmentVariables"]["PYTHONUNBUFFERED"] == "1"


def test_preview_order_best_first_and_no_previews(deriv):
    from photos_sync.sync import preview_order
    state = State(":memory:")
    photos = [
        FakePhoto("low", score=SimpleNamespace(overall=0.1), path_derivatives=[deriv("l.jpg")]),
        FakePhoto("fav", favorite=True, score=SimpleNamespace(overall=0.2), path_derivatives=[deriv("f.jpg")]),
        FakePhoto("high", score=SimpleNamespace(overall=0.9), path_derivatives=[deriv("h.jpg")]),
    ]
    plan = plan_sync(photos, state, excluded_album="X", vision=False)
    assert preview_order(plan) == ["fav", "high", "low"]
    client = FakeClient()
    stats = push(plan, client, State(":memory:"), me_person=None, previews=False, photokit=False)
    assert client.previews == {} and stats["upserts"] == 3


def test_monthly_budget_caps_uploads_across_runs(deriv):
    photos = [FakePhoto(f"m{i}", path_derivatives=[deriv(f"m{i}.jpg")]) for i in range(5)]
    state = State(":memory:")
    c = FakeClient()
    s1 = push(plan_sync(photos, state, excluded_album="X", vision=False), c, state, me_person=None,
              photokit=False, monthly_budget=3, month="2026-12")
    assert s1["previews"] == 3 and s1["previews_deferred"] == 2
    s2 = push(plan_sync(photos, state, excluded_album="X", vision=False), c, state, me_person=None,
              photokit=False, monthly_budget=3, month="2026-12")
    assert s2.get("previews", 0) == 0 and len(c.previews) == 3
    s3 = push(plan_sync(photos, state, excluded_album="X", vision=False), c, state, me_person=None,
              photokit=False, monthly_budget=3, month="2027-01")  # new month, budget resets
    assert s3["previews"] == 2 and len(c.previews) == 5


def test_serve_previews_uses_cache_and_skips_failures():
    from photos_sync.sync import serve_previews
    c = FakeClient()
    n = serve_previews(c, ["a", "b", "c"], lambda u: None if u == "b" else b"jpeg", log=lambda _m: None)
    assert n == 2 and c.cached == ["a", "c"]


def test_line_spans_masks_number_after_label():
    from photos_sync.redact import line_spans
    spans = line_spans(["Routing Number", "1110 0061", "Thanks!"])
    assert spans[1] == [(0, 9)] and spans[2] == []


def _text_image(lines, size=(1400, 700)):
    from PIL import ImageDraw, ImageFont
    im = Image.new("RGB", size, "white")
    d = ImageDraw.Draw(im)
    font = ImageFont.load_default(size=56)
    for i, line in enumerate(lines):
        d.text((40, 60 + i * 120), line, fill="black", font=font)
    return im


def test_vision_masks_account_number_but_not_other_text():
    pytest.importorskip("Vision")
    im = _text_image(["Fidelity Brokerage", "Account number: 8841 2290 77", "Balance $1,234.56"])
    masked, n = media.redact_image(im)
    assert n >= 1
    # Re-OCR the masked image: the number is unreadable, everything else still reads.
    import tempfile
    with tempfile.NamedTemporaryFile(suffix=".png") as f:
        masked.save(f.name)
        text = media.vision_ocr(f.name) or ""
    assert "8841" not in text and "2290" not in text
    assert "Fidelity" in text and "1,234.56" in text


def test_vision_leaves_ordinary_photo_alone():
    pytest.importorskip("Vision")
    masked, n = media.redact_image(_text_image(["Happy birthday Alex!", "See you at 7:30"]))
    assert n == 0


def test_rescan_replaces_only_previews_with_sensitive_text():
    from photos_sync.sync import rescan_previews
    state = State(":memory:")
    for u in ("clean", "secret", "never"):
        state.mark_sent(u, "fp", "h")
    state.mark_preview("clean", "h")
    state.mark_preview("secret", "h")
    c = FakeClient()
    state.mark_sent("gone", "fp", "h")
    state.mark_preview("gone", "h")
    render = lambda u: None if u == "gone" else (b"jpg", 2 if u == "secret" else 0)  # noqa: E731
    stats = rescan_previews(c, state, render, version=1, log=lambda _m: None)
    assert stats == {"replaced": 1, "clean": 1, "removed_unverifiable": 1}
    assert c.replaced == ["secret"] and c.deleted == ["gone"]
    assert rescan_previews(c, state, lambda u: (b"jpg", 2), version=1) == {"skipped": 1}


def test_single_instance_lock(tmp_path, monkeypatch):
    import photos_sync.cli as cli
    monkeypatch.setattr(cli, "APP_SUPPORT", tmp_path)
    first = cli._single_instance_lock()
    with pytest.raises(SystemExit):
        cli._single_instance_lock()
    first.close()
    cli._single_instance_lock().close()  # free again once the holder exits


def test_serve_previews_backs_off_unrenderable_photos():
    from photos_sync.sync import PREVIEW_RETRY_S, serve_previews
    calls: list[str] = []
    clock = [1000.0]

    def render(u):
        calls.append(u)
        return None if u == "bad" else b"jpeg"

    c = FakeClient() if "FakeClient" in globals() else type("C", (), {"preview": lambda *a, **k: None})()
    failed: dict[str, float] = {}
    assert serve_previews(c, ["bad", "ok"], render, log=lambda _m: None, failed=failed, now=lambda: clock[0]) == 1
    assert "bad" in failed and "ok" not in failed
    serve_previews(c, ["bad"], render, log=lambda _m: None, failed=failed, now=lambda: clock[0] + 30)
    assert calls.count("bad") == 1  # skipped on the next poll
    clock[0] += PREVIEW_RETRY_S + 1
    serve_previews(c, ["bad"], render, log=lambda _m: None, failed=failed, now=lambda: clock[0])
    assert calls.count("bad") == 2  # retried after the backoff
