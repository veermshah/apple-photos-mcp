/**
 * Redaction of account/card/ID numbers in OCR text. Mirrors agent/photos_sync/redact.py: the Mac applies it
 * before upload (and masks the same spans in preview images); the server re-applies it on ingest.
 * Money amounts and dates survive.
 */
function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

const CARD = /\b(?:\d[ -]?){13,19}\b/g;
const SSN = /\b\d{3}[- ]\d{2}[- ]\d{4}\b/g;
const ID_KEYWORD =
  /\b(passport|licen[cs]e|DL|driver'?s?|ID|identification|document)(\s*(?:no\.?|number|num|#)?\s*[:#]?\s*)([A-Z0-9][A-Z0-9-]{4,14})\b/gi;
const ACCOUNT_KW =
  /\b(account|acct|a\/c|brokerage|routing|member(?:ship)?|mbr|policy|customer|iban|aba|card)(\s*(?:no\.?|number|num|#)?\s*[:#]?\s*)([A-Z0-9][A-Z0-9-]{3,24})\b/gi;
const MIXED_ID = /\b[A-Z]{1,3}\d{7,}\b/g;
const DIGIT_RUN = /(?<![\d.,$€£₹])\d(?:[ -]?\d){5,}(?![.,]\d)/g;
const DATE_LIKE = /^(?:\d{4}[- ]\d{1,2}[- ]\d{1,2}|\d{1,2}[- ]\d{1,2}[- ]\d{2,4})$/;

type Span = [number, number, string];
const digits = (s: string) => (s.match(/\d/g) ?? []).length;

export function sensitiveSpans(text: string): Span[] {
  const found: Span[] = [];
  for (const m of text.matchAll(CARD)) {
    const d = m[0].replace(/\D/g, "");
    if (d.length >= 13 && d.length <= 19 && luhn(d)) found.push([m.index!, m.index! + m[0].length, "CARD"]);
  }
  for (const m of text.matchAll(SSN)) found.push([m.index!, m.index! + m[0].length, "SSN"]);
  for (const m of text.matchAll(ID_KEYWORD))
    if (/\d/.test(m[3]!)) {
      const start = m.index! + m[1]!.length + m[2]!.length;
      found.push([start, start + m[3]!.length, "ID"]);
    }
  for (const m of text.matchAll(ACCOUNT_KW))
    if (digits(m[3]!) >= 4) {
      const start = m.index! + m[1]!.length + m[2]!.length;
      found.push([start, start + m[3]!.length, "ACCOUNT"]);
    }
  for (const m of text.matchAll(MIXED_ID)) found.push([m.index!, m.index! + m[0].length, "NUMBER"]);
  for (const m of text.matchAll(DIGIT_RUN))
    if (!DATE_LIKE.test(m[0].trim())) found.push([m.index!, m.index! + m[0].length, "NUMBER"]);
  found.sort((a, b) => a[0] - b[0] || b[1] - b[0] - (a[1] - a[0]));
  const merged: Span[] = [];
  for (const s of found) {
    const last = merged[merged.length - 1];
    if (last && s[0] < last[1]) {
      if (s[1] > last[1]) last[1] = s[1];
      continue;
    }
    merged.push([...s]);
  }
  return merged;
}

export function redact(text: string): string {
  let out = text;
  for (const [start, end, label] of sensitiveSpans(text).reverse()) out = out.slice(0, start) + `[REDACTED-${label}]` + out.slice(end);
  return out;
}
