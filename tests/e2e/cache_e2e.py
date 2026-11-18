"""Exact cache end to end (module 1.17): real Supabase (project cache_settings written by a real owner), real Redis, SDKs.
GATEWAY_URL: gateway with a 1s key-cache TTL, so settings changes show up quickly."""
import os, sys, time, json, urllib.request, subprocess
import openai, anthropic
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
MOCK = os.environ.get("MOCK_URL", "http://127.0.0.1:9001")
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

def upstream():
    """Requests that reached the mock, without the background embedding calls of the use-case classifier (module 3.11b): they are not answers."""
    s = json.load(urllib.request.urlopen(MOCK + "/_stats"))
    return s["requests"] - s.get("embedding_requests", 0)

def settle():
    time.sleep(1.8)

def mk(jwt, org, proj, name, settings=None):
    secret, kid = supa.new_key(jwt, org, proj, name, settings or {})
    return secret, kid, openai.OpenAI(base_url=GW + "/v1", api_key=secret, max_retries=0), anthropic.Anthropic(base_url=GW, api_key=secret, max_retries=0)

def set_cache(jwt, proj, cfg):
    st, _ = supa.as_user(jwt, "PATCH", f"/rest/v1/projects?id=eq.{proj}", {"cache_settings": cfg})
    assert st in (200, 204), st
    settle()

jwt, org, proj = supa.owner_setup(project="cache-e2e")
nonce = str(time.time_ns())
Q = dict(model="gpt-5-mini", temperature=0, max_tokens=50, messages=[{"role": "user", "content": f"[[mock:words=8]] cache test {nonce}"}])

# ---- default: cache OFF ----
set_cache(jwt, proj, {})
secret, kid, O, A = mk(jwt, org, proj, "cache-off")
n0 = upstream()
r1 = O.chat.completions.with_raw_response.create(**Q); r2 = O.chat.completions.with_raw_response.create(**Q)
check(upstream() - n0 == 2 and r2.headers.get("x-gateway-cache") is None, "project without cache settings: every request reaches the provider, no cache header")

# ---- opt in ----
set_cache(jwt, proj, {"exact": {"enabled": True, "ttl_seconds": 60}})
secret, kid, O, A = mk(jwt, org, proj, "cache-on")
n0 = upstream()
a = O.chat.completions.with_raw_response.create(**Q)
time.sleep(0.3)
t0 = time.time(); b = O.chat.completions.with_raw_response.create(**Q); ms = (time.time() - t0) * 1000
check(a.headers["x-gateway-cache"] == "miss" and b.headers["x-gateway-cache"] == "hit", "owner enables exact cache: first request miss, identical second request hit")
check(upstream() - n0 == 1, "the hit never reached the provider")
check(a.parse().choices[0].message.content == b.parse().choices[0].message.content, "hit returns the identical answer (SDK parses it normally)")
check(ms < 50, f"hit latency {ms:.1f} ms")
check(int(b.headers["x-gateway-cache-age"]) >= 0, "x-gateway-cache-age present on hits")
c = O.chat.completions.with_raw_response.create(**{**Q, "user": "someone-else"})
check(c.headers["x-gateway-cache"] == "hit", "fields that don't change the answer (user) share the entry")
d = O.chat.completions.with_raw_response.create(**{**Q, "messages": [{"role": "user", "content": "[[mock:words=8]] different " + nonce}]})
check(d.headers["x-gateway-cache"] == "miss", "a different prompt misses")

# ---- skip rules ----
e = O.chat.completions.with_raw_response.create(model="gpt-5-mini", max_tokens=20, messages=Q["messages"])
check(e.headers["x-gateway-cache"] == "bypass" and e.headers["x-gateway-cache-reason"] == "temperature", "no temperature => bypass (not deterministic)")
tool = [{"type": "function", "function": {"name": "f", "parameters": {"type": "object", "properties": {}}}}]
f = O.chat.completions.with_raw_response.create(**{**Q, "tools": tool})
check(f.headers["x-gateway-cache-reason"] == "tools", "requests with tools are never cached")
with O.chat.completions.with_streaming_response.create(**Q, stream=True) as s:
    check(s.headers.get("x-gateway-cache") == "bypass", "streaming requests bypass")
    list(s.iter_lines())

# ---- per-request override ----
n0 = upstream()
g = O.chat.completions.with_raw_response.create(**Q, extra_headers={"Cache-Control": "no-store"})
check(g.headers["x-gateway-cache"] == "bypass" and upstream() - n0 == 1, "Cache-Control: no-store bypasses")
h = O.chat.completions.with_raw_response.create(**Q, extra_headers={"Cache-Control": "no-cache"})
check(h.headers["x-gateway-cache"] == "miss" and upstream() - n0 == 2, "Cache-Control: no-cache forces a fresh call (and refreshes the entry)")

# ---- Anthropic format ----
AQ = dict(model="gpt-5-mini", temperature=0, max_tokens=50, messages=[{"role": "user", "content": f"[[mock:words=6]] anthropic {nonce}"}])
a1 = A.messages.with_raw_response.create(**AQ); time.sleep(0.3); a2 = A.messages.with_raw_response.create(**AQ)
check(a1.headers["x-gateway-cache"] == "miss" and a2.headers["x-gateway-cache"] == "hit" and a2.parse().content[0].text == a1.parse().content[0].text, "Anthropic SDK path caches too")

# ---- tenant isolation ----
jwt2, org2, proj2 = supa.owner_setup(email="cache-other@gateway.local", project="cache-e2e-other")
set_cache(jwt2, proj2, {"exact": {"enabled": True}})
secret2, kid2, O2, _ = mk(jwt2, org2, proj2, "other-tenant")
n0 = upstream()
x = O2.chat.completions.with_raw_response.create(**Q)
check(x.headers["x-gateway-cache"] == "miss" and upstream() - n0 == 1, "another org with the same prompt never sees our entry")
secret3, kid3, O3, _ = mk(jwt, org, proj, "same-project-second-key")
check(O3.chat.completions.with_raw_response.create(**Q).headers["x-gateway-cache"] == "hit", "a second key of the SAME project shares the project's cache")

# ---- hits are free ----
secret4, kid4, O4, _ = mk(jwt, org, proj, "budgeted", {"monthly_budget_usd": 0.01})
O4.chat.completions.create(**Q)  # hit: no spend counter
check(subprocess.check_output(["redis-cli", "--raw", "keys", f"gw:spend:{kid4}:*"], text=True).strip() == "", "a cache hit creates no spend: budgets and token limits are untouched")

# ---- disable again ----
set_cache(jwt, proj, {})
def passthrough():  # the key cache may serve the old settings once while it refreshes in the background
    end = time.time() + 10
    while time.time() < end:
        if O.chat.completions.with_raw_response.create(**Q).headers.get("x-gateway-cache") is None:
            return True
        time.sleep(0.5)
    return False
check(passthrough(), "owner turns the cache off: back to pass-through")
subprocess.call(["redis-cli", "--raw", "--scan", "--pattern", f"gw:cache:{org}:{proj}:*"], stdout=subprocess.DEVNULL)
sys.exit(1 if fails else 0)
