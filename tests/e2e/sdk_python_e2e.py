"""The qantuslab Python SDK (I4) against a real gateway on the mock LLM: every feature is used the way a customer would, through real keys, a real
agent and a real stored prompt made by a real owner, and the typed errors are provoked with real budgets, rate limits and allow-lists.
GATEWAY_URL: a gateway on the MOCK LLM (default http://localhost:8086; not one in real-Azure mode). CLICKHOUSE_URL is used to check that tags were logged
(skipped when ClickHouse is not running). Run with the e2e venv (openai, httpx)."""
import os, sys, json, time, urllib.request, urllib.parse
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "sdk", "python", "src"))
import supa
import qantuslab
from qantuslab import (AgentNotFound, AuthError, BudgetExceeded, Gateway, ModelNotAllowed, PromptNotFound, RateLimited)

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086").rstrip("/")
CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
WAIT = float(os.environ.get("KEY_CACHE_WAIT", "2.2"))
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


run = str(time.time_ns())[-8:]
AGENT, SLUG = f"sdk-bot-{run}", f"sdk-reply-{run}"
jwt, org, proj = supa.owner_setup("sdk-e2e@gateway.local", "sdk-e2e")
svc = supa.service


def rest(method, path, body=None):
    st, d = supa.as_user(jwt, method, "/rest/v1/" + path, body, {"Prefer": "return=representation"})
    assert st in (200, 201, 204), (st, d)
    return d


def ch_tags(request_id):
    """The tags ClickHouse logged for a request (waits for the log worker), or None when ClickHouse is not running."""
    try:
        urllib.request.urlopen(CH + "/ping", timeout=2)
    except Exception:
        return None
    for _ in range(30):
        q = f"SELECT toJSONString(tags) FROM gateway.requests WHERE request_id = '{request_id}' LIMIT 1 FORMAT TSV"
        out = urllib.request.urlopen(urllib.request.Request(CH + "/", data=q.encode(), method="POST"), timeout=10).read().decode().strip()
        if out:
            return json.loads(out)
        time.sleep(0.5)
    return {}


