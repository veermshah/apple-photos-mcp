"""Previews, perceptual hashes, Vision OCR and PhotoKit exports. All read-only on the library."""
from __future__ import annotations

import io
import os
from typing import Any

from PIL import Image, ImageDraw, ImageOps

from .redact import line_spans

try:  # HEIC derivatives
    import pillow_heif

    pillow_heif.register_heif_opener()
except Exception:  # pragma: no cover
    pass

PREVIEW_PX = 512


def best_local_image(p: Any) -> tuple[str | None, int]:
    """Largest local derivative (works for iCloud-only originals) and its long edge in px."""
    best, best_px = None, 0
    for path in getattr(p, "path_derivatives", None) or []:
        if not path or not os.path.exists(path):
            continue
        try:
            with Image.open(path) as im:
                px = max(im.size)
        except Exception:
            continue
        if px > best_px:
            best, best_px = path, px
    return best, best_px


# ---------------- Visual redaction ----------------
# Account/card/licence/ID numbers visible in an image are covered with black boxes before the image leaves the
# Mac (previews and full-res originals). Vision runs on the highest-resolution copy available, so small text is
# found even though the preview itself is only 512px.

Box = tuple[float, float, float, float]  # normalized, top-left origin: x, y, w, h


def find_sensitive_boxes(im: Image.Image) -> list[Box]:
    try:
        import Vision
        from Foundation import NSData
    except Exception:  # pragma: no cover - not macOS
        return []
    buf = io.BytesIO()
    im.convert("RGB").save(buf, "JPEG", quality=92)
    raw = buf.getvalue()
    handler = Vision.VNImageRequestHandler.alloc().initWithData_options_(NSData.dataWithBytes_length_(raw, len(raw)), None)
    req = Vision.VNRecognizeTextRequest.alloc().init()
    req.setRecognitionLevel_(Vision.VNRequestTextRecognitionLevelAccurate)
    req.setUsesLanguageCorrection_(False)  # keep digits as digits
    ok, _err = handler.performRequests_error_([req], None)
    if not ok:
        return []
    obs_list = []
    for obs in req.results() or []:
        cands = obs.topCandidates_(1)
        if cands:
            bb = obs.boundingBox()
            obs_list.append((-(bb.origin.y + bb.size.height), bb.origin.x, obs, cands[0]))
    obs_list.sort(key=lambda t: (round(t[0], 2), t[1]))  # top-to-bottom, left-to-right
    lines = [c.string() for _, _, _, c in obs_list]
    boxes: list[Box] = []
    for (_, _, obs, cand), spans in zip(obs_list, line_spans(lines)):
        for a, b in spans:
            rect = None
            try:
                r, _e = cand.boundingBoxForRange_error_((a, b - a), None)
                rect = r.boundingBox() if r is not None else None
            except Exception:
                rect = None
            bb = rect or obs.boundingBox()
            boxes.append((bb.origin.x, 1 - bb.origin.y - bb.size.height, bb.size.width, bb.size.height))
    return boxes


def mask_boxes(im: Image.Image, boxes: list[Box]) -> Image.Image:
    W, H = im.size
    draw = ImageDraw.Draw(im)
    for x, y, w, h in boxes:
        pad_x, pad_y = max(2, w * W * 0.04), max(2, h * H * 0.25)
        draw.rectangle([x * W - pad_x, y * H - pad_y, (x + w) * W + pad_x, (y + h) * H + pad_y], fill=(0, 0, 0))
    return im


def redact_image(im: Image.Image) -> tuple[Image.Image, int]:
    im = ImageOps.exif_transpose(im).convert("RGB")
    boxes = find_sensitive_boxes(im)
    if boxes:
        im = mask_boxes(im, boxes)
    return im, len(boxes)


def render_preview(im: Image.Image, px: int = PREVIEW_PX) -> tuple[bytes, int]:
    """Masked, EXIF-free JPEG preview (re-encoding without `exif=` drops all metadata). Returns (jpeg, boxes)."""
    im, n = redact_image(im)
    im.thumbnail((px, px))
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=80, optimize=True)
    return buf.getvalue(), n


def make_preview_counted(path: str, px: int = PREVIEW_PX) -> tuple[bytes, int]:
    with Image.open(path) as im:
        return render_preview(im, px)


def make_preview(path: str, px: int = PREVIEW_PX) -> bytes:
    return make_preview_counted(path, px)[0]


def dhash_image(im: Image.Image) -> str:
    g = im.convert("L").resize((9, 8), Image.Resampling.LANCZOS)
    px = list(g.get_flattened_data()) if hasattr(g, "get_flattened_data") else list(g.getdata())
    bits = 0
    for row in range(8):
        for col in range(8):
            bits = (bits << 1) | (1 if px[row * 9 + col] > px[row * 9 + col + 1] else 0)
    return f"{bits:016x}"


def dhash_file(path: str) -> str | None:
    try:
        with Image.open(path) as im:
            im.draft("L", (64, 64))
            return dhash_image(ImageOps.exif_transpose(im))
    except Exception:
        return None


