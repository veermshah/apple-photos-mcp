import { and, asc, desc, eq, gte, lte, sql } from "drizzle-orm";
import { rows } from "@/db/client";
import { photos } from "@/db/schema";
import { haversineKm, localDate, localTime } from "./geo";
import { dateBound, presentLocation, summarize, type Ctx, type PhotoRow } from "./photosQuery";

/** Parses ISO time; naive times are interpreted in the local offset of the nearest photo. */
export async function parseWhen(ctx: Ctx, s: string): Promise<Date> {
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) return new Date(s);
  const naive = new Date(`${s.length === 10 ? `${s}T12:00:00` : s}Z`);
  if (Number.isNaN(naive.getTime())) throw new Error(`bad time: ${s}`);
  const [near] = await rows<{ tz: number | null }>(
    ctx.db,
    sql`SELECT tz_offset_min AS tz FROM photos WHERE tz_offset_min IS NOT NULL
        ORDER BY abs(extract(epoch FROM taken_at - ${naive.toISOString()}::timestamptz)) LIMIT 1`,
  );
  return new Date(naive.getTime() - (near?.tz ?? 0) * 60_000);
}

const gpsOnly = eq(photos.locationSource, "gps");

export async function whereWasI(ctx: Ctx, when: string) {
  const t = await parseWhen(ctx, when);
  const week = 7 * 86400_000;
  const [before] = await ctx.db
    .select()
    .from(photos)
    .where(and(gpsOnly, lte(photos.takenAt, t), gte(photos.takenAt, new Date(t.getTime() - week))))
    .orderBy(desc(photos.takenAt))
    .limit(1);
  const [after] = await ctx.db
    .select()
    .from(photos)
    .where(and(gpsOnly, gte(photos.takenAt, t), lte(photos.takenAt, new Date(t.getTime() + week))))
    .orderBy(asc(photos.takenAt))
    .limit(1);
  const side = (p: PhotoRow | undefined) =>
    p && {
      ...presentLocation(p, ctx),
      uuid: p.uuid,
      local_time: localTime(p.takenAt, p.tzOffsetMin),
      gap_min: Math.round(Math.abs(p.takenAt.getTime() - t.getTime()) / 60_000),
    };
  const b = side(before);
  const a = side(after);
  if (!b && !a) return { time: t.toISOString(), estimate: null, confidence: "none", note: "No geotagged photos within 7 days." };
  const nearest = !a || (b && b.gap_min <= a.gap_min) ? b! : a;
  const nearestRow = nearest === b ? before! : after!;
  const between_km = before && after ? haversineKm(before.lat!, before.lon!, after.lat!, after.lon!) : null;
  let confidence: "high" | "medium" | "low";
  if (nearest.gap_min <= 20 || (nearest.gap_min <= 60 && (between_km === null || between_km < 2))) confidence = "high";
  else if (nearest.gap_min <= 6 * 60 && (between_km === null || between_km < 25)) confidence = "medium";
  else confidence = "low";
  return {
    time_local: localTime(t, nearestRow.tzOffsetMin),
    estimate: { place: nearest.place, alias: nearest.alias, lat: nearest.lat, lon: nearest.lon },
    confidence,
    before: b ?? null,
    after: a ?? null,
    km_between_before_and_after: between_km === null ? null : Math.round(between_km * 10) / 10,
    note:
      between_km !== null && between_km >= 2
        ? `You moved ${Math.round(between_km)} km between the photo before and after; the estimate is the closer one in time.`
        : undefined,
  };
}

/** Photos whose *local* date is `date`. */
export async function photosOnLocalDay(ctx: Ctx, date: string): Promise<PhotoRow[]> {
  const start = new Date(`${date}T00:00:00Z`);
  const list = await ctx.db
    .select()
    .from(photos)
    .where(
      and(
        gte(photos.takenAt, new Date(start.getTime() - 86400_000)),
        lte(photos.takenAt, new Date(start.getTime() + 2 * 86400_000)),
        eq(photos.excluded, false),
      ),
    )
    .orderBy(asc(photos.takenAt));
  return list.filter((p) => localDate(p.takenAt, p.tzOffsetMin) === date);
}

