#!/usr/bin/env bash
# Apply supabase/migrations/*.sql in order, once each, tracked in public.schema_migrations.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && { set -a; . ./.env; set +a; }
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -q -c "create table if not exists public.schema_migrations(name text primary key, applied_at timestamptz default now()); alter table public.schema_migrations enable row level security;"
for f in supabase/migrations/*.sql; do
  n=$(basename "$f")
  if [ "$(psql "$SUPABASE_DB_URL" -Atc "select 1 from public.schema_migrations where name='$n'")" = "1" ]; then continue; fi
  echo "applying $n"
  psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -q -1 -f "$f"
  psql "$SUPABASE_DB_URL" -q -c "insert into public.schema_migrations(name) values ('$n')"
done
