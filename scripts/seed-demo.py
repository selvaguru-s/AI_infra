#!/usr/bin/env python3
"""Demo seed: fills the org "Demo: cheaper models" / project "Support app" so every Intelligence page has something to show.

Run:  scripts/seed-demo.sh        (loads .env, then this file)   Safe to re-run: it first removes what an earlier run created.
Writes ONLY to the dev Supabase (service key) and the local ClickHouse. Nothing here is real: prices are rough, scores are invented.

Creates / refreshes (all inside the demo org):
  - agents support-bot + auto-bot (kept if present), 2 model rules
  - prompts support-reply (3 versions, labels production/staging) and ticket-classifier (2 versions)
  - dataset "support-questions" (12 items) + a finished evaluation (3 models, 36 judged answers)
  - 2 quality monitors with scores for 14 days, thumbs feedback
  - ~14 days of traffic in ClickHouse (tagged demo=seed) shaped to trigger the Savings patterns
  - model scores + one Recommendation card (gpt-5 -> gpt-5-nano on classification)
It does NOT start suggestionworker (that writes for every project) and does NOT touch Billing, alerts or trials.
"""
import hashlib, json, os, random, subprocess, sys, time, urllib.parse, urllib.request

sys.path.insert(0, os.environ.get("E2E_DIR") or os.path.join(os.path.dirname(__file__), "..", "tests", "e2e"))
import supa  # noqa: E402  (reads SUPABASE_URL / keys from the environment)

CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
ORG_NAME, PROJECT_NAME, OWNER = "Demo: cheaper models", "Support app", "dash-owner@gateway.local"
random.seed(42)
NONCE = str(int(time.time()))


def svc(method, path, body=None, extra=None):
    st, out = supa.service(method, path, body, extra)
    assert st < 300, (method, path, st, out)
    return out


def ins(table, rows, ret=True):
    return svc("POST", f"/rest/v1/{table}", rows, {"Prefer": "return=representation" if ret else "return=minimal"})


def ch(sql, body=None):
    url = CH + "/?" + urllib.parse.urlencode({"query": sql}) if body else CH + "/"
    return urllib.request.urlopen(urllib.request.Request(url, data=(body or sql).encode(), method="POST"), timeout=60).read().decode().strip()


try:
    urllib.request.urlopen(CH + "/ping", timeout=3)
except Exception:
    sys.exit("ClickHouse is not running at " + CH + " (start the stack: scripts/dev-up.sh)")

# ------------------------------------------------------------------ which org / project / owner
orgs = svc("GET", f"/rest/v1/orgs?name=eq.{urllib.parse.quote(ORG_NAME)}&select=id")
if not orgs:
    sys.exit(f'org "{ORG_NAME}" not found; create it in the dashboard first (or log in as {OWNER})')
ORG = orgs[0]["id"]
projs = svc("GET", f"/rest/v1/projects?org_id=eq.{ORG}&name=eq.{urllib.parse.quote(PROJECT_NAME)}&select=id")
PROJ = projs[0]["id"] if projs else ins("projects", {"org_id": ORG, "name": PROJECT_NAME})[0]["id"]
_, OWNER_ID = supa.ensure_user(OWNER)
svc("PATCH", f"/rest/v1/orgs?id=eq.{ORG}", {"store_bodies": True})  # monitors and the Logs detail need stored bodies
print(f"org {ORG}  project {PROJ}")

# ------------------------------------------------------------------ reset what an earlier run made (scoped to this org)
svc("DELETE", f"/rest/v1/eval_runs?org_id=eq.{ORG}")                  # eval_results go with their run
svc("DELETE", f"/rest/v1/datasets?org_id=eq.{ORG}&project_id=eq.{PROJ}")  # items go with the dataset (a frozen dataset cannot lose items alone)
svc("DELETE", f"/rest/v1/prompts?org_id=eq.{ORG}&project_id=eq.{PROJ}")
svc("DELETE", f"/rest/v1/quality_monitors?org_id=eq.{ORG}&project_id=eq.{PROJ}")
svc("DELETE", f"/rest/v1/feedback?org_id=eq.{ORG}&project_id=eq.{PROJ}")
svc("DELETE", f"/rest/v1/model_suggestions?org_id=eq.{ORG}")
svc("DELETE", f"/rest/v1/model_rules?org_id=eq.{ORG}")
svc("DELETE", f"/rest/v1/model_task_scores?org_id=eq.{ORG}")
ch(f"ALTER TABLE gateway.requests DELETE WHERE org_id='{ORG}' AND tags['demo']='seed' SETTINGS mutations_sync=2")
ch(f"ALTER TABLE gateway.request_bodies DELETE WHERE org_id='{ORG}' AND request_id IN (SELECT request_id FROM gateway.requests WHERE org_id='{ORG}' AND tags['demo']='seed') SETTINGS mutations_sync=2")
ch(f"ALTER TABLE gateway.quality_scores DELETE WHERE org_id='{ORG}' SETTINGS mutations_sync=2")

