"""Outbound-only HTTPS client for the photos-mcp ingest API."""
from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from typing import Any, Callable

# Bumped when preview masking changes; tells the server to drop cached previews made before it.
VISUAL_REDACTION_VERSION = 2

Opener = Callable[[urllib.request.Request, float], Any]


def _default_open(req: urllib.request.Request, timeout: float):
    return urllib.request.urlopen(req, timeout=timeout)


class ApiError(Exception):
    def __init__(self, status: int, body: str):
        super().__init__(f"HTTP {status}: {body[:300]}")
        self.status = status


class Client:
    def __init__(self, base_url: str, token: str, opener: Opener = _default_open, retries: int = 4, sleep=time.sleep):
        self.base = base_url.rstrip("/")
        self.token = token
        self.opener = opener
        self.retries = retries
        self.sleep = sleep

    def _request(self, method: str, url: str, body: bytes | None, headers: dict[str, str], auth: bool = True) -> bytes:
        if auth:
            headers = {**headers, "authorization": f"Bearer {self.token}"}
        headers.setdefault("user-agent", "photos-sync/0.1")
        last: Exception | None = None
        for attempt in range(self.retries + 1):
            req = urllib.request.Request(url, data=body, method=method, headers=headers)
            try:
                with self.opener(req, 60) as res:
                    return res.read()
            except urllib.error.HTTPError as e:
                text = e.read().decode(errors="replace")
                if e.code < 500 and e.code != 429:
                    raise ApiError(e.code, text) from None
                last = ApiError(e.code, text)
            except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
                last = e
            if attempt < self.retries:
                self.sleep(min(30, 2**attempt))
        assert last is not None
        raise last

    def _json(self, method: str, path: str, payload: Any | None = None) -> Any:
        body = json.dumps(payload).encode() if payload is not None else None
        raw = self._request(method, self.base + path, body, {"content-type": "application/json"} if body else {})
        return json.loads(raw or b"{}")

    def start_run(self, me_person: str | None, stats: dict[str, Any]) -> str:
        return self._json("POST", "/api/ingest/runs", {
            "action": "start", "me_person": me_person, "stats": stats,
            "visual_redaction": VISUAL_REDACTION_VERSION,
        })["run_id"]

    def finish_run(self, run_id: str, status: str, stats: dict[str, Any]) -> None:
        self._json("POST", "/api/ingest/runs", {"action": "finish", "run_id": run_id, "status": status, "stats": stats})

    def batch(self, run_id: str | None, upserts: list[dict[str, Any]], tombstones: list[str]) -> Any:
        return self._json("POST", "/api/ingest/batch", {"run_id": run_id, "upserts": upserts, "tombstones": tombstones})

    def preview(self, uuid: str, jpeg: bytes, run_id: str | None, cache: bool = False, replace: bool = False) -> None:
        q = ("?cache=1" + ("&replace=1" if replace else "")) if cache else (f"?run_id={run_id}" if run_id else "")
        self._request("PUT", f"{self.base}/api/ingest/preview/{uuid}{q}", jpeg, {"content-type": "image/jpeg"})

    def delete_preview(self, uuid: str) -> None:
        self._request("DELETE", f"{self.base}/api/ingest/preview/{uuid}", None, {})

    def pending(self) -> dict[str, Any]:
        """Full-res original requests and on-demand preview requests waiting for this Mac."""
        return self._json("GET", "/api/ingest/requests")

    def requests(self) -> list[dict[str, Any]]:
        return self.pending()["requests"]

    def upload_original(self, request_id: str, jpeg: bytes) -> None:
        target = self._json("POST", f"/api/ingest/originals/{request_id}/token")["upload"]
        is_ours = target["url"].startswith(self.base)
        self._request(target["method"], target["url"], jpeg, dict(target["headers"]), auth=is_ours)

    def complete_original(self, request_id: str, ok: bool, bytes_: int = 0, error: str | None = None) -> None:
        self._json("POST", f"/api/ingest/originals/{request_id}/complete", {"ok": ok, "bytes": bytes_, "error": error})
