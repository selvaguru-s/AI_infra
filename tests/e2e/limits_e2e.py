"""Key limits end to end (module 1.15) against the REAL Supabase + REAL Redis with the official SDKs:
requests/min, tokens/min, model allowlist, IP allowlist (incl. trusted proxies), expiry, and saved-setting validation.

GATEWAY_URL: gateway with 1s key-cache TTL.  PROXY_GATEWAY_URL: same, with TRUSTED_PROXY_CIDRS=127.0.0.0/8,::1/128."""
import os, sys, time, json, datetime
import openai, anthropic
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
GWP = os.environ.get("PROXY_GATEWAY_URL", "http://localhost:8087")
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

def settle():
    time.sleep(1.8)

jwt, org, proj = supa.owner_setup()
def mk(name, settings=None, base=GW):
    secret, kid = supa.new_key(jwt, org, proj, name, settings)
    return secret, kid, openai.OpenAI(base_url=base + "/v1", api_key=secret, max_retries=0), anthropic.Anthropic(base_url=base, api_key=secret, max_retries=0)

MSG = dict(model="gpt-5-mini", messages=[{"role": "user", "content": "hi"}])

# ---------- requests per minute ----------
secret, kid, O, A = mk("rpm", {"rpm": 20})
remaining = []
for i in range(20):
    raw = O.chat.completions.with_raw_response.create(**MSG)
    remaining.append(int(raw.headers["x-ratelimit-remaining-requests"]))
check(remaining[0] == 19 and remaining[-1] == 0 and raw.headers["x-ratelimit-limit-requests"] == "20", f"rpm=20: 20 requests pass, x-ratelimit-remaining-requests counts down {remaining[:3]}...{remaining[-2:]}")
try:
    O.chat.completions.create(**MSG); check(False, "21st request should be limited")
except openai.RateLimitError as e:
    ra = int(e.response.headers["retry-after"])
    check(e.code == "rate_limit_exceeded" and 1 <= ra <= 4 and e.response.headers["x-gateway-limit-type"] == "requests", f"the 21st request: 429 rate_limit_exceeded with Retry-After {ra}s")
try:
    A.messages.create(model="claude-haiku-5-5", max_tokens=5, messages=[{"role": "user", "content": "x"}]); check(False, "anthropic limited")
except anthropic.RateLimitError as e:
    check(e.body["error"]["type"] == "rate_limit_error", "Anthropic SDK gets an Anthropic-shaped rate_limit_error from the same bucket")
n = len(O.models.list().data)
check(n > 0, "GET /v1/models is not rate limited")
time.sleep(ra + 0.5)
raw = O.chat.completions.with_raw_response.create(**MSG)
check(raw.status_code == 200, f"after the advertised Retry-After ({ra}s) the next request succeeds")

# ---------- tokens per minute ----------
secret, kid, O, A = mk("tpm", {"tpm": 600})
raw = O.chat.completions.with_raw_response.create(model="gpt-5-mini", max_tokens=400, messages=[{"role": "user", "content": "hello there"}])
rem1 = int(raw.headers["x-ratelimit-remaining-tokens"])
check(raw.headers["x-ratelimit-limit-tokens"] == "600" and 150 <= rem1 <= 220, f"tpm=600: a max_tokens=400 request reserves its estimate (remaining right after: {rem1})")
for i in range(3):   # the mock really uses ~20 tokens, so the reservation is corrected and plenty remains
    O.chat.completions.create(model="gpt-5-mini", max_tokens=400, messages=[{"role": "user", "content": "hello there"}])
check(True, "three more max_tokens=400 requests pass in a row: reservations are settled to REAL usage")
try:
    O.chat.completions.create(model="gpt-5-mini", max_tokens=100000, messages=[{"role": "user", "content": "hi"}])
    check(False, "an oversized request should wait")
except openai.RateLimitError as e:
    ra = int(e.response.headers["retry-after"])
    check(e.response.headers["x-gateway-limit-type"] == "tokens" and 1 <= ra <= 6, f"an estimate above what is left: 429 (tokens), Retry-After {ra}s")
