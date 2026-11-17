"""Module 3.3c: model selection over HTTP (real gateway, Supabase RLS, Redis; ClickHouse columns if running).

GATEWAY_URL: a gateway with KEY_CACHE_TTL_SECONDS=1 (settings changed in the database are picked up within a second).
Covers the spec's worked examples that do not need the auto router (1 locked agent, 3 project default, 6 not allowed),
plus rules, X-Agent, "@name", errors, a dashboard change taking effect, and the log columns."""
import os, sys, time, json, subprocess, urllib.request
import openai
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
BIN = os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")
WAIT = float(os.environ.get("KEY_CACHE_WAIT", "1.6"))
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


jwt, org, proj = supa.owner_setup("selection-e2e@gateway.local", "selection-e2e")
# start clean: this owner's agents and rules from earlier runs
supa.as_user(jwt, "DELETE", f"/rest/v1/model_rules?org_id=eq.{org}")
supa.as_user(jwt, "DELETE", f"/rest/v1/model_profiles?org_id=eq.{org}")
supa.as_user(jwt, "PATCH", f"/rest/v1/projects?id=eq.{proj}", {"routing_settings": {"default_model": "gpt-5", "unknown_to_default": False}})


def post(path, body):
    st, rows = supa.as_user(jwt, "POST", f"/rest/v1/{path}", body, {"Prefer": "return=representation"})
    assert st == 201, (path, st, rows)
    return rows[0]


bot = post("model_profiles", {"org_id": org, "name": "support-bot", "mode": "specific", "fixed_model": "claude-haiku-5-5", "locked": True})
writer = post("model_profiles", {"org_id": org, "name": "writer", "mode": "specific", "fixed_model": "claude-sonnet-5-5"})
post("model_rules", {"org_id": org, "scope": "project", "scope_id": proj, "pattern": "gpt-4o*", "action": "model", "target": "gpt-5-mini"})

bot_secret, bot_kid = supa.new_key(jwt, org, proj, "selection-bot")
st, _ = supa.as_user(jwt, "PATCH", f"/rest/v1/api_keys?id=eq.{bot_kid}", {"profile_id": bot["id"]})
assert st in (200, 204), st
plain_secret, plain_kid = supa.new_key(jwt, org, proj, "selection-plain")
narrow_secret, _ = supa.new_key(jwt, org, proj, "selection-narrow", {"allowed_models": ["gpt-5-mini"]})


def chat(secret, model, agent=None):
    c = openai.OpenAI(base_url=GW + "/v1", api_key=secret, max_retries=0)
    hdr = {"X-Agent": agent} if agent else {}
    try:
        raw = c.chat.completions.with_raw_response.create(model=model, messages=[{"role": "user", "content": "[[mock:words=2]] hi"}], extra_headers=hdr)
        return 200, raw.headers, None
    except openai.APIStatusError as e:
        return e.status_code, e.response.headers, (e.body or {})


# spec example 1: a locked agent on the key replaces the model in the code
st, h, _ = chat(bot_secret, "gpt-4o")
check(st == 200 and h["x-model-used"] == "claude-haiku-5-5" and h["x-agent"] == "support-bot" and h["x-selection-reason"] == "agent support-bot is locked",
      f"spec example 1: locked agent -> claude-haiku-5-5 [{st} {h.get('x-model-used')} / {h.get('x-selection-reason')}]")
# spec example 3: "default" -> the project default
st, h, _ = chat(plain_secret, "default")
check(st == 200 and h["x-model-used"] == "gpt-5" and h["x-selection-mode"] == "default" and h["x-selection-reason"] == "project default",
      f"spec example 3: default -> project default gpt-5 [{st} {h.get('x-model-used')}]")
