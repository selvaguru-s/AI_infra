"""Small helpers for e2e tests that talk to the REAL Supabase project (Auth + PostgREST)."""
import os, json, urllib.request, urllib.error

SB = os.environ["SUPABASE_URL"].rstrip("/")
PUB, SEC = os.environ["SUPABASE_PUBLISHABLE_KEY"], os.environ["SUPABASE_SECRET_KEY"]
PW = "E2e-Passw0rd-fixed-9x"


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


def owner_setup(email="byok-e2e@gateway.local", project="limits-e2e"):
    """Returns (jwt, org_id, project_id) for a real owner, creating the project if needed."""
    jwt, uid = ensure_user(email)
    st, rows = as_user(jwt, "GET", f"/rest/v1/org_members?user_id=eq.{uid}&role=eq.owner&select=org_id&limit=1")
    org = rows[0]["org_id"]
    st, rows = as_user(jwt, "GET", f"/rest/v1/projects?org_id=eq.{org}&name=eq.{project}&select=id")
    if rows:
        return jwt, org, rows[0]["id"]
    st, rows = as_user(jwt, "POST", "/rest/v1/projects", {"org_id": org, "name": project}, {"Prefer": "return=representation"})
    return jwt, org, rows[0]["id"]


def new_key(jwt, org, proj, name, settings=None):
    """Creates a gateway API key with the given settings. Returns (secret, id)."""
    st, rows = as_user(jwt, "POST", "/rest/v1/rpc/create_api_key",
                       {"p_org": org, "p_project": proj, "p_name": name, "p_environment": "live", "p_settings": settings or {}})
    assert st == 200, (st, rows)
    return rows[0]["secret"], rows[0]["id"]
