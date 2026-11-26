"""Training-data collection (Phase 5, F3): gateway -> background sample builder (mask) -> Redis gw:training -> collectorworker -> ClickHouse.
Real everything (hosted Supabase for the switch, Redis, ClickHouse, the mock model). Skipped if ClickHouse is not running.
Checks: off by default; ON via the real database function; chat, messages and responses, streamed and not; nothing raw is stored
(no email, no card, nothing in request_bodies); tools are not collected; OFF stops it; a stopped collector never affects requests and
catches up when it is back. GATEWAY_URL: the normal e2e gateway (KEY_CACHE_TTL_SECONDS=1)."""
import os, sys, time, json, subprocess, urllib.request, urllib.error
import supa

CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
BIN = os.environ.get("COLLECTOR_BIN", "/tmp/collectorworker-bin")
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
    print("skip: ClickHouse is not running (make ch-up) - collect e2e not run")
    sys.exit(0)
try:
    q("SELECT 1 FROM gateway.training_samples LIMIT 1")
except Exception:
    print("skip: gateway.training_samples does not exist (run scripts/ch-schema.sh) - collect e2e not run")
    sys.exit(0)

EMAIL, CARD = "alice.collect@example.com", "4111 1111 1111 1111"
PROMPT = f"please write to {EMAIL} about card {CARD}"


def post(path, body, secret, stream=False):
    h = {"Content-Type": "application/json", "Authorization": f"Bearer {secret}", "x-api-key": secret, "anthropic-version": "2023-06-01"}
    req = urllib.request.Request(GW + path, data=json.dumps(body).encode(), headers=h, method="POST")
    t = time.time()
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read().decode(), time.time() - t
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode(), time.time() - t


def count(proj, where=""):
    return int(q(f"SELECT count() FROM gateway.training_samples WHERE project_id = '{proj}' {where}"))


def wait_count(proj, n, where="", timeout=25):
    end = time.time() + timeout
    while time.time() < end:
        if count(proj, where) >= n:
            return count(proj, where)
        time.sleep(0.5)
    return count(proj, where)


def switch(jwt, proj, on):
    st, body = supa.as_user(jwt, "POST", "/rest/v1/rpc/set_training_collection", {"p_project": proj, "p_on": on, "p_terms": 1})
    assert st in (200, 204), (st, body)
    time.sleep(2.5)  # the gateway's key cache refreshes within a second in e2e


def chat(secret, stream=False, extra=None):
    return post("/v1/chat/completions", {"model": "gpt-5-mini", "messages": [{"role": "system", "content": "You are terse."}, {"role": "user", "content": PROMPT}], "stream": stream, **(extra or {})}, secret)


def messages(secret, stream=False):
    return post("/v1/messages", {"model": "gpt-5-mini", "max_tokens": 200, "system": "You are terse.", "messages": [{"role": "user", "content": PROMPT}], "stream": stream}, secret)


def responses(secret, stream=False):
    return post("/v1/responses", {"model": "gpt-5-mini", "instructions": "You are terse.", "input": PROMPT, "stream": stream}, secret)


