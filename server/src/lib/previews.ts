import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { AppDeps } from "@/deps";
import type { Db } from "@/db/client";
import { photos, previewCache, previewRequests } from "@/db/schema";
import type { PhotoRow } from "./photosQuery";

export const PREVIEW_CACHE_MAX = 3000;

/** Preview bytes from Blob (backfill) or the on-demand cache. Sensitive photos never have one. */
export async function previewBytes(deps: AppDeps, p: PhotoRow): Promise<Buffer | null> {
  if (p.sensitive) return null;
  if (p.previewKey) {
    const b = await deps.blob.get(p.previewKey);
    if (b) return b;
  }
  if (!p.previewCached) return null;
  const [c] = await deps.db.select().from(previewCache).where(eq(previewCache.uuid, p.uuid));
  return c ? Buffer.from(c.data, "base64") : null;
}

/** Asks the Mac agent for previews of these photos (it polls every ~30 s). */
export async function requestPreviews(db: Db, uuids: string[]) {
  if (!uuids.length) return;
  await db
    .insert(previewRequests)
    .values(uuids.map((uuid) => ({ uuid })))
    .onConflictDoNothing();
}

/** Newest first, so a few photos the Mac can't render never block new asks; asks older than a day are dropped. */
export async function pendingPreviewRequests(db: Db, limit = 24): Promise<string[]> {
  await db.delete(previewRequests).where(sql`${previewRequests.requestedAt} < now() - interval '1 day'`);
  const r = await db
    .select({ uuid: previewRequests.uuid })
    .from(previewRequests)
    .innerJoin(photos, eq(photos.uuid, previewRequests.uuid))
    .where(and(eq(photos.sensitive, false), sql`${photos.previewKey} IS NULL`, eq(photos.previewCached, false)))
    .orderBy(desc(previewRequests.requestedAt))
    .limit(limit);
  return r.map((x) => x.uuid);
}

/** Stores an on-demand preview in Postgres and keeps the cache bounded (oldest evicted). */
export async function storeCachedPreview(db: Db, uuid: string, jpeg: Buffer) {
  const data = jpeg.toString("base64");
  await db.insert(previewCache).values({ uuid, data }).onConflictDoUpdate({ target: previewCache.uuid, set: { data, createdAt: new Date() } });
  await db.update(photos).set({ previewCached: true }).where(eq(photos.uuid, uuid));
  await db.delete(previewRequests).where(eq(previewRequests.uuid, uuid));
  const evict = await db
    .select({ uuid: previewCache.uuid })
    .from(previewCache)
    .orderBy(desc(previewCache.createdAt))
    .offset(PREVIEW_CACHE_MAX);
  if (evict.length) {
    const ids = evict.map((e) => e.uuid);
    await db.delete(previewCache).where(inArray(previewCache.uuid, ids));
    await db.update(photos).set({ previewCached: false }).where(inArray(photos.uuid, ids));
  }
}
