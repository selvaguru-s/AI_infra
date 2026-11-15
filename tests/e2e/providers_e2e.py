"""Google Gemini and DeepSeek through the gateway with BOTH official SDKs (gateway + mockllm running)."""
import os, sys, time, json, urllib.request
import anthropic, openai

host = os.environ.get("GATEWAY_URL", "http://localhost:8080")
key = os.environ["GATEWAY_KEY"]
MOCK = os.environ.get("MOCK_URL", "http://127.0.0.1:9001")
A = anthropic.Anthropic(base_url=host, api_key=key, max_retries=0)
O = openai.OpenAI(base_url=host + "/v1", api_key=key, max_retries=0)
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

def cancelled():
    return json.load(urllib.request.urlopen(MOCK + "/_stats"))["streams_cancelled"]

OW = [{"type": "function", "function": {"name": "get_weather", "description": "w",
       "parameters": {"$schema": "http://json-schema.org/draft-07/schema#", "type": "object", "additionalProperties": False,
                      "properties": {"city": {"type": "string"}}, "required": ["city"]}}}]
AW = [{"name": "get_weather", "description": "w", "input_schema": {"type": "object", "properties": {"city": {"type": "string"}}}}]
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
WORDS10 = " ".join(f"w{i}" for i in range(1, 11))

for model, provider in [("gemini-2.5-pro", "google"), ("gemini-2.5-flash", "google"), ("deepseek-chat", "deepseek")]:
    tag = f"OpenAI SDK -> {model}"
    raw = O.chat.completions.with_raw_response.create(model=model, messages=[{"role": "system", "content": "Be terse"}, {"role": "user", "content": "hello"}])
    r = raw.parse()
    check(r.choices[0].message.content.startswith("Mock reply to: hello") and "(system: Be terse)" in r.choices[0].message.content and r.choices[0].finish_reason == "stop", f"{tag}: reply + system prompt")
    check(raw.headers["x-gateway-provider"] == provider and r.usage.prompt_tokens > 0 and r.usage.completion_tokens > 0, f"{tag}: routed to {provider}, usage mapped")

    r = O.chat.completions.create(model=model, messages=[{"role": "user", "content": "[[mock:cached=6]] hello again"}])
    cached = getattr(r.usage.prompt_tokens_details, "cached_tokens", None) if r.usage.prompt_tokens_details else None
    check(cached == 6, f"{tag}: cached prompt tokens reported ({cached})" if provider == "google" else f"{tag}: DeepSeek prompt_cache_hit_tokens -> cached_tokens ({cached})")

    r = O.chat.completions.create(model=model, tools=OW, messages=[{"role": "user", "content": "[[mock:tool=get_weather]] weather?"}])
    c = r.choices[0]
    check(c.finish_reason == "tool_calls" and c.message.tool_calls[0].function.name == "get_weather" and json.loads(c.message.tool_calls[0].function.arguments) == {"city": "Paris"}, f"{tag}: tool_calls (JSON-Schema extras accepted)")
    r2 = O.chat.completions.create(model=model, tools=OW, messages=[
        {"role": "user", "content": "weather?"}, {"role": "assistant", "content": None, "tool_calls": [c.message.tool_calls[0].model_dump()]},
        {"role": "tool", "tool_call_id": c.message.tool_calls[0].id, "content": "21C cloudy"}])
    check("21C cloudy" in r2.choices[0].message.content, f"{tag}: role=tool round trip")

    t0, arrivals, text = time.time(), [], ""
    chunks = []
    for ch in O.chat.completions.create(model=model, stream=True, stream_options={"include_usage": True},
                                       messages=[{"role": "user", "content": "[[mock:words=10]] [[mock:delay=100ms]] go"}]):
        chunks.append(ch)
        if ch.choices and ch.choices[0].delta.content:
            arrivals.append(time.time() - t0); text += ch.choices[0].delta.content
    check(text == WORDS10 and len(arrivals) == 10 and arrivals[-1] - arrivals[0] > 0.6, f"{tag}: streamed incrementally ({arrivals[0]:.2f}s .. {arrivals[-1]:.2f}s)")
    check(chunks[-1].usage is not None and not chunks[-1].choices and chunks[-1].usage.completion_tokens > 0 and any(c.choices and c.choices[0].finish_reason == "stop" for c in chunks), f"{tag}: finish_reason + final usage chunk")

    before = cancelled()
    st = O.chat.completions.create(model=model, stream=True, messages=[{"role": "user", "content": "[[mock:words=200]] [[mock:delay=50ms]] long"}])
    n = 0
    for _ in st:
        n += 1
        if n == 3: break
    st.close()
    end = time.time() + 3
    while time.time() < end and cancelled() == before: time.sleep(0.05)
    check(cancelled() == before + 1, f"{tag}: client disconnect cancels the upstream stream")

    for label, directive in [("mid-stream error", "[[mock:words=20]] [[mock:streamerr=3]]"), ("connection drop", "[[mock:words=20]] [[mock:drop=3]]")]:
        try:
            for _ in O.chat.completions.create(model=model, stream=True, messages=[{"role": "user", "content": directive}]): pass
            check(False, f"{tag}: {label} should raise")
        except openai.APIError:
            check(True, f"{tag}: {label} -> SDK raises")

    # Anthropic-format callers get any model too (translated, streaming included)
    t = f"Anthropic SDK -> {model}"
    m = A.messages.create(model=model, max_tokens=100, system="Be brief", messages=[{"role": "user", "content": "hi"}])
    check(m.content[0].text.startswith("Mock reply to: hi") and "(system: Be brief)" in m.content[0].text and m.stop_reason == "end_turn" and m.usage.output_tokens > 0, f"{t}: translated message")
    m = A.messages.create(model=model, max_tokens=100, tools=AW, messages=[{"role": "user", "content": "[[mock:tool=get_weather]] weather?"}])
    tu = [b for b in m.content if b.type == "tool_use"]
    check(m.stop_reason == "tool_use" and tu and tu[0].input == {"city": "Paris"}, f"{t}: tool_use block")
    with A.messages.stream(model=model, max_tokens=100, messages=[{"role": "user", "content": "[[mock:words=10]] [[mock:delay=50ms]] go"}]) as s:
        txt = "".join(s.text_stream)
        final = s.get_final_message()
    check(txt == WORDS10 and final.stop_reason == "end_turn" and final.usage.output_tokens > 0, f"{t}: streamed Anthropic events assembled")

