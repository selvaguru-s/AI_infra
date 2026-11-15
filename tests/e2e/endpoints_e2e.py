"""Module 1.12 endpoints through the gateway with BOTH official SDKs:
   GET /v1/models(+retrieve), POST /v1/embeddings, POST /v1/messages/count_tokens, POST /v1/responses."""
import os, sys, time, json, urllib.request
import anthropic, openai

host = os.environ.get("GATEWAY_URL", "http://localhost:8080")
key = os.environ["GATEWAY_KEY"]
MOCK = os.environ.get("MOCK_URL", "http://127.0.0.1:9001")
O = openai.OpenAI(base_url=host + "/v1", api_key=key, max_retries=0)
A = anthropic.Anthropic(base_url=host, api_key=key, max_retries=0)
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

def cancelled():
    return json.load(urllib.request.urlopen(MOCK + "/_stats"))["streams_cancelled"]

# ---------- models ----------
ids = [m.id for m in O.models.list()]
check({"gpt-5", "gpt-5-mini", "claude-sonnet-5-5", "gemini-2.5-pro", "deepseek-chat", "text-embedding-3-small"} <= set(ids) and ids == sorted(ids), f"OpenAI SDK models.list: {len(ids)} models, sorted")
m = O.models.retrieve("claude-sonnet-5.5")
check(m.id == "claude-sonnet-5-5" and m.object == "model", "OpenAI SDK models.retrieve resolves the dotted alias to the canonical id")
try:
    O.models.retrieve("does-not-exist"); check(False, "unknown model should 404")
except openai.NotFoundError:
    check(True, "OpenAI SDK models.retrieve unknown -> NotFoundError")
page = A.models.list(limit=3)
check(len(page.data) == 3 and page.has_more and page.data[0].type == "model" and page.data[0].display_name, f"Anthropic SDK models.list: page of 3, has_more, display_name ({page.data[0].id})")
allm = list(A.models.list(limit=4))
check(len(allm) == len(ids) and [x.id for x in allm] == ids, "Anthropic SDK auto-pagination walks the whole catalog in the same order")
check(A.models.retrieve("gpt-5-mini").id == "gpt-5-mini", "Anthropic SDK models.retrieve")
raw = urllib.request.urlopen(urllib.request.Request(host + "/v1/models", headers={"Authorization": "Bearer " + key})).read().decode()
check("price" not in raw and "provider" not in raw.lower().replace("owned_by", ""), "model list never exposes prices or provider routes")

# ---------- embeddings ----------
r = O.embeddings.create(model="text-embedding-3-small", input=["hello world", "second input here"], dimensions=16)
check(len(r.data) == 2 and len(r.data[0].embedding) == 16 and r.data[0].index == 0 and r.usage.prompt_tokens > 0, "OpenAI SDK embeddings (SDK asks for base64 and decodes): 2 vectors x 16 dims + usage")
r1 = O.embeddings.create(model="text-embedding-3-small", input="same", encoding_format="float")
r2 = O.embeddings.create(model="text-embedding-3-small", input="same", encoding_format="float")
check(r1.data[0].embedding == r2.data[0].embedding and len(r1.data[0].embedding) == 8, "float encoding passes through unchanged")
for label, kw, exc in [("chat model", dict(model="gpt-5-mini", input="x"), openai.BadRequestError), ("unknown model", dict(model="nope", input="x"), openai.NotFoundError), ("empty input", dict(model="text-embedding-3-small", input=""), openai.BadRequestError)]:
    try:
        O.embeddings.create(**kw); check(False, f"embeddings {label} should fail")
    except exc as e:
        check(True, f"embeddings: {label} -> {type(e).__name__}")

# ---------- count_tokens ----------
raw = A.messages.with_raw_response.count_tokens(model="claude-haiku-5-5", system="Be brief", messages=[{"role": "user", "content": "hello world, how are you?"}])
check(raw.parse().input_tokens > 0 and raw.headers["x-gateway-token-count"] == "exact", "Anthropic SDK count_tokens on a Claude model: exact (native count, no max_tokens sent)")
raw = A.messages.with_raw_response.count_tokens(model="gpt-5-mini", messages=[{"role": "user", "content": "hello world, how are you? " * 20}])
check(raw.parse().input_tokens > 50 and raw.headers["x-gateway-token-count"] == "estimated", "count_tokens on a non-Claude model: estimate, flagged in x-gateway-token-count")
try:
    A.messages.count_tokens(model="nope", messages=[{"role": "user", "content": "x"}]); check(False, "unknown model")
except anthropic.NotFoundError:
    check(True, "count_tokens unknown model -> NotFoundError (Anthropic error shape)")

# ---------- Responses API ----------
WORDS10 = " ".join(f"w{i}" for i in range(1, 11))
FN = [{"type": "function", "name": "get_weather", "description": "w", "parameters": {"type": "object", "properties": {"city": {"type": "string"}}}}]
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