def vision_ocr(path: str) -> str | None:
    """Apple Vision text recognition on a local image. Returns lines top-to-bottom."""
    try:
        import Vision
        from Foundation import NSURL
    except Exception:
        return None
    handler = Vision.VNImageRequestHandler.alloc().initWithURL_options_(NSURL.fileURLWithPath_(path), None)
    req = Vision.VNRecognizeTextRequest.alloc().init()
    req.setRecognitionLevel_(Vision.VNRequestTextRecognitionLevelAccurate)
    req.setUsesLanguageCorrection_(True)
    ok, _err = handler.performRequests_error_([req], None)
    if not ok:
        return None
    lines = []
    for obs in req.results() or []:
        cands = obs.topCandidates_(1)
        if cands:
            box = obs.boundingBox()
            lines.append((-box.origin.y, box.origin.x, cands[0].string()))
    lines.sort()
    text = "\n".join(t for _, _, t in lines).strip()
    return text or None


# ---------------- PhotoKit (needs Photos permission for the app bundle) ----------------

def _asset(uuid: str):
    import Photos

    res = Photos.PHAsset.fetchAssetsWithLocalIdentifiers_options_([f"{uuid}/L0/001"], None)
    return res.firstObject() if res.count() else None


def photokit_authorized() -> str:
    try:
        import Photos

        status = Photos.PHPhotoLibrary.authorizationStatusForAccessLevel_(Photos.PHAccessLevelReadWrite)
        return {0: "not_determined", 1: "restricted", 2: "denied", 3: "authorized", 4: "limited"}.get(status, str(status))
    except Exception as e:  # pragma: no cover
        return f"unavailable: {e}"


def photokit_rendition(uuid: str, px: int) -> bytes | None:
    """Masked preview from a PhotoKit rendition (downloads a sized copy from iCloud if needed, not the original)."""
    out = photokit_rendition_counted(uuid, px)
    return out[0] if out else None


def photokit_rendition_counted(uuid: str, px: int) -> tuple[bytes, int] | None:
    raw = _photokit_rendition_raw(uuid, max(px * 3, 1536))  # hi-res for Vision, then downscaled
    if raw is None:
        return None
    with Image.open(io.BytesIO(raw)) as im:
        return render_preview(im, px)


def _photokit_rendition_raw(uuid: str, px: int) -> bytes | None:
    """Sized rendition as JPEG bytes (metadata-free)."""
    import Photos
    from AppKit import NSBitmapImageRep, NSJPEGFileType

    asset = _asset(uuid)
    if asset is None:
        return None
    opts = Photos.PHImageRequestOptions.alloc().init()
    opts.setNetworkAccessAllowed_(True)
    opts.setSynchronous_(True)
    opts.setDeliveryMode_(Photos.PHImageRequestOptionsDeliveryModeHighQualityFormat)
    opts.setResizeMode_(Photos.PHImageRequestOptionsResizeModeExact)
    out: list[Any] = []
    Photos.PHImageManager.defaultManager().requestImageForAsset_targetSize_contentMode_options_resultHandler_(
        asset, (px, px), Photos.PHImageContentModeAspectFit, opts, lambda img, info: out.append(img)
    )
    img = out[0] if out else None
    if img is None:
        return None
    rep = NSBitmapImageRep.imageRepWithData_(img.TIFFRepresentation())
    data = rep.representationUsingType_properties_(NSJPEGFileType, {"NSImageCompressionFactor": 0.85})
    return bytes(data)


def photokit_original_jpeg(uuid: str, strip_location: bool = True) -> bytes | None:
    """Full-resolution current version via PhotoKit (isNetworkAccessAllowed), re-encoded as JPEG.
    GPS (and, when strip_location, all EXIF) is removed."""
    import Photos
    import Quartz

    asset = _asset(uuid)
    if asset is None:
        return None
    opts = Photos.PHImageRequestOptions.alloc().init()
    opts.setNetworkAccessAllowed_(True)
    opts.setSynchronous_(True)
    opts.setVersion_(Photos.PHImageRequestOptionsVersionCurrent)
    opts.setDeliveryMode_(Photos.PHImageRequestOptionsDeliveryModeHighQualityFormat)
    out: list[Any] = []
    Photos.PHImageManager.defaultManager().requestImageDataAndOrientationForAsset_options_resultHandler_(
        asset, opts, lambda data, uti, orientation, info: out.append(data)
    )
    data = out[0] if out else None
    if data is None:
        return None
    src = Quartz.CGImageSourceCreateWithData(data, None)
    dest_data = Quartz.CFDataCreateMutable(None, 0)
    dest = Quartz.CGImageDestinationCreateWithData(dest_data, "public.jpeg", 1, None)
    props: dict[Any, Any] = {
        Quartz.kCGImageDestinationLossyCompressionQuality: 0.92,
        Quartz.kCGImagePropertyGPSDictionary: None,
    }
    if strip_location:
        props[Quartz.kCGImagePropertyExifDictionary] = None
        props[Quartz.kCGImagePropertyTIFFDictionary] = None
    Quartz.CGImageDestinationAddImageFromSource(dest, src, 0, props)
    if not Quartz.CGImageDestinationFinalize(dest):
        return None
    jpeg = bytes(dest_data)
    # Mask visible account/card/ID numbers; re-encoding also drops any remaining metadata.
    with Image.open(io.BytesIO(jpeg)) as im:
        masked, n = redact_image(im)
        if n or strip_location:
            buf = io.BytesIO()
            masked.save(buf, "JPEG", quality=92)
            jpeg = buf.getvalue()
    return jpeg
