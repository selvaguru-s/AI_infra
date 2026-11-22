"""Azure is the only provider: GPT and partner models are served by Azure; the catalog lists the callable ones.
GATEWAY_URL: a gateway with the Azure credential on the healthy mock.
AZURE_DOWN_URL: a gateway whose Azure endpoint is a dead mock (always 500).
The "fails over to OpenAI" checks are behind LEGACY_OPENAI_FAILOVER=1 (off): OpenAI is gone; module A1 adds Azure A -> Azure B failover instead."""
import os, sys, json, urllib.request, urllib.error

GW = os.environ.get("GATEWAY_URL", "http://localhost:8080")
DOWN = os.environ.get("AZURE_DOWN_URL", "http://localhost:8088")
KEY = os.environ["GATEWAY_KEY"]
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

def chat(base, model):
    body = json.dumps({"model": model, "messages": [{"role": "user", "content": "hi"}], "max_tokens": 16}).encode()
    req = urllib.request.Request(base + "/v1/chat/completions", data=body, method="POST", headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, {k.lower(): v for k, v in r.headers.items()}, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, json.loads(e.read() or b"{}")

# 1. Azure first
st, h, b = chat(GW, "gpt-5-mini")
check(st == 200 and h.get("x-gateway-provider") == "azure-openai", f"gpt-5-mini is answered by Azure OpenAI first [{st} {h.get('x-gateway-provider')}]")
check(b.get("model") == "gpt-5-mini", "the response names the public model, not the Azure deployment")

# 2. an Azure-only model, including one whose deployment name has capitals (Kimi-K3.1-Pro)
for m in ["gpt-6.1-sol", "kimi-k3.1-pro", "fw-glm-5.3"]:
    st, h, b = chat(GW, m)
    check(st == 200 and h.get("x-gateway-provider") == "azure-openai", f"{m} works through Azure [{st} {h.get('x-gateway-provider')}]")

# 3. the model list includes the Azure catalog
req = urllib.request.Request(GW + "/v1/models", headers={"Authorization": "Bearer " + KEY})
ids = {m["id"] for m in json.loads(urllib.request.urlopen(req, timeout=15).read())["data"]}
check({"gpt-6.1-sol", "grok-4.7", "kimi-k3.1-pro", "gpt-4.1", "mistral-large-4-latest"} <= ids and not ({"amazon-nova-pro", "claude-sonnet-5-5", "gemini-2.5-pro", "deepseek-chat"} & ids), f"/v1/models lists the Azure models and no model without a usable route ({len(ids)} models)")

# 4. Azure down: an Azure model reports an honest error (failover to another Azure resource arrives with module A1)
if os.environ.get("LEGACY_OPENAI_FAILOVER") == "1":
    st, h, b = chat(DOWN, "gpt-5-mini")
    trail = h.get("x-gateway-route-trail", "")
    check(st == 200 and h.get("x-gateway-provider") == "openai", f"with Azure down, gpt-5-mini fails over to OpenAI [{st} {h.get('x-gateway-provider')}]")
    check(trail.startswith("azure-openai") and "openai" in trail.split(",")[-1], f"the route trail shows Azure tried first, then OpenAI [{trail}]")
st, h, b = chat(DOWN, "gpt-6.1-sol")
check(st >= 500 and "error" in b, f"a model with Azure down returns a clear server error, not a fake answer [{st}]")

print("\nazure catalog e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
