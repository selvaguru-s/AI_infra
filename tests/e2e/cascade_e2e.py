"""Cascade end to end (module 3.14a): real Supabase (agent with a cascade setting, its CHECK constraint), real gateway + mock LLM +
log worker + ClickHouse. The number of calls is counted AT THE MOCK (/_stats "models"), not from gateway headers.
Needs a gateway started with KEY_CACHE_TTL_SECONDS=1 (scripts/e2e.sh does that). GATEWAY_URL / MOCK_URL: the gateway and its mock."""
import os, sys, time, json, subprocess, urllib.request, urllib.error
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
MOCK = os.environ.get("MOCK_URL", "http://localhost:9001")
CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
BIN = os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")
WAIT = float(os.environ.get("KEY_CACHE_WAIT", "1.8"))
STRONG, CHEAP = "gpt-5", "gpt-5-nano"
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def counts():
    return json.load(urllib.request.urlopen(MOCK + "/_stats"))["models"]


def delta(before):
    """Calls the mock saw since `before`, split in cheap / strong (the mock lowercases the model name the gateway sent)."""
    after = counts()
    d = {k: after.get(k, 0) - before.get(k, 0) for k in after}
    cheap = sum(v for k, v in d.items() if "nano" in k)
    strong = sum(v for k, v in d.items() if "nano" not in k)
    return cheap, strong


jwt, org, proj = supa.owner_setup("cascade-e2e@gateway.local", "cascade-e2e")
supa.service("DELETE", f"/rest/v1/model_profiles?org_id=eq.{org}&name=like.cas-*")

# ---- the database refuses a damaged cascade setting
for bad in ({"model": "x", "checks": ["bogus"]}, {"checks": ["json"]}, {"model": "x", "extra": 1}, [1], {"model": "BAD NAME"}):
    st, out = supa.as_user(jwt, "POST", "/rest/v1/model_profiles", {"org_id": org, "name": "cas-bad", "mode": "specific", "fixed_model": STRONG, "cascade": bad})
    check(st >= 400, f"the database refuses cascade {json.dumps(bad)} (status {st})")

st, rows = supa.as_user(jwt, "POST", "/rest/v1/model_profiles",
                        {"org_id": org, "name": "cas-bot", "mode": "specific", "fixed_model": STRONG, "cascade": {"model": CHEAP}}, {"Prefer": "return=representation"})
assert st == 201, (st, rows)
bot = rows[0]
st, rows = supa.as_user(jwt, "POST", "/rest/v1/model_profiles", {"org_id": org, "name": "cas-plain", "mode": "specific", "fixed_model": STRONG}, {"Prefer": "return=representation"})
assert st == 201, (st, rows)
secret, kid = supa.new_key(jwt, org, proj, "cascade-e2e")
time.sleep(WAIT)
nonce = str(time.time_ns())[-6:]


def chat(text, extra=None, agent="cas-bot"):
    b = {"model": "default", "max_tokens": 50, "messages": [{"role": "user", "content": f"{text} {nonce}"}], **(extra or {})}
    hdr = {"Content-Type": "application/json", "Authorization": "Bearer " + secret, "X-Agent": agent}
    req = urllib.request.Request(GW + "/v1/chat/completions", json.dumps(b).encode(), hdr)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            body = r.read().decode()
            return r.status, dict((k.lower(), v) for k, v in r.headers.items()), body
    except urllib.error.HTTPError as e:
        return e.code, dict((k.lower(), v) for k, v in e.headers.items()), e.read().decode()


rows_seen = {}

# ---- 1. the cheap answer passes: ONE call, to the cheap model
b = counts()
st, h, body = chat("say hello [[mock:words=4]]")
cheap, strong = delta(b)
check(st == 200 and (cheap, strong) == (1, 0), f"pass: one call at the mock, to the cheap model only (cheap={cheap} strong={strong}, status {st})")
check(h.get("x-gateway-cascade") == "accepted" and h.get("x-model-used") == CHEAP, f"pass: answered by {CHEAP}, header accepted ({h.get('x-model-used')}, {h.get('x-gateway-cascade')})")
rows_seen["pass"] = (h["x-request-id"], float(h["x-gateway-cost-usd"]))

