"""Modules 3.1a + 3.1b: system keys + intelligence log columns, against the real Supabase, gateway, Redis and ClickHouse.

An eval system key is derived exactly like the eval worker (3.9) will do it (HMAC of the project id with the service key),
registered with system_key_ensure, and used through the normal /v1 path. Its ClickHouse rows must carry source=eval,
the prompt hashes and the requested max tokens; a customer key that tags itself "source=eval" stays source=app.
ClickHouse checks are skipped when ClickHouse is not running. GATEWAY_URL: the normal e2e gateway."""
import os, sys, time, json, hmac, hashlib, subprocess, urllib.request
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


def system_secret(purpose, project):
    mac = hmac.new((purpose + "-key-v1:" + supa.SEC).encode(), project.encode(), hashlib.sha256).hexdigest()
    return "gw_test_" + mac[:48]


def ensure(purpose, org, proj):
    secret = system_secret(purpose, proj)
    st, kid = supa.service("POST", "/rest/v1/rpc/system_key_ensure", {
        "p_org": org, "p_project": proj, "p_purpose": purpose,
        "p_hash": hashlib.sha256(secret.encode()).hexdigest(), "p_prefix": secret[:12]})
    assert st == 200, (st, kid)
    return secret, kid


import datetime
T0 = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(seconds=2)).strftime("%Y-%m-%d %H:%M:%S")  # only this run's rows
jwt, org, proj = supa.owner_setup(project="intel-e2e")
eval_secret, eval_kid = ensure("eval", org, proj)
check(ensure("eval", org, proj)[1] == eval_kid, "system_key_ensure is idempotent (same key id)")
st, rows = supa.as_user(jwt, "GET", f"/rest/v1/api_keys?id=eq.{eval_kid}&select=name,system_purpose,default_tags")
check(st == 200 and rows and rows[0]["system_purpose"] == "eval" and rows[0]["name"] == "Eval", f"the owner sees the Eval system key: {rows}")
st, _ = supa.as_user(jwt, "POST", "/rest/v1/rpc/system_key_ensure", {"p_org": org, "p_project": proj, "p_purpose": "eval", "p_hash": "0" * 64, "p_prefix": "x"})
check(st in (401, 403, 404), f"a signed-in user cannot call system_key_ensure ({st})")

app_secret, app_kid = supa.new_key(jwt, org, proj, "intel-app", {"default_tags": {"source": "eval"}})

E = openai.OpenAI(base_url=GW + "/v1", api_key=eval_secret, max_retries=0)
A = openai.OpenAI(base_url=GW + "/v1", api_key=app_secret, max_retries=0)
run = str(int(time.time()))
msgs = [{"role": "system", "content": "You tag support tickets."}, {"role": "user", "content": f"[[mock:words=3]] card charged twice {run}"}]
for _ in range(2):
    r = E.chat.completions.with_raw_response.create(model="gpt-5-mini", messages=msgs, max_tokens=77, extra_headers={"Cache-Control": "no-store"})
    check(r.http_response.status_code == 200, "the eval key works through the normal /v1 path")
A.chat.completions.create(model="gpt-5-mini", messages=[{"role": "user", "content": f"hello {run}"}], extra_headers={"x-gateway-tags": "source=monitor"})

# revoked by a user -> refused; ensure again -> works again
st, _ = supa.as_user(jwt, "POST", "/rest/v1/rpc/revoke_api_key", {"p_key": eval_kid})
check(st in (200, 204), f"the owner can revoke the eval key ({st})")
time.sleep(float(os.environ.get("KEY_CACHE_WAIT", "1.5")))
try:
    E.chat.completions.create(model="gpt-5-mini", messages=msgs, extra_headers={"Cache-Control": "no-store"})
    check(False, "a revoked eval key is refused")
except openai.AuthenticationError:
    check(True, "a revoked eval key is refused")
ensure("eval", org, proj)
time.sleep(float(os.environ.get("KEY_CACHE_WAIT", "1.5")))
try:
    E.chat.completions.create(model="gpt-5-mini", messages=msgs, extra_headers={"Cache-Control": "no-store"})
    check(True, "ensure re-activates it")
except openai.APIStatusError as e:
    check(False, f"ensure re-activates it ({e.status_code})")

# ---- 3.1b: the mock embedding model behaves like one (through the real gateway path) ----
def cos(a, b):
    import math
    return sum(x * y for x, y in zip(a, b)) / math.sqrt(sum(x * x for x in a) * sum(y * y for y in b))
er = A.embeddings.create(model="text-embedding-3-small", dimensions=512,
                         input=["how do I reset my password", "I forgot my password, how to reset it", "weather in Chennai"])
v = [d.embedding for d in er.data]
check(len(v) == 3 and len(v[0]) == 512, "embeddings through the gateway: 3 x 512 dims")
check(cos(v[0], v[1]) >= 0.8, f"a rephrased question is similar ({cos(v[0], v[1]):.2f} >= 0.8)")
check(cos(v[0], v[2]) <= 0.3, f"an unrelated text is not ({cos(v[0], v[2]):.2f} <= 0.3)")

# ---- ClickHouse columns ----
try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    print("skip: ClickHouse is not running (make ch-up) - column checks not run")
    sys.exit(1 if fails else 0)


def q(sql):
    return urllib.request.urlopen(urllib.request.Request(CH + "/", data=sql.encode(), method="POST"), timeout=30).read().decode().strip()


def rows_for(kid, n, timeout=25):
    end = time.time() + timeout
    while True:
        out = q(f"SELECT api, source, system_hash, prompt_hash, max_tokens_requested FROM gateway.requests WHERE key_id = '{kid}' AND created_at >= toDateTime64('{T0}', 3, 'UTC') FORMAT JSONEachRow")
        rows = [json.loads(l) for l in out.split("\n") if l]
        if len(rows) >= n or time.time() > end:
            return rows
        time.sleep(0.5)


w = subprocess.Popen([BIN], env={**os.environ, "WORKER_ID": "intel", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    ev = rows_for(eval_kid, 3)
    ap = [r for r in rows_for(app_kid, 2) if r["api"] == "chat"]  # the app key also made the embeddings call
finally:
    w.terminate(); w.wait()
check(len(ev) >= 3 and all(r["source"] == "eval" for r in ev), f"eval rows carry source=eval: {[r['source'] for r in ev]}")
check(len({r["prompt_hash"] for r in ev}) == 1 and len(ev[0]["prompt_hash"]) == 32, "the same prompt has the same prompt_hash")
check(all(len(r["system_hash"]) == 32 for r in ev), "the system prompt is hashed")
check(sorted(r["max_tokens_requested"] for r in ev)[-2:] == [77, 77], f"max_tokens_requested recorded: {[r['max_tokens_requested'] for r in ev]}")
check(len(ap) == 1 and ap[0]["source"] == "app" and ap[0]["system_hash"] == "" and ap[0]["prompt_hash"] != ev[0]["prompt_hash"],
      f"a customer key stays source=app even when tagged source=eval: {ap}")
print("intel foundations e2e:", "FAILED" if fails else "all passed")
sys.exit(1 if fails else 0)
