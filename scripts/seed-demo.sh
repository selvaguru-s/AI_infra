#!/usr/bin/env bash
# Fills the demo org with example data (see scripts/seed-demo.py). Needs the dev stack's ClickHouse (scripts/dev-up.sh).
set -euo pipefail
. "$(dirname "$0")/paths.sh"
exec "$E2E_DIR/.venv/bin/python" "$SCRIPTS_DIR/seed-demo.py" "$@"
