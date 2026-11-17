"""Stored prompts end to end (module 3.7b): real Supabase tables written by a real owner, the gateway renders them.
GATEWAY_URL: gateway with a 1 s key cache and PROMPT_LABEL_TTL_SECONDS=1."""
import os, sys, time, json
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


jwt, org, proj = supa.owner_setup(project="prompts-e2e")
_, _, proj2 = supa.owner_setup(project="prompts-e2e-2")
secret, kid = supa.new_key(jwt, org, proj, "prompts")
secret2, _ = supa.new_key(jwt, org, proj2, "prompts-2")
run = str(time.time_ns())
slug = "greeter-" + run[-8:]


def rest(method, path, body=None, prefer=True):
    st, d = supa.as_user(jwt, method, "/rest/v1/" + path, body, {"Prefer": "return=representation"} if prefer else None)
    assert st in (200, 201, 204), (st, d)
    return d


p = rest("POST", "prompts", {"org_id": org, "project_id": proj, "slug": slug})[0]
v1 = rest("POST", "prompt_versions", {"org_id": org, "prompt_id": p["id"], "messages": [{"role": "system", "content": "Greet {{name}} politely."}, {"role": "user", "content": "Say hello to {{name}} from {{city}}"}],
                                      "default_model": "gpt-5-mini", "params": {"max_tokens": 40}})[0]
v2 = rest("POST", "prompt_versions", {"org_id": org, "prompt_id": p["id"], "messages": [{"role": "user", "content": "SECOND VERSION for {{name}}"}], "default_model": "gpt-5-mini"})[0]
check((v1["version"], v2["version"]) == (1, 2), "the database numbers the versions 1 and 2")
rest("POST", "prompt_labels", {"org_id": org, "prompt_id": p["id"], "label": "production", "version_id": v1["id"]})
rest("POST", "prompt_labels", {"org_id": org, "prompt_id": p["id"], "label": "staging", "version_id": v2["id"]})
time.sleep(1.8)


import urllib.request, urllib.error


def post(key, body, headers=None):
    req = urllib.request.Request(GW + "/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json", "Authorization": "Bearer " + key, **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, dict(r.headers), json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), json.loads(e.read() or b"{}")


def ask(prompt=None, key=secret, headers=None, **extra):
    return post(key, ({"prompt": prompt} if prompt is not None else {}) | extra, headers)


def text(r):
    return (r[2].get("choices") or [{}])[0].get("message", {}).get("content", "") if r[0] == 200 else ""


def ver(r):
    return {k.lower(): v for k, v in r[1].items()}.get("x-gateway-prompt-version")


r = ask({"id": slug, "variables": {"name": "Ana", "city": "Pune"}})
check(r[0] == 200 and ver(r) == "1" and "Say hello to Ana from Pune" in text(r), f"production label renders v1 with the variables, model from the version: {text(r)[:60]!r}")
r = ask({"id": slug, "label": "staging", "variables": {"name": "Ana"}})
check(ver(r) == "2" and "SECOND VERSION for Ana" in text(r), "label staging renders v2")
r = ask({"id": slug, "version": 1, "variables": {"name": "Bo", "city": "Oslo"}})
check(ver(r) == "1" and "from Oslo" in text(r), "an explicit version works")
r = ask(headers={"x-gateway-prompt": f"{slug}@2"}, prompt_variables={"name": "Cy"}, messages=[{"role": "user", "content": "extra turn"}])
check(r[0] == 200 and ver(r) == "2" and "extra turn" in text(r), "header form slug@2 with prompt_variables works (a missing variable would be a 400) and request messages are appended")
r = ask({"id": slug, "variables": {"name": "Ana", "city": "Pune"}}, model="gpt-5")
check(r[0] == 200 and r[2]["model"].startswith("gpt-5") and "mini" not in r[2]["model"], "a model in the request overrides the version's default model")
r = ask({"id": slug, "variables": {"name": "Ana"}})
check(r[0] == 400 and "city" in json.dumps(r[2]), "missing variable -> 400 naming it")
r = ask({"id": "does-not-exist"})
check(r[0] == 404, "unknown prompt -> 404")
r = ask({"id": slug, "variables": {"name": "Ana", "city": "Pune"}}, key=secret2)
check(r[0] == 404, "a key of another project of the same org cannot use the prompt (404)")


def wait_version(want):
    deadline, seen = time.time() + 10, None
    while time.time() < deadline:
        seen = ver(ask({"id": slug, "variables": {"name": "Ana", "city": "Pune"}}))
        if seen == want:
            break
        time.sleep(0.4)
    return seen


# promote v2 to production: requests follow within one refresh (label TTL 1 s)
rest("PATCH", f"prompt_labels?prompt_id=eq.{p['id']}&label=eq.production", {"version_id": v2["id"]}, prefer=False)
check(wait_version("2") == "2", "promote: production now serves v2 within one refresh")
rest("PATCH", f"prompt_labels?prompt_id=eq.{p['id']}&label=eq.production", {"version_id": v1["id"]}, prefer=False)
check(wait_version("1") == "1", "rollback: production serves v1 again")

# the request log carries prompt id and version (needs ClickHouse; the log worker moves the rows from the temporary Postgres log)
import subprocess
CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    print("skip: ClickHouse is not running - log check not run")
    sys.exit(1 if fails else 0)
w = subprocess.Popen([os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")], env={**os.environ, "WORKER_ID": "prompts", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    q = f"SELECT count() FROM gateway.requests WHERE org_id = '{org}' AND prompt_id = '{p['id']}' AND prompt_version IN (1, 2)"
    n, end = 0, time.time() + 30
    while time.time() < end and n < 5:
        n = int(urllib.request.urlopen(urllib.request.Request(CH + "/", q.encode()), timeout=30).read() or 0)
        if n < 5:
            time.sleep(1)
finally:
    w.terminate(); w.wait()
check(n >= 5, f"the request log has prompt_id and prompt_version ({n} rows)")
sys.exit(1 if fails else 0)
