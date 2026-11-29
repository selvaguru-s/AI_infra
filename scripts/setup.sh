#!/usr/bin/env bash
# First-time setup on a new machine (safe to re-run). It checks the tools, creates .env from the example if missing,
# installs dependencies and builds the Go code. It does NOT touch the database (no migrations, no seed) and does NOT
# download any binary. Afterwards start everything with scripts/dev-up.sh. Full guide: docs/team-guide/SETUP.md
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
bad=0; warn=0
ok()   { echo "  ok    $*"; }
miss() { echo "  MISSING  $*"; bad=1; }
note() { echo "  note  $*"; warn=1; }

echo "1/5 Tools"
for t in go node npm python3 redis-server redis-cli psql jq curl; do
  command -v "$t" >/dev/null 2>&1 && ok "$t" || miss "$t (see docs/team-guide/SETUP.md section 1; Ubuntu: sudo apt install redis-server postgresql-client jq curl)"
done
if command -v node >/dev/null 2>&1; then
  major=$(node -v | sed -E 's/^v([0-9]+).*/\1/')
  [ "$major" -ge 20 ] && ok "node v$major" || miss "Node 20 or newer (found v$major)"
fi
if command -v google-chrome >/dev/null 2>&1 || command -v google-chrome-stable >/dev/null 2>&1 || command -v chromium >/dev/null 2>&1; then
  ok "Chrome (only needed for the Playwright tests)"
else
  note "Chrome not found (only needed for the Playwright tests)"
fi

echo "2/5 Environment file (.env)"
if [ ! -f .env ]; then
  cp .env.example .env
  note ".env created from .env.example. Fill in the values your teammate sent you (never commit .env)."
else
  ok ".env exists"
fi
for k in SUPABASE_URL SUPABASE_PUBLISHABLE_KEY SUPABASE_SECRET_KEY SUPABASE_DB_URL; do
  v=$(grep -E "^${k}=" .env | head -1 | cut -d= -f2-)
  [ -n "$v" ] && ok "$k is set" || miss "$k is empty in .env"
done

echo "3/5 Dependencies"
if [ "$bad" -eq 0 ]; then
  npm ci || bad=1
  if [ ! -x tests/e2e/.venv/bin/pip ]; then python3 -m venv tests/e2e/.venv || bad=1; fi
  tests/e2e/.venv/bin/pip install -q -r tests/e2e/requirements.txt || bad=1
else
  note "skipped because something above is missing; fix it and run this script again"
fi

echo "4/5 Go build"
if command -v go >/dev/null 2>&1 && [ "$bad" -eq 0 ]; then
  (cd gateway && go build ./...) && ok "gateway builds" || bad=1
fi

echo "5/5 ClickHouse (optional, for Logs, Usage, Quality, Status pages)"
if [ -x infra/clickhouse/clickhouse ]; then
  ok "binary found"
else
  note "binary not found. Without it the stack still starts but those pages are empty. Get it from https://clickhouse.com (curl https://clickhouse.com/ | sh), then: mv clickhouse infra/clickhouse/clickhouse && chmod +x infra/clickhouse/clickhouse"
fi

echo
if [ "$bad" -ne 0 ]; then
  echo "Setup is NOT complete: fix the MISSING/failed items above and run scripts/setup.sh again."
  exit 1
fi
echo "Setup finished$([ "$warn" -ne 0 ] && echo ' (with notes above)'). Next:"
echo "  scripts/dev-up.sh                         # start everything (dashboard :3000, operator app :3100, gateway :8086)"
echo "  scripts/operator.sh add you@example.com   # optional: operator login for the admin app"
echo "  scripts/dev-down.sh                       # stop everything"
echo "The database is the shared hosted Supabase: do not run make db-migrate or make seed-demo unless the owner says so."
