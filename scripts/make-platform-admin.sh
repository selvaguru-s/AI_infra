#!/usr/bin/env bash
# Makes an existing user a PLATFORM admin (the operator who sets prices and adjusts credit). Usage: scripts/make-platform-admin.sh you@example.com
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && { set -a; . ./.env; set +a; }
: "${SUPABASE_DB_URL:?}"
email="${1:?usage: make-platform-admin.sh <email>}"
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -v email="$email" -At <<'SQL'
insert into public.platform_admins (user_id) select id from auth.users where lower(email) = lower(:'email') on conflict do nothing returning user_id;
SQL
echo "done (nothing printed above = no such user, or already an admin)"
