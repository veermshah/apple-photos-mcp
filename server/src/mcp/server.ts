import { McpServer } from "@modelcontextprotocol/server";
import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "@/deps";
import {
  accessLog,
  originalRequests,
  photoNotes,
  photos,
  placeAliases,
  postUsage,
  receipts,
  shortlistItems,
  shortlists,
  syncRuns,
  devices,
} from "@/db/schema";
import { rows } from "@/db/client";
import { applyCrop, computeCrop, contactSheet, fitForClaude, PLATFORM_ASPECTS, type Crop } from "@/images/sheet";
import { hamming, localDate, localTime } from "@/lib/geo";
import { refreshSearchText } from "@/lib/ingest";
import { downloadLink, latestOriginalFor, requestOriginal } from "@/lib/originals";
import { getTrip, listTrips, onThisDay, photosOnLocalDay, placesVisited, recap, timeline, whereWasI, clusterVisits } from "@/lib/places";
import {
  findText,
  loadCtx,
  photoDetail,
  rowsByUuid,
  searchPhotos,
  summarize,
  type Ctx,
  type PhotoRow,
} from "@/lib/photosQuery";
import { suggestPostPhotos } from "@/lib/suggest";
import { previewBytes, requestPreviews } from "@/lib/previews";

export type ToolDeps = AppDeps;

export const INSTRUCTIONS = `Read-only access to the owner's Apple Photos library (synced from their Mac).
- Find photos: search_photos (filters + full-text over labels, places, OCR text, notes), then view_photos to actually look at them (contact sheet, up to 12).
- Picking photos for a LinkedIn/X post: suggest_post_photos (already drops screenshots, documents, receipts, used photos; flags other identifiable people). Then crop_for_platform, save_shortlist, and request_original/get_original for the full-resolution file. After the user posts, call mark_used.
- Receipts and documents: find_text (exact text, amounts, codes) and list_receipts.
- "Where was I": where_was_i (a moment), get_timeline (a day), list_trips/get_trip, places_visited.
- Memories: on_this_day, recap. Context for writing a caption: get_photo_story.
- Photos without a stored preview are fetched from the Mac on demand: if a result has preview_note, call view_photos again after ~1 minute. Never say a photo is "iCloud only"; its text/metadata are always available.
- Times are shown in the photo's local time zone. Locations at "home" never include coordinates.
- This server never modifies the Photos library and never posts anything.`;

type Result = { body: unknown; images?: Buffer[] };
const ro = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const rw = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}/, "YYYY-MM-DD or full ISO time");
const uuid = z.string().min(8).max(64);
const kindEnum = z.enum(["photo", "video", "screenshot", "selfie", "live", "burst"]);

function collectUuids(v: unknown, out: Set<string>, depth = 0) {
  if (depth > 5 || out.size >= 100 || v == null) return;
  if (Array.isArray(v)) v.forEach((x) => collectUuids(x, out, depth + 1));
  else if (typeof v === "object") {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === "uuid" && typeof x === "string") out.add(x);
      else if (k !== "rows") collectUuids(x, out, depth + 1);
    }
  }
}

function strip<T>(body: T): T {
  if (body && typeof body === "object" && "rows" in (body as object)) {
    const { rows: _r, ...rest } = body as Record<string, unknown>;
    return rest as T;
  }
  return body;
}

const caption = (p: PhotoRow, ctx: Ctx) => {
  const place = summarize(p, ctx).place;
  return [localTime(p.takenAt, p.tzOffsetMin).slice(0, 10), place?.split(",")[0], p.favorite ? "★" : null]
    .filter(Boolean)
    .join(" · ");
};

/** Preview for a photo, or null after asking the Mac for one (Claude is told to look again shortly). */
async function previewOrRequest(deps: ToolDeps, ctx: Ctx, p: PhotoRow): Promise<Buffer | null> {
  const img = await previewBytes(deps, p);
  if (!img && !p.sensitive) {
    await requestPreviews(deps.db, [p.uuid]);
    ctx.pendingPreviews?.add(p.uuid);
  }
  return img;
}

