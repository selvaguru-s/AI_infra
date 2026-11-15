"""Cross-format end-to-end checks with BOTH official SDKs against a running gateway (+ mockllm).
   Anthropic SDK -> Claude (native passthrough) and -> GPT (translated);
   OpenAI SDK    -> GPT (passthrough)           and -> Claude (translated).
   GATEWAY_URL (default http://localhost:8080)  GATEWAY_KEY (a gw_ key)
"""
import os, sys
import anthropic, openai

host = os.environ.get("GATEWAY_URL", "http://localhost:8080")
key = os.environ["GATEWAY_KEY"]
A = anthropic.Anthropic(base_url=host, api_key=key, max_retries=0)          # SDK appends /v1/messages
O = openai.OpenAI(base_url=host + "/v1", api_key=key, max_retries=0)
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

def text_of(m):
    return "".join(b.text for b in m.content if b.type == "text")

WEATHER = [{"name": "get_weather", "description": "Weather for a city",
            "input_schema": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}]
OWEATHER = [{"type": "function", "function": {"name": "get_weather", "description": "Weather for a city",
             "parameters": WEATHER[0]["input_schema"]}}]
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
IMG = {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": PNG}}

for model, route in [("claude-haiku-5-5", "anthropic (native passthrough)"), ("gpt-5-mini", "openai (translated)")]:
    tag = f"Anthropic SDK -> {model} [{route}]"
    raw = A.messages.with_raw_response.create(model=model, max_tokens=100, messages=[{"role": "user", "content": "hello"}])
    m = raw.parse()
    check(m.type == "message" and m.role == "assistant" and text_of(m) == "Mock reply to: hello" and m.stop_reason == "end_turn", f"{tag}: basic message")
    check(m.usage.input_tokens > 0 and m.usage.output_tokens > 0, f"{tag}: usage mapped")
    check(raw.headers["x-model-used"] == model and raw.headers["x-request-id"].startswith("req_"), f"{tag}: gateway headers")

    m = A.messages.create(model=model, max_tokens=100, system="Be brief", messages=[{"role": "user", "content": "hi"}])
    check("(system: Be brief)" in text_of(m), f"{tag}: system prompt reaches the model")

    m = A.messages.create(model=model, max_tokens=100, tools=WEATHER, messages=[{"role": "user", "content": "[[mock:tool=get_weather]] weather in Paris?"}])
    tu = [b for b in m.content if b.type == "tool_use"]
    check(m.stop_reason == "tool_use" and len(tu) == 1 and tu[0].name == "get_weather" and tu[0].input == {"city": "Paris"}, f"{tag}: tool_use block with parsed input")
    m2 = A.messages.create(model=model, max_tokens=100, tools=WEATHER, messages=[
        {"role": "user", "content": "weather in Paris?"},
        {"role": "assistant", "content": [{"type": "tool_use", "id": tu[0].id, "name": "get_weather", "input": {"city": "Paris"}}]},
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": tu[0].id, "content": "18C and sunny"}]}])
    check("18C and sunny" in text_of(m2), f"{tag}: tool_result round trip")

    m = A.messages.create(model=model, max_tokens=100, messages=[{"role": "user", "content": [{"type": "text", "text": "what is this?"}, IMG]}])
    check("[saw image]" in text_of(m), f"{tag}: base64 image block")

# fidelity: features that only exist natively must survive the Anthropic -> Anthropic path
m = A.messages.create(model="claude-haiku-5-5", max_tokens=100,
                      system=[{"type": "text", "text": "long cached prompt", "cache_control": {"type": "ephemeral"}}],
                      messages=[{"role": "user", "content": "hi"}])
check(m.usage.cache_read_input_tokens == 5, "native path keeps cache_control (prompt caching works end to end)")
m = A.messages.create(model="claude-haiku-5-5", max_tokens=2000, extra_body={"thinking": {"type": "enabled", "budget_tokens": 1024}}, messages=[{"role": "user", "content": "hi"}])
check("[thinking]" in text_of(m), "native path keeps the thinking parameter")
m = A.messages.create(model="claude-sonnet-5.5", max_tokens=50, messages=[{"role": "user", "content": "hi"}])
check(text_of(m).startswith("Mock reply"), "dotted alias claude-sonnet-5.5 resolves")

# OpenAI SDK -> Claude (translated to Messages and back)
tag = "OpenAI SDK -> claude-haiku-5-5 [translated]"
r = O.chat.completions.create(model="claude-haiku-5-5", messages=[{"role": "system", "content": "Be terse"}, {"role": "user", "content": "hello"}])
check(r.choices[0].message.content.startswith("Mock reply to: hello") and "(system: Be terse)" in r.choices[0].message.content and r.choices[0].finish_reason == "stop", f"{tag}: reply + system prompt")
check(r.usage.prompt_tokens > 0 and r.usage.completion_tokens > 0 and r.object == "chat.completion", f"{tag}: usage and OpenAI response shape")
r = O.chat.completions.create(model="claude-haiku-5-5", tools=OWEATHER, messages=[{"role": "user", "content": "[[mock:tool=get_weather]] weather?"}])
c = r.choices[0]
check(c.finish_reason == "tool_calls" and c.message.tool_calls[0].function.name == "get_weather" and c.message.tool_calls[0].function.arguments == '{"city":"Paris"}', f"{tag}: tool_calls")
r2 = O.chat.completions.create(model="claude-haiku-5-5", tools=OWEATHER, messages=[
    {"role": "user", "content": "weather?"}, {"role": "assistant", "content": None, "tool_calls": [c.message.tool_calls[0].model_dump()]},
    {"role": "tool", "tool_call_id": c.message.tool_calls[0].id, "content": "21C cloudy"}])
check("21C cloudy" in r2.choices[0].message.content, f"{tag}: role=tool result round trip")
r = O.chat.completions.create(model="claude-haiku-5-5", messages=[{"role": "user", "content": [
    {"type": "text", "text": "see"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64," + PNG}}]}])
check("[saw image]" in r.choices[0].message.content, f"{tag}: image_url data URL becomes an Anthropic image block")
r = O.chat.completions.create(model="claude-haiku-5-5", temperature=1.7, messages=[{"role": "user", "content": "[[mock:info]] x"}])
check("max_tokens=8192" in r.choices[0].message.content and "temp=1" in r.choices[0].message.content, f"{tag}: missing max_tokens defaults to 8192, temperature clamped to 1")
r = O.chat.completions.create(model="claude-haiku-5-5", max_tokens=77, messages=[{"role": "user", "content": "[[mock:info]] x"}])
check("max_tokens=77" in r.choices[0].message.content, f"{tag}: explicit max_tokens kept")
try:
    O.chat.completions.create(model="claude-haiku-5-5", n=2, messages=[{"role": "user", "content": "x"}])
    check(False, f"{tag}: n=2 should be rejected")
except openai.BadRequestError:
    check(True, f"{tag}: n=2 -> 400 (cannot be expressed for Claude)")

# errors in the caller's own format
for label, fn, exc in [
    ("bad key", lambda: anthropic.Anthropic(base_url=host, api_key="gw_live_" + "f" * 48, max_retries=0).messages.create(model="claude-haiku-5-5", max_tokens=5, messages=[{"role": "user", "content": "x"}]), anthropic.AuthenticationError),
    ("unknown model", lambda: A.messages.create(model="nope", max_tokens=5, messages=[{"role": "user", "content": "x"}]), anthropic.NotFoundError),
    ("provider 400", lambda: A.messages.create(model="claude-haiku-5-5", max_tokens=5, messages=[{"role": "user", "content": "[[mock:400]]"}]), anthropic.BadRequestError),
    ("provider 429", lambda: A.messages.create(model="claude-haiku-5-5", max_tokens=5, messages=[{"role": "user", "content": "[[mock:429]]"}]), anthropic.RateLimitError),
    ("translated provider 429", lambda: A.messages.create(model="gpt-5-mini", max_tokens=5, messages=[{"role": "user", "content": "[[mock:429]]"}]), anthropic.RateLimitError),
    ("provider 529 overloaded", lambda: A.messages.create(model="claude-haiku-5-5", max_tokens=5, messages=[{"role": "user", "content": "[[mock:529]]"}]), anthropic.InternalServerError),
    ("untranslatable block for gpt", lambda: A.messages.create(model="gpt-5-mini", max_tokens=5, messages=[{"role": "user", "content": [{"type": "document", "source": {"type": "base64", "media_type": "application/pdf", "data": "AAAA"}}]}]), anthropic.BadRequestError),
]:
    try:
        fn(); check(False, f"Anthropic SDK error mapping: {label}")
    except exc as e:
        check(True, f"Anthropic SDK error mapping: {label} -> {type(e).__name__} [{e.status_code}]")

sys.exit(1 if fails else 0)
