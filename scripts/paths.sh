#!/usr/bin/env bash
# One place that knows where each part of the project lives. Every script SOURCES this file (. "$(dirname "$0")/paths.sh");
# the Makefile runs it with --get NAME to read the same values. It also loads the env file and moves to the workspace root.
#
# Today everything is one repo, so every folder defaults to its place under the root. After the split into several repos,
# put them side by side and set REPOS_DIR (or override single folders):
#   $REPOS_DIR/gateway-frontend   dashboard/ admin/ packages/ui
#   $REPOS_DIR/gateway-backend    gateway/ ml/
#   $REPOS_DIR/gateway-platform   supabase/ infra/
# The workspace repo (this one) keeps scripts/, tests/e2e/ and the .env file.
# Overrides (all optional): REPOS_DIR, FRONTEND_DIR, BACKEND_DIR, PLATFORM_DIR, DASHBOARD_DIR, ADMIN_DIR, GATEWAY_DIR, ML_DIR,
# SUPABASE_DIR, INFRA_DIR, E2E_DIR, ENV_FILE.

_here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$_here/.." && pwd)"
SCRIPTS_DIR="$ROOT/scripts"
if [ -n "${REPOS_DIR:-}" ]; then
  : "${FRONTEND_DIR:=$REPOS_DIR/gateway-frontend}" "${BACKEND_DIR:=$REPOS_DIR/gateway-backend}" "${PLATFORM_DIR:=$REPOS_DIR/gateway-platform}"
else
  : "${FRONTEND_DIR:=$ROOT}" "${BACKEND_DIR:=$ROOT}" "${PLATFORM_DIR:=$ROOT}"
fi
: "${DASHBOARD_DIR:=$FRONTEND_DIR/dashboard}" "${ADMIN_DIR:=$FRONTEND_DIR/admin}"
: "${GATEWAY_DIR:=$BACKEND_DIR/gateway}" "${ML_DIR:=$BACKEND_DIR/ml}"
: "${SUPABASE_DIR:=$PLATFORM_DIR/supabase}" "${INFRA_DIR:=$PLATFORM_DIR/infra}"
: "${E2E_DIR:=$ROOT/tests/e2e}" "${ENV_FILE:=$ROOT/.env}"
export ROOT SCRIPTS_DIR FRONTEND_DIR BACKEND_DIR PLATFORM_DIR DASHBOARD_DIR ADMIN_DIR GATEWAY_DIR ML_DIR SUPABASE_DIR INFRA_DIR E2E_DIR ENV_FILE

if [ "${BASH_SOURCE[0]}" = "$0" ]; then   # run, not sourced: print one value (used by the Makefile)
  [ "${1:-}" = "--get" ] && [ -n "${2:-}" ] || { echo "usage: source scripts/paths.sh   |   scripts/paths.sh --get NAME" >&2; exit 2; }
  echo "${!2}"
  exit 0
fi

cd "$ROOT"
[ -f "$ENV_FILE" ] && { set -a; . "$ENV_FILE"; set +a; }
true