# Gemini specifics
r = O.chat.completions.create(model="gemini-2.5-pro", messages=[{"role": "user", "content": [
    {"type": "text", "text": "see"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64," + PNG}}]}])
check("[saw image]" in r.choices[0].message.content, "Gemini: base64 image becomes inlineData")
try:
    O.chat.completions.create(model="gemini-2.5-pro", messages=[{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "https://example.com/a.png"}}]}])
    check(False, "Gemini: http image URL should be rejected")
except openai.BadRequestError as e:
    check("base64" in str(e), "Gemini: http(s) image URLs rejected with an explanation (Gemini needs base64)")
try:
    O.chat.completions.create(model="gemini-2.5-pro", n=2, messages=[{"role": "user", "content": "x"}])
    check(False, "n=2 should be rejected")
except openai.BadRequestError:
    check(True, "Gemini: n=2 -> 400")
try:
    O.chat.completions.create(model="deepseek-chat", messages=[{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64," + PNG}}]}])
    check(False, "DeepSeek vision should be rejected by capability check")
except openai.BadRequestError as e:
    check(e.code == "unsupported_feature", "DeepSeek: text-only model rejects images via the catalog")

# provider failures keep their class through both SDKs
for model in ["gemini-2.5-pro", "deepseek-chat"]:
    for directive, exc, label in [("[[mock:400]]", openai.BadRequestError, "400 -> BadRequest"), ("[[mock:429]]", openai.RateLimitError, "429 -> RateLimit"), ("[[mock:500]]", openai.APIStatusError, "500 -> 502")]:
        try:
            O.chat.completions.create(model=model, messages=[{"role": "user", "content": directive}]); check(False, f"{model} {label}")
        except exc as e:
            check(not isinstance(e, openai.AuthenticationError) and (e.status_code == 502 if directive == "[[mock:500]]" else True), f"{model}: {label} [{e.status_code}]")
try:
    O.chat.completions.create(model="gemini-2.5-pro", messages=[{"role": "user", "content": "[[mock:401]]"}])
    check(False, "Gemini bad provider key")
except openai.APIStatusError as e:
    check(e.status_code == 502 and "authenticate" in str(e), "Gemini 'API key not valid' (HTTP 400 upstream) is OUR key failing: 502, not the caller's 400/401")

sys.exit(1 if fails else 0)
