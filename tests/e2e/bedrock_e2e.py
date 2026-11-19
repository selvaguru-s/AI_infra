"""Amazon Bedrock through the whole gateway against the mock Converse API (module 1.21c).
GATEWAY_URL: a gateway whose ONLY credential is Bedrock (BEDROCK_API_KEY + BEDROCK_BASE_URL = the mock), so every model that has a
Bedrock route must be answered by Bedrock. GATEWAY_KEY: a gateway API key. Prices are read from the real catalog (service key)."""
import os, sys, json, urllib.request, urllib.error
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8095")
KEY = os.environ["GATEWAY_KEY"]
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def post(path, body, headers=None):
    h = {"Authorization": "Bearer " + KEY, "Content-Type": "application/json", **(headers or {})}
    req = urllib.request.Request(GW + path, data=json.dumps(body).encode(), method="POST", headers=h)
    try:
        r = urllib.request.urlopen(req, timeout=30)
        return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read().decode()


def chat(model, text="hi", stream=False, **extra):
    body = {"model": model, "messages": [{"role": "user", "content": text}], "max_tokens": 64, **extra}
    if stream:
        body.update(stream=True, stream_options={"include_usage": True})
    return post("/v1/chat/completions", body)


def sse(raw):
    return [l[6:] for l in raw.split("\n") if l.startswith("data: ")]


# the catalog price of the Bedrock route (what we pay), read independently of the gateway
def bedrock_price(public_name):
    st, rows = supa.service("GET", f"/rest/v1/models?public_name=eq.{public_name}&owner_org_id=is.null&select=id")
    mid = rows[0]["id"]
    st, rs = supa.service("GET", f"/rest/v1/model_routes?model_id=eq.{mid}&provider=eq.bedrock&select=input_price,output_price")
    return float(rs[0]["input_price"]), float(rs[0]["output_price"])


# 1. plain chat: Claude has Anthropic first, but this gateway only holds Bedrock credentials
st, h, raw = chat("claude-sonnet-5-5", "hello there")
b = json.loads(raw) if st == 200 else {}
check(st == 200 and h.get("x-gateway-provider") == "bedrock", f"claude-sonnet-5-5 is answered by Bedrock [{st} {h.get('x-gateway-provider')}]")
check(b.get("choices", [{}])[0].get("message", {}).get("content", "").startswith("Mock reply to: hello there"), "the answer is OpenAI-shaped and carries the model's text")
check(b.get("model") == "claude-sonnet-5-5", f"the response names the public model, not the Bedrock id [{b.get('model')}]")
u = b.get("usage", {})
ip, op = bedrock_price("claude-sonnet-5-5")
want = (u.get("prompt_tokens", 0) * ip + u.get("completion_tokens", 0) * op) / 1e6
check(u.get("prompt_tokens", 0) > 0 and abs(float(h.get("x-gateway-cost-usd", "-1")) - want) < 1e-7, f"cost = usage x the Bedrock route price [{h.get('x-gateway-cost-usd')} vs {want:.8f}]")

# 2. streaming (the AWS event-stream, decoded and re-framed as OpenAI SSE)
st, h, raw = chat("claude-sonnet-5-5", "stream me please now", stream=True)
chunks = sse(raw)
parsed = [json.loads(c) for c in chunks if c != "[DONE]"]
text = "".join(p["choices"][0]["delta"].get("content") or "" for p in parsed if p.get("choices"))
usage = [p["usage"] for p in parsed if p.get("usage")]
check(st == 200 and h.get("x-gateway-provider") == "bedrock" and chunks[-1] == "[DONE]", f"streaming through Bedrock ends with [DONE] [{st}, {len(chunks)} events]")
check(text == "Mock reply to: stream me please now", f"the streamed pieces spell the answer [{text!r}]")
check(len(usage) == 1 and usage[0]["completion_tokens"] > 0, f"one usage chunk is delivered when asked for [{usage}]")
check(any(p["choices"][0].get("finish_reason") == "stop" for p in parsed if p.get("choices")), "the stream carries finish_reason stop")

