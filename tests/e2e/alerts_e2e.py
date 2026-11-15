"""Module 2.5 end to end: real Supabase (rules/channels/alerts), real ClickHouse + Redis + gateway, the real alertworker binary
and a local webhook receiver that verifies signatures. Skipped when ClickHouse is not running."""
import os, sys, time, json, hmac, hashlib, subprocess, threading, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
import openai
import supa

CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
BIN = os.environ.get("ALERTWORKER_BIN", "/tmp/alertworker-bin")
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

def chq(sql):
    return urllib.request.urlopen(urllib.request.Request(CH + "/", data=sql.encode(), method="POST"), timeout=60).read().decode().strip()

try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    print("skip: ClickHouse is not running - alerts e2e not run")
    sys.exit(0)

# ---------------- local webhook receiver ----------------
received = []
class H(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        received.append((dict(self.headers), body))
        self.send_response(200); self.end_headers()
    def log_message(self, *a): pass
srv = HTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
HOOK = f"http://127.0.0.1:{srv.server_address[1]}/hook"

def worker_once():
    env = {**os.environ, "REDIS_URL": "redis://localhost:6379", "CLICKHOUSE_URL": CH, "ALERT_ALLOW_PRIVATE_TARGETS": "true", "DASHBOARD_URL": "http://localhost:3000"}
    r = subprocess.run([BIN, "once"], env=env, capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        print(r.stdout[-500:], r.stderr[-500:])
    return r.returncode == 0

jwt, org, proj = supa.owner_setup(project="alerts-e2e")
st, me = supa.as_user(jwt, "GET", "/auth/v1/user"); uid = me["id"]

def svc(method, path, body=None, extra=None):
    return supa.service(method, path, body, extra)

# clean slate for this org; default rules are disabled for the test so only ours can fire (restored at the end)
svc("DELETE", f"/rest/v1/alert_channels?org_id=eq.{org}")
svc("DELETE", f"/rest/v1/alerts?org_id=eq.{org}")
svc("DELETE", f"/rest/v1/alert_rules?org_id=eq.{org}&name=like.e2e*")
svc("PATCH", f"/rest/v1/alert_rules?org_id=eq.{org}", {"enabled": False})
for k in ("gw:evt:", ):
    pass

def mk_channel():
    st, rows = supa.as_user(jwt, "POST", "/rest/v1/alert_channels", {"org_id": org, "type": "webhook", "name": "e2e hook", "target": HOOK, "created_by": uid}, {"Prefer": "return=representation"})
    assert st == 201, (st, rows)
    return rows[0]
def mk_rule(name, typ, params, channel_ids):
    st, rows = supa.as_user(jwt, "POST", "/rest/v1/alert_rules", {"org_id": org, "project_id": proj, "name": name, "type": typ, "params": params, "channel_ids": channel_ids, "created_by": uid}, {"Prefer": "return=representation"})
    assert st == 201, (st, rows)
    return rows[0]
def alerts_of(rule_id):
    return svc("GET", f"/rest/v1/alerts?rule_id=eq.{rule_id}&select=*&order=fired_at")[1]
def deliveries_of(alert_id):
    return svc("GET", f"/rest/v1/alert_deliveries?alert_id=eq.{alert_id}&select=*")[1]
def verify(h, body, secret):
    ts = h.get("X-Gateway-Timestamp")
    exp = "sha256=" + hmac.new(secret.encode(), (ts + ".").encode() + body, hashlib.sha256).hexdigest()
    return h.get("X-Gateway-Signature") == exp

ch = mk_channel()
chk = ch["secret"]
check(len(chk) == 48, "owner creates a webhook channel through the Data API (a signing secret is generated)")
st, bad = supa.as_user(jwt, "POST", "/rest/v1/alert_rules", {"org_id": org, "name": "bad", "type": "error_rate", "params": {"threshold_pct": 9000}, "created_by": uid})
check(st == 400, "an invalid rule is refused by the database")

# ================= 1. error-rate incident: fires once, notifies once, resolves =================
r_err = mk_rule("e2e errors", "error_rate", {"threshold_pct": 5, "window_minutes": 5, "min_requests": 10}, [ch["id"]])
key = f"alerts-e2e-{time.time_ns()}"
def seed(i, status, cost="0.00001", age_s=5, key_id="00000000-0000-0000-0000-00000000ee01"):
    chq(f"INSERT INTO gateway.requests (request_id, created_at, org_id, project_id, key_id, key_prefix, api, status, model, provider, cost_usd, latency_ms, attempts) VALUES "
        f"('{key}-{i}', now64(3) - INTERVAL {age_s} SECOND, '{org}', '{proj}', '{key_id}', 'gw_live_ee01', 'chat', {status}, 'gpt-5-mini', 'openai', {cost}, 100, 1)")
for i in range(40):
    seed(i, 200)
check(worker_once() and len(alerts_of(r_err["id"])) == 0 and not received, "healthy traffic: no alert, no notification")
for i in range(40, 60):
    seed(i, 503)   # 20 of 60 = 33% server errors
check(worker_once(), "worker cycle runs")
al = alerts_of(r_err["id"])
check(len(al) == 1 and al[0]["resolved_at"] is None and al[0]["severity"] == "critical" and "Error rate" in al[0]["title"], f"the error spike fires exactly ONE alert: {al[0]['title'] if al else None}")
check(len(received) == 1 and json.loads(received[0][1])["event"] == "fired" and json.loads(received[0][1])["alert"]["id"] == al[0]["id"], "the webhook got exactly one 'fired' notification")
check(verify(received[0][0], received[0][1], chk), "...with a valid HMAC signature (secret, timestamp, body)")
for _ in range(3):
    worker_once()
check(len(alerts_of(r_err["id"])) == 1 and len(received) == 1, "the incident continues over 3 more cycles: still ONE alert and ONE notification")
d = deliveries_of(al[0]["id"])
check(len(d) == 1 and d[0]["status"] == "sent" and d[0]["event"] == "fired" and d[0]["attempts"] == 1, "the delivery is recorded as sent after 1 attempt")
# the incident ends
chq(f"ALTER TABLE gateway.requests DELETE WHERE request_id LIKE '{key}-%' AND status = 503 SETTINGS mutations_sync = 2")
check(worker_once(), "worker cycle after the incident")
al = alerts_of(r_err["id"])
check(len(al) == 1 and al[0]["resolved_at"] is not None, "the alert resolves when the error rate recovers")
check(len(received) == 2 and json.loads(received[1][1])["event"] == "resolved" and verify(received[1][0], received[1][1], chk), "a signed 'resolved' notification follows")
worker_once()
check(len(alerts_of(r_err["id"])) == 1 and len(received) == 2, "nothing more happens once resolved")
chq(f"ALTER TABLE gateway.requests DELETE WHERE request_id LIKE '{key}-%' SETTINGS mutations_sync = 2")
for t in ("requests_hourly", "requests_hourly_by_tag"):
    chq(f"ALTER TABLE gateway.{t} DELETE WHERE org_id = '{org}' SETTINGS mutations_sync = 2")

# ================= 2. spend spike (roadmap acceptance): fires exactly one alert and resolves =================
received.clear()
r_sp = mk_rule("e2e spend spike", "spend_anomaly", {"multiplier": 3, "min_hourly_usd": 0.5}, [ch["id"]])
for d_ in range(1, 8):   # a normal week: $1 in this hour of the day
    seed(1000 + d_, 200, cost="1.0", age_s=d_ * 86400 - 1800 if False else d_ * 86400)
# (the seeded history rows sit exactly d days ago, i.e. the same hour of day)
worker_once()
check(len(alerts_of(r_sp["id"])) == 0, "normal spend: no alert")
seed(2000, 200, cost="60.0", age_s=2)   # the spike: $60 in this hour vs ~$1 usual
worker_once()
a = alerts_of(r_sp["id"])
check(len(a) == 1 and a[0]["severity"] == "critical" and a[0]["details"]["spend_usd"] >= 60 and "Spend spike" in a[0]["title"], f"the spend spike fires exactly ONE alert: {a[0]['title'] if a else None}")
check(len(received) == 1 and json.loads(received[0][1])["alert"]["type"] == "spend_anomaly", "one webhook notification")
worker_once(); worker_once()
check(len(alerts_of(r_sp["id"])) == 1 and len(received) == 1, "still exactly one alert after more cycles")
chq(f"ALTER TABLE gateway.requests DELETE WHERE request_id = '{key}-2000' SETTINGS mutations_sync = 2")
chq(f"ALTER TABLE gateway.requests_hourly DELETE WHERE org_id = '{org}' AND cost_usd > 50 SETTINGS mutations_sync = 2")
worker_once()
a = alerts_of(r_sp["id"])
check(a[0]["resolved_at"] is not None and len(received) == 2 and json.loads(received[1][1])["event"] == "resolved", "the alert resolves when the spike is over, with a 'resolved' notification")
chq(f"ALTER TABLE gateway.requests DELETE WHERE request_id LIKE '{key}-%' SETTINGS mutations_sync = 2")
for t in ("requests_hourly", "requests_hourly_by_tag"):
    chq(f"ALTER TABLE gateway.{t} DELETE WHERE org_id = '{org}' SETTINGS mutations_sync = 2")

# ================= 3. budget thresholds from the live gateway =================
received.clear()
r_bud = mk_rule("e2e budget", "budget", {"thresholds": [50, 80, 100]}, [ch["id"]])
worker_once()   # creates the consumer group (new events only: old stream entries never become alerts)
secret, kid = supa.new_key(jwt, org, proj, "alerts-budget", {"monthly_budget_usd": 0.01})
O = openai.OpenAI(base_url=GW + "/v1", api_key=secret, max_retries=0)
BIG = dict(model="gpt-5-mini", max_tokens=600, messages=[{"role": "user", "content": "[[mock:words=500]] go"}])
for _ in range(30):
    try:
        O.chat.completions.create(**BIG)
    except openai.APIStatusError:
        break
time.sleep(1)
worker_once()
ba = alerts_of(r_bud["id"])
ths = sorted(a["details"]["threshold_pct"] for a in ba)
check(ths == [50, 80, 100], f"crossing a key's budget at 50%, 80% and 100% creates one alert each ({ths})")
check(sorted(a["severity"] for a in ba) == ["critical", "info", "warning"], "severities: 50% info, 80% warning, 100% critical")
check(all(a["resolve_at"] is not None and a["details"]["subject"].startswith("key gw_live_") for a in ba), "budget alerts name the key and end with their period")
check(len(received) == 3 and sorted(json.loads(b)["alert"]["details"]["threshold_pct"] for _, b in received) == [50, 80, 100], "one webhook notification per threshold")
worker_once(); worker_once()
check(len(alerts_of(r_bud["id"])) == 3 and len(received) == 3, "repeated cycles create no duplicates")

# ================= 4. RLS through the Data API =================
st, mine = supa.as_user(jwt, "GET", f"/rest/v1/alerts?org_id=eq.{org}&select=id,title")
check(st == 200 and len(mine) >= 5, f"the owner reads the org's alerts ({len(mine)})")
st, _ = supa.as_user(jwt, "POST", "/rest/v1/alerts", {"org_id": org, "rule_id": r_err["id"], "type": "x", "severity": "info", "title": "forged"})
check(st in (401, 403), f"users cannot create alerts ({st})")
jwt2, org2, _ = supa.owner_setup(email="cache-other@gateway.local", project="cache-e2e-other")
st, theirs = supa.as_user(jwt2, "GET", f"/rest/v1/alerts?org_id=eq.{org}&select=id")
st2, chs = supa.as_user(jwt2, "GET", f"/rest/v1/alert_channels?org_id=eq.{org}&select=id")
check(st == 200 and theirs == [] and chs == [], "another org sees none of the alerts or channels")

# cleanup: restore the default rules, remove the test rules/channel
svc("DELETE", f"/rest/v1/alert_rules?org_id=eq.{org}&name=like.e2e*")
svc("DELETE", f"/rest/v1/alert_channels?org_id=eq.{org}")
svc("PATCH", f"/rest/v1/alert_rules?org_id=eq.{org}", {"enabled": True})
sys.exit(1 if fails else 0)