export type Visit = {
  start: string;
  end: string;
  minutes: number;
  place: string | null;
  alias: string | null;
  lat: number | null;
  lon: number | null;
  photo_count: number;
  inferred_only: boolean;
  top_photos: string[];
};

/** Clusters a day's located photos into visits: a new visit starts when you move > 300 m from the current one. */
export function clusterVisits(list: PhotoRow[], ctx: Ctx): Visit[] {
  const located = list.filter((p) => p.lat != null && p.lon != null);
  const groups: PhotoRow[][] = [];
  for (const p of located) {
    const g = groups[groups.length - 1];
    if (g) {
      const cLat = g.reduce((a, x) => a + x.lat!, 0) / g.length;
      const cLon = g.reduce((a, x) => a + x.lon!, 0) / g.length;
      if (haversineKm(cLat, cLon, p.lat!, p.lon!) <= 0.3) {
        g.push(p);
        continue;
      }
    }
    groups.push([p]);
  }
  return groups.map((g) => {
    const first = g[0]!;
    const last = g[g.length - 1]!;
    const loc = presentLocation({ ...first, lat: g.reduce((a, x) => a + x.lat!, 0) / g.length, lon: g.reduce((a, x) => a + x.lon!, 0) / g.length }, ctx);
    const named = g.find((x) => x.placeText);
    return {
      start: localTime(first.takenAt, first.tzOffsetMin),
      end: localTime(last.takenAt, last.tzOffsetMin),
      minutes: Math.round((last.takenAt.getTime() - first.takenAt.getTime()) / 60_000),
      place: loc.place === "home" ? "home" : (named?.placeText ?? loc.place),
      alias: loc.alias,
      lat: loc.lat,
      lon: loc.lon,
      photo_count: g.length,
      inferred_only: g.every((x) => x.locationSource === "inferred"),
      top_photos: [...g].sort((a, b) => (b.scoreOverall ?? 0) - (a.scoreOverall ?? 0)).slice(0, 3).map((x) => x.uuid),
    };
  });
}

export async function timeline(ctx: Ctx, date: string) {
  const list = await photosOnLocalDay(ctx, date);
  return {
    date,
    photo_count: list.length,
    unlocated_count: list.filter((p) => p.lat == null).length,
    visits: clusterVisits(list, ctx),
  };
}

type Day = { day: string; lat: number; lon: number; n: number; city: string | null; country: string | null };

async function dayAggregates(ctx: Ctx, from?: string, to?: string): Promise<Day[]> {
  const f = from ? dateBound(from, false).toISOString() : "1900-01-01T00:00:00Z";
  const t = to ? dateBound(to, true).toISOString() : "2999-01-01T00:00:00Z";
  const r = await rows<{ day: string; lat: number; lon: number; n: number; city: string | null; country: string | null }>(
    ctx.db,
    sql`SELECT to_char(taken_at + make_interval(mins => coalesce(tz_offset_min, 0)), 'YYYY-MM-DD') AS day,
          avg(lat) AS lat, avg(lon) AS lon, count(*)::int AS n,
          mode() WITHIN GROUP (ORDER BY place->>'city') AS city,
          mode() WITHIN GROUP (ORDER BY place->>'country') AS country
        FROM photos
        WHERE location_source = 'gps' AND excluded = false
          AND taken_at BETWEEN ${f}::timestamptz AND ${t}::timestamptz
        GROUP BY 1 ORDER BY 1`,
  );
  return r.map((x) => ({ ...x, lat: Number(x.lat), lon: Number(x.lon), n: Number(x.n) }));
}

/** Home = the "home" alias, else the most common ~10 km cell across days. */
function homeOf(ctx: Ctx, days: Day[]): { lat: number; lon: number } | null {
  const alias = ctx.aliases.find((a) => a.isHome);
  if (alias) return alias;
  const cells = new Map<string, { n: number; lat: number; lon: number }>();
  for (const d of days) {
    const k = `${d.lat.toFixed(1)},${d.lon.toFixed(1)}`;
    const c = cells.get(k) ?? { n: 0, lat: d.lat, lon: d.lon };
    c.n += 1;
    cells.set(k, c);
  }
  let best: { n: number; lat: number; lon: number } | null = null;
  for (const c of cells.values()) if (!best || c.n > best.n) best = c;
  return best;
}

