// Usage: npm run wipe -- --confirm [--include-devices] [--include-auth]
// Deletes ALL photo rows and ALL blob objects for this deployment's env.
import { getDeps } from "../src/deps";
import { wipeAll } from "../src/lib/wipe";

const args = new Set(process.argv.slice(2));
if (!args.has("--confirm")) {
  console.error("Refusing to wipe without --confirm");
  process.exit(1);
}
const res = await wipeAll(await getDeps(), { includeDevices: args.has("--include-devices"), includeAuth: args.has("--include-auth") });
console.log(`wiped ${res.objects} objects and ${res.tables} tables`);
process.exit(0);
