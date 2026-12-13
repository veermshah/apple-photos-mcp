import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import sharp from "sharp";
import { MemoryBlobStore } from "@/blob";
import type { AppDeps } from "@/deps";
import { applyBatch, createDevice, startRun, storePreview, type PhotoRecord } from "@/lib/ingest";
import { createMcpServer } from "@/mcp/server";
import { createTestDb } from "./db";

export const NOW = new Date("2025-07-25T12:00:00Z");
export const AUSTIN = { lat: 30.2672, lon: -97.7431 };
export const ZILKER = { lat: 30.2669, lon: -97.7729 };
export const PARIS = { lat: 48.8566, lon: 2.3522 };

const austinPlace = { name: "Downtown", city: "Austin", state: "Texas", country: "United States", country_code: "US" };
const parisPlace = { name: "Louvre", city: "Paris", state: "Île-de-France", country: "France", country_code: "FR" };

export function rec(uuid: string, takenAt: string, over: Partial<PhotoRecord> = {}): PhotoRecord {
  return {
    uuid,
    hexdigest: `hex-${uuid}`,
    taken_at: takenAt,
    tz_offset_min: -300,
    added_at: takenAt,
    lat: null,
    lon: null,
    place: null,
    labels: [],
    search_info: null,
    persons: [],
    albums: [],
    favorite: false,
    title: null,
    description: null,
    keywords: [],
    kind: "photo",
    kinds: [],
    is_document: false,
    scores: { overall: 0.5 },
    camera: "iPhone 13 Pro",
    camera_make: "Apple",
    cloud_only: true,
    width: 4032,
    height: 3024,
    duration_sec: null,
    faces: [],
    dhash: null,
    sensitive: false,
    text: null,
    ...over,
  };
}

const austin = { ...AUSTIN, place: austinPlace };

/** A small library covering every tool. */
export const FIXTURES: PhotoRecord[] = [
  rec("p1-me-austin", "2025-06-01T15:00:00Z", { ...austin, labels: ["Person", "Smile", "Hackathon"], persons: ["Alex Rivera"], favorite: true, scores: { overall: 0.82, curation: 0.6 }, faces: [{ name: "Alex Rivera", cx: 0.7, cy: 0.35, s: 0.2 }], dhash: "ffff000011112222", albums: ["Best Photos of Me"] }),
  rec("p8-burst-of-p1", "2025-06-01T15:00:30Z", { ...austin, labels: ["Person"], persons: ["Alex Rivera"], scores: { overall: 0.5 }, dhash: "ffff000011112223", kinds: ["burst"] }),
  rec("p2-sony-nogps", "2025-06-01T16:30:00Z", { camera: "ILCE-6400", camera_make: "Sony", labels: ["Building", "Sky"], scores: { overall: 0.7 }, dhash: "0f0f0f0f0f0f0f0f" }),
  rec("p3-zilker-other", "2025-06-01T18:00:00Z", { ...ZILKER, place: { name: "Zilker Park", city: "Austin", state: "Texas", country: "United States" }, labels: ["Park", "Tree"], scores: { overall: 0.6 }, faces: [{ name: null, cx: 0.3, cy: 0.4, s: 0.15 }], dhash: "1234567812345678" }),
  rec("p13-video", "2025-06-01T19:00:00Z", { ...austin, kind: "video", kinds: ["video"], duration_sec: 12, scores: { overall: 0.9 }, dhash: "aaaaaaaaaaaaaaaa" }),
  rec("p5-receipt", "2025-06-01T20:00:00Z", { ...austin, labels: ["Receipt"], is_document: true, scores: { overall: 0.1 }, text: { source: "photos", text: "WHOLE FOODS MARKET\nAustin TX\nBananas 1.99\nSUBTOTAL 40.00\nTOTAL $42.17\n06/01/2025\nVISA 4111 1111 1111 1111" } }),
  rec("p4-screenshot", "2025-06-02T15:00:00Z", { kind: "screenshot", kinds: ["screenshot"], camera: null, text: { source: "photos", text: "United flight UA 1234 confirmation ABC123 departs 8:05 AM" } }),
  rec("p6-passport", "2025-06-02T16:00:00Z", { labels: ["Passport"], sensitive: true, text: { source: "vision", text: "PASSPORT No 123456789" } }),
  rec("p7-sony-alone", "2025-06-03T12:00:00Z", { camera: "ILCE-6400", camera_make: "Sony", scores: { overall: 0.65 }, dhash: "f0f0f0f0f0f0f0f0" }),
  rec("p10-austin-jul1", "2025-07-01T15:00:00Z", { ...austin, labels: ["Food"], scores: { overall: 0.55 }, dhash: "1111222233334444" }),
  rec("p9-paris-1", "2025-07-10T10:00:00Z", { ...PARIS, place: parisPlace, tz_offset_min: 120, labels: ["Museum", "Landmark"], persons: ["Alex Rivera"], scores: { overall: 0.92 }, faces: [{ name: "Alex Rivera", cx: 0.5, cy: 0.4, s: 0.1 }], dhash: "5555666677778888" }),
  rec("p9-paris-2", "2025-07-11T10:00:00Z", { ...PARIS, place: parisPlace, tz_offset_min: 120, labels: ["River", "Bridge"], scores: { overall: 0.88 }, dhash: "9999aaaabbbbcccc" }),
  rec("p11-austin-jul20", "2025-07-20T15:00:00Z", { ...austin, labels: ["Dog"], scores: { overall: 0.58 }, dhash: "dddd0000eeee1111" }),
  rec("p12-last-year", "2024-06-01T15:00:00Z", { ...austin, labels: ["Graduation"], scores: { overall: 0.75 }, dhash: "0123456789abcdef" }),
];

export async function jpeg(color: string, w = 600, h = 450) {
  return sharp({ create: { width: w, height: h, channels: 3, background: color } }).jpeg().toBuffer();
}

export async function makeDeps(): Promise<AppDeps & { blob: MemoryBlobStore }> {
  return {
    db: await createTestDb(),
    blob: new MemoryBlobStore(),
    now: () => NOW,
    baseUrl: "https://photos.test",
    linkSecret: "s".repeat(40),
  };
}

export async function seeded() {
  const deps = await makeDeps();
  const { id, token } = await createDevice(deps.db, "test mac");
  await startRun(deps.db, id, { me_person: "Alex Rivera" });
  await applyBatch(deps, { upserts: FIXTURES });
  const colors = ["#c33", "#3c3", "#33c", "#cc3", "#3cc", "#c3c", "#888"];
  let i = 0;
  for (const r of FIXTURES) if (!r.sensitive) await storePreview(deps, r.uuid, await jpeg(colors[i++ % colors.length]!));
  return { deps, token, deviceId: id };
}

export async function connect(deps: AppDeps) {
  const server = createMcpServer(deps, "test");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  return client;
}

type Content = Array<{ type: string; text?: string; data?: string; mimeType?: string }>;

export async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Content;
  const body = JSON.parse(content[0]?.text ?? "{}");
  if (res.isError) throw new Error(`${name}: ${body.error}`);
  return { body, images: content.filter((c) => c.type === "image").map((c) => Buffer.from(c.data!, "base64")) };
}
