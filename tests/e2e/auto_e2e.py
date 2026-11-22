"""Auto routing end to end (module 3.13b): real Supabase (agents, scores, RLS), real gateway + mock LLM + log worker + ClickHouse.

Expectations come from an independent Python implementation of the spec's scoring (quality floor, goal weights, min-max scaling of
quality, cost and latency), fed with the REAL prices read from the database and the tenant scores seeded here. Needs a gateway started
with AUTO_SCORE_TTL_SECONDS=1 and KEY_CACHE_TTL_SECONDS=1 (scripts/e2e.sh does that). GATEWAY_URL: that gateway."""
import os, sys, time, json, subprocess, urllib.request, urllib.parse
import openai
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
BIN = os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")
WAIT = float(os.environ.get("KEY_CACHE_WAIT", "1.8"))
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


jwt, org, proj = supa.owner_setup("auto-e2e@gateway.local", "auto-e2e")
WEIGHTS = {"cost": (0.40, 0.50, 0.10), "balanced": (0.60, 0.30, 0.10), "quality": (0.85, 0.10, 0.05), "speed": (0.50, 0.10, 0.40)}
ALLOWED = ["gpt-4.1", "gpt-5", "gpt-5-mini", "gpt-5-nano"]


def svc(method, path, body=None, extra=None):
    st, out = supa.service(method, path, body, extra)
    assert st < 300, (method, path, st, out)
    return out


# ---- the real prices of the candidates
names = ",".join(ALLOWED + ["deepseek-v3.2"])
price = {}
for r in svc("GET", f"/rest/v1/model_routes?select=input_price,output_price,priority,models!inner(public_name,owner_org_id,capabilities)&models.owner_org_id=is.null&priority=eq.1&models.public_name=in.({names})"):
    price[r["models"]["public_name"]] = (float(r["input_price"]), float(r["output_price"]), r["models"]["capabilities"])


def est_tokens(body):
    """The gateway's prompt estimate: ~4 characters per token of every string VALUE, plus 4."""
    chars = 0
    def walk(v):
        nonlocal chars
        if isinstance(v, str): chars += len(v)
        elif isinstance(v, dict): [walk(x) for x in v.values()]
        elif isinstance(v, list): [walk(x) for x in v]
    walk(body)
    return (chars + 3) // 4 + 4


def minmax(v):
    lo, hi = min(v), max(v)
    return [0.0 if hi - lo < 1e-15 else (x - lo) / (hi - lo) for x in v]


def reference(goal, scores, prompt_tokens, out_tokens, allowed, max_out_price=None, difficulty=2, vision=False):
    """Independent implementation of the scoring: returns [(model, score)] best first."""
    c = [m for m in allowed if m in scores and (not max_out_price or price[m][1] <= max_out_price) and (not vision or price[m][2].get("vision"))]
    best = max(scores[m] for m in c)
    floor = (0.95 if difficulty >= 4 else 0.90) * best
    k = [m for m in c if scores[m] >= floor - 1e-12]
    q, co = minmax([scores[m] for m in k]), minmax([(prompt_tokens * price[m][0] + out_tokens * price[m][1]) / 1e6 for m in k])
    wq, wc, _ = WEIGHTS[goal]
    out = [(m, wq * q[i] - wc * co[i]) for i, m in enumerate(k)]  # no latency data in this test: the latency term is 0 for everyone
    return sorted(out, key=lambda x: (-round(x[1], 12), -scores[x[0]], x[0])), floor


def seed(scores, task="extraction", samples=60):
    svc("DELETE", f"/rest/v1/model_task_scores?org_id=eq.{org}")
    svc("POST", "/rest/v1/model_task_scores", [{"org_id": org, "model": m, "task": task, "quality": q, "tenant_quality": q, "samples": samples, "sources": {"evals": samples}} for m, q in scores.items()])


