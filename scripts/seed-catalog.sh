#!/usr/bin/env bash
# Idempotently load supabase/seed/catalog.sql into the configured database.
set -euo pipefail
. "$(dirname "$0")/paths.sh"
psql "$SUPABASE_DB_URL" -q -o /dev/null -v ON_ERROR_STOP=1 -f "$SUPABASE_DIR/seed/catalog.sql"
psql "$SUPABASE_DB_URL" -Atc "select count(*) || ' models, ' || (select count(*) from public.model_routes) || ' routes' from public.models"
