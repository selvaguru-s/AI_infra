"""Canary split and exploration end to end (module 3.14b): real Supabase (rules with split_pct and their constraints, agents), real gateway +
mock LLM + log worker + ClickHouse. Calls are counted AT THE MOCK (/_stats "models"). Needs KEY_CACHE_TTL_SECONDS=1 and AUTO_SCORE_TTL_SECONDS=1
(scripts/e2e.sh does that). GATEWAY_URL / MOCK_URL: the gateway and its mock."""
import os, sys, time, json, subprocess, urllib.request, urllib.error
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
MOCK = os.environ.get("MOCK_URL", "http://localhost:9001")
CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
BIN = os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")
WAIT = float(os.environ.get("KEY_CACHE_WAIT", "1.8"))
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def counts():
    return json.load(urllib.request.urlopen(MOCK + "/_stats"))["models"]


jwt, org, proj = supa.owner_setup("experiment-e2e@gateway.local", "experiment-e2e")
svc = lambda m, p, b=None, e=None: supa.service(m, p, b, e)
svc("DELETE", f"/rest/v1/model_rules?org_id=eq.{org}")
svc("DELETE", f"/rest/v1/model_profiles?org_id=eq.{org}")

# ---- the database: a split is 1-100, and only model rules can be split
for bad, why in (({"split_pct": 0}, "0"), ({"split_pct": 101}, "101"), ({"split_pct": 10, "action": "default"}, "a split on a default rule")):
    row = {"org_id": org, "scope": "org", "pattern": "gpt-5", "action": "model", "target": "gpt-5-mini", **bad}
    st, out = supa.as_user(jwt, "POST", "/rest/v1/model_rules", row)
    check(st >= 400, f"the database refuses {why} (status {st})")
st, rows = supa.as_user(jwt, "POST", "/rest/v1/model_rules", {"org_id": org, "scope": "org", "pattern": "gpt-5", "action": "model", "target": "gpt-5-mini", "split_pct": 10}, {"Prefer": "return=representation"})
assert st == 201, (st, rows)
rule_id = rows[0]["id"]
secret, kid = supa.new_key(jwt, org, proj, "experiment-e2e")
time.sleep(WAIT)
nonce = str(time.time_ns())[-6:]


def chat(content, model="gpt-5", agent=None, extra_hdr=None):
    hdr = {"Content-Type": "application/json", "Authorization": "Bearer " + secret, **(extra_hdr or {})}
    if agent:
        hdr["X-Agent"] = agent
    req = urllib.request.Request(GW + "/v1/chat/completions", json.dumps({"model": model, "max_tokens": 20, "messages": [{"role": "user", "content": content}]}).encode(), hdr)
    with urllib.request.urlopen(req, timeout=30) as r:
        r.read()
        return dict((k.lower(), v) for k, v in r.headers.items())


# ---- 1. the canary: about 10% of 1000 requests use the rule; the mock agrees with the headers
N = 1000
before = counts()
used, canary_ids = {}, []
for i in range(N):
    h = chat(f"canary {nonce} {i}")
    used[h["x-model-used"]] = used.get(h["x-model-used"], 0) + 1
    if "canary" in h.get("x-selection-reason", ""):
        canary_ids.append(h["x-request-id"])
after = counts()
mock_mini = sum(after.get(k, 0) - before.get(k, 0) for k in after if "mini" in k)
n_rule = used.get("gpt-5-mini", 0)
check(70 <= n_rule <= 130, f"canary 10% over {N} requests: {n_rule} used the rule (expected 100, within 4 sigma = 70..130)")
check(mock_mini == n_rule and sum(used.values()) == N, f"the mock saw the same number of calls to the rule's model ({mock_mini}) and {N} requests in all")
check(len(canary_ids) == n_rule, "every request that used the rule says canary in its selection reason, and no other")

# ---- 2. exploration: an auto agent with explore_pct sends part of its traffic to the runner-up
SCORES = {"gpt-4.1": 0.97, "gpt-5-mini": 0.95, "gpt-5-nano": 0.93}
svc("DELETE", f"/rest/v1/model_task_scores?org_id=eq.{org}")
svc("POST", "/rest/v1/model_task_scores", [{"org_id": org, "model": m, "task": t, "quality": q, "tenant_quality": q, "samples": 60, "sources": {"evals": 60}} for m, q in SCORES.items() for t in ("general", "other")])
for name, lim in (("exp-on", {"allowed_models": list(SCORES), "explore_pct": 10}), ("exp-off", {"allowed_models": list(SCORES)})):
    st, _ = supa.as_user(jwt, "POST", "/rest/v1/model_profiles", {"org_id": org, "name": name, "mode": "auto", "goal": "quality", "limits": lim})
    assert st == 201
time.sleep(WAIT)
res = {}
for agent in ("exp-on", "exp-off"):
    ex, ids, top = 0, [], {}
    for i in range(300):
        h = chat(f"explore {nonce} {agent} {i}", model="auto", agent=agent)
        if "exploration" in h.get("x-selection-reason", ""):
            ex += 1
            ids.append((h["x-request-id"], h["x-model-used"]))
        else:
            top[h["x-model-used"]] = top.get(h["x-model-used"], 0) + 1
    res[agent] = (ex, ids, top)
ex_on, ids_on, top_on = res["exp-on"]
check(10 <= ex_on <= 55, f"exploration 10% over 300 requests: {ex_on} explored (expected 30, within ~4 sigma)")
check(res["exp-off"][0] == 0, "an agent without explore_pct never explores")
check(len(top_on) == 1 and all(m != ids_on[0][1] for m in top_on) if ids_on else False, f"normal requests use one top model {list(top_on)}, explored ones the runner-up {set(m for _, m in ids_on)}")

# ---- 3. the request log: tags and the exploration flag
try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
    have_ch = True
except Exception:
    have_ch = False
if not have_ch:
    print("skip: ClickHouse is not running, the request-log checks are skipped")
else:
    w = subprocess.Popen([BIN], env={**os.environ, "WORKER_ID": "experiment", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    def q(sql):
        r = urllib.request.Request(CH + "/", data=sql.encode(), method="POST")
        return urllib.request.urlopen(r, timeout=10).read().decode().strip()
    try:
        want_c, want_e = n_rule, ex_on
        got = (0, 0)
        for _ in range(80):
            c = int(q(f"SELECT count() FROM gateway.requests WHERE org_id = '{org}' AND tags['experiment'] = 'canary' AND tags['canary_rule'] = '{rule_id[:8]}'"))
            e = int(q(f"SELECT count() FROM gateway.requests WHERE org_id = '{org}' AND tags['experiment'] = 'explore' AND routing LIKE '%\"explored\":true%'"))
            got = (c, e)
            if got == (want_c, want_e):
                break
            time.sleep(1)
        check(got[0] == want_c, f"ClickHouse has {got[0]} canary-tagged rows (expected {want_c}, tag canary_rule = {rule_id[:8]})")
        check(got[1] == want_e, f"ClickHouse has {got[1]} explore-tagged rows with explored=true (expected {want_e})")
        other = int(q(f"SELECT count() FROM gateway.requests WHERE org_id = '{org}' AND tags['experiment'] = '' AND routing LIKE '%\"explored\":true%'"))
        check(other == 0, "no explored request is untagged")
    finally:
        w.terminate()

print(f"\n{fails} failure(s)")
sys.exit(1 if fails else 0)