created = {"agent": None, "prompt": None}
try:
    secret, kid = supa.new_key(jwt, org, proj, "sdk")
    created["agent"] = rest("POST", "model_profiles", {"org_id": org, "name": AGENT, "mode": "specific", "fixed_model": "gpt-5-mini"})[0]["id"]
    p = rest("POST", "prompts", {"org_id": org, "project_id": proj, "slug": SLUG})[0]
    created["prompt"] = p["id"]
    v = rest("POST", "prompt_versions", {"org_id": org, "prompt_id": p["id"], "default_model": "gpt-5-mini", "messages": [{"role": "system", "content": "Help {{customer}} in a {{tone}} tone."}]})[0]
    rest("POST", "prompt_labels", {"org_id": org, "prompt_id": p["id"], "label": "production", "version_id": v["id"]})
    tasks = ["qa", "other", "summarization", "extraction", "classification", "code", "reasoning", "creative", "rewriting", "translation"]
    svc("DELETE", f"/rest/v1/model_task_scores?org_id=eq.{org}")
    svc("POST", "/rest/v1/model_task_scores", [{"org_id": org, "model": m, "task": t, "quality": q, "tenant_quality": q, "samples": 60, "sources": {"evals": 60}}
                                               for t in tasks for m, q in {"gpt-5": 0.93, "gpt-5-mini": 0.92, "gpt-5-nano": 0.90}.items()])
    time.sleep(WAIT)
    gw = Gateway(api_key=secret, base_url=GW)

    # ---- the basics
    who = gw.whoami()
    check(isinstance(who, dict) and who, f"whoami answers ({list(who)[:4]})")
    ms = gw.models()
    check("gpt-5-mini" in ms, f"models lists what the key may use ({len(ms)} models)")
    a = gw.chat("Say hello in five words.", model="gpt-5-mini")
    g = a.gateway
    check(a.text.startswith("Mock reply") and a.id.startswith("req_") and g.model_used and g.provider, f"chat: text, request id and the gateway's details ({a!r})")
    check(g.cost_usd is not None and g.cost_usd > 0, f"the cost of the answer is known: ${g.cost_usd}")
    check(a.usage.total_tokens > 0, "usage is the OpenAI SDK's own")

    # ---- agent, stored prompt, goal
    a = gw.chat("Hi", agent=AGENT)
    check(a.text.startswith("Mock reply") and a.gateway.model_used == "gpt-5-mini" and a.gateway.agent == AGENT, f"agent=: the agent answers with its model ({a.gateway.model_used}, agent {a.gateway.agent!r})")
    a = gw.chat(prompt=f"{SLUG}@production", variables={"customer": "Ana", "tone": "formal"})
    check("Help Ana in a formal tone." in a.text and a.gateway.prompt_version == 1, f"prompt= with variables and NO messages: rendered by the gateway, version {a.gateway.prompt_version} ({a.text[:70]!r})")
    a = gw.chat("Hi", prompt=SLUG, variables={"customer": "Bo", "tone": "kind"})
    check("Help Bo in a kind tone." in a.text, "prompt= plus your own message")
    a = gw.chat("Hello", goal="cost")
    check(a.text.startswith("Mock reply") and a.gateway.model_used and a.gateway.model_used != "auto", f"goal='cost' picks a real model automatically ({a.gateway.model_used}, mode {a.gateway.selection_mode!r})")

    # ---- tags reach the log
    a = gw.chat("Tag me", model="gpt-5-mini", tags={"customer": "acme", "feature": "sdk-e2e"})
    t = ch_tags(a.id)
    check(t is None or (t.get("customer") == "acme" and t.get("feature") == "sdk-e2e"), "tags were logged" + (" (ClickHouse not running: skipped)" if t is None else f": {t}"))

    # ---- streaming
    s = gw.chat("Stream five words please", model="gpt-5-mini", stream=True)
    pieces = list(s)
    check(len(pieces) > 1 and s.text == "".join(pieces) and s.text.startswith("Mock reply") and s.id.startswith("req_"), f"stream: {len(pieces)} pieces, text and request id ({s.text[:30]!r})")

    # ---- feedback round trip
    a = gw.chat("Rate this", model="gpt-5-mini")
    fb = gw.feedback(a, good=False, comment="not helpful")
    st, got = supa.http("GET", f"{GW}/v1/feedback/{a.id}", {"Authorization": f"Bearer {secret}"})
    check(st == 200 and got["data"][0]["rating"] == "down" and got["data"][0]["comment"] == "not helpful", f"feedback(answer, good=False) is stored and readable ({fb.get('rating')})")
    fb = gw.feedback(a.id, good=True)
    st, got = supa.http("GET", f"{GW}/v1/feedback/{a.id}", {"Authorization": f"Bearer {secret}"})
    check(fb.get("rating") == "up" and len(got["data"]) == 1 and got["data"][0]["rating"] == "up", "feedback(request_id, good=True) replaces the earlier rating (one row)")
    try:
        gw.feedback("req_000000000000000000000000", good=True)
        check(False, "feedback for an unknown request must fail")
    except qantuslab.NotFound as e:
        check(e.status == 404 and e.code == "request_not_found", f"feedback for an unknown request raises NotFound ({e.code})")

    # ---- typed errors, from real limits
    try:
        Gateway(api_key="gw_live_" + "0" * 48, base_url=GW, max_retries=0).chat("Hi", model="gpt-5-mini")
        check(False, "a wrong key must fail")
    except AuthError as e:
        check(e.status == 401 and not secret in str(e), f"wrong key -> AuthError (401, request {e.request_id!r})")
    try:
        gw.chat("Hi", prompt="no-such-prompt-" + run)
        check(False, "an unknown prompt must fail")
    except PromptNotFound as e:
        check(e.status == 404, f"unknown prompt -> PromptNotFound ({e})")
    try:
        gw.chat("Hi", agent="no-such-agent-" + run)
        check(False, "an unknown agent must fail")
    except AgentNotFound as e:
        check(e.status == 400, f"unknown agent -> AgentNotFound ({e})")

    k2, _ = supa.new_key(jwt, org, proj, "sdk-allow", {"allowed_models": ["gpt-5-mini"]})
    k3, _ = supa.new_key(jwt, org, proj, "sdk-rpm", {"rpm": 3})
    k4, _ = supa.new_key(jwt, org, proj, "sdk-budget", {"monthly_budget_usd": 0.01})
    time.sleep(WAIT)
    try:
        Gateway(api_key=k2, base_url=GW, max_retries=0).chat("Hi", model="gpt-5")
        check(False, "a model outside the allow-list must fail")
    except ModelNotAllowed as e:
        check(e.status == 403 and e.code == "model_not_allowed", f"model outside the allow-list -> ModelNotAllowed ({e.code})")
    g3 = Gateway(api_key=k3, base_url=GW, max_retries=0)
    err = None
    for _ in range(6):
        try:
            g3.chat("Hi", model="gpt-5-mini")
        except RateLimited as e:
            err = e
            break
    check(err is not None and err.status == 429 and err.retry_after is not None and 0 < err.retry_after <= 60 and err.limit_type == "requests", f"rpm 3 -> RateLimited with retry_after={getattr(err, 'retry_after', None)} ({getattr(err, 'limit_type', '')})")
    g4 = Gateway(api_key=k4, base_url=GW, max_retries=0)
    err, n = None, 0
    for _ in range(60):
        try:
            g4.chat("[[mock:words=500]] go", model="gpt-5-mini", max_tokens=600)
            n += 1
        except BudgetExceeded as e:
            err = e
            break
    now = __import__("datetime").datetime.now(__import__("datetime").timezone.utc)
    check(err is not None and err.status == 402 and err.period == "monthly" and err.resets_at is not None and err.resets_at > now,
          f"monthly $0.01 -> BudgetExceeded after {n} requests, scope {getattr(err, 'scope', '')!r}, resets at {getattr(err, 'resets_at', None)}")
    check("Monthly budget" in str(err) and err.request_id.startswith("req_"), f"the message is readable and carries the request id: {str(err)[:100]}")
finally:
    if created["agent"]:
        svc("DELETE", f"/rest/v1/model_profiles?id=eq.{created['agent']}")
    if created["prompt"]:
        svc("DELETE", f"/rest/v1/prompts?id=eq.{created['prompt']}")
    svc("DELETE", f"/rest/v1/model_task_scores?org_id=eq.{org}")
    svc("DELETE", f"/rest/v1/feedback?project_id=eq.{proj}")

print("sdk python e2e: " + ("ALL PASSED" if fails == 0 else f"{fails} FAILED"))
sys.exit(1 if fails else 0)
