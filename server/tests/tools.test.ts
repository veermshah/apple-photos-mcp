import { beforeAll, describe, expect, it } from "vitest";
import sharp from "sharp";
import { accessLog } from "@/db/schema";
import { completeOriginal, uploadTarget } from "@/lib/originals";
import { call, connect, jpeg, seeded } from "./helpers/fixtures";
import type { Client } from "@modelcontextprotocol/client";
import type { AppDeps } from "@/deps";

let client: Client;
let deps: AppDeps;

beforeAll(async () => {
  ({ deps } = await seeded());
  client = await connect(deps);
});

const uuids = (list: Array<{ uuid: string }>) => list.map((x) => x.uuid);

describe("search_photos", () => {
  it("full text over labels, collapses bursts, hides sensitive", async () => {
    const { body } = await call(client, "search_photos", { text: "hackathon" });
    expect(uuids(body.results)).toEqual(["p1-me-austin"]);
    const all = await call(client, "search_photos", { limit: 100 });
    expect(uuids(all.body.results)).not.toContain("p8-burst-of-p1");
    expect(uuids(all.body.results)).not.toContain("p6-passport");
    expect(all.body.results.find((r: { uuid: string }) => r.uuid === "p1-me-austin").similar_count).toBe(1);
  });
  it("OCR text, place, near, people, kinds, favorite, date range, has_text", async () => {
    expect(uuids((await call(client, "search_photos", { text: "whole foods" })).body.results)).toEqual(["p5-receipt"]);
    expect(uuids((await call(client, "search_photos", { place: "Paris" })).body.results)).toEqual(["p9-paris-2", "p9-paris-1"]);
    const near = await call(client, "search_photos", { near: { ...{ lat: 30.2669, lon: -97.7729 }, km: 1 } });
    expect(uuids(near.body.results)).toEqual(["p3-zilker-other"]);
    expect(uuids((await call(client, "search_photos", { people: ["alex rivera"], place: "Paris" })).body.results)).toEqual(["p9-paris-1"]);
    expect(uuids((await call(client, "search_photos", { people: ["Alex   Rivera"], place: "Paris" })).body.results)).toEqual(["p9-paris-1"]);
    expect(uuids((await call(client, "search_photos", { kinds: ["screenshot"] })).body.results)).toEqual(["p4-screenshot"]);
    expect(uuids((await call(client, "search_photos", { favorite: true })).body.results)).toEqual(["p1-me-austin"]);
    expect((await call(client, "search_photos", { from: "2025-07-01", to: "2025-07-31" })).body.total).toBe(4);
    expect(uuids((await call(client, "search_photos", { has_text: true })).body.results).sort()).toEqual(["p4-screenshot", "p5-receipt"]);
    expect((await call(client, "search_photos", { min_score: 0.85 })).body.total).toBe(3);
  });
  it("paginates with a cursor", async () => {
    const p1 = await call(client, "search_photos", { limit: 5 });
    const p2 = await call(client, "search_photos", { limit: 5, cursor: p1.body.next_cursor });
    expect(p2.body.results).toHaveLength(5);
    expect(uuids(p1.body.results).some((u) => uuids(p2.body.results).includes(u))).toBe(false);
  });
  it("view=true returns a contact sheet", async () => {
    const { images } = await call(client, "search_photos", { place: "Austin", view: true });
    expect(images).toHaveLength(1);
    expect((await sharp(images[0]!).metadata()).format).toBe("jpeg");
  });
});