for model, route in [("gpt-5-mini", "native OpenAI Responses"), ("claude-haiku-5-5", "translated via Anthropic"), ("gemini-2.5-flash", "translated via Gemini"), ("deepseek-chat", "translated via DeepSeek")]:
    tag = f"Responses {model} [{route}]"
    r = O.responses.create(model=model, input="hello", instructions="Be brief")
    check(r.status == "completed" and r.output_text.startswith("Mock reply to: hello") and "(system: Be brief)" in r.output_text, f"{tag}: create + output_text + instructions")
    check(r.usage.input_tokens > 0 and r.usage.output_tokens > 0 and r.object == "response" and r.id.startswith("resp_"), f"{tag}: Response object + usage")

    r = O.responses.create(model=model, tools=FN, input="[[mock:tool=get_weather]] weather in Paris?")
    calls = [o for o in r.output if o.type == "function_call"]
    check(len(calls) == 1 and calls[0].name == "get_weather" and json.loads(calls[0].arguments) == {"city": "Paris"}, f"{tag}: function_call output item")
    r2 = O.responses.create(model=model, tools=FN, input=[
        {"role": "user", "content": "weather in Paris?"},
        {"type": "function_call", "call_id": calls[0].call_id, "name": "get_weather", "arguments": calls[0].arguments},
        {"type": "function_call_output", "call_id": calls[0].call_id, "output": "18C sunny"}])
    check("18C sunny" in r2.output_text, f"{tag}: function_call_output round trip")

    img_input = [{"role": "user", "content": [{"type": "input_text", "text": "what?"}, {"type": "input_image", "image_url": "data:image/png;base64," + PNG}]}]
    if model == "deepseek-chat":   # text-only in the catalog: the capability check must refuse before any provider call
        try:
            O.responses.create(model=model, input=img_input); check(False, f"{tag}: image to a text-only model")
        except openai.BadRequestError as e:
            check(e.code == "unsupported_feature", f"{tag}: input_image refused for a text-only model (capability check)")
    else:
        check("[saw image]" in O.responses.create(model=model, input=img_input).output_text, f"{tag}: input_image")

    t0, arrivals, text = time.time(), [], ""
    final = None
    for ev in O.responses.create(model=model, input="[[mock:words=10]] [[mock:delay=100ms]] go", stream=True):
        if ev.type == "response.output_text.delta":
            arrivals.append(time.time() - t0); text += ev.delta
        if ev.type == "response.completed":
            final = ev.response
    check(text == WORDS10 and len(arrivals) == 10 and arrivals[-1] - arrivals[0] > 0.6 and final is not None and final.output_text == WORDS10, f"{tag}: streamed incrementally ({arrivals[0]:.2f}s .. {arrivals[-1]:.2f}s), response.completed carries the full response")
    check(final.usage.output_tokens > 0, f"{tag}: usage in response.completed")

    with O.responses.stream(model=model, input="[[mock:tool=get_weather]] weather?", tools=FN) as s:
        for _ in s: pass
        fr = s.get_final_response()
    fc = [o for o in fr.output if o.type == "function_call"]
    check(len(fc) == 1 and json.loads(fc[0].arguments) == {"city": "Paris"}, f"{tag}: SDK stream helper assembles the streamed function call")

    before = cancelled()
    st = O.responses.create(model=model, input="[[mock:words=200]] [[mock:delay=50ms]] long", stream=True)
    n = 0
    for _ in st:
        n += 1
        if n == 6: break
    st.close()
    end = time.time() + 3
    while time.time() < end and cancelled() == before: time.sleep(0.05)
    check(cancelled() == before + 1, f"{tag}: client disconnect cancels the upstream stream")

    # Responses streams report failures as EVENTS (the SDK yields them rather than raising): `error`, then `response.failed`
    types, deltas = [], 0
    for ev in O.responses.create(model=model, input="[[mock:words=20]] [[mock:streamerr=3]]", stream=True):
        types.append(ev.type); deltas += ev.type == "response.output_text.delta"
    # (the SDK exposes the flat `error` event with type None; what matters: failure is signalled, never completed)
    check(deltas >= 3 and types[-1] == "response.failed" and types[-2] in (None, "error") and "response.completed" not in types, f"{tag}: mid-stream failure ends with an `error` event + `response.failed` (never response.completed)")
    types = []
    try:
        for ev in O.responses.create(model=model, input="[[mock:words=20]] [[mock:drop=3]]", stream=True): types.append(ev.type)
    except Exception:
        pass
    check("response.completed" not in types and (types[-1:] == ["response.failed"] or len(types) < 20), f"{tag}: dropped upstream connection never looks like a completed response")
    try:
        O.responses.create(model=model, input="[[mock:429]]", stream=True); check(False, f"{tag}: 429 before the first event")
    except openai.RateLimitError:
        check(True, f"{tag}: 429 before the first event -> normal RateLimitError")

# native passthrough proof: store is forced off (mock echoes it)
r = O.responses.create(model="gpt-5-mini", input="[[mock:info]] x")
check("[store=false]" in r.output_text, "native OpenAI path: store is forced to false even when the caller omits it")

# stateful / unsafe features are refused for EVERY route
for label, kw in [("previous_response_id (would let tenants read each other's stored responses)", dict(previous_response_id="resp_someone_elses")),
                  ("store=True", dict(store=True)), ("conversation", dict(extra_body={"conversation": "conv_1"})),
                  ("hosted tool (web_search)", dict(tools=[{"type": "web_search_preview"}]))]:
    for model in ("gpt-5-mini", "claude-haiku-5-5"):
        try:
            O.responses.create(model=model, input="x", **kw); check(False, f"{model}: {label} should be rejected")
        except openai.BadRequestError as e:
            ok = True
    check(ok, f"rejected with 400 on native and translated routes: {label}")

sys.exit(1 if fails else 0)
