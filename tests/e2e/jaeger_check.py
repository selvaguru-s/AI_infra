"""Roadmap 2.6 acceptance: a trace sent through the REAL gateway is visible in a REAL Jaeger. Needs `make dev-up` (Jaeger on
:16686 + OTLP :4318, gateway :8086 exporting to it). Skipped when Jaeger is not running. usage: GATEWAY_KEY=... python jaeger_check.py"""
import os, sys, time, json, urllib.request, urllib.error
import openai

JAEGER = os.environ.get("JAEGER_URL", "http://localhost:16686")
GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

try:
    urllib.request.urlopen(JAEGER + "/api/v3/services", timeout=3).read()   # Jaeger v2 serves its query API under /api/v3
except Exception:
    print("skip: Jaeger is not running (make dev-up with infra/jaeger/bin/jaeger installed)")
    sys.exit(0)

key = os.environ.get("GATEWAY_KEY")
if not key:
    import subprocess
    key = subprocess.check_output([os.path.join(os.environ.get("SCRIPTS_DIR", "scripts"), "dev-key.sh")], text=True).strip()
O = openai.OpenAI(base_url=GW + "/v1", api_key=key, max_retries=0)
TRACE = os.urandom(16).hex()
PARENT = os.urandom(8).hex()
r = O.chat.completions.with_raw_response.create(model="gpt-5-mini", messages=[{"role": "user", "content": "[[mock:words=3]] jaeger"}],
                                               extra_headers={"traceparent": f"00-{TRACE}-{PARENT}-01", "X-Gateway-Session-Id": "jaeger-check"})
check(r.headers["x-gateway-trace-id"] == TRACE, "the gateway continued the caller's trace id")

spans, svc = [], None
end = time.time() + 30
while time.time() < end and not spans:
    try:
        d = json.load(urllib.request.urlopen(f"{JAEGER}/api/v3/traces/{TRACE}", timeout=5))
        for rs in d["result"]["resourceSpans"]:
            svc = {a["key"]: a["value"].get("stringValue") for a in rs["resource"]["attributes"]}.get("service.name")
            for ss in rs["scopeSpans"]:
                spans += ss["spans"]
    except urllib.error.HTTPError:
        pass
    if not spans:
        time.sleep(1)
check(len(spans) > 0, f"the trace {TRACE} is visible in Jaeger's API ({len(spans)} spans)")
if not spans:
    sys.exit(1)
names = sorted(s["name"] for s in spans)
check(svc == "ai-gateway" and all(s["traceId"] == TRACE for s in spans), "service name is ai-gateway and every span carries the trace id")
for want in ("auth.key_lookup", "limits.check", "model.resolve", "routing.select", "guardrails.input", "budget.reserve", "provider.attempt", "guardrails.output", "post_checks"):
    check(want in names, f"span {want} is in the trace")
root = [s for s in spans if s["name"].startswith("POST ")][0]
tags = {a["key"]: a["value"] for a in root["attributes"]}
check(tags["http.response.status_code"] == {"intValue": "200"} and tags.get("gen_ai.system") and tags["session.id"]["stringValue"] == "jaeger-check", f"root span attributes: status=200 system={tags.get('gen_ai.system')} session=jaeger-check")
check(root["parentSpanId"] == PARENT, "the root span is a child of the caller's span: the trace was continued, not restarted")
check(all(s["parentSpanId"] == root["spanId"] for s in spans if s is not root), "every other span is a child of the root: the waterfall renders as a tree")
dur = lambda s: int(s["endTimeUnixNano"]) - int(s["startTimeUnixNano"])
att = [s for s in spans if s["name"] == "provider.attempt"][0]
check(dur(att) > 0 and dur(root) >= dur(att), f"durations are sane (root {dur(root)//1000} us, attempt {dur(att)//1000} us)")
print(f"Open it in the Jaeger UI: {JAEGER}/trace/{TRACE}")
sys.exit(1 if fails else 0)
