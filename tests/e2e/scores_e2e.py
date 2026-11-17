"""Model scores end to end (module 3.12a): monitor scores and thumbs are written to real ClickHouse / Supabase, the real scoreworker
binary runs once, and the organization's model_task_scores rows must equal the spec blend Q = (n Qt + 50 Qg) / (n + 50) computed
here independently. Eval results are covered by the unit tests only. Skipped when ClickHouse is not running."""
import os, sys, json, uuid, subprocess, datetime, urllib.request, urllib.parse
import supa

CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
BIN = os.environ.get("SCOREWORKER_BIN", "/tmp/scoreworker-bin")
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    print("skip: ClickHouse is not running - scores e2e not run")
    sys.exit(0)


def chq(sql, body=None):
    url = CH + "/" + ("?query=" + urllib.parse.quote(sql) if body is not None else "")
    return urllib.request.urlopen(urllib.request.Request(url, data=(body if body is not None else sql).encode(), method="POST"), timeout=60).read().decode().strip()


def svc(method, path, body=None, extra=None):
    return supa.service(method, path, body, extra)


jwt, org, proj = supa.owner_setup(project="scores-e2e")
st, me = supa.as_user(jwt, "GET", "/auth/v1/user")
uid = me["id"]
now = datetime.datetime.now(datetime.timezone.utc)
ts = lambda d: (now - datetime.timedelta(days=d)).strftime("%Y-%m-%d %H:%M:%S.000")
MODEL = "gpt-5-mini"
monitor = str(uuid.uuid4())
rid = lambda: "req_" + uuid.uuid4().hex[:24]


def clean():
    for t in ("quality_scores", "requests"):
        chq(f"ALTER TABLE gateway.{t} DELETE WHERE org_id = '{org}' SETTINGS mutations_sync = 2")
    svc("DELETE", f"/rest/v1/feedback?org_id=eq.{org}")
    svc("DELETE", f"/rest/v1/model_task_scores?org_id=eq.{org}")
    svc("DELETE", f"/rest/v1/eval_results?org_id=eq.{org}")  # this e2e organization is reused by other e2e scripts: their eval results would be counted too


def run_worker():
    env = {**os.environ, "CLICKHOUSE_URL": CH}
    r = subprocess.run([BIN, "once"], env=env, capture_output=True, text=True, timeout=300)
    if r.returncode != 0:
        print(r.stdout[-600:], r.stderr[-600:])
    return r.returncode == 0


def rows_now():
    st, rows = svc("GET", f"/rest/v1/model_task_scores?org_id=eq.{org}&select=model,task,quality,tenant_quality,samples,sources&order=task")
    assert st == 200, (st, rows)
    return {(r["model"], r["task"]): r for r in rows}


def baseline(task):
    st, rows = svc("GET", f"/rest/v1/model_task_scores?org_id=is.null&model=eq.{MODEL}&task=eq.{task}&select=quality")
    return float(rows[0]["quality"])


def blend(n, total, qg):
    return round((total + 50 * qg) / (n + 50), 4)


