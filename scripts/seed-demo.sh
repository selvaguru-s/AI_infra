#!/usr/bin/env bash
# Fills the demo org with example data (see scripts/seed-demo.py). Needs the dev stack's ClickHouse (scripts/dev-up.sh).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && { set -a; . ./.env; set +a; }
exec tests/e2e/.venv/bin/python scripts/seed-demo.py "$@"