export type Trip = { id: string; start: string; end: string; days: number; places: string[]; countries: string[]; photo_count: number };

export async function listTrips(ctx: Ctx, from?: string, to?: string, minKm = 80): Promise<{ home_known: boolean; trips: Trip[] }> {
  const all = await dayAggregates(ctx);
  const home = homeOf(ctx, all);
  if (!home) return { home_known: false, trips: [] };
  const days = all.filter((d) => (!from || d.day >= from.slice(0, 10)) && (!to || d.day <= to.slice(0, 10)));
  const trips: Trip[] = [];
  let cur: Day[] = [];
  const flush = () => {
    if (!cur.length) return;
    const first = cur[0]!.day;
    const last = cur[cur.length - 1]!.day;
    const count = (xs: (string | null)[]) => {
      const m = new Map<string, number>();
      xs.filter((x): x is string => !!x).forEach((x) => m.set(x, (m.get(x) ?? 0) + 1));
      return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
    };
    trips.push({
      id: first,
      start: first,
      end: last,
      days: Math.round((Date.parse(last) - Date.parse(first)) / 86400_000) + 1,
      places: count(cur.map((d) => d.city)).slice(0, 6),
      countries: count(cur.map((d) => d.country)),
      photo_count: cur.reduce((a, d) => a + d.n, 0),
    });
    cur = [];
  };
  for (const d of days) {
    const away = haversineKm(home.lat, home.lon, d.lat, d.lon) > minKm;
    const prev = cur[cur.length - 1];
    if (away) {
      if (prev && Date.parse(d.day) - Date.parse(prev.day) > 3 * 86400_000) flush();
      cur.push(d);
    } else flush();
  }
  flush();
  return { home_known: true, trips: trips.reverse() };
}

export async function getTrip(ctx: Ctx, id: string) {
  const { trips } = await listTrips(ctx);
  const trip = trips.find((t) => t.id === id || (id >= t.start && id <= t.end));
  if (!trip) return null;
  const list = await ctx.db
    .select()
    .from(photos)
    .where(
      and(
        gte(photos.takenAt, dateBound(trip.start, false)),
        lte(photos.takenAt, new Date(dateBound(trip.end, true).getTime() + 86400_000)),
        eq(photos.excluded, false),
        eq(photos.sensitive, false),
        sql`NOT ('screenshot' = ANY(photos.kinds))`,
        sql`(photos.dup_group IS NULL OR photos.dup_group = photos.uuid)`,
      ),
    )
    .orderBy(sql`photos.score_overall DESC NULLS LAST`)
    .limit(300);
  const inTrip = list.filter((p) => {
    const d = localDate(p.takenAt, p.tzOffsetMin);
    return d >= trip.start && d <= trip.end;
  });
  const perDay = new Map<string, number>();
  const highlights: PhotoRow[] = [];
  for (const p of inTrip) {
    const d = localDate(p.takenAt, p.tzOffsetMin);
    if ((perDay.get(d) ?? 0) >= 2 || highlights.length >= 12) continue;
    perDay.set(d, (perDay.get(d) ?? 0) + 1);
    highlights.push(p);
  }
  return { trip, highlights: highlights.map((p) => summarize(p, ctx)), rows: highlights };
}

export async function placesVisited(ctx: Ctx, from?: string, to?: string) {
  const f = from ? dateBound(from, false).toISOString() : "1900-01-01T00:00:00Z";
  const t = to ? dateBound(to, true).toISOString() : "2999-01-01T00:00:00Z";
  const r = await rows<{ city: string | null; state: string | null; country: string | null; n: number; first: string; last: string }>(
    ctx.db,
    sql`SELECT place->>'city' AS city, place->>'state' AS state, place->>'country' AS country,
          count(*)::int AS n, min(taken_at) AS first, max(taken_at) AS last
        FROM photos WHERE place IS NOT NULL AND excluded = false
          AND taken_at BETWEEN ${f}::timestamptz AND ${t}::timestamptz
        GROUP BY 1, 2, 3 ORDER BY n DESC LIMIT 200`,
  );
  return r.map((x) => ({
    city: x.city,
    state: x.state,
    country: x.country,
    photo_count: Number(x.n),
    first: new Date(x.first).toISOString().slice(0, 10),
    last: new Date(x.last).toISOString().slice(0, 10),
  }));
}

