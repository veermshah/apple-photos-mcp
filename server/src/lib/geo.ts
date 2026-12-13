export type Alias = { name: string; lat: number; lon: number; radiusM: number; isHome: boolean };

export function haversineKm(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const r = (d: number) => (d * Math.PI) / 180;
  const dLat = r(bLat - aLat);
  const dLon = r(bLon - aLon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(aLat)) * Math.cos(r(bLat)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function aliasFor(lat: number | null, lon: number | null, aliases: Alias[]): Alias | null {
  if (lat == null || lon == null) return null;
  let best: Alias | null = null;
  let bestD = Infinity;
  for (const a of aliases) {
    const d = haversineKm(lat, lon, a.lat, a.lon) * 1000;
    if (d <= a.radiusM && d < bestD) {
      best = a;
      bestD = d;
    }
  }
  return best;
}

/** Local wall-clock string for a UTC instant and offset, e.g. "2025-06-01 14:03 (UTC-05:00)". */
export function localTime(d: Date, offsetMin: number | null | undefined): string {
  const off = offsetMin ?? 0;
  const local = new Date(d.getTime() + off * 60_000);
  const sign = off < 0 ? "-" : "+";
  const abs = Math.abs(off);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${local.toISOString().slice(0, 16).replace("T", " ")} (UTC${sign}${hh}:${mm})`;
}

export function localDate(d: Date, offsetMin: number | null | undefined): string {
  return new Date(d.getTime() + (offsetMin ?? 0) * 60_000).toISOString().slice(0, 10);
}

export function hamming(a: string | null | undefined, b: string | null | undefined): number {
  if (!a || !b || a.length !== b.length) return 64;
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  while (x) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}
