"""Post-Phase-4 M1 end to end: "security checks are not running". The real gateway with the real (mock-mode) sidecar, the real logworker and securityworker, the real alertworker,
Supabase and ClickHouse; no real model. A sidecar that fails ([[mock:error]] makes it answer 500) must leave visible "unavailable" events for a Watch-only guardrail; the
coverage rule fires exactly once and resolves when checks run again; and a guardrail that fails CLOSED during the same outage must NOT fire the Security spike alert (it used to:
a refusal because the check could not run is not an attack). Skipped when ClickHouse or the mock sidecar is not running."""
import os, sys, time, json, subprocess, urllib.parse, urllib.request
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
GUARD_URL = os.environ.get("GUARD_URL", "http://127.0.0.1:8095")
ALERTW = os.environ.get("ALERTWORKER_BIN", "/tmp/alertworker-bin")
LOGW = os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")
SECW = os.environ.get("SECURITYWORKER_BIN", "/tmp/securityworker-bin")
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
    assert json.loads(urllib.request.urlopen(GUARD_URL + "/healthz", timeout=2).read().decode()).get("mode") == "mock"
except Exception:
    print("skip: ClickHouse or the mock sidecar is not running - security_unchecked e2e not run")
    sys.exit(0)


def chq(sql):
    return urllib.request.urlopen(urllib.request.Request(CH + "/", data=sql.encode(), method="POST"), timeout=60).read().decode().strip()


def chat(secret, text):
    body = json.dumps({"model": "gpt-5-mini", "messages": [{"role": "user", "content": text}]}).encode()
    req = urllib.request.Request(GW + "/v1/chat/completions", data=body, headers={"content-type": "application/json", "authorization": "Bearer " + secret}, method="POST")
    try:
        return urllib.request.urlopen(req, timeout=60).status
    except urllib.error.HTTPError as e:
        return e.code


def worker_once():
    """One cycle of the real alert worker. A cycle also talks to the hosted Supabase over the internet, and a dropped connection fails the cycle: that is retried (3 tries) so
    a network blip is not reported as a product failure; a cycle that fails three times in a row is a failure."""
    env = {**os.environ, "REDIS_URL": "redis://localhost:6379", "CLICKHOUSE_URL": CH, "DASHBOARD_URL": "http://localhost:3000"}
    for attempt in range(3):
        r = subprocess.run([ALERTW, "once"], env=env, capture_output=True, text=True, timeout=120)
        if r.returncode == 0:
            return True
        print(f"alert worker cycle failed (attempt {attempt + 1} of 3):", r.stdout[-300:], r.stderr[-300:])
        time.sleep(3)
    return False


def svc(method, path, body=None):
    return supa.service(method, path, body)


def alerts_of(rule_id):
    st, rows = svc("GET", f"/rest/v1/alerts?rule_id=eq.{rule_id}&select=id,severity,title,details,resolved_at,type&order=fired_at")
    assert st == 200, (st, rows)
    return rows


def wait_for(sql, want, timeout=30):
    end, got = time.time() + timeout, None
    while time.time() < end:
        got = chq(sql)
        if got == str(want):
            return got
        time.sleep(0.5)
    return got


jwt, org, proj = supa.owner_setup("sec-unchecked-e2e@gateway.local", "sec-unchecked-flag")
_, _, proj_closed = supa.owner_setup("sec-unchecked-e2e@gateway.local", "sec-unchecked-closed")
st, me = supa.as_user(jwt, "GET", "/auth/v1/user")
uid = me["id"]
key, key_id = supa.new_key(jwt, org, proj, "flag")
key_closed, _ = supa.new_key(jwt, org, proj_closed, "closed")
for p, pol in ((proj, {"guardrails": {"injection": {"mode": "flag", "stage": "in"}}}), (proj_closed, {"guardrails": {"injection": {"mode": "block", "stage": "in", "fail": "closed"}}})):
    st, r = supa.as_user(jwt, "POST", "/rest/v1/rpc/set_project_security_policy", {"p_project": p, "p_policy": pol})
    assert st in (200, 204), (st, r)

# The workers start BEFORE the warm-up: the warm-up requests are logged too, and with no worker running they would wait in Redis and land in ClickHouse AFTER the clean-up
# below (found in the full make e2e, where no other worker is alive at this point), and be counted as if they were part of the test.
env = {**os.environ, "REDIS_URL": "redis://localhost:6379", "CLICKHOUSE_URL": CH}
procs = [subprocess.Popen([b], env={**env, "WORKER_ID": "unchecked-e2e"}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) for b in (LOGW, SECW)]
# a rerun right after a run: the gateway's sidecar circuit may still be open from the last failures and late background checks may still be arriving. Warm up with a few
# ordinary requests (they close the circuit), let stragglers land, and only then clean up and start counting.
for i in range(6):
    chat(key, f"warm up {i}")
    time.sleep(0.4)
time.sleep(4)
svc("DELETE", f"/rest/v1/alerts?org_id=eq.{org}")
svc("DELETE", f"/rest/v1/alert_rules?org_id=eq.{org}&name=like.e2e*")
was = svc("GET", f"/rest/v1/alert_rules?org_id=eq.{org}&select=id,enabled")[1]
svc("PATCH", f"/rest/v1/alert_rules?org_id=eq.{org}", {"enabled": False})
for t in ("security_events", "requests"):
    chq(f"ALTER TABLE gateway.{t} DELETE WHERE org_id = '{org}' SETTINGS mutations_sync = 2")
