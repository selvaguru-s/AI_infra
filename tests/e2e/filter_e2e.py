"""Azure's content filter results (G1) end to end: real Supabase key, real gateway on the mock LLM (which can play Azure's filter), real logworker and ClickHouse.
A blocked prompt gets a clear 400 with code content_filter; a filtered or cut answer is passed on unchanged and marked; every case lands in the request log
(`filtered` = input | output, `filter_detail` = the categories). Clean answers, even with Azure's all-safe annotations, stay unmarked.
GATEWAY_URL: a gateway on the MOCK LLM (default http://localhost:8086)."""
import os, sys, time, json, subprocess, urllib.request, urllib.error
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
BIN = os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

def chq(sql):
    return urllib.request.urlopen(urllib.request.Request(CH + "/", data=sql.encode(), method="POST"), timeout=30).read().decode().rstrip("\n")

def post(path, body, secret, headers=None):
    h = {"content-type": "application/json", "authorization": "Bearer " + secret, **(headers or {})}
    req = urllib.request.Request(GW + path, data=json.dumps(body).encode(), headers=h, method="POST")
    try:
        r = urllib.request.urlopen(req, timeout=60)
        return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read().decode()

def row(rid, timeout=25):
    end = time.time() + timeout
    while time.time() < end:
        out = chq(f"SELECT status, error_code, filtered, filter_detail FROM gateway.requests WHERE request_id = '{rid}' FORMAT TSV")
        if out:
            return out.split("\t")
        time.sleep(0.4)
    return None

jwt, org, proj = supa.owner_setup(project="filter-e2e")
secret, kid = supa.new_key(jwt, org, proj, "filter", {})
w = subprocess.Popen([BIN], env={**os.environ, "WORKER_ID": "filter-e2e", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
msg = lambda t: [{"role": "user", "content": t}]
try:
    # ---- a clean request: Azure's all-safe annotations are not a filter hit
    st, h, b = post("/v1/chat/completions", {"model": "gpt-5-mini", "messages": msg("[[mock:words=3]] hello")}, secret)
    check(st == 200 and "x-gateway-filter" not in h and "content_filter_results" in b, f"clean answer ({st}): annotated by Azure, not marked by the gateway")
    r = row(h["x-request-id"])
    check(r == ["200", "", "", ""], f"its log row has no filter marks: {r}")

    # ---- the prompt is blocked: a clear 400
    st, h, b = post("/v1/chat/completions", {"model": "gpt-5-mini", "messages": msg("[[mock:filter]] bad")}, secret)
    e = json.loads(b).get("error", {})
    check(st == 400 and e.get("code") == "content_filter" and e.get("type") == "invalid_request_error", f"blocked prompt -> 400 content_filter ({st} {e})")
    check("hate (medium)" in e.get("message", "") and "Azure" not in e.get("message", "") and "Rephrase" in e.get("message", ""), f"the message names the category and no provider: {e.get('message')}")
    check(h.get("x-gateway-filter") == "input", "header x-gateway-filter: input")
    r = row(h["x-request-id"])
    check(r == ["400", "content_filter", "input", '{"hate":"medium"}'], f"logged as input / hate medium: {r}")

    # ---- the same refusal through the Anthropic and Responses endpoints
    st, h, b = post("/v1/messages", {"model": "gpt-5-mini", "max_tokens": 20, "messages": msg("[[mock:filter]] bad")}, secret)
    j = json.loads(b)
    check(st == 400 and j.get("type") == "error" and "content filter" in j["error"]["message"], f"/v1/messages: Anthropic-shaped 400 ({st})")
    check(row(h["x-request-id"])[2:] == ["input", '{"hate":"medium"}'], "/v1/messages refusal is logged as input")
    st, h, b = post("/v1/responses", {"model": "gpt-5-mini", "input": "[[mock:filter]] bad"}, secret)
    check(st == 400 and "content filter" in b, f"/v1/responses: 400 with the clear message ({st})")

    # ---- the answer is filtered: passed on unchanged, marked, logged
    st, h, b = post("/v1/chat/completions", {"model": "gpt-5-mini", "messages": msg("[[mock:filterout]] story")}, secret)
    j = json.loads(b)
    ch0 = j["choices"][0]
    check(st == 200 and ch0["finish_reason"] == "content_filter" and ch0["message"]["content"] == "" and ch0["content_filter_results"]["violence"]["filtered"] is True,
          "filtered answer: 200, body untouched (finish_reason content_filter)")
    check(h.get("x-gateway-filter") == "output", "header x-gateway-filter: output")
    r = row(h["x-request-id"])
    check(r == ["200", "", "output", '{"violence":"medium"}'], f"logged as output / violence medium: {r}")

    # ---- streaming: the cut is noted after the stream
    st, h, b = post("/v1/chat/completions", {"model": "gpt-5-mini", "stream": True, "messages": msg("[[mock:filterout]] story")}, secret)
    events = [json.loads(l[6:]) for l in b.splitlines() if l.startswith("data: {")]
    check(st == 200 and any(c["choices"] and c["choices"][0].get("finish_reason") == "content_filter" for c in events) and b.rstrip().endswith("[DONE]"),
          "stream: the filtered finish reaches the caller and the stream ends normally")
    r = row(h["x-request-id"])
    check(r is not None and r[2:] == ["output", '{"violence":"medium"}'], f"streamed cut is logged as output: {r}")

    # ---- a normal stream stays unmarked
    st, h, b = post("/v1/chat/completions", {"model": "gpt-5-mini", "stream": True, "messages": msg("[[mock:words=3]] hi")}, secret)
    r = row(h["x-request-id"])
    check(st == 200 and r is not None and r[2:] == ["", ""], f"a clean stream has no filter marks: {r}")

    # ---- the log can be searched by the mark
    n = chq(f"SELECT count() FROM gateway.requests WHERE key_id = '{kid}' AND filtered != ''")
    check(n == "5", f"5 filtered requests are findable by the column ({n})")
finally:
    w.terminate()
sys.exit(1 if fails else 0)
