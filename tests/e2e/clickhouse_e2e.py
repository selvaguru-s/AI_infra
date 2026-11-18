"""Gateway -> Redis stream -> logworker -> ClickHouse (module 2.1), real everything. Skipped if ClickHouse is not running.
Also runs `logworker backfill` from the Postgres log and checks it is complete and repeatable. GATEWAY_URL: the normal e2e gateway."""
import os, sys, time, json, subprocess, urllib.request, concurrent.futures as cf
import openai
import supa

CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
BIN = os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

def q(sql):
    req = urllib.request.Request(CH + "/", data=sql.encode(), method="POST")
    return urllib.request.urlopen(req, timeout=30).read().decode().strip()

try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    print("skip: ClickHouse is not running (make ch-up) - clickhouse e2e not run")
    sys.exit(0)

def worker(tag, extra=None):
    env = {**os.environ, "WORKER_ID": tag, "CLICKHOUSE_URL": CH, **(extra or {})}
    return subprocess.Popen([BIN], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

def wait_count(kid, n, timeout=25):
    end = time.time() + timeout
    while time.time() < end:
        c = int(q(f"SELECT count() FROM gateway.requests WHERE key_id = '{kid}'"))
        if c >= n:
            return c
        time.sleep(0.5)
    return int(q(f"SELECT count() FROM gateway.requests WHERE key_id = '{kid}'"))

jwt, org, proj = supa.owner_setup(project="clickhouse-e2e")
secret, kid = supa.new_key(jwt, org, proj, "ch", {"default_tags": {"team": "data"}})
O = openai.OpenAI(base_url=GW + "/v1", api_key=secret, max_retries=0)
M = dict(model="gpt-5-mini", messages=[{"role": "user", "content": "[[mock:words=5]] clickhouse"}])

w = worker("ch1")
try:
    def one(i):
        O.chat.completions.create(**M, extra_headers={"x-gateway-tags": f"customer=c{i % 3}"})
    with cf.ThreadPoolExecutor(10) as ex:
        list(ex.map(one, range(100)))
    n = wait_count(kid, 100)
    check(n == 100, f"100 gateway requests -> 100 ClickHouse rows ({n})")
    row = json.loads(q(f"SELECT * FROM gateway.requests WHERE key_id = '{kid}' LIMIT 1 FORMAT JSONEachRow"))
    check(row["org_id"] == org and row["project_id"] == proj and row["api"] == "chat" and row["status"] == 200 and row["provider"], "identity, api, status, provider recorded")
    check(row["tags"].get("team") == "data" and row["tags"].get("customer", "").startswith("c"), f"tags are a Map: {row['tags']}")
    sums = q(f"SELECT sum(prompt_tokens), sum(completion_tokens), toString(sum(cost_usd)), uniqExact(request_id) FROM gateway.requests WHERE key_id = '{kid}' FORMAT TSV").split("\t")
    check(int(sums[0]) > 0 and int(sums[1]) > 0 and float(sums[2]) > 0 and sums[3] == "100", f"token/cost sums are queryable: {sums}")
    by_customer = q(f"SELECT tags['customer'] c, count() FROM gateway.requests WHERE key_id = '{kid}' GROUP BY c ORDER BY c FORMAT TSV")
    check([l.split("\t")[0] for l in by_customer.split("\n")] == ["c0", "c1", "c2"], "group-by on a tag works")

    # worker down -> requests still succeed -> restart -> nothing lost
    w.terminate(); w.wait()
    for _ in range(20):
        O.chat.completions.create(**M)
    time.sleep(1.5)
    check(wait_count(kid, 100, timeout=1) == 100, "nothing is written while the worker is down")
    w = worker("ch2")
    check(wait_count(kid, 120) == 120, "after restart the 20 queued records arrive")
    check(int(q(f"SELECT uniqExact(request_id) FROM gateway.requests WHERE key_id = '{kid}'")) == 120, "no duplicates")
finally:
    w.terminate()

# ---- backfill from the temporary Postgres log ----
st, rows = supa.service("GET", "/rest/v1/requests?select=request_id&limit=100000")
pg_total = len(rows)
env = {**os.environ, "CLICKHOUSE_URL": CH}
for i in (1, 2):  # twice: it must be repeatable
    r = subprocess.run([BIN, "backfill"], env=env, capture_output=True, text=True, timeout=300)
    check(r.returncode == 0, f"backfill run {i} exits cleanly")
    if r.returncode != 0:
        print((r.stdout + r.stderr)[-600:])
# a backfill re-inserts rows the live worker already delivered: the raw table collapses them at merge time, the rollups must be rebuilt
r = subprocess.run(["scripts/ch-rebuild-rollups.sh"], capture_output=True, text=True, timeout=300)
check(r.returncode == 0 and "rebuilt requests_hourly" in r.stdout, "rollups rebuilt from the deduplicated raw table after the backfill")
q("OPTIMIZE TABLE gateway.requests FINAL")
distinct_pg = int(q("SELECT uniqExact(request_id) FROM gateway.requests WHERE request_id IN (SELECT request_id FROM gateway.requests)"))
missing = 0
ids = [r["request_id"] for r in rows]
for i in range(0, len(ids), 500):
    chunk = ",".join("'" + x + "'" for x in ids[i:i + 500])
    missing += len(ids[i:i + 500]) - int(q(f"SELECT uniqExact(request_id) FROM gateway.requests WHERE request_id IN ({chunk})"))
check(pg_total > 0 and missing == 0, f"every one of the {pg_total} Postgres log rows is in ClickHouse after backfill (missing: {missing})")
total_rows = int(q("SELECT count() FROM gateway.requests WHERE request_id IN (SELECT request_id FROM gateway.requests GROUP BY request_id HAVING count() > 1)"))
check(total_rows == 0, "running the backfill twice created no duplicates")
sys.exit(1 if fails else 0)
