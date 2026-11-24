"""End-to-end check with the OFFICIAL OpenAI SDK against a running gateway (+ mockllm upstream).
   GATEWAY_URL (default http://localhost:8080)  GATEWAY_KEY (a gw_ key, e.g. from scripts/dev-key.sh)
"""
import os, sys, time, json, urllib.request
import openai
from openai import OpenAI

base = os.environ.get("GATEWAY_URL", "http://localhost:8080") + "/v1"
key = os.environ["GATEWAY_KEY"]
client = OpenAI(base_url=base, api_key=key, max_retries=0)   # no SDK retries: see raw gateway behavior
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

def msg(text, model="gpt-5-mini"):
    return dict(model=model, messages=[{"role": "user", "content": text}])

# 1. plain success + headers + usage
raw = client.chat.completions.with_raw_response.create(**msg("hello gateway"))
r = raw.parse()
check(r.choices[0].message.content == "Mock reply to: hello gateway", "chat completion content comes back through the SDK")
check(r.usage.prompt_tokens > 0 and r.usage.completion_tokens > 0, "usage is present")
h = raw.headers
check(h["x-model-used"] == "gpt-5-mini" and h["x-gateway-provider"] == "azure-openai" and h["x-request-id"].startswith("req_"), "route/request-id headers present (GPT goes to Azure first since 2026-11-16)")

# 2. legacy max_tokens + extra provider params are accepted
r = client.chat.completions.create(**msg("with params"), max_tokens=20, temperature=0.2, user="u1")
check(r.choices[0].finish_reason == "stop", "max_tokens/temperature/user pass through")

# 3. dotted alias and unknown model
try:
    client.chat.completions.create(**msg("x", model="does-not-exist"))
    check(False, "unknown model should raise")
except openai.NotFoundError as e:
    check(e.code == "model_not_found", "unknown model -> NotFoundError(model_not_found)")

# 4. auth failure
try:
    OpenAI(base_url=base, api_key="gw_live_" + "f" * 48, max_retries=0).chat.completions.create(**msg("x"))
    check(False, "bad key should raise")
except openai.AuthenticationError:
    check(True, "bad key -> AuthenticationError")

# 5. provider failures through the gateway (mockllm directives). gpt-5-mini has ONE route now (azure-openai), so there is nothing to fail over to:
#    a provider 500 or a rejected provider key keeps the single-route mapping (502, never the caller's 401); caller-side errors (400) and 429 keep their own.
#    With two Azure resources a 500 fails over, fails again and ends as 503 all_providers_failed: failover_e2e.py checks that (module A1, gateway :8084).
for directive, exc, label, status in [("[[mock:400]]", openai.BadRequestError, "400 -> BadRequestError (message passed through)", 400),
                              ("[[mock:429]]", openai.RateLimitError, "429 on every route -> RateLimitError", 429),
                              ("[[mock:500]]", openai.APIStatusError, "500 on the only route -> 502 provider error", 502),
                              ("[[mock:401]]", openai.APIStatusError, "provider-key failure on the only route -> 502, never the caller's 401", 502)]:
    try:
        client.chat.completions.create(**msg(directive))
        check(False, label)
    except exc as e:
        check(e.status_code == status and not isinstance(e, openai.AuthenticationError), label + f" [{e.status_code}]")

# 6. capability checks
try:
    client.chat.completions.create(model="deepseek-v3.2", messages=[{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "http://x/y.png"}}]}])
    check(False, "vision on a text-only model should raise")
except openai.BadRequestError as e:
    check(e.code == "unsupported_feature", "image to a text-only model -> BadRequestError(unsupported_feature)")

# 7. streaming ----------------------------------------------------------------
MOCK = os.environ.get("MOCK_URL", "http://127.0.0.1:9001")
def mock_stats():
    return json.load(urllib.request.urlopen(MOCK + "/_stats"))

t0 = time.time(); arrivals = []; text = ""; empty_choice_chunks = 0
stream = client.chat.completions.create(**msg("[[mock:words=10]] [[mock:delay=100ms]] go"), stream=True)
for chunk in stream:
    if not chunk.choices:
        empty_choice_chunks += 1
        continue
    d = chunk.choices[0].delta.content
    if d:
        arrivals.append(time.time() - t0); text += d
total = time.time() - t0
check(text == " ".join(f"w{i}" for i in range(1, 11)) or text == "".join((" " if i else "") + f"w{i+1}" for i in range(10)), "streamed text is complete and ordered")
check(len(arrivals) == 10 and arrivals[0] < 0.6 and total > 0.8 and arrivals[-1] - arrivals[0] > 0.6,
      f"tokens arrive incrementally (first {arrivals[0]:.2f}s, last {arrivals[-1]:.2f}s)")
check(empty_choice_chunks == 0, "no usage-only chunk when the caller did not ask for usage")

stream = client.chat.completions.create(**msg("[[mock:words=3]]"), stream=True, stream_options={"include_usage": True})
chunks = list(stream)
check(chunks[-1].usage is not None and chunks[-1].usage.completion_tokens == 3 and not chunks[-1].choices,
      "usage chunk is delivered when stream_options.include_usage is set")

before = mock_stats()["streams_cancelled"]
stream = client.chat.completions.create(**msg("[[mock:words=200]] [[mock:delay=50ms]] long"), stream=True)
n = 0
for chunk in stream:
    n += 1
    if n == 3:
        break
stream.close()   # client walks away
deadline = time.time() + 3
while time.time() < deadline and mock_stats()["streams_cancelled"] == before:
    time.sleep(0.05)
check(mock_stats()["streams_cancelled"] == before + 1, "client disconnect cancels the upstream stream (no tokens generated for nobody)")

got = 0
try:
    for chunk in client.chat.completions.create(**msg("[[mock:words=20]] [[mock:streamerr=3]]"), stream=True):
        got += 1
    check(False, "mid-stream provider error should raise")
except openai.APIError as e:
    check(got >= 3 and "upstream" in str(getattr(e, "code", "")), f"mid-stream provider error becomes an in-stream error event after {got} chunks (code={e.code})")

got = 0
try:
    for chunk in client.chat.completions.create(**msg("[[mock:words=20]] [[mock:drop=3]]"), stream=True):
        got += 1
    check(False, "truncated stream should raise")
except openai.APIError as e:
    check(got >= 3, f"upstream connection dropped mid-stream is reported, not silently truncated ({got} chunks then error)")

try:
    client.chat.completions.create(**msg("[[mock:429]]"), stream=True)
    check(False, "429 before the stream starts should raise")
except openai.RateLimitError:
    check(True, "provider 429 before the first token is a normal HTTP 429 (not an SSE error)")

sys.exit(1 if fails else 0)
