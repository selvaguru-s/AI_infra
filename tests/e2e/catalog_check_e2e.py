"""Platform-admin catalog check against the providers' model lists (real Supabase for Auth + the platform_admins role, the REAL catalog read
from the database, the real gateway, a mock that serves controlled paged lists). Expected results are computed here from the database,
independently of the gateway.
GATEWAY_URL: platform keys for OpenAI, Anthropic, Google and Bedrock, all pointing at MOCK_URL (:9094).
STATUS_GATEWAY_URL: Anthropic key is rejected (BADKEY), Google has no key, OpenAI and Bedrock are fine."""
import os, sys, json, urllib.request, urllib.error
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8099")
GW2 = os.environ.get("STATUS_GATEWAY_URL", "http://localhost:8100")
MOCK = os.environ.get("MOCK_URL", "http://127.0.0.1:9094")
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def post(url, jwt=None, body=None):
    h = {"Content-Type": "application/json"}
    if jwt:
        h["Authorization"] = "Bearer " + jwt
    req = urllib.request.Request(url, data=json.dumps(body if body is not None else {}).encode(), method="POST", headers=h)
    try:
        r = urllib.request.urlopen(req, timeout=60)
        raw = r.read()
        return r.status, (json.loads(raw) if raw else None), raw.decode()
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw), raw.decode()
        except Exception:
            return e.code, None, raw.decode()


def svc(method, path, body=None, extra=None):
    st, out = supa.service(method, path, body, extra)
    assert st < 300, (method, path, st, out)
    return out


# ---- our real catalog, read from the database (public models, enabled routes, enabled models)
rows = svc("GET", "/rest/v1/model_routes?enabled=eq.true&select=provider,provider_model_id,priority,models!inner(public_name,owner_org_id,enabled)&models.owner_org_id=is.null&models.enabled=eq.true&limit=2000")
ours = {}
for r in rows:
    ours.setdefault(r["provider"], []).append((r["models"]["public_name"], r["provider_model_id"], r["priority"]))
for p in ("openai", "anthropic", "google", "bedrock"):
    check(len(ours.get(p, [])) >= 2, f"the catalog has {len(ours.get(p, []))} enabled {p} routes to check")

# ---- who is who: a platform admin and an ordinary user
admin_jwt, admin_id = supa.ensure_user("catalog-check-admin@gateway.local")
user_jwt, user_id = supa.ensure_user("catalog-check-user@gateway.local")
svc("DELETE", f"/rest/v1/platform_admins?user_id=eq.{admin_id}")
svc("POST", "/rest/v1/platform_admins", {"user_id": admin_id}, {"Prefer": "resolution=ignore-duplicates"})
svc("DELETE", f"/rest/v1/platform_admins?user_id=eq.{user_id}")


def set_lists(lists):
    st, _, raw = post(MOCK + "/_models", None, lists)
    assert st in (200, 204), (st, raw)


# ---- what each provider "offers": everything we have, except a few, plus a few we do not know
omit = {"openai": [ours["openai"][0][1]], "anthropic": [ours["anthropic"][-1][1]], "google": [ours["google"][0][1]], "bedrock": [ours["bedrock"][0][1], ours["bedrock"][-1][1]]}
dated_src = ours["openai"][1][1] if len(ours["openai"]) > 1 else None  # offered only as a dated id: found_as, not broken
lists = {}
for p in omit:
    ids = [r[1] for r in ours[p] if r[1] not in omit[p]]
    if p == "openai" and dated_src:
        ids = [i + "-2025-08-07" if i == dated_src else i for i in ids]
    lists[p] = sorted(set(ids)) + [f"brand-new-{p}-model-1", f"brand-new-{p}-model-2", f"brand-new-{p}-model-3"]
set_lists(lists)
print("info: bedrock ids at the mock are paged 2 at a time:", sum(1 for i in lists["bedrock"] if i.startswith(("us.", "eu."))), "profiles")

