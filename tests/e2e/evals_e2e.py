"""Evaluation worker end to end (module 3.9b): real Supabase (tables, RLS, guards written by a real owner), the gateway, the mock LLM,
the evalworker binary, and (when running) ClickHouse. GATEWAY_URL: the normal e2e gateway."""
import os, sys, time, json, signal, subprocess, urllib.request
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
WORKER = os.environ.get("EVALWORKER_BIN", "/tmp/evalworker-bin")
LOGWORKER = os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")
CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


jwt, org, proj = supa.owner_setup(project="evals-e2e")
nonce = str(time.time_ns())[-9:]


def rest(method, path, body=None, prefer=True):
    st, d = supa.as_user(jwt, method, "/rest/v1/" + path, body, {"Prefer": "return=representation"} if prefer else None)
    assert st in (200, 201, 204), (path, st, d)
    return d


def svc(path):
    st, d = supa.service("GET", "/rest/v1/" + path)
    assert st == 200, (path, st, d)
    return d


def dataset(name, n, slow_ms=0, excluded=0, judge="[[mock:judge]]"):
    d = rest("POST", "datasets", {"org_id": org, "project_id": proj, "name": f"{name}-{nonce}"})[0]
    pad = f"[[mock:slow={slow_ms}ms]] " if slow_ms else ""
    items = [{"org_id": org, "dataset_id": d["id"], "input_messages": [{"role": "user", "content": f"{pad}{judge(i) if callable(judge) else judge} [[mock:words=5]] question {i} {nonce}"}],
              "original_answer": f"logged answer {i}", "included": True} for i in range(n)]
    items += [{"org_id": org, "dataset_id": d["id"], "input_messages": [{"role": "user", "content": "excluded question"}], "original_answer": "x", "included": False} for _ in range(excluded)]
    for k in range(0, len(items), 100):
        rest("POST", "dataset_items", items[k:k + 100], prefer=False)
    return d["id"]


def run(ds, candidates, cap=None):
    body = {"org_id": org, "project_id": proj, "dataset_id": ds, "candidates": candidates, "judge_model": "gpt-5-mini", "rubric_kind": "correctness",
            "rubric_text": "Judge whether the answer is correct.", "name": "e2e"}
    if cap is not None:
        body["max_cost_usd"] = cap
    return rest("POST", "eval_runs", body)[0]["id"]


def state(run_id):
    return svc(f"eval_runs?id=eq.{run_id}&select=status,progress_total,progress_done,totals,error,cancel_requested,heartbeat_at")[0]


def results(run_id):
    return svc(f"eval_results?run_id=eq.{run_id}&select=item_id,model,answer,error,score,reason,verdict,judge_error,cost_usd,judge_cost_usd,prompt_tokens,completion_tokens,request_id,latency_ms&limit=1000")


