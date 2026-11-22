"""Module 2.7 end to end: failing a fake provider turns it RED on the public status within a minute, the circuit breaker is
visible, the public JSON is clean, the outage alert fires once through a real webhook and everything recovers.
Real gateways, Redis, log worker, ClickHouse, status worker, alert worker, Supabase. Skipped without ClickHouse.
Env: GATEWAY_URL (healthy gateway, public status read here), FAILING_URL (gateway whose OpenAI provider is a dead mock), GATEWAY_KEY."""
import os, sys, time, json, re, subprocess, threading, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
import openai
import supa

CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
HEALTHY = os.environ.get("GATEWAY_URL", "http://localhost:8086")
FAILING = os.environ["FAILING_URL"]
KEY = os.environ["GATEWAY_KEY"]
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    print("skip: ClickHouse is not running - status e2e not run")
    sys.exit(0)

def status():
    r = urllib.request.urlopen(HEALTHY + "/status.json", timeout=5)
    return r, json.load(r)

def prov(s, name):
    return next((p for p in s["providers"] if p["name"] == name), None)

env = {**os.environ, "REDIS_URL": "redis://localhost:6379", "CLICKHOUSE_URL": CH, "STATUS_INTERVAL_SECONDS": "2", "STATUS_WINDOW_SECONDS": "30", "STATUS_FAST_WINDOW_SECONDS": "10", "STATUS_MIN_ATTEMPTS": "5"}
logw = subprocess.Popen(["/tmp/logworker-bin"], env={**env, "WORKER_ID": "status-e2e"}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
statusw = subprocess.Popen(["/tmp/statusworker-bin"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

# gateway :8083 has a DEAD Azure OpenAI (tried first for GPT since 2026-11-16) and a healthy OpenAI fallback
DEAD, FALLBACK = "azure-openai", "openai"

# ---- a local webhook receiver + an outage rule scoped to the dead provider, in the real owner's org ----
received = []
class H(BaseHTTPRequestHandler):
    def do_POST(self):
        received.append(json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0)))))
        self.send_response(200); self.end_headers()
    def log_message(self, *a): pass
srv = HTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
jwt, org, proj = supa.owner_setup(project="status-e2e")
uid = supa.as_user(jwt, "GET", "/auth/v1/user")[1]["id"]
supa.service("DELETE", f"/rest/v1/alert_channels?org_id=eq.{org}")
supa.service("DELETE", f"/rest/v1/alerts?org_id=eq.{org}")
supa.service("PATCH", f"/rest/v1/alert_rules?org_id=eq.{org}", {"enabled": False})
supa.service("DELETE", f"/rest/v1/alert_rules?org_id=eq.{org}&name=like.e2e*")
st, ch = supa.as_user(jwt, "POST", "/rest/v1/alert_channels", {"org_id": org, "type": "webhook", "name": "e2e hook", "target": f"http://127.0.0.1:{srv.server_address[1]}/h", "created_by": uid}, {"Prefer": "return=representation"})
st, rule = supa.as_user(jwt, "POST", "/rest/v1/alert_rules", {"org_id": org, "name": "e2e provider outage", "type": "provider_outage", "params": {"min_status": "outage", "provider": DEAD}, "channel_ids": [ch[0]["id"]], "created_by": uid}, {"Prefer": "return=representation"})
check(st == 201, f"owner creates a provider_outage rule (scoped to {DEAD}) through the Data API")
def alerts():
    return supa.service("GET", f"/rest/v1/alerts?rule_id=eq.{rule[0]['id']}&select=*&order=fired_at")[1]
last_alertworker = [""]
def alertworker():
    r = subprocess.run(["/tmp/alertworker-bin", "once"], env={**env, "ALERT_ALLOW_PRIVATE_TARGETS": "true"}, capture_output=True, text=True, timeout=120)
    last_alertworker[0] = (r.stdout + r.stderr)[-600:]

F = openai.OpenAI(base_url=FAILING + "/v1", api_key=KEY, max_retries=0)
H_ = openai.OpenAI(base_url=HEALTHY + "/v1", api_key=KEY, max_retries=0)
M = dict(model="gpt-5-mini", messages=[{"role": "user", "content": "[[mock:words=3]] status"}])