SCORES = {"gpt-4.1": 0.97, "gpt-5": 0.93, "gpt-5-mini": 0.92, "gpt-5-nano": 0.90}
seed(SCORES)
svc("DELETE", f"/rest/v1/model_profiles?org_id=eq.{org}&name=like.auto-*")
st, rows = supa.as_user(jwt, "POST", "/rest/v1/model_profiles", {"org_id": org, "name": "auto-bot", "mode": "auto", "goal": "balanced", "limits": {"allowed_models": ALLOWED}}, {"Prefer": "return=representation"})
assert st == 201, (st, rows)
bot = rows[0]
secret, kid = supa.new_key(jwt, org, proj, "auto-e2e")
time.sleep(WAIT)

nonce = str(time.time_ns())[-6:]
TEXT = f"List the fields of invoice {nonce} as JSON."
BODY = {"model": "auto", "max_tokens": 100, "response_format": {"type": "json_object"}, "messages": [{"role": "user", "content": TEXT}]}
PT = est_tokens(BODY)


def chat(body=None, goal=None, session=None, agent="auto-bot", text=None, path="/v1/chat/completions"):
    b = json.loads(json.dumps(body or BODY))
    if text:
        b["messages"][0]["content"] = text
    hdr = {"Content-Type": "application/json", "Authorization": "Bearer " + secret}
    if agent: hdr["X-Agent"] = agent
    if goal: hdr["x-gateway-goal"] = goal
    if session: hdr["X-Gateway-Session-Id"] = session
    req = urllib.request.Request(GW + path, json.dumps(b).encode(), hdr)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            r.read()
            return r.status, dict((k.lower(), v) for k, v in r.headers.items())
    except urllib.error.HTTPError as e:
        body = e.read().decode()
        return e.code, {"body": body, **dict((k.lower(), v) for k, v in e.headers.items())}


import urllib.error
# ---- every goal picks what the reference says, and the goals do not all pick the same model
picked = {}
for goal in ("cost", "balanced", "quality", "speed"):
    st, h = chat(goal=goal, text=TEXT + f" {goal}")
    want, floor = reference(goal, SCORES, est_tokens({**BODY, "messages": [{"role": "user", "content": TEXT + f" {goal}"}]}), 100, ALLOWED)
    picked[goal] = h.get("x-model-used")
    check(st == 200 and h.get("x-model-used") == want[0][0] and h.get("x-selection-mode") == "auto" and h.get("x-model-requested") == "auto",
          f"goal {goal}: {h.get('x-model-used')} (reference {want[0][0]} {want[0][1]:.4f}, runner-up {want[1][0]}) [{st}]")
check(len(set(picked.values())) >= 2, f"different goals pick different models: {picked}")

# ---- policy: only the agent's allowed models are ever picked; a price cap is honoured
prices_out = {m: price[m][1] for m in ALLOWED}
supa.as_user(jwt, "PATCH", f"/rest/v1/model_profiles?id=eq.{bot['id']}", {"limits": {"allowed_models": ALLOWED, "max_output_price": 5}})
time.sleep(WAIT)
st, h = chat(goal="quality", text=TEXT + " capped")
want, _ = reference("quality", SCORES, est_tokens({**BODY, "messages": [{"role": "user", "content": TEXT + " capped"}]}), 100, ALLOWED, max_out_price=5)
check(st == 200 and h.get("x-model-used") == want[0][0] and prices_out[h["x-model-used"]] <= 5, f"max output price $5: {h.get('x-model-used')} (reference {want[0][0]}; gpt-5 and gpt-4.1 are over the cap)")
supa.as_user(jwt, "PATCH", f"/rest/v1/model_profiles?id=eq.{bot['id']}", {"limits": {"allowed_models": ["gpt-5-nano"]}})
time.sleep(WAIT)
st, h = chat(goal="quality", text=TEXT + " one")
check(st == 200 and h.get("x-model-used") == "gpt-5-nano", f"allowed_models limits the choice to one model [{h.get('x-model-used')}]")
supa.as_user(jwt, "PATCH", f"/rest/v1/model_profiles?id=eq.{bot['id']}", {"limits": {"allowed_models": ["no-such-model"]}})
time.sleep(WAIT)
st, h = chat(goal="quality", text=TEXT + " none")
check(st == 400 and "auto_no_model" in h.get("body", ""), f"no model left -> 400 auto_no_model [{st}]")
supa.as_user(jwt, "PATCH", f"/rest/v1/model_profiles?id=eq.{bot['id']}", {"limits": {"allowed_models": ALLOWED}})
time.sleep(WAIT)

