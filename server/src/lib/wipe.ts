import { sql } from "drizzle-orm";
import type { AppDeps } from "@/deps";

const APP_TABLES = [
  "preview_cache",
  "preview_requests",
  "access_log",
  "photo_notes",
  "shortlist_items",
  "shortlists",
  "post_usage",
  "original_requests",
  "receipts",
  "photo_text",
  "photos",
  "sync_runs",
  "settings",
  "place_aliases",
];

/** Deletes every photo row and every blob object. Auth tables stay unless includeAuth. */
export async function wipeAll(deps: AppDeps, opts: { includeDevices?: boolean; includeAuth?: boolean } = {}) {
  const keys = await deps.blob.list();
  for (let i = 0; i < keys.length; i += 500) await deps.blob.del(keys.slice(i, i + 500));
  const tables = [...APP_TABLES, ...(opts.includeDevices ? ["devices"] : [])];
  if (opts.includeAuth)
    tables.push("oauth_access_token", "oauth_refresh_token", "oauth_consent", "session", "account", "verification", '"user"');
  await deps.db.execute(sql.raw(`TRUNCATE ${tables.join(", ")} CASCADE`));
  return { objects: keys.length, tables: tables.length };
}
