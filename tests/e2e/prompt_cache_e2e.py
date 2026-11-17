"""Provider prompt-caching assist (module 3.5b): real Supabase settings, gateway, mock Anthropic.
The mock reports cache_read_input_tokens=5 only when the request it receives carries a cache_control block."""
import os, sys, time, openai
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

jwt, org, proj = supa.owner_setup(project="prompt-cache-e2e")
secret, kid = supa.new_key(jwt, org, proj, "prompt-cache", {})
O = openai.OpenAI(base_url=GW + "/v1", api_key=secret, max_retries=0)
LONG = "You are a careful support agent for Acme. " * 150  # ~6,000 characters
SHORT = "Be brief."
nonce = str(time.time_ns())

def cached(system, stream=False):
    kw = dict(model="claude-haiku-5-5", max_tokens=20, messages=[{"role": "system", "content": system}, {"role": "user", "content": f"[[mock:words=4]] hi {nonce}{time.time_ns()}"}])
    if not stream:
        d = O.chat.completions.create(**kw).usage
        return (d.prompt_tokens_details.cached_tokens if d.prompt_tokens_details else 0) or 0
    got = 0
    for ch in O.chat.completions.create(stream=True, stream_options={"include_usage": True}, **kw):
        if ch.usage and ch.usage.prompt_tokens_details:
            got = ch.usage.prompt_tokens_details.cached_tokens or 0
    return got

def setting(on):
    st, _ = supa.as_user(jwt, "PATCH", f"/rest/v1/projects?id=eq.{proj}", {"cache_settings": {"prompt_cache": {"enabled": on}}})
    assert st in (200, 204), st
    time.sleep(1.8)  # the gateway's key cache TTL in e2e is 1s

setting(False)
check(cached(LONG) == 0, "setting off: a long system prompt is not marked (no cached tokens)")
setting(True)
check(cached(LONG) == 5, "setting on: a long system prompt is marked, provider reports cached=5")
check(cached(LONG, stream=True) == 5, "setting on: also when streaming")
check(cached(SHORT) == 0, "setting on: a short system prompt is left alone")
setting(False)
check(cached(LONG) == 0, "turned off again: back to no marking")
sys.exit(1 if fails else 0)