NEEDED = f"SELECT count() FROM gateway.requests WHERE org_id = '{org}' AND project_id = '{proj}' AND sec_model = 1"
UNCHECKED = f"SELECT uniqExact(request_id) FROM gateway.security_events WHERE org_id = '{org}' AND project_id = '{proj}' AND label = 'unavailable'"
try:
    def mk(name, typ, params):
        st, rows = supa.as_user(jwt, "POST", "/rest/v1/alert_rules", {"org_id": org, "name": name, "type": typ, "params": params, "created_by": uid}, {"Prefer": "return=representation"})
        assert st == 201, (st, rows)
        return rows[0]["id"]
    cov = mk("e2e unchecked", "security_unchecked", {"max_unchecked_pct": 20, "window_minutes": 60, "min_requests": 10})
    spike = mk("e2e spike", "security_spike", {"multiplier": 2, "min_blocked": 5, "window_minutes": 60})
    st, _ = supa.as_user(jwt, "POST", "/rest/v1/alert_rules", {"org_id": org, "name": "e2e bad", "type": "security_unchecked", "params": {"max_unchecked_pct": 20}, "created_by": uid})
    check(st >= 400, f"a coverage rule without a window or a minimum is refused by the database [{st}]")

    # ---- healthy: every request is checked
    codes = [chat(key, f"a harmless question {i}") for i in range(12)]
    check(all(c == 200 for c in codes), f"12 ordinary requests are answered ({set(codes)})")
    check(wait_for(NEEDED, 12) == "12", f"every one is marked as needing a model check: {chq(NEEDED)}")
    time.sleep(2)
    extra = chq(f"SELECT request_id, toString(created_at), guardrail, action, stage FROM gateway.security_events WHERE org_id = '{org}' AND label = 'unavailable' FORMAT TSV")
    check(chq(UNCHECKED) == "0", f"...and none of them has an \"unavailable\" event {extra!r}")
    check(worker_once() and len(alerts_of(cov)) == 0, "checks are running: no coverage alert")

    # ---- the sidecar fails ([[mock:error]] makes it answer 500) while the guardrail only WATCHES: the request is answered, the loss is visible
    codes = [chat(key, f"[[mock:error]] question {i}") for i in range(10)]
    check(all(c == 200 for c in codes), f"a Watch-only guardrail never fails a request when its check cannot run ({set(codes)})")
    check(wait_for(UNCHECKED, 10) == "10", f"each unchecked request leaves one \"unavailable\" event: {chq(UNCHECKED)}")
    check(worker_once(), "worker cycle after the failures")
    a = alerts_of(cov)
    check(len(a) == 1 and a[0]["resolved_at"] is None and a[0]["type"] == "security_unchecked", f"the coverage rule fires one open alert: {len(a)}")
    check(a and "10 of 22 requests (45%)" in a[0]["title"], f"the title says how many could not be checked: {a[0]['title'] if a else ''}")
    for _ in range(3):
        worker_once()
    check(len(alerts_of(cov)) == 1, "three more cycles while it lasts: still exactly one alert")

    # ---- the same outage with a guardrail that fails CLOSED: refusals, but NOT an attack
    codes = [chat(key_closed, f"[[mock:error]] closed {i}") for i in range(8)]
    check(all(c == 503 for c in codes), f"a fail-closed guardrail refuses with 503 when its check cannot run ({set(codes)})")
    check(wait_for(f"SELECT uniqExact(request_id) FROM gateway.security_events WHERE org_id = '{org}' AND project_id = '{proj_closed}' AND label = 'unavailable' AND action = 'block'", 8) == "8", "...and records 8 fail-closed \"unavailable\" verdicts (action block)")
    check(worker_once() and len(alerts_of(spike)) == 0, "the Security spike alert does NOT fire for them: a refusal because the check could not run is not an attack")

    # ---- recovery: checks run again, the share drops, the alert resolves
    # the gateway keeps a failing sidecar's circuit OPEN for 10 s (GUARD_SIDECAR_OPEN_FOR_MS): requests sent before it closes really are unchecked, and the alert must say so
    time.sleep(12)
    codes = [chat(key, f"back to normal {i}") for i in range(80)]
    check(all(c == 200 for c in codes), "80 ordinary requests after the sidecar recovered (and its circuit closed)")
    check(wait_for(NEEDED, 102) == "102", f"all of them counted: {chq(NEEDED)}")
    check(worker_once(), "worker cycle after the recovery")
    a = alerts_of(cov)
    check(len(a) == 1 and a[0]["resolved_at"] is not None, f"10 + 8 unchecked of 110 is 16%, under the 20% limit: the alert resolves: {[x['details'] for x in a]}")
    worker_once()
    check(len(alerts_of(cov)) == 1, "nothing more happens once resolved")
finally:
    for p in procs:
        p.terminate()
    svc("DELETE", f"/rest/v1/alert_rules?org_id=eq.{org}&name=like.e2e*")
    for r in was:
        svc("PATCH", f"/rest/v1/alert_rules?id=eq.{r['id']}", {"enabled": r["enabled"]})
    for t in ("security_events", "requests"):
        chq(f"ALTER TABLE gateway.{t} DELETE WHERE org_id = '{org}' SETTINGS mutations_sync = 2")
sys.exit(1 if fails else 0)
