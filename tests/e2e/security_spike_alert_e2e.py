"""Security-spike alerts end to end (Phase 4, G17): a real owner creates the rule in Supabase, refused requests are written to real ClickHouse
(gateway.security_events), and the real alertworker binary evaluates it. A surge must fire EXACTLY ONE alert however many cycles run, below
min_blocked nothing fires, a surge of requests that were only WATCHED or that belong to another project does not count, and the alert resolves when the
surge is over. Skipped when ClickHouse is not running."""
import os, sys, json, uuid, datetime, subprocess, urllib.parse, urllib.request
import supa

CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
BIN = os.environ.get("ALERTWORKER_BIN", "/tmp/alertworker-bin")
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    print("skip: ClickHouse is not running - security spike alert e2e not run")
    sys.exit(0)


def chq(sql, body=None):
    url = CH + "/" + ("?query=" + urllib.parse.quote(sql) if body is not None else "")
    return urllib.request.urlopen(urllib.request.Request(url, data=(body if body is not None else sql).encode(), method="POST"), timeout=60).read().decode().strip()


jwt, org, proj = supa.owner_setup(project="security-spike-e2e")
st, me = supa.as_user(jwt, "GET", "/auth/v1/user")
uid = me["id"]
other_proj = str(uuid.uuid4())
now = datetime.datetime.now(datetime.timezone.utc)


def seed(minutes_ago, n, tag, action="block", project=None, same_request=1):
    """n requests with `same_request` findings each, all `minutes_ago` minutes ago."""
    rows = []
    t = now - datetime.timedelta(minutes=minutes_ago)
    for i in range(n):
        rid = f"req_{tag}_{i}"
        for _ in range(same_request):
            rows.append(json.dumps({"request_id": rid, "created_at": t.strftime("%Y-%m-%d %H:%M:%S.000"), "org_id": org, "project_id": project or proj, "key_id": "k1", "api": "chat", "model": "gpt-x",
                                    "guardrail": "secrets", "source": "rules", "label": "secret", "action": action, "stage": "in", "count": 1, "score": 1}))
    chq("INSERT INTO gateway.security_events (request_id, created_at, org_id, project_id, key_id, api, model, guardrail, source, label, action, stage, count, score) SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", "\n".join(rows))


def usual(per_day):
    """The same window (the hour before now) on each of the previous 7 days: per_day refused requests each."""
    for d in range(1, 8):
        seed(d * 24 * 60 + 30, per_day, f"usual{d}")


