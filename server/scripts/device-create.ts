// Usage: DATABASE_URL=... npx tsx scripts/device-create.ts "My MacBook" [--raw]
// Prints the device token ONCE (only its SHA-256 is stored). --raw prints just the token, for piping into Keychain.
import { getDbAsync } from "../src/db/client";
import { createDevice } from "../src/lib/ingest";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL required");
const raw = process.argv.includes("--raw");
const name = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "mac";
const { id, token } = await createDevice(await getDbAsync(url), name);
console.log(raw ? token : `device ${id}\ntoken (shown once): ${token}`);
process.exit(0);
