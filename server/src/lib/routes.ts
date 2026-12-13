import { timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import type { AppDeps } from "@/deps";
import { originalRequests } from "@/db/schema";
import { applyBatch, authenticateDevice, finishRun, startRun, storePreview } from "./ingest";
import { pendingPreviewRequests } from "./previews";
import { completeOriginal, expireOriginals, MAX_ORIGINAL_BYTES, pendingRequests, pruneAccessLog, uploadTarget, verifyLink } from "./originals";

const unauthorized = () => Response.json({ error: "unauthorized" }, { status: 401 });

/** Wraps an ingest handler with device-token auth. Handlers are plain functions so tests can call them directly. */
export function ingest(handler: (deps: AppDeps, req: Request, deviceId: string, params: Record<string, string>) => Promise<Response>) {
  return async (deps: AppDeps, req: Request, params: Record<string, string> = {}) => {
    const device = await authenticateDevice(deps.db, req, deps.now());
    if (!device) return unauthorized();
    try {
      return await handler(deps, req, device.id, params);
    } catch (e) {
      const msg = (e as Error).message;
      return Response.json({ error: msg.slice(0, 2000) }, { status: (e as { issues?: unknown }).issues ? 400 : 500 });
    }
  };
}

export const runsRoute = ingest(async (deps, req, deviceId) => {
  const body = (await req.json()) as {
    action: "start" | "finish";
    run_id?: string;
    status?: string;
    me_person?: string | null;
    stats?: Record<string, unknown>;
    visual_redaction?: number;
  };
  if (body.action === "start") return Response.json({ run_id: await startRun(deps.db, deviceId, body) });
  if (!body.run_id) return Response.json({ error: "run_id required" }, { status: 400 });
  await finishRun(deps.db, body.run_id, body.status ?? "ok", body.stats ?? null, deps.now());
  return Response.json({ ok: true });
});

export const batchRoute = ingest(async (deps, req) => Response.json(await applyBatch(deps, await req.json())));

export const previewRoute = ingest(async (deps, req, _d, params) => {
  const q = new URL(req.url).searchParams;
  const r = await storePreview(deps, params.uuid!, Buffer.from(await req.arrayBuffer()), q.get("run_id"), { cache: q.get("cache") === "1", replace: q.get("replace") === "1" });
  return Response.json(r, { status: r.status });
});

/** Removes a photo's preview (Blob object + cache). Used when the Mac can't verify it is free of sensitive numbers. */
export const deletePreviewRoute = ingest(async (deps, _req, _d, params) => {
  const { photos, previewCache } = await import("@/db/schema");
  const [p] = await deps.db.select().from(photos).where(eq(photos.uuid, params.uuid!));
  if (!p) return Response.json({ ok: true });
  if (p.previewKey) await deps.blob.del([p.previewKey]).catch(() => undefined);
  await deps.db.delete(previewCache).where(eq(previewCache.uuid, p.uuid));
  await deps.db.update(photos).set({ previewKey: null, previewCached: false }).where(eq(photos.uuid, p.uuid));
  return Response.json({ ok: true, removed: p.uuid });
});

export const requestsRoute = ingest(async (deps) =>
  Response.json({ requests: await pendingRequests(deps), previews: await pendingPreviewRequests(deps.db) }),
);

export const tokenRoute = ingest(async (deps, _req, _d, params) => {
  const target = await uploadTarget(deps, params.id!);
  return target ? Response.json({ upload: target }) : Response.json({ error: "not pending" }, { status: 409 });
});

/** Fallback upload path (local dev / non-Vercel blob stores). */
export const uploadRoute = ingest(async (deps, req, _d, params) => {
  const [r] = await deps.db.select().from(originalRequests).where(eq(originalRequests.id, params.id!));
  if (!r || r.status !== "uploading" || !r.blobKey) return Response.json({ error: "not uploading" }, { status: 409 });
  const body = Buffer.from(await req.arrayBuffer());
  if (body.length > MAX_ORIGINAL_BYTES) return Response.json({ error: "too large" }, { status: 413 });
  await deps.blob.put(r.blobKey, body, "image/jpeg", { ttlDays: 1 });
  return Response.json({ ok: true });
});

export const completeRoute = ingest(async (deps, req, _d, params) => {
  const body = (await req.json()) as { ok: boolean; bytes?: number; error?: string };
  await completeOriginal(deps, params.id!, body);
  return Response.json({ ok: true });
});

export async function downloadRoute(deps: AppDeps, req: Request, id: string) {
  const u = new URL(req.url);
  if (!verifyLink(deps.linkSecret, id, Number(u.searchParams.get("exp")), u.searchParams.get("sig") ?? "", deps.now()))
    return new Response("link expired or invalid", { status: 403 });
  const [r] = await deps.db.select().from(originalRequests).where(eq(originalRequests.id, id));
  if (!r || r.status !== "ready" || !r.blobKey) return new Response("gone", { status: 410 });
  let img = await deps.blob.get(r.blobKey);
  if (!img) return new Response("gone", { status: 410 });
  if (r.crop) img = await (await import("@/images/sheet")).applyCrop(img, r.crop);
  return new Response(new Uint8Array(img), {
    headers: { "content-type": "image/jpeg", "content-disposition": `attachment; filename="${r.uuid}.jpg"`, "cache-control": "private, no-store" },
  });
}

function secretMatches(header: string | null, secret: string): boolean {
  const expected = Buffer.from(`Bearer ${secret}`);
  const got = Buffer.from(header ?? "");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export async function cronExpireRoute(deps: AppDeps, secret: string, req: Request) {
  if (!secretMatches(req.headers.get("authorization"), secret)) return new Response("unauthorized", { status: 401 });
  const expired = await expireOriginals(deps);
  await pruneAccessLog(deps);
  return Response.json({ expired });
}