# ---- 1. refused before any provider is called
st, b, _ = post(GW + "/admin/v1/catalog-check", None)
check(st == 401, f"no token is refused [{st}]")
st, b, raw = post(GW + "/admin/v1/catalog-check", user_jwt)
check(st == 403 and b["error"]["code"] == "forbidden", f"an ordinary user is refused (403) [{st}]")

# ---- 2. the real check
st, b, raw = post(GW + "/admin/v1/catalog-check", admin_jwt)
check(st == 200 and len(b["providers"]) == 4, f"a platform admin gets a report for 4 providers [{st}]")
res = {p["provider"]: p for p in b["providers"]}
for p, o in omit.items():
    got = sorted(m["provider_model_id"] for m in res[p]["missing"])
    want = sorted(set(o) - ({dated_src} if p == "openai" else set()))
    # a catalog id offered by two models of ours (duplicate ids) is reported once per route: compare as sets
    check(res[p]["status"] == "ok" and set(got) == set(want), f"{p}: exactly the omitted ids are 'not found at the provider' {sorted(set(got))}")
    extra = {e["id"] for e in res[p]["extra"]}
    check({f"brand-new-{p}-model-{i}" for i in (1, 2, 3)} <= extra and res[p]["extra_total"] == len(extra), f"{p}: the 3 unknown provider models are listed as not in our catalog [{res[p]['extra_total']}]")
    check(res[p]["checked"] == len(ours[p]), f"{p}: all {len(ours[p])} of our routes were compared [{res[p]['checked']}]")
if dated_src:
    fa = [f for f in res["openai"]["found_as"] if f["provider_model_id"] == dated_src]
    check(len(fa) >= 1 and fa[0]["found_as"] == dated_src + "-2025-08-07", f"openai: {dated_src} offered as a dated id is 'found as', not broken")
check(dated_src is None or all(m["provider_model_id"] != dated_src for m in res["openai"]["missing"]), "openai: the dated variant is not in the missing list")
check(not any(i.endswith("-2025-08-07") for i in [e["id"] for e in res["openai"]["extra"]]), "openai: the matched dated id is not also an extra")
check(all(isinstance(res[p][k], list) for p in res for k in ("missing", "found_as", "extra", "differs", "notes")), "every list is a JSON list, never null")
check("PLATFORM" not in raw and "api_key" not in raw.lower() and "authorization" not in raw.lower(), "the report contains no key material")

# ---- 3. the second call after the mock offers everything: nothing is missing
set_lists({p: [r[1] for r in ours[p]] for p in omit})
st, b, raw = post(GW + "/admin/v1/catalog-check", admin_jwt)
res = {p["provider"]: p for p in b["providers"]}
check(st == 200 and all(res[p]["missing"] == [] and res[p]["extra_total"] == 0 for p in res), "when every id is offered, nothing is missing and nothing is extra")

# ---- 4. statuses: rejected platform key, no platform key
set_lists({p: [r[1] for r in ours[p]] for p in omit})
st, b, raw = post(GW2 + "/admin/v1/catalog-check", admin_jwt)
res = {p["provider"]: p for p in b["providers"]} if st == 200 else {}
check(st == 200 and res.get("anthropic", {}).get("status") == "auth_failed", f"a rejected platform key is reported as auth_failed [{res.get('anthropic', {}).get('status')}]")
check(res.get("google", {}).get("status") == "no_credentials", f"a provider without a platform key is no_credentials [{res.get('google', {}).get('status')}]")
check(res.get("openai", {}).get("status") == "ok" and res.get("bedrock", {}).get("status") == "ok", "the healthy providers are still checked")
check("BADKEY" not in raw, "the rejected key is not echoed")

# ---- 5. the rate limit (3 successful checks a minute per gateway; two were used above on GW)
st, b, _ = post(GW + "/admin/v1/catalog-check", admin_jwt)
check(st == 200, f"the third check within a minute is allowed [{st}]")
st, b, _ = post(GW + "/admin/v1/catalog-check", admin_jwt)
check(st == 429 and b["error"]["code"] == "rate_limited", f"the fourth is rate limited [{st}]")

svc("DELETE", f"/rest/v1/platform_admins?user_id=eq.{admin_id}")
print("\ncatalog check e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
