"""Self-hosted (vLLM) provider (Phase 5, F11): a customer's own model served by a selfhost provider through the gateway, with a mock vLLM server.
Usage: selfhost_e2e.py create   catalog rows: provider selfhost-mock (adapter selfhost) and a PRIVATE model selfhost-bot-v1 of org A with a route on it
       selfhost_e2e.py          the checks (needs the gateway started AFTER `create`, with SELFHOST_MOCK_API_KEY/_BASE_URL, and GATEWAY_URL, MOCK_SELFHOST)
       selfhost_e2e.py delete   removes the rows again (and their catalog_changes history)"""
import json, os, sys, time, urllib.request
import openai
import supa

PROV, MODEL, LORA = "selfhost-mock", "selfhost-bot-v1", "selfhost-bot-lora"
ORG_A_EMAIL, ORG_B_EMAIL = "selfhost-e2e-a@gateway.local", "selfhost-e2e-b@gateway.local"
VLLM_KEY_TAIL = os.environ.get("SELFHOST_KEY_TAIL", "vllm-key")[-8:]  # the mock tells us the last 8 characters of the key it was called with
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def delete():
    svc = supa.service
    st, rows = svc("GET", f"/rest/v1/models?public_name=eq.{MODEL}&select=id")
    for r in rows if isinstance(rows, list) else []:
        svc("DELETE", f"/rest/v1/model_routes?model_id=eq.{r['id']}")
        svc("DELETE", f"/rest/v1/models?id=eq.{r['id']}")
    svc("DELETE", f"/rest/v1/model_routes?provider=eq.{PROV}")
    svc("DELETE", f"/rest/v1/providers?id=eq.{PROV}")
    svc("DELETE", f"/rest/v1/catalog_changes?label=like.*{PROV}*")
    svc("DELETE", f"/rest/v1/catalog_changes?label=like.{MODEL}*")
    svc("DELETE", f"/rest/v1/catalog_changes?row_id=eq.{PROV}")


def create():
    delete()
    jwt, org, _ = supa.owner_setup(email=ORG_A_EMAIL, project="selfhost-e2e")
    st, _ = supa.service("POST", "/rest/v1/providers", {"id": PROV, "display_name": "Self-hosted mock", "badge": "SH", "kind": "built-in", "adapter": "selfhost", "enabled": True, "sort": 90})
    assert st in (200, 201), f"provider: {st}"
    st, rows = supa.service("POST", "/rest/v1/models", {"public_name": MODEL, "owner_org_id": org, "display_name": "Selfhost bot", "family": "e2e", "capabilities": {"chat": True, "streaming": True}, "fallback_model": "gpt-5-mini",
                                                         "context_length": 8192, "max_output_tokens": 1024, "enabled": True, "kind": "chat"}, {"Prefer": "return=representation"})
    assert st in (200, 201), f"model: {st} {rows}"
    st, rr = supa.service("POST", "/rest/v1/model_routes", {"model_id": rows[0]["id"], "provider": PROV, "provider_model_id": LORA, "priority": 1, "input_price": 0.1, "output_price": 0.2, "enabled": True, "verified_at": "2026-11-27T00:00:00Z"})
    assert st in (200, 201), f"route: {st} {rr}"
    print("selfhost fixture created: private model", MODEL, "on", PROV)


def stats(base):
    return json.load(urllib.request.urlopen(base + "/_stats"))