def worker_once():
    env = {**os.environ, "REDIS_URL": "redis://localhost:6379", "CLICKHOUSE_URL": CH, "DASHBOARD_URL": "http://localhost:3000"}
    r = subprocess.run([BIN, "once"], env=env, capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        print(r.stdout[-500:], r.stderr[-500:])
    return r.returncode == 0


def svc(method, path, body=None):
    return supa.service(method, path, body)


def alerts_of(rule_id):
    st, rows = svc("GET", f"/rest/v1/alerts?rule_id=eq.{rule_id}&select=id,severity,title,details,fired_at,resolved_at,type&order=fired_at")
    assert st == 200, (st, rows)
    return rows


# a clean slate for this org; the default rules are switched off so only ours can fire (restored at the end)
svc("DELETE", f"/rest/v1/alerts?org_id=eq.{org}")
svc("DELETE", f"/rest/v1/alert_rules?org_id=eq.{org}&name=like.e2e*")
was = svc("GET", f"/rest/v1/alert_rules?org_id=eq.{org}&select=id,enabled")[1]
svc("PATCH", f"/rest/v1/alert_rules?org_id=eq.{org}", {"enabled": False})
chq(f"ALTER TABLE gateway.security_events DELETE WHERE org_id = '{org}' SETTINGS mutations_sync = 2")
try:
    st, rows = supa.as_user(jwt, "POST", "/rest/v1/alert_rules", {"org_id": org, "name": "e2e security spike", "type": "security_spike",
                                                                "params": {"multiplier": 5, "min_blocked": 10, "window_minutes": 60}, "created_by": uid}, {"Prefer": "return=representation"})
    check(st == 201, f"the owner creates a security_spike rule [{st}]")
    rule = rows[0]["id"]
    st, _ = supa.as_user(jwt, "POST", "/rest/v1/alert_rules", {"org_id": org, "name": "e2e bad", "type": "security_spike", "params": {"multiplier": 5, "min_blocked": 10}, "created_by": uid})
    check(st >= 400, f"a rule without a window is refused by the database [{st}]")

    # ---- a normal week: 3 refused requests in this hour of the day, 2 right now -> nothing
    usual(3)
    seed(10, 2, "now_ok")
    check(worker_once() and len(alerts_of(rule)) == 0, "2 refusals against a usual 3: no alert")

    # ---- 9 refusals is 3x the usual but under min_blocked (10): too little to page anyone
    seed(11, 7, "now_few")
    check(worker_once() and len(alerts_of(rule)) == 0, "9 refusals (under the minimum of 10): no alert")

    # ---- a surge of requests that were only WATCHED, and one in a project that is not this rule's: not counted either
    seed(12, 60, "watched", action="flag")
    check(worker_once() and len(alerts_of(rule)) == 0, "60 requests that were only watched do not count as refused")

    # ---- the real surge: 40 refused requests (one with several findings must still count once)
    seed(13, 40, "surge", same_request=2)
    check(worker_once(), "worker cycle after the surge")
    a = alerts_of(rule)
    check(len(a) == 1 and a[0]["resolved_at"] is None and a[0]["type"] == "security_spike", f"the surge fires one open alert: {len(a)}")
    d = a[0]["details"] if a else {}
    check(d.get("blocked_requests") == 49 and abs(d.get("baseline_avg", 0) - 3) < 1e-6 and d.get("window_minutes") == 60, f"details: 49 refused requests (2 + 7 + 40, each counted once), usual 3: {d}")
    check(a and "49 requests refused in the last 60 minutes" in a[0]["title"] and "3.0 usual" in a[0]["title"], f"the title says what happened: {a[0]['title'] if a else ''}")
    check(a and a[0]["severity"] in ("warning", "critical"), f"severity: {a[0]['severity'] if a else ''}")
    for _ in range(3):
        worker_once()
    check(len(alerts_of(rule)) == 1, "three more cycles while the surge lasts: still exactly one alert")

    # ---- the surge is over: the refusals leave the window
    chq(f"ALTER TABLE gateway.security_events DELETE WHERE org_id = '{org}' AND (request_id LIKE 'req_surge_%' OR request_id LIKE 'req_now_%') SETTINGS mutations_sync = 2")
    check(worker_once(), "worker cycle after the surge ended")
    a = alerts_of(rule)
    check(len(a) == 1 and a[0]["resolved_at"] is not None, "the alert resolves when the surge is over")
    worker_once()
    check(len(alerts_of(rule)) == 1, "nothing more happens once resolved")

    # ---- scope: a rule for one project ignores another project's surge
    svc("PATCH", f"/rest/v1/alert_rules?id=eq.{rule}", {"project_id": proj})
    seed(14, 60, "otherproj", project=other_proj)
    worker_once()
    check(len(alerts_of(rule)) == 1, "a project-scoped rule does not fire on another project's surge")
    seed(15, 60, "thisproj")
    worker_once()
    a = alerts_of(rule)
    check(len(a) == 2 and a[1]["resolved_at"] is None, "...but fires on its own project's surge (a new alert)")
finally:
    svc("DELETE", f"/rest/v1/alert_rules?org_id=eq.{org}&name=like.e2e*")
    for r in was:
        svc("PATCH", f"/rest/v1/alert_rules?id=eq.{r['id']}", {"enabled": r["enabled"]})
    chq(f"ALTER TABLE gateway.security_events DELETE WHERE org_id = '{org}' SETTINGS mutations_sync = 2")
sys.exit(1 if fails else 0)
