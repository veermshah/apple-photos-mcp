import { neon } from "@neondatabase/serverless";
import { drizzle as drizzleNeon } from "drizzle-orm/neon-http";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import * as schema from "./schema";

/** Any Drizzle Postgres database with our schema (Neon in prod, PGlite in tests and local dev). */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

let cached: Db | undefined;
let localReady: Promise<void> | undefined;

/** `pglite:<dir>` selects an embedded PGlite database for local dev; anything else is Neon. */
export function getDb(databaseUrl: string): Db {
  if (cached) return cached;
  if (databaseUrl.startsWith("pglite:")) {
    throw new Error("use getDbAsync() for pglite URLs");
  }
  cached = drizzleNeon(neon(databaseUrl), { schema }) as unknown as Db;
  return cached;
}

/** Works for both Neon and local PGlite (migrates the local database on first use). */
export async function getDbAsync(databaseUrl: string): Promise<Db> {
  if (cached) return cached;
  if (!databaseUrl.startsWith("pglite:")) return getDb(databaseUrl);
  const { openPglite } = await import("./pglite");
  localReady ??= (async () => {
    cached = await openPglite(databaseUrl.slice("pglite:".length));
  })();
  await localReady;
  return cached!;
}

/** Raw query helper that returns rows for both drivers. */
export async function rows<T = Record<string, unknown>>(db: Db, query: SQL): Promise<T[]> {
  const res = (await db.execute(query)) as unknown as { rows?: T[] } | T[];
  return Array.isArray(res) ? res : (res.rows ?? []);
}

/** Postgres array literal for a single bound parameter (drizzle would otherwise expand JS arrays into a tuple). */
export function pgArray(values: (string | null)[]): string {
  return `{${values.map((v) => (v === null ? "NULL" : `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)).join(",")}}`;
}
