"""Better answers (Phase 5, F6): a build can have its weak answers (a thumbs-down, a low score) rewritten by a teacher model. Real Supabase (RLS, the allow-list, the build
guard, the claim function), real ClickHouse, the real builder worker and a real gateway with the mock model. Skipped without ClickHouse.
GATEWAY_URL is the gateway the worker calls (default http://localhost:8086); BUILDER_BIN defaults to /tmp/builderworker-bin."""
import os, sys, json, time, subprocess, urllib.request
import supa

CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
BIN = os.environ.get("BUILDER_BIN", "/tmp/builderworker-bin")
LOGBIN = os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")   # the request log is written by the logworker: this test reads the teacher calls from it
GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
TEACHER = "gpt-5-mini"
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def q(sql):
    return urllib.request.urlopen(urllib.request.Request(CH + "/", data=sql.encode(), method="POST"), timeout=30).read().decode().strip()


try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
    q("SELECT 1 FROM gateway.training_samples LIMIT 1")
    q("SELECT 1 FROM gateway.requests LIMIT 1")
except Exception:
    print("skip: ClickHouse is not available - relabel e2e not run")
    sys.exit(0)

jwt, org, proj = supa.owner_setup(email="collect-e2e@gateway.local", project="relabel-e2e")
_, uid = supa.ensure_user("collect-e2e@gateway.local")
op_jwt, op_uid = supa.operator_session("relabel-operator-e2e@gateway.local")  # P3b: operators need a 2FA-verified session


def words(tag, n, prefix):
    return " ".join(f"{prefix}{tag}w{j}" for j in range(n))


now = time.time()
rows, scores, down = [], [], []
counter = [0]


def add(q_text, answer, score, thumbs_down=False):
    i = counter[0]
    counter[0] += 1
    rid = f"req_{i + 1:024x}"
    ts = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(now - 3600 - i * 60)) + ".000"
    rows.append(json.dumps({"request_id": rid, "created_at": ts, "org_id": org, "project_id": proj, "api": "chat", "stream": False, "model": "gpt-5-mini", "provider": "azure-openai",
                            "use_case": "support", "messages": json.dumps([{"role": "system", "content": "Be terse."}, {"role": "user", "content": q_text}]),
                            "answer": answer, "mask_counts": {}, "prompt_tokens": 20, "completion_tokens": 10}))
    scores.append(json.dumps({"monitor_id": "00000000-0000-0000-0000-0000000000f6", "org_id": org, "project_id": proj, "request_id": rid, "created_at": ts, "model": "gpt-5-mini", "score": score, "judge_model": "mock-judge"}))
    if thumbs_down:
        down.append(rid)
    return rid


GOOD = [add(f"how do I {words(i, 12, 'good')}", f"good answer {i}", 0.9) for i in range(6)]
DOWN = [add(f"where is {words(i, 12, 'down')}", f"disliked answer {i}", 0.9, thumbs_down=True) for i in range(2)]
LOW = [add(f"can you {words(i, 12, 'low')}", f"weak answer {i}", 0.2) for i in range(2)]
WEAK = DOWN + LOW

balance_before = 0


def balance():
    st, b = supa.service("GET", f"/rest/v1/org_balances?org_id=eq.{org}&select=balance_micro")
    return int(b[0]["balance_micro"]) if b else 0


def set_balance(micro):
    diff = micro - balance()
    if diff:
        supa.service("POST", "/rest/v1/rpc/billing_apply", {"p_org": org, "p_kind": "adjustment", "p_amount": diff, "p_idem": f"relabel-e2e-{time.time_ns()}", "p_ref": "relabel e2e", "p_meta": {}})


def cleanup():
    supa.service("DELETE", f"/rest/v1/datasets?project_id=eq.{proj}")
    supa.service("DELETE", f"/rest/v1/dataset_builds?project_id=eq.{proj}")
    supa.service("DELETE", f"/rest/v1/feedback?project_id=eq.{proj}")
    for t in ("training_samples", "quality_scores", "requests", "requests_hourly", "requests_hourly_by_tag"):
        try:
            q(f"ALTER TABLE gateway.{t} DELETE WHERE project_id = '{proj}' SETTINGS mutations_sync = 2")
        except Exception:
            pass


def queue(name, params, token=None):
    return supa.as_user(token or jwt, "POST", "/rest/v1/dataset_builds", {"org_id": org, "project_id": proj, "name": name, "params": params}, {"Prefer": "return=representation"})


def wait(bid, timeout=120):
    end = time.time() + timeout
    r = None
    while time.time() < end:
        st, r_ = supa.as_user(jwt, "GET", f"/rest/v1/dataset_builds?id=eq.{bid}&select=*")
        r = r_[0] if r_ else r
        if r and r["status"] in ("done", "failed"):
            return r
        time.sleep(1)
    return r


def items(ds):
    st, r = supa.as_user(jwt, "GET", f"/rest/v1/dataset_items?dataset_id=eq.{ds}&select=source_request_id,expected_answer,original_answer,relabelled_by,held_out&limit=1000")
    return {i["source_request_id"]: i for i in r}


