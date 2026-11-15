"""Request logging end to end (module 1.18): real gateway -> real Redis stream -> real log worker -> real Supabase `requests` table.
Uses its own worker process (LOGWORKER_BIN) so it can stop/start it. GATEWAY_URL: the normal e2e gateway."""
import os, sys, time, subprocess, concurrent.futures as cf
import openai
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
BIN = os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

def rows(kid, extra=""):
    st, r = supa.service("GET", f"/rest/v1/requests?key_id=eq.{kid}&select=*&limit=1000{extra}")
    assert st == 200, (st, r)
    return r

def wait_rows(kid, n, timeout=25):
    end = time.time() + timeout
    while time.time() < end:
        r = rows(kid)
        if len(r) >= n:
            return r
        time.sleep(0.5)
    return rows(kid)

def start_worker(tag):
    return subprocess.Popen([BIN], env={**os.environ, "WORKER_ID": tag}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

jwt, org, proj = supa.owner_setup(project="logging-e2e")
secret, kid = supa.new_key(jwt, org, proj, "logging", {"default_tags": {"team": "platform"}})
O = openai.OpenAI(base_url=GW + "/v1", api_key=secret, max_retries=0)
M = dict(model="gpt-5-mini", messages=[{"role": "user", "content": "[[mock:words=5]] log me"}])

w = start_worker("a")
try:
    # ---- 100 requests -> 100 rows ----
    def one(i):
        O.chat.completions.create(**M, extra_headers={"x-gateway-tags": f"customer=c{i % 4},run=e2e"})
    with cf.ThreadPoolExecutor(10) as ex:
        list(ex.map(one, range(100)))
    r = wait_rows(kid, 100)
    check(len(r) == 100, f"100 requests produce 100 rows ({len(r)})")
    check(len({x["request_id"] for x in r}) == 100, "every row has a unique request_id")
    x = r[0]
    check(x["org_id"] == org and x["project_id"] == proj and x["key_id"] == kid and x["key_prefix"] == secret[:12], "tenant identity comes from the key")
    check(x["api"] == "chat" and x["status"] == 200 and x["provider"] and x["model"] and x["credential_source"] == "platform", "api/status/model/provider/credential recorded")
    check(x["prompt_tokens"] > 0 and x["completion_tokens"] > 0 and float(x["cost_usd"]) > 0 and x["latency_ms"] >= 0 and x["attempts"] == 1, f"tokens {x['prompt_tokens']}/{x['completion_tokens']}, cost {x['cost_usd']}, latency {x['latency_ms']} ms")
    check(x["tags"].get("team") == "platform" and x["tags"].get("run") == "e2e" and x["tags"].get("customer", "").startswith("c"), f"tags = key default tags + x-gateway-tags header ({x['tags']})")
    check(all(secret not in str(v) for v in x.values()), "the API key secret is not in the row")

    # ---- errors + streams are logged ----
    try:
        O.chat.completions.create(model="no-such-model", messages=M["messages"])
    except openai.NotFoundError:
        pass
    s = O.chat.completions.create(**M, stream=True, stream_options={"include_usage": True})
    list(s)
    r = wait_rows(kid, 102)
    err = [x for x in r if x["status"] == 404]
    st = [x for x in r if x["stream"]]
    check(len(err) == 1 and err[0]["error_code"] == "model_not_found", "a failed request is logged with its error code")
    check(len(st) == 1 and st[0]["outcome"] == "completed" and st[0]["ttft_ms"] is not None and st[0]["prompt_tokens"] > 0, "a streamed request is logged with ttft and outcome")

    # ---- logging failure/outage never fails a request: stop the worker, keep calling ----
    w.terminate(); w.wait()
    ok = 0
    for _ in range(20):
        O.chat.completions.create(**M); ok += 1
    check(ok == 20, "with the log worker down every request still succeeds")
    time.sleep(1.5)
    check(len(rows(kid)) == 102, "...and nothing was written while the worker was down")
    w = start_worker("b")
    r = wait_rows(kid, 122)
    check(len(r) == 122, f"worker restarted: the 20 queued records arrive, none lost ({len(r)})")

    # ---- RLS: the owner sees them through the Data API, another org sees none ----
    st_, mine = supa.as_user(jwt, "GET", f"/rest/v1/requests?key_id=eq.{kid}&select=request_id&limit=1000")
    check(st_ == 200 and len(mine) == 122, "the org owner reads their rows via the Data API (RLS)")
    jwt2, org2, proj2 = supa.owner_setup(email="cache-other@gateway.local", project="cache-e2e-other")
    st_, theirs = supa.as_user(jwt2, "GET", f"/rest/v1/requests?key_id=eq.{kid}&select=request_id")
    check(st_ == 200 and theirs == [], "another org sees none of them")
    st_, _ = supa.as_user(jwt, "POST", "/rest/v1/requests", {"request_id": "forged", "created_at": "2026-01-01T00:00:00Z", "org_id": org, "project_id": proj, "key_id": kid, "key_prefix": "x", "api": "chat", "status": 200})
    check(st_ in (401, 403), f"a user cannot write log rows through the Data API ({st_})")
finally:
    w.terminate()
sys.exit(1 if fails else 0)
