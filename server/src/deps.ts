import { createHmac } from "node:crypto";
import path from "node:path";
import { FsBlobStore, VercelBlobStore, type BlobStore } from "@/blob";
import { getDbAsync, type Db } from "@/db/client";
import { getEnv } from "@/env";

export type AppDeps = {
  db: Db;
  blob: BlobStore;
  now: () => Date;
  baseUrl: string;
  linkSecret: string;
};

let cached: AppDeps | undefined;

/** Production / local-dev dependencies built from env. Only route handlers and scripts call this. */
export async function getDeps(): Promise<AppDeps> {
  if (cached) return cached;
  const env = getEnv();
  cached = {
    db: await getDbAsync(env.DATABASE_URL),
    blob: env.BLOB_READ_WRITE_TOKEN
      ? new VercelBlobStore(env.BLOB_READ_WRITE_TOKEN)
      : new FsBlobStore(path.resolve(env.BLOB_DIR)),
    now: () => new Date(),
    baseUrl: env.BETTER_AUTH_URL.replace(/\/$/, ""),
    linkSecret: env.LINK_SECRET ?? createHmac("sha256", env.BETTER_AUTH_SECRET).update("photos-link").digest("hex"),
  };
  return cached;
}
