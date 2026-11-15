#!/usr/bin/env bash
# Rebuilds the hourly rollup tables from gateway.requests (deduplicated with FINAL). Use after changing a rollup,
# after a backfill into a table that did not have the views yet, or to repair drift. The INSERT ... SELECT statements are
# generated from the materialized-view definitions in infra/clickhouse/schema.sql so they can never differ from them.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && { set -a; . ./.env; set +a; }
python3 - <<'PY'
import os, re, sys, urllib.request
url = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123") + "/"
hdr = {}
if os.environ.get("CLICKHOUSE_USER"):
    hdr = {"X-ClickHouse-User": os.environ["CLICKHOUSE_USER"], "X-ClickHouse-Key": os.environ.get("CLICKHOUSE_PASSWORD", "")}
def run(stmt):
    try:
        return urllib.request.urlopen(urllib.request.Request(url, data=stmt.encode(), headers=hdr, method="POST"), timeout=600).read().decode()
    except urllib.error.HTTPError as e:
        sys.exit("error: " + e.read().decode()[:400])
sql = re.sub(r"--[^\n]*", "", open("infra/clickhouse/schema.sql").read())
views = re.findall(r"CREATE MATERIALIZED VIEW IF NOT EXISTS gateway\.\w+ TO gateway\.(\w+) AS\s*(.*?);", sql, re.S)
for target, select in views:
    run(f"TRUNCATE TABLE gateway.{target}")
    run(f"INSERT INTO gateway.{target} {select.replace('FROM gateway.requests', 'FROM gateway.requests FINAL', 1)}")
    print(f"rebuilt {target}")
PY