# ---- sticky sessions: the session keeps its model after the scores change; a new session takes the new best
st, h = chat(goal="balanced", session=f"conv-{nonce}", text=TEXT + " s1")
first = h.get("x-model-used")
NEW = {"gpt-4.1": 0.90, "gpt-5": 0.91, "gpt-5-mini": 0.92, "gpt-5-nano": 0.97}
seed(NEW)
time.sleep(1.6)  # the gateway's score cache lasts 1 s in this test
st, h = chat(goal="balanced", session=f"conv-{nonce}", text=TEXT + " s2")
check(st == 200 and h.get("x-model-used") == first and "same session" in h.get("x-selection-reason", ""), f"the session stays on {first} after the scores changed [{h.get('x-model-used')}: {h.get('x-selection-reason')}]")
st, h = chat(goal="balanced", session=f"other-{nonce}", text=TEXT + " s3")
want, _ = reference("balanced", NEW, est_tokens({**BODY, "messages": [{"role": "user", "content": TEXT + " s3"}]}), 100, ALLOWED)
check(st == 200 and h.get("x-model-used") == want[0][0] and want[0][0] != first, f"a new session takes the new best, {want[0][0]} [{h.get('x-model-used')}]")
seed(SCORES)
time.sleep(1.6)

# ---- failure moves to the next candidate (the ranked #2), and the session follows
text = TEXT + " failover"
want, _ = reference("quality", SCORES, est_tokens({**BODY, "messages": [{"role": "user", "content": text + f" [[mock:failmodel={'gpt-4.1'}]]"}]}), 100, ALLOWED)
top, second = want[0][0], want[1][0]
check(top == "gpt-4.1", f"(setup) gpt-4.1 is the quality pick [{top}]")
st, h = chat(goal="quality", session=f"fo-{nonce}", text=text + " [[mock:failmodel=gpt-4.1]]")
check(st == 200 and h.get("x-model-used") == second and "server_error" in h.get("x-gateway-route-trail", ""), f"gpt-4.1 fails -> the next candidate {second} answers [{st} {h.get('x-model-used')} {h.get('x-gateway-route-trail')}]")
st, h = chat(goal="quality", session=f"fo-{nonce}", text=TEXT + " after the failure")
check(st == 200 and h.get("x-model-used") == second, f"the session now stays on the model that worked [{h.get('x-model-used')}]")

# ---- images go to a vision model (deepseek-v3.2 has no vision)
supa.as_user(jwt, "PATCH", f"/rest/v1/model_profiles?id=eq.{bot['id']}", {"limits": {"allowed_models": ["deepseek-v3.2", "gpt-5-nano", "gpt-5-mini"]}})
time.sleep(WAIT)
img = {"model": "auto", "max_tokens": 50, "messages": [{"role": "user", "content": [{"type": "text", "text": "what is in this picture " + nonce}, {"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KGgo="}}]}]}
st, h = chat(body=img, goal="cost")
vision_ok = st == 200 and price.get(h.get("x-model-used"), (0, 0, {}))[2].get("vision")
check(vision_ok and h.get("x-model-used") != "deepseek-v3.2", f"an image request goes to a vision-capable model [{st} {h.get('x-model-used')}]")
supa.as_user(jwt, "PATCH", f"/rest/v1/model_profiles?id=eq.{bot['id']}", {"limits": {"allowed_models": ALLOWED}})
time.sleep(WAIT)

# ---- the other APIs, a locked agent, and where auto makes no sense
for path, body in (("/v1/messages", {"model": "auto", "max_tokens": 20, "messages": [{"role": "user", "content": "hello " + nonce}]}), ("/v1/responses", {"model": "auto", "input": "hello " + nonce})):
    st, h = chat(body=body, goal="cost", path=path)
    check(st == 200 and h.get("x-selection-mode") == "auto" and h.get("x-model-used") in ALLOWED, f"{path} accepts model auto [{st} {h.get('x-model-used')}]")
