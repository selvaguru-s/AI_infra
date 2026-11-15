"""BYOK + access modes, end to end against the REAL Supabase project (Auth, PostgREST, Vault) with a real
signed-in user, the gateway's admin API, and the official OpenAI SDK. Provider calls go to mockllm, which
tells us WHICH key it was called with ([[mock:whoami]]) and rejects known-bad keys like a real provider.

Needs: SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_SECRET_KEY (from .env), GATEWAY_URL (a gateway with platform
keys PLATFORM-openai-key-1111 / PLATFORM-anthropic-key-2222 and 1s key+credential cache TTLs), MOCK_URL."""
import os, sys, time, json, urllib.request, urllib.error
import openai

SB = os.environ["SUPABASE_URL"].rstrip("/")
PUB, SEC = os.environ["SUPABASE_PUBLISHABLE_KEY"], os.environ["SUPABASE_SECRET_KEY"]
GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
MOCK = os.environ.get("MOCK_URL", "http://127.0.0.1:9001")
PW = "E2e-Passw0rd-fixed-9x"
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

def http(method, url, headers=None, body=None):
    data = json.dumps(body).encode() if body is not None else None
    h = {"Content-Type": "application/json", **(headers or {})}
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data=data, headers=h, method=method), timeout=30) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw.decode(errors="replace")

def service(method, path, body=None, extra=None):
    return http(method, f"{SB}{path}", {"apikey": SEC, **(extra or {})}, body)

def as_user(jwt, method, path, body=None, extra=None):
    return http(method, f"{SB}{path}", {"apikey": PUB, "Authorization": f"Bearer {jwt}", **(extra or {})}, body)

def ensure_user(email):
    service("POST", "/auth/v1/admin/users", {"email": email, "password": PW, "email_confirm": True})  # 422 if it exists: fine
    st, d = http("POST", f"{SB}/auth/v1/token?grant_type=password", {"apikey": PUB}, {"email": email, "password": PW})
    assert st == 200, f"sign-in failed for {email}: {st}"
    return d["access_token"], d["user"]["id"]

def mock_requests():
    return json.load(urllib.request.urlopen(MOCK + "/_stats"))["requests"]

def settle():           # gateway key + credential caches have 1s TTLs
    time.sleep(1.8)

# ---------- setup: a real owner, a developer, an org, a project, a gateway key ----------
owner_jwt, owner_id = ensure_user("byok-e2e@gateway.local")
dev_jwt, dev_id = ensure_user("byok-dev@gateway.local")
st, rows = as_user(owner_jwt, "GET", f"/rest/v1/org_members?user_id=eq.{owner_id}&role=eq.owner&select=org_id&limit=1")
org = rows[0]["org_id"]
service("POST", "/rest/v1/org_members", {"org_id": org, "user_id": dev_id, "role": "developer"}, {"Prefer": "resolution=ignore-duplicates"})
st, rows = as_user(owner_jwt, "GET", f"/rest/v1/projects?org_id=eq.{org}&name=eq.byok-e2e&select=id")
if rows:
    proj = rows[0]["id"]
else:
    st, rows = as_user(owner_jwt, "POST", "/rest/v1/projects", {"org_id": org, "name": "byok-e2e"}, {"Prefer": "return=representation"})
    proj = rows[0]["id"]
st, rows = as_user(owner_jwt, "POST", "/rest/v1/rpc/create_api_key", {"p_org": org, "p_project": proj, "p_name": "byok-e2e", "p_environment": "live", "p_settings": {}})
gwkey, gwkey_id = rows[0]["secret"], rows[0]["id"]
O = openai.OpenAI(base_url=GW + "/v1", api_key=gwkey, max_retries=0)

def clean_credentials():
    st, rows = as_user(owner_jwt, "GET", f"/rest/v1/provider_credentials?org_id=eq.{org}&revoked_at=is.null&select=id")
    for r in rows or []:
        as_user(owner_jwt, "POST", "/rest/v1/rpc/revoke_provider_credential", {"p_id": r["id"]})

def set_org(mode, fallback=False):
    st, _ = as_user(owner_jwt, "PATCH", f"/rest/v1/orgs?id=eq.{org}", {"credential_mode": mode, "byok_fallback_to_platform": fallback})
    assert st in (200, 204), st

