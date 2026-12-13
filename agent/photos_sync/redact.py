"""Redaction of account/card/ID numbers. Mirrors server/src/lib/redact.ts (the server re-applies it on ingest).

`sensitive_spans` is shared by text redaction and by visual masking of preview images (media.py)."""
from __future__ import annotations

import re

CARD = re.compile(r"\b(?:\d[ -]?){13,19}\b")
SSN = re.compile(r"\b\d{3}[- ]\d{2}[- ]\d{4}\b")
ID_KEYWORD = re.compile(
    r"\b(passport|licen[cs]e|DL|driver'?s?|ID|identification|document)\s*(?:no\.?|number|num|#)?\s*[:#]?\s*([A-Z0-9][A-Z0-9-]{4,14})\b",
    re.IGNORECASE,
)
ACCOUNT_KW = re.compile(
    r"\b(account|acct|a/c|brokerage|routing|member(?:ship)?|mbr|policy|customer|iban|aba|card)\s*(?:no\.?|number|num|#)?\s*[:#]?\s*([A-Z0-9][A-Z0-9-]{3,24})\b",
    re.IGNORECASE,
)
MIXED_ID = re.compile(r"\b[A-Z]{1,3}\d{7,}\b")
# 6+ digits, optionally split by single spaces/dashes; not part of a decimal amount.
DIGIT_RUN = re.compile(r"(?<![\d.,$€£₹])\d(?:[ -]?\d){5,}(?![.,]\d)")
DATE_LIKE = re.compile(r"^(?:\d{4}[- ]\d{1,2}[- ]\d{1,2}|\d{1,2}[- ]\d{1,2}[- ]\d{2,4})$")
# A line that names a number, so the next line's digits are sensitive too (visual masking).
KEYWORD_LINE = re.compile(
    r"\b(account|acct|routing|licen[cs]e|passport|member|mbr|card|policy|ssn|social security|iban|aba|id)\b", re.IGNORECASE
)
DIGIT_GROUP = re.compile(r"\d(?:[ -]?\d){3,}")


def luhn(digits: str) -> bool:
    total, dbl = 0, False
    for ch in reversed(digits):
        d = ord(ch) - 48
        if dbl:
            d *= 2
            if d > 9:
                d -= 9
        total += d
        dbl = not dbl
    return total % 10 == 0


def _digits(s: str) -> int:
    return sum(c.isdigit() for c in s)


def sensitive_spans(text: str) -> list[tuple[int, int, str]]:
    """Non-overlapping (start, end, label) spans of sensitive numbers in `text`, in order."""
    found: list[tuple[int, int, str]] = []
    for m in CARD.finditer(text):
        d = re.sub(r"\D", "", m.group(0))
        if 13 <= len(d) <= 19 and luhn(d):
            found.append((m.start(), m.end(), "CARD"))
    found += [(m.start(), m.end(), "SSN") for m in SSN.finditer(text)]
    found += [(m.start(2), m.end(2), "ID") for m in ID_KEYWORD.finditer(text) if re.search(r"\d", m.group(2))]
    found += [(m.start(2), m.end(2), "ACCOUNT") for m in ACCOUNT_KW.finditer(text) if _digits(m.group(2)) >= 4]
    found += [(m.start(), m.end(), "NUMBER") for m in MIXED_ID.finditer(text)]
    found += [
        (m.start(), m.end(), "NUMBER") for m in DIGIT_RUN.finditer(text) if not DATE_LIKE.match(m.group(0).strip())
    ]
    found.sort(key=lambda s: (s[0], -(s[1] - s[0])))
    merged: list[tuple[int, int, str]] = []
    for s in found:
        if merged and s[0] < merged[-1][1]:
            if s[1] > merged[-1][1]:
                merged[-1] = (merged[-1][0], s[1], merged[-1][2])
            continue
        merged.append(s)
    return merged


def redact(text: str) -> str:
    out = text
    for start, end, label in reversed(sensitive_spans(text)):
        out = out[:start] + f"[REDACTED-{label}]" + out[end:]
    return out


def line_spans(lines: list[str]) -> list[list[tuple[int, int]]]:
    """Spans to mask per OCR line, including digits on the line after a 'Account number:'-style label."""
    out: list[list[tuple[int, int]]] = []
    prev_kw = False
    for line in lines:
        spans = [(a, b) for a, b, _ in sensitive_spans(line)]
        if prev_kw:
            spans += [(m.start(), m.end()) for m in DIGIT_GROUP.finditer(line)]
        merged: list[tuple[int, int]] = []
        for a, b in sorted(set(spans)):
            if merged and a < merged[-1][1]:
                merged[-1] = (merged[-1][0], max(b, merged[-1][1]))
            else:
                merged.append((a, b))
        out.append(merged)
        prev_kw = bool(KEYWORD_LINE.search(line)) and not DIGIT_GROUP.search(line)
    return out


def count_redactions(text: str) -> int:
    return text.count("[REDACTED-")
