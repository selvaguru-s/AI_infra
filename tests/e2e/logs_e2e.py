"""Module 2.3 end to end (real Supabase + gateway + Redis + ClickHouse): the per-org body-storage switch controls what the
gateway logs, and `logworker retention` deletes rows older than each org's retention_days. Skipped without ClickHouse."""
import os, sys, time, json, subprocess, urllib.request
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

def chq(sql):
    return urllib.request.urlopen(urllib.request.Request(CH + "/", data=sql.encode(), method="POST"), timeout=60).read().decode().strip()

try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    print("skip: ClickHouse is not running - logs e2e not run")
    sys.exit(0)

jwt, org, proj = supa.owner_setup(project="logs-e2e")
secret, kid = supa.new_key(jwt, org, proj, "logs", {})
O = openai.OpenAI(base_url=GW + "/v1", api_key=secret, max_retries=0)
M = dict(model="gpt-5-mini", messages=[{"role": "user", "content": "[[mock:words=4]] PRIVATE-PROMPT-MARKER"}])
w = subprocess.Popen([BIN], env={**os.environ, "WORKER_ID": "logs-e2e", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

def wait_row(rid, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        if chq(f"SELECT count() FROM gateway.requests WHERE request_id = '{rid}'") == "1":
            return True
        time.sleep(0.4)
    return False

try:
    # ---- default: metadata only ----
    supa.as_user(jwt, "PATCH", f"/rest/v1/orgs?id=eq.{org}", {"store_bodies": False, "retention_days": 30})
    time.sleep(1.8)
    r1 = O.chat.completions.with_raw_response.create(**M)
    rid1 = r1.headers["x-request-id"]
    check(wait_row(rid1), "request logged (metadata)")
    check(chq(f"SELECT count() FROM gateway.request_bodies WHERE request_id = '{rid1}'") == "0", "store_bodies=false (default): no body is stored")

    # ---- owner switches body storage on through the Data API ----
    st, _ = supa.as_user(jwt, "PATCH", f"/rest/v1/orgs?id=eq.{org}", {"store_bodies": True})
    check(st in (200, 204), "owner turns store_bodies on")
    time.sleep(1.8)
    r2 = O.chat.completions.with_raw_response.create(**M)
    rid2 = r2.headers["x-request-id"]
    check(wait_row(rid2), "request logged")
    time.sleep(1)
    got = chq(f"SELECT request_body, response_body, truncated FROM gateway.request_bodies WHERE org_id = '{org}' AND request_id = '{rid2}' FORMAT JSONEachRow")
    b = json.loads(got) if got else {}
    check("PRIVATE-PROMPT-MARKER" in b.get("request_body", "") and "choices" in b.get("response_body", "") and b.get("truncated") is False, "store_bodies=true: prompt and response are stored")
    big = O.chat.completions.with_raw_response.create(model="gpt-5-mini", messages=[{"role": "user", "content": "[[mock:words=3]] " + "x" * 40000}])
    ridb = big.headers["x-request-id"]
    wait_row(ridb); time.sleep(1)
    tb = chq(f"SELECT truncated, length(request_body) FROM gateway.request_bodies WHERE request_id = '{ridb}' FORMAT TSV").split("\t")
    check(tb[0] == "true" and int(tb[1]) <= 16384, f"a 40 KB prompt is capped at 16 KB and flagged ({tb})")
    st, _ = supa.as_user(jwt, "PATCH", f"/rest/v1/orgs?id=eq.{org}", {"store_bodies": False})

    # ---- DB guards ----
    st, _ = supa.as_user(jwt, "PATCH", f"/rest/v1/orgs?id=eq.{org}", {"retention_days": 0})
    check(st == 400, "retention_days must be 1-365 (database check)")
    st, _ = supa.as_user(jwt, "PATCH", f"/rest/v1/orgs?id=eq.{org}", {"retention_days": 400})
    check(st == 400, "retention_days above 365 refused")

    # ---- retention job ----
    supa.as_user(jwt, "PATCH", f"/rest/v1/orgs?id=eq.{org}", {"retention_days": 7})
    def seed(rid, days_ago):
        chq(f"INSERT INTO gateway.requests (request_id, created_at, org_id, project_id, key_id, key_prefix, api, status) VALUES ('{rid}', now64(3) - INTERVAL {days_ago} DAY, '{org}', '{proj}', '{kid}', 'gw_live_ret0', 'chat', 200)")
        chq(f"INSERT INTO gateway.request_bodies (request_id, created_at, org_id, project_id, request_body, response_body, truncated) VALUES ('{rid}', now64(3) - INTERVAL {days_ago} DAY, '{org}', '{proj}', 'q', 'a', 0)")
    tag = str(time.time_ns())
    seed(f"ret-new-{tag}", 2); seed(f"ret-old-{tag}", 20)
    r = subprocess.run([BIN, "retention"], env={**os.environ, "CLICKHOUSE_URL": CH}, capture_output=True, text=True, timeout=300)
    check(r.returncode == 0 and "retention applied" in r.stdout, "logworker retention exits cleanly")
    for tbl in ("requests", "request_bodies"):
        new = chq(f"SELECT count() FROM gateway.{tbl} WHERE request_id = 'ret-new-{tag}'")
        old = chq(f"SELECT count() FROM gateway.{tbl} WHERE request_id = 'ret-old-{tag}'")
        check(new == "1" and old == "0", f"{tbl}: org with retention_days=7 keeps the 2-day-old row and loses the 20-day-old row")
    supa.as_user(jwt, "PATCH", f"/rest/v1/orgs?id=eq.{org}", {"retention_days": 30})
    check(chq(f"SELECT count() FROM gateway.requests WHERE request_id = '{rid2}'") == "1", "recent requests are untouched by the job")
finally:
    w.terminate()
    supa.as_user(jwt, "PATCH", f"/rest/v1/orgs?id=eq.{org}", {"store_bodies": False, "retention_days": 30})
sys.exit(1 if fails else 0)
