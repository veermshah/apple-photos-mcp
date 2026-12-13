import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { originalRequests, photos, photoText, receipts, settings } from "@/db/schema";
import { applyBatch, sha256 } from "@/lib/ingest";
import { downloadLink, expireOriginals, requestOriginal } from "@/lib/originals";
import { batchRoute, completeRoute, cronExpireRoute, downloadRoute, previewRoute, requestsRoute, runsRoute, tokenRoute, uploadRoute } from "@/lib/routes";
import { wipeAll } from "@/lib/wipe";
import { devices } from "@/db/schema";
import { FIXTURES, jpeg, makeDeps, rec, seeded } from "./helpers/fixtures";

const req = (url: string, token: string | null, init: RequestInit = {}) =>
  new Request(`https://photos.test${url}`, { ...init, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) } });

describe("device auth", () => {
  it("rejects missing or wrong tokens and stores only the hash", async () => {
    const { deps, token } = await seeded();
    expect((await batchRoute(deps, req("/api/ingest/batch", null, { method: "POST", body: "{}" }))).status).toBe(401);
    expect((await batchRoute(deps, req("/api/ingest/batch", "pst_" + "x".repeat(43), { method: "POST", body: "{}" }))).status).toBe(401);
    const [d] = await deps.db.select().from(devices);
    expect(d!.tokenSha256).toBe(sha256(token));
    expect(JSON.stringify(d)).not.toContain(token);
  });
  it("rejects revoked devices", async () => {
    const { deps, token } = await seeded();
    await deps.db.update(devices).set({ revokedAt: new Date() });
    expect((await requestsRoute(deps, req("/api/ingest/requests", token))).status).toBe(401);
  });
});

describe("batch ingest", () => {
  it("upserts, redacts, parses receipts, never stores sensitive text", async () => {
    const { deps } = await seeded();
    const [t] = await deps.db.select().from(photoText).where(eq(photoText.uuid, "p5-receipt"));
    expect(t!.text).toContain("[REDACTED-CARD]");
    expect(t!.text).not.toContain("4111");
    const [r] = await deps.db.select().from(receipts).where(eq(receipts.uuid, "p5-receipt"));
    expect(r!.totalCents).toBe(4217);
    expect(await deps.db.select().from(photoText).where(eq(photoText.uuid, "p6-passport"))).toHaveLength(0);
    const [pp] = await deps.db.select().from(photos).where(eq(photos.uuid, "p6-passport"));
    expect(pp!.previewKey).toBeNull();
  });

  it("infers Sony locations from the nearest GPS photo within 3 h only", async () => {
    const { deps } = await seeded();
    const [s] = await deps.db.select().from(photos).where(eq(photos.uuid, "p2-sony-nogps"));
    expect(s!.locationSource).toBe("inferred");
    expect(s!.lat).toBeCloseTo(30.2672, 3);
    expect(s!.inferredGapMin).toBe(90); // 15:00:30 burst photo is closest (89.5 min)
    const [alone] = await deps.db.select().from(photos).where(eq(photos.uuid, "p7-sony-alone"));
    expect(alone!.locationSource).toBe("none");
    expect(alone!.lat).toBeNull();
    // Screenshots are never given a location.
    const [shot] = await deps.db.select().from(photos).where(eq(photos.uuid, "p4-screenshot"));
    expect(shot!.locationSource).toBe("none");
  });

  it("groups bursts under the best shot", async () => {
    const { deps } = await seeded();
    const [b] = await deps.db.select().from(photos).where(eq(photos.uuid, "p8-burst-of-p1"));
    expect(b!.dupGroup).toBe("p1-me-austin");
  });

  it("tombstones delete rows and previews; re-ingest updates without losing exclusions", async () => {
    const { deps } = await seeded();
    await deps.db.update(photos).set({ excluded: true }).where(eq(photos.uuid, "p3-zilker-other"));
    await applyBatch(deps, { upserts: [{ ...FIXTURES[3]!, favorite: true }], tombstones: ["p12-last-year"] });
    const [p3] = await deps.db.select().from(photos).where(eq(photos.uuid, "p3-zilker-other"));
    expect(p3!.favorite).toBe(true);
    expect(p3!.excluded).toBe(true);
    expect(await deps.db.select().from(photos).where(eq(photos.uuid, "p12-last-year"))).toHaveLength(0);
    expect(await deps.blob.get("previews/p12-last-year.jpg")).toBeNull();
  });

  it("normalizes person names and re-parses receipts once per parser version", async () => {
    const { deps } = await seeded();
    await applyBatch(deps, { upserts: [{ ...FIXTURES[0]!, persons: ["Jamie  Lee ", "Alex Rivera"] }] });
    const [p1] = await deps.db.select().from(photos).where(eq(photos.uuid, "p1-me-austin"));
    expect(p1!.persons).toEqual(["Jamie Lee", "Alex Rivera"]);
    const { maintenance, PREVIEW_REDACTION_VERSION } = await import("@/lib/ingest");
    expect((await maintenance(deps.db)).receipts).toBe(0); // startRun in seeded() already ran it
    // Simulate text stored before stricter rules: an unredacted account number.
    await deps.db.update(photoText).set({ text: "Brokerage account 8841 2290 77" }).where(eq(photoText.uuid, "p4-screenshot"));
    await deps.db.delete(settings);
    const res = await maintenance(deps.db, PREVIEW_REDACTION_VERSION);
    expect(res.receipts).toBe(1);
    expect(res.text).toBe(1);
    expect(res.cachePurged).toBe(true);
    const [t] = await deps.db.select().from(photoText).where(eq(photoText.uuid, "p4-screenshot"));
    expect(t!.text).not.toMatch(/8841|2290/);
  });

  it("validates payloads", async () => {
    const { deps, token } = await seeded();
    const bad = await batchRoute(deps, req("/api/ingest/batch", token, { method: "POST", body: JSON.stringify({ upserts: [{ uuid: "x" }] }) }));
    expect(bad.status).toBe(400);
  });
});