export async function onThisDay(ctx: Ctx, date: string, windowDays = 1, perYear = 4) {
  const [, mm, dd] = date.split("-");
  const r = await ctx.db
    .select()
    .from(photos)
    .where(
      and(
        eq(photos.excluded, false),
        eq(photos.sensitive, false),
        sql`NOT ('screenshot' = ANY(photos.kinds))`,
        sql`(photos.dup_group IS NULL OR photos.dup_group = photos.uuid)`,
        sql`abs(make_date(2000, ${Number(mm)}, ${Number(dd)}) - make_date(2000,
              extract(month FROM photos.taken_at + make_interval(mins => coalesce(photos.tz_offset_min, 0)))::int,
              extract(day FROM photos.taken_at + make_interval(mins => coalesce(photos.tz_offset_min, 0)))::int)) <= ${windowDays}`,
        sql`extract(year FROM photos.taken_at)::int < ${Number(date.slice(0, 4))}`,
      ),
    )
    .orderBy(sql`photos.score_overall DESC NULLS LAST`)
    .limit(400);
  const byYear = new Map<number, PhotoRow[]>();
  for (const p of r) {
    const y = Number(localDate(p.takenAt, p.tzOffsetMin).slice(0, 4));
    const list = byYear.get(y) ?? [];
    if (list.length < perYear) list.push(p);
    byYear.set(y, list);
  }
  const years = [...byYear.entries()].sort((a, b) => b[0] - a[0]);
  return {
    years: years.map(([year, list]) => ({ year, years_ago: Number(date.slice(0, 4)) - year, photos: list.map((p) => summarize(p, ctx)) })),
    rows: years.flatMap(([, l]) => l),
  };
}

export async function recap(ctx: Ctx, from: string, to: string) {
  const f = dateBound(from, false);
  const t = dateBound(to, true);
  const base = and(gte(photos.takenAt, f), lte(photos.takenAt, t), eq(photos.excluded, false));
  const [counts] = await ctx.db
    .select({
      total: sql<number>`count(*)::int`,
      videos: sql<number>`count(*) FILTER (WHERE 'video' = ANY(kinds))::int`,
      screenshots: sql<number>`count(*) FILTER (WHERE 'screenshot' = ANY(kinds))::int`,
      selfies: sql<number>`count(*) FILTER (WHERE 'selfie' = ANY(kinds))::int`,
      favorites: sql<number>`count(*) FILTER (WHERE favorite)::int`,
    })
    .from(photos)
    .where(base);
  const people = await rows<{ person: string; n: number }>(
    ctx.db,
    sql`SELECT x AS person, count(*)::int AS n FROM photos, unnest(persons) x
        WHERE taken_at BETWEEN ${f.toISOString()}::timestamptz AND ${t.toISOString()}::timestamptz
          AND excluded = false AND x <> '_UNKNOWN_'
        GROUP BY x ORDER BY n DESC LIMIT 10`,
  );
  const best = await ctx.db
    .select()
    .from(photos)
    .where(
      and(
        base,
        eq(photos.sensitive, false),
        eq(photos.isDocument, false),
        sql`NOT ('screenshot' = ANY(photos.kinds))`,
        sql`(photos.dup_group IS NULL OR photos.dup_group = photos.uuid)`,
      ),
    )
    .orderBy(sql`photos.score_overall DESC NULLS LAST`)
    .limit(200);
  // One per local day for variety.
  const seen = new Set<string>();
  const highlights = best.filter((p) => {
    const d = localDate(p.takenAt, p.tzOffsetMin);
    if (seen.has(d)) return false;
    seen.add(d);
    return true;
  }).slice(0, 9);
  return {
    range: { from, to },
    counts,
    top_places: (await placesVisited(ctx, from, to)).slice(0, 10),
    top_people: people.map((p) => ({ person: p.person, photo_count: Number(p.n) })),
    trips: (await listTrips(ctx, from, to)).trips,
    highlights: highlights.map((p) => summarize(p, ctx)),
    rows: highlights,
  };
}
