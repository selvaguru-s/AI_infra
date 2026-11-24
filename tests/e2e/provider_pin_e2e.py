"""Choosing the provider of a model in a request (catalog admin, session D), through the real gateway and the real catalog.
GATEWAY_URL: both Azure resources healthy (azure-openai = resource A, azure-eastus2 = resource B, both on the mock).
PIN_FAILOVER_URL: resource A is dead (always 500), resource B is healthy.
Models used (catalog fixture, a1_fixture.py): a1-chat = A first then B; a1-only-b = B only."""
import os, sys, json, urllib.request, urllib.error

GW = os.environ.get("GATEWAY_URL", "http://localhost:8098")
FO = os.environ.get("PIN_FAILOVER_URL", "http://localhost:8096")
KEY = os.environ["GATEWAY_KEY"]
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def call(base, model, hdr=None, stream=False, path="/v1/chat/completions"):
    if path == "/v1/messages":
        body = {"model": model, "max_tokens": 16, "messages": [{"role": "user", "content": "hi"}]}
        h = {"x-api-key": KEY, "anthropic-version": "2023-06-01", "Content-Type": "application/json"}
    else:
        body = {"model": model, "max_tokens": 16, "messages": [{"role": "user", "content": "hi"}]}
        h = {"Authorization": "Bearer " + KEY, "Content-Type": "application/json"}
    if stream:
        body["stream"] = True
    h.update(hdr or {})
    req = urllib.request.Request(base + path, data=json.dumps(body).encode(), method="POST", headers=h)
    try:
        r = urllib.request.urlopen(req, timeout=30)
        return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read().decode()


def code(raw):
    try:
        return json.loads(raw)["error"]["code"]
    except Exception:
        return None


# 1. without a pin the admin order is unchanged
for model, want in [("a1-chat", "azure-openai"), ("a1-only-b", "azure-eastus2")]:
    st, h, _ = call(GW, model)
    check(st == 200 and h.get("x-gateway-provider") == want and "x-gateway-provider-requested" not in h, f"{model} without a pin: served by {want} [{st} {h.get('x-gateway-provider')}]")

# 2. pin by prefix and by header: the second resource serves, and the response says so
for how, model, hdr in [("prefix", "azure-eastus2/a1-chat", None), ("header", "a1-chat", {"X-Gateway-Provider": "azure-eastus2"}), ("both, agreeing", "azure-eastus2/a1-chat", {"X-Gateway-Provider": "Azure-EastUS2"})]:
    st, h, raw = call(GW, model, hdr)
    check(st == 200 and h.get("x-gateway-provider") == "azure-eastus2" and h.get("x-gateway-provider-requested") == "azure-eastus2" and h.get("x-gateway-route-trail") == "azure-eastus2=ok", f"a1-chat pinned to resource B by {how} [{st} {h.get('x-gateway-provider')} {h.get('x-gateway-route-trail')}]")
st, h, raw = call(GW, "azure-openai/a1-chat")
check(st == 200 and h.get("x-gateway-provider") == "azure-openai", f"a1-chat pinned to resource A [{h.get('x-gateway-provider')}]")
st, h, raw = call(GW, "azure-eastus2/a1-only-b")
check(st == 200 and h.get("x-gateway-provider") == "azure-eastus2", f"a model only B serves, pinned to its only resource [{st}]")

# 3. streaming and the Anthropic format honour the pin too
st, h, raw = call(GW, "azure-eastus2/a1-chat", stream=True)
check(st == 200 and h.get("x-gateway-provider") == "azure-eastus2" and raw.rstrip().endswith("[DONE]"), f"a pinned streaming request is served by resource B [{st}]")
st, h, raw = call(GW, "a1-chat", {"X-Gateway-Provider": "azure-eastus2"}, path="/v1/messages")
check(st == 200 and h.get("x-gateway-provider") == "azure-eastus2" and json.loads(raw).get("type") == "message", f"/v1/messages with the pin header [{st}]")
st, h, raw = call(GW, "azure-eastus2/a1-chat", path="/v1/messages", stream=True)
check(st == 200 and h.get("x-gateway-provider") == "azure-eastus2" and "event: message_stop" in raw, f"/v1/messages streaming with a prefix [{st}]")

# 4. clear errors, and no provider is called for them
for what, model, hdr, want_status, want_code, text in [
    ("a resource that does not offer the model", "azure-openai/a1-only-b", None, 400, "provider_not_offered", "azure-eastus2"),
    # Z4: "openai" is no longer a provider the gateway can call, so its prefix is not a pin, just an unknown model name
    ("a removed direct provider as prefix", "openai/a1-chat", None, 404, "model_not_found", ""),
    ("an unknown provider in the header", "a1-chat", {"X-Gateway-Provider": "nope"}, 400, "unknown_provider", "must name a provider"),
    ("prefix and header disagree", "azure-openai/a1-chat", {"X-Gateway-Provider": "azure-eastus2"}, 400, "conflicting_provider", "'azure-openai'"),
    ("a typo in the prefix", "azure-eastus/a1-chat", None, 404, "model_not_found", ""),
    ("a good prefix, an unknown model", "azure-eastus2/no-such-model", None, 404, "model_not_found", ""),
]:
    st, h, raw = call(GW, model, hdr)
    check(st == want_status and code(raw) == want_code and text in raw, f"{what}: {want_status} {want_code} [{st} {code(raw)}]")

# 5. failover stays inside the pinned resource (resource A is dead here)
st, h, raw = call(FO, "a1-chat")
check(st == 200 and h.get("x-gateway-provider") == "azure-eastus2" and h.get("x-gateway-route-trail") == "azure-openai=server_error,azure-eastus2=ok", f"unpinned: the dead resource A fails over to B [{st} {h.get('x-gateway-provider')} {h.get('x-gateway-route-trail')}]")
st, h, raw = call(FO, "azure-openai/a1-chat")
check(st >= 500 and h.get("x-gateway-provider") != "azure-eastus2" and "azure-eastus2" not in h.get("x-gateway-route-trail", ""), f"pinned to the dead resource: an error, NO silent move to B [{st} trail={h.get('x-gateway-route-trail')}]")
st, h, raw = call(FO, "a1-chat", {"X-Gateway-Provider": "azure-openai"})
check(st >= 500 and "azure-eastus2" not in h.get("x-gateway-route-trail", ""), f"the same through the header [{st}]")
st, h, raw = call(FO, "azure-eastus2/a1-chat")
check(st == 200 and h.get("x-gateway-provider") == "azure-eastus2", f"pinned to the healthy resource [{st}]")

print("\nprovider pin e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