def spawn(stale="120", mode="once"):
    env = {**os.environ, "GATEWAY_URL": GW, "EVAL_STALE_SECONDS": stale, "EVAL_POLL_SECONDS": "1"}
    return subprocess.Popen([WORKER, mode], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def wait(cond, secs=60, step=0.4):
    end = time.time() + secs
    while time.time() < end:
        v = cond()
        if v:
            return v
        time.sleep(step)
    return None


# ClickHouse request log, if available (the log worker moves rows from the gateway's stream)
ch_ok = False
try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
    ch_ok = True
except Exception:
    print("skip: ClickHouse is not running; request-log comparisons not run")
lw = subprocess.Popen([LOGWORKER], env={**os.environ, "WORKER_ID": "evals", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) if ch_ok else None


def ch(sql):
    return urllib.request.urlopen(urllib.request.Request(CH + "/", sql.encode()), timeout=30).read().decode().strip()


try:
    # ---- 1. 20 items x 2 models
    ds1 = dataset("eval-main", 20, excluded=2)
    r1 = run(ds1, ["gpt-5-mini", "claude-haiku-5-5"])
    st = state(r1)
    check(st["status"] == "queued" and st["progress_total"] == 40, f"a new run is queued with progress_total 40 (20 included items x 2 models, the 2 excluded are not counted): {st['progress_total']}")
    check(svc(f"datasets?id=eq.{ds1}&select=frozen")[0]["frozen"] is True, "creating the run froze the dataset")
    w = spawn()
    check(w.wait(timeout=120) == 0, "the worker processes the queue and exits")
    st = state(r1)
    res = results(r1)
    check(st["status"] == "done" and st["progress_done"] == 40 and st["error"] is None, f"run done, progress 40/40: {st['status']} {st['progress_done']}")
    check(len(res) == 40 and len({(x["item_id"], x["model"]) for x in res}) == 40, "40 results, one per item and model")
    check(all(x["answer"] and x["error"] is None and x["request_id"] and x["latency_ms"] is not None for x in res), "every result has an answer, a request id and a latency")
    check({x["model"] for x in res} == {"gpt-5-mini", "claude-haiku-5-5"}, "both candidates answered")
    cost = sum(float(x["cost_usd"]) for x in res)
    check(cost > 0 and abs(cost - float(st["totals"]["cost_usd"])) < 1e-7, f"totals.cost_usd equals the sum of the results (${cost:.6f})")
    check(st["totals"]["prompt_tokens"] == sum(x["prompt_tokens"] for x in res) and st["totals"]["completion_tokens"] > 0, "token totals add up")
    check(all(x["score"] is not None and 0.5 <= float(x["score"]) <= 0.99 and x["judge_error"] is None and x["reason"] for x in res), "every answer was judged: a score between 0 and 1 and a reason")
    check(all(x["verdict"] in ("win", "tie", "loss") for x in res), "the verdict against the logged answer is win, tie or loss (the run compares with the original)")
    jcost = sum(float(x["judge_cost_usd"]) for x in res)
    check(jcost > 0 and abs(jcost - float(st["totals"]["judge_cost_usd"])) < 1e-7 and st["totals"]["judge_errors"] == 0, f"judge cost is recorded and summed (${jcost:.6f}), no judge errors")
    if ch_ok:
        def logged():
            n = int(ch(f"SELECT count() FROM gateway.requests WHERE org_id = '{org}' AND source = 'eval' AND tags['eval_run'] = '{r1}'") or 0)
            return n if n >= 80 else None
        n = wait(logged, 40)
        check(n == 80, f"the request log has 80 eval rows tagged with the run: 40 candidate calls + 40 judge calls ({n})")
        sums = float(ch(f"SELECT toString(sum(cost_usd)) FROM gateway.requests WHERE org_id = '{org}' AND tags['eval_run'] = '{r1}'"))
        check(abs(sums - (cost + jcost)) < 1e-7, f"candidate cost + judge cost equals the logged cost (${sums:.6f})")
        ids = {x["request_id"] for x in res}
        logged_ids = set(ch(f"SELECT request_id FROM gateway.requests WHERE org_id = '{org}' AND tags['eval_run'] = '{r1}'").split())
        check(ids <= logged_ids and len(ids) == 40, "every result points at its logged request")

    # ---- 2. cancel mid-run keeps partial results
    ds2 = dataset("eval-cancel", 30, slow_ms=400)
    r2 = run(ds2, ["gpt-5-mini", "claude-haiku-5-5"])
    w = spawn()
    wait(lambda: state(r2)["progress_done"] >= 6, 60)
    rest("PATCH", f"eval_runs?id=eq.{r2}", {"cancel_requested": True}, prefer=False)
    check(w.wait(timeout=60) == 0, "the worker stops after the item it was on")
    st, res = state(r2), results(r2)
    check(st["status"] == "cancelled" and 6 <= len(res) < 60 and st["progress_done"] == len(res), f"cancelled with partial results kept: {len(res)} of 60, progress {st['progress_done']}")
    check(len({(x["item_id"], x["model"]) for x in res}) == len(res) and all(x["answer"] for x in res), "kept results are complete and unique")

    # ---- 3. a worker that dies mid-run: another one resumes without redoing or duplicating
    ds3 = dataset("eval-crash", 24, slow_ms=300)
    r3 = run(ds3, ["gpt-5-mini", "claude-haiku-5-5"])
    w = spawn(stale="3")
    wait(lambda: state(r3)["progress_done"] >= 10, 60)
    w.send_signal(signal.SIGKILL)
    w.wait()
    before = results(r3)
    st = state(r3)
    check(st["status"] == "running" and 10 <= len(before) < 48, f"killed mid-run: status stays running, {len(before)} results stored")
    time.sleep(4)  # the heartbeat goes stale
    w = spawn(stale="3")
    check(w.wait(timeout=120) == 0, "a new worker takes the stale run over")
    st, res = state(r3), results(r3)
    check(st["status"] == "done" and len(res) == 48 and len({(x["item_id"], x["model"]) for x in res}) == 48 and st["progress_done"] == 48, f"resumed to completion: {len(res)} unique results, progress {st['progress_done']}")
    kept = {(x["item_id"], x["model"]): x["request_id"] for x in before}
    check(all(kept[k] == next(x["request_id"] for x in res if (x["item_id"], x["model"]) == k) for k in kept), "results stored before the crash were not redone")
    if ch_ok:
        time.sleep(3)
        n = int(ch(f"SELECT count() FROM gateway.requests WHERE org_id = '{org}' AND tags['eval_run'] = '{r3}'") or 0)
        check(96 <= n <= 102, f"at most the calls in flight at the crash were repeated ({n} logged for 48 results = 96 candidate and judge calls)")

    # ---- 4. cost cap
    ds4 = dataset("eval-cap", 20)
    r4 = run(ds4, ["gpt-5-mini"], cap=0.0001)
    spawn().wait(timeout=60)
    st, res = state(r4), results(r4)
    check(st["status"] == "failed" and "cost cap" in (st["error"] or "") and 1 <= len(res) < 20, f"cost cap stops the run, results kept: {len(res)} of 20; {st['error']}")

    # ---- 6. unusable judge replies: one retry (both calls paid), then a judge error; the answer is kept and the run goes on
    ds6 = dataset("eval-badjudge", 4, judge=lambda i: "[[mock:judge=badonce]]" if i < 2 else "[[mock:judge=bad]]")
    r6 = run(ds6, ["gpt-5-mini"])
    spawn().wait(timeout=60)
    st, res = state(r6), results(r6)
    ok_ones = [x for x in res if x["score"] is not None]
    bad_ones = [x for x in res if x["score"] is None]
    check(st["status"] == "done" and len(res) == 4, f"the run finishes despite bad judge replies: {st['status']} {len(res)}")
    check(len(ok_ones) == 2 and all(x["judge_error"] is None and float(x["judge_cost_usd"]) > 0 for x in ok_ones), "a reply that is not JSON once is retried and then scored")
    check(len(bad_ones) == 2 and all(x["judge_error"] and x["answer"] and float(x["judge_cost_usd"]) > 0 for x in bad_ones), "a judge that never returns JSON leaves a judge error, keeps the answer and still costs the two calls")
    check(st["totals"]["judge_errors"] == 2, "totals count the judge errors")
    if ch_ok:
        def logged6():
            n = int(ch(f"SELECT count() FROM gateway.requests WHERE org_id = '{org}' AND tags['eval_run'] = '{r6}'") or 0)
            return n if n >= 12 else None
        n = wait(logged6, 40)
        check(n == 12, f"4 candidate calls + 4 first judge calls + 4 retries are logged ({n})")

    # ---- 5. a tenant cannot touch what belongs to the worker
    st_code, _ = supa.as_user(jwt, "PATCH", f"/rest/v1/eval_runs?id=eq.{r1}", {"status": "queued"})
    check(st_code >= 400 or state(r1)["status"] == "done", "a tenant cannot reopen a finished run")
finally:
    if lw:
        lw.terminate(); lw.wait()
sys.exit(1 if fails else 0)