# ------------------------------------------------------------------ agents (kept if they exist) and rules
have = {a["name"] for a in svc("GET", f"/rest/v1/model_profiles?org_id=eq.{ORG}&select=name")}
if "support-bot" not in have:
    ins("model_profiles", {"org_id": ORG, "project_id": PROJ, "name": "support-bot", "description": "Answers customer questions", "mode": "specific", "fixed_model": "gpt-5", "goal": "balanced", "created_by": OWNER_ID}, False)
if "auto-bot" not in have:
    ins("model_profiles", {"org_id": ORG, "project_id": PROJ, "name": "auto-bot", "description": "Gateway picks the model per request", "mode": "auto", "goal": "cost",
                           "limits": {"explore_pct": 5, "allowed_models": ["gpt-5", "gpt-5-mini", "gpt-5-nano"]}, "created_by": OWNER_ID}, False)
ins("model_rules", [
    {"org_id": ORG, "scope": "project", "scope_id": PROJ, "pattern": "gpt-4o*", "action": "model", "target": "gpt-5-mini", "priority": 100, "enabled": True, "split_pct": 100,
     "note": "Old code still asks for gpt-4o: use gpt-5-mini instead", "created_by": OWNER_ID},
    {"org_id": ORG, "scope": "project", "scope_id": PROJ, "pattern": "gpt-5", "action": "model", "target": "gpt-5-mini", "priority": 200, "enabled": False, "split_pct": 10,
     "note": "Canary: 10% of gpt-5 traffic to gpt-5-mini (switched off in the demo)", "created_by": OWNER_ID}], False)

# ------------------------------------------------------------------ prompts
def prompt(slug, desc, versions, labels):
    p = ins("prompts", {"org_id": ORG, "project_id": PROJ, "slug": slug, "description": desc, "created_by": OWNER_ID})[0]
    ids = {}
    for n, (msgs, model, note) in enumerate(versions, 1):
        v = ins("prompt_versions", {"org_id": ORG, "prompt_id": p["id"], "version": n, "messages": msgs, "default_model": model, "params": {"temperature": 0.2}, "note": note, "created_by": OWNER_ID})[0]
        ids[n] = v["id"]
    for label, n in labels.items():
        ins("prompt_labels", {"org_id": ORG, "prompt_id": p["id"], "label": label, "version_id": ids[n], "updated_by": OWNER_ID}, False)
    return p["id"]

SYS1 = "You are a support agent for Acme. Answer the customer's question."
SUPPORT_ID = prompt("support-reply", "Reply to a customer question", [
    ([{"role": "system", "content": SYS1}, {"role": "user", "content": "{{question}}"}], "gpt-5", "First version"),
    ([{"role": "system", "content": SYS1 + " Be polite and keep it under 100 words."}, {"role": "user", "content": "Customer: {{customer_name}}\n{{question}}"}], "gpt-5", "Added tone and length"),
    ([{"role": "system", "content": SYS1 + " Be polite, under 100 words, and finish with one next step."}, {"role": "user", "content": "Customer: {{customer_name}}\nPlan: {{plan}}\n{{question}}"}], "gpt-5-mini", "Tries the cheaper model, adds the plan")],
    {"production": 2, "staging": 3})
CLASS_ID = prompt("ticket-classifier", "Tag a support ticket", [
    ([{"role": "system", "content": "Tag the ticket with one of: billing, bug, how-to, account. Reply with the tag only."}, {"role": "user", "content": "{{ticket}}"}], "gpt-5", "First version"),
    ([{"role": "system", "content": "Tag the ticket with exactly one of: billing, bug, how-to, account, other. Reply with the tag only, lower case."}, {"role": "user", "content": "{{ticket}}"}], "gpt-5-nano", "Added 'other', smaller model")],
    {"production": 2})

