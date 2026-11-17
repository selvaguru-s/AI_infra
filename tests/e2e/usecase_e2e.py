"""Use-case labels end to end (module 3.11b): real Supabase key, gateway, mock LLM + mock embedder, log worker and ClickHouse.
Requests are labelled AFTER the response by a background classifier, and the label lands in the same request-log row. Skipped when
ClickHouse is not running. GATEWAY_URL: the normal e2e gateway."""
import os, sys, time, json, subprocess, urllib.request, urllib.error
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
LOGWORKER = os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    print("skip: ClickHouse is not running (make ch-up): use-case e2e not run")
    sys.exit(0)


def ch(sql):
    return urllib.request.urlopen(urllib.request.Request(CH + "/", sql.encode()), timeout=60).read().decode().strip()


jwt, org, proj = supa.owner_setup(project="usecase-e2e")
secret, _ = supa.new_key(jwt, org, proj, "usecase")
nonce = str(time.time_ns())[-8:]


def post(path, body, headers=None):
    req = urllib.request.Request(GW + path, json.dumps(body).encode(), {"Content-Type": "application/json", "Authorization": "Bearer " + secret, **(headers or {})})
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            r.read()
            return r.status, r.headers["x-request-id"], time.time() - t0
    except urllib.error.HTTPError as e:
        e.read()
        return e.code, e.headers["x-request-id"], time.time() - t0


def chat(user, system=None, extra=None, model="gpt-5-mini"):
    msgs = ([{"role": "system", "content": system}] if system else []) + [{"role": "user", "content": user}]
    return post("/v1/chat/completions", {"model": model, "max_tokens": 30, "messages": msgs, **(extra or {})})


def row(request_id, secs=60):
    end = time.time() + secs
    while time.time() < end:
        out = ch(f"SELECT use_case, difficulty, language, status FROM gateway.requests WHERE org_id = '{org}' AND request_id = '{request_id}' FORMAT JSONEachRow")
        if out:
            return json.loads(out.split("\n")[0])
        time.sleep(0.5)
    return None


def labelled(request_id, secs=60):
    """The row once it carries a label (the classifier needs its centroids: the first requests after a start can be unlabelled)."""
    end = time.time() + secs
    r = None
    while time.time() < end:
        r = row(request_id, 5)
        if r and r["use_case"]:
            return r
        time.sleep(0.5)
    return r