def run():
    GW, MOCK, MOCK_AZ = os.environ["GATEWAY_URL"], os.environ["MOCK_SELFHOST"], os.environ.get("MOCK_URL", "http://127.0.0.1:9001")
    jwt_a, org_a, proj_a = supa.owner_setup(email=ORG_A_EMAIL, project="selfhost-e2e")
    jwt_b, org_b, proj_b = supa.owner_setup(email=ORG_B_EMAIL, project="selfhost-e2e")
    key_a, _ = supa.new_key(jwt_a, org_a, proj_a, "selfhost-e2e")
    key_b, _ = supa.new_key(jwt_b, org_b, proj_b, "selfhost-e2e")
    A = openai.OpenAI(base_url=GW + "/v1", api_key=key_a, max_retries=0)
    B = openai.OpenAI(base_url=GW + "/v1", api_key=key_b, max_retries=0)

    def set_org(mode, fallback=False):
        st, _ = supa.as_user(jwt_a, "PATCH", f"/rest/v1/orgs?id=eq.{org_a}", {"credential_mode": mode, "byok_fallback_to_platform": fallback})
        assert st in (200, 204), st
        time.sleep(1.8)  # key and credential caches have 1 s TTLs

    def ask(client, model, text="[[mock:whoami]] hi", **kw):
        raw = client.chat.completions.with_raw_response.create(model=model, messages=[{"role": "user", "content": text}], **kw)
        return raw.parse(), raw.headers

    set_org("platform")
    time.sleep(2)  # the gateway's catalog refresh is 1 s
    s0 = stats(MOCK)
    r, h = ask(A, MODEL)
    text = r.choices[0].message.content
    # NOTE (for F12): the response's "model" field is whatever the provider returns (here the vLLM name), as it is for Azure today; F12 decides whether
    # to rewrite it or to name the vLLM adapter like the model. Not asserted here.
    check(h["x-gateway-provider"] == PROV, f"the own model is served by the self-hosted provider ({h['x-gateway-provider']})")
    check(f"[key={VLLM_KEY_TAIL}]" in text, f"the mock vLLM server was called with OUR key (Bearer), tail {VLLM_KEY_TAIL}: {text[-40:]}")
    s1 = stats(MOCK)
    check(s1["requests"] == s0["requests"] + 1 and s1["models"].get(LORA, 0) >= 1, f"the server saw the served model name {LORA!r}: {s1['models']}")
    check(h["x-gateway-credential"] == "platform", "the credential is the platform's")
    check(r.usage.prompt_tokens > 0 and r.usage.completion_tokens > 0, "usage is returned for billing")

    # streaming
    chunks = list(A.chat.completions.create(model=MODEL, messages=[{"role": "user", "content": "hi stream"}], stream=True, stream_options={"include_usage": True}))
    check(len(chunks) > 2 and chunks[-1].usage is not None and "".join(c.choices[0].delta.content or "" for c in chunks if c.choices).strip() != "", "streaming works through the self-hosted route and ends with usage")

    # a customer's own access mode never decides whose key a self-hosted server uses
    for mode, fb in (("byok", False), ("byok", True), ("hybrid", False)):
        set_org(mode, fb)
        r, h = ask(A, MODEL)
        check(h["x-gateway-provider"] == PROV and f"[key={VLLM_KEY_TAIL}]" in r.choices[0].message.content and h["x-gateway-credential"] == "platform",
              f"{mode} mode (fallback {fb}): the own model still works with the platform key")
    set_org("platform")

    # privacy: only the owner org can call or even list its own model
    try:
        ask(B, MODEL)
        check(False, "another org must not reach the private model")
    except openai.NotFoundError as e:
        check(e.status_code == 404, "another org calling the private model gets 404 (model not found)")
    except openai.APIStatusError as e:
        check(e.status_code in (400, 404), f"another org is refused ({e.status_code})")
    mine = [m.id for m in A.models.list()]
    theirs = [m.id for m in B.models.list()]
    check(MODEL in mine and MODEL not in theirs, "the model is in the owner's model list and not in another org's")

    # the public catalog is untouched: public models still go to Azure
    r, h = ask(A, "gpt-5-mini", "hi")
    check(h["x-gateway-provider"].startswith("azure"), f"a public model is still served by Azure ({h['x-gateway-provider']})")
    check(stats(MOCK)["requests"] == s1["requests"] + 4, "the self-hosted server only saw the own-model calls (1 stream + 3 modes)")

    # the database refuses to put a public model on a self-hosted provider
    st, rows = supa.service("GET", "/rest/v1/models?public_name=eq.gpt-5-mini&owner_org_id=is.null&select=id")
    st, b = supa.service("POST", "/rest/v1/model_routes", {"model_id": rows[0]["id"], "provider": PROV, "provider_model_id": "x", "priority": 99, "input_price": 1, "output_price": 1})
    check(st >= 400 and "customer's own model" in json.dumps(b), f"a public model cannot get a route on a self-hosted provider ({st})")

    # a customer cannot keep a key for it
    st, b = supa.as_user(jwt_a, "POST", "/rest/v1/rpc/create_provider_credential", {"p_org": org_a, "p_provider": PROV, "p_label": "x", "p_secret": "sk-x", "p_base_url": None})
    check(st >= 400, f"a customer cannot store a key for a self-hosted provider ({st})")

    # the server is down: the public model it replaces answers instead (a second gateway whose self-hosted server is a mock that always answers 500)
    DEAD = os.environ.get("GATEWAY_DEAD_URL")
    if DEAD:
        D = openai.OpenAI(base_url=DEAD + "/v1", api_key=key_a, max_retries=0)
        r, h = ask(D, MODEL)
        check(h["x-model-used"] == "gpt-5-mini" and h["x-gateway-provider"].startswith("azure") and "selfhost-mock=server_error" in h["x-gateway-route-trail"],
              f"with the server down the model it replaces answers ({h['x-model-used']}, trail {h['x-gateway-route-trail']})")
        r2 = D.chat.completions.create(model=MODEL, messages=[{"role": "user", "content": "hi"}], stream=True, stream_options={"include_usage": True})
        chunks = list(r2)
        check(len(chunks) > 2 and chunks[-1].usage is not None, "a stream falls back too")
        try:
            ask(openai.OpenAI(base_url=DEAD + "/v1", api_key=key_b, max_retries=0), MODEL)
            check(False, "another org still cannot reach the model, with the server down")
        except openai.NotFoundError:
            check(True, "another org still gets 404 for the private model, with the server down (no fallback leak)")

    # switching the provider off takes the own model's route away: the model it replaces answers, and the self-hosted server is never called
    supa.service("PATCH", f"/rest/v1/providers?id=eq.{PROV}", {"enabled": False})
    time.sleep(2.5)
    before = stats(MOCK)["requests"]
    r, h = ask(A, MODEL)
    check(h["x-model-used"] == "gpt-5-mini" and stats(MOCK)["requests"] == before,
          f"with the provider switched off the model it replaces answers ({h['x-model-used']}) and the server is not called")
    supa.service("PATCH", f"/rest/v1/providers?id=eq.{PROV}", {"enabled": True})


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "run"
    if cmd == "create":
        create()
    elif cmd == "delete":
        delete()
        print("selfhost fixture removed")
    else:
        try:
            run()
        finally:
            pass
        print("selfhost e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
        sys.exit(1 if fails else 0)