# ------------------------------------------------------------------ dataset + a finished evaluation
QA = [("Where is my order?", "Check Orders > Tracking; most orders arrive in 3 to 5 days."), ("How do I reset my password?", "Use 'Forgot password' on the login page and follow the email link."),
      ("Can I change my plan?", "Yes, under Billing > Plan; the change applies at the next renewal."), ("Why was I charged twice?", "A pending authorization can look like a second charge; it drops off in 3 days."),
      ("How do I add a teammate?", "Members > Invite, then choose a role."), ("Do you offer refunds?", "Yes, within 30 days of purchase from Billing > Request refund."),
      ("The app crashes on start", "Update to the latest version; if it still crashes, send us the crash report."), ("Can I export my data?", "Yes: Settings > Export gives a ZIP within an hour."),
      ("How do I cancel?", "Billing > Cancel plan; you keep access until the period ends."), ("Is my data encrypted?", "Yes, in transit and at rest."),
      ("Where can I find my invoice?", "Billing > Invoices lists every invoice as a PDF."), ("How do I contact a human?", "Reply 'agent' in the chat or email support.")]
ds = ins("datasets", {"org_id": ORG, "project_id": PROJ, "name": "support-questions", "size": len(QA), "source": {"kind": "demo"}, "created_by": OWNER_ID})[0]["id"]
items = ins("dataset_items", [{"org_id": ORG, "dataset_id": ds, "input_messages": [{"role": "user", "content": q}], "expected_answer": a, "original_answer": a, "included": True} for q, a in QA])
CANDS = ["gpt-5", "gpt-5-mini", "gpt-5-nano"]
Q = {"gpt-5": 0.93, "gpt-5-mini": 0.91, "gpt-5-nano": 0.84}
PRICE = {"gpt-5": (1.25, 10.0), "gpt-5-mini": (0.25, 2.0), "gpt-5-nano": (0.05, 0.40)}  # USD per million tokens (rough demo prices)
LAT = {"gpt-5": 1400, "gpt-5-mini": 800, "gpt-5-nano": 450}
cost = lambda m, pt, ct: (pt * PRICE[m][0] + ct * PRICE[m][1]) / 1e6
now = time.time()
iso = lambda t: time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))
run = ins("eval_runs", {"org_id": ORG, "project_id": PROJ, "dataset_id": ds, "name": "Is a smaller model good enough for support?", "candidates": CANDS, "judge_model": "gpt-5-mini",
                        "rubric_kind": "correctness", "rubric_text": "Is the answer correct, polite and consistent with the expected answer?", "compare_original": True,
                        "estimate": {"items": 12, "calls": 72, "totalUsd": 0.02, "lowUsd": 0.014, "highUsd": 0.032}, "status": "running", "created_by": OWNER_ID,
                        "created_at": iso(now - 3600), "started_at": iso(now - 3500)})[0]["id"]
res, tot = [], {"cost_usd": 0.0, "judge_cost_usd": 0.0, "prompt_tokens": 0, "completion_tokens": 0, "errors": 0, "judge_errors": 0}
for it in items:
    for m in CANDS:
        pt, ct = random.randint(70, 120), random.randint(40, 90)
        score = max(0.2, min(1.0, random.gauss(Q[m], 0.06)))
        c, jc = cost(m, pt, ct), cost("gpt-5-mini", 260, 60)
        verdict = "win" if score > 0.95 else ("loss" if score < 0.75 else "tie")
        res.append({"org_id": ORG, "run_id": run, "item_id": it["id"], "model": m, "answer": it["expected_answer"] if score > 0.8 else "I am not sure; please contact support.", "score": round(score, 3),
                    "reason": "Matches the expected answer." if score > 0.8 else "Vague and misses the key step.", "verdict": verdict, "cost_usd": round(c, 8), "judge_cost_usd": round(jc, 8),
                    "prompt_tokens": pt, "completion_tokens": ct, "latency_ms": int(LAT[m] * random.uniform(0.7, 1.4))})
        tot["cost_usd"] += c; tot["judge_cost_usd"] += jc; tot["prompt_tokens"] += pt; tot["completion_tokens"] += ct
ins("eval_results", res, False)
svc("PATCH", f"/rest/v1/eval_runs?id=eq.{run}", {"status": "done", "finished_at": iso(now - 3300), "progress_done": len(res), "totals": {k: round(v, 6) if isinstance(v, float) else v for k, v in tot.items()}})

# ------------------------------------------------------------------ quality monitors
mon = {}
for name, kw in [("Support answers", {"agent": "support-bot"}), ("Ticket tagging", {"model": "gpt-5"})]:
    mon[name] = ins("quality_monitors", {"org_id": ORG, "project_id": PROJ, "name": name, "sample_rate": 0.05, "rubric_kind": "correctness", "rubric_text": "Is the answer correct and helpful for the customer?",
                                         "judge_model": "gpt-5-mini", "daily_budget_usd": 1, "status": "ok", "created_by": OWNER_ID, "last_run_at": iso(now), **kw})[0]["id"]

