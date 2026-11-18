"""The "suggestion" alert rule end to end (module 3.14b-2): real Supabase (rule + channel + model_suggestions), the real alertworker binary and a local
webhook receiver that verifies the signature. The rule is active while a project has NEW "cheaper" suggestions worth the threshold; it resolves when the
user has looked at them (status seen / dismissed / applied). Skipped when ClickHouse is not running (the alert worker needs it)."""
import os, sys, time, json, hmac, hashlib, subprocess, threading, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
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
    print("skip: ClickHouse is not running - suggestion alert e2e not run")
    sys.exit(0)

received = []


class H(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        received.append((dict(self.headers), body))
        self.send_response(200)
        self.end_headers()

    def log_message(self, *a):
        pass


srv = HTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
HOOK = f"http://127.0.0.1:{srv.server_address[1]}/hook"


def worker_once():
    env = {**os.environ, "REDIS_URL": "redis://localhost:6379", "CLICKHOUSE_URL": CH, "ALERT_ALLOW_PRIVATE_TARGETS": "true", "DASHBOARD_URL": "http://localhost:3000"}
    r = subprocess.run([BIN, "once"], env=env, capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        print(r.stdout[-500:], r.stderr[-500:])
    return r.returncode == 0


def svc(method, path, body=None, extra=None):
    st, out = supa.service(method, path, body, extra)
    assert st < 300, (method, path, st, out)
    return out


jwt, org, proj = supa.owner_setup("suggestion-alert-e2e@gateway.local", "suggestion-alert-e2e")
st, me = supa.as_user(jwt, "GET", "/auth/v1/user")
uid = me["id"]
svc("DELETE", f"/rest/v1/alert_channels?org_id=eq.{org}")
svc("DELETE", f"/rest/v1/alerts?org_id=eq.{org}")
svc("DELETE", f"/rest/v1/alert_rules?org_id=eq.{org}")
svc("DELETE", f"/rest/v1/model_suggestions?org_id=eq.{org}")
st, rows = supa.as_user(jwt, "POST", "/rest/v1/alert_channels", {"org_id": org, "type": "webhook", "name": "e2e hook", "target": HOOK, "created_by": uid}, {"Prefer": "return=representation"})
assert st == 201, (st, rows)
channel = rows[0]


def verify(h, body, secret):
    ts = h.get("X-Gateway-Timestamp")
    exp = "sha256=" + hmac.new(secret.encode(), (ts + ".").encode() + body, hashlib.sha256).hexdigest()
    return h.get("X-Gateway-Signature") == exp


def mk_rule(name, params):
    st, rows = supa.as_user(jwt, "POST", "/rest/v1/alert_rules", {"org_id": org, "project_id": proj, "name": name, "type": "suggestion", "params": params, "channel_ids": [channel["id"]], "created_by": uid}, {"Prefer": "return=representation"})
    assert st == 201, (st, rows)
    return rows[0]


def alerts_of(rule_id):
    return svc("GET", f"/rest/v1/alerts?rule_id=eq.{rule_id}&select=*&order=fired_at")


def suggest(option, savings, kind="cheaper", status="new"):
    return svc("POST", "/rest/v1/model_suggestions", {"org_id": org, "project_id": proj, "use_case": "classification", "model": "gpt-5", "requested": "gpt-5", "option_model": option, "kind": kind,
                                                      "savings_usd": savings, "savings_pct": 0.8, "quality": 0.93, "current_quality": 0.94, "measured": True, "status": status}, {"Prefer": "return=representation"})[0]


# the database refuses a damaged rule
st, _ = supa.as_user(jwt, "POST", "/rest/v1/alert_rules", {"org_id": org, "name": "bad", "type": "suggestion", "params": {}, "created_by": uid})
check(st == 400, "a suggestion rule without min_savings_usd is refused by the database")
rule = mk_rule("e2e suggestions", {"min_savings_usd": 10})

# 1. nothing new: no alert
check(worker_once() and alerts_of(rule["id"]) == [] and not received, "no suggestions: no alert, no notification")

# 2. too small, wrong kind or already seen: still nothing
suggest("gpt-5-nano", 4.0)                 # below the threshold
suggest("gpt-5-pro", 50.0, kind="better")  # only 'cheaper' ones count
suggest("gpt-5-mini", 90.0, status="seen") # already looked at
check(worker_once() and alerts_of(rule["id"]) == [] and not received, "a saving below the threshold, a 'better' option and a seen one do not alert")

# 3. a new cheaper suggestion above the threshold fires exactly one alert and one signed notification, however many cycles pass
big = suggest("gpt-5-nano-2", 42.5)
big2 = suggest("gpt-5-lite", 15.0)
for _ in range(3):
    worker_once()
al = alerts_of(rule["id"])
check(len(al) == 1 and al[0]["resolved_at"] is None and al[0]["severity"] == "info" and al[0]["type"] == "suggestion", f"two qualifying suggestions fire exactly ONE info alert over 3 cycles: {al[0]['title'] if al else None}")
check(bool(al) and "2 new model suggestion" in al[0]["title"] and "$42.50" in al[0]["title"], "the title counts them and names the best saving")
check(len(received) == 1 and json.loads(received[0][1])["event"] == "fired" and verify(received[0][0], received[0][1], channel["secret"]), "the webhook got exactly one signed 'fired' notification")

# 4. the user looks at ONE of them: the other still holds the alert open; both handled: it resolves
svc("PATCH", f"/rest/v1/model_suggestions?id=eq.{big['id']}", {"status": "dismissed"})
worker_once()
check(alerts_of(rule["id"])[0]["resolved_at"] is None and len(received) == 1, "one suggestion still new: the alert stays open")
svc("PATCH", f"/rest/v1/model_suggestions?id=eq.{big2['id']}", {"status": "seen"})
worker_once()
al = alerts_of(rule["id"])
check(len(al) == 1 and al[0]["resolved_at"] is not None, "when none is new any more the alert resolves")
check(len(received) == 2 and json.loads(received[1][1])["event"] == "resolved" and verify(received[1][0], received[1][1], channel["secret"]), "a signed 'resolved' notification follows")

# 5. next week's batch is a NEW alert
suggest("gpt-5-nano-3", 25.0)
worker_once()
check(len(alerts_of(rule["id"])) == 2 and len(received) == 3, f"a later batch opens a new alert (alerts {len(alerts_of(rule['id']))}, notifications {len(received)})")

# 6. another organization's suggestions never fire this org's rule
other_jwt, other_org, other_proj = supa.owner_setup("suggestion-alert-e2e-b@gateway.local", "suggestion-alert-e2e-b")
svc("DELETE", f"/rest/v1/model_suggestions?org_id=eq.{other_org}")
svc("POST", "/rest/v1/model_suggestions", {"org_id": other_org, "project_id": other_proj, "use_case": "qa", "model": "gpt-5", "requested": "gpt-5", "option_model": "gpt-5-nano", "kind": "cheaper",
                                           "savings_usd": 999, "savings_pct": 0.9, "quality": 0.9, "current_quality": 0.9, "measured": True})
svc("PATCH", f"/rest/v1/model_suggestions?org_id=eq.{org}", {"status": "dismissed"})
worker_once()
al = alerts_of(rule["id"])
check(len(al) == 2 and al[1]["resolved_at"] is not None and len(received) == 4, f"another organization's 999 USD suggestion does not keep this org's alert open (alerts {len(al)}, resolved {[a['resolved_at'] is not None for a in al]}, notifications {len(received)})")

for o in (org, other_org):
    svc("DELETE", f"/rest/v1/model_suggestions?org_id=eq.{o}")
svc("DELETE", f"/rest/v1/alert_rules?org_id=eq.{org}")
print(f"\n{fails} failure(s)")
sys.exit(1 if fails else 0)