# ---- 2. each failed check: TWO calls and the strong answer
cases = [
    ("empty", f"say hello [[mock:emptymodel={CHEAP}]] [[mock:words=4]]", None, "empty"),
    ("refusal", f"say hello [[mock:refusemodel={CHEAP}]]", None, "refusal"),
    ("json", f"give me data [[mock:badjsonmodel={CHEAP}]]", {"response_format": {"type": "json_object"}}, "json"),
]
for name, text, extra, want_check in cases:
    b = counts()
    st, h, body = chat(text, extra)
    cheap, strong = delta(b)
    ans = ""
    try:
        ans = json.loads(body)["choices"][0]["message"]["content"]
    except Exception:
        pass
    check(st == 200 and (cheap, strong) == (1, 1), f"{name}: two calls at the mock, one each (cheap={cheap} strong={strong}, status {st})")
    # the strong model answered: its mock reply is the echo of the prompt (or "w1 w2 ..."), never the cheap model's bad reply
    check(h.get("x-gateway-cascade") == "escalated" and h.get("x-model-used") == STRONG and ans.strip() not in ("", "this is not json") and "can't help" not in ans,
          f"{name}: the strong answer is returned ({h.get('x-model-used')}, {h.get('x-gateway-cascade')}, {ans[:40]!r})")
    rows_seen[name] = (h["x-request-id"], float(h["x-gateway-cost-usd"]), want_check)

# ---- 3. the cheap model failing on its route also escalates (one failed call at the mock, then the strong answer)
b = counts()
st, h, body = chat(f"say hello [[mock:failmodel={CHEAP}]]")
cheap, strong = delta(b)
check(st == 200 and h.get("x-model-used") == STRONG and h.get("x-gateway-cascade") == "escalated" and strong == 1 and cheap >= 1,
      f"cheap model failing: escalated to the strong answer (cheap calls={cheap} strong={strong}, {h.get('x-model-used')})")
rows_seen["error"] = (h["x-request-id"], float(h["x-gateway-cost-usd"]), None)

# ---- 4. skipped: streaming, an agent without a cascade, an unrelated model
b = counts()
req = urllib.request.Request(GW + "/v1/chat/completions", json.dumps({"model": "default", "stream": True, "messages": [{"role": "user", "content": f"stream {nonce}"}]}).encode(),
                             {"Content-Type": "application/json", "Authorization": "Bearer " + secret, "X-Agent": "cas-bot"})
with urllib.request.urlopen(req, timeout=30) as r:
    r.read()
    sh = dict((k.lower(), v) for k, v in r.headers.items())
cheap, strong = delta(b)
check(sh.get("x-gateway-cascade", "").startswith("skipped") and (cheap, strong) == (0, 1), f"stream: the cascade is skipped ({sh.get('x-gateway-cascade')}, cheap={cheap} strong={strong})")
b = counts()
st, h, body = chat("say hello", agent="cas-plain")
cheap, strong = delta(b)
check(st == 200 and "x-gateway-cascade" not in h and (cheap, strong) == (0, 1), f"an agent without a cascade: strong only, no cascade header (cheap={cheap} strong={strong})")

# ---- 5. the request log: the record, the cost equal to the header
try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
    have_ch = True
except Exception:
    have_ch = False
if not have_ch:
    print("skip: ClickHouse is not running, the request-log checks are skipped")
else:
    w = subprocess.Popen([BIN], env={**os.environ, "WORKER_ID": "cascade", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for name, vals in rows_seen.items():
            rid, hdr_cost = vals[0], vals[1]
            row = None
            for _ in range(60):
                q = urllib.request.Request(CH + "/", data=(f"SELECT cascade, cost_usd, model, prompt_tokens FROM gateway.requests WHERE request_id = '{rid}' FORMAT JSONEachRow").encode(), method="POST")
                out = urllib.request.urlopen(q, timeout=5).read().decode().strip()
                if out:
                    row = json.loads(out.splitlines()[0])
                    break
                time.sleep(0.5)
            if not row:
                check(False, f"{name}: the request row reached ClickHouse")
                continue
            rec = json.loads(row["cascade"]) if row["cascade"] else {}
            steps = rec.get("steps", [])
            check(abs(row["cost_usd"] - hdr_cost) < 1e-7, f"{name}: logged cost {row['cost_usd']} equals the header {hdr_cost}")
            if name == "pass":
                check(rec.get("escalated") is False and len(steps) == 1 and steps[0]["outcome"] == "accepted" and row["model"] == CHEAP, f"{name}: record = one accepted cheap step")
            else:
                ok = rec.get("escalated") is True and len(steps) == 2 and steps[1]["role"] == "strong" and steps[1]["outcome"] == "ok" and row["model"] == STRONG
                if vals[2]:
                    ok = ok and steps[0]["outcome"] == "rejected" and steps[0]["check"] == vals[2]
                else:
                    ok = ok and steps[0]["outcome"] == "error"
                check(ok, f"{name}: record = rejected/failed cheap step + strong step {[s['outcome'] for s in steps]}")
                if vals[2]:  # both calls are billed: the row's cost is the sum of the two steps
                    check(abs(row["cost_usd"] - (steps[0]["cost_usd"] + steps[1]["cost_usd"])) < 1e-7 and steps[0]["cost_usd"] > 0, f"{name}: cost = cheap step + strong step")
    finally:
        w.terminate()

print(f"\n{fails} failure(s)")
sys.exit(1 if fails else 0)
