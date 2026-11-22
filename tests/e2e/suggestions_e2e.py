"""Weekly model suggestions end to end (module 3.14b-2): real Supabase (scores, catalog, model_suggestions, RLS) + ClickHouse + the real
suggestionworker binary. Expected figures come from an independent Python computation fed with the REAL prices of the catalog.
Run with /tmp/suggestionworker-bin built (scripts/e2e.sh does that). No gateway needed."""
import os, sys, time, json, subprocess, urllib.request
import supa

CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
BIN = os.environ.get("SUGGESTION_BIN", "/tmp/suggestionworker-bin")
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def ch(sql, body=None):
    q = urllib.request.Request(CH + "/?" + urllib.parse.urlencode({"query": sql}) if body else CH + "/", data=(body or sql).encode(), method="POST")
    return urllib.request.urlopen(q, timeout=20).read().decode().strip()


import urllib.parse
try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    print("skip: ClickHouse is not running"); sys.exit(0)

jwt, org, proj = supa.owner_setup("suggest-e2e@gateway.local", "suggest-e2e")
other_jwt, other_org, other_proj = supa.owner_setup("suggest-e2e-b@gateway.local", "suggest-e2e-b")
def svc(method, path, body=None, extra=None):
    st, out = supa.service(method, path, body, extra)
    assert st < 300, (method, path, st, out)
    return out


for o in (org, other_org):
    svc("DELETE", f"/rest/v1/model_task_scores?org_id=eq.{o}")
    svc("DELETE", f"/rest/v1/model_suggestions?org_id=eq.{o}")
ch(f"ALTER TABLE gateway.requests DELETE WHERE org_id IN ('{org}', '{other_org}') SETTINGS mutations_sync = 2")

# ---- traffic: 40 requests of use case classification on gpt-5 (the other org has the same traffic but no scores of its own)
STRONG, CHEAP, TASK = "gpt-5", "gpt-5-nano", "classification"
PT, CT, COST = 400_000, 40_000, 5.0  # totals over the 40 requests (per-row values below)
now = time.time()
def seed(org_id, project_id, n=40):
    rows = []
    for i in range(n):
        ts = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(now - (i + 1) * 3600))
        rows.append(json.dumps({"request_id": f"req_sg{org_id[:4]}{i:04d}", "created_at": ts + ".000", "org_id": org_id, "project_id": project_id, "key_id": "00000000-0000-0000-0000-00000000cafe",
                                "key_prefix": "gw_live_sg01", "api": "chat", "model_requested": STRONG, "model": STRONG, "provider": "openai", "credential_source": "platform", "status": 200,
                                "prompt_tokens": PT // n, "completion_tokens": CT // n, "cost_usd": f"{COST / n:.8f}", "latency_ms": 100, "attempts": 1, "cache": "miss", "tags": {}, "source": "app",
                                "use_case": TASK}))
    ch("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", "\n".join(rows))
seed(org, proj); seed(other_org, other_proj)

# ---- the real prices (what the worker reads) and the expected saving, computed here
cat = {}
for r in svc("POST", "/rest/v1/rpc/model_catalog", {"p_org": org}):
    if r["capabilities"].get("chat") and (r["public_name"] not in cat or r["priority"] < cat[r["public_name"]]["priority"]):
        cat[r["public_name"]] = r
ratio = (PT * float(cat[CHEAP]["input_price"]) + CT * float(cat[CHEAP]["output_price"])) / (PT * float(cat[STRONG]["input_price"]) + CT * float(cat[STRONG]["output_price"]))
want_savings = COST * (1 - ratio)
print(f"info: gpt-5-nano costs {ratio:.4f} of gpt-5 for this traffic; expected saving {want_savings:.4f} USD / month")


def scores(strong_samples=60, cheap_q=0.93):
    svc("DELETE", f"/rest/v1/model_task_scores?org_id=eq.{org}")
    svc("POST", "/rest/v1/model_task_scores", [
        {"org_id": org, "model": STRONG, "task": TASK, "quality": 0.94, "tenant_quality": 0.94, "samples": strong_samples, "sources": {"evals": strong_samples}},
        {"org_id": org, "model": CHEAP, "task": TASK, "quality": cheap_q, "tenant_quality": cheap_q, "samples": 5, "sources": {"evals": 5}}])


def run():
    p = subprocess.run([BIN], env={**os.environ, "CLICKHOUSE_URL": CH}, capture_output=True, text=True, timeout=120)
    return p.returncode, p.stderr + p.stdout


