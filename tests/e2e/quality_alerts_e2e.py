"""Quality-drop alerts end to end (module 3.10b): a real owner creates the rule in Supabase, scores are written to real ClickHouse
(gateway.quality_scores), and the real alertworker binary evaluates it. A forced drop must fire EXACTLY ONE alert (however many cycles
run) and the alert must resolve when quality recovers. Skipped when ClickHouse is not running."""
import os, sys, time, json, uuid, datetime, subprocess, urllib.request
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
    print("skip: ClickHouse is not running - quality alert e2e not run")
    sys.exit(0)


def chq(sql, body=None):
    url = CH + "/" + ("?query=" + urllib.parse.quote(sql) if body is not None else "")
    return urllib.request.urlopen(urllib.request.Request(url, data=(body if body is not None else sql).encode(), method="POST"), timeout=60).read().decode().strip()


import urllib.parse

jwt, org, proj = supa.owner_setup(project="quality-alerts-e2e")
st, me = supa.as_user(jwt, "GET", "/auth/v1/user")
uid = me["id"]
monitor_id = str(uuid.uuid4())
now = datetime.datetime.now(datetime.timezone.utc)


def seed(days_from, days_to, n, score, model="gpt-5-mini", tag="x"):
    """n scores spread over [now - days_to, now - days_from] days ago."""
    rows = []
    for i in range(n):
        age = days_from + (days_to - days_from) * (i + 0.5) / n
        t = now - datetime.timedelta(days=age)
        rows.append(json.dumps({"monitor_id": monitor_id, "org_id": org, "project_id": proj, "request_id": f"req_{tag}_{uuid.uuid4().hex[:20]}",
                                "created_at": t.strftime("%Y-%m-%d %H:%M:%S.000"), "model": model, "score": score, "judge_model": "gpt-5-mini", "judge_cost_usd": 0.00005}))
    chq("INSERT INTO gateway.quality_scores (monitor_id, org_id, project_id, request_id, created_at, model, score, judge_model, judge_cost_usd) SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", "\n".join(rows))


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
was = svc("GET", f"/rest/v1/alert_rules?org_id=eq.{org}&select=id,enabled")[1]  # remembered so each rule gets its own setting back
svc("PATCH", f"/rest/v1/alert_rules?org_id=eq.{org}", {"enabled": False})
chq(f"ALTER TABLE gateway.quality_scores DELETE WHERE org_id = '{org}' SETTINGS mutations_sync = 2")
try:
    st, rows = supa.as_user(jwt, "POST", "/rest/v1/alert_rules", {"org_id": org, "project_id": proj, "name": "e2e quality drop", "type": "quality_drop",
                                                                "params": {"drop": 0.05, "window_days": 7, "min_scores": 30}, "created_by": uid}, {"Prefer": "return=representation"})
    check(st == 201, f"the owner creates a quality_drop rule [{st}]")
    rule = rows[0]["id"]
    st, _ = supa.as_user(jwt, "POST", "/rest/v1/alert_rules", {"org_id": org, "name": "e2e bad", "type": "quality_drop", "params": {"drop": 5, "window_days": 7, "min_scores": 30}, "created_by": uid})
    check(st >= 400, f"a drop of 5 on a 0..1 scale is refused by the database [{st}]")

    # ---- healthy: last week 0.89, the week before 0.90 -> no alert
    seed(8, 13.5, 40, 0.90, tag="base")
    seed(0.5, 6.5, 40, 0.89, tag="ok")
    check(worker_once() and len(alerts_of(rule)) == 0, "a 0.01 dip is below the threshold: no alert")

    # ---- the forced drop: the recent week averages 0.70 instead of 0.90
    chq(f"ALTER TABLE gateway.quality_scores DELETE WHERE org_id = '{org}' AND request_id LIKE 'req_ok_%' SETTINGS mutations_sync = 2")
    seed(0.5, 6.5, 40, 0.70, tag="bad")
    check(worker_once(), "worker cycle after the drop")
    a = alerts_of(rule)
    check(len(a) == 1 and a[0]["resolved_at"] is None and a[0]["type"] == "quality_drop", f"the drop fires one open alert: {len(a)}")
    check(a and a[0]["severity"] == "critical" and "fell by 0.20" in a[0]["title"], f"0.20 is twice the threshold: critical; title: {a[0]['title'] if a else ''}")
    d = a[0]["details"] if a else {}
    check(d.get("recent_scores") == 40 and d.get("baseline_scores") == 40 and abs(d.get("recent_avg", 0) - 0.7) < 1e-6 and abs(d.get("baseline_avg", 0) - 0.9) < 1e-6, f"details carry both averages and counts: {d}")
    for _ in range(3):
        worker_once()
    check(len(alerts_of(rule)) == 1, "three more cycles while the drop lasts: still exactly one alert")

    # ---- recovery: a lot of good recent scores lift the 7-day average back within 0.05 of the baseline
    seed(0.1, 6.0, 250, 0.95, tag="good")
    check(worker_once(), "worker cycle after the recovery")
    a = alerts_of(rule)
    check(len(a) == 1 and a[0]["resolved_at"] is not None, "the alert resolves when quality recovers")
    worker_once()
    check(len(alerts_of(rule)) == 1, "nothing more happens once resolved")

    # ---- scoping: another model's scores do not hide a drop in the rule's model
    svc("PATCH", f"/rest/v1/alert_rules?id=eq.{rule}", {"params": {"drop": 0.05, "window_days": 7, "min_scores": 30, "model": "claude-haiku-5-5"}})
    seed(8, 13.5, 40, 0.90, model="claude-haiku-5-5", tag="hb")
    seed(0.5, 6.5, 40, 0.60, model="claude-haiku-5-5", tag="hr")
    worker_once()
    a = alerts_of(rule)
    check(len(a) == 2 and a[1]["resolved_at"] is None and (a[1]["details"] or {}).get("model") == "claude-haiku-5-5", "a rule filtered to one model fires on that model's own drop (a new alert)")
finally:
    svc("DELETE", f"/rest/v1/alert_rules?org_id=eq.{org}&name=like.e2e*")
    for r in was:
        svc("PATCH", f"/rest/v1/alert_rules?id=eq.{r['id']}", {"enabled": r["enabled"]})
    chq(f"ALTER TABLE gateway.quality_scores DELETE WHERE org_id = '{org}' SETTINGS mutations_sync = 2")
sys.exit(1 if fails else 0)