def save(api_key, token=None, provider="openai", **extra):
    return http("POST", GW + "/admin/v1/provider-credentials", {"Authorization": f"Bearer {token or owner_jwt}"},
                {"org_id": org, "provider": provider, "api_key": api_key, "label": "e2e", **extra})

def ask(model="gpt-5-mini", text="[[mock:whoami]] hi"):
    raw = O.chat.completions.with_raw_response.create(model=model, messages=[{"role": "user", "content": text}])
    return raw.parse().choices[0].message.content, raw.headers

def key_in(reply):
    return reply.split("[key=")[1].rstrip("]") if "[key=" in reply else None

clean_credentials(); set_org("platform"); settle()

# ---------- platform mode ----------
reply, h = ask()
check(key_in(reply) == "key-1111" and h["x-gateway-credential"] == "platform" and h["x-gateway-route-trail"] == "openai=ok", "platform mode: the gateway uses OUR OpenAI key")

# ---------- BYOK without a key ----------
set_org("byok"); settle()
try:
    ask(); check(False, "byok without a key should fail")
except openai.BadRequestError as e:
    check(e.code == "byok_key_required" and "openai" in str(e), "byok mode, no key saved: clear 400 byok_key_required (our key is NEVER used)")

# ---------- saving a key through the admin API ----------
before = mock_requests()
st, d = save("sk-e2e-tenant-key-AAAA", token=dev_jwt)
check(st == 403 and mock_requests() == before, "a DEVELOPER cannot save provider keys (403) and the provider is never contacted with the submitted key")
st, d = http("POST", GW + "/admin/v1/provider-credentials", {}, {"org_id": org, "provider": "openai", "api_key": "sk-e2e-tenant-key-AAAA"})
check(st == 401, "no session token -> 401")
st, rows0 = as_user(owner_jwt, "GET", f"/rest/v1/provider_credentials?org_id=eq.{org}&select=id")
n0 = len(rows0)
st, d = save("sk-e2e-BADKEY-0000")
st2, rows = as_user(owner_jwt, "GET", f"/rest/v1/provider_credentials?org_id=eq.{org}&select=id")
check(st == 400 and d["error"]["code"] == "invalid_provider_key" and len(rows) == n0, "a key the provider rejects is refused (400 invalid_provider_key) and NOT stored")
st, d = save("sk-e2e-tenant-key-AAAA", base_url="https://evil.example.com")
check(st == 400, "base_url is refused for non-Azure providers (SSRF guard)")
st, d = save("sk-e2e-tenant-key-AAAA", provider="azure-openai", base_url="http://169.254.169.254")
check(st == 400 and d["error"]["code"] == "invalid_base_url", "azure endpoint must be a real https Azure host (SSRF guard)")

st, d = save("sk-e2e-tenant-key-AAAA")
check(st == 201 and d["key_hint"] == "…AAAA" and d["validated"] is True and "sk-e2e" not in json.dumps(d), f"owner saves a key: validated with the provider, hint {d.get('key_hint')}, the secret is never returned")
cred_a = d["id"]
settle()
reply, h = ask()
check(key_in(reply) == "key-AAAA" and h["x-gateway-credential"] == "byok" and h["x-gateway-route-trail"] == "openai:byok=ok", f"byok mode: the TENANT's key is used (header x-gateway-credential={h['x-gateway-credential']}, trail {h['x-gateway-route-trail']})")

# ---------- where the secret lives ----------
st, d = service("POST", "/rest/v1/rpc/get_provider_credentials", {"p_org": org, "p_provider": "openai"})
check(st == 200 and d[0]["secret"] == "sk-e2e-tenant-key-AAAA", "the key is stored in Vault and only the service role can decrypt it")
st, d = as_user(owner_jwt, "POST", "/rest/v1/rpc/get_provider_credentials", {"p_org": org, "p_provider": "openai"})
check(st in (401, 403), f"the OWNER cannot decrypt it through the API either ({st})")
st, d = as_user(owner_jwt, "GET", f"/rest/v1/provider_credentials?org_id=eq.{org}&select=secret_id")
check(st in (401, 403), f"secret_id is not selectable ({st})")
st, rows = as_user(owner_jwt, "GET", f"/rest/v1/provider_credentials?org_id=eq.{org}&revoked_at=is.null&select=provider,key_hint,validated_at")
check(len(rows) == 1 and rows[0]["key_hint"] == "…AAAA" and rows[0]["validated_at"], "admins can list credential metadata (hint, validated_at)")
st, rows = as_user(dev_jwt, "GET", f"/rest/v1/provider_credentials?org_id=eq.{org}&select=id")
check(st == 200 and rows == [], "a developer sees no credentials")
st, rows = as_user(owner_jwt, "GET", f"/rest/v1/audit_log?org_id=eq.{org}&action=like.provider_credentials*&select=action,metadata&limit=5")
check(rows and "sk-e2e" not in json.dumps(rows), "credential changes are audited, without the secret")

