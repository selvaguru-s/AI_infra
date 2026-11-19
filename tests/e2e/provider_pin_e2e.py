"""Choosing the provider of a model in a request (catalog admin, session D), through the real gateway and the real catalog.
GATEWAY_URL: every provider healthy (OpenAI, Anthropic, Azure, Google, DeepSeek and Bedrock all on the mock).
PIN_FAILOVER_URL: Anthropic and Azure are dead (always 500), Bedrock is healthy.
Models used (from the migrations): claude-sonnet-5-5 = Anthropic first then Bedrock; llama-3.3-70b-instruct = Azure first then Bedrock;
gpt-5 = Azure first then OpenAI; amazon-nova-pro = Bedrock only."""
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
for model, want in [("claude-sonnet-5-5", "anthropic"), ("llama-3.3-70b-instruct", "azure-openai"), ("gpt-5", "azure-openai"), ("amazon-nova-pro", "bedrock")]:
    st, h, _ = call(GW, model)
    check(st == 200 and h.get("x-gateway-provider") == want and "x-gateway-provider-requested" not in h, f"{model} without a pin: served by {want} [{st} {h.get('x-gateway-provider')}]")

# 2. pin by prefix and by header: the second provider serves, and the response says so
for how, model, hdr in [("prefix", "bedrock/claude-sonnet-5-5", None), ("header", "claude-sonnet-5-5", {"X-Gateway-Provider": "bedrock"}), ("both, agreeing", "bedrock/claude-sonnet-5-5", {"X-Gateway-Provider": "Bedrock"})]:
    st, h, raw = call(GW, model, hdr)
    check(st == 200 and h.get("x-gateway-provider") == "bedrock" and h.get("x-gateway-provider-requested") == "bedrock" and h.get("x-gateway-route-trail") == "bedrock=ok", f"Claude pinned to Bedrock by {how} [{st} {h.get('x-gateway-provider')} {h.get('x-gateway-route-trail')}]")
st, h, raw = call(GW, "bedrock/llama-3.3-70b-instruct")
check(st == 200 and h.get("x-gateway-provider") == "bedrock", f"Llama pinned to Bedrock (Azure is normally first) [{h.get('x-gateway-provider')}]")
st, h, raw = call(GW, "openai/gpt-5")
check(st == 200 and h.get("x-gateway-provider") == "openai", f"gpt-5 pinned to OpenAI (Azure is normally first) [{h.get('x-gateway-provider')}]")
st, h, raw = call(GW, "bedrock/amazon-nova-pro")
check(st == 200 and h.get("x-gateway-provider") == "bedrock", f"a Bedrock-only model pinned to its only provider [{st}]")

# 3. streaming and the Anthropic format honour the pin too
st, h, raw = call(GW, "bedrock/claude-sonnet-5-5", stream=True)
check(st == 200 and h.get("x-gateway-provider") == "bedrock" and raw.rstrip().endswith("[DONE]"), f"a pinned streaming request is served by Bedrock [{st}]")
st, h, raw = call(GW, "claude-sonnet-5-5", {"X-Gateway-Provider": "bedrock"}, path="/v1/messages")
check(st == 200 and h.get("x-gateway-provider") == "bedrock" and json.loads(raw).get("type") == "message", f"/v1/messages with the pin header [{st}]")
st, h, raw = call(GW, "bedrock/claude-sonnet-5-5", path="/v1/messages", stream=True)
check(st == 200 and h.get("x-gateway-provider") == "bedrock" and "event: message_stop" in raw, f"/v1/messages streaming with a prefix [{st}]")

# 4. clear errors, and no provider is called for them
for what, model, hdr, want_status, want_code, text in [
    ("a provider that does not offer the model", "openai/llama-3.3-70b-instruct", None, 400, "provider_not_offered", "azure-openai, bedrock"),
    ("Azure for a Bedrock-only model", "azure-openai/amazon-nova-pro", None, 400, "provider_not_offered", "bedrock"),
    ("an unknown provider in the header", "gpt-5", {"X-Gateway-Provider": "nope"}, 400, "unknown_provider", "must name a provider"),
    ("prefix and header disagree", "openai/gpt-5", {"X-Gateway-Provider": "bedrock"}, 400, "conflicting_provider", "'openai'"),
    ("a typo in the prefix", "bedrok/claude-sonnet-5-5", None, 404, "model_not_found", ""),
    ("a good prefix, an unknown model", "bedrock/no-such-model", None, 404, "model_not_found", ""),
]:
    st, h, raw = call(GW, model, hdr)
    check(st == want_status and code(raw) == want_code and text in raw, f"{what}: {want_status} {want_code} [{st} {code(raw)}]")

# 4b. the error message names the providers that DO offer the model
st, h, raw = call(GW, "openai/claude-sonnet-5-5")
msg = json.loads(raw)["error"]["message"]
check(st == 400 and "anthropic, bedrock" in msg, f"the error lists who does offer it [{msg}]")

# 5. failover stays inside the pinned provider (Anthropic and Azure are dead here)
st, h, raw = call(FO, "claude-sonnet-5-5")
check(st == 200 and h.get("x-gateway-provider") == "bedrock", f"unpinned: the dead Anthropic fails over to Bedrock [{st} {h.get('x-gateway-provider')}]")
st, h, raw = call(FO, "anthropic/claude-sonnet-5-5")
check(st >= 500 and h.get("x-gateway-provider") != "bedrock" and "bedrock" not in h.get("x-gateway-route-trail", ""), f"pinned to the dead provider: an error, NO silent move to Bedrock [{st} trail={h.get('x-gateway-route-trail')}]")
st, h, raw = call(FO, "claude-sonnet-5-5", {"X-Gateway-Provider": "anthropic"})
check(st >= 500 and "bedrock" not in h.get("x-gateway-route-trail", ""), f"the same through the header [{st}]")
st, h, raw = call(FO, "bedrock/claude-sonnet-5-5")
check(st == 200 and h.get("x-gateway-provider") == "bedrock", f"pinned to the healthy provider [{st}]")

print("\nprovider pin e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