time.sleep(ra + 0.5)
check(O.chat.completions.with_raw_response.create(model="gpt-5-mini", max_tokens=100000, messages=[{"role": "user", "content": "hi"}]).status_code == 200,
      "after the wait the oversized request is admitted (clamped to one full bucket, never refused forever)")

# ---------- model allowlist ----------
secret, kid, O, A = mk("allowlist", {"allowed_models": ["gpt-5-mini", "claude-*"]})
check(O.chat.completions.create(**MSG).choices[0].message.content, "allowlisted model works")
check(O.chat.completions.create(model="claude-haiku-5-5", messages=MSG["messages"]).choices[0].message.content, "wildcard claude-* works")
check(O.chat.completions.create(model="claude-sonnet-5.5", messages=MSG["messages"]).choices[0].message.content, "an ALIAS of an allowed canonical name works")
for label, kw in [("other model", dict(model="gpt-5")), ("nonexistent model (the allowlist must not reveal what exists)", dict(model="does-not-exist"))]:
    try:
        O.chat.completions.create(messages=MSG["messages"], **kw); check(False, label)
    except openai.PermissionDeniedError as e:
        check(e.status_code == 403 and e.code == "model_not_allowed", f"403 model_not_allowed: {label}")
try:
    A.messages.create(model="gpt-5", max_tokens=5, messages=[{"role": "user", "content": "x"}]); check(False, "anthropic 403")
except anthropic.PermissionDeniedError as e:
    check(e.body["error"]["type"] == "permission_error", "Anthropic SDK: permission_error for a forbidden model")
try:
    O.embeddings.create(model="text-embedding-3-small", input="x"); check(False, "embeddings 403")
except openai.PermissionDeniedError:
    check(True, "the allowlist applies to embeddings too")
ids = sorted(m.id for m in O.models.list().data)
check(ids == ["claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5", "gpt-5-mini"], f"GET /v1/models lists only what the key may use: {ids}")

# ---------- IP allowlist ----------
secret, kid, O, A = mk("ip", {"ip_allowlist": ["10.9.9.9/32"]})
try:
    O.chat.completions.create(**MSG); check(False, "blocked ip")
except openai.PermissionDeniedError as e:
    check(e.code == "ip_not_allowed", "a key restricted to another IP: 403 ip_not_allowed from here")
st, d = supa.as_user(jwt, "PATCH", f"/rest/v1/api_keys?id=eq.{kid}", {"ip_allowlist": ["127.0.0.1/32", "::1/128"]})
check(st in (200, 204), "owner edits the allowlist (through RLS + column grants)")
settle()
check(O.chat.completions.create(**MSG).choices[0].message.content, "after the change (and the 1s cache) this machine's address is allowed")
st, d = supa.as_user(jwt, "PATCH", f"/rest/v1/api_keys?id=eq.{kid}", {"ip_allowlist": ["not-an-ip"]})
check(st == 400 and "23514" in json.dumps(d), "an invalid IP entry is rejected by the database when saved")

secret, kid, _, _ = mk("ip-proxy", {"ip_allowlist": ["198.51.100.1"]})
Op = openai.OpenAI(base_url=GWP + "/v1", api_key=secret, max_retries=0)
Ou = openai.OpenAI(base_url=GW + "/v1", api_key=secret, max_retries=0)
check(Op.chat.completions.create(**MSG, extra_headers={"X-Forwarded-For": "198.51.100.1"}).choices[0].message.content,
      "behind a TRUSTED proxy the real client address (X-Forwarded-For) is what the allowlist checks")
try:
    Ou.chat.completions.create(**MSG, extra_headers={"X-Forwarded-For": "198.51.100.1"}); check(False, "spoof")
except openai.PermissionDeniedError:
    check(True, "the same header sent to a gateway that does NOT trust this peer is ignored: spoofing the allowlist fails")

# ---------- expiry ----------
exp = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=4)).isoformat()
secret, kid, O, A = mk("expiry", {"expires_at": exp})
check(O.chat.completions.create(**MSG).choices[0].message.content, "a key with an expiry works before it")
time.sleep(5)
try:
    O.chat.completions.create(**MSG); check(False, "expired")
except openai.AuthenticationError as e:
    check("expired" in str(e), "after expires_at the same key gets 401 (checked per request, not per cache refresh)")

sys.exit(1 if fails else 0)
