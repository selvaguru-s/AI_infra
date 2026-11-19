"""Bedrock in the catalog (module 1.21c): Bedrock is a SECOND route for Claude/Llama/Mistral (nothing changes for existing traffic) and the
failover when the first provider is down; a gateway without Bedrock credentials skips those routes cleanly.
GATEWAY_URL: every provider healthy.  BR_FAILOVER_URL: Anthropic and Azure dead (always 500), Bedrock healthy.
BR_NOCRED_URL: Anthropic healthy, NO Bedrock credentials."""
import os, sys, json, urllib.request, urllib.error

GW = os.environ.get("GATEWAY_URL", "http://localhost:8080")
FO = os.environ.get("BR_FAILOVER_URL", "http://localhost:8096")
NC = os.environ.get("BR_NOCRED_URL", "http://localhost:8097")
KEY = os.environ["GATEWAY_KEY"]
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def call(base, model, stream=False, text="hi"):
    body = {"model": model, "messages": [{"role": "user", "content": text}], "max_tokens": 16}
    if stream:
        body["stream"] = True
    req = urllib.request.Request(base + "/v1/chat/completions", data=json.dumps(body).encode(), method="POST", headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json"})
    try:
        r = urllib.request.urlopen(req, timeout=30)
        return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read().decode()


# 1. nothing changes for existing traffic: Claude is answered by Anthropic, Llama and Mistral Large 4 by Azure, while Bedrock is only the fallback
for model, want in [("claude-sonnet-5-5", "anthropic"), ("claude-haiku-5-5", "anthropic"), ("llama-3.3-70b-instruct", "azure-openai"), ("mistral-large-4-latest", "azure-openai")]:
    st, h, _ = call(GW, model)
    check(st == 200 and h.get("x-gateway-provider") == want, f"{model} is still answered by {want} first [{st} {h.get('x-gateway-provider')}]")
# ... while a model only Bedrock serves goes to Bedrock
st, h, _ = call(GW, "amazon-nova-pro")
check(st == 200 and h.get("x-gateway-provider") == "bedrock", f"amazon-nova-pro (Bedrock only) is answered by Bedrock [{st} {h.get('x-gateway-provider')}]")

# 2. the catalog lists the Bedrock models
req = urllib.request.Request(GW + "/v1/models", headers={"Authorization": "Bearer " + KEY})
ids = {m["id"] for m in json.loads(urllib.request.urlopen(req, timeout=15).read())["data"]}
check({"amazon-nova-pro", "amazon-nova-lite", "amazon-nova-micro", "mistral-large-2407"} <= ids, f"/v1/models lists the Bedrock models ({len(ids)} models)")

# 3. failover: Anthropic dead -> Claude is answered by Bedrock, plain and streaming (the failure happens before the stream opens)
st, h, raw = call(FO, "claude-sonnet-5-5")
trail = h.get("x-gateway-route-trail", "")
check(st == 200 and h.get("x-gateway-provider") == "bedrock", f"with Anthropic down, Claude fails over to Bedrock [{st} {h.get('x-gateway-provider')}]")
check(trail.startswith("anthropic") and trail.endswith("bedrock=ok"), f"the route trail shows Anthropic tried first, then Bedrock [{trail}]")
st, h, raw = call(FO, "claude-sonnet-5-5", stream=True)
check(st == 200 and h.get("x-gateway-provider") == "bedrock" and raw.rstrip().endswith("[DONE]"), f"streaming fails over to Bedrock too [{st} {h.get('x-gateway-provider')}]")
st, h, _ = call(FO, "llama-3.3-70b-instruct")
check(st == 200 and h.get("x-gateway-provider") == "bedrock", f"with Azure down, Llama 3.3 fails over to Bedrock [{st} {h.get('x-gateway-provider')}]")

# 4. no Bedrock credentials: existing models are untouched, Bedrock-only models give a clear error (not a crash), the gateway stays healthy
st, h, _ = call(NC, "claude-sonnet-5-5")
check(st == 200 and h.get("x-gateway-provider") == "anthropic", f"without Bedrock credentials Claude is still answered by Anthropic [{st}]")
st, h, raw = call(NC, "amazon-nova-pro")
body = json.loads(raw or "{}")
check(st >= 400 and "error" in body, f"a Bedrock-only model without credentials is a clear error, not a crash [{st}]")
check(urllib.request.urlopen(NC + "/healthz", timeout=5).status == 200, "the gateway is still healthy")

print("\nbedrock catalog e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