lw = subprocess.Popen([LOGWORKER], env={**os.environ, "WORKER_ID": "usecase", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    time.sleep(2)
    # ---- warm-up: wait until the classifier has its centroids (a label by embedding appears)
    ready = None
    for i in range(40):
        st, rid, _ = chat(f"Translate this paragraph into French please {nonce} {i}")
        r = labelled(rid, 8)
        if r and r["use_case"] == "translation":
            ready = True
            break
    check(ready, "the classifier is ready (centroids built from the seed set through the platform embedder)")

    # ---- labels by embedding
    cases = {
        "translation": "Translate the following sentence from English into Spanish: where is the library?",
        "code": "Write a Python function that reverses a string and add a unit test for it.",
        "summarization": "Summarize the following article in three sentences for my manager.",
        "reasoning": "Solve step by step: if 3x + 7 = 25 what is x? Explain the calculation.",
        "creative": "Write a short poem about autumn rain and a lighthouse.",
        "rewriting": "Rewrite this email to sound more professional and fix the grammar.",
    }
    for want, text in cases.items():
        st, rid, took = chat(text + f" {nonce}")
        r = labelled(rid)
        check(st == 200 and r and r["use_case"] == want and r["status"] == 200, f"'{want}' prompt is labelled {want}: {r and r['use_case']!r}")

    # ---- rules (no embedding)
    st, rid, _ = chat("What is the weather in Paris?", extra={"tools": [{"type": "function", "function": {"name": "get_weather", "parameters": {"type": "object", "properties": {}}}}]})
    r = labelled(rid)
    check(r and r["use_case"] == "tool_use", f"a request with tools is tool_use: {r and r['use_case']!r}")
    st, rid, _ = chat("Give me the name and age of Ann, 31, as JSON.", extra={"response_format": {"type": "json_object"}})
    r = labelled(rid)
    check(r and r["use_case"] == "extraction", f"JSON mode is extraction: {r and r['use_case']!r}")
    st, rid, _ = post("/v1/chat/completions", {"model": "gpt-5-mini", "max_tokens": 30, "messages": [{"role": "user", "content": [{"type": "text", "text": "What is in this picture?"}, {"type": "image_url", "image_url": {"url": "https://example.com/x.png"}}]}]})
    r = labelled(rid)
    check(st == 200 and r and r["use_case"] == "vision", f"an image makes it vision: {r and r['use_case']!r} [{st}]")

    # ---- the other two APIs
    st, rid, _ = post("/v1/messages", {"model": "claude-haiku-5-5", "max_tokens": 30, "messages": [{"role": "user", "content": f"Summarize the following meeting notes in two bullet points {nonce}"}]}, {"anthropic-version": "2023-06-01"})
    r = labelled(rid)
    check(st == 200 and r and r["use_case"] == "summarization", f"Anthropic /v1/messages requests are labelled too: {r and r['use_case']!r} [{st}]")
    st, rid, _ = post("/v1/responses", {"model": "gpt-5-mini", "max_output_tokens": 30, "input": f"Translate this message into German: good morning {nonce}"})
    r = labelled(rid)
    check(st == 200 and r and r["use_case"] == "translation", f"OpenAI /v1/responses requests are labelled too: {r and r['use_case']!r} [{st}]")

    # ---- difficulty and language come from the text
    st, rid, _ = chat("Hola, ¿cómo estás? Quisiera saber por qué el cielo es azul y cuál es la hora de cierre de la tienda")
    r = labelled(rid)
    check(r and r["language"] == "es", f"language is detected from the text: {r and r['language']!r}")
    st, rid, _ = chat("What is the capital of France?")
    easy = labelled(rid)
    hard_text = ("Prove step by step and analyze the trade-offs: compare the algorithm complexity of these designs, justify each choice and evaluate the constraints.\n1. first constraint\n2. second constraint\n3. third constraint " + "detail " * 130)
    st, rid, _ = chat(hard_text)
    hard = labelled(rid)
    check(easy and hard and 1 <= easy["difficulty"] < hard["difficulty"] <= 5, f"difficulty grows with the prompt: easy {easy and easy['difficulty']}, hard {hard and hard['difficulty']}")

    # ---- the label is cached by system prompt: the same agent's next request needs no embedding and gets the same label
    system = f"You are the Acme assistant {nonce}."
    st, rid1, _ = chat("Translate this sentence into Italian: see you tomorrow", system=system)
    r1 = labelled(rid1)
    st, rid2, _ = chat("Write a Python function that sorts a list of numbers.", system=system)
    r2 = labelled(rid2)
    st, rid3, _ = chat("Write a Python function that sorts a list of numbers.")  # no system prompt: labelled on its own
    r3 = labelled(rid3)
    check(r1 and r2 and r1["use_case"] == "translation" and r2["use_case"] == "translation", f"same system prompt, same label (cached for the agent): {r1 and r1['use_case']!r} / {r2 and r2['use_case']!r}")
    check(r3 and r3["use_case"] == "code", f"the same text without that system prompt is labelled on its own: {r3 and r3['use_case']!r}")

    # ---- failed requests carry no label, and the classifier never delays a response
    st, rid, _ = chat("Translate this please", model="no-such-model")
    r = row(rid)
    check(st == 404 and r and r["use_case"] == "" and r["difficulty"] == 0, f"a failed request is logged without a label: {r}")
    times = [chat(f"Summarize this long document about topic {i} {nonce}")[2] for i in range(10)]
    times.sort()
    check(times[len(times) // 2] < 0.5, f"median response time stays fast with the classifier on ({times[len(times) // 2] * 1000:.0f} ms)")
finally:
    lw.terminate(); lw.wait()
sys.exit(1 if fails else 0)
