"""Catalog admin end to end (session B): what a platform admin does through the admin functions reaches the REAL gateway.
Real Supabase (Auth, platform_admins, the new functions and history) + a gateway with CATALOG_REFRESH_SECONDS=1 whose Azure resources all point at the mock.
GATEWAY_URL: that gateway (azure-openai and azure-e2eadmin both on the mock; the azure-e2eadmin provider ROW does not exist when the gateway starts). GATEWAY_KEY: a gateway API key."""
import os, sys, time, json, urllib.request, urllib.error
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8101")
KEY = os.environ["GATEWAY_KEY"]
MODEL, ALIAS = "e2e-gw-model", "e2e-gw-nickname"
fails = 0
STARTED = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def chat(model=MODEL):
    req = urllib.request.Request(GW + "/v1/chat/completions", data=json.dumps({"model": model, "messages": [{"role": "user", "content": "hi"}], "max_tokens": 8}).encode(), method="POST",
                                 headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json"})
    try:
        r = urllib.request.urlopen(req, timeout=30)
        return r.status, {k.lower(): v for k, v in r.headers.items()}
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}


def until(cond, what, secs=25):
    end = time.time() + secs
    last = None
    while time.time() < end:
        last = cond()
        if last:
            return last
        time.sleep(0.5)
    print("info: gave up waiting for:", what)
    return last


def svc(method, path, body=None, extra=None):
    st, out = supa.service(method, path, body, extra)
    assert st < 300, (method, path, st, out)
    return out


def cleanup():
    svc("DELETE", f"/rest/v1/model_aliases?alias=eq.{ALIAS}")
    m = svc("GET", f"/rest/v1/models?public_name=eq.{MODEL}&owner_org_id=is.null&select=id")
    if m:
        svc("DELETE", f"/rest/v1/model_routes?model_id=eq.{m[0]['id']}")
        svc("DELETE", f"/rest/v1/models?id=eq.{m[0]['id']}")
    svc("DELETE", "/rest/v1/providers?id=eq.azure-e2eadmin")   # the resource this test adds (its routes were deleted with the model above)
    # the history is permanent by design; this test's own entries are removed so a real admin never sees them
    svc("DELETE", f"/rest/v1/catalog_changes?label=like.{MODEL}*")
    svc("DELETE", f"/rest/v1/catalog_changes?label=like.{ALIAS}*")
    # the new resource and its switch-off/on of step 5 (provider entries are labelled by display name, so only this run's entries are removed)
    svc("DELETE", f"/rest/v1/catalog_changes?entity=eq.provider&row_id=eq.azure-e2eadmin&at=gte.{STARTED}")


admin_jwt, admin_id = supa.operator_session("catalog-admin-e2e@gateway.local")  # P3b: operators need a 2FA-verified session
user_jwt, user_id = supa.ensure_user("catalog-admin-e2e-user@gateway.local")
cleanup()
svc("DELETE", f"/rest/v1/platform_admins?user_id=eq.{admin_id}")
svc("POST", "/rest/v1/platform_admins", {"user_id": admin_id}, {"Prefer": "resolution=ignore-duplicates"})
svc("DELETE", f"/rest/v1/platform_admins?user_id=eq.{user_id}")


def rpc(fn, body, jwt=None):
    return supa.as_user(jwt or admin_jwt, "POST", f"/rest/v1/rpc/{fn}", body)


