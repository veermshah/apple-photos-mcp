"""Turns osxphotos PhotoInfo objects into the JSON records sent to the server. Read-only."""
from __future__ import annotations

import datetime as dt
from dataclasses import dataclass
from typing import Any

SENSITIVE_LABELS = {"Passport", "Driver’s License", "Driver's License", "ID Card", "Identity Document", "Credit Card"}
DOC_LABELS = {"Receipt", "Document", "Handwriting", "Text", "Menu", "Poster", "Screenshot", "Whiteboard"}
DOC_TYPES = {"Documents", "Receipts", "Handwriting"}
# search_info keys worth sending (streets and the "home" flag are deliberately left out).
SEARCH_INFO_KEYS = (
    "activities", "venues", "venue_types", "events", "event_types", "event_performers", "holidays", "season",
    "pets", "landmarks", "human_actions", "document_types", "media_types", "photographic_style",
    "areas_of_interest", "neighborhoods", "bodies_of_water", "times_of_day",
)
SCORE_KEYS = (
    "overall", "curation", "promotion", "highlight_visibility", "failure", "harmonious_color", "immersiveness",
    "interesting_subject", "intrusive_object_presence", "lively_color", "low_light", "noise", "pleasant_camera_tilt",
    "pleasant_composition", "pleasant_lighting", "pleasant_perspective", "sharply_focused_subject",
    "well_chosen_subject", "well_framed_subject", "well_timed_shot",
)


@dataclass
class Skip:
    reason: str


def skip_reason(p: Any, excluded_album: str) -> str | None:
    """Photos that must never leave the Mac (a tombstone is sent if they were synced before)."""
    if getattr(p, "intrash", False):
        return "recently_deleted"
    if getattr(p, "hidden", False):
        return "hidden"
    if getattr(p, "shared", False):
        return "shared_album"
    if excluded_album and excluded_album in (getattr(p, "albums", None) or []):
        return "not_for_claude_album"
    return None


def _search_info(p: Any) -> dict[str, Any]:
    si = getattr(p, "search_info", None)
    if not si:
        return {}
    out: dict[str, Any] = {}
    for k in SEARCH_INFO_KEYS:
        try:
            v = getattr(si, k)
        except Exception:
            continue
        if v:
            out[k] = v
    return out


def is_sensitive(p: Any) -> bool:
    labels = set(getattr(p, "labels", None) or [])
    if labels & SENSITIVE_LABELS:
        return True
    si = getattr(p, "search_info", None)
    try:
        return bool(si and si.id_document_types)
    except Exception:
        return False


def is_document(p: Any) -> bool:
    labels = set(getattr(p, "labels", None) or [])
    si = getattr(p, "search_info", None)
    try:
        doc_types = set(si.document_types or []) if si else set()
    except Exception:
        doc_types = set()
    return bool(doc_types & DOC_TYPES) or bool(labels & {"Receipt", "Document", "Handwriting"})


def wants_ocr(p: Any) -> bool:
    """OCR only for photos that look like documents, receipts or screenshots."""
    labels = set(getattr(p, "labels", None) or [])
    return is_document(p) or bool(getattr(p, "screenshot", False)) or bool(labels & DOC_LABELS)


def photos_text_tokens(p: Any) -> str | None:
    si = getattr(p, "search_info", None)
    try:
        toks = si.detected_text if si else None
    except Exception:
        toks = None
    return " ".join(toks) if toks else None


def kinds_of(p: Any) -> tuple[str, list[str]]:
    kinds = []
    if getattr(p, "ismovie", False):
        kinds.append("video")
    if getattr(p, "screenshot", False):
        kinds.append("screenshot")
    if getattr(p, "selfie", False):
        kinds.append("selfie")
    if getattr(p, "live_photo", False):
        kinds.append("live")
    if getattr(p, "burst", False):
        kinds.append("burst")
    primary = kinds[0] if kinds else "photo"
    return primary, kinds


