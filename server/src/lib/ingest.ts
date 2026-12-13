import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import sharp from "sharp";
import { z } from "zod";
import type { AppDeps } from "@/deps";
import { pgArray, rows, type Db } from "@/db/client";
import { devices, photos, photoText, receipts, settings, syncRuns, originalRequests } from "@/db/schema";
import { hamming } from "./geo";
import { parseReceipt } from "./receipts";
import { redact } from "./redact";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function newDeviceToken(): string {
  return `pst_${randomBytes(32).toString("base64url")}`;
}

export async function createDevice(db: Db, name: string): Promise<{ id: string; token: string }> {
  const token = newDeviceToken();
  const id = randomUUID();
  await db.insert(devices).values({ id, name, tokenSha256: sha256(token), scope: "ingest" });
  return { id, token };
}

/** Bearer device token -> device (ingest scope only). */
export async function authenticateDevice(db: Db, req: Request, now: Date) {
  const m = (req.headers.get("authorization") ?? "").match(/^Bearer (pst_[A-Za-z0-9_-]{20,})$/);
  if (!m) return null;
  const [device] = await db
    .select()
    .from(devices)
    .where(and(eq(devices.tokenSha256, sha256(m[1]!)), isNull(devices.revokedAt)));
  if (!device || device.scope !== "ingest") return null;
  await db.update(devices).set({ lastSeenAt: now }).where(eq(devices.id, device.id));
  return device;
}

const faceSchema = z.object({ name: z.string().nullable(), cx: z.number(), cy: z.number(), s: z.number() });
const placeSchema = z
  .object({
    name: z.string().nullish(),
    city: z.string().nullish(),
    state: z.string().nullish(),
    country: z.string().nullish(),
    country_code: z.string().nullish(),
    address: z.string().nullish(),
  })
  .nullish();

const normName = (s: string) => s.replace(/\s+/g, " ").trim();

export const photoRecord = z.object({
  uuid: z.string().min(8).max(64),
  hexdigest: z.string().min(1).max(128),
  taken_at: z.iso.datetime({ offset: true }),
  tz_offset_min: z.number().int().nullish(),
  added_at: z.iso.datetime({ offset: true }).nullish(),
  lat: z.number().min(-90).max(90).nullish(),
  lon: z.number().min(-180).max(180).nullish(),
  place: placeSchema,
  labels: z.array(z.string()).default([]),
  search_info: z.record(z.string(), z.unknown()).nullish(),
  persons: z.array(z.string()).default([]).transform((xs) => xs.map(normName).filter(Boolean)),
  albums: z.array(z.string()).default([]),
  favorite: z.boolean().default(false),
  title: z.string().nullish(),
  description: z.string().nullish(),
  keywords: z.array(z.string()).default([]),
  kind: z.enum(["photo", "video", "screenshot", "selfie", "live", "burst"]),
  kinds: z.array(z.string()).default([]),
  is_document: z.boolean().default(false),
  scores: z.record(z.string(), z.number()).nullish(),
  camera: z.string().nullish(),
  camera_make: z.string().nullish(),
  cloud_only: z.boolean().default(false),
  width: z.number().int().nullish(),
  height: z.number().int().nullish(),
  duration_sec: z.number().nullish(),
  faces: z.array(faceSchema).default([]),
  dhash: z
    .string()
    .regex(/^[0-9a-f]{16}$/)
    .nullish(),
  sensitive: z.boolean().default(false),
  text: z.object({ source: z.enum(["photos", "vision"]), text: z.string().max(20000) }).nullish(),
});
export type PhotoRecord = z.infer<typeof photoRecord>;

export const batchSchema = z.object({
  run_id: z.string().nullish(),
  upserts: z.array(photoRecord).max(500).default([]),
  tombstones: z.array(z.string()).max(2000).default([]),
});

/** Rebuilds the denormalized search_text (the tsvector is generated from it). */
export async function refreshSearchText(db: Db, uuids: string[]) {
  if (!uuids.length) return;
  await db.execute(sql`
    UPDATE photos SET search_text = concat_ws(' ',
      array_to_string(labels, ' '), place_text, title, description,
      array_to_string(keywords, ' '), array_to_string(persons, ' '),
      array_to_string(albums, ' '), array_to_string(kinds, ' '), notes_text)
    WHERE uuid = ANY(${pgArray(uuids)}::text[])`);
}

