# apple-photos-mcp

[![apple-photos-mcp demo](media/demo.gif)](media/demo.mp4)

[Watch the 24-second demo](media/demo.mp4)

A self-hosted [MCP](https://modelcontextprotocol.io) server that lets Claude (claude.ai on web and phone, or Claude Code) search and look at **your** Apple Photos library: find photos, pick shots for a LinkedIn/X post, answer questions about receipts and documents, and answer "where was I on ...?".

It has two parts:

- **`agent/`** (`photos-sync`): a small Python agent that runs on your Mac. It reads the Photos library read-only and pushes metadata, redacted OCR text and small re-encoded previews to your server over HTTPS.
- **`server/`**: a Next.js app (route handlers only) you deploy to your own Vercel account. It stores the data in Postgres and Vercel Blob and exposes the MCP endpoint at `/api/mcp`, protected by OAuth (Google sign-in, one allowed email).

Each person runs their own instance. Nothing is shared with the authors of this project.

## Architecture

```
 Your Mac (read-only)                          Your Vercel project (https://YOUR-DOMAIN)
 ┌──────────────────────────────┐              ┌───────────────────────────────────────────────┐
 │ photos-sync (LaunchAgent in  │   HTTPS +    │ /api/ingest/*  ──▶ Postgres (Neon or any)      │
 │ ~/Applications/PhotosSync.app)│ device token│                    metadata, OCR, full-text    │
 │  osxphotos, Apple Vision OCR,├─────────────▶│                ──▶ Vercel Blob (private)       │
 │  PhotoKit                    │  (outbound   │                    512px previews,             │
 │  no open port, no tunnel     │   only)      │                    originals kept 24 h         │
 └──────────────────────────────┘              │                                               │
                                               │ /api/mcp  (OAuth 2.1: Better Auth + CIMD,     │
                                               │            Google sign-in, ALLOWED_EMAIL only)│
                                               │ /api/cron/expire (daily cleanup)              │
                                               └───────────────────────▲───────────────────────┘
                                                                       │ MCP over HTTP
                                                          claude.ai connector / Claude Code
```

The Mac only makes outbound requests. The server never connects to the Mac; when Claude asks for a full-resolution original or a missing preview, the server queues a request and the agent picks it up on its next poll (every ~30 s).

## Privacy guarantees (enforced in code and covered by tests)

- **Read-only.** The agent never writes to the Photos library, and nothing in this project posts anywhere.
- **Exclusions.** Hidden photos, Recently Deleted, shared albums and the album **"Not for Claude"** are never synced. Deleting or hiding a photo later sends a tombstone that removes its row *and* its preview.
- **ID documents.** Photos labeled Passport / Driver's License / ID Card / Credit Card send metadata only: no OCR text, no preview, no original.
- **Redaction twice.** OCR text is redacted on the Mac and again on the server: card numbers (Luhn-checked), SSNs, passport/licence/account numbers, long digit runs. Previews are visually masked for the same patterns.
- **No location leaks in files.** Previews are re-encoded (no EXIF/GPS) on the Mac and again on the server. Originals strip GPS/EXIF by default and are deleted after 24 h (Blob TTL + daily cron + check on every poll).
- **Home stays private.** Inside a place alias named `home` (set with `set_place_alias`), coordinates are never shown to Claude.
- **One user.** Only the Google account in `ALLOWED_EMAIL` can sign in; only claude.ai / claude.com client metadata documents are accepted as OAuth clients (`src/auth.ts`).
- **Least-privilege device token.** The Mac's token can only call ingest endpoints. The server stores only its SHA-256; the Mac keeps it in the Keychain.
- **Logs.** Server logs never include photo text, names, places or tokens (`src/lib/log.ts`).
- **Wipe.** `npm run wipe -- --confirm` deletes every row and blob object.

## MCP tools

Core: `search_photos`, `get_photo`, `view_photos` (contact sheet, up to 12), `find_text`, `where_was_i`, `get_timeline`, `suggest_post_photos`, `list_albums`, `list_people`, `library_stats`, `sync_status`, `request_original`, `get_original`, `mark_used`, `exclude_photo`.

Extras: `crop_for_platform`, `save_shortlist` / `get_shortlist` / `list_shortlists` / `delete_shortlist`, `find_similar`, `get_photo_story`, `list_trips` / `get_trip`, `on_this_day`, `recap`, `places_visited`, `list_receipts`, `set_place_alias` / `list_place_aliases` / `delete_place_alias`, `note_photo`, `recent_activity`, `list_exclusions`, `include_photo`, `unmark_used`.

## Prerequisites

| What | Why |
|---|---|
| macOS 14+ with the Photos app and your library | the agent reads it via osxphotos / PhotoKit |
| Xcode Command Line Tools (`xcode-select --install`) | builds the tiny Swift launcher app (`swiftc`, `codesign`) |
| Python 3.12+ | the agent (`requires-python >= 3.12`) |
| Node.js 22+ and npm | the server (`engines.node >= 22`) |
| A Postgres database | [Neon](https://neon.tech) works well (HTTP driver); any Postgres reachable from Vercel is fine |
| A [Vercel](https://vercel.com) account | hosts the server, cron and Blob storage |
| A Vercel Blob store (private) | previews and temporary originals |
| A Google Cloud OAuth client (Web application) | sign-in for the MCP connector |
| A domain or subdomain (optional) | otherwise use the `*.vercel.app` URL |

## Environment variables (server)

All server config is environment variables; see [`server/.env.example`](server/.env.example).

| Variable | Required | Description |
|---|---|---|
| `DATABASE_URL` | yes | Postgres URL. Use `pglite:./.data/pglite` locally for an embedded database. In production, a pooled `postgresql://...` URL. |
| `BETTER_AUTH_SECRET` | yes | Random secret, 32+ chars (`openssl rand -hex 32`). Signs sessions and tokens. |
| `BETTER_AUTH_URL` | yes | Public origin of your deployment, e.g. `https://photos.example.com` (or `http://localhost:3000` locally). |
| `GOOGLE_CLIENT_ID` | yes | Google OAuth client ID. |
| `GOOGLE_CLIENT_SECRET` | yes | Google OAuth client secret. |
| `ALLOWED_EMAIL` | yes | The only Google account allowed to sign in. No default. |
| `CRON_SECRET` | yes | 16+ chars (`openssl rand -hex 16`). Vercel Cron sends it to `/api/cron/expire`. |
| `BLOB_READ_WRITE_TOKEN` | prod | Vercel Blob token; added automatically when you connect a Blob store. When unset, blobs go to `BLOB_DIR` on local disk (dev only). |
| `BLOB_DIR` | no | Local blob directory when there is no Blob token. Default `./.data/blobs`. |
| `LINK_SECRET` | no | 32+ char HMAC key for expiring download links. Derived from `BETTER_AUTH_SECRET` when unset. |
| `SMOKE_OUT` | no | Output path for `npm run smoke`. Default `./.data/smoke-sheet.jpg`. |
| `VERCEL_ENV` | set by Vercel | `scripts/migrate.mjs` runs migrations only when this is `production`. |

## Agent configuration

The agent reads `~/Library/Application Support/photos-sync/config.toml` (create it with `photos-sync init`; see [`agent/config.example.toml`](agent/config.example.toml)).

| Setting | Description |
|---|---|
| `server_url` | Your deployment origin, e.g. `https://photos.example.com`. Env override: `PHOTOS_SYNC_SERVER_URL` (the config file wins if both are set). |
| `me_person` | Your name exactly as tagged in Photos > People. |
| `excluded_album` | Album that is never synced. Default `Not for Claude`. |
| `library_path` | Non-default Photos library path (optional). |
| `max_uploads_per_run`, `monthly_preview_budget` | Throttle preview uploads (Vercel Blob Hobby includes 2,000 writes/month). |
| `sync_interval_s`, `poll_interval_s`, `batch_size`, `vision_ocr` | Tuning; defaults are fine. |

Environment variables: `PHOTOS_SYNC_TOKEN` (device token, overrides the Keychain), `PHOTOS_SYNC_BUNDLE_ID` (app bundle id, LaunchAgent label and Keychain service; default `com.example.photos-sync`; set it when running `install` and `set-token` and it is baked into the LaunchAgent), `PHOTOS_SYNC_CONFIG` (alternate config path).

## Local development (no cloud needed)

```bash
cd server
npm ci
npm test && npm run typecheck
cp .env.example .env.local      # keeps DATABASE_URL=pglite:./.data/pglite (embedded Postgres)
# fill BETTER_AUTH_SECRET, CRON_SECRET, ALLOWED_EMAIL; set BETTER_AUTH_URL=http://localhost:3000
npm run dev                     # http://localhost:3000
npm run smoke                   # seeds fake fixtures in memory, calls tools, writes a contact sheet
```

Agent (on a Mac):

```bash
cd agent
python3.12 -m venv .venv && .venv/bin/pip install -e '.[dev]'
.venv/bin/pytest
.venv/bin/photos-sync --dry-run                          # prints exactly what would leave the Mac; sends nothing
.venv/bin/photos-sync --dry-run --limit 200 --skip-vision
```

## Deploy to Vercel

1. **Fork or push** this repository to your own GitHub account.
2. **Database.** Create a new, empty Postgres database (for example a new Neon project) and copy its *pooled* connection string.
3. **Vercel project.** In Vercel, *Add New > Project*, import your repo and set **Root Directory** to `server`. Framework preset: Next.js.
4. **Environment variables.** In *Settings > Environment Variables* (Production) add `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL=https://YOUR-DOMAIN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ALLOWED_EMAIL=you@example.com`, `CRON_SECRET`. Alternatively run `./scripts/setup-secrets.sh` from a Mac (see step 8), which prompts for the secrets without echoing them and generates the random ones.
5. **Blob.** *Storage > Create > Blob*, choose **private** access, and connect it to the project (this adds `BLOB_READ_WRITE_TOKEN`). Rough size: ~28 KB per preview, so 30k photos is about 0.8 GB; check your plan quota or backfill gradually with `max_uploads_per_run`.
6. **Google OAuth client.** Google Cloud console > *APIs & Services > Credentials > Create credentials > OAuth client ID > Web application*. Authorized redirect URI: `https://YOUR-DOMAIN/api/auth/callback/google`. Put the ID and secret into Vercel. If the consent screen is in "Testing", add your own Google account as a test user.
7. **Domain (optional).** *Settings > Domains*, add e.g. `photos.example.com` and create the DNS record Vercel shows. Make sure `BETTER_AUTH_URL` matches the final URL exactly.
8. **Deploy.** Production builds run database migrations automatically (`vercel-build` runs `scripts/migrate.mjs`). Redeploy after changing env vars. Check `https://YOUR-DOMAIN/api/health`.
9. **Device token.** Create the Mac's ingest-only token:
   ```bash
   cd server && DATABASE_URL='postgresql://...' npx tsx scripts/device-create.ts "My MacBook"
   ```
   It prints a `pst_...` token once. Store it on the Mac with `photos-sync set-token` (step 3 below). `scripts/setup-secrets.sh` does steps 4, 8 (migration) and 9 in one go and writes the token straight into the Keychain. Optional env for it: `VERCEL_PROJECT`, `VERCEL_SCOPE`, `PHOTOS_SYNC_BUNDLE_ID`.

The daily cron (`server/vercel.json`) calls `/api/cron/expire` to delete expired originals and prune the access log.

## Install the Mac agent

1. Install: `cd agent && python3.12 -m venv .venv && .venv/bin/pip install -e .`
2. Configure: `.venv/bin/photos-sync init`, then edit `~/Library/Application Support/photos-sync/config.toml`: set `server_url` to your deployment and `me_person` to your name as tagged in Photos > People (tag yourself first). Create an album named **Not for Claude** for anything you never want synced.
3. Token: `.venv/bin/photos-sync set-token` and paste the `pst_...` token (skip if `setup-secrets.sh` already stored it).
4. Preview what would be sent: `.venv/bin/photos-sync --dry-run`.
5. Build the app bundle and LaunchAgent: `.venv/bin/photos-sync install --build-only`. This creates `~/Applications/PhotosSync.app` (so permissions go to this app, not to Terminal) and `~/Library/LaunchAgents/com.example.photos-sync.plist` (label follows `PHOTOS_SYNC_BUNDLE_ID`).
6. Permissions (you grant these yourself): *System Settings > Privacy & Security > Full Disk Access*, add `~/Applications/PhotosSync.app`. Photos access is requested the first time an original is exported.
7. Start it: `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.example.photos-sync.plist` (or run `photos-sync install` without `--build-only`).
8. Check: `.venv/bin/photos-sync doctor`. Logs are in `~/Library/Logs/photos-sync/`.

Remove with `photos-sync uninstall` (keeps local state and config). If you rebuild the app binary, macOS asks for Full Disk Access again.

## Connect to Claude

**claude.ai (web, desktop and mobile):** *Settings > Connectors > Add custom connector*, URL `https://YOUR-DOMAIN/api/mcp`. Click *Connect* and sign in with the Google account in `ALLOWED_EMAIL`. The connector then works on your phone too.

**Claude Code:**

```bash
claude mcp add --transport http photos https://YOUR-DOMAIN/api/mcp
```

Then run `/mcp` in Claude Code and authenticate. Note that the server only accepts OAuth clients whose Client ID Metadata Document is hosted on `claude.ai` or `claude.com` (`ALLOWED_CLIENT_HOSTS` in `server/src/auth.ts`); widen that set if you want to use another MCP client.

Try: *"Find my best photos from last month for a LinkedIn post"*, *"How much was the grocery receipt on June 1?"*, *"Where was I on 2025-06-01 at 2pm?"*

## Project layout

- `server/app/` route handlers (`/api/mcp`, `/api/ingest/*`, `/api/auth/*`, `/api/cron/expire`, OAuth well-known endpoints)
- `server/src/` auth, MCP tools, ingest, search, redaction, contact sheets; `server/drizzle/` SQL migrations
- `server/tests/` Vitest suite on PGlite with fake fixture data
- `agent/photos_sync/` extraction, redaction, sync loop, CLI, app/LaunchAgent builder; `agent/launcher/` Swift launcher
- `scripts/setup-secrets.sh` optional one-shot secret setup from a Mac

## License

MIT, see [LICENSE](LICENSE). Bundled Inter font files (`server/assets/`) are under the SIL Open Font License 1.1.
