import { sql } from "drizzle-orm";
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const textArray = (name: string) =>
  text(name)
    .array()
    .notNull()
    .default(sql`'{}'::text[]`);

export type Place = {
  name?: string | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
  country_code?: string | null;
  address?: string | null;
};

/** Face box, normalized to the image (top-left origin). `s` is the face size relative to image width. */
export type Face = { name: string | null; cx: number; cy: number; s: number };

/** Mac agents allowed to push data. Only the SHA-256 of the token is stored. */
export const devices = pgTable("devices", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  tokenSha256: text("token_sha256").notNull().unique(),
  scope: text("scope").notNull().default("ingest"),
  createdAt: ts("created_at").notNull().defaultNow(),
  lastSeenAt: ts("last_seen_at"),
  revokedAt: ts("revoked_at"),
});

export const photos = pgTable(
  "photos",
  {
    uuid: text("uuid").primaryKey(),
    hexdigest: text("hexdigest").notNull(),
    takenAt: ts("taken_at").notNull(),
    tzOffsetMin: integer("tz_offset_min"),
    addedAt: ts("added_at"),
    lat: doublePrecision("lat"),
    lon: doublePrecision("lon"),
    /** gps | inferred | none */
    locationSource: text("location_source").notNull().default("none"),
    inferredFrom: text("inferred_from"),
    inferredGapMin: integer("inferred_gap_min"),
    place: jsonb("place").$type<Place | null>(),
    placeText: text("place_text").notNull().default(""),
    labels: textArray("labels"),
    searchInfo: jsonb("search_info").$type<Record<string, unknown> | null>(),
    persons: textArray("persons"),
    albums: textArray("albums"),
    favorite: boolean("favorite").notNull().default(false),
    title: text("title"),
    description: text("description"),
    keywords: textArray("keywords"),
    /** primary kind: photo | video | screenshot | selfie | live | burst */
    kind: text("kind").notNull(),
    kinds: textArray("kinds"),
    isDocument: boolean("is_document").notNull().default(false),
    scores: jsonb("scores").$type<Record<string, number> | null>(),
    scoreOverall: doublePrecision("score_overall"),
    camera: text("camera"),
    cameraMake: text("camera_make"),
    cloudOnly: boolean("cloud_only").notNull().default(false),
    width: integer("width"),
    height: integer("height"),
    durationSec: doublePrecision("duration_sec"),
    faces: jsonb("faces").$type<Face[]>().notNull().default(sql`'[]'::jsonb`),
    dhash: text("dhash"),
    dupGroup: text("dup_group"),
    previewKey: text("preview_key"),
    /** Preview held in preview_cache (on-demand, doesn't use Blob writes). */
    previewCached: boolean("preview_cached").notNull().default(false),
    sensitive: boolean("sensitive").notNull().default(false),
    excluded: boolean("excluded").notNull().default(false),
    excludedReason: text("excluded_reason"),
    notesText: text("notes_text").notNull().default(""),
    searchText: text("search_text").notNull().default(""),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("photos_taken_at_idx").on(t.takenAt),
    index("photos_latlon_idx").on(t.lat, t.lon),
    index("photos_dup_group_idx").on(t.dupGroup),
    index("photos_labels_gin").using("gin", t.labels),
    index("photos_persons_gin").using("gin", t.persons),
    index("photos_albums_gin").using("gin", t.albums),
    index("photos_kinds_gin").using("gin", t.kinds),
  ],
);

/** OCR text (already redacted on the Mac, and again on ingest). tsvector + trigram indexes are in the search migration. */
export const photoText = pgTable("photo_text", {
  uuid: text("uuid")
    .primaryKey()
    .references(() => photos.uuid, { onDelete: "cascade" }),
  source: text("source").notNull(),
  text: text("text").notNull(),
});