/** Photos without GPS (e.g. Sony a6400) borrow location from the nearest GPS photo within 3 h. */
export async function inferLocations(db: Db, times: Date[]): Promise<string[]> {
  if (!times.length) return [];
  const iso = times.map((t) => t.toISOString());
  const updated = await rows<{ uuid: string }>(
    db,
    sql`
    WITH targets AS (
      SELECT p.uuid, p.taken_at FROM photos p
      WHERE p.location_source <> 'gps' AND NOT ('screenshot' = ANY(p.kinds))
        AND EXISTS (SELECT 1 FROM unnest(${pgArray(iso)}::timestamptz[]) t
                    WHERE p.taken_at BETWEEN t - interval '3 hours' AND t + interval '3 hours')
    ), best AS (
      SELECT t.uuid AS target, g.uuid AS src, g.lat, g.lon, g.place, g.place_text, g.gap
      FROM targets t LEFT JOIN LATERAL (
        SELECT g.uuid, g.lat, g.lon, g.place, g.place_text,
               abs(extract(epoch FROM g.taken_at - t.taken_at)) / 60 AS gap
        FROM photos g
        WHERE g.location_source = 'gps'
          AND g.taken_at BETWEEN t.taken_at - interval '3 hours' AND t.taken_at + interval '3 hours'
        ORDER BY abs(extract(epoch FROM g.taken_at - t.taken_at)) LIMIT 1
      ) g ON true
    )
    UPDATE photos p SET
      lat = b.lat, lon = b.lon, place = b.place, place_text = coalesce(b.place_text, ''),
      location_source = CASE WHEN b.src IS NULL THEN 'none' ELSE 'inferred' END,
      inferred_from = b.src, inferred_gap_min = round(b.gap)::int
    FROM best b WHERE p.uuid = b.target
    RETURNING p.uuid`,
  );
  return updated.map((r) => r.uuid);
}

/** Groups bursts / near-duplicates (dhash Hamming <= 10, within 2 min). dup_group = best member's uuid. */
export async function regroupDuplicates(db: Db, times: Date[]) {
  if (!times.length) return;
  const iso = times.map((t) => t.toISOString());
  const list = await rows<{ uuid: string; taken_at: string | Date; dhash: string | null; score: number | null }>(
    db,
    sql`SELECT uuid, taken_at, dhash, score_overall AS score FROM photos p
        WHERE EXISTS (SELECT 1 FROM unnest(${pgArray(iso)}::timestamptz[]) t
                      WHERE p.taken_at BETWEEN t - interval '10 minutes' AND t + interval '10 minutes')
        ORDER BY taken_at`,
  );
  const parent = list.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  for (let i = 0; i < list.length; i++) {
    const ti = new Date(list[i]!.taken_at).getTime();
    for (let j = i + 1; j < list.length; j++) {
      if (new Date(list[j]!.taken_at).getTime() - ti > 120_000) break;
      if (hamming(list[i]!.dhash, list[j]!.dhash) <= 10) parent[find(j)] = find(i);
    }
  }
  const groups = new Map<number, number[]>();
  list.forEach((_, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), i]));
  const uuids: string[] = [];
  const values: (string | null)[] = [];
  for (const members of groups.values()) {
    const best = members.reduce((a, b) => ((list[b]!.score ?? 0) > (list[a]!.score ?? 0) ? b : a));
    for (const m of members) {
      uuids.push(list[m]!.uuid);
      values.push(members.length > 1 ? list[best]!.uuid : null);
    }
  }
  if (uuids.length)
    await db.execute(sql`UPDATE photos p SET dup_group = v.g
      FROM unnest(${pgArray(uuids)}::text[], ${pgArray(values)}::text[]) AS v(u, g) WHERE p.uuid = v.u`);
}

function placeText(p: PhotoRecord["place"]): string {
  if (!p) return "";
  return [p.name, p.address, p.city, p.state, p.country].filter(Boolean).join(", ");
}

export async function deletePhotos(deps: AppDeps, uuids: string[]) {
  if (!uuids.length) return 0;
  const existing = await deps.db
    .select({ uuid: photos.uuid, previewKey: photos.previewKey })
    .from(photos)
    .where(inArray(photos.uuid, uuids));
  const originals = await deps.db
    .select({ key: originalRequests.blobKey })
    .from(originalRequests)
    .where(inArray(originalRequests.uuid, uuids));
  const keys = [...existing.map((e) => e.previewKey), ...originals.map((o) => o.key)].filter((k): k is string => !!k);
  await deps.blob.del(keys);
  await deps.db.delete(photos).where(inArray(photos.uuid, uuids));
  return existing.length;
}