describe("photo tools", () => {
  it("get_photo returns detail + preview image", async () => {
    const { body, images } = await call(client, "get_photo", { uuid: "p5-receipt" });
    expect(body.receipt.total).toBe(42.17);
    expect(body.text.text).toContain("[REDACTED-CARD]");
    expect(images).toHaveLength(1);
    const sens = await call(client, "get_photo", { uuid: "p6-passport" });
    expect(sens.images).toHaveLength(0);
  });
  it("view_photos makes one sheet of up to 12", async () => {
    const { body, images } = await call(client, "view_photos", { uuids: ["p1-me-austin", "p3-zilker-other", "p6-passport"] });
    expect(body.tiles).toHaveLength(3);
    expect(images).toHaveLength(1);
    expect((await sharp(images[0]!).metadata()).width).toBe(3 * 384 + 4 * 10);
  });
  it("find_text finds codes and amounts with snippets", async () => {
    const { body } = await call(client, "find_text", { query: "ABC123" });
    expect(body.results[0].uuid).toBe("p4-screenshot");
    expect(body.results[0].snippet).toContain("ABC123");
    expect((await call(client, "find_text", { query: "42.17" })).body.results[0].uuid).toBe("p5-receipt");
  });
  it("list_receipts", async () => {
    const { body } = await call(client, "list_receipts", { min_total: 40 });
    expect(body.receipts[0]).toMatchObject({ uuid: "p5-receipt", merchant: "WHOLE FOODS MARKET", total: 42.17, receipt_date: "2025-06-01" });
  });
});

describe("where & when", () => {
  it("where_was_i: high confidence near photos, low far away, local naive time", async () => {
    const hi = await call(client, "where_was_i", { time: "2025-06-01T15:20:00Z" });
    expect(hi.body.confidence).toBe("high");
    expect(hi.body.estimate.place).toContain("Austin");
    const naive = await call(client, "where_was_i", { time: "2025-06-01T10:10" }); // 10:10 local = 15:10Z
    expect(naive.body.before.uuid).toBe("p8-burst-of-p1");
    const lo = await call(client, "where_was_i", { time: "2025-06-05T12:00:00Z" });
    expect(lo.body.confidence).toBe("low");
  });
  it("get_timeline clusters a day into visits", async () => {
    const { body } = await call(client, "get_timeline", { date: "2025-06-01" });
    expect(body.visits.map((v: { place: string }) => v.place.split(",")[0])).toEqual(["Downtown", "Zilker Park", "Downtown"]);
    expect(body.visits[0].photo_count).toBe(3); // p1, burst, inferred Sony
  });
  it("list_trips / get_trip find Paris", async () => {
    const { body } = await call(client, "list_trips", {});
    expect(body.trips).toHaveLength(1);
    expect(body.trips[0]).toMatchObject({ start: "2025-07-10", end: "2025-07-11", countries: ["France"] });
    const trip = await call(client, "get_trip", { id: "2025-07-10" });
    expect(uuids(trip.body.highlights)).toEqual(["p9-paris-1", "p9-paris-2"]);
    expect(trip.images).toHaveLength(1);
  });
  it("on_this_day, recap, places_visited", async () => {
    const otd = await call(client, "on_this_day", { date: "2025-06-01" });
    expect(otd.body.years[0]).toMatchObject({ year: 2024, years_ago: 1 });
    const r = await call(client, "recap", { from: "2025-06-01", to: "2025-07-31", view: false });
    expect(r.body.counts.total).toBeGreaterThan(8);
    expect(r.body.top_people[0].person).toBe("Alex Rivera");
    expect(r.body.trips).toHaveLength(1);
    const pv = await call(client, "places_visited", { from: "2025-07-01", to: "2025-07-31" });
    expect(pv.body.places.map((p: { city: string }) => p.city).sort()).toEqual(["Austin", "Paris"]);
  });
});

