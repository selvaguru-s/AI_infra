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
# The test inserts its OWN uniquely named rows into the Postgres log and checks exactly those: the shared dev database also holds thousands of old
# rows (and ClickHouse copies that were deleted since), which no test can promise anything about. One known limit worth knowing: ClickHouse remembers
# the last 10,000 insert blocks (non_replicated_deduplication_window) and silently drops an identical re-sent block, so a backfill cannot bring back rows
# that were DELETED from ClickHouse while their block is still remembered. Fresh ids (a new nonce every run) always make fresh blocks.
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
TAG = f"bf{time.time_ns()}"
N = 1200  # more than one backfill batch (1000), so the paging is exercised
base = time.time() - 3600
def iso(i):  # millisecond precision at the source, like the gateway writes it
    t = base + i
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t)) + ".123+00:00"
pg_rows = [{"request_id": f"req_{TAG}_{i:05d}", "created_at": iso(i), "org_id": org, "project_id": proj, "key_id": kid, "key_prefix": "gw_live_bf01", "api": "chat", "status": 200,
            "model": "gpt-5-mini", "provider": "openai", "prompt_tokens": 10, "completion_tokens": 5, "cost_usd": "0.00001", "latency_ms": 100, "attempts": 1, "tags": {"backfill": TAG}} for i in range(N)]
for i in range(0, N, 400):
    st, out = supa.service("POST", "/rest/v1/requests", pg_rows[i:i + 400])
    assert st < 300, (st, out)
# PostgREST answers at most 1000 rows per request: count in pages
pg_count = 0
for off in range(0, N + 1, 1000):
    st, got = supa.service("GET", f"/rest/v1/requests?select=request_id&request_id=like.req_{TAG}_*&order=request_id&limit=1000&offset={off}")
    assert st == 200, (st, got)
    pg_count += len(got)
check(pg_count == N, f"{N} test rows are in the Postgres log ({pg_count})")
mine = f"startsWith(request_id, 'req_{TAG}_')"
check(int(q(f"SELECT count() FROM gateway.requests WHERE {mine}")) == 0, "none of them is in ClickHouse yet")
env = {**os.environ, "CLICKHOUSE_URL": CH}
for i in (1, 2):  # twice: it must be repeatable
    r = subprocess.run([BIN, "backfill"], env=env, capture_output=True, text=True, timeout=600)
    check(r.returncode == 0, f"backfill run {i} exits cleanly")
    if r.returncode != 0:
        print((r.stdout + r.stderr)[-600:])
# a backfill re-inserts rows the live worker already delivered: the raw table collapses them at merge time, the rollups must be rebuilt
r = subprocess.run([os.path.join(os.environ.get("SCRIPTS_DIR", os.path.join(ROOT, "scripts")), "ch-rebuild-rollups.sh")], capture_output=True, text=True, timeout=600, cwd=ROOT)
check(r.returncode == 0 and "rebuilt requests_hourly" in r.stdout, "rollups rebuilt from the deduplicated raw table after the backfill")
q("OPTIMIZE TABLE gateway.requests FINAL")
have = int(q(f"SELECT uniqExact(request_id) FROM gateway.requests WHERE {mine}"))
check(have == N, f"every one of the {N} test rows is in ClickHouse after the backfill (found {have})")
total = int(q(f"SELECT count() FROM gateway.requests WHERE {mine}"))
check(total == N, f"running the backfill twice created no duplicates ({total} rows for {N} requests)")
sums = q(f"SELECT sum(prompt_tokens), sum(completion_tokens), toString(sum(cost_usd)), any(tags['backfill']), min(toString(created_at)) FROM gateway.requests WHERE {mine} FORMAT TSV").split("\t")
check(int(sums[0]) == N * 10 and int(sums[1]) == N * 5 and abs(float(sums[2]) - N * 0.00001) < 1e-9 and sums[3] == TAG, f"values and tags arrive intact: {sums[:4]}")
check(sums[4].endswith(".123"), f"the millisecond timestamp survives the copy ({sums[4]})")

# ---- clean up: the Postgres rows (they would be copied by every later backfill) and the ClickHouse rows, then rebuild the rollups without them ----
supa.service("DELETE", f"/rest/v1/requests?request_id=like.req_{TAG}_*")
q(f"ALTER TABLE gateway.requests DELETE WHERE {mine} SETTINGS mutations_sync = 2")
subprocess.run([os.path.join(os.environ.get("SCRIPTS_DIR", os.path.join(ROOT, "scripts")), "ch-rebuild-rollups.sh")], capture_output=True, text=True, timeout=600, cwd=ROOT)
sys.exit(1 if fails else 0)
