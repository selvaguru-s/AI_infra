"""Quality monitors end to end (module 3.10a): real Supabase (monitors written by a real owner), the gateway, the mock LLM, the log worker,
ClickHouse and the monitorworker binary. GATEWAY_URL: the normal e2e gateway. Needs ClickHouse (skipped without it)."""
import os, sys, time, json, datetime, subprocess, urllib.request, urllib.error
from concurrent.futures import ThreadPoolExecutor
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
WORKER = os.environ.get("MONITORWORKER_BIN", "/tmp/monitorworker-bin")
LOGWORKER = os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    print("skip: ClickHouse is not running (make ch-up): monitor checks not run")
    sys.exit(0)


def ch(sql):
    return urllib.request.urlopen(urllib.request.Request(CH + "/", sql.encode()), timeout=60).read().decode().strip()


jwt, org, proj = supa.owner_setup(project="monitors-e2e")
_, _, proj2 = supa.owner_setup(project="monitors-e2e-other")
secret, _ = supa.new_key(jwt, org, proj, "monitors")
secret2, _ = supa.new_key(jwt, org, proj2, "monitors-other")
nonce = str(time.time_ns())[-9:]


def rest(method, path, body=None, prefer=True):
    st, d = supa.as_user(jwt, method, "/rest/v1/" + path, body, {"Prefer": "return=representation"} if prefer else None)
    assert st in (200, 201, 204), (path, st, d)
    return d


def svc(path):
    st, d = supa.service("GET", "/rest/v1/" + path)
    assert st == 200, (path, st, d)
    return d


def send(key, i, model="gpt-5-mini", tags=None, tag_text=""):
    body = {"model": model, "max_tokens": 50, "messages": [{"role": "user", "content": f"[[mock:judge]] [[mock:words=5]] monitor question {nonce} {i} {tag_text}"}]}
    headers = {"Content-Type": "application/json", "Authorization": "Bearer " + key}
    if tags:
        headers["x-gateway-tags"] = tags
    req = urllib.request.Request(GW + "/v1/chat/completions", json.dumps(body).encode(), headers)
    with urllib.request.urlopen(req, timeout=30) as r:
        r.read()
        return r.headers["x-request-id"]


def traffic(key, n, start, model_of=lambda i: "gpt-5-mini", tags_of=lambda i: None):
    with ThreadPoolExecutor(8) as ex:
        return list(ex.map(lambda i: send(key, i, model_of(i), tags_of(i)), range(start, start + n)))


def wait(cond, secs=60, step=0.5):
    end = time.time() + secs
    while time.time() < end:
        v = cond()
        if v:
            return v
        time.sleep(step)
    return None


def run_worker():
    env = {**os.environ, "GATEWAY_URL": GW, "MONITOR_EVERY_SECONDS": "1", "CLICKHOUSE_URL": CH}
    p = subprocess.run([WORKER, "once"], env=env, capture_output=True, text=True, timeout=300)
    return p.returncode


def ch_time(iso):  # '2026-11-17T12:00:00.123456+00:00' -> ClickHouse literal
    d = datetime.datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone(datetime.timezone.utc)
    return d.strftime("%Y-%m-%d %H:%M:%S.") + f"{d.microsecond // 1000:03d}"


def expected(mon, extra=""):
    """Request ids this monitor MUST have sampled: the sampling rule written out independently of the worker's query."""
    thr = int(float(mon["sample_rate"]) * 1_000_000 + 0.5)
    sql = (f"SELECT request_id FROM gateway.requests WHERE org_id = '{org}' AND project_id = '{proj}' AND created_at >= toDateTime64('{ch_time(mon['created_at'])}', 3, 'UTC') "
           f"AND status < 400 AND api IN ('chat', 'messages') AND source IN ('', 'app') AND cache NOT IN ('hit', 'semantic') "
           f"AND cityHash64(request_id, {mon['seed']}) % 1000000 < {thr} {extra} "
           f"AND request_id IN (SELECT request_id FROM gateway.request_bodies WHERE org_id = '{org}' AND truncated = 0 AND response_body != '')")
    return set(ch(sql).split())