def _place(p: Any) -> dict[str, Any] | None:
    pl = getattr(p, "place", None)
    if not pl:
        return None
    first = lambda xs: (xs[0] if xs else None)  # noqa: E731
    try:
        names = pl.names
        city, state, country = first(names.city), first(names.state_province), first(names.country)
        aoi = first(names.area_of_interest)
    except Exception:
        city = state = country = aoi = None
    return {
        "name": aoi or (pl.name.split(",")[0] if getattr(pl, "name", None) else None),
        "city": city,
        "state": state,
        "country": country,
        "country_code": getattr(pl, "country_code", None),
        "address": None,  # street address deliberately not sent
    }


def _faces(p: Any) -> list[dict[str, Any]]:
    w, h = getattr(p, "width", 0) or 0, getattr(p, "height", 0) or 0
    out = []
    if not w or not h:
        return out
    for f in getattr(p, "face_info", None) or []:
        try:
            x, y = f.center
            if not f.size_pixels:
                continue  # degenerate face record (no box)
            name = f.name if f.name and f.name != "_UNKNOWN_" else None
            out.append({
                "name": name,
                "cx": round(min(max(x / w, 0), 1), 4),
                "cy": round(min(max(y / h, 0), 1), 4),
                "s": round(min(max((f.size_pixels or 0) / w, 0), 1), 4),
            })
        except Exception:
            continue
    return out


def _scores(p: Any) -> dict[str, float] | None:
    s = getattr(p, "score", None)
    if not s:
        return None
    out = {}
    for k in SCORE_KEYS:
        v = getattr(s, k, None)
        if isinstance(v, (int, float)):
            out[k] = round(float(v), 4)
    return out or None


def _iso(d: dt.datetime | None) -> str | None:
    if d is None:
        return None
    if d.tzinfo is None:
        d = d.replace(tzinfo=dt.timezone.utc)
    return d.isoformat()


def build_record(p: Any) -> dict[str, Any]:
    """Metadata record (no text, no dhash; those are added by the pipeline)."""
    lat, lon = (getattr(p, "location", None) or (None, None))[:2]
    exif = getattr(p, "exif_info", None)
    kind, kinds = kinds_of(p)
    sensitive = is_sensitive(p)
    tz = getattr(p, "tzoffset", None)
    persons = [x for x in (getattr(p, "persons", None) or []) if x and x != "_UNKNOWN_"]
    return {
        "uuid": p.uuid,
        "hexdigest": getattr(p, "hexdigest", None) or p.uuid,
        "taken_at": _iso(p.date),
        "tz_offset_min": int(tz / 60) if isinstance(tz, (int, float)) else None,
        "added_at": _iso(getattr(p, "date_added", None)),
        "lat": round(lat, 6) if lat is not None else None,
        "lon": round(lon, 6) if lon is not None else None,
        "place": _place(p) if lat is not None else None,
        "labels": list(getattr(p, "labels", None) or []),
        "search_info": _search_info(p) or None,
        "persons": persons,
        "albums": list(getattr(p, "albums", None) or []),
        "favorite": bool(getattr(p, "favorite", False)),
        "title": getattr(p, "title", None),
        "description": getattr(p, "description", None),
        "keywords": list(getattr(p, "keywords", None) or []),
        "kind": kind,
        "kinds": kinds,
        "is_document": is_document(p),
        "scores": _scores(p),
        "camera": (getattr(exif, "camera_model", None) or "").strip() or None if exif else None,
        "camera_make": (getattr(exif, "camera_make", None) or "").strip() or None if exif else None,
        "cloud_only": bool(getattr(p, "ismissing", False)),
        "width": getattr(p, "width", None),
        "height": getattr(p, "height", None),
        "duration_sec": round(float(exif.duration), 2) if exif and getattr(exif, "duration", None) else None,
        "faces": [] if sensitive else _faces(p),
        "dhash": None,
        "sensitive": sensitive,
        "text": None,
    }