def logged_calls(build_id, expect, timeout=40):
    """The teacher calls in the request log: the worker tags every call relabel=<build id> (the logworker writes them a moment later)."""
    end, n = time.time() + timeout, 0
    while time.time() < end:
        n = int(q(f"SELECT count() FROM gateway.requests FINAL WHERE org_id = '{org}' AND tags['relabel'] = '{build_id}'") or 0)
        if n >= expect:
            break
        time.sleep(1)
    return n


w = None


lw = None
op_admin = False
cleanup()
try:
    st, _ = supa.service("POST", "/rest/v1/platform_admins", {"user_id": op_uid})
    op_admin = True
    balance_before = balance()
    set_balance(balance_before + 5_000_000)
    q("INSERT INTO gateway.training_samples FORMAT JSONEachRow\n" + "\n".join(rows))
    q("INSERT INTO gateway.quality_scores (monitor_id, org_id, project_id, request_id, created_at, model, score, judge_model) FORMAT JSONEachRow\n" + "\n".join(scores))
    for rid in down:
        st, body = supa.service("POST", "/rest/v1/feedback", {"org_id": org, "project_id": proj, "request_id": rid, "rating": -1, "score": 0, "source": "dashboard", "user_id": uid, "creator": f"user:{uid}"})
        assert st in (200, 201), (st, body)
    check(int(q(f"SELECT count() FROM gateway.training_samples WHERE project_id = '{proj}'")) == 10, "seeded 10 samples: 6 good, 2 with a thumbs-down, 2 with a low score")

    W = {"max_items": 100, "min_score": 0.5, "held_out": False}  # weak = a thumbs-down or a score below 0.5
    RL = {"model": TEACHER, "max_cost_usd": 5, "estimate_usd": 0.01}

    # ---- the platform decides which teachers exist
    st, t = supa.as_user(jwt, "POST", "/rest/v1/rpc/teacher_models", {})
    check(st == 200 and t == [], f"before the operator allows one, a customer is offered no teacher ({st} {t})")
    st, b = queue("refused", {**W, "relabel": RL})
    check(st == 400 and "not offered" in json.dumps(b), f"a rewrite build with a teacher nobody allowed is refused by the database ({st})")
    st, b = supa.as_user(jwt, "POST", "/rest/v1/rpc/platform_set_teacher_model", {"p_model": TEACHER, "p_enabled": True, "p_terms_checked": True})
    check(st in (401, 403), f"a customer cannot allow a teacher ({st})")
    st, b = supa.as_user(op_jwt, "POST", "/rest/v1/rpc/platform_set_teacher_model", {"p_model": TEACHER, "p_enabled": True})
    check(st == 400 and "terms" in json.dumps(b), f"the operator must confirm the provider's terms ({st})")
    st, b = supa.as_user(op_jwt, "POST", "/rest/v1/rpc/platform_set_teacher_model", {"p_model": TEACHER, "p_enabled": True, "p_terms_checked": True})
    check(st == 200 and b["enabled"] and b["terms_confirmed_by"] == op_uid, "the operator allows the teacher after confirming the terms")
    st, t = supa.as_user(jwt, "POST", "/rest/v1/rpc/teacher_models", {})
    check(t == [{"model": TEACHER}], f"the customer is offered exactly that teacher: {t}")

    # ---- no rewrite without the three confirmed parts
    for label, rl in (("no cap", {"model": TEACHER, "estimate_usd": 0.01}), ("no estimate", {"model": TEACHER, "max_cost_usd": 5}), ("a zero cap", {**RL, "max_cost_usd": 0}), ("a huge cap", {**RL, "max_cost_usd": 5000})):
        st, b = queue("x", {**W, "relabel": rl})
        check(st == 400, f"{label}: the database refuses the build ({st})")

    w = subprocess.Popen([BIN], env={**os.environ, "WORKER_ID": "relabel-e2e", "CLICKHOUSE_URL": CH, "GATEWAY_URL": GW}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    lw = subprocess.Popen([LOGBIN], env={**os.environ, "WORKER_ID": "relabel-e2e-log", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    # ---- a build WITHOUT rewriting drops the weak answers, as before (and calls no model)
    st, b0 = queue("plain", W)
    r0 = wait(b0[0]["id"])
    check(r0["status"] == "done" and r0["report"]["kept"] == 6 and r0["report"]["removed"] == {"thumbs_down": 2, "low_score": 2} and "relabel" not in r0["report"], f"without rewriting the 4 weak answers are left out: {r0.get('status')} {r0['report'].get('removed') if r0.get('report') else r0.get('error')}")

    # ---- the rewrite
    cost_before = float(q(f"SELECT toString(sum(cost_usd)) FROM gateway.requests WHERE org_id = '{org}'") or 0)
    st, b1 = queue("better", {**W, "relabel": RL})
    check(st == 201, f"a confirmed rewrite build is accepted ({st})")
    r1 = wait(b1[0]["id"])
    check(r1["status"] == "done" and r1["dataset_id"], f"the rewrite build is done: {r1['status']} {r1.get('error')}")
    rep = r1["report"]
    rl = rep["relabel"]
    check(rep["read"] == 10 and rep["kept"] == 10 and rep["removed"] == {}, f"all 10 are kept: 6 good + 4 rewritten, none removed: {rep['kept']} {rep['removed']}")
    check(rl["model"] == TEACHER and rl["weak"] == 4 and rl["rewritten"] == 4 and rl["failed"] == 0 and rl["skipped_budget"] == 0 and not rl.get("stopped_because"), f"the report says 4 of 4 were rewritten: {rl}")
    check(rl["cost_usd"] > 0 and rl["cost_usd"] <= rl["cap_usd"] == 5 and rl["estimate_usd"] == 0.01, f"it cost {rl['cost_usd']}, within the cap of 5")
    its = items(r1["dataset_id"])
    check(len(its) == 10, "10 examples were written")
    good_ok = all(its[g]["expected_answer"] == its[g]["original_answer"] and its[g]["relabelled_by"] is None for g in GOOD)
    check(good_ok, "the 6 good answers are untouched")
    weak_ok = all(its[x]["relabelled_by"] == TEACHER and its[x]["expected_answer"].startswith("Mock reply to:") and its[x]["original_answer"] != its[x]["expected_answer"] for x in WEAK)
    check(weak_ok, "the 4 weak answers have the teacher's answer as the answer we want, the model named, and the original kept")
    check(its[DOWN[0]]["original_answer"] == "disliked answer 0" and its[LOW[1]]["original_answer"] == "weak answer 1", "the original answers are exactly what was collected")
    calls = logged_calls(b1[0]["id"], 4)
    check(calls == 4, f"the 4 teacher calls are in the request log, tagged with the build ({calls})")
    src = q(f"SELECT groupUniqArray(source) FROM gateway.requests FINAL WHERE org_id = '{org}' AND tags['relabel'] = '{b1[0]['id']}'")
    check("eval" in src and "app" not in src, f"they are logged as evaluation traffic, not as the app's: {src}")
    spent = float(q(f"SELECT toString(sum(cost_usd)) FROM gateway.requests WHERE org_id = '{org}'") or 0) - cost_before
    check(spent > 0, f"the provider cost is in the log ({spent})")
    # a new version of the dataset keeps who rewrote an answer
    st, nv = supa.as_user(jwt, "POST", "/rest/v1/rpc/dataset_new_version", {"p_dataset": r1["dataset_id"]})
    st2, copied = supa.as_user(jwt, "GET", f"/rest/v1/dataset_items?dataset_id=eq.{nv}&relabelled_by=eq.{TEACHER}&select=id")
    check(st == 200 and len(copied) == 4, f"a new version of the dataset keeps the 4 'rewritten by' marks ({len(copied) if isinstance(copied, list) else copied})")

    # ---- the budget cap stops the job (a cap of a millionth of a dollar allows the first call only)
    st, b2 = queue("capped", {**W, "relabel": {**RL, "max_cost_usd": 0.000001}})
    r2 = wait(b2[0]["id"])
    rl2 = r2["report"]["relabel"] if r2.get("report") else {}
    check(r2["status"] == "done" and rl2.get("rewritten") == 1 and rl2.get("skipped_budget") == 3 and rl2.get("stopped_because") == "budget", f"the cap stopped it after one call: {rl2}")
    its2 = items(r2["dataset_id"])
    check(len(its2) == 7 and sum(1 for i in its2.values() if i["relabelled_by"]) == 1, f"6 good + the 1 rewritten were written; the 3 not rewritten were left out ({len(its2)})")
    check(r2["report"]["removed"] == {"relabel_budget": 3} and r2["report"]["kept"] + 3 == r2["report"]["read"], f"read = kept + removed still holds: {r2['report']['removed']}")
    calls2 = logged_calls(b2[0]["id"], 1)
    time.sleep(3)
    calls2 = logged_calls(b2[0]["id"], 1, timeout=5)
    check(calls2 == 1, f"only one teacher call was made ({calls2})")
    check("budget cap was reached" in json.dumps(r2["report"]["warnings"]), "the report tells the customer the cap was reached")

    # ---- the operator can take the teacher away again
    st, b = supa.as_user(op_jwt, "POST", "/rest/v1/rpc/platform_set_teacher_model", {"p_model": TEACHER, "p_enabled": False})
    st2, t = supa.as_user(jwt, "POST", "/rest/v1/rpc/teacher_models", {})
    check(st == 200 and t == [], "switching the teacher off stops offering it")
    st, b = queue("after-off", {**W, "relabel": RL})
    check(st == 400, "and a new rewrite build with it is refused")
finally:
    if w:
        w.terminate()
    if lw:
        lw.terminate()
    if op_admin:
        supa.as_user(op_jwt, "POST", "/rest/v1/rpc/platform_set_teacher_model", {"p_model": TEACHER, "p_enabled": False})
    cleanup()
    supa.service("DELETE", f"/rest/v1/platform_admins?user_id=eq.{op_uid}")
    set_balance(balance_before)

print("relabel e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
