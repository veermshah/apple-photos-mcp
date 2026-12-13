export type ParsedReceipt = {
  merchant: string | null;
  totalCents: number | null;
  currency: string | null;
  receiptDate: string | null;
  confidence: number;
};

const TOTAL_LINE = /\b(grand\s+total|total\s+due|amount\s+due|balance\s+due|total|amount|balance)\b[^\d\n-]{0,12}(-?\d{1,3}(?:,\d{3})*[.,]\d{2})/i;
const MONEY = /([$€£₹])?\s?(\d{1,3}(?:,\d{3})*\.\d{2})\b/g;
const DATE_PATTERNS: Array<[RegExp, (m: RegExpMatchArray) => string | null]> = [
  [/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/, (m) => iso(+m[1]!, +m[2]!, +m[3]!)],
  [/\b(\d{1,2})[/.-](\d{1,2})[/.-](20\d{2}|\d{2})\b/, (m) => iso(year(m[3]!), +m[1]!, +m[2]!)],
  [
    /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(20\d{2})\b/i,
    (m) => iso(+m[3]!, monthIndex(m[1]!), +m[2]!),
  ],
];
const SKIP_MERCHANT = /^(receipt|invoice|order|welcome|thank|tel|phone|www\.|http|date|time|store\s*#|shopping|cart|checkout|total|subtotal|\d)/i;
/** Phone status bar / UI noise that shows up at the top of screenshots. */
const STATUS_NOISE = /\b(5G|LTE|4G|wi-?fi|\d{1,2}:\d{2}|\d{1,3}%)\b/i;
const CODE_CURRENCY: Record<string, string> = { USD: "USD", CAD: "CAD", EUR: "EUR", GBP: "GBP", INR: "INR", AUD: "AUD", JPY: "JPY", MXN: "MXN" };
const DOLLAR_BY_COUNTRY: Record<string, string> = { CA: "CAD", AU: "AUD", NZ: "NZD", SG: "SGD", HK: "HKD", MX: "MXN", US: "USD" };

function year(y: string) {
  return y.length === 2 ? 2000 + +y : +y;
}
function monthIndex(m: string) {
  return ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(m.slice(0, 3).toLowerCase()) + 1;
}
function iso(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
function cents(s: string) {
  const normalized = s.replace(/,(?=\d{3}\b)/g, "").replace(",", ".");
  return Math.round(parseFloat(normalized) * 100);
}

/** Heuristic receipt parser over OCR text. Returns null when the text doesn't look like a receipt. */
export function parseReceipt(text: string, hint = false, countryCode?: string | null): ParsedReceipt | null {
  const lines = text
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  let totalCents: number | null = null;
  let currency: string | null = null;
  for (const line of lines) {
    const m = line.match(TOTAL_LINE);
    if (m && !/sub\s*total/i.test(line)) totalCents = cents(m[2]!); // last "total" line wins
  }
  const amounts = [...text.matchAll(MONEY)];
  if (amounts.length) {
    const sym = amounts.find((a) => a[1])?.[1];
    const code = text.match(/\b(USD|CAD|EUR|GBP|INR|AUD|JPY|MXN)\b/)?.[1];
    currency = code
      ? CODE_CURRENCY[code]!
      : sym === "€" ? "EUR" : sym === "£" ? "GBP" : sym === "₹" ? "INR"
      : /C\$|CA\$/.test(text) ? "CAD"
      : (countryCode && DOLLAR_BY_COUNTRY[countryCode.toUpperCase()]) ?? (sym === "$" ? "USD" : null);
    if (totalCents === null && hint) totalCents = Math.max(...amounts.map((a) => cents(a[2]!)));
  }
  let receiptDate: string | null = null;
  for (const [re, fn] of DATE_PATTERNS) {
    const m = text.match(re);
    if (m && (receiptDate = fn(m))) break;
  }
  const looksLikeName = (l: string) => {
    const letters = (l.match(/[a-z]/gi) ?? []).length;
    return l.length >= 3 && letters >= 3 && letters / l.length >= 0.6 && !SKIP_MERCHANT.test(l) && !STATUS_NOISE.test(l);
  };
  const merchant = lines.slice(0, 8).find(looksLikeName) ?? null;
  const signals = [totalCents !== null, amounts.length >= 2, receiptDate !== null, hint].filter(Boolean).length;
  if (signals < 2) return null;
  // Without a "total" line, only trust photos that Photos itself labeled as receipts.
  if (totalCents === null && !hint) return null;
  return { merchant, totalCents, currency, receiptDate, confidence: Math.min(1, signals / 4) };
}