# 3. tool calling, plain and streaming
tool = [{"type": "function", "function": {"name": "get_weather", "description": "w", "parameters": {"type": "object", "properties": {"city": {"type": "string"}}}}}]
st, h, raw = chat("claude-sonnet-5-5", "[[mock:tool=get_weather]] weather?", tools=tool)
c0 = json.loads(raw)["choices"][0]
tc = c0["message"].get("tool_calls", [{}])[0]
check(st == 200 and c0["finish_reason"] == "tool_calls" and tc.get("function", {}).get("name") == "get_weather" and json.loads(tc["function"]["arguments"]) == {"city": "Paris"} and tc.get("id"),
      f"a Bedrock toolUse becomes an OpenAI tool_call [{c0['finish_reason']}]")
st, h, raw = chat("claude-sonnet-5-5", "[[mock:tool=get_weather]] weather?", stream=True, tools=tool)
parsed = [json.loads(c) for c in sse(raw) if c != "[DONE]"]
args = "".join(t["function"].get("arguments", "") for p in parsed if p.get("choices") for t in p["choices"][0]["delta"].get("tool_calls", []))
fin = [p["choices"][0]["finish_reason"] for p in parsed if p.get("choices") and p["choices"][0].get("finish_reason")]
check(st == 200 and json.loads(args or "{}") == {"city": "Paris"} and fin == ["tool_calls"], f"streamed tool-call arguments arrive in pieces and add up [{args}, {fin}]")

# 4. Anthropic-format callers (the Anthropic SDK) are served by the same Bedrock route
st, h, raw = post("/v1/messages", {"model": "claude-sonnet-5-5", "max_tokens": 64, "messages": [{"role": "user", "content": "salut"}]}, {"x-api-key": KEY, "anthropic-version": "2023-06-01"})
m = json.loads(raw) if st == 200 else {}
check(st == 200 and m.get("type") == "message" and m["content"][0]["text"].startswith("Mock reply to: salut") and h.get("x-gateway-provider") == "bedrock", f"/v1/messages is answered by Bedrock [{st}]")
st, h, raw = post("/v1/messages", {"model": "claude-sonnet-5-5", "max_tokens": 64, "stream": True, "messages": [{"role": "user", "content": "salut"}]}, {"x-api-key": KEY, "anthropic-version": "2023-06-01"})
check(st == 200 and "event: message_start" in raw and "event: content_block_delta" in raw and "event: message_stop" in raw, "the Anthropic stream has message_start, content_block_delta and message_stop")

# 5. models only Bedrock serves (Nova, Mistral Large 2407), and a Llama whose Azure route has no credentials here
for model in ["amazon-nova-lite", "amazon-nova-pro", "amazon-nova-micro", "mistral-large-2407", "llama-3.3-70b-instruct", "llama-4-maverick"]:
    st, h, raw = chat(model)
    check(st == 200 and h.get("x-gateway-provider") == "bedrock", f"{model} works through Bedrock [{st} {h.get('x-gateway-provider')}]")

# 6. images and a system prompt reach the provider (the mock echoes what it saw)
st, h, raw = post("/v1/chat/completions", {"model": "amazon-nova-lite", "max_tokens": 32, "messages": [{"role": "system", "content": "Be brief"},
                  {"role": "user", "content": [{"type": "text", "text": "what is this?"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}]}]})
reply = json.loads(raw)["choices"][0]["message"]["content"] if st == 200 else ""
check("(system: Be brief)" in reply and "[saw image]" in reply, f"system prompt and image reach Bedrock [{reply!r}]")

# 7. provider errors: with no other route the caller gets a clear error, never a fake answer; our own rejected key is not the caller's fault
for directive, ok in [("[[mock:429]]", lambda s: s in (429, 502, 503)), ("[[mock:500]]", lambda s: s >= 500), ("[[mock:503]]", lambda s: s >= 500), ("[[mock:401]]", lambda s: s >= 500), ("[[mock:400]]", lambda s: s == 400)]:
    st, h, raw = chat("amazon-nova-lite", f"hi {directive}")
    body = json.loads(raw or "{}")
    check(ok(st) and "error" in body, f"{directive} -> a clear error status {st}")

print("\nbedrock e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