def scored(mon_id):
    out = ch(f"SELECT request_id, score, error, toString(judge_cost_usd) AS judge_cost_usd, model FROM gateway.quality_scores FINAL WHERE org_id = '{org}' AND monitor_id = '{mon_id}' FORMAT JSONEachRow")
    return [json.loads(l) for l in out.split("\n") if l]


def monitor(mid):
    return svc(f"quality_monitors?id=eq.{mid}&select=*")[0]


orig_bodies = svc(f"orgs?id=eq.{org}&select=store_bodies")[0]["store_bodies"]
lw = subprocess.Popen([LOGWORKER], env={**os.environ, "WORKER_ID": "monitors", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    for m in svc(f"quality_monitors?project_id=eq.{proj}&select=id"):
        rest("DELETE", f"quality_monitors?id=eq.{m['id']}", prefer=False)
    st, _ = supa.as_user(jwt, "PATCH", f"/rest/v1/orgs?id=eq.{org}", {"store_bodies": True})
    check(st in (200, 204), "the owner turns on body storage (monitors need the prompts and answers)")
    time.sleep(2.5)  # the gateway reads the org setting with the key (1 s cache in e2e)

    # ---- traffic BEFORE any monitor exists: must never be judged
    before = set(traffic(secret, 20, 0))
    time.sleep(1.5)
    rubric = "Judge whether the answer is correct and polite."
    mk = lambda **kw: rest("POST", "quality_monitors", {"org_id": org, "project_id": proj, "rubric_text": rubric, **kw})[0]
    A = mk(name="share", sample_rate=0.3, daily_budget_usd=5)
    B = mk(name="haiku only", sample_rate=1, model="claude-haiku-5-5", daily_budget_usd=5)
    C = mk(name="support tag", sample_rate=1, tag="team=support", daily_budget_usd=5)
    D = mk(name="tiny budget", sample_rate=1, daily_budget_usd=0.0003)
    A, B, C, D = (svc(f"quality_monitors?id=eq.{m['id']}&select=*")[0] for m in (A, B, C, D))
    check(all(m["status"] == "ok" and m["last_run_at"] is None for m in (A, B, C, D)), "new monitors start clean (the run state is the worker's)")

    N = 300
    mine = traffic(secret, N, 100, model_of=lambda i: "claude-haiku-5-5" if i % 2 else "gpt-5-mini", tags_of=lambda i: "team=support" if i % 3 == 0 else None)
    other = traffic(secret2, 20, 1000, model_of=lambda i: "claude-haiku-5-5", tags_of=lambda i: "team=support")  # another project of the same org
    allmine = set(mine)

    def flushed():
        n = int(ch(f"SELECT count() FROM gateway.requests WHERE org_id = '{org}' AND project_id = '{proj}' AND created_at >= toDateTime64('{ch_time(A['created_at'])}', 3, 'UTC')") or 0)
        b = int(ch(f"SELECT count() FROM gateway.request_bodies WHERE org_id = '{org}' AND request_id IN ({','.join(repr(x) for x in list(allmine)[:50])})") or 0)
        return n >= N and b >= 50
    check(wait(flushed, 90), "the request log and stored bodies reached ClickHouse")
    time.sleep(6)  # the worker ignores the newest few seconds (rows may still be arriving)

    check(run_worker() == 0, "the worker runs every due monitor once and exits")
    expA = expected(A)
    expB = expected(B, "AND model = 'claude-haiku-5-5'")
    expC = expected(C, "AND tags['team'] = 'support'")
    sA, sB, sC, sD = scored(A["id"]), scored(B["id"]), scored(C["id"]), scored(D["id"])
    idsA = {x["request_id"] for x in sA}
    check(idsA == expA and len(expA) > 0, f"monitor A judged exactly the requests its sample rule selects ({len(idsA)} of {N})")
    check(0.2 * N <= len(idsA) <= 0.4 * N, f"... which is about its 30% sample rate ({len(idsA) / N:.0%})")
    check(all(x["score"] is not None and 0.5 <= x["score"] <= 0.99 and x["error"] == "" and float(x["judge_cost_usd"]) > 0 for x in sA), "every sampled request has a score between 0 and 1 and a recorded judge cost")
    check({x["request_id"] for x in sB} == expB and len(expB) == N // 2 and all(x["model"] == "claude-haiku-5-5" for x in sB), f"monitor B (model filter, 100%) judged exactly the {len(expB)} haiku requests of its project")
    check({x["request_id"] for x in sC} == expC and len(expC) == N // 3, f"monitor C (tag filter) judged exactly the {len(expC)} tagged requests")
    everything = {x["request_id"] for s in (sA, sB, sC, sD) for x in s}
    check(not (everything & before), "requests from BEFORE a monitor was created are never judged (no back-fill)")
    check(not (everything & set(other)), "traffic of another project of the same org is never judged")
    check(everything <= allmine, "only this project's own requests were judged")

    # budget
    costD = sum(float(x["judge_cost_usd"]) for x in sD)
    per_call = costD / max(len(sD), 1)
    d = monitor(D["id"])
    check(1 <= len(sD) < N and costD >= 0.0003 and costD <= 0.0003 + 5 * per_call, f"monitor D stopped judging when its daily budget was spent: {len(sD)} judged for ${costD:.6f} (budget $0.0003)")
    check(d["status"] == "paused_budget" and "daily budget" in (d["status_note"] or ""), f"... and says so: {d['status']} / {d['status_note']}")
    for m in (A, B, C):
        r = monitor(m["id"])
        check(r["status"] == "ok" and r["last_run_at"] and r["lease_until"] is None and r["scan_cursor"] > m["scan_cursor"], f"monitor {m['name']}: ok, ran, lease released, cursor advanced")

    # the judge's own calls are logged as monitor traffic, tagged with the monitor, and are not sampled again
    judged_calls = int(ch(f"SELECT count() FROM gateway.requests WHERE org_id = '{org}' AND source = 'monitor' AND tags['monitor'] = '{A['id']}'") or 0)
    check(judged_calls == len(sA), f"monitor A's judge calls are in the request log as source=monitor, tagged with the monitor ({judged_calls})")

    # ---- running again judges nothing twice; paused stays paused
    before_counts = {m["id"]: len(scored(m["id"])) for m in (A, B, C, D)}
    time.sleep(2)
    check(run_worker() == 0, "a second cycle runs")
    after_counts = {m["id"]: len(scored(m["id"])) for m in (A, B, C, D)}
    check(after_counts == before_counts, f"nothing is judged twice, and the paused monitor stays paused: {list(after_counts.values())}")

    # ---- new traffic is picked up incrementally
    more = traffic(secret, 60, 500, model_of=lambda i: "claude-haiku-5-5", tags_of=lambda i: None)
    allmine |= set(more)
    wait(lambda: int(ch(f"SELECT count() FROM gateway.request_bodies WHERE org_id = '{org}' AND request_id IN ({','.join(repr(x) for x in more[:30])})") or 0) >= 30, 60)
    time.sleep(6)
    check(run_worker() == 0, "a third cycle runs")
    expB2 = expected(B, "AND model = 'claude-haiku-5-5'")
    sB2 = {x["request_id"] for x in scored(B["id"])}
    check(sB2 == expB2 and len(expB2) == N // 2 + 60, f"new haiku requests were picked up and the old ones not repeated ({len(sB2)} = {N // 2} + 60)")

    # ---- a disabled monitor is left alone; without stored bodies nothing can be judged
    rest("PATCH", f"quality_monitors?id=eq.{A['id']}", {"enabled": False}, prefer=False)
    lastA = monitor(A["id"])["last_run_at"]
    st, _ = supa.as_user(jwt, "PATCH", f"/rest/v1/orgs?id=eq.{org}", {"store_bodies": False})
    time.sleep(2)
    n_before = len(scored(B["id"]))
    check(run_worker() == 0, "a cycle runs with body storage off")
    b = monitor(B["id"])
    check(b["status"] == "no_bodies" and "Store prompt and response bodies" in (b["status_note"] or ""), f"without stored bodies a monitor says what to turn on: {b['status']}")
    check(len(scored(B["id"])) == n_before, "and judges nothing")
    check(monitor(A["id"])["last_run_at"] == lastA, "a disabled monitor is not run at all")
finally:
    lw.terminate(); lw.wait()
    supa.as_user(jwt, "PATCH", f"/rest/v1/orgs?id=eq.{org}", {"store_bodies": orig_bodies})
sys.exit(1 if fails else 0)