# ---------- hybrid ----------
set_org("hybrid"); settle()
reply, h = ask()
check(key_in(reply) == "key-AAAA" and h["x-gateway-credential"] == "byok", "hybrid: provider where the tenant has a key -> their key")
reply, h = ask("claude-haiku-5-5")
check(key_in(reply) == "key-2222" and h["x-gateway-credential"] == "platform", "hybrid: provider where they have none (Anthropic) -> OUR key")

# ---------- fallback is opt-in ----------
st, d = save("sk-e2e-RATELIMITED-CCCC")
check(st == 201, "second key saved (it will answer 429 like a rate-limited provider key)")
settle()
set_org("byok", False); settle()
try:
    ask(); check(False, "their rate-limited key without fallback should fail")
except openai.RateLimitError:
    check(True, "BYOK without fallback: their rate-limited key = 429 to them; OUR key is not touched")
set_org("byok", True); settle()
reply, h = ask()
check(key_in(reply) == "key-1111" and h["x-gateway-credential"] == "platform" and h["x-gateway-route-trail"] == "openai:byok=rate_limited,openai=ok",
      f"BYOK + fallback opted in: their key rate limited -> served by OUR key (trail {h['x-gateway-route-trail']})")

# ---------- rotation + key-level override ----------
st, d = save("sk-e2e-tenant-key-BBBB")
settle()
set_org("byok", False); settle()
reply, h = ask()
check(key_in(reply) == "key-BBBB", "saving a new key rotates it: the old one is no longer used")
st, rows = service("GET", f"/rest/v1/provider_credentials?id=eq.{cred_a}&select=revoked_at,secret_id")
check(rows[0]["revoked_at"] and rows[0]["secret_id"] is None, "the previous credential is revoked and its Vault secret reference dropped")
st, _ = as_user(owner_jwt, "PATCH", f"/rest/v1/api_keys?id=eq.{gwkey_id}", {"credential_mode": "platform"})
settle()
reply, h = ask()
check(st in (200, 204) and key_in(reply) == "key-1111" and h["x-gateway-credential"] == "platform", "a KEY-level mode overrides the org's (org=byok, key=platform -> our key)")
as_user(owner_jwt, "PATCH", f"/rest/v1/api_keys?id=eq.{gwkey_id}", {"credential_mode": None})
settle()

# ---------- streaming + revoke ----------
with O.chat.completions.with_streaming_response.create(model="gpt-5-mini", stream=True, messages=[{"role": "user", "content": "[[mock:words=3]] x"}]) as resp:
    list(resp.parse())
    check(resp.headers["x-gateway-credential"] == "byok", "streaming uses the same credential rules (header on the SSE response)")
st, rows = as_user(owner_jwt, "GET", f"/rest/v1/provider_credentials?org_id=eq.{org}&revoked_at=is.null&select=id")
for r in rows:
    as_user(owner_jwt, "POST", "/rest/v1/rpc/revoke_provider_credential", {"p_id": r["id"]})
st, d = service("POST", "/rest/v1/rpc/get_provider_credentials", {"p_org": org, "p_provider": "openai"})
check(st == 200 and d == [], "revoking deletes the secret from Vault: nothing left to decrypt")
settle()
try:
    ask(); check(False, "revoked key should stop working")
except openai.BadRequestError as e:
    check(e.code == "byok_key_required", "after revoking, byok mode has no key again (within the cache TTL)")
set_org("hybrid"); settle()
reply, h = ask()
check(key_in(reply) == "key-1111" and h["x-gateway-credential"] == "platform", "hybrid with no tenant key left -> platform")

clean_credentials(); set_org("platform")
sys.exit(1 if fails else 0)
