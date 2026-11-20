#!/usr/bin/env bash
# Starts a LOCAL ClickHouse (single binary, no Docker) on :8123 (HTTP) with data in infra/clickhouse/data, then applies the schema.
# The binary is NOT in git: put it at infra/clickhouse/clickhouse (see docs/decisions.md, module 2.1) or set CLICKHOUSE_BIN.
set -euo pipefail
. "$(dirname "$0")/paths.sh"
BIN="${CLICKHOUSE_BIN:-$INFRA_DIR/clickhouse/clickhouse}"
[ -x "$BIN" ] || { echo "ClickHouse binary not found at $BIN"; exit 1; }
mkdir -p "$INFRA_DIR/clickhouse/data"
if ! curl -fs localhost:8123/ping >/dev/null 2>&1; then
  (cd "$INFRA_DIR/clickhouse/data" && setsid "../clickhouse" server -- --http_port=8123 --tcp_port=9000 --listen_host=127.0.0.1 >../server.log 2>&1 &) 
  for i in $(seq 1 60); do curl -fs localhost:8123/ping >/dev/null 2>&1 && break; sleep 1; done
fi
curl -fs localhost:8123/ping >/dev/null || { echo "ClickHouse did not start; see $INFRA_DIR/clickhouse/server.log"; exit 1; }
"$SCRIPTS_DIR/ch-schema.sh"
echo "ClickHouse ready on http://localhost:8123 (database: gateway)"
