"""Cross-format end-to-end checks with BOTH official SDKs against a running gateway (+ mockllm).
   Anthropic SDK -> Azure models (translated by the gateway); OpenAI SDK -> Azure models (passthrough).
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

for model, route in [("gpt-4.1-mini", "azure (translated)"), ("gpt-5-mini", "azure (translated)")]:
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

m = A.messages.create(model="gpt-4.1-latest", max_tokens=50, messages=[{"role": "user", "content": "hi"}])
check(text_of(m).startswith("Mock reply"), "alias gpt-4.1-latest resolves to gpt-4.1")

# OpenAI SDK -> Azure chat (passthrough)
tag = "OpenAI SDK -> gpt-4.1-mini [translated]"
r = O.chat.completions.create(model="gpt-4.1-mini", messages=[{"role": "system", "content": "Be terse"}, {"role": "user", "content": "hello"}])
check(r.choices[0].message.content.startswith("Mock reply to: hello") and "(system: Be terse)" in r.choices[0].message.content and r.choices[0].finish_reason == "stop", f"{tag}: reply + system prompt")
check(r.usage.prompt_tokens > 0 and r.usage.completion_tokens > 0 and r.object == "chat.completion", f"{tag}: usage and OpenAI response shape")
r = O.chat.completions.create(model="gpt-4.1-mini", tools=OWEATHER, messages=[{"role": "user", "content": "[[mock:tool=get_weather]] weather?"}])
c = r.choices[0]
check(c.finish_reason == "tool_calls" and c.message.tool_calls[0].function.name == "get_weather" and c.message.tool_calls[0].function.arguments == '{"city":"Paris"}', f"{tag}: tool_calls")
r2 = O.chat.completions.create(model="gpt-4.1-mini", tools=OWEATHER, messages=[
    {"role": "user", "content": "weather?"}, {"role": "assistant", "content": None, "tool_calls": [c.message.tool_calls[0].model_dump()]},
    {"role": "tool", "tool_call_id": c.message.tool_calls[0].id, "content": "21C cloudy"}])
check("21C cloudy" in r2.choices[0].message.content, f"{tag}: role=tool result round trip")
r = O.chat.completions.create(model="gpt-4.1-mini", messages=[{"role": "user", "content": [
    {"type": "text", "text": "see"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64," + PNG}}]}])
check("[saw image]" in r.choices[0].message.content, f"{tag}: image_url data URL reaches the model")
# errors in the caller's own format
for label, fn, exc in [
    ("bad key", lambda: anthropic.Anthropic(base_url=host, api_key="gw_live_" + "f" * 48, max_retries=0).messages.create(model="gpt-4.1-mini", max_tokens=5, messages=[{"role": "user", "content": "x"}]), anthropic.AuthenticationError),
    ("unknown model", lambda: A.messages.create(model="nope", max_tokens=5, messages=[{"role": "user", "content": "x"}]), anthropic.NotFoundError),
    ("provider 400", lambda: A.messages.create(model="gpt-4.1-mini", max_tokens=5, messages=[{"role": "user", "content": "[[mock:400]]"}]), anthropic.BadRequestError),
    ("provider 429", lambda: A.messages.create(model="gpt-4.1-mini", max_tokens=5, messages=[{"role": "user", "content": "[[mock:429]]"}]), anthropic.RateLimitError),
    ("translated provider 429", lambda: A.messages.create(model="gpt-5-mini", max_tokens=5, messages=[{"role": "user", "content": "[[mock:429]]"}]), anthropic.RateLimitError),
    ("untranslatable block for gpt", lambda: A.messages.create(model="gpt-5-mini", max_tokens=5, messages=[{"role": "user", "content": [{"type": "document", "source": {"type": "base64", "media_type": "application/pdf", "data": "AAAA"}}]}]), anthropic.BadRequestError),
] :
    try:
        fn(); check(False, f"Anthropic SDK error mapping: {label}")
    except exc as e:
        check(True, f"Anthropic SDK error mapping: {label} -> {type(e).__name__} [{e.status_code}]")

sys.exit(1 if fails else 0)