def worker():
    return subprocess.Popen([BIN], env={**os.environ, "WORKER_ID": "collect-e2e", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


jwt, org, proj = supa.owner_setup(email="collect-e2e@gateway.local", project="collect-e2e")
secret, kid = supa.new_key(jwt, org, proj, "collect")
w = worker()
try:
    # 1. off by default
    switch(jwt, proj, False)
    for st, body, _ in (chat(secret), chat(secret, stream=True)):
        check(st == 200, "requests work with collection off")
    time.sleep(4)
    check(count(proj) == 0, "collection off: nothing is collected")

    # 2. ON: all six shapes
    switch(jwt, proj, True)
    shapes = {"chat": chat(secret), "chat-s": chat(secret, True), "messages": messages(secret), "messages-s": messages(secret, True),
              "responses": responses(secret), "responses-s": responses(secret, True)}
    check(all(v[0] == 200 for v in shapes.values()), f"all six request shapes answer 200: { {k: v[0] for k, v in shapes.items()} }")
    n = wait_count(proj, 6)
    check(n == 6, f"six requests -> six samples ({n})")
    apis = q(f"SELECT api, stream, count() FROM gateway.training_samples WHERE project_id = '{proj}' GROUP BY api, stream ORDER BY api, stream FORMAT TSV")
    check(apis == "chat\tfalse\t1\nchat\ttrue\t1\nmessages\tfalse\t1\nmessages\ttrue\t1\nresponses\tfalse\t1\nresponses\ttrue\t1", f"one sample per api and stream mode: {apis!r}")
    raw_hits = int(q(f"SELECT count() FROM gateway.training_samples WHERE project_id = '{proj}' AND (positionCaseInsensitive(messages, 'alice.collect') > 0 OR positionCaseInsensitive(answer, 'alice.collect') > 0 OR position(messages, '4111') > 0 OR position(answer, '4111') > 0)"))
    check(raw_hits == 0, f"no email and no card number in any stored sample ({raw_hits} rows have one)")
    row = json.loads(q(f"SELECT * FROM gateway.training_samples WHERE project_id = '{proj}' AND api = 'chat' AND NOT stream LIMIT 1 FORMAT JSONEachRow"))
    msgs = json.loads(row["messages"])
    check([m["role"] for m in msgs] == ["system", "user"] and "[EMAIL]" in msgs[1]["content"] and "[CARD]" in msgs[1]["content"], f"the prompt is stored masked: {msgs[1]['content']!r}")
    check("[EMAIL]" in row["answer"] and "[CARD]" in row["answer"], f"the answer is stored masked: {row['answer']!r}")
    check(row["mask_counts"].get("email", 0) >= 2 and row["mask_counts"].get("card", 0) >= 2, f"mask counts are kept: {row['mask_counts']}")
    check(row["org_id"] == org and row["model"] and row["provider"] and row["prompt_tokens"] > 0, "identity, model, provider and tokens are recorded")
    srow = json.loads(q(f"SELECT answer FROM gateway.training_samples WHERE project_id = '{proj}' AND api = 'chat' AND stream LIMIT 1 FORMAT JSONEachRow"))
    check("[EMAIL]" in srow["answer"], f"the streamed answer is assembled from the chunks: {srow['answer'][:60]!r}")
    bodies = int(q(f"SELECT count() FROM gateway.request_bodies WHERE project_id = '{proj}'"))
    check(bodies == 0, f"raw bodies were NOT written to request_bodies ({bodies})")

    # 3. what is not collected
    tools = {"type": "function", "function": {"name": "f", "parameters": {"type": "object", "properties": {}}}}
    st, _, _ = chat(secret, extra={"tools": [tools]})
    check(st in (200, 400), f"a request with tools is answered or refused by the model ({st})")
    time.sleep(4)
    check(count(proj) == 6, f"a request with tools is not collected ({count(proj)} samples)")
    st, _, _ = post("/v1/chat/completions", {"model": "gpt-5-mini", "messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KGgo="}}]}]}, secret)
    time.sleep(3)
    check(count(proj) == 6, f"a request with an image is not collected ({count(proj)} samples, status {st})")

    # 4. OFF stops it
    switch(jwt, proj, False)
    chat(secret); chat(secret, True)
    time.sleep(4)
    check(count(proj) == 6, f"switched off: no new samples ({count(proj)})")

    # 5. a stopped collector never affects requests; samples wait and arrive when it is back
    switch(jwt, proj, True)
    w.terminate(); w.wait(timeout=10)
    times = []
    for _ in range(5):
        st, _, dt = chat(secret)
        times.append(dt)
        check(st == 200, "collector stopped: the request still succeeds")
    before = count(proj)
    check(before == 6, f"collector stopped: nothing was written meanwhile ({before})")
    w = worker()
    n = wait_count(proj, 11)
    check(n == 11, f"collector back: the 5 waiting samples arrive ({n})")
    print(f"info: with the collector stopped the 5 requests took {', '.join('%.0f ms' % (t * 1000) for t in times)}")
finally:
    try:
        supa.as_user(jwt, "POST", "/rest/v1/rpc/set_training_collection", {"p_project": proj, "p_on": False, "p_terms": 1})
    except Exception:
        pass
    w.terminate()
    q(f"ALTER TABLE gateway.training_samples DELETE WHERE project_id = '{proj}' SETTINGS mutations_sync = 2")

print("collect e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