def mine(o=None):
    return svc("GET", f"/rest/v1/model_suggestions?org_id=eq.{o or org}&select=*&order=option_model")


# ---- 1. a run finds the cheap option; the saving matches the independent computation; the other organization (no scores) gets nothing
scores()
rc, out = run()
check(rc == 0, f"the worker finishes without errors ({out.strip()[-160:]})")
rows = mine()
mine_cheap = [r for r in rows if r["option_model"] == CHEAP]
check(len(mine_cheap) == 1 and mine_cheap[0]["kind"] == "cheaper" and mine_cheap[0]["status"] == "new" and mine_cheap[0]["model"] == STRONG and mine_cheap[0]["use_case"] == TASK,
      f"one 'cheaper' suggestion for {CHEAP}, status new ({[ (r['option_model'], r['kind']) for r in rows]})")
if mine_cheap:
    r = mine_cheap[0]
    check(abs(float(r["savings_usd"]) - want_savings) < 1e-4 and abs(float(r["savings_pct"]) - (1 - ratio)) < 1e-3, f"saving {r['savings_usd']} USD ({float(r['savings_pct']):.3f}) equals the independent computation {want_savings:.4f}")
    check(r["measured"] is False and abs(float(r["quality"]) - 0.93) < 1e-9 and abs(float(r["current_quality"]) - 0.94) < 1e-9, "an option with 5 samples is an estimate, qualities are stored")
check(mine(other_org) == [], "the organization without scores gets no suggestion (not enough of its own data)")

# ---- 2. running again changes nothing (same row, same first_seen); a status the user set is kept; a user can read their rows through RLS
first_seen = mine_cheap[0]["first_seen"] if mine_cheap else None
sid = mine_cheap[0]["id"] if mine_cheap else None
time.sleep(1.1)
rc, _ = run()
again = [r for r in mine() if r["option_model"] == CHEAP]
check(rc == 0 and len(again) == 1 and again[0]["id"] == sid and again[0]["first_seen"] == first_seen and again[0]["last_seen"] > mine_cheap[0]["last_seen"], "a second run updates the same row (same id and first_seen, newer last_seen)")
st, mine_user = supa.as_user(jwt, "GET", f"/rest/v1/model_suggestions?select=option_model,status")
check(st == 200 and any(r["option_model"] == CHEAP for r in mine_user), "the owner reads the suggestion through RLS")
st, theirs = supa.as_user(other_jwt, "GET", f"/rest/v1/model_suggestions?select=id&org_id=eq.{org}")
check(st == 200 and theirs == [], "another organization's owner does not see it")
st, _ = supa.as_user(jwt, "PATCH", f"/rest/v1/model_suggestions?id=eq.{sid}", {"status": "dismissed"})
check(st < 300, "the owner can dismiss it")
rc, _ = run()
check([r["status"] for r in mine() if r["option_model"] == CHEAP] == ["dismissed"], "a dismissed suggestion stays dismissed after the next run")

# ---- 3. when the rules no longer hold, the suggestion goes away (dismissed or new); an applied one is kept as history
svc("PATCH", f"/rest/v1/model_suggestions?id=eq.{sid}", {"status": "applied"})
scores(cheap_q=0.5)
rc, _ = run()
check([r["status"] for r in mine() if r["option_model"] == CHEAP] == ["applied"], "an applied suggestion is history: kept even when it no longer holds")
svc("PATCH", f"/rest/v1/model_suggestions?id=eq.{sid}", {"status": "new"})
rc, _ = run()
check(rc == 0 and [r for r in mine() if r["option_model"] == CHEAP] == [], "a new suggestion that no longer holds is removed")
scores(strong_samples=10)  # not enough of the tenant's own data on the current model (D8)
rc, out = run()
left = mine()
check(rc == 0 and left == [], "with fewer than 30 own samples of the current model nothing is suggested"
      + ("" if rc == 0 and not left else f" [worker exit {rc}; left over: {[(r['option_model'], r['status'], r['last_seen']) for r in left]}; worker output: {out.strip()[-400:]}]"))

# ---- clean up
for o in (org, other_org):
    svc("DELETE", f"/rest/v1/model_task_scores?org_id=eq.{o}")
    svc("DELETE", f"/rest/v1/model_suggestions?org_id=eq.{o}")
ch(f"ALTER TABLE gateway.requests DELETE WHERE org_id IN ('{org}', '{other_org}') SETTINGS mutations_sync = 2")
print(f"\n{fails} failure(s)")
sys.exit(1 if fails else 0)
