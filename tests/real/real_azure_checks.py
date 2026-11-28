"""Five checks of the gateway against your REAL Azure deployment (gpt-6-sol). Standard library only.

Setup (about 1 minute):
    scripts/dev-up.sh                 # if the stack is not running
    scripts/dev-real.sh               # gateway :8086 now talks to your real Azure resource
    export GATEWAY_KEY=$(scripts/dev-key.sh)   # a NEW dev API key (writes rows in the dev project; never print or commit it)
    python3 tests/real/real_azure_checks.py

Cost: five short requests (one repeated). A few hundred tokens in total.
Optional: GATEWAY_URL (default http://localhost:8086), MODEL (default gpt-6-sol).
Reasoning models spend part of max_completion_tokens thinking, so the limits below are generous on purpose.
"""
import json
import os
import sys
import urllib.error
import urllib.request

URL = os.environ.get("GATEWAY_URL", "http://localhost:8086").rstrip("/")


D

KEY ="""""""""""""""""""""""""""""""""""""""""""""""""""""""""""""""""" 
MODEL = os.environ.get("MODEL", "gpt-6-sol")
results = []


def call(body, key=None, path="/v1/chat/completions", stream=False, timeout=90):
    """POST JSON. Returns (status, headers, body_text_or_lines)."""
    req = urllib.request.Request(URL + path, data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "Authorization": f"Bearer {KEY if key is None else key}"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            h = {k.lower(): v for k, v in r.headers.items()}
            if stream:
                return r.status, h, [ln.decode("utf-8", "replace").rstrip("\n") for ln in r]
            return r.status, h, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read().decode("utf-8", "replace")


def record(name, ok, detail="", skip=False):
    tag = "SKIP" if skip else ("PASS" if ok else "FAIL")
    results.append(tag)
    print(f"[{tag}] {name}" + (f"  ({detail})" if detail else ""))


def text_of(resp_json):
    try:
        return (resp_json["choices"][0]["message"]["content"] or "").strip()
    except (KeyError, IndexError, TypeError):
        return ""


def case1_basic_chat():
    st, h, body = call({"model": MODEL, "messages": [{"role": "user", "content": "Reply with exactly: PONG-42"}], "max_completion_tokens": 300})
    try:
        j = json.loads(body)
    except ValueError:
        return record("1 basic chat completion", False, f"HTTP {st}, not JSON: {body[:120]}")
    u = j.get("usage") or {}
    ok = st == 200 and "PONG-42" in text_of(j) and u.get("prompt_tokens", 0) > 0 and u.get("completion_tokens", 0) > 0
    warn = h.get("x-gateway-warning", "")
    record("1 basic chat completion (answer + token counts)", ok, f"HTTP {st}, answer={text_of(j)[:40]!r}, usage={u.get('prompt_tokens')}+{u.get('completion_tokens')}" + (f", warning={warn}" if warn else ""))


def case2_streaming():
    st, h, lines = call({"model": MODEL, "stream": True, "messages": [{"role": "user", "content": "Count from 1 to 5, separated by spaces."}], "max_completion_tokens": 400}, stream=True)
    data = [ln[6:] for ln in lines if ln.startswith("data: ")]
    chunks = []
    for d in data:
        if d.strip() == "[DONE]":
            continue
        try:
            chunks.append(json.loads(d))
        except ValueError:
            pass
    got = "".join((c.get("choices") or [{}])[0].get("delta", {}).get("content") or "" for c in chunks if c.get("choices"))
    ok = st == 200 and "text/event-stream" in h.get("content-type", "") and bool(data) and data[-1].strip() == "[DONE]" and "1" in got and "5" in got
    record("2 streaming (SSE chunks, ends with [DONE])", ok, f"HTTP {st}, {len(chunks)} chunks, text={got.strip()[:30]!r}")


def case3_refusals_are_clean():
    st1, _, b1 = call({"model": MODEL, "messages": [{"role": "user", "content": "hi"}]}, key="gw_not_a_real_key")
    st2, _, b2 = call({"model": "no-such-model-xyz", "messages": [{"role": "user", "content": "hi"}]})
    st3, _, b3 = call({"model": MODEL, "messages": []})
    def clean(b):  # an error answer is JSON with an error message, never a stack trace or an empty body
        try:
            e = json.loads(b).get("error")
            return bool(e) and bool(e.get("message") if isinstance(e, dict) else e)
        except ValueError:
            return False
    ok = st1 == 401 and 400 <= st2 < 500 and 400 <= st3 < 500 and clean(b1) and clean(b2) and clean(b3)
    record("3 refusals are clean (bad key 401, unknown model 4xx, empty messages 4xx, all with an error message)", ok, f"bad key={st1}, unknown model={st2}, no messages={st3}")


def case4_cache():
    body = {"model": MODEL, "temperature": 0, "messages": [{"role": "user", "content": "In one short sentence, what is a gateway? (check 4)"}], "max_completion_tokens": 300}
    st1, h1, _ = call(body)
    st2, h2, _ = call(body)
    c1, c2 = h1.get("x-gateway-cache", ""), h2.get("x-gateway-cache", "")
    if st1 != 200 or st2 != 200:
        return record("4 repeated identical request uses the cache", False, f"HTTP {st1}/{st2}")
    if c1 == "" and c2 == "":
        # no cache header at all: the cache is not switched on for this key or project. That is a setting, not a gateway fault.
        return record("4 repeated identical request uses the cache", True, "no x-gateway-cache header: the cache is not on for this key or project", skip=True)
    if c1 == "bypass" or c2 == "bypass":
        return record("4 repeated identical request uses the cache", True, f"cache bypassed: {h2.get('x-gateway-cache-reason', 'no reason given')}", skip=True)
    record("4 repeated identical request uses the cache (second answer is a hit)", c2 == "hit", f"first={c1 or 'none'}, second={c2 or 'none'}, age={h2.get('x-gateway-cache-age', '-')}s")


def case5_system_prompt_and_limit():
    st, _, body = call({"model": MODEL, "messages": [
        {"role": "system", "content": "You are a pirate. Always start your reply with the word ARRR."},
        {"role": "user", "content": "Say hello in one short sentence."}], "max_completion_tokens": 400})
    try:
        j = json.loads(body)
    except ValueError:
        return record("5 system prompt is followed", False, f"HTTP {st}: {body[:120]}")
    record("5 system prompt is followed", st == 200 and "ARRR" in text_of(j).upper(), f"HTTP {st}, answer={text_of(j)[:50]!r}")


if __name__ == "__main__":
    if not KEY:
        sys.exit("Set GATEWAY_KEY first:  export GATEWAY_KEY=$(scripts/dev-key.sh)")
    print(f"Gateway {URL}, model {MODEL}\n")
    for case in (case1_basic_chat, case2_streaming, case3_refusals_are_clean, case4_cache, case5_system_prompt_and_limit):
        try:
            case()
        except Exception as e:  # a crash is a failure with its reason, not a silent stop
            record(case.__name__, False, f"{type(e).__name__}: {e}")
    print(f"\n{results.count('PASS')} passed, {results.count('FAIL')} failed, {results.count('SKIP')} skipped")
    sys.exit(1 if "FAIL" in results else 0)
