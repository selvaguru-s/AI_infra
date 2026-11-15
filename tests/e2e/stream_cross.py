"""Streaming end-to-end checks across formats, with BOTH official SDKs (gateway + mockllm running):
   Anthropic SDK -> Claude (native events) / GPT (OpenAI chunks translated to Anthropic events)
   OpenAI SDK    -> GPT (passthrough)      / Claude (Anthropic events translated to OpenAI chunks)
"""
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

def wait_cancel(before):
    end = time.time() + 3
    while time.time() < end and cancelled() == before:
        time.sleep(0.05)
    return cancelled() == before + 1

WEATHER = [{"name": "get_weather", "description": "w", "input_schema": {"type": "object", "properties": {"city": {"type": "string"}}}}]
OWEATHER = [{"type": "function", "function": {"name": "get_weather", "parameters": WEATHER[0]["input_schema"]}}]
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
WORDS10 = " ".join(f"w{i}" for i in range(1, 11))

# ---------- Anthropic SDK streaming ----------
for model, route in [("claude-haiku-5-5", "native"), ("gpt-5-mini", "translated from OpenAI chunks")]:
    tag = f"Anthropic SDK stream -> {model} [{route}]"
    t0, arrivals = time.time(), []
    with A.messages.stream(model=model, max_tokens=100, messages=[{"role": "user", "content": "[[mock:words=10]] [[mock:delay=100ms]] go"}]) as s:
        text = ""
        for t in s.text_stream:
            arrivals.append(time.time() - t0); text += t
        final = s.get_final_message()
    check(text == WORDS10 and final.content[0].text == WORDS10, f"{tag}: complete text")
    check(len(arrivals) == 10 and arrivals[0] < 0.6 and arrivals[-1] - arrivals[0] > 0.6, f"{tag}: incremental ({arrivals[0]:.2f}s .. {arrivals[-1]:.2f}s)")
    check(final.stop_reason == "end_turn" and final.usage.output_tokens > 0 and final.role == "assistant", f"{tag}: final message stop_reason/usage")
    if route == "native":
        check(final.usage.input_tokens > 0, f"{tag}: input_tokens from message_start")

    types = []
    for e in A.messages.create(model=model, max_tokens=100, stream=True, messages=[{"role": "user", "content": "[[mock:words=3]] x"}]):
        types.append(e.type)
    check(types[0] == "message_start" and types[-1] == "message_stop" and "message_delta" in types and "content_block_start" in types and
          types.index("content_block_stop") < types.index("message_delta"), f"{tag}: event order {types[0]}..{types[-1]}")

    with A.messages.stream(model=model, max_tokens=100, tools=WEATHER, messages=[{"role": "user", "content": "[[mock:tool=get_weather]] weather in Paris?"}]) as s:
        for _ in s: pass
        m = s.get_final_message()
    tu = [b for b in m.content if b.type == "tool_use"]
    check(m.stop_reason == "tool_use" and len(tu) == 1 and tu[0].name == "get_weather" and tu[0].input == {"city": "Paris"}, f"{tag}: streamed tool_use assembled from input_json_delta")

    with A.messages.stream(model=model, max_tokens=100, system="Be brief", messages=[{"role": "user", "content": [
            {"type": "text", "text": "what?"}, {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": PNG}}]}]) as s:
        for _ in s: pass
        m = s.get_final_message()
    check("(system: Be brief)" in m.content[0].text and "[saw image]" in m.content[0].text, f"{tag}: system + image in a streamed request")

    before = cancelled()
    with A.messages.stream(model=model, max_tokens=200, messages=[{"role": "user", "content": "[[mock:words=200]] [[mock:delay=50ms]] long"}]) as s:
        n = 0
        for _ in s.text_stream:
            n += 1
            if n == 3: break
    check(wait_cancel(before), f"{tag}: client disconnect cancels the upstream stream")

    try:
        with A.messages.stream(model=model, max_tokens=100, messages=[{"role": "user", "content": "[[mock:words=20]] [[mock:streamerr=3]]"}]) as s:
            for _ in s: pass
        check(False, f"{tag}: mid-stream error should raise")
    except anthropic.APIError as e:
        check(True, f"{tag}: mid-stream provider error -> SDK raises ({type(e).__name__})")
    try:
        with A.messages.stream(model=model, max_tokens=100, messages=[{"role": "user", "content": "[[mock:words=20]] [[mock:drop=3]]"}]) as s:
            for _ in s: pass
        check(False, f"{tag}: truncated stream should raise")
    except anthropic.APIError as e:
        check(True, f"{tag}: upstream connection drop is reported, never a silent truncation")
    try:
        with A.messages.stream(model=model, max_tokens=100, messages=[{"role": "user", "content": "[[mock:429]]"}]) as s:
            for _ in s: pass
        check(False, f"{tag}: 429 should raise")
    except anthropic.RateLimitError:
        check(True, f"{tag}: provider 429 before the first token -> normal RateLimitError")

# ---------- OpenAI SDK streaming to a Claude model ----------
tag = "OpenAI SDK stream -> claude-haiku-5-5 [Anthropic events translated]"
t0, arrivals, text = time.time(), [], ""
chunks = []
for c in O.chat.completions.create(model="claude-haiku-5-5", stream=True, stream_options={"include_usage": True},
                                   messages=[{"role": "user", "content": "[[mock:words=10]] [[mock:delay=100ms]] go"}]):
    chunks.append(c)
    if c.choices and c.choices[0].delta.content:
        arrivals.append(time.time() - t0); text += c.choices[0].delta.content
check(text == WORDS10, f"{tag}: complete text")
check(len(arrivals) == 10 and arrivals[0] < 0.6 and arrivals[-1] - arrivals[0] > 0.6, f"{tag}: incremental ({arrivals[0]:.2f}s .. {arrivals[-1]:.2f}s)")
check(chunks[0].choices[0].delta.role == "assistant" and chunks[-2].choices[0].finish_reason == "stop", f"{tag}: role first, finish_reason stop")
check(not chunks[-1].choices and chunks[-1].usage and chunks[-1].usage.prompt_tokens > 0 and chunks[-1].usage.completion_tokens > 0, f"{tag}: usage chunk when requested")
chunks = list(O.chat.completions.create(model="claude-haiku-5-5", stream=True, messages=[{"role": "user", "content": "[[mock:words=3]] x"}]))
check(all(c.choices for c in chunks), f"{tag}: no usage chunk when not requested")

args, name, cid, finish = "", None, None, None
for c in O.chat.completions.create(model="claude-haiku-5-5", stream=True, tools=OWEATHER, messages=[{"role": "user", "content": "[[mock:tool=get_weather]] weather?"}]):
    if not c.choices: continue
    d = c.choices[0].delta
    for tc in d.tool_calls or []:
        name = tc.function.name or name; cid = tc.id or cid; args += tc.function.arguments or ""
    finish = c.choices[0].finish_reason or finish
check(name == "get_weather" and cid and json.loads(args) == {"city": "Paris"} and finish == "tool_calls", f"{tag}: streamed tool_calls arguments assemble to valid JSON")

before = cancelled()
st = O.chat.completions.create(model="claude-haiku-5-5", stream=True, messages=[{"role": "user", "content": "[[mock:words=200]] [[mock:delay=50ms]] long"}])
n = 0
for _ in st:
    n += 1
    if n == 3: break
st.close()
check(wait_cancel(before), f"{tag}: client disconnect cancels the upstream Anthropic stream")
for label, directive in [("mid-stream provider error", "[[mock:words=20]] [[mock:streamerr=3]]"), ("upstream connection drop", "[[mock:words=20]] [[mock:drop=3]]")]:
    try:
        for _ in O.chat.completions.create(model="claude-haiku-5-5", stream=True, messages=[{"role": "user", "content": directive}]): pass
        check(False, f"{tag}: {label} should raise")
    except openai.APIError:
        check(True, f"{tag}: {label} -> SDK raises")
try:
    O.chat.completions.create(model="claude-haiku-5-5", stream=True, messages=[{"role": "user", "content": "[[mock:429]]"}])
    check(False, f"{tag}: 429 should raise")
except openai.RateLimitError:
    check(True, f"{tag}: 429 before the first token -> normal RateLimitError")

sys.exit(1 if fails else 0)
