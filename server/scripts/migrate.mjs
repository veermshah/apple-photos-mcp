// Runs Drizzle migrations during the Vercel production build only.
// Preview and local builds skip it, so they can never touch the production database.
import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import { migrate } from "drizzle-orm/neon-http/migrator";

if (process.env.VERCEL_ENV !== "production") {
  console.log("migrate: skipped (not a production build)");
  process.exit(0);
}
if (!process.env.DATABASE_URL) {
  console.log("migrate: skipped (DATABASE_URL not set yet)");
  process.exit(0);
}
await migrate(drizzle(neon(process.env.DATABASE_URL)), { migrationsFolder: "./drizzle" });
console.log("migrate: done");