async function sheetFor(deps: ToolDeps, ctx: Ctx, list: PhotoRow[]): Promise<Buffer[]> {
  if (!list.length) return [];
  const items = await Promise.all(
    list.slice(0, 12).map(async (p) => {
      const image = await previewOrRequest(deps, ctx, p);
      return {
        previewKey: null,
        image: image ?? undefined,
        placeholder: p.sensitive ? "sensitive: no preview" : "fetching preview…",
        caption: caption(p, ctx),
      };
    }),
  );
  return [await contactSheet(deps.blob, items)];
}

/**
 * One server per request. The tool list never changes at runtime, so `listChanged` is off: otherwise clients
 * open `subscriptions/listen` streams that stay open until Vercel kills the function at maxDuration (and reconnect,
 * forever). With nothing to honor, the SDK acks the listen and completes it immediately.
 */
export function createMcpServer(deps: ToolDeps, version = "1.0.0"): McpServer {
  const server = new McpServer(
    { name: "photos-mcp", version },
    { instructions: INSTRUCTIONS, capabilities: { tools: { listChanged: false } } },
  );
  registerTools(server, deps);
  return server;
}

export function registerTools(server: McpServer, deps: ToolDeps) {
  const { db } = deps;

  function tool<S extends z.ZodObject>(
    name: string,
    def: { title: string; description: string; input: S; write?: boolean },
    fn: (args: z.infer<S>, ctx: Ctx) => Promise<Result>,
  ) {
    server.registerTool(
      name,
      { title: def.title, description: def.description, inputSchema: def.input, annotations: def.write ? rw : ro },
      (async (args: z.infer<S>) => {
        try {
          const ctx = await loadCtx(db);
          const res = await fn(args, ctx);
          if (ctx.pendingPreviews?.size && res.body && typeof res.body === "object") {
            (res.body as Record<string, unknown>).preview_note =
              `${ctx.pendingPreviews.size} preview(s) were not on the server yet and have been requested from the Mac (it checks every ~30 s). ` +
              "Their text and metadata are already searchable. Call view_photos again in about a minute to see them.";
          }
          const ids = new Set<string>();
          collectUuids(res.body, ids);
          await db
            .insert(accessLog)
            .values({ tool: name, args: JSON.parse(JSON.stringify(args ?? {}).slice(0, 2000) || "{}"), photoUuids: [...ids] })
            .catch(() => undefined);
          return {
            content: [
              { type: "text" as const, text: JSON.stringify(strip(res.body)) },
              ...(res.images ?? []).map((b) => ({ type: "image" as const, data: b.toString("base64"), mimeType: "image/jpeg" })),
            ],
          };
        } catch (e) {
          return { content: [{ type: "text" as const, text: JSON.stringify({ error: (e as Error).message }) }], isError: true };
        }
      }) as never,
    );
  }

  const searchInput = z.object({
    text: z.string().optional().describe("Full-text: labels (e.g. 'beach', 'dog'), place names, OCR text, titles, notes"),
    from: isoDate.optional(),
    to: isoDate.optional(),
    place: z.string().optional().describe("Place name, city, state or country"),
    near: z.object({ lat: z.number(), lon: z.number(), km: z.number().positive().max(500) }).optional(),
    people: z.array(z.string()).optional().describe("All of these named people must be in the photo"),
    albums: z.array(z.string()).optional(),
    kinds: z.array(kindEnum).optional(),
    exclude_kinds: z.array(kindEnum).optional(),
    favorite: z.boolean().optional(),
    min_score: z.number().min(-1).max(1).optional().describe("Photos aesthetic score (overall), ~0.5+ is good"),
    has_text: z.boolean().optional(),
    added_after: isoDate.optional(),
    sort: z.enum(["relevance", "date_desc", "date_asc", "score", "random"]).optional(),
    collapse_similar: z.boolean().optional().describe("Collapse bursts/near-duplicates to the best shot (default true)"),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().optional(),
    view: z.boolean().optional().describe("Also return a contact sheet of the first 12 results"),
  });

  tool("search_photos", { title: "Search photos", description: "Search the library with filters. Returns metadata; set view=true (or call view_photos) to see images.", input: searchInput }, async (a, ctx) => {
    const res = await searchPhotos(ctx, a);
    return { body: res, images: a.view ? await sheetFor(deps, ctx, res.rows) : [] };
  });

  tool("get_photo", { title: "Get photo", description: "Full metadata for one photo (OCR text, receipt fields, notes, usage) plus its preview image (fetched from the Mac on demand if needed).", input: z.object({ uuid, include_image: z.boolean().optional() }) }, async (a, ctx) => {
    const d = await photoDetail(ctx, a.uuid);
    if (!d) throw new Error("photo not found");
    const img = a.include_image !== false ? await previewOrRequest(deps, ctx, d.row) : null;
    return { body: d.body, images: img ? [img] : [] };
  });

  tool("view_photos", { title: "View photos", description: "Look at up to 12 photos as one captioned contact sheet. Tile #N matches the Nth uuid.", input: z.object({ uuids: z.array(uuid).min(1).max(12) }) }, async (a, ctx) => {
    const list = await rowsByUuid(db, a.uuids);
    return { body: { tiles: list.map((p, i) => ({ n: i + 1, ...summarize(p, ctx) })) }, images: await sheetFor(deps, ctx, list) };
  });

  tool("find_text", { title: "Find text in photos", description: "Search OCR text in receipts, documents and screenshots (amounts, codes, names). Returns snippets.", input: z.object({ query: z.string().min(1), from: isoDate.optional(), to: isoDate.optional(), limit: z.number().int().max(50).optional() }) }, async (a, ctx) => ({
    body: { results: await findText(ctx, a) },
  }));

  tool("where_was_i", { title: "Where was I", description: "Estimate where the owner was at a moment from the nearest geotagged photos before/after it, with gap and confidence. Naive times are read in local time.", input: z.object({ time: z.string().describe("ISO time, e.g. 2025-06-01T14:00 or with offset") }) }, async (a, ctx) => ({
    body: await whereWasI(ctx, a.time),
  }));

  tool("get_timeline", { title: "Timeline of a day", description: "Cluster a day's photos into visits (place, start/end local time, duration, top photos).", input: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), view: z.boolean().optional() }) }, async (a, ctx) => {
    const t = await timeline(ctx, a.date);
    const top = await rowsByUuid(db, t.visits.flatMap((v) => v.top_photos.slice(0, 1)).slice(0, 12));
    return { body: t, images: a.view ? await sheetFor(deps, ctx, top) : [] };
  });

  tool("suggest_post_photos", {
    title: "Suggest photos for a post",
    description: "Pick 8-12 post-worthy photos (no screenshots/docs/receipts/sensitive/already-used), ranked by aesthetic score, favorites, the owner being in it, and variety, with reasons, consent flags and a contact sheet.",
    input: searchInput.omit({ sort: true, cursor: true, limit: true, collapse_similar: true, view: true }).extend({
      count: z.number().int().min(8).max(12).optional(),
      purpose: z.string().optional().describe("e.g. 'LinkedIn post about my hackathon win'"),
      prefer_me: z.boolean().optional(),
      include_videos: z.boolean().optional(),
      allow_recently_used: z.boolean().optional(),
    }),
  }, async (a, ctx) => {
    const res = await suggestPostPhotos(ctx, a);
    return { body: res, images: await sheetFor(deps, ctx, res.rows) };
  });

  tool("list_albums", { title: "List albums", description: "Albums with photo counts.", input: z.object({}) }, async () => ({
    body: {
      albums: (
        await rows<{ album: string; n: number }>(db, sql`SELECT x AS album, count(*)::int AS n FROM photos, unnest(albums) x WHERE excluded = false GROUP BY x ORDER BY n DESC`)
      ).map((r) => ({ album: r.album, count: Number(r.n) })),
    },
  }));

  tool("list_people", { title: "List people", description: "Named people (from Photos' People album) with photo counts and date range.", input: z.object({}) }, async (_a, ctx) => ({
    body: {
      me: ctx.mePerson,
      people: (
        await rows<{ person: string; n: number; first: string; last: string }>(
          db,
          sql`SELECT x AS person, count(*)::int AS n, min(taken_at) AS first, max(taken_at) AS last FROM photos, unnest(persons) x WHERE x <> '_UNKNOWN_' AND excluded = false GROUP BY x ORDER BY n DESC`,
        )
      ).map((r) => ({ person: r.person, count: Number(r.n), first: new Date(r.first).toISOString().slice(0, 10), last: new Date(r.last).toISOString().slice(0, 10) })),
    },
  }));

  tool("library_stats", { title: "Library stats", description: "Counts by kind, year, location source, text, receipts.", input: z.object({}) }, async () => {
    const [c] = await rows<Record<string, number>>(
      db,
      sql`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE 'video' = ANY(kinds))::int AS videos,
        count(*) FILTER (WHERE 'screenshot' = ANY(kinds))::int AS screenshots,
        count(*) FILTER (WHERE 'selfie' = ANY(kinds))::int AS selfies,
        count(*) FILTER (WHERE favorite)::int AS favorites,
        count(*) FILTER (WHERE location_source = 'gps')::int AS geotagged,
        count(*) FILTER (WHERE location_source = 'inferred')::int AS location_inferred,
        count(*) FILTER (WHERE preview_key IS NOT NULL)::int AS with_preview,
        count(*) FILTER (WHERE sensitive)::int AS sensitive,
        count(*) FILTER (WHERE excluded)::int AS excluded,
        min(taken_at) AS oldest, max(taken_at) AS newest FROM photos`,
    );
    const years = await rows<{ y: number; n: number }>(db, sql`SELECT extract(year FROM taken_at)::int AS y, count(*)::int AS n FROM photos GROUP BY 1 ORDER BY 1`);
    const [t] = await rows<{ n: number }>(db, sql`SELECT count(*)::int AS n FROM photo_text`);
    const [r] = await rows<{ n: number }>(db, sql`SELECT count(*)::int AS n FROM receipts`);
    return { body: { ...c, with_text: Number(t?.n ?? 0), receipts: Number(r?.n ?? 0), by_year: Object.fromEntries(years.map((x) => [x.y, Number(x.n)])) } };
  });

  tool("sync_status", { title: "Sync status", description: "When the Mac agent last synced, recent runs, pending original requests. Flags a stale agent.", input: z.object({}) }, async () => {
    const devs = await db.select({ name: devices.name, last_seen: devices.lastSeenAt, revoked: devices.revokedAt }).from(devices);
    const runs = await db.select().from(syncRuns).orderBy(desc(syncRuns.startedAt)).limit(5);
    const pending = await db.select({ id: originalRequests.id, status: originalRequests.status }).from(originalRequests).where(inArray(originalRequests.status, ["pending", "uploading"]));
    const lastSeen = devs.map((d) => d.last_seen?.getTime() ?? 0).reduce((a, b) => Math.max(a, b), 0);
    const staleH = lastSeen ? (deps.now().getTime() - lastSeen) / 3600_000 : null;
    return {
      body: {
        devices: devs,
        stale: staleH === null || staleH > 2,
        hours_since_agent_seen: staleH === null ? null : Math.round(staleH * 10) / 10,
        recent_runs: runs.map((r) => ({ started: r.startedAt, finished: r.finishedAt, status: r.status, upserts: r.upserts, tombstones: r.tombstones, previews: r.previews })),
        pending_originals: pending.length,
      },
    };
  });

  const cropSchema = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().gt(0).max(1), h: z.number().gt(0).max(1) });

  tool("request_original", { title: "Request full-resolution original", description: "Ask the Mac to export the full-res photo (downloads from iCloud if needed). Ready in ~1-3 min; then call get_original. Location/EXIF stripped by default. Optional crop from crop_for_platform.", input: z.object({ uuid, strip_location: z.boolean().optional(), crop: cropSchema.optional() }), write: true }, async (a) => ({
    body: { ...(await requestOriginal(deps, a.uuid, { stripLocation: a.strip_location, crop: a.crop ?? null })), note: "The Mac agent polls every minute. Call get_original in 1-3 minutes." },
  }));

  tool("get_original", { title: "Get original", description: "Status of a full-res request; when ready, returns the image (downscaled for viewing) and a download link valid until it is deleted (24 h).", input: z.object({ id_or_uuid: z.string() }) }, async (a) => {
    const r = await latestOriginalFor(deps, a.id_or_uuid);
    if (!r) throw new Error("no original request found; call request_original first");
    if (r.status !== "ready" || !r.blobKey) return { body: { id: r.id, uuid: r.uuid, status: r.status, error: r.error } };
    let img = await deps.blob.get(r.blobKey);
    if (!img) return { body: { id: r.id, status: "missing" } };
    if (r.crop) img = await applyCrop(img, r.crop);
    return {
      body: { id: r.id, uuid: r.uuid, status: "ready", bytes: r.bytes, cropped: !!r.crop, location_stripped: r.stripLocation, expires_at: r.expiresAt, download_url: downloadLink(deps, r.id, r.expiresAt!) },
      images: [await fitForClaude(img)],
    };
  });

  tool("mark_used", { title: "Mark photos used", description: "Record that photos were used in a post so they aren't suggested again.", input: z.object({ uuids: z.array(uuid).min(1).max(50), platform: z.string().default("linkedin"), note: z.string().optional() }), write: true }, async (a) => {
    await db.insert(postUsage).values(a.uuids.map((u) => ({ uuid: u, platform: a.platform, note: a.note ?? null })));
    return { body: { marked: a.uuids.length } };
  });

  tool("unmark_used", { title: "Undo mark used", description: "Remove post-usage marks for photos.", input: z.object({ uuids: z.array(uuid).min(1).max(50) }), write: true }, async (a) => {
    await db.delete(postUsage).where(inArray(postUsage.uuid, a.uuids));
    return { body: { unmarked: a.uuids.length } };
  });

  tool("exclude_photo", { title: "Exclude photo", description: "Hide a photo from all searches and suggestions (server-side only; the Photos library is untouched). Undo with include_photo.", input: z.object({ uuid, reason: z.string().optional() }), write: true }, async (a) => {
    await db.update(photos).set({ excluded: true, excludedReason: a.reason ?? null }).where(eq(photos.uuid, a.uuid));
    return { body: { excluded: a.uuid } };
  });

  tool("include_photo", { title: "Undo exclude", description: "Make an excluded photo visible again.", input: z.object({ uuid }), write: true }, async (a) => {
    await db.update(photos).set({ excluded: false, excludedReason: null }).where(eq(photos.uuid, a.uuid));
    return { body: { included: a.uuid } };
  });

  tool("list_exclusions", { title: "List exclusions", description: "Photos excluded via exclude_photo.", input: z.object({}) }, async (_a, ctx) => {
    const list = await db.select().from(photos).where(eq(photos.excluded, true)).limit(200);
    return { body: { excluded: list.map((p) => ({ ...summarize(p, ctx), reason: p.excludedReason })) } };
  });

  // ---- QoL: posting ----
  tool("crop_for_platform", { title: "Crop for platform", description: "Face-aware crops for LinkedIn (1.91:1, 4:5), X (16:9), square, story. Returns crop boxes (pass one to request_original) and a preview sheet.", input: z.object({ uuid, platforms: z.array(z.enum(Object.keys(PLATFORM_ASPECTS) as [string, ...string[]])).optional() }) }, async (a, ctx) => {
    const [p] = await rowsByUuid(db, [a.uuid]);
    if (!p) throw new Error("photo not found");
    const preview = await previewOrRequest(deps, ctx, p);
    if (!preview) throw new Error("preview requested from the Mac; try again in about a minute");
    const sharp = (await import("sharp")).default;
    const meta = await sharp(preview).metadata();
    const plats = a.platforms ?? ["linkedin_landscape", "linkedin_portrait", "x_landscape", "square"];
    const crops = plats.map((k) => ({ platform: k, aspect: PLATFORM_ASPECTS[k]!, crop: computeCrop(p.faces, p.width ?? meta.width!, p.height ?? meta.height!, PLATFORM_ASPECTS[k]!) }));
    const images = await Promise.all(crops.map((c) => applyCrop(preview, c.crop)));
    const sheet = await contactSheet(deps.blob, crops.map((c, i) => ({ previewKey: null, image: images[i], caption: c.platform })));
    return { body: { uuid: a.uuid, crops }, images: [sheet] };
  });

  tool("save_shortlist", { title: "Save shortlist", description: "Save photos to a named shortlist that persists across chats (mode add or replace).", input: z.object({ name: z.string().min(1).max(80), uuids: z.array(uuid).min(1).max(100), mode: z.enum(["add", "replace"]).default("add"), note: z.string().optional() }), write: true }, async (a) => {
    const now = deps.now();
    await db.insert(shortlists).values({ name: a.name, note: a.note ?? null }).onConflictDoUpdate({ target: shortlists.name, set: { updatedAt: now, ...(a.note ? { note: a.note } : {}) } });
    if (a.mode === "replace") await db.delete(shortlistItems).where(eq(shortlistItems.name, a.name));
    const [{ m } = { m: 0 }] = await db.select({ m: sql<number>`coalesce(max(position), 0)::int` }).from(shortlistItems).where(eq(shortlistItems.name, a.name));
    const existing = (await rowsByUuid(db, a.uuids)).map((p) => p.uuid);
    if (existing.length)
      await db.insert(shortlistItems).values(existing.map((u, i) => ({ name: a.name, uuid: u, position: Number(m) + i + 1 }))).onConflictDoNothing();
    return { body: { name: a.name, added: existing.length, missing: a.uuids.filter((u) => !existing.includes(u)) } };
  });

  tool("get_shortlist", { title: "Get shortlist", description: "Photos in a shortlist, with a contact sheet.", input: z.object({ name: z.string(), view: z.boolean().optional() }) }, async (a, ctx) => {
    const [s] = await db.select().from(shortlists).where(eq(shortlists.name, a.name));
    if (!s) throw new Error("no such shortlist");
    const items = await db.select().from(shortlistItems).where(eq(shortlistItems.name, a.name)).orderBy(asc(shortlistItems.position));
    const list = await rowsByUuid(db, items.map((i) => i.uuid));
    return { body: { name: s.name, note: s.note, photos: list.map((p, i) => ({ n: i + 1, ...summarize(p, ctx) })) }, images: a.view === false ? [] : await sheetFor(deps, ctx, list) };
  });

  tool("list_shortlists", { title: "List shortlists", description: "All saved shortlists.", input: z.object({}) }, async () => ({
    body: {
      shortlists: await rows(db, sql`SELECT s.name, s.note, s.updated_at, count(i.uuid)::int AS count FROM shortlists s LEFT JOIN shortlist_items i ON i.name = s.name GROUP BY s.name ORDER BY s.updated_at DESC`),
    },
  }));

  tool("delete_shortlist", { title: "Delete shortlist", description: "Delete a shortlist (photos are untouched).", input: z.object({ name: z.string() }), write: true }, async (a) => {
    await db.delete(shortlists).where(eq(shortlists.name, a.name));
    return { body: { deleted: a.name } };
  });

  tool("find_similar", { title: "Find similar photos", description: "Near-duplicates and burst siblings of a photo (perceptual hash), plus shots from the same moment.", input: z.object({ uuid, view: z.boolean().optional() }) }, async (a, ctx) => {
    const [p] = await rowsByUuid(db, [a.uuid]);
    if (!p) throw new Error("photo not found");
    const window = await db
      .select()
      .from(photos)
      .where(and(eq(photos.excluded, false), sql`photos.taken_at BETWEEN ${new Date(p.takenAt.getTime() - 6 * 3600_000).toISOString()}::timestamptz AND ${new Date(p.takenAt.getTime() + 6 * 3600_000).toISOString()}::timestamptz`, sql`photos.uuid <> ${p.uuid}`));
    const all = p.dhash
      ? await rows<{ uuid: string; dhash: string }>(db, sql`SELECT uuid, dhash FROM photos WHERE dhash IS NOT NULL AND excluded = false AND uuid <> ${p.uuid}`)
      : [];
    const near = all.map((x) => ({ uuid: x.uuid, d: hamming(p.dhash, x.dhash) })).filter((x) => x.d <= 12).sort((x, y) => x.d - y.d).slice(0, 24);
    const nearRows = await rowsByUuid(db, near.map((n) => n.uuid));
    const moment = window.filter((w) => Math.abs(w.takenAt.getTime() - p.takenAt.getTime()) < 30 * 60_000 && !near.some((n) => n.uuid === w.uuid)).slice(0, 12);
    return {
      body: {
        near_duplicates: nearRows.map((r, i) => ({ ...summarize(r, ctx), distance: near[i]!.d })),
        same_moment: moment.map((r) => summarize(r, ctx)),
      },
      images: a.view ? await sheetFor(deps, ctx, [p, ...nearRows].slice(0, 12)) : [],
    };
  });

  tool("get_photo_story", { title: "Photo story", description: "Context for writing about a photo: the visit it belongs to, the day's timeline, nearby shots, trip, people, labels, OCR and notes.", input: z.object({ uuid }) }, async (a, ctx) => {
    const d = await photoDetail(ctx, a.uuid);
    if (!d) throw new Error("photo not found");
    const day = localDate(d.row.takenAt, d.row.tzOffsetMin);
    const dayPhotos = await photosOnLocalDay(ctx, day);
    const visits = clusterVisits(dayPhotos, ctx);
    const visit = visits.find((v) => v.top_photos.includes(a.uuid)) ?? visits.find((v) => v.start <= d.body.local_time && v.end >= d.body.local_time) ?? null;
    const nearby = dayPhotos.filter((p) => p.uuid !== a.uuid && Math.abs(p.takenAt.getTime() - d.row.takenAt.getTime()) < 2 * 3600_000).slice(0, 15);
    const trip = (await listTrips(ctx)).trips.find((t) => day >= t.start && day <= t.end) ?? null;
    return { body: { photo: d.body, day, visit, day_visits: visits.map((v) => ({ start: v.start, end: v.end, place: v.place })), nearby: nearby.map((p) => summarize(p, ctx)), trip } };
  });

  // ---- QoL: memory ----
  tool("list_trips", { title: "List trips", description: "Trips detected automatically (days spent > 80 km from home).", input: z.object({ from: isoDate.optional(), to: isoDate.optional(), min_km: z.number().optional() }) }, async (a) => ({
    body: await listTrips(await loadCtx(db), a.from, a.to, a.min_km),
  }));

  tool("get_trip", { title: "Get trip", description: "One trip's details and highlight photos (contact sheet). id = trip start date, or any date inside it.", input: z.object({ id: z.string(), view: z.boolean().optional() }) }, async (a, ctx) => {
    const t = await getTrip(ctx, a.id);
    if (!t) throw new Error("no trip covers that date");
    return { body: t, images: a.view === false ? [] : await sheetFor(deps, ctx, t.rows) };
  });

  tool("on_this_day", { title: "On this day", description: "Best photos from this date in previous years.", input: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), window_days: z.number().int().min(0).max(7).optional(), view: z.boolean().optional() }) }, async (a, ctx) => {
    const date = a.date ?? deps.now().toISOString().slice(0, 10);
    const r = await onThisDay(ctx, date, a.window_days ?? 1);
    return { body: { date, ...r }, images: a.view === false ? [] : await sheetFor(deps, ctx, r.rows) };
  });

  tool("recap", { title: "Recap", description: "Month/year in review: counts, places, people, trips, highlight photos.", input: z.object({ from: isoDate, to: isoDate, view: z.boolean().optional() }) }, async (a, ctx) => {
    const r = await recap(ctx, a.from, a.to);
    return { body: r, images: a.view === false ? [] : await sheetFor(deps, ctx, r.rows) };
  });

  tool("places_visited", { title: "Places visited", description: "Cities/countries with photo counts and first/last dates in a range.", input: z.object({ from: isoDate.optional(), to: isoDate.optional() }) }, async (a, ctx) => ({
    body: { places: await placesVisited(ctx, a.from, a.to) },
  }));

  tool("list_receipts", { title: "List receipts", description: "Receipts found in photos with merchant, total and date parsed from OCR (verify with get_photo/view_photos).", input: z.object({ from: isoDate.optional(), to: isoDate.optional(), merchant: z.string().optional(), min_total: z.number().optional(), max_total: z.number().optional(), limit: z.number().int().max(100).optional() }) }, async (a, ctx) => {
    const conds = [eq(photos.excluded, false)];
    if (a.from) conds.push(gte(photos.takenAt, new Date(a.from)));
    if (a.to) conds.push(sql`${photos.takenAt} <= ${new Date(`${a.to.slice(0, 10)}T23:59:59Z`).toISOString()}::timestamptz`);
    if (a.merchant) conds.push(sql`(${receipts.merchant} ILIKE ${`%${a.merchant}%`} OR EXISTS (SELECT 1 FROM photo_text t WHERE t.uuid = photos.uuid AND t.text ILIKE ${`%${a.merchant}%`}))`);
    if (a.min_total !== undefined) conds.push(gte(receipts.totalCents, Math.round(a.min_total * 100)));
    if (a.max_total !== undefined) conds.push(sql`${receipts.totalCents} <= ${Math.round(a.max_total * 100)}`);
    const list = await db.select().from(receipts).innerJoin(photos, eq(photos.uuid, receipts.uuid)).where(and(...conds)).orderBy(desc(photos.takenAt)).limit(a.limit ?? 50);
    return {
      body: {
        receipts: list.map((r) => ({ ...summarize(r.photos, ctx), merchant: r.receipts.merchant, total: r.receipts.totalCents == null ? null : r.receipts.totalCents / 100, currency: r.receipts.currency, receipt_date: r.receipts.receiptDate, confidence: r.receipts.confidence })),
      },
    };
  });

  // ---- QoL: places & trust ----
  tool("set_place_alias", { title: "Name a place", description: "Name a place (e.g. home, office). Photos inside a 'home' alias never reveal coordinates.", input: z.object({ name: z.string().min(1).max(40), lat: z.number(), lon: z.number(), radius_m: z.number().int().min(50).max(5000).optional(), is_home: z.boolean().optional() }), write: true }, async (a) => {
    const v = { lat: a.lat, lon: a.lon, radiusM: a.radius_m ?? 250, isHome: a.is_home ?? a.name.toLowerCase() === "home" };
    await db.insert(placeAliases).values({ name: a.name, ...v }).onConflictDoUpdate({ target: placeAliases.name, set: v });
    return { body: { saved: a.name, ...v } };
  });

  tool("list_place_aliases", { title: "List place names", description: "Named places.", input: z.object({}) }, async () => ({
    body: { aliases: (await db.select().from(placeAliases)).map((a) => (a.isHome ? { name: a.name, is_home: true, radius_m: a.radiusM } : a)) },
  }));

  tool("delete_place_alias", { title: "Delete place name", description: "Remove a named place.", input: z.object({ name: z.string() }), write: true }, async (a) => {
    await db.delete(placeAliases).where(eq(placeAliases.name, a.name));
    return { body: { deleted: a.name } };
  });

  tool("note_photo", { title: "Note a photo", description: "Attach a fact to a photo (e.g. 'HackTX 2025 winning team'). Notes are searchable and shown in get_photo.", input: z.object({ uuid, note: z.string().min(1).max(1000) }), write: true }, async (a) => {
    await db.insert(photoNotes).values({ uuid: a.uuid, note: a.note });
    await db.execute(sql`UPDATE photos SET notes_text = (SELECT string_agg(note, ' ') FROM photo_notes WHERE uuid = ${a.uuid}) WHERE uuid = ${a.uuid}`);
    await refreshSearchText(db, [a.uuid]);
    return { body: { noted: a.uuid } };
  });

  tool("recent_activity", { title: "Recent activity", description: "What Claude has searched and looked at recently (access log, kept 90 days).", input: z.object({ limit: z.number().int().max(200).optional() }) }, async (a) => ({
    body: {
      activity: (await db.select().from(accessLog).orderBy(desc(accessLog.at)).limit(a.limit ?? 50)).map((r) => ({ at: r.at, tool: r.tool, args: r.args, photos: r.photoUuids.length })),
    },
  }));
}
