#!/usr/bin/env bash
# One-time: puts the secrets into Vercel (Production only), migrates the new database,
# creates the Mac's ingest-only device token (stored straight into the macOS Keychain).
# Secrets are read with hidden prompts or generated here; nothing is printed or written to disk.
#
# Optional env:
#   VERCEL_PROJECT         Vercel project name to link (default: prompt from `vercel link`)
#   VERCEL_SCOPE           Vercel team/scope slug
#   PHOTOS_SYNC_BUNDLE_ID  Keychain service / LaunchAgent label (default com.example.photos-sync);
#                          must match what the agent uses.
set -euo pipefail
cd "$(dirname "$0")/../server"
V="npx -y vercel@latest"
BUNDLE_ID="${PHOTOS_SYNC_BUNDLE_ID:-com.example.photos-sync}"
$V whoami >/dev/null 2>&1 || $V login
LINK_ARGS=(--yes)
[[ -n "${VERCEL_PROJECT:-}" ]] && LINK_ARGS+=(--project "$VERCEL_PROJECT")
[[ -n "${VERCEL_SCOPE:-}" ]] && LINK_ARGS+=(--scope "$VERCEL_SCOPE")
$V link "${LINK_ARGS[@]}" >/dev/null

echo "1) Your Postgres provider (e.g. Neon console > Connect > Pooled connection) > copy the postgresql:// URL"
read -rsp "   Paste DATABASE_URL: " DB; echo
echo "2) Google Cloud console > your OAuth client > copy Client secret"
read -rsp "   Paste GOOGLE_CLIENT_SECRET: " GSEC; echo
[[ "$DB" == postgres* ]] || { echo "DATABASE_URL must start with postgres"; exit 1; }

add() { printf '%s' "$2" | $V env add "$1" --environment production --sensitive --force >/dev/null && echo "   set $1 (production)"; }
add DATABASE_URL "$DB"
add GOOGLE_CLIENT_SECRET "$GSEC"
add BETTER_AUTH_SECRET "$(openssl rand -hex 32)"
add CRON_SECRET "$(openssl rand -hex 16)"

echo "3) Migrating the database"
VERCEL_ENV=production DATABASE_URL="$DB" node scripts/migrate.mjs

echo "4) Creating the Mac's device token -> Keychain"
TOKEN=$(DATABASE_URL="$DB" npx tsx scripts/device-create.ts "MacBook" --raw)
security add-generic-password -U -s "$BUNDLE_ID" -a device-token -w "$TOKEN"
unset DB GSEC TOKEN
echo "   stored in Keychain (service $BUNDLE_ID)"

echo "5) Redeploy production so the new env vars take effect:"
echo "   push a commit to your connected git repo, or use Vercel dashboard > Deployments > Redeploy."