describe("routes", () => {
  it("runs + previews (re-encoded, EXIF-free) + sensitive refusal", async () => {
    const deps = await makeDeps();
    const { createDevice } = await import("@/lib/ingest");
    const { token } = await createDevice(deps.db, "mac");
    const start = await runsRoute(deps, req("/api/ingest/runs", token, { method: "POST", body: JSON.stringify({ action: "start", me_person: "Alex Rivera" }) }));
    const { run_id } = (await start.json()) as { run_id: string };
    await batchRoute(deps, req("/api/ingest/batch", token, { method: "POST", body: JSON.stringify({ run_id, upserts: [rec("asset-0001", "2025-01-01T00:00:00Z"), rec("sens-0001", "2025-01-01T00:01:00Z", { sensitive: true })] }) }));
    const ok = await previewRoute(deps, req(`/api/ingest/preview/asset-0001?run_id=${run_id}`, token, { method: "PUT", body: new Uint8Array(await jpeg("#123")) }), { uuid: "asset-0001" });
    expect(ok.status).toBe(200);
    const stored = (await deps.blob.get("previews/asset-0001.jpg"))!;
    expect(stored.includes(Buffer.from("Exif"))).toBe(false);
    const refused = await previewRoute(deps, req("/api/ingest/preview/sens-0001", token, { method: "PUT", body: new Uint8Array(await jpeg("#123")) }), { uuid: "sens-0001" });
    expect(refused.status).toBe(409);
    const fin = await runsRoute(deps, req("/api/ingest/runs", token, { method: "POST", body: JSON.stringify({ action: "finish", run_id, status: "ok" }) }));
    expect(fin.status).toBe(200);
  });

  it("a masked replacement preview stops serving the old Blob preview", async () => {
    const { deps, token } = await seeded();
    expect(await deps.blob.get("previews/p1-me-austin.jpg")).not.toBeNull();
    const res = await previewRoute(deps, req("/api/ingest/preview/p1-me-austin?cache=1&replace=1", token, { method: "PUT", body: new Uint8Array(await jpeg("#000")) }), { uuid: "p1-me-austin" });
    expect(res.status).toBe(200);
    const [p] = await deps.db.select().from(photos).where(eq(photos.uuid, "p1-me-austin"));
    expect(p!.previewKey).toBeNull();
    expect(p!.previewCached).toBe(true);
    expect(await deps.blob.get("previews/p1-me-austin.jpg")).toBeNull();
  });

  it("DELETE removes a preview the Mac couldn't verify", async () => {
    const { deps, token } = await seeded();
    const { deletePreviewRoute } = await import("@/lib/routes");
    const res = await deletePreviewRoute(deps, req("/api/ingest/preview/p3-zilker-other", token, { method: "DELETE" }), { uuid: "p3-zilker-other" });
    expect(res.status).toBe(200);
    const [p] = await deps.db.select().from(photos).where(eq(photos.uuid, "p3-zilker-other"));
    expect(p!.previewKey).toBeNull();
    expect(await deps.blob.get("previews/p3-zilker-other.jpg")).toBeNull();
  });

  it("full original flow: request -> poll -> upload -> complete -> signed download -> expiry", async () => {
    const { deps, token } = await seeded();
    const { id } = await requestOriginal(deps, "p1-me-austin", { crop: { x: 0, y: 0, w: 0.5, h: 0.5 } });
    const polled = (await (await requestsRoute(deps, req("/api/ingest/requests", token))).json()) as { requests: { id: string }[] };
    expect(polled.requests.map((r) => r.id)).toContain(id);
    const tok = (await (await tokenRoute(deps, req(`/api/ingest/originals/${id}/token`, token, { method: "POST" }), { id })).json()) as { upload: { url: string } };
    expect(tok.upload.url).toContain(`/api/ingest/originals/${id}/upload`);
    const up = await uploadRoute(deps, req(`/api/ingest/originals/${id}/upload`, token, { method: "PUT", body: new Uint8Array(await jpeg("#abc", 2000, 1500)) }), { id });
    expect(up.status).toBe(200);
    await completeRoute(deps, req(`/api/ingest/originals/${id}/complete`, token, { method: "POST", body: JSON.stringify({ ok: true, bytes: 1234 }) }), { id });
    const [r] = await deps.db.select().from(originalRequests).where(eq(originalRequests.id, id));
    expect(r!.status).toBe("ready");
    const link = downloadLink(deps, id, r!.expiresAt!);
    const dl = await downloadRoute(deps, new Request(link), id);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-type")).toBe("image/jpeg");
    const tampered = await downloadRoute(deps, new Request(link.replace(/sig=./, "sig=Z")), id);
    expect(tampered.status).toBe(403);
    // 25 h later it is gone.
    const later = { ...deps, now: () => new Date(deps.now().getTime() + 25 * 3600_000) };
    expect(await expireOriginals(later)).toBe(1);
    expect(await deps.blob.get(r!.blobKey!)).toBeNull();
  });

  it("refuses originals of sensitive photos", async () => {
    const { deps } = await seeded();
    await expect(requestOriginal(deps, "p6-passport", {})).rejects.toThrow(/sensitive/);
  });

  it("cron requires the secret", async () => {
    const { deps } = await seeded();
    expect((await cronExpireRoute(deps, "c".repeat(20), new Request("https://x/api/cron/expire"))).status).toBe(401);
    const ok = await cronExpireRoute(deps, "c".repeat(20), new Request("https://x/api/cron/expire", { headers: { authorization: `Bearer ${"c".repeat(20)}` } }));
    expect(ok.status).toBe(200);
  });
});

describe("wipe", () => {
  it("removes every app row and blob object", async () => {
    const { deps } = await seeded();
    expect((await deps.blob.list()).length).toBeGreaterThan(5);
    const res = await wipeAll(deps, { includeDevices: true });
    expect(res.objects).toBeGreaterThan(5);
    expect(await deps.db.select().from(photos)).toHaveLength(0);
    expect(await deps.db.select().from(devices)).toHaveLength(0);
    expect(await deps.blob.list()).toHaveLength(0);
  });
});
