// In-process smoke test: seeds fixture rows into in-memory PGlite and calls tools, writing the contact sheet to SMOKE_OUT.
import { writeFile } from "node:fs/promises";
import { call, connect, seeded } from "../tests/helpers/fixtures";

const { deps } = await seeded();
const client = await connect(deps);
const s = await call(client, "suggest_post_photos", { purpose: "smoke" });
console.log("suggest:", s.body.suggestions.map((x: { uuid: string }) => x.uuid).join(", "));
console.log("where_was_i:", JSON.stringify((await call(client, "where_was_i", { time: "2025-06-01T15:20:00Z" })).body.estimate));
const out = process.env.SMOKE_OUT ?? "./.data/smoke-sheet.jpg";
await writeFile(out, s.images[0]!);
console.log("contact sheet ->", out);
process.exit(0);
