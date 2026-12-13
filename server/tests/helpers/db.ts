import type { Db } from "@/db/client";
import { openPglite } from "@/db/pglite";

/** Fresh in-memory Postgres (with pg_trgm) with all migrations applied. */
export async function createTestDb(): Promise<Db> {
  return openPglite();
}
