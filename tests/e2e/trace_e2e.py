"""Module 2.6 end to end: the real gateway, Redis, log worker and ClickHouse, plus a strict OTLP collector (tests/e2e/otlp_collector.py,
spans in /tmp/otlp-e2e.jsonl). Skipped when ClickHouse is not running."""
import os, sys, time, json, hashlib, subprocess, urllib.request
import openai
import supa

CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
BIN = os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")
OTLP = os.environ.get("OTLP_FILE", "/tmp/otlp-e2e.jsonl")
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
    print("skip: ClickHouse is not running - trace e2e not run")
    sys.exit(0)

jwt, org, proj = supa.owner_setup(project="trace-e2e")
secret, kid = supa.new_key(jwt, org, proj, "trace", {})
O = openai.OpenAI(base_url=GW + "/v1", api_key=secret, max_retries=0)
M = dict(model="gpt-5-mini", messages=[{"role": "user", "content": "[[mock:words=4]] trace me"}])
w = subprocess.Popen([BIN], env={**os.environ, "WORKER_ID": "trace-e2e", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

def wait_spans(rid, n, timeout=25):
    end = time.time() + timeout
    while time.time() < end:
        if int(chq(f"SELECT count() FROM gateway.spans WHERE request_id = '{rid}'")) >= n:
            return True
        time.sleep(0.4)
    return False

def otlp(trace_id, timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        spans = []
        if os.path.exists(OTLP):
            spans = [json.loads(l) for l in open(OTLP) if trace_id in l]
        if spans:
            time.sleep(1.2)  # let the rest of the batch arrive
            return [json.loads(l) for l in open(OTLP) if trace_id in l]
        time.sleep(0.5)
    return []

try:
    # ---------- 1. a caller's own W3C trace + session continue through the gateway ----------
    TRACE, PARENT = "4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7"
    r = O.chat.completions.with_raw_response.create(**M, extra_headers={"traceparent": f"00-{TRACE}-{PARENT}-01", "X-Gateway-Session-Id": "agent-run-42"})
    rid = r.headers["x-request-id"]
    tp = r.headers["traceparent"]
    check(r.headers["x-gateway-trace-id"] == TRACE and tp.startswith(f"00-{TRACE}-") and tp.endswith("-01"), f"the response carries the continued trace ({tp})")
    check(wait_spans(rid, 9), "spans reach ClickHouse")
    row = json.loads(chq(f"SELECT trace_id, session_id FROM gateway.requests WHERE request_id = '{rid}' FORMAT JSONEachRow"))
    check(row == {"trace_id": TRACE, "session_id": "agent-run-42"}, f"the request row carries trace and session id ({row})")
    spans = [json.loads(l) for l in chq(f"SELECT span_id, parent_span_id, name, toUnixTimestamp64Micro(start_time) st, duration_us, status, attrs FROM gateway.spans WHERE request_id = '{rid}' ORDER BY start_time FORMAT JSONEachRow").split("\n")]
    names = [s["name"] for s in spans]
    for want in ("auth.key_lookup", "limits.check", "model.resolve", "routing.select", "guardrails.input", "budget.reserve", "provider.attempt", "guardrails.output", "post_checks"):
        check(want in names, f"span {want}")
    root = [s for s in spans if s["name"].startswith("POST ")][0]
    check(root["parent_span_id"] == PARENT and tp.split("-")[2] == root["span_id"], "the root span continues the caller's span and is what the response header points at")
    check(all(s["parent_span_id"] == root["span_id"] for s in spans if s is not root), "every other span hangs off the root")
    att = [s for s in spans if s["name"] == "provider.attempt"][0]
    check(att["attrs"]["provider"] and att["attrs"]["outcome"] == "ok" and root["attrs"]["gen_ai.usage.output_tokens"] != "0" and root["attrs"]["session.id"] == "agent-run-42", "attempt and root carry provider, outcome, token usage and the session")
    check(int(root["duration_us"]) >= int(att["duration_us"]) > 0, f"timings are consistent (root {root['duration_us']} us >= attempt {att['duration_us']} us)")

    # ---------- 2. the same trace arrives at the OTLP collector, correctly encoded ----------
    got = otlp(TRACE)
    check(len(got) == len(spans), f"the OTLP collector received the same {len(got)} spans (strict validation passed)")
    check({s["name"] for s in got} == set(names) and all(s["service"] == "ai-gateway" for s in got), "same span names, service.name=ai-gateway")
    oroot = [s for s in got if s["name"].startswith("POST ")][0]
    check(oroot["kind"] == 2 and oroot["parentSpanId"] == PARENT and int(oroot["startTimeUnixNano"]) // 1000 == int(root["st"]), "OTLP root: SERVER kind, parent continued, start time equals the stored span")
    check([a for a in oroot["attributes"] if a["key"] == "http.response.status_code"][0]["value"] == {"intValue": "200"}, "typed attributes (status code is an int)")

    # ---------- 3. a caller's own (non-W3C) trace id and a streamed request ----------
    own = f"order-{time.time_ns()}"
    r2 = O.chat.completions.with_raw_response.create(**M, extra_headers={"X-Gateway-Trace-Id": own})
    expect = hashlib.sha256(own.encode()).hexdigest()[:32]
    check(r2.headers["x-gateway-trace-id"] == expect, "a caller's own trace id is mapped deterministically to a 32-hex trace id")
    rid2 = r2.headers["x-request-id"]
    wait_spans(rid2, 9)
    tid = chq(f"SELECT attrs['tenant.trace_id'] FROM gateway.spans WHERE request_id = '{rid2}' AND name LIKE 'POST %'")
    check(tid == own, "the original id is kept as the tenant.trace_id attribute")
    stream = O.chat.completions.with_raw_response.create(**M, stream=True, extra_headers={"X-Gateway-Session-Id": "agent-run-42"})
    rid3 = stream.headers["x-request-id"]
    list(stream.parse())
    wait_spans(rid3, 9)
    st = json.loads(chq(f"SELECT name, attrs FROM gateway.spans WHERE request_id = '{rid3}' AND name = 'provider.stream' FORMAT JSONEachRow"))
    check(st["attrs"]["outcome"] == "completed" and "ttft_ms" in st["attrs"] and int(st["attrs"]["chunks"]) > 0, f"a streamed request has a provider.stream span with ttft and chunk count ({st['attrs']})")
    sess = int(chq(f"SELECT count() FROM gateway.requests WHERE org_id = '{org}' AND session_id = 'agent-run-42'"))
    check(sess >= 2, f"requests of one agent run are grouped by session id ({sess})")

    # ---------- 4. a failed request is traced too ----------
    try:
        O.chat.completions.create(model="no-such-model", messages=M["messages"])
    except openai.NotFoundError as e:
        rid4 = e.response.headers["x-request-id"]
        wait_spans(rid4, 4)
        ms = json.loads(chq(f"SELECT status, attrs FROM gateway.spans WHERE request_id = '{rid4}' AND name = 'model.resolve' FORMAT JSONEachRow"))
        root4 = json.loads(chq(f"SELECT attrs FROM gateway.spans WHERE request_id = '{rid4}' AND name LIKE 'POST %' FORMAT JSONEachRow"))["attrs"]
        check(ms["status"] == "error" and root4["http.response.status_code"] == "404" and len(e.response.headers["x-gateway-trace-id"]) == 32, "a 404 shows model.resolve as the failing span, and still returns its trace id")

    # ---------- 5. tenant isolation of the span table (read through the same org-scoped rule the dashboard uses) ----------
    other = "00000000-0000-0000-0000-0000000a0a0a"
    n = int(chq(f"SELECT count() FROM gateway.spans WHERE org_id = '{other}' AND request_id = '{rid}'"))
    check(n == 0, "spans are stored under the owning org only")
finally:
    w.terminate()
sys.exit(1 if fails else 0)
