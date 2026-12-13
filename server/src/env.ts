import { z } from "zod";

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.url(),
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  /** The single Google account allowed to sign in (no default: must be set). */
  ALLOWED_EMAIL: z.email(),
  CRON_SECRET: z.string().min(16),
  /** Vercel private Blob. When absent, blobs go to BLOB_DIR on local disk (dev only). */
  BLOB_READ_WRITE_TOKEN: z.string().min(1).optional(),
  BLOB_DIR: z.string().default("./.data/blobs"),
  /** HMAC key for expiring download links; derived from BETTER_AUTH_SECRET when unset. */
  LINK_SECRET: z.string().min(32).optional(),
});

export type Env = z.infer<typeof schema>;

/** Parses env vars. Errors name the offending keys only, never their values. */
export function parseEnv(raw: Record<string, string | undefined>): Env {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid environment: ${problems.join("; ")}`);
  }
  return result.data;
}

let cached: Env | undefined;

/** Lazily parsed process env, so importing modules in tests never requires real secrets. */
export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}
