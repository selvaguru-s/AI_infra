"""Azure OpenAI through the gateway (run against a gateway that has ONLY Azure credentials, so every
   OpenAI model routes to azure-openai). Official OpenAI + Anthropic SDKs; mockllm behaves like Azure."""
import os, sys, time, json, urllib.request
import anthropic, openai

host = os.environ.get("GATEWAY_URL", "http://localhost:8081")
key = os.environ["GATEWAY_KEY"]
MOCK = os.environ.get("MOCK_URL", "http://127.0.0.1:9001")
mode = os.environ.get("AZURE_MODE", "v1")
O = openai.OpenAI(base_url=host + "/v1", api_key=key, max_retries=0)
A = anthropic.Anthropic(base_url=host, api_key=key, max_retries=0)
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + f"[azure {mode}] " + msg)
    fails += 0 if ok else 1

def cancelled():
    return json.load(urllib.request.urlopen(MOCK + "/_stats"))["streams_cancelled"]

OW = [{"type": "function", "function": {"name": "get_weather", "parameters": {"type": "object", "properties": {"city": {"type": "string"}}}}}]
WORDS10 = " ".join(f"w{i}" for i in range(1, 11))

for model in ["gpt-5-mini", "gpt-5"]:
    raw = O.chat.completions.with_raw_response.create(model=model, max_tokens=50, messages=[{"role": "system", "content": "Be terse"}, {"role": "user", "content": "hello"}])
    r = raw.parse()
    check(raw.headers["x-gateway-provider"] == "azure-openai" and "(system: Be terse)" in r.choices[0].message.content, f"{model}: routed to azure-openai, reply + system prompt")
    check(r.usage.prompt_tokens > 0 and r.usage.completion_tokens > 0, f"{model}: usage mapped")

r = O.chat.completions.create(model="gpt-5-mini", tools=OW, messages=[{"role": "user", "content": "[[mock:tool=get_weather]] weather?"}])
check(r.choices[0].finish_reason == "tool_calls" and json.loads(r.choices[0].message.tool_calls[0].function.arguments) == {"city": "Paris"}, "tool_calls")

t0, arrivals, text, chunks = time.time(), [], "", []
for ch in O.chat.completions.create(model="gpt-5-mini", stream=True, stream_options={"include_usage": True},
                                   messages=[{"role": "user", "content": "[[mock:words=10]] [[mock:delay=100ms]] go"}]):
    chunks.append(ch)
    if ch.choices and ch.choices[0].delta.content:
        arrivals.append(time.time() - t0); text += ch.choices[0].delta.content
check(text == WORDS10 and arrivals[-1] - arrivals[0] > 0.6, f"streamed incrementally despite Azure's empty leading chunk ({arrivals[0]:.2f}s .. {arrivals[-1]:.2f}s)")
check(chunks[-1].usage is not None and chunks[-1].usage.completion_tokens > 0, "final usage chunk")

with A.messages.stream(model="gpt-5-mini", max_tokens=100, messages=[{"role": "user", "content": "[[mock:words=10]] [[mock:delay=50ms]] go"}]) as s:
    txt = "".join(s.text_stream)
    final = s.get_final_message()
check(txt == WORDS10 and final.stop_reason == "end_turn", "Anthropic SDK streaming through Azure (translated events)")

before = cancelled()
st = O.chat.completions.create(model="gpt-5-mini", stream=True, messages=[{"role": "user", "content": "[[mock:words=200]] [[mock:delay=50ms]] long"}])
n = 0
for _ in st:
    n += 1
    if n == 3: break
st.close()
end = time.time() + 3
while time.time() < end and cancelled() == before: time.sleep(0.05)
check(cancelled() == before + 1, "client disconnect cancels the Azure stream")

try:
    O.chat.completions.create(model="gpt-5-mini", messages=[{"role": "user", "content": "[[mock:filter]]"}])
    check(False, "content filter should be a 400")
except openai.BadRequestError as e:
    check(e.code == "content_filter" and "blocked by the AI provider's content filter" in str(e) and "hate (medium)" in str(e), "Azure content filter -> 400 content_filter (the caller's prompt), a clear message naming the category (G1)")
for directive, exc, label in [("[[mock:429]]", openai.RateLimitError, "429 -> RateLimit"), ("[[mock:500]]", openai.APIStatusError, "500 -> 502")]:
    try:
        O.chat.completions.create(model="gpt-5-mini", messages=[{"role": "user", "content": directive}]); check(False, label)
    except exc as e:
        check(e.status_code == (502 if "500" in directive else 429), f"{label} [{e.status_code}]")

sys.exit(1 if fails else 0)
