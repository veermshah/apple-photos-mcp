import { describe, expect, it } from "vitest";
import { computeCrop, contactSheet } from "@/images/sheet";
import { MemoryBlobStore } from "@/blob";
import { aliasFor, hamming, haversineKm, localTime } from "@/lib/geo";
import { parseReceipt } from "@/lib/receipts";
import { redact } from "@/lib/redact";
import sharp from "sharp";
import { jpeg } from "./helpers/fixtures";

describe("redact", () => {
  it("removes Luhn-valid card numbers but keeps amounts and dates", () => {
    const out = redact("VISA 4111 1111 1111 1111\nTOTAL $42.17\n06/01/2025");
    expect(out).toContain("[REDACTED-CARD]");
    expect(out).toContain("$42.17");
    expect(out).toContain("06/01/2025");
  });
  it("leaves non-Luhn 16-digit strings to the long-digit rule", () => {
    expect(redact("order 1234567812345678")).toContain("[REDACTED-NUMBER]");
  });
  it("removes SSNs, passport and licence numbers, long digit runs", () => {
    expect(redact("SSN 123-45-6789")).toBe("SSN [REDACTED-SSN]");
    expect(redact("Passport No: X1234567")).toContain("[REDACTED-ID]");
    expect(redact("DL# D1234567")).toContain("[REDACTED-ID]");
    expect(redact("acct 9876543210")).toBe("acct [REDACTED-ACCOUNT]");
  });
  it("removes account numbers, including letter-prefixed ones, but keeps short confirmation codes", () => {
    expect(redact("Brokerage: Z08785894 Routing Number")).not.toContain("Z08785894");
    expect(redact("Account number: 12345-678")).toContain("[REDACTED-ACCOUNT]");
    expect(redact("confirmation ABC123")).toBe("confirmation ABC123");
  });
  it("keeps short numbers and phone-ish chunks", () => {
    expect(redact("Table 12, 3 guests, room 512")).toBe("Table 12, 3 guests, room 512");
    expect(redact("Paid $1,234.56 on 2025-06-01 at 10:30")).toBe("Paid $1,234.56 on 2025-06-01 at 10:30");
    expect(redact("order 123456 shipped")).not.toContain("123456");
    expect(redact("Account number:\n8841 2290")).not.toContain("8841");
  });
});

describe("parseReceipt", () => {
  it("extracts merchant, total and date", () => {
    const r = parseReceipt("WHOLE FOODS MARKET\nAustin TX\nSUBTOTAL 40.00\nTOTAL $42.17\n06/01/2025", true)!;
    expect(r.merchant).toBe("WHOLE FOODS MARKET");
    expect(r.totalCents).toBe(4217);
    expect(r.receiptDate).toBe("2025-06-01");
    expect(r.currency).toBe("USD");
  });
  it("skips status-bar noise for merchant, uses country/codes for currency, needs a total unless labeled", () => {
    const r = parseReceipt("all 5G: 613-\n9:41 87%\nAIR CANADA\nFare 60.00\nTotal 71.60\n2025-05-20", false, "CA")!;
    expect(r.merchant).toBe("AIR CANADA");
    expect(r.currency).toBe("CAD");
    expect(r.totalCents).toBe(7160);
    expect(parseReceipt("SHOPPING\nItem 4.99\nItem 5.99\n06/01/2025")).toBeNull();
    expect(parseReceipt("Cafe Rio\nTotal 12.00 USD\n06/01/2025", false, "CA")!.currency).toBe("USD");
  });
  it("returns null for ordinary text", () => {
    expect(parseReceipt("Happy birthday Alex!")).toBeNull();
  });
  it("handles month-name dates and amount due", () => {
    const r = parseReceipt("Blue Bottle Coffee\nJun 3, 2025\nAmount due 7.50\nCard 7.50")!;
    expect(r.totalCents).toBe(750);
    expect(r.receiptDate).toBe("2025-06-03");
  });
});

describe("geo", () => {
  it("haversine and aliases", () => {
    expect(haversineKm(30.2672, -97.7431, 30.2669, -97.7729)).toBeCloseTo(2.86, 1);
    const home = { name: "home", lat: 30.2672, lon: -97.7431, radiusM: 300, isHome: true };
    expect(aliasFor(30.268, -97.743, [home])?.name).toBe("home");
    expect(aliasFor(30.3, -97.7, [home])).toBeNull();
  });
  it("local time and hamming", () => {
    expect(localTime(new Date("2025-06-01T15:00:00Z"), -300)).toBe("2025-06-01 10:00 (UTC-05:00)");
    expect(hamming("ffff000011112222", "ffff000011112223")).toBe(1);
    expect(hamming(null, "ff")).toBe(64);
  });
});

describe("images", () => {
  it("face-aware crops keep the face inside and respect aspect", () => {
    const c = computeCrop([{ cx: 0.85, cy: 0.3, s: 0.1 }], 4000, 3000, 4 / 5);
    expect((c.w * 4000) / (c.h * 3000)).toBeCloseTo(0.8, 2);
    expect(c.x).toBeLessThanOrEqual(0.85);
    expect(c.x + c.w).toBeGreaterThanOrEqual(0.85);
    const square = computeCrop([], 3000, 4000, 1);
    expect(square.h).toBeCloseTo(0.75, 2);
  });
  it("contact sheet renders tiles and caption text", async () => {
    const blob = new MemoryBlobStore();
    await blob.put("a", await jpeg("#c33"), "image/jpeg");
    const out = await contactSheet(blob, [
      { previewKey: "a", caption: "2025-06-01 · Austin" },
      { previewKey: null, caption: "no preview here" },
    ]);
    const meta = await sharp(out).metadata();
    expect(meta.format).toBe("jpeg");
    expect(meta.width).toBe(2 * 384 + 3 * 10);
    // Caption strip under tile 1 must contain light (text) pixels.
    const strip = await sharp(out).extract({ left: 10, top: 10 + 384 + 4, width: 300, height: 40 }).greyscale().raw().toBuffer();
    expect(Math.max(...strip)).toBeGreaterThan(150);
  });
});