export async function applyBatch(deps: AppDeps, raw: unknown) {
  const batch = batchSchema.parse(raw);
  const { db } = deps;
  const now = deps.now();
  for (const r of batch.upserts) {
    const lat = r.lat ?? null;
    const lon = r.lon ?? null;
    const hasGps = lat !== null && lon !== null;
    const values = {
      uuid: r.uuid,
      hexdigest: r.hexdigest,
      takenAt: new Date(r.taken_at),
      tzOffsetMin: r.tz_offset_min ?? null,
      addedAt: r.added_at ? new Date(r.added_at) : null,
      lat,
      lon,
      locationSource: hasGps ? "gps" : "none",
      inferredFrom: null,
      inferredGapMin: null,
      place: hasGps ? (r.place ?? null) : null,
      placeText: hasGps ? placeText(r.place) : "",
      labels: r.labels,
      searchInfo: r.search_info ?? null,
      persons: r.persons,
      albums: r.albums,
      favorite: r.favorite,
      title: r.title ?? null,
      description: r.description ?? null,
      keywords: r.keywords,
      kind: r.kind,
      kinds: [...new Set([r.kind, ...r.kinds])],
      isDocument: r.is_document,
      scores: r.scores ?? null,
      scoreOverall: r.scores?.overall ?? null,
      camera: r.camera ?? null,
      cameraMake: r.camera_make ?? null,
      cloudOnly: r.cloud_only,
      width: r.width ?? null,
      height: r.height ?? null,
      durationSec: r.duration_sec ?? null,
      faces: r.faces,
      dhash: r.dhash ?? null,
      sensitive: r.sensitive,
      updatedAt: now,
    };
    const { uuid: _u, ...set } = values;
    await db.insert(photos).values(values).onConflictDoUpdate({ target: photos.uuid, set });

    // Sensitive photos (IDs, passports, cards) never keep text or a preview.
    const text = !r.sensitive && r.text?.text.trim() ? redact(r.text.text) : null;
    if (text) {
      await db
        .insert(photoText)
        .values({ uuid: r.uuid, source: r.text!.source, text })
        .onConflictDoUpdate({ target: photoText.uuid, set: { source: r.text!.source, text } });
      const hint =
        r.labels.includes("Receipt") ||
        JSON.stringify(r.search_info?.document_types ?? []).includes("Receipt");
      const parsed = parseReceipt(text, hint, r.place?.country_code ?? null);
      if (parsed) {
        await db
          .insert(receipts)
          .values({ uuid: r.uuid, ...parsed })
          .onConflictDoUpdate({ target: receipts.uuid, set: parsed });
      } else await db.delete(receipts).where(eq(receipts.uuid, r.uuid));
    } else {
      await db.delete(photoText).where(eq(photoText.uuid, r.uuid));
      await db.delete(receipts).where(eq(receipts.uuid, r.uuid));
    }
    if (r.sensitive) {
      const [row] = await db.select({ k: photos.previewKey }).from(photos).where(eq(photos.uuid, r.uuid));
      if (row?.k) {
        await deps.blob.del([row.k]);
        await db.update(photos).set({ previewKey: null }).where(eq(photos.uuid, r.uuid));
      }
    }
  }
  const deleted = await deletePhotos(deps, batch.tombstones);
  const times = batch.upserts.map((r) => new Date(r.taken_at));
  const inferred = await inferLocations(db, times);
  await regroupDuplicates(db, times);
  await refreshSearchText(db, [...batch.upserts.map((r) => r.uuid), ...inferred]);
  if (batch.run_id) {
    await db
      .update(syncRuns)
      .set({
        upserts: sql`${syncRuns.upserts} + ${batch.upserts.length}`,
        tombstones: sql`${syncRuns.tombstones} + ${batch.tombstones.length}`,
      })
      .where(eq(syncRuns.id, batch.run_id));
  }
  return { upserted: batch.upserts.length, deleted, inferred: inferred.length };
}

const MAX_PREVIEW = 300 * 1024;