try:
    # ---------- 1. healthy baseline ----------
    for _ in range(8):
        H_.chat.completions.create(**M)
    end = time.time() + 60
    s = None
    while time.time() < end:
        r, s = status()
        p = prov(s, DEAD)
        if p and p["status"] != "outage":
            break
        time.sleep(2)
    p = prov(s, DEAD)
    check(p is not None and p["status"] == "operational", f"baseline: {DEAD} is operational ({p and p['failure_rate_pct']}% failed)")
    check(r.headers["Access-Control-Allow-Origin"] == "*" and r.headers["Content-Type"] == "application/json", "the status endpoint is public (no key sent) and embeddable (CORS)")

    # ---------- 2. fail the fake provider: red within a minute ----------
    t0 = time.time()
    turned, opened = None, None
    n = 0
    while time.time() - t0 < 90:
        try:
            F.chat.completions.create(**M)      # the first route is dead: fails over to the fallback, the caller still gets 200
        except Exception:
            pass
        n += 1
        _, s = status()
        p = prov(s, DEAD)
        if p and p["status"] == "outage" and turned is None:
            turned = time.time() - t0
        if p and p["routes_open"] > 0 and opened is None:
            opened = time.time() - t0
        if turned is not None and opened is not None:
            break
        time.sleep(0.5)
    # a real outage keeps failing: keep the failing traffic going (in the background) while the rest of the checks run
    keep = threading.Event()
    def traffic():
        while not keep.is_set():
            try:
                F.chat.completions.create(**M)
            except Exception:
                pass
            time.sleep(0.3)
    tt = threading.Thread(target=traffic, daemon=True); tt.start()
    check(turned is not None and turned < 60, f"the failing provider turned RED (outage) after {turned and round(turned, 1)} s ({n} requests): within a minute")
    check(opened is not None, f"its open circuit breaker is visible on the public status ({opened and round(opened, 1)} s)")
    _, s = status()
    p, az = prov(s, DEAD), prov(s, FALLBACK)
    check(p["status"] == "outage" and p["failures"] >= 1 and p["reason"], f"{DEAD}: outage, {p['failures']} of {p['attempts']} attempts failed ({p['reason']})")
    # PARKED (Azure-only plan, Z0): these two need a healthy fallback provider (OpenAI is off). Module A1 adds a second Azure resource; set LEGACY_OPENAI_FAILOVER=1 to run them as they were.
    if os.environ.get("LEGACY_OPENAI_FAILOVER") == "1":
        check(az is not None and az["status"] == "operational", f"{FALLBACK} (the fallback that answered) is still operational")
        gpt = next((m for m in s["models"] if m["name"] == "gpt-5-mini"), None)
        check(gpt is not None and gpt["status"] == "operational", "gpt-5-mini is operational for users: failover absorbed the outage")
    check(s["overall"] == "degraded", f"overall is 'degraded' (a provider is down but users are still served): {s['overall']}")

    # ---------- 3. the public JSON carries no tenant data ----------
    blob = json.dumps(s)
    check(not re.search(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}", blob) and org not in blob and "gw_live_" not in blob and "@" not in blob, "no ids, key prefixes or emails anywhere in the public JSON")
    check(set(s.keys()) == {"generated_at", "window_seconds", "overall", "providers", "models", "history", "incidents"}, "the public document has only the documented fields")

    # ---------- 4. the outage alert hook ----------
    alertworker()
    a = alerts()
    check(len(a) == 1 and a[0]["dedupe_key"] == DEAD and a[0]["severity"] == "critical" and a[0]["resolved_at"] is None, f"the outage fires exactly ONE alert: {a[0]['title'] if a else 'none; alert worker said: ' + last_alertworker[0]}")
    check(len(received) == 1 and received[0]["event"] == "fired" and received[0]["alert"]["details"]["provider"] == DEAD, "the webhook got one 'fired' notification")
    alertworker(); alertworker()
    check(len(alerts()) == 1 and len(received) == 1, "repeated cycles: still one alert, one notification")

    # ---------- 5. recovery: stop failing traffic ----------
    keep.set(); tt.join(timeout=5)
    t1 = time.time()
    back = None
    while time.time() - t1 < 150:
        _, s = status()
        p = prov(s, DEAD)
        if p and p["status"] == "operational":
            back = time.time() - t1
            break
        time.sleep(2)
    check(back is not None, f"after the failures stop, {DEAD} returns to operational ({back and round(back)} s: the 30 s window empties and the breaker closes)")
    alertworker()
    a = alerts()
    check(len(a) == 1 and a[0]["resolved_at"] is not None and len(received) == 2 and received[1]["event"] == "resolved", "the alert resolves, with a 'resolved' notification")
finally:
    logw.terminate(); statusw.terminate()
    supa.service("DELETE", f"/rest/v1/alert_rules?org_id=eq.{org}&name=like.e2e*")
    supa.service("DELETE", f"/rest/v1/alert_channels?org_id=eq.{org}")
    supa.service("PATCH", f"/rest/v1/alert_rules?org_id=eq.{org}", {"enabled": True})
sys.exit(1 if fails else 0)