export const receipts = pgTable("receipts", {
  uuid: text("uuid")
    .primaryKey()
    .references(() => photos.uuid, { onDelete: "cascade" }),
  merchant: text("merchant"),
  totalCents: integer("total_cents"),
  currency: text("currency"),
  receiptDate: text("receipt_date"),
  confidence: doublePrecision("confidence").notNull(),
});

export const originalRequests = pgTable("original_requests", {
  id: text("id").primaryKey(),
  uuid: text("uuid")
    .notNull()
    .references(() => photos.uuid, { onDelete: "cascade" }),
  /** pending | uploading | ready | failed | expired */
  status: text("status").notNull().default("pending"),
  stripLocation: boolean("strip_location").notNull().default(true),
  crop: jsonb("crop").$type<{ x: number; y: number; w: number; h: number } | null>(),
  blobKey: text("blob_key"),
  bytes: integer("bytes"),
  error: text("error"),
  createdAt: ts("created_at").notNull().defaultNow(),
  readyAt: ts("ready_at"),
  expiresAt: ts("expires_at"),
});

export const postUsage = pgTable(
  "post_usage",
  {
    id: serial("id").primaryKey(),
    uuid: text("uuid")
      .notNull()
      .references(() => photos.uuid, { onDelete: "cascade" }),
    platform: text("platform").notNull(),
    note: text("note"),
    usedAt: ts("used_at").notNull().defaultNow(),
  },
  (t) => [index("post_usage_uuid_idx").on(t.uuid)],
);

export const syncRuns = pgTable("sync_runs", {
  id: text("id").primaryKey(),
  deviceId: text("device_id").notNull(),
  startedAt: ts("started_at").notNull().defaultNow(),
  finishedAt: ts("finished_at"),
  upserts: integer("upserts").notNull().default(0),
  tombstones: integer("tombstones").notNull().default(0),
  previews: integer("previews").notNull().default(0),
  status: text("status").notNull().default("running"),
  stats: jsonb("stats").$type<Record<string, unknown> | null>(),
});

/** On-demand previews fetched from the Mac when Claude needs to see a photo that has no Blob preview yet. */
export const previewCache = pgTable("preview_cache", {
  uuid: text("uuid")
    .primaryKey()
    .references(() => photos.uuid, { onDelete: "cascade" }),
  /** base64 JPEG (text keeps Neon-http and PGlite drivers identical) */
  data: text("data").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const previewRequests = pgTable("preview_requests", {
  uuid: text("uuid")
    .primaryKey()
    .references(() => photos.uuid, { onDelete: "cascade" }),
  requestedAt: ts("requested_at").notNull().defaultNow(),
});

export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export const shortlists = pgTable("shortlists", {
  name: text("name").primaryKey(),
  note: text("note"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const shortlistItems = pgTable(
  "shortlist_items",
  {
    name: text("name")
      .notNull()
      .references(() => shortlists.name, { onDelete: "cascade", onUpdate: "cascade" }),
    uuid: text("uuid")
      .notNull()
      .references(() => photos.uuid, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    addedAt: ts("added_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.name, t.uuid] })],
);

export const photoNotes = pgTable("photo_notes", {
  id: serial("id").primaryKey(),
  uuid: text("uuid")
    .notNull()
    .references(() => photos.uuid, { onDelete: "cascade" }),
  note: text("note").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const placeAliases = pgTable("place_aliases", {
  name: text("name").primaryKey(),
  lat: doublePrecision("lat").notNull(),
  lon: doublePrecision("lon").notNull(),
  radiusM: integer("radius_m").notNull().default(250),
  isHome: boolean("is_home").notNull().default(false),
});

export const accessLog = pgTable(
  "access_log",
  {
    id: serial("id").primaryKey(),
    tool: text("tool").notNull(),
    args: jsonb("args").$type<Record<string, unknown>>(),
    photoUuids: textArray("photo_uuids"),
    at: ts("at").notNull().defaultNow(),
  },
  (t) => [index("access_log_at_idx").on(t.at)],
);

export * from "./auth-schema";
