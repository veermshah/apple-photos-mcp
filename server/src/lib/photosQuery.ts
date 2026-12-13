import { and, desc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import { pgArray, type Db } from "@/db/client";
import { photoNotes, photos, photoText, placeAliases, postUsage, receipts, settings } from "@/db/schema";
import { aliasFor, localTime, type Alias } from "./geo";

export type PhotoRow = typeof photos.$inferSelect;
export type Ctx = { db: Db; aliases: Alias[]; mePerson: string | null; pendingPreviews?: Set<string> };

export async function loadCtx(db: Db): Promise<Ctx> {
  const aliases = await db.select().from(placeAliases);
  const [me] = await db.select().from(settings).where(eq(settings.key, "me_person"));
  return { db, aliases, mePerson: me?.value ?? null, pendingPreviews: new Set() };
}

export function isMe(p: Pick<PhotoRow, "persons" | "faces">, me: string | null): boolean {
  if (!me) return false;
  const m = me.toLowerCase();
  return p.persons.some((x) => x.toLowerCase() === m) || p.faces.some((f) => f.name?.toLowerCase() === m);
}

/** Other people whose face is big enough to be identifiable. */
export function otherIdentifiablePeople(p: Pick<PhotoRow, "faces">, me: string | null): number {
  const m = me?.toLowerCase();
  return p.faces.filter((f) => f.s >= 0.06 && (!f.name || f.name.toLowerCase() !== m)).length;
}

/** Location as shown to Claude. Inside a "home" alias, coordinates are never revealed. */
export function presentLocation(p: Pick<PhotoRow, "lat" | "lon" | "place" | "placeText" | "locationSource">, ctx: Ctx) {
  const alias = aliasFor(p.lat, p.lon, ctx.aliases);
  if (alias?.isHome) return { place: "home", alias: alias.name, lat: null, lon: null, location_source: p.locationSource };
  const round = (v: number | null) => (v == null ? null : Math.round(v * 1e4) / 1e4);
  return {
    place: p.placeText || null,
    alias: alias?.name ?? null,
    lat: round(p.lat),
    lon: round(p.lon),
    location_source: p.locationSource,
  };
}

export function summarize(p: PhotoRow, ctx: Ctx) {
  return {
    uuid: p.uuid,
    local_time: localTime(p.takenAt, p.tzOffsetMin),
    kind: p.kind,
    kinds: p.kinds,
    ...presentLocation(p, ctx),
    favorite: p.favorite,
    score: p.scoreOverall == null ? null : Math.round(p.scoreOverall * 100) / 100,
    persons: p.persons.filter((x) => x !== "_UNKNOWN_"),
    me_in_photo: isMe(p, ctx.mePerson),
    labels: p.labels.slice(0, 10),
    albums: p.albums,
    title: p.title,
    camera: p.camera,
    has_preview: !!p.previewKey || p.previewCached,
    sensitive: p.sensitive || undefined,
    excluded: p.excluded || undefined,
  };
}

/** Full detail for one photo, including text, receipt, notes, usage. */
export async function photoDetail(ctx: Ctx, uuid: string) {
  const [p] = await ctx.db.select().from(photos).where(eq(photos.uuid, uuid));
  if (!p) return null;
  const [t] = await ctx.db.select().from(photoText).where(eq(photoText.uuid, uuid));
  const [r] = await ctx.db.select().from(receipts).where(eq(receipts.uuid, uuid));
  const notes = await ctx.db.select().from(photoNotes).where(eq(photoNotes.uuid, uuid));
  const used = await ctx.db.select().from(postUsage).where(eq(postUsage.uuid, uuid));
  return {
    row: p,
    body: {
      ...summarize(p, ctx),
      description: p.description,
      keywords: p.keywords,
      all_labels: p.labels,
      scores: p.scores,
      camera_make: p.cameraMake,
      dimensions: p.width && p.height ? `${p.width}x${p.height}` : null,
      duration_sec: p.durationSec,
      cloud_only: p.cloudOnly,
      inferred_from: p.inferredFrom,
      inferred_gap_min: p.inferredGapMin,
      faces: p.faces.length,
      other_identifiable_people: otherIdentifiablePeople(p, ctx.mePerson),
      search_info: p.searchInfo,
      text: t ? { source: t.source, text: t.text.slice(0, 4000) } : null,
      receipt: r
        ? { merchant: r.merchant, total: r.totalCents == null ? null : r.totalCents / 100, currency: r.currency, date: r.receiptDate }
        : null,
      notes: notes.map((n) => n.note),
      used_in_posts: used.map((u) => ({ platform: u.platform, used_at: u.usedAt.toISOString(), note: u.note })),
      excluded_reason: p.excludedReason,
    },
  };
}

export type SearchArgs = {
  text?: string;
  from?: string;
  to?: string;
  place?: string;
  near?: { lat: number; lon: number; km: number };
  people?: string[];
  albums?: string[];
  kinds?: string[];
  exclude_kinds?: string[];
  favorite?: boolean;
  min_score?: number;
  has_text?: boolean;
  added_after?: string;
  sort?: "relevance" | "date_desc" | "date_asc" | "score" | "random";
  collapse_similar?: boolean;
  include_sensitive?: boolean;
  limit?: number;
  cursor?: string;
};

type Cursor = { o: number; s: string };
const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString("base64url");
const decodeCursor = (s?: string): Cursor | null => {
  if (!s) return null;
  try {
    return JSON.parse(Buffer.from(s, "base64url").toString()) as Cursor;
  } catch {
    return null;
  }
};

export function dateBound(s: string, end: boolean): Date {
  // "YYYY-MM-DD" means the whole day (UTC-ish; callers pass full ISO for precision).
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T${end ? "23:59:59.999" : "00:00:00"}Z`);
  return new Date(s);
}

export function textMatch(q: string): SQL {
  const like = `%${q}%`;
  return sql`(photos.search_tsv @@ websearch_to_tsquery('english', ${q})
    OR photos.search_text ILIKE ${like}
    OR word_similarity(${q}, photos.search_text) > 0.6
    OR EXISTS (SELECT 1 FROM photo_text t WHERE t.uuid = photos.uuid
               AND (t.tsv @@ websearch_to_tsquery('english', ${q}) OR t.text ILIKE ${like})))`;
}

export function searchConditions(a: SearchArgs): SQL[] {
  const c: SQL[] = [eq(photos.excluded, false)];
  if (!a.include_sensitive) c.push(eq(photos.sensitive, false));
  if (a.text?.trim()) c.push(textMatch(a.text.trim()));
  if (a.from) c.push(gte(photos.takenAt, dateBound(a.from, false)));
  if (a.to) c.push(lte(photos.takenAt, dateBound(a.to, true)));
  if (a.added_after) c.push(gte(photos.addedAt, dateBound(a.added_after, false)));
  if (a.place?.trim())
    c.push(sql`(photos.place_text ILIKE ${`%${a.place.trim()}%`} OR word_similarity(${a.place.trim()}, photos.place_text) > 0.6)`);
  if (a.near) {
    const { lat, lon, km } = a.near;
    const dLat = km / 111;
    const dLon = km / (111 * Math.max(0.01, Math.cos((lat * Math.PI) / 180)));
    c.push(sql`photos.lat BETWEEN ${lat - dLat} AND ${lat + dLat} AND photos.lon BETWEEN ${lon - dLon} AND ${lon + dLon}`);
    c.push(sql`6371 * 2 * asin(sqrt(power(sin(radians(photos.lat - ${lat}) / 2), 2)
      + cos(radians(${lat})) * cos(radians(photos.lat)) * power(sin(radians(photos.lon - ${lon}) / 2), 2))) <= ${km}`);
  }
  for (const person of a.people ?? [])
    c.push(sql`EXISTS (SELECT 1 FROM unnest(photos.persons) x WHERE lower(regexp_replace(x, '\s+', ' ', 'g')) = lower(${person.replace(/\s+/g, " ").trim()}))`);
  if (a.albums?.length) {
    const lower = a.albums.map((x) => x.toLowerCase());
    c.push(sql`EXISTS (SELECT 1 FROM unnest(photos.albums) x WHERE lower(x) = ANY(${pgArray(lower)}::text[]))`);
  }
  if (a.kinds?.length) c.push(sql`photos.kinds && ${pgArray(a.kinds)}::text[]`);
  if (a.exclude_kinds?.length) c.push(sql`NOT (photos.kinds && ${pgArray(a.exclude_kinds)}::text[])`);
  if (a.favorite !== undefined) c.push(eq(photos.favorite, a.favorite));
  if (a.min_score !== undefined) c.push(gte(photos.scoreOverall, a.min_score));
  if (a.has_text !== undefined)
    c.push(
      a.has_text
        ? sql`EXISTS (SELECT 1 FROM photo_text t WHERE t.uuid = photos.uuid)`
        : sql`NOT EXISTS (SELECT 1 FROM photo_text t WHERE t.uuid = photos.uuid)`,
    );
  if (a.collapse_similar ?? true) c.push(sql`(photos.dup_group IS NULL OR photos.dup_group = photos.uuid)`);
  return c;
}

export async function searchPhotos(ctx: Ctx, a: SearchArgs) {
  const limit = Math.min(Math.max(a.limit ?? 24, 1), 100);
  const cur = decodeCursor(a.cursor) ?? { o: 0, s: Math.random().toString(36).slice(2) };
  const sort = a.sort ?? (a.text?.trim() ? "relevance" : "date_desc");
  const q = a.text?.trim() ?? "";
  const order: SQL[] =
    sort === "relevance" && q
      ? [
          // Labels/places/notes outrank OCR text; good, viewable photos outrank weak ones.
          sql`((CASE WHEN photos.search_tsv @@ websearch_to_tsquery('english', ${q}) THEN 1 ELSE 0 END)
              + ts_rank(photos.search_tsv, websearch_to_tsquery('english', ${q}))
              + 0.3 * coalesce((SELECT ts_rank(t.tsv, websearch_to_tsquery('english', ${q})) FROM photo_text t WHERE t.uuid = photos.uuid), 0)
              + word_similarity(${q}, photos.search_text) * 0.2
              + coalesce(photos.score_overall, 0) * 0.3
              + (CASE WHEN photos.preview_key IS NOT NULL THEN 0.1 ELSE 0 END)) DESC`,
          desc(photos.takenAt),
        ]
      : sort === "date_asc"
        ? [sql`photos.taken_at ASC`]
        : sort === "score"
          ? [sql`photos.score_overall DESC NULLS LAST`, desc(photos.takenAt)]
          : sort === "random"
            ? [sql`md5(photos.uuid || ${cur.s})`]
            : [desc(photos.takenAt)];
  const where = and(...searchConditions(a));
  const list = await ctx.db
    .select()
    .from(photos)
    .where(where)
    .orderBy(...order)
    .limit(limit + 1)
    .offset(cur.o);
  const [{ n } = { n: 0 }] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(photos).where(where);
  const page = list.slice(0, limit);
  const dupCounts = await similarCounts(ctx.db, page.map((p) => p.uuid));
  return {
    total: Number(n),
    results: page.map((p) => ({ ...summarize(p, ctx), similar_count: dupCounts.get(p.uuid) ?? 0 })),
    next_cursor: list.length > limit ? encodeCursor({ o: cur.o + limit, s: cur.s }) : null,
    rows: page,
  };
}

async function similarCounts(db: Db, uuids: string[]) {
  if (!uuids.length) return new Map<string, number>();
  const r = await db
    .select({ g: photos.dupGroup, n: sql<number>`count(*)::int` })
    .from(photos)
    .where(inArray(photos.dupGroup, uuids))
    .groupBy(photos.dupGroup);
  return new Map(r.map((x) => [x.g!, Number(x.n) - 1]));
}

export async function findText(ctx: Ctx, a: { query: string; from?: string; to?: string; limit?: number }) {
  const q = a.query.trim();
  const like = `%${q}%`;
  const conds: SQL[] = [
    sql`(t.tsv @@ websearch_to_tsquery('english', ${q}) OR t.text ILIKE ${like} OR word_similarity(${q}, t.text) > 0.7)`,
    sql`p.excluded = false`,
  ];
  if (a.from) conds.push(sql`p.taken_at >= ${dateBound(a.from, false).toISOString()}::timestamptz`);
  if (a.to) conds.push(sql`p.taken_at <= ${dateBound(a.to, true).toISOString()}::timestamptz`);
  const where = sql.join(conds, sql` AND `);
  const res = await ctx.db.execute(sql`
    SELECT p.uuid,
      ts_headline('english', t.text, websearch_to_tsquery('english', ${q}),
        'MaxWords=30, MinWords=10, MaxFragments=2, StartSel=«, StopSel=»') AS snippet,
      position(lower(${q}) in lower(t.text)) AS pos, t.text AS full_text
    FROM photo_text t JOIN photos p ON p.uuid = t.uuid
    WHERE ${where}
    ORDER BY (ts_rank(t.tsv, websearch_to_tsquery('english', ${q})) + word_similarity(${q}, t.text)) DESC, p.taken_at DESC
    LIMIT ${Math.min(a.limit ?? 20, 50)}`);
  const hits = ((res as unknown as { rows?: unknown[] }).rows ?? (res as unknown as unknown[])) as Array<{
    uuid: string;
    snippet: string;
    pos: number;
    full_text: string;
  }>;
  const byId = new Map(
    (hits.length ? await ctx.db.select().from(photos).where(inArray(photos.uuid, hits.map((h) => h.uuid))) : []).map((p) => [p.uuid, p]),
  );
  return hits
    .filter((h) => byId.has(h.uuid))
    .map((h) => {
      // ts_headline can miss substring matches (codes, amounts); fall back to a window around the match.
      const snippet =
        h.snippet.includes("«") || !h.pos
          ? h.snippet
          : h.full_text.slice(Math.max(0, h.pos - 60), h.pos + q.length + 60).replace(/\s+/g, " ");
      return { ...summarize(byId.get(h.uuid)!, ctx), snippet };
    });
}

export async function rowsByUuid(db: Db, uuids: string[]): Promise<PhotoRow[]> {
  if (!uuids.length) return [];
  const list = await db.select().from(photos).where(inArray(photos.uuid, uuids));
  const m = new Map(list.map((p) => [p.uuid, p]));
  return uuids.map((u) => m.get(u)).filter((p): p is PhotoRow => !!p);
}
