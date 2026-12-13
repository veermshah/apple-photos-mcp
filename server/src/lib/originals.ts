import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import type { AppDeps } from "@/deps";
import { accessLog, originalRequests, photos } from "@/db/schema";
import type { Crop } from "@/images/sheet";

const TTL_MS = 24 * 3600_000;
export const MAX_ORIGINAL_BYTES = 80 * 1024 * 1024;

export async function requestOriginal(deps: AppDeps, uuid: string, opts: { stripLocation?: boolean; crop?: Crop | null }) {
  const [p] = await deps.db.select().from(photos).where(eq(photos.uuid, uuid));
  if (!p) throw new Error("unknown photo");
  if (p.sensitive || p.excluded) throw new Error("this photo is sensitive or excluded; originals are not available");
  const id = randomUUID();
  await deps.db.insert(originalRequests).values({ id, uuid, stripLocation: opts.stripLocation ?? true, crop: opts.crop ?? null });
  return { id, status: "pending" };
}

export async function pendingRequests(deps: AppDeps) {
  await expireOriginals(deps);
  // Requests stuck "uploading" for > 15 min go back to pending so the agent retries.
  await deps.db
    .update(originalRequests)
    .set({ status: "pending" })
    .where(
      and(eq(originalRequests.status, "uploading"), lt(originalRequests.createdAt, new Date(deps.now().getTime() - 15 * 60_000))),
    );
  return deps.db
    .select({ id: originalRequests.id, uuid: originalRequests.uuid, strip_location: originalRequests.stripLocation })
    .from(originalRequests)
    .where(eq(originalRequests.status, "pending"))
    .limit(10);
}

export async function uploadTarget(deps: AppDeps, id: string) {
  const [r] = await deps.db.select().from(originalRequests).where(eq(originalRequests.id, id));
  if (!r || (r.status !== "pending" && r.status !== "uploading")) return null;
  const key = `originals/${id}.jpg`;
  await deps.db.update(originalRequests).set({ status: "uploading", blobKey: key }).where(eq(originalRequests.id, id));
  return deps.blob.uploadDescriptor(key, {
    maxBytes: MAX_ORIGINAL_BYTES,
    contentType: "image/jpeg",
    fallbackUrl: `${deps.baseUrl}/api/ingest/originals/${id}/upload`,
    ttlDays: 1,
  });
}

export async function completeOriginal(deps: AppDeps, id: string, result: { ok: boolean; bytes?: number; error?: string }) {
  const now = deps.now();
  await deps.db
    .update(originalRequests)
    .set(
      result.ok
        ? { status: "ready", readyAt: now, expiresAt: new Date(now.getTime() + TTL_MS), bytes: result.bytes ?? null, error: null }
        : { status: "failed", error: (result.error ?? "unknown").slice(0, 500) },
    )
    .where(eq(originalRequests.id, id));
}

/** Deletes originals older than 24 h. Called by the daily cron and opportunistically on every agent poll. */
export async function expireOriginals(deps: AppDeps) {
  const now = deps.now();
  const old = await deps.db
    .select()
    .from(originalRequests)
    .where(
      or(
        and(eq(originalRequests.status, "ready"), lt(originalRequests.expiresAt, now)),
        and(inArray(originalRequests.status, ["pending", "uploading", "failed"]), lt(originalRequests.createdAt, new Date(now.getTime() - TTL_MS))),
      ),
    );
  if (!old.length) return 0;
  await deps.blob.del(old.map((o) => o.blobKey).filter((k): k is string => !!k));
  await deps.db
    .update(originalRequests)
    .set({ status: "expired", blobKey: null })
    .where(inArray(originalRequests.id, old.map((o) => o.id)));
  return old.length;
}

export async function pruneAccessLog(deps: AppDeps, days = 90) {
  await deps.db.delete(accessLog).where(lt(accessLog.at, new Date(deps.now().getTime() - days * 86400_000)));
}

export function signLink(secret: string, id: string, exp: number): string {
  return createHmac("sha256", secret).update(`${id}.${exp}`).digest("base64url");
}

export function verifyLink(secret: string, id: string, exp: number, sig: string, now: Date): boolean {
  if (!Number.isFinite(exp) || exp * 1000 < now.getTime()) return false;
  const a = Buffer.from(signLink(secret, id, exp));
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function downloadLink(deps: AppDeps, id: string, expiresAt: Date) {
  const exp = Math.floor(expiresAt.getTime() / 1000);
  return `${deps.baseUrl}/api/originals/${id}?exp=${exp}&sig=${signLink(deps.linkSecret, id, exp)}`;
}

export async function latestOriginalFor(deps: AppDeps, idOrUuid: string) {
  const [r] = await deps.db
    .select()
    .from(originalRequests)
    .where(or(eq(originalRequests.id, idOrUuid), eq(originalRequests.uuid, idOrUuid)))
    .orderBy(sql`${originalRequests.createdAt} DESC`)
    .limit(1);
  return r ?? null;
}
