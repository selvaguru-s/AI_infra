"""A tenant's OWN Bedrock key + region (module 1.21c), end to end against the REAL Supabase (Auth, Vault, RLS) and the gateway's admin API.
GATEWAY_URL: a gateway with Supabase configured, BEDROCK_BASE_URL = the mock, NO platform Bedrock key, 1 s credential cache TTLs.
The mock rejects keys containing BADKEY like Bedrock does (HTTP 403), so validation, storage, the region and the request path are all exercised."""
import os, sys, time, json, urllib.request, urllib.error
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


jwt, org, proj = supa.owner_setup("bedrock-e2e@gateway.local", "bedrock-e2e")
secret, key_id = supa.new_key(jwt, org, proj, "bedrock-e2e")


def admin(body):
    req = urllib.request.Request(GW + "/admin/v1/provider-credentials", data=json.dumps(body).encode(), method="POST", headers={"Authorization": "Bearer " + jwt, "Content-Type": "application/json"})
    try:
        r = urllib.request.urlopen(req, timeout=30)
        return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def chat(model="amazon-nova-lite"):
    req = urllib.request.Request(GW + "/v1/chat/completions", data=json.dumps({"model": model, "messages": [{"role": "user", "content": "hi"}], "max_tokens": 16}).encode(), method="POST",
                                 headers={"Authorization": "Bearer " + secret, "Content-Type": "application/json"})
    try:
        r = urllib.request.urlopen(req, timeout=30)
        return r.status, {k.lower(): v for k, v in r.headers.items()}
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}


def clean():
    st, rows = supa.as_user(jwt, "GET", f"/rest/v1/provider_credentials?org_id=eq.{org}&provider=eq.bedrock&revoked_at=is.null&select=id")
    for r in rows or []:
        supa.as_user(jwt, "POST", "/rest/v1/rpc/revoke_provider_credential", {"p_id": r["id"]})


def settle():
    time.sleep(1.8)  # the gateway's key and credential caches have 1 s TTLs


clean()
supa.service("PATCH", f"/rest/v1/orgs?id=eq.{org}", {"credential_mode": "byok", "byok_fallback_to_platform": False})
settle()
base = {"org_id": org, "provider": "bedrock", "label": "e2e"}

# 1. bad input is refused before anything is stored
for name, extra in [("no region", {}), ("host instead of a region", {"region": "evil.example.com"}), ("a URL", {"region": "https://bedrock-runtime.us-east-1.amazonaws.com"}), ("base_url on bedrock", {"region": "us-east-1", "base_url": "https://x.example.com"})]:
    st, b = admin({**base, "api_key": "bedrock-api-key-GOOD1", **extra})
    check(st == 400, f"{name} is refused [{st}]")
st, b = admin({"org_id": org, "provider": "openai", "api_key": "sk-region-on-openai-1", "region": "us-east-1"})
check(st == 400, f"a region on another provider is refused [{st}]")
st, rows = supa.as_user(jwt, "GET", f"/rest/v1/provider_credentials?org_id=eq.{org}&provider=eq.bedrock&revoked_at=is.null&select=id")
check(rows == [], "nothing was stored by the refused requests")

# 2. a key the provider rejects is not stored
st, b = admin({**base, "api_key": "bedrock-api-key-BADKEY", "region": "us-east-1"})
check(st == 400 and b.get("error", {}).get("code") == "invalid_provider_key", f"a key Bedrock rejects (403) is refused with invalid_provider_key [{st} {b.get('error', {}).get('code')}]")

# 3. a good key + region is verified, stored in Vault, and the region is visible to admins (the secret never is)
st, b = admin({**base, "api_key": "bedrock-api-key-GOOD1", "region": " EU-West-1 "})
check(st == 201 and b.get("region") == "eu-west-1" and b.get("validated") is True and "bedrock-api-key-GOOD1" not in json.dumps(b), f"a good key + region is verified and saved, the secret is not echoed [{st} {b}]")
st, rows = supa.as_user(jwt, "GET", f"/rest/v1/provider_credentials?org_id=eq.{org}&provider=eq.bedrock&revoked_at=is.null&select=region,key_hint,validated_at")
check(len(rows) == 1 and rows[0]["region"] == "eu-west-1" and rows[0]["validated_at"] is not None, f"the row carries the region and is marked validated [{rows}]")
st, rows = supa.as_user(jwt, "GET", f"/rest/v1/provider_credentials?org_id=eq.{org}&select=secret_id")
check(st >= 400, f"the secret reference stays hidden from the signed-in user [{st}]")

# 4. in BYOK mode (no platform Bedrock key on this gateway) the tenant's key serves a Bedrock-only model
settle()
st, h = chat("amazon-nova-lite")
check(st == 200 and h.get("x-gateway-provider") == "bedrock", f"BYOK: the tenant's own Bedrock key answers [{st} {h.get('x-gateway-provider')}]")

# 5. a replaced key revokes the old one; revoking everything stops the route in BYOK mode
st, b = admin({**base, "api_key": "bedrock-api-key-GOOD2", "region": "us-east-1"})
st2, rows = supa.as_user(jwt, "GET", f"/rest/v1/provider_credentials?org_id=eq.{org}&provider=eq.bedrock&revoked_at=is.null&select=region")
check(st == 201 and len(rows) == 1 and rows[0]["region"] == "us-east-1", f"saving again replaces the key and the region [{rows}]")
clean()
settle()
st, h = chat("amazon-nova-lite")
check(st >= 400, f"after the key is revoked the BYOK request is refused, no fallback to platform [{st}]")

supa.service("PATCH", f"/rest/v1/orgs?id=eq.{org}", {"credential_mode": "platform", "byok_fallback_to_platform": False})
print("\nbedrock byok e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