/** Stores a preview, re-encoding it so no EXIF/GPS can survive even if the agent missed it. */
export async function storePreview(
  deps: AppDeps,
  uuid: string,
  body: Buffer,
  runId?: string | null,
  opts: { cache?: boolean; replace?: boolean } = {},
) {
  if (body.length === 0 || body.length > MAX_PREVIEW) return { status: 413, error: "preview too large" };
  const [p] = await deps.db.select().from(photos).where(eq(photos.uuid, uuid));
  if (!p) return { status: 404, error: "unknown photo" };
  if (p.sensitive) return { status: 409, error: "sensitive photos never get previews" };
  let clean: Buffer;
  try {
    clean = await sharp(body).rotate().resize(512, 512, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
  } catch {
    return { status: 415, error: "not an image" };
  }
  if (opts.cache) {
    // On-demand preview: Postgres cache, no Blob write.
    const { storeCachedPreview } = await import("./previews");
    await storeCachedPreview(deps.db, uuid, clean);
    if (opts.replace && p.previewKey) {
      // A masked version replaces an older unmasked Blob preview: stop serving it and delete the object.
      await deps.db.update(photos).set({ previewKey: null }).where(eq(photos.uuid, uuid));
      await deps.blob.del([p.previewKey]).catch(() => undefined);
    }
    return { status: 200, key: "cache" };
  }
  const key = `previews/${uuid}.jpg`;
  await deps.blob.put(key, clean, "image/jpeg");
  await deps.db.update(photos).set({ previewKey: key }).where(eq(photos.uuid, uuid));
  if (runId) await deps.db.update(syncRuns).set({ previews: sql`${syncRuns.previews} + 1` }).where(eq(syncRuns.id, runId));
  return { status: 200, key };
}

export const TEXT_MAINTENANCE_VERSION = "3"; // bump when redaction or receipt parsing improves
export const PREVIEW_REDACTION_VERSION = 2;

/**
 * One-time upkeep when the rules improve: re-redacts all stored OCR text and re-parses receipts (bulk, chunked),
 * and drops cached previews made before the Mac agent started masking numbers in images.
 */
export async function maintenance(db: Db, agentVisualRedaction?: number) {
  const out = { text: 0, receipts: 0, cachePurged: false };
  const [v] = await db.select().from(settings).where(eq(settings.key, "text_maintenance_version"));
  if (v?.value !== TEXT_MAINTENANCE_VERSION) {
    const list = await rows<{ uuid: string; text: string; labels: string[]; search_info: Record<string, unknown> | null; place: { country_code?: string } | null }>(
      db,
      sql`SELECT t.uuid, t.text, p.labels, p.search_info, p.place FROM photo_text t JOIN photos p ON p.uuid = t.uuid`,
    );
    const changed = list.map((r) => ({ ...r, red: redact(r.text) })).filter((r) => r.red !== r.text);
    for (let i = 0; i < changed.length; i += 300) {
      const chunk = changed.slice(i, i + 300);
      await db.execute(sql`UPDATE photo_text t SET text = v.txt
        FROM unnest(${pgArray(chunk.map((c) => c.uuid))}::text[], ${pgArray(chunk.map((c) => c.red))}::text[]) AS v(u, txt)
        WHERE t.uuid = v.u`);
    }
    out.text = changed.length;
    const redacted = new Map(changed.map((c) => [c.uuid, c.red]));
    const parsed = list
      .map((r) => {
        const hint = r.labels.includes("Receipt") || JSON.stringify(r.search_info?.document_types ?? []).includes("Receipt");
        return { uuid: r.uuid, p: parseReceipt(redacted.get(r.uuid) ?? r.text, hint, r.place?.country_code ?? null) };
      })
      .filter((x): x is { uuid: string; p: NonNullable<ReturnType<typeof parseReceipt>> } => !!x.p);
    await db.execute(sql`DELETE FROM receipts`);
    for (let i = 0; i < parsed.length; i += 500)
      await db.insert(receipts).values(parsed.slice(i, i + 500).map((x) => ({ uuid: x.uuid, ...x.p })));
    out.receipts = parsed.length;
    await db
      .insert(settings)
      .values({ key: "text_maintenance_version", value: TEXT_MAINTENANCE_VERSION })
      .onConflictDoUpdate({ target: settings.key, set: { value: TEXT_MAINTENANCE_VERSION } });
  }
  if ((agentVisualRedaction ?? 0) >= PREVIEW_REDACTION_VERSION) {
    const [pv] = await db.select().from(settings).where(eq(settings.key, "preview_redaction_version"));
    if (pv?.value !== String(PREVIEW_REDACTION_VERSION)) {
      await db.execute(sql`DELETE FROM preview_cache`);
      await db.execute(sql`UPDATE photos SET preview_cached = false WHERE preview_cached`);
      await db
        .insert(settings)
        .values({ key: "preview_redaction_version", value: String(PREVIEW_REDACTION_VERSION) })
        .onConflictDoUpdate({ target: settings.key, set: { value: String(PREVIEW_REDACTION_VERSION) } });
      out.cachePurged = true;
    }
  }
  return out;
}

export async function startRun(
  db: Db,
  deviceId: string,
  meta: { me_person?: string | null; stats?: Record<string, unknown>; visual_redaction?: number },
) {
  await maintenance(db, meta.visual_redaction);
  const id = randomUUID();
  await db.insert(syncRuns).values({ id, deviceId, stats: meta.stats ?? null });
  if (meta.me_person !== undefined) {
    if (meta.me_person)
      await db
        .insert(settings)
        .values({ key: "me_person", value: meta.me_person })
        .onConflictDoUpdate({ target: settings.key, set: { value: meta.me_person } });
    else await db.delete(settings).where(eq(settings.key, "me_person"));
  }
  return id;
}

export async function finishRun(db: Db, id: string, status: string, stats: Record<string, unknown> | null, now: Date) {
  await db.update(syncRuns).set({ finishedAt: now, status, ...(stats ? { stats } : {}) }).where(eq(syncRuns.id, id));
}