try:
    # ---- 0. an ordinary user cannot do any of it
    st, out = rpc("platform_save_provider", {"p_id": "evil", "p_data": {"display_name": "Evil"}}, user_jwt)
    check(st in (401, 403) and "platform admins only" in json.dumps(out), f"an ordinary user cannot save a provider [{st}]")
    st, out = rpc("platform_list_catalog", {}, user_jwt)
    check(st in (401, 403), f"nor read the admin catalog [{st}]")

    # ---- 1a. an operator adds a SECOND AZURE RESOURCE while the gateway runs (no restart: the gateway registers it on its next refresh)
    st, p = rpc("platform_save_provider", {"p_id": "azure-e2eadmin", "p_data": {"display_name": "Azure e2e admin resource", "adapter": "azure"}})
    check(st == 200 and p["adapter"] == "azure" and p["kind"] == "built-in", f"an operator creates an Azure resource as a provider [{st}]")

    # ---- 1. create a model and two offers through the admin functions
    st, m = rpc("platform_save_model", {"p_name": MODEL, "p_data": {"display_name": "E2E Gateway Model", "vendor": "E2E", "context_length": 8000, "capabilities": {"chat": True, "streaming": True}}})
    check(st == 200 and m["public_name"] == MODEL, f"a model is created [{st}]")
    st, r1 = rpc("platform_save_route", {"p_route": None, "p_data": {"model": MODEL, "provider": "azure-openai", "provider_model_id": "gpt-5-mini", "input_price": 0.25, "output_price": 2}})
    st2, r2 = rpc("platform_save_route", {"p_route": None, "p_data": {"model": MODEL, "provider": "azure-e2eadmin", "provider_model_id": "e2e-gw-v1", "input_price": 1, "output_price": 3, "region": "us"}})
    check(st == 200 and st2 == 200 and r1["priority"] == 1 and r2["priority"] == 2, "two offers are added in failover order (Azure resource A 1, resource B 2)")

    # ---- 2. the gateway picks the new model up on its own (1 s refresh) and serves it from the FIRST offer
    got = until(lambda: (lambda s, h: h.get("x-gateway-provider") if s == 200 else None)(*chat()), "the gateway to serve the new model")
    check(got == "azure-openai", f"the gateway serves the new model from the first offer (Azure resource A) [{got}]")

    # ---- 3. reorder: resource B first
    st, out = rpc("platform_reorder_routes", {"p_model": MODEL, "p_route_ids": [r2["id"], r1["id"]]})
    check(st == 200 and out[0]["provider"] == "azure-e2eadmin", f"the order is changed [{st}]")
    got = until(lambda: (lambda s, h: h.get("x-gateway-provider") if s == 200 and h.get("x-gateway-provider") == "azure-e2eadmin" else None)(*chat()), "the gateway to follow the new order")
    check(got == "azure-e2eadmin", f"the gateway now tries resource B first [{got}]")

    # ---- 4. switch the resource B offer off: back to resource A
    st, _ = rpc("platform_save_route", {"p_route": r2["id"], "p_data": {"enabled": False}})
    got = until(lambda: (lambda s, h: h.get("x-gateway-provider") if s == 200 and h.get("x-gateway-provider") == "azure-openai" else None)(*chat()), "the gateway to stop using the switched-off offer")
    check(st == 200 and got == "azure-openai", f"a switched-off offer is no longer served [{got}]")
    rpc("platform_save_route", {"p_route": r2["id"], "p_data": {"enabled": True}})

    # ---- 5. switch a PROVIDER off: resource B is first in the order, so its offers vanish for the gateway and resource A serves
    got = until(lambda: (lambda s, h: h.get("x-gateway-provider") if s == 200 and h.get("x-gateway-provider") == "azure-e2eadmin" else None)(*chat()), "resource B to serve again")
    check(got == "azure-e2eadmin", f"with the resource B offer back on it is first again [{got}]")
    st, _ = rpc("platform_save_provider", {"p_id": "azure-e2eadmin", "p_data": {"enabled": False}})
    got = until(lambda: (lambda s, h: h.get("x-gateway-provider") if s == 200 and h.get("x-gateway-provider") == "azure-openai" else None)(*chat()), "the gateway to drop the switched-off provider")
    check(st == 200 and got == "azure-openai", f"a switched-off provider is skipped by the gateway [{got}]")
    st, cat = supa.service("POST", "/rest/v1/rpc/model_catalog", {})
    check(st == 200 and not any(r["provider"] == "azure-e2eadmin" for r in cat), "and hidden from the public catalog")
    rpc("platform_save_provider", {"p_id": "azure-e2eadmin", "p_data": {"enabled": True}})
    got = until(lambda: (lambda s, h: h.get("x-gateway-provider") if s == 200 and h.get("x-gateway-provider") == "azure-e2eadmin" else None)(*chat()), "resource B to come back")
    check(got == "azure-e2eadmin", f"switching the provider back on restores its offers [{got}]")

    # ---- 6. aliases: a switched-off alias stops resolving
    st, a = rpc("platform_save_alias", {"p_alias": ALIAS, "p_model": MODEL, "p_enabled": True})
    got = until(lambda: chat(ALIAS)[0] == 200, "the alias to resolve")
    check(st == 200 and got, "an alias resolves to the model")
    rpc("platform_save_alias", {"p_alias": ALIAS, "p_model": MODEL, "p_enabled": False})
    gone = until(lambda: chat(ALIAS)[0] in (400, 404), "the switched-off alias to stop resolving")
    check(gone, "a switched-off alias stops resolving")

    # ---- 7. history and undo
    st, ch = rpc("platform_list_changes", {"p_limit": 100})
    labels = [(c["entity"], c["action"]) for c in ch]
    check(st == 200 and ("route", "insert") in labels and ("model", "reorder") in labels and ("provider", "disable") in labels and ("alias", "disable") in labels, f"the history records the inserts, the reorder and the switch-offs [{len(ch)} entries]")
    mine = [c for c in ch if c["label"].startswith(MODEL)]
    check(len(mine) >= 4 and all(c["actor_email"] == "catalog-admin-e2e@gateway.local" for c in mine), f"every entry names the admin who made the change [{len(mine)} entries]")
    st, upd = rpc("platform_save_route", {"p_route": r1["id"], "p_data": {"input_price": 9, "output_price": 9}})
    st, ch = rpc("platform_list_changes", {"p_limit": 5})
    last = next(c for c in ch if c["entity"] == "route" and c["row_id"] == r1["id"] and c["action"] == "update")
    st, out = rpc("platform_undo_change", {"p_id": last["id"]})
    row = svc("GET", f"/rest/v1/model_routes?id=eq.{r1['id']}&select=input_price,output_price")[0]
    check(st == 200 and float(row["input_price"]) == 0.25 and float(row["output_price"]) == 2, f"undo restores the prices [{st}]")
    st, out = rpc("platform_undo_change", {"p_id": last["id"]})   # that change was already undone: the row changed again since
    check(st >= 400 and "changed again" in json.dumps(out), f"a change that is no longer the newest cannot be undone again [{st}]")
finally:
    cleanup()
    svc("DELETE", f"/rest/v1/platform_admins?user_id=eq.{admin_id}")

print("\ncatalog admin e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
