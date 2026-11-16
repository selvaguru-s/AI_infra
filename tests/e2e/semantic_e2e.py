"""Module 3.4b: semantic cache over HTTP, against the real gateway, embedder (mock embeddings), Supabase pgvector and Redis.

GATEWAY_URL: a gateway with KEY_CACHE_TTL_SECONDS=1 and a generous SEMANTIC_CACHE_TIMEOUT_MS (the hosted dev database is
far away). Checks: a rephrased question is answered from the cache; another project and another org never are; an
unrelated question is not; the request log says "semantic" with the saved cost; the extra latency of a miss is measured."""
import os, sys, time, json, subprocess, urllib.request, statistics
import openai
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
BIN = os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")
WAIT = float(os.environ.get("KEY_CACHE_WAIT", "1.6"))
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def project(email, name):
    jwt, org, proj = supa.owner_setup(email, name)
    # the mock embedding model only matches shared words (~0.81 for the paraphrase below), so the projects use 0.8
    st, _ = supa.as_user(jwt, "PATCH", f"/rest/v1/projects?id=eq.{proj}", {"cache_settings": {"semantic": {"enabled": True, "threshold": 0.8, "ttl_seconds": 600}}})
    assert st in (200, 204), st
    secret, kid = supa.new_key(jwt, org, proj, "semantic")
    return org, proj, kid, openai.OpenAI(base_url=GW + "/v1", api_key=secret, max_retries=0)


org, proj, kid, A = project("semantic-e2e@gateway.local", "semantic-e2e")
_, proj2, _, B = project("semantic-e2e@gateway.local", "semantic-e2e-2")    # same org, another project
_, _, _, C = project("semantic-other@gateway.local", "semantic-other")    # another org
time.sleep(WAIT)
run = str(time.time_ns())  # every run uses fresh wording, so earlier runs' entries cannot answer
SYSTEM = {"role": "system", "content": f"You help with accounts {run}."}


def ask(client, q, **extra):
    t0 = time.time()
    raw = client.chat.completions.with_raw_response.create(model="gpt-5-mini", temperature=0, messages=[SYSTEM, {"role": "user", "content": q}], **extra)
    return raw.headers, raw.parse(), time.time() - t0


def stored(p, n=1, secs=15):
    end = time.time() + secs
    while time.time() < end:
        st, rows = supa.service("GET", f"/rest/v1/semantic_cache?project_id=eq.{p}&select=id")
        if st == 200 and len(rows) >= n:
            return True
        time.sleep(0.4)
    return False


h, r1, _ = ask(A, "[[mock:words=6]] How do I reset my password?")
check(h["x-gateway-cache"] == "miss" and h.get("x-gateway-semantic") == "miss", f"first question: a miss [{h.get('x-gateway-semantic')}]")
check(stored(proj), "the answer was stored in the semantic cache (pgvector) after the response")
h, r2, _ = ask(A, "[[mock:words=6]] I forgot my password, how to reset it")
check(h["x-gateway-cache"] == "semantic" and float(h["x-gateway-cache-similarity"]) >= 0.8, f"a rephrased question is answered from the cache [{h.get('x-gateway-cache')} {h.get('x-gateway-cache-similarity')}]")
check(r2.choices[0].message.content == r1.choices[0].message.content, "with the stored answer")
h, _, _ = ask(A, "[[mock:words=6]] What is the weather in Chennai?")
check(h["x-gateway-cache"] != "semantic", "an unrelated question is not")
h, _, _ = ask(B, "[[mock:words=6]] I forgot my password, how to reset it")
check(h["x-gateway-cache"] != "semantic", "another project of the same org never gets this project's answer")
h, _, _ = ask(C, "[[mock:words=6]] I forgot my password, how to reset it")
check(h["x-gateway-cache"] != "semantic", "another org never gets it")
h, _, _ = ask(A, "[[mock:words=6]] I forgot my password, how to reset it", extra_headers={"Cache-Control": "no-store"})
check(h.get("x-gateway-semantic") == "bypass:no-store", "Cache-Control: no-store bypasses it")

# latency: a miss costs one embedding + one lookup. Compare unique questions with the cache on vs off.
def p95(xs):
    return sorted(xs)[max(int(len(xs) * 0.95) - 1, 0)]
on = [ask(A, f"[[mock:words=2]] unique question number {i} {run}")[2] for i in range(10)]
st, _ = supa.as_user(supa.owner_setup("semantic-e2e@gateway.local", "semantic-e2e")[0], "PATCH", f"/rest/v1/projects?id=eq.{proj}", {"cache_settings": {}})
time.sleep(WAIT)
off = [ask(A, f"[[mock:words=2]] another unique question {i} {run}")[2] for i in range(10)]
added = (p95(on) - p95(off)) * 1000
print(f"info: semantic cache on a miss: p95 {p95(on)*1000:.0f} ms vs {p95(off)*1000:.0f} ms off (added ~{added:.0f} ms; median added "
      f"{(statistics.median(on) - statistics.median(off)) * 1000:.0f} ms) against the hosted dev database")

# the request log records the hit
try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    print("skip: ClickHouse is not running - log check not run")
    sys.exit(1 if fails else 0)
w = subprocess.Popen([BIN], env={**os.environ, "WORKER_ID": "semantic", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
row = None
try:
    end = time.time() + 25
    while time.time() < end and not row:
        q = urllib.request.Request(CH + "/", data=f"SELECT cache, toFloat64(saved_cost_usd) AS saved, prompt_tokens, saved_tokens FROM gateway.requests WHERE key_id = '{kid}' AND cache = 'semantic' LIMIT 1 FORMAT JSONEachRow".encode(), method="POST")
        out = urllib.request.urlopen(q, timeout=10).read().decode().strip()
        row = json.loads(out) if out else None
        if not row:
            time.sleep(0.5)
finally:
    w.terminate(); w.wait()
check(row is not None and row["saved"] > 0 and row["prompt_tokens"] == 0 and row["saved_tokens"] > 0, f"the request log records cache=semantic with the saved cost and tokens: {row}")
print("semantic e2e:", "FAILED" if fails else "all passed")
sys.exit(1 if fails else 0)