# spec example 6: a model the key may not use is a 403, never swapped
st, h, body = chat(narrow_secret, "claude-sonnet-5-5")
check(st == 403 and body.get("code") == "model_not_allowed", f"spec example 6: not allowed -> 403 [{st}]")
# rules, X-Agent, @name
st, h, _ = chat(plain_secret, "gpt-4o-2024-08-06")
check(st == 200 and h["x-model-used"] == "gpt-5-mini" and h["x-selection-reason"].startswith("rule "), f"project rule gpt-4o* -> gpt-5-mini [{st} {h.get('x-model-used')}]")
st, h, _ = chat(plain_secret, "default", agent="writer")
check(st == 200 and h["x-model-used"] == "claude-sonnet-5-5" and h["x-agent"] == "writer", f"X-Agent: writer, default -> the agent's model [{st} {h.get('x-model-used')}]")
st, h, _ = chat(plain_secret, "gpt-5-mini", agent="writer")
check(st == 200 and h["x-model-used"] == "gpt-5-mini", "an unlocked agent does not override an explicit model")
st, h, _ = chat(plain_secret, "@support-bot")
check(st == 200 and h["x-model-used"] == "claude-haiku-5-5" and h["x-agent"] == "support-bot", f"model \"@support-bot\" [{st} {h.get('x-model-used')}]")
# errors
st, _, body = chat(plain_secret, "gpt-5-mini", agent="nobody")
check(st == 400 and body.get("code") == "agent_not_found", f"unknown X-Agent -> 400 agent_not_found [{st}]")
st, h, _ = chat(plain_secret, "auto")
check(st == 200 and h["x-selection-mode"] == "auto", f"auto -> the auto router answers (details in auto_e2e.py) [{st} {h.get('x-selection-mode')}]")
st, _, body = chat(plain_secret, "gpt-9000")
check(st == 404 and body.get("code") == "model_not_found", "unknown model -> 404")

# a dashboard change takes effect after the key cache refresh: unlock the agent
st, _ = supa.as_user(jwt, "PATCH", f"/rest/v1/model_profiles?id=eq.{bot['id']}", {"locked": False})
time.sleep(WAIT)
st, h, _ = chat(bot_secret, "gpt-5-mini")
check(st == 200 and h["x-model-used"] == "gpt-5-mini" and h["x-agent"] == "support-bot", f"after unlocking, the code's model is used again [{h.get('x-model-used')}]")
# unknown_to_default switch
supa.as_user(jwt, "PATCH", f"/rest/v1/projects?id=eq.{proj}", {"routing_settings": {"default_model": "gpt-5", "unknown_to_default": True}})
time.sleep(WAIT)
st, h, _ = chat(plain_secret, "gpt-9000")
check(st == 200 and h["x-model-used"] == "gpt-5" and h["x-selection-mode"] == "default", f"unknown model -> project default when the project allows it [{st}]")
supa.as_user(jwt, "PATCH", f"/rest/v1/projects?id=eq.{proj}", {"routing_settings": {}})

# ---- log columns ----
try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    print("skip: ClickHouse is not running - selection log columns not checked")
    sys.exit(1 if fails else 0)
w = subprocess.Popen([BIN], env={**os.environ, "WORKER_ID": "selection", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
row = None
try:
    end = time.time() + 25
    while time.time() < end and not row:
        q = urllib.request.Request(CH + "/", data=(f"SELECT agent, selection_mode, selection_reason, model, model_requested FROM gateway.requests "
                                                   f"WHERE key_id = '{bot_kid}' AND model_requested = 'gpt-4o' LIMIT 1 FORMAT JSONEachRow").encode(), method="POST")
        out = urllib.request.urlopen(q, timeout=10).read().decode().strip()
        row = json.loads(out) if out else None
        if not row:
            time.sleep(0.5)
finally:
    w.terminate(); w.wait()
check(row == {"agent": "support-bot", "selection_mode": "specific", "selection_reason": "agent support-bot is locked", "model": "claude-haiku-5-5", "model_requested": "gpt-4o"},
      f"the request log records agent, mode and reason: {row}")
print("selection e2e:", "FAILED" if fails else "all passed")
sys.exit(1 if fails else 0)