clean()
try:
    # monitor scores: 60 on qa at 0.9, 20 on code at 0.6, 5 untasked at 1.0, and one old score outside the window
    mrows = []
    for task, n, score in (("qa", 60, 0.9), ("code", 20, 0.6), ("", 5, 1.0)):
        for i in range(n):
            mrows.append(json.dumps({"monitor_id": monitor, "org_id": org, "project_id": proj, "request_id": rid(), "created_at": ts(1 + i % 5), "model": MODEL, "use_case": task, "score": score, "judge_model": MODEL}))
    mrows.append(json.dumps({"monitor_id": monitor, "org_id": org, "project_id": proj, "request_id": rid(), "created_at": ts(200), "model": MODEL, "use_case": "qa", "score": 0.0, "judge_model": MODEL}))
    chq("INSERT INTO gateway.quality_scores (monitor_id, org_id, project_id, request_id, created_at, model, use_case, score, judge_model) SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", "\n".join(mrows))
    # thumbs: 10 on logged qa requests (7 up), 1 on a request the log does not have
    reqs, fb = [], []
    for i in range(10):
        r = rid()
        reqs.append(json.dumps({"request_id": r, "created_at": ts(2), "org_id": org, "project_id": proj, "key_id": "00000000-0000-0000-0000-00000000cafe", "key_prefix": "gw_live_sc01", "api": "chat",
                                "model_requested": MODEL, "model": MODEL, "provider": "openai", "credential_source": "platform", "status": 200, "latency_ms": 100, "attempts": 1, "cache": "miss", "tags": {}, "source": "app", "use_case": "qa"}))
        fb.append({"org_id": org, "project_id": proj, "request_id": r, "rating": 1 if i < 7 else -1, "score": 1 if i < 7 else 0, "source": "dashboard", "user_id": uid, "creator": f"user:{uid}"})
    fb.append({"org_id": org, "project_id": proj, "request_id": rid(), "rating": 1, "score": 1, "source": "dashboard", "user_id": uid, "creator": f"user:{uid}"})
    chq("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", "\n".join(reqs))
    st, body = svc("POST", "/rest/v1/feedback", fb)
    check(st in (200, 201, 204), f"thumbs are seeded [{st}]")

    check(run_worker(), "the scoreworker runs once and exits 0")
    got = rows_now()
    qa, code, gen = got.get((MODEL, "qa")), got.get((MODEL, "code")), got.get((MODEL, "general"))
    check(qa is not None and code is not None and gen is not None and len(got) == 3, f"the org has rows for qa, code and general only: {sorted(t for _, t in got)}")
    # qa: 60 monitor scores at 0.9 + 10 thumbs (7 up) = 70 samples, sum 54 + 7
    n, total = 70, 60 * 0.9 + 7
    check(qa and qa["samples"] == 70 and abs(float(qa["tenant_quality"]) - round(total / n, 4)) < 1e-4, f"qa: 70 samples, own average {total / n:.4f} (the old score is outside the window): {qa and (qa['samples'], qa['tenant_quality'])}")
    check(qa and abs(float(qa["quality"]) - blend(n, total, baseline("qa"))) < 1e-4, f"qa quality is the spec blend with the baseline {baseline('qa')}: {qa and qa['quality']} expected {blend(n, total, baseline('qa'))}")
    check(qa and qa["sources"] == {"monitors": 60, "feedback": 10}, f"qa records its sources: {qa and qa['sources']}")
    check(code and code["samples"] == 20 and abs(float(code["quality"]) - blend(20, 12.0, baseline("code"))) < 1e-4, f"code blends 20 samples at 0.6: {code and code['quality']} expected {blend(20, 12.0, baseline('code'))}")
    # general = every sample: 70 + 20 + 5 untasked
    gn, gt = 95, total + 12.0 + 5.0
    check(gen and gen["samples"] == gn and abs(float(gen["quality"]) - blend(gn, gt, baseline("general"))) < 1e-4, f"general counts every sample ({gn}): {gen and (gen['samples'], gen['quality'])} expected {blend(gn, gt, baseline('general'))}")

    # a second run changes nothing (the rows are replaced, not added to)
    check(run_worker() and rows_now() == got, "running again gives the same rows")

    # more data moves the blend; data that is gone clears the rows
    chq(f"ALTER TABLE gateway.quality_scores DELETE WHERE org_id = '{org}' AND use_case = 'code' SETTINGS mutations_sync = 2")
    check(run_worker() and (MODEL, "code") not in rows_now(), "a task with no data left loses its row")
    chq(f"ALTER TABLE gateway.quality_scores DELETE WHERE org_id = '{org}' SETTINGS mutations_sync = 2")
    svc("DELETE", f"/rest/v1/feedback?org_id=eq.{org}")
    check(run_worker() and rows_now() == {}, "an organization with no data left has no rows")

    # the tenant reads its rows and the baseline through the RPC, never another org's
    st, rows = supa.as_user(jwt, "POST", "/rest/v1/rpc/model_scores_for", {"p_org": org})
    check(st == 200 and len(rows) > 400 and all(r["source"] == "baseline" and r["verified"] is False for r in rows), f"with no data of its own the tenant sees the placeholder baseline ({len(rows) if st == 200 else st} rows)")
finally:
    clean()
sys.exit(1 if fails else 0)
