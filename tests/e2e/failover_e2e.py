"""Failover + circuit breaker with the official SDKs. Needs, running:
   - a gateway (GATEWAY_URL) whose Azure OpenAI provider (tried FIRST for GPT since 2026-11-16) points at a DEAD mock
     (always 500) and whose OpenAI provider points at a healthy mock: every GPT model must fail over from azure-openai to azure-eastus2
   - DEAD_STATS (stats URL of the dead mock) to count how many requests reached it
   - ALLDOWN_URL: a gateway whose providers are all down (500);  RATELIMIT_URL: all providers answer 429
"""
import os, sys, time, json, urllib.request
import anthropic, openai

key = os.environ["GATEWAY_KEY"]
F = os.environ["GATEWAY_URL"]
DEAD = os.environ["DEAD_STATS"]
ALLDOWN = os.environ["ALLDOWN_URL"]
RATELIMIT = os.environ["RATELIMIT_URL"]
OPEN_SECONDS = float(os.environ.get("BREAKER_OPEN_SECONDS", "3"))
mk = lambda base: (openai.OpenAI(base_url=base + "/v1", api_key=key, max_retries=0), anthropic.Anthropic(base_url=base, api_key=key, max_retries=0))
O, A = mk(F)
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

def dead_requests():
    return json.load(urllib.request.urlopen(DEAD + "/_stats"))["requests"]

def trail(raw):
    return raw.headers["x-gateway-route-trail"]

MSG = dict(model="a1-chat", messages=[{"role": "user", "content": "hello"}])

# a model that exists on resource B only never touches the dead resource A
d0 = dead_requests()
raw = O.chat.completions.with_raw_response.create(model="a1-only-b", messages=[{"role": "user", "content": "hello"}])
check(raw.headers["x-gateway-provider"] == "azure-eastus2" and trail(raw) == "azure-eastus2=ok" and dead_requests() == d0, "a model that only resource B serves is answered by B without touching the dead resource A")

# the breaker starts closed: the first requests each hit the dead provider once, then fail over
raw = O.chat.completions.with_raw_response.create(**MSG)
r = raw.parse()
check(r.choices[0].message.content.startswith("Mock reply to: hello") and raw.headers["x-gateway-provider"] == "azure-eastus2"
      and trail(raw) == "azure-openai=server_error,azure-eastus2=ok" and raw.headers["x-gateway-route-attempts"] == "2",
      f"OpenAI SDK chat: dead azure-openai -> served by azure-eastus2, trail '{trail(raw)}', attempts 2")

with O.chat.completions.with_streaming_response.create(**MSG, stream=True) as resp:
    text = "".join(c.choices[0].delta.content or "" for c in resp.parse() if c.choices)
    h = resp.headers
check(text.startswith("Mock reply to: hello") and h["x-gateway-provider"] == "azure-eastus2" and h["x-gateway-route-trail"] == "azure-openai=server_error,azure-eastus2=ok",
      "streaming fails over BEFORE the first token: the client just sees a normal stream from azure-eastus2")

raw = A.messages.with_raw_response.create(model="a1-chat", max_tokens=50, messages=[{"role": "user", "content": "hello"}])
check(raw.parse().content[0].text.startswith("Mock reply") and trail(raw) == "azure-openai=server_error,azure-eastus2=ok", "Anthropic SDK (translated) fails over the same way")

raw = O.responses.with_raw_response.create(model="a1-chat", input="hello")
check(raw.parse().output_text.startswith("Mock reply") and trail(raw) == "azure-openai=server_error,azure-eastus2=ok", "Responses API (native) fails over from azure-openai to azure-eastus2")

raw = O.embeddings.with_raw_response.create(model="a1-embed", input="hello")
check(len(raw.parse().data) == 1 and trail(raw) == "azure-openai=server_error,azure-eastus2=ok", "embeddings fail over too")

# The circuit is per ROUTE (provider + model): chat/stream/messages/responses above were 4 failures on azure-openai/gpt-5-mini
# (embeddings is a different route). The 5th failure on that route opens its circuit.
O.chat.completions.create(**MSG)
n0 = dead_requests()
raw = O.chat.completions.with_raw_response.create(**MSG)
check(trail(raw) == "azure-openai=circuit_open,azure-eastus2=ok" and raw.headers["x-gateway-route-attempts"] == "1" and dead_requests() == n0,
      f"circuit open: azure-openai is SKIPPED (trail '{trail(raw)}'); the dead provider received no request ({n0} -> {dead_requests()})")
for _ in range(5):
    O.chat.completions.create(**MSG)
check(dead_requests() == n0, "5 more requests: still zero traffic to the dead provider")

# after the open period exactly ONE probe goes through, fails, and the circuit re-opens
time.sleep(OPEN_SECONDS + 1)
raw = O.chat.completions.with_raw_response.create(**MSG)
check(dead_requests() == n0 + 1 and trail(raw) == "azure-openai=server_error,azure-eastus2=ok", f"after {OPEN_SECONDS:.0f}s one probe reaches the dead provider ({dead_requests() - n0} request), fails, and the request still succeeds via azure-eastus2")
raw = O.chat.completions.with_raw_response.create(**MSG)
check(trail(raw).startswith("azure-openai=circuit_open") and dead_requests() == n0 + 1, "failed probe re-opens the circuit")

# a caller error from the fallback is returned, not retried further
try:
    O.chat.completions.create(model="a1-chat", messages=[{"role": "user", "content": "[[mock:400]]"}])
    check(False, "caller error should surface")
except openai.BadRequestError as e:
    check("rejected" in str(e), "a 400 caused by the prompt is returned to the caller (not retried, not hidden)")

# every provider down -> 503 all_providers_failed in the caller's own error format
OD, AD = mk(ALLDOWN)
try:
    OD.chat.completions.create(**MSG); check(False, "all down should fail")
except openai.APIStatusError as e:
    check(e.status_code == 503 and e.code == "all_providers_failed" and e.response.headers.get("retry-after") and "azure-openai=server_error,azure-eastus2=server_error" == e.response.headers["x-gateway-route-trail"],
          "all providers down: 503 all_providers_failed + Retry-After + full trail (OpenAI SDK)")
try:
    AD.messages.create(model="a1-chat", max_tokens=5, messages=[{"role": "user", "content": "x"}]); check(False, "all down should fail")
except anthropic.APIStatusError as e:
    check(e.status_code == 503 and e.body["error"]["type"] == "overloaded_error", "all providers down: Anthropic-shaped overloaded_error (Anthropic SDK)")

# every provider rate limiting -> 429 with the shortest Retry-After
OR_, AR = mk(RATELIMIT)
try:
    OR_.chat.completions.create(**MSG); check(False, "rate limit should fail")
except openai.RateLimitError as e:
    check(e.response.headers.get("retry-after") == "2", "all providers rate limiting: 429 with Retry-After from the providers")

sys.exit(1 if fails else 0)