# ------------------------------------------------------------------ traffic (ClickHouse) shaped for the Savings and Recommendations pages
DAYS = 14
KEY = "00000000-0000-0000-0000-00000000cafe"
BODY_USE = {"qa": "Where is my order {n}?", "classification": "Ticket: my invoice looks wrong ({n})", "extraction": "Pull the order id from: order #{n} was late"}
rid = lambda i: "req_" + hashlib.sha1(f"{NONCE}-{i}".encode()).hexdigest()[:24]
rows, bodies, ids_by_case, i = [], [], {"qa": [], "classification": []}, 0


def add(t, model, use, pt, ct, *, agent="", status=200, attempts=1, max_tokens=0, phash="", prompt_id="", pver=0, cache="miss", body=False):
    global i
    i += 1
    r = rid(i)
    rows.append({"request_id": r, "created_at": time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(t)) + ".%03d" % random.randint(0, 999), "org_id": ORG, "project_id": PROJ, "key_id": KEY, "key_prefix": "gw_live_demo",
                 "api": "chat", "model_requested": "gpt-5" if agent == "support-bot" or model == "gpt-5" else model, "model": model, "provider": "azure-openai" if model.startswith("gpt-5") else "openai", "credential_source": "platform",
                 "status": status, "error_code": "" if status == 200 else "upstream_error", "outcome": "ok" if status == 200 else "error", "cache": cache, "prompt_tokens": pt, "completion_tokens": ct,
                 "cost_usd": f"{cost(model, pt, ct):.8f}", "billed_usd": f"{cost(model, pt, ct) * 1.05:.8f}", "latency_ms": int(LAT[model] * random.uniform(0.6, 1.5)), "attempts": attempts, "tags": {"demo": "seed"},
                 "source": "app", "agent": agent, "use_case": use, "difficulty": random.randint(1, 3), "language": "en", "max_tokens_requested": max_tokens, "prompt_hash": phash, "prompt_id": prompt_id, "prompt_version": pver})
    if body:
        q = BODY_USE.get(use, "Question {n}").format(n=i)
        bodies.append({"request_id": r, "created_at": rows[-1]["created_at"], "org_id": ORG, "project_id": PROJ,
                       "request_body": json.dumps({"model": model, "messages": [{"role": "user", "content": q}]}),
                       "response_body": json.dumps({"choices": [{"message": {"role": "assistant", "content": "Thanks for asking! Here is what to do next."}}], "usage": {"prompt_tokens": pt, "completion_tokens": ct}}), "truncated": False})
    if use in ids_by_case:
        ids_by_case[use].append((r, t, model, agent))
    return r


for d in range(DAYS):
    day = now - d * 86400
    for _ in range(random.randint(14, 22)):  # support-bot answers on gpt-5, long prompts (more tokens, cached discount missing)
        add(day - random.randint(0, 80000), "gpt-5", "qa", random.randint(1300, 1900), random.randint(120, 260), agent="support-bot", max_tokens=4096, prompt_id=SUPPORT_ID, pver=random.choice([1, 2, 2, 2]), body=random.random() < 0.35)
    for _ in range(random.randint(8, 12)):  # ticket tagging on gpt-5 with a tiny answer: the Recommendation and "big model, tiny answer"
        add(day - random.randint(0, 80000), "gpt-5", "classification", random.randint(150, 260), random.randint(3, 8), max_tokens=2048, prompt_id=CLASS_ID, pver=1, body=random.random() < 0.4)
    for _ in range(random.randint(5, 9)):  # fine already: small model for extraction
        add(day - random.randint(0, 80000), "gpt-5-nano", "extraction", random.randint(200, 400), random.randint(20, 60), agent="auto-bot")
    for _ in range(random.randint(2, 4)):  # mid-size model for summaries
        add(day - random.randint(0, 80000), "gpt-5-mini", "qa", random.randint(500, 900), random.randint(100, 220), agent="auto-bot")
    if d % 2 == 0:  # failures that were billed, and retries
        add(day - random.randint(0, 80000), "gpt-5", "qa", 1500, 0, agent="support-bot", status=500)
        add(day - random.randint(0, 80000), "gpt-5", "qa", 1500, 180, agent="support-bot", attempts=2)
for k in range(3):  # the same long question again and again (repeat-prompts pattern)
    h = hashlib.sha1(f"repeat-{k}".encode()).hexdigest()[:32]
    for _ in range(9):
        add(now - random.randint(0, 6 * 86400), "gpt-5", "qa", 1700, 220, agent="support-bot", phash=h)
for d in range(0, 6, 2):  # a long system prompt without provider caching
    for _ in range(8):
        add(now - d * 86400 - random.randint(0, 40000), "gpt-5", "qa", 3200, 150, agent="support-bot", prompt_id=SUPPORT_ID, pver=2)