st, h = chat(body={"model": "auto", "input": "hello"}, path="/v1/embeddings")
check(st == 400 and "auto_not_supported" in h.get("body", ""), f"embeddings refuse auto [{st}]")
supa.as_user(jwt, "PATCH", f"/rest/v1/model_profiles?id=eq.{bot['id']}", {"locked": True, "goal": "cost"})
time.sleep(WAIT)
st, h = chat(goal="quality", text=TEXT + " locked")
want, _ = reference("cost", SCORES, est_tokens({**BODY, "messages": [{"role": "user", "content": TEXT + " locked"}]}), 100, ALLOWED)
check(st == 200 and h.get("x-model-used") == want[0][0] and "goal cost" in h.get("x-selection-reason", ""), f"a locked agent's goal wins over x-gateway-goal [{h.get('x-model-used')} / {h.get('x-selection-reason')}]")
supa.as_user(jwt, "PATCH", f"/rest/v1/model_profiles?id=eq.{bot['id']}", {"locked": False})

# ---- the decision is on the request row in ClickHouse
try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    print("skip: ClickHouse is not running - routing log column not checked")
    sys.exit(1 if fails else 0)
time.sleep(WAIT)
final_text = TEXT + " logged"
st, h = chat(goal="cost", text=final_text)
want, floor = reference("cost", SCORES, est_tokens({**BODY, "messages": [{"role": "user", "content": final_text}]}), 100, ALLOWED)
w = subprocess.Popen([BIN], env={**os.environ, "WORKER_ID": "auto", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    row, end = None, time.time() + 40
    while time.time() < end and not row:
        q = urllib.request.Request(CH + "/", data=(f"SELECT routing, selection_mode, use_case, difficulty, model FROM gateway.requests WHERE request_id = '{h['x-request-id']}' FORMAT JSONEachRow").encode(), method="POST")
        out = urllib.request.urlopen(q, timeout=10).read().decode().strip()
        row = json.loads(out.split("\n")[0]) if out else None
        time.sleep(0.5)
    check(row is not None, "the request row reached ClickHouse")
    if row:
        r = json.loads(row["routing"])
        got = {c["model"]: c["score"] for c in r["ranked"]}
        check(r["task"] == "extraction" and r["goal"] == "cost" and r["chosen"] == want[0][0] == row["model"] and row["selection_mode"] == "auto" and row["use_case"] == "extraction",
              f"routing JSON: task extraction, goal cost, chosen {r['chosen']} [{row['model']}]")
        check(all(abs(got[m] - s) < 2e-3 for m, s in want) and abs(r["floor"] - floor) < 1e-3, f"every candidate's stored score equals the independent reference: {got}")
        check(r["ranked"][0]["quality_source"] == "tenant" and r["prompt_tokens"] == est_tokens({**BODY, "messages": [{"role": "user", "content": final_text}]}) and r["expected_output_tokens"] == 100, "scores came from the tenant's own data; token estimates are recorded")
    # a normal request carries no routing column
    st, h2 = chat(body={"model": "gpt-5-mini", "messages": [{"role": "user", "content": "plain " + nonce}]}, agent=None)
    time.sleep(1)
    end = time.time() + 30
    plain = None
    while time.time() < end and plain is None:
        out = urllib.request.urlopen(urllib.request.Request(CH + "/", data=f"SELECT routing FROM gateway.requests WHERE request_id = '{h2['x-request-id']}' FORMAT JSONEachRow".encode(), method="POST"), timeout=10).read().decode().strip()
        plain = json.loads(out)["routing"] if out else None
        time.sleep(0.5)
    check(plain == "", "a request that did not use auto has no routing decision")
finally:
    w.terminate(); w.wait()
svc("DELETE", f"/rest/v1/model_task_scores?org_id=eq.{org}")
sys.exit(1 if fails else 0)
