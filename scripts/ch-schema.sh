#!/usr/bin/env bash
# Applies infra/clickhouse/schema.sql through the HTTP interface (idempotent: CREATE ... IF NOT EXISTS).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && { set -a; . ./.env; set +a; }
URL="${CLICKHOUSE_URL:-http://localhost:8123}"
AUTH=(); [ -n "${CLICKHOUSE_USER:-}" ] && AUTH=(-H "X-ClickHouse-User: $CLICKHOUSE_USER" -H "X-ClickHouse-Key: ${CLICKHOUSE_PASSWORD:-}")
# one statement per request (the HTTP interface does not take several)
python3 - "$URL" "${AUTH[@]}" <<'PY'
import sys, re, urllib.request
url, hdr = sys.argv[1], sys.argv[2:]
headers = dict(zip([h.split(": ")[0] for h in hdr[1::2]], [h.split(": ", 1)[1] for h in hdr[1::2]]))
sql = open("infra/clickhouse/schema.sql").read()
sql = re.sub(r"--[^\n]*", "", sql)
for stmt in [s.strip() for s in sql.split(";") if s.strip()]:
    req = urllib.request.Request(url + "/", data=stmt.encode(), headers=headers, method="POST")
    try:
        urllib.request.urlopen(req, timeout=30).read()
    except urllib.error.HTTPError as e:
        sys.exit("schema error: " + e.read().decode()[:400])
print("schema applied")
PY