for a in range(0, len(rows), 500):
    ch("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort', insert_deduplicate=0 FORMAT JSONEachRow", "\n".join(json.dumps(r) for r in rows[a:a + 500]))
if bodies:
    ch("INSERT INTO gateway.request_bodies SETTINGS date_time_input_format='best_effort', insert_deduplicate=0 FORMAT JSONEachRow", "\n".join(json.dumps(b) for b in bodies))

# quality scores: one a day-ish per monitor, a gentle dip in the last 2 days (but not enough to fire an alert)
qs = []
for name, case in [("Support answers", "qa"), ("Ticket tagging", "classification")]:
    for (r, t, model, agent) in ids_by_case[case]:
        if random.random() > 0.12:
            continue
        age = (now - t) / 86400
        base = 0.92 if case == "qa" else 0.94
        s = max(0.3, min(1.0, random.gauss(base - (0.04 if age < 2 else 0), 0.05)))
        qs.append({"monitor_id": mon[name], "org_id": ORG, "project_id": PROJ, "request_id": r, "created_at": time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(t)) + ".000", "model": model, "agent": agent,
                   "use_case": case, "score": round(s, 3), "reason": "Correct and helpful." if s > 0.8 else "Missed part of the question.", "judge_model": "gpt-5-mini", "judge_cost_usd": "0.00012000"})
if qs:
    ch("INSERT INTO gateway.quality_scores SETTINGS date_time_input_format='best_effort', insert_deduplicate=0 FORMAT JSONEachRow", "\n".join(json.dumps(q) for q in qs))

# thumbs feedback on some seeded requests (source dashboard = a person clicked it in Logs)
fb = []
for (r, t, model, agent) in random.sample(ids_by_case["qa"], 14):
    up = random.random() < 0.8
    fb.append({"org_id": ORG, "project_id": PROJ, "request_id": r, "rating": 1 if up else -1, "score": 1.0 if up else 0.0, "source": "dashboard", "user_id": OWNER_ID, "creator": f"user:{OWNER_ID}", "model": model})
ins("feedback", fb, False)

# ------------------------------------------------------------------ model scores + one Recommendation (written directly; suggestionworker is NOT run)
ins("model_task_scores", [
    {"org_id": ORG, "model": "gpt-5", "task": "classification", "quality": 0.94, "tenant_quality": 0.94, "samples": 60, "sources": {"evals": 40, "monitors": 20}, "verified": True, "note": "demo"},
    {"org_id": ORG, "model": "gpt-5-nano", "task": "classification", "quality": 0.93, "tenant_quality": 0.93, "samples": 36, "sources": {"evals": 36}, "verified": True, "note": "demo"},
    {"org_id": ORG, "model": "gpt-5", "task": "qa", "quality": 0.92, "tenant_quality": 0.92, "samples": 80, "sources": {"monitors": 80}, "verified": True, "note": "demo"}], False)
cls = [r for r in rows if r["use_case"] == "classification"]
spent = sum(float(r["cost_usd"]) for r in cls)
ratio = (cost("gpt-5-nano", 1000, 0) / cost("gpt-5", 1000, 0) * 0 + sum(cost("gpt-5-nano", r["prompt_tokens"], r["completion_tokens"]) for r in cls) / max(spent, 1e-9))
monthly = spent / DAYS * 30
ins("model_suggestions", {"org_id": ORG, "project_id": PROJ, "use_case": "classification", "model": "gpt-5", "requested": "gpt-5", "option_model": "gpt-5-nano", "kind": "cheaper",
                          "savings_usd": round(monthly * (1 - ratio), 4), "savings_pct": round((1 - ratio) * 100, 2), "quality": 0.93, "current_quality": 0.94, "measured": True, "status": "new"}, False)

# ------------------------------------------------------------------ rollups: the hourly tables must be rebuilt after a delete + insert
subprocess.run([os.path.join(os.path.dirname(__file__), "ch-rebuild-rollups.sh")], check=True, stdout=subprocess.DEVNULL)

print(f"done: {len(rows)} requests, {len(bodies)} bodies, {len(qs)} quality scores, {len(fb)} thumbs, eval run {run[:8]} ({len(res)} results), 2 prompts, 2 rules, 1 recommendation")
print("NOTE: dev-up starts a scoreworker that rewrites model scores; stop it (pkill -x scoreworker) or the Recommendation can disappear.")
print("Open http://localhost:3000, log in as " + OWNER + ", organization '" + ORG_NAME + "', project '" + PROJECT_NAME + "'.")