describe("posting", () => {
  it("suggest_post_photos drops screenshots, receipts, videos, sensitive; flags other people; returns a sheet", async () => {
    const { body, images } = await call(client, "suggest_post_photos", { purpose: "LinkedIn" });
    const ids = uuids(body.suggestions);
    for (const bad of ["p4-screenshot", "p5-receipt", "p6-passport", "p13-video", "p8-burst-of-p1"]) expect(ids).not.toContain(bad);
    expect(ids.slice(0, 2)).toEqual(["p1-me-austin", "p9-paris-1"]); // favorite + me, then highest score + me
    const zilker = body.suggestions.find((s: { uuid: string }) => s.uuid === "p3-zilker-other");
    expect(zilker.flag).toMatch(/other identifiable/);
    expect(body.suggestions.find((s: { uuid: string }) => s.uuid === "p1-me-austin").reasons).toContain("you're in it");
    expect(images).toHaveLength(1);
  });
  it("mark_used removes from future suggestions; unmark restores", async () => {
    await call(client, "mark_used", { uuids: ["p9-paris-1"], platform: "linkedin" });
    expect(uuids((await call(client, "suggest_post_photos", {})).body.suggestions)).not.toContain("p9-paris-1");
    await call(client, "unmark_used", { uuids: ["p9-paris-1"] });
    expect(uuids((await call(client, "suggest_post_photos", {})).body.suggestions)).toContain("p9-paris-1");
  });
  it("exclude/include/list_exclusions", async () => {
    await call(client, "exclude_photo", { uuid: "p10-austin-jul1", reason: "meh" });
    expect(uuids((await call(client, "search_photos", { limit: 100 })).body.results)).not.toContain("p10-austin-jul1");
    expect(uuids((await call(client, "list_exclusions")).body.excluded)).toEqual(["p10-austin-jul1"]);
    await call(client, "include_photo", { uuid: "p10-austin-jul1" });
    expect(uuids((await call(client, "search_photos", { limit: 100 })).body.results)).toContain("p10-austin-jul1");
  });
  it("crop_for_platform returns crops and a preview sheet", async () => {
    const { body, images } = await call(client, "crop_for_platform", { uuid: "p1-me-austin" });
    expect(body.crops.map((c: { platform: string }) => c.platform)).toContain("linkedin_portrait");
    expect(images).toHaveLength(1);
  });
  it("shortlists persist", async () => {
    await call(client, "save_shortlist", { name: "Dec LinkedIn", uuids: ["p1-me-austin", "p9-paris-1"], note: "hackathon post" });
    await call(client, "save_shortlist", { name: "Dec LinkedIn", uuids: ["p9-paris-2"] });
    const s = await call(client, "get_shortlist", { name: "Dec LinkedIn" });
    expect(uuids(s.body.photos)).toEqual(["p1-me-austin", "p9-paris-1", "p9-paris-2"]);
    expect(s.images).toHaveLength(1);
    expect((await call(client, "list_shortlists")).body.shortlists[0]).toMatchObject({ name: "Dec LinkedIn", count: 3 });
    await call(client, "delete_shortlist", { name: "Dec LinkedIn" });
    expect((await call(client, "list_shortlists")).body.shortlists).toHaveLength(0);
  });
  it("find_similar and get_photo_story", async () => {
    const sim = await call(client, "find_similar", { uuid: "p1-me-austin" });
    expect(uuids(sim.body.near_duplicates)).toEqual(["p8-burst-of-p1"]);
    const story = await call(client, "get_photo_story", { uuid: "p9-paris-1" });
    expect(story.body.trip.start).toBe("2025-07-10");
    expect(story.body.photo.uuid).toBe("p9-paris-1");
  });
  it("request_original -> get_original returns image + link", async () => {
    const req = await call(client, "request_original", { uuid: "p1-me-austin" });
    expect((await call(client, "get_original", { id_or_uuid: req.body.id })).body.status).toBe("pending");
    await uploadTarget(deps, req.body.id);
    await deps.blob.put(`originals/${req.body.id}.jpg`, await jpeg("#fa0", 3000, 2000), "image/jpeg");
    await completeOriginal(deps, req.body.id, { ok: true, bytes: 100 });
    const got = await call(client, "get_original", { id_or_uuid: "p1-me-austin" });
    expect(got.body.status).toBe("ready");
    expect(got.body.download_url).toMatch(/^https:\/\/photos\.test\/api\/originals\//);
    expect((await sharp(got.images[0]!).metadata()).width).toBe(1568);
  });
});

describe("on-demand previews", () => {
  it("requests missing previews from the Mac, then serves them from the cache", async () => {
    const { photos: photosT } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    const { requestsRoute, previewRoute } = await import("@/lib/routes");
    const { createDevice } = await import("@/lib/ingest");
    // Simulate a photo whose Blob preview was never uploaded (monthly budget).
    await deps.db.update(photosT).set({ previewKey: null }).where(eq(photosT.uuid, "p4-screenshot"));
    await deps.blob.del(["previews/p4-screenshot.jpg"]);
    const first = await call(client, "view_photos", { uuids: ["p4-screenshot"] });
    expect(first.body.preview_note).toMatch(/requested from the Mac/);
    const { token } = await createDevice(deps.db, "mac2");
    const auth = { authorization: `Bearer ${token}` };
    const polled = (await (await requestsRoute(deps, new Request("https://photos.test/api/ingest/requests", { headers: auth }))).json()) as { previews: string[] };
    expect(polled.previews).toEqual(["p4-screenshot"]);
    const put = await previewRoute(deps, new Request("https://photos.test/api/ingest/preview/p4-screenshot?cache=1", { method: "PUT", headers: auth, body: new Uint8Array(await jpeg("#0af")) }), { uuid: "p4-screenshot" });
    expect(put.status).toBe(200);
    expect(await deps.blob.get("previews/p4-screenshot.jpg")).toBeNull(); // no Blob write
    const again = await call(client, "get_photo", { uuid: "p4-screenshot" });
    expect(again.body.has_preview).toBe(true);
    expect(again.images).toHaveLength(1);
    expect(again.body.preview_note).toBeUndefined();
    const repoll = (await (await requestsRoute(deps, new Request("https://photos.test/api/ingest/requests", { headers: auth }))).json()) as { previews: string[] };
    expect(repoll.previews).toEqual([]);
    const { devices } = await import("@/db/schema");
    await deps.db.delete(devices).where(eq(devices.name, "mac2"));
  });
  it("never requests previews for sensitive photos", async () => {
    const res = await call(client, "view_photos", { uuids: ["p6-passport"] });
    expect(res.body.preview_note).toBeUndefined();
  });
});

describe("places, notes, trust", () => {
  it("home alias hides coordinates everywhere", async () => {
    await call(client, "set_place_alias", { name: "home", lat: 30.2672, lon: -97.7431, radius_m: 300 });
    const p = await call(client, "get_photo", { uuid: "p1-me-austin", include_image: false });
    expect(p.body).toMatchObject({ place: "home", lat: null, lon: null });
    const w = await call(client, "where_was_i", { time: "2025-06-01T15:20:00Z" });
    expect(w.body.estimate).toMatchObject({ place: "home", lat: null });
    const list = await call(client, "list_place_aliases");
    expect(list.body.aliases[0].lat).toBeUndefined();
    await call(client, "delete_place_alias", { name: "home" });
  });
  it("note_photo makes notes searchable", async () => {
    await call(client, "note_photo", { uuid: "p3-zilker-other", note: "picnic with the robotics team" });
    expect(uuids((await call(client, "search_photos", { text: "robotics" })).body.results)).toEqual(["p3-zilker-other"]);
  });
  it("library_stats, sync_status, list_albums, list_people, recent_activity", async () => {
    const stats = await call(client, "library_stats");
    expect(stats.body.total).toBe(14);
    expect(stats.body.location_inferred).toBe(1);
    const sync = await call(client, "sync_status");
    expect(sync.body.devices).toHaveLength(1);
    expect((await call(client, "list_albums")).body.albums[0].album).toBe("Best Photos of Me");
    expect((await call(client, "list_people")).body).toMatchObject({ me: "Alex Rivera" });
    const act = await call(client, "recent_activity", { limit: 5 });
    expect(act.body.activity.length).toBe(5);
    expect((await deps.db.select().from(accessLog)).length).toBeGreaterThan(20);
  });
});
