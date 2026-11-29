"""Own-model requests (Phase 5, F8 + F10b): a real customer submits, a real operator quotes and moves it, the customer accepts (and is charged) and cancels
(and is refunded), another org sees nothing. Real Supabase (RLS, the status machine). The base models and the dataset are created by this script and removed afterwards."""
import sys, time
import supa

fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def rpc(jwt, fn, body):
    return supa.as_user(jwt, "POST", f"/rest/v1/rpc/{fn}", body)


def msg(body):
    return (body.get("message") if isinstance(body, dict) else str(body)) or ""


jwt, org, proj = supa.owner_setup(email="collect-e2e@gateway.local", project="own-model-e2e")
other_jwt, other_org, other_proj = supa.owner_setup(email="training-other-e2e@gateway.local", project="own-model-x")
op_jwt, op_uid = supa.operator_session("own-model-operator-e2e@gateway.local")  # P3b: operators need a 2FA-verified session
supa.service("DELETE", f"/rest/v1/platform_admins?user_id=eq.{op_uid}")
_, src_rows = supa.service("GET", "/rest/v1/models?owner_org_id=is.null&enabled=eq.true&select=public_name&order=public_name&limit=1")
SRC = src_rows[0]["public_name"]


def balance():
    st, b = supa.service("GET", f"/rest/v1/org_balances?org_id=eq.{org}&select=balance_micro")
    return int(b[0]["balance_micro"]) if b else 0


def set_balance(micro):
    """Put the org's credit at exactly this amount (a ledger adjustment; the ledger is append-only so the lines stay)."""
    diff = micro - balance()
    if diff:
        supa.service("POST", "/rest/v1/rpc/billing_apply", {"p_org": org, "p_kind": "adjustment", "p_amount": diff, "p_idem": f"om-e2e-{time.time_ns()}", "p_ref": "own model e2e", "p_meta": {}})


def cleanup():
    supa.service("DELETE", f"/rest/v1/own_model_requests?project_id=eq.{proj}")
    supa.service("DELETE", f"/rest/v1/eval_runs?project_id=eq.{proj}")   # the quality check started by delivery refers to the dataset
    supa.service("DELETE", f"/rest/v1/models?owner_org_id=eq.{org}&public_name=eq.support-bot-v1")   # the private models made by delivery (their routes go with them)
    supa.service("DELETE", "/rest/v1/providers?id=eq.selfhost-om-e2e")
    supa.service("DELETE", "/rest/v1/catalog_changes?label=like.*support-bot-v1*")
    supa.service("DELETE", f"/rest/v1/datasets?project_id=eq.{proj}")
    supa.service("DELETE", "/rest/v1/tunable_base_models?hf_repo=like.om-e2e/*")
    supa.service("DELETE", f"/rest/v1/platform_admins?user_id=eq.{op_uid}")


cleanup()
start_balance = balance()
try:
    lic = {"license": "MIT", "license_url": "https://example.com/l", "license_checked_at": "2026-11-26", "enabled": True}
    st, bm = supa.service("POST", "/rest/v1/tunable_base_models", [
        {"hf_repo": "om-e2e/Ok-1B", "display_name": "E2E Ok 1B", "min_examples": 3, "max_examples": 10, **lic},
        {"hf_repo": "om-e2e/Big-7B", "display_name": "E2E Big 7B", "min_examples": 50, "max_examples": 100, **lic}], {"Prefer": "return=representation"})
    b_ok, b_big = bm[0]["id"], bm[1]["id"]
    st, ds = supa.service("POST", "/rest/v1/datasets", {"org_id": org, "project_id": proj, "name": "om-train", "purpose": "training"}, {"Prefer": "return=representation"})
    ds_id = ds[0]["id"]
    st, _ = supa.service("POST", "/rest/v1/dataset_items", [{"org_id": org, "dataset_id": ds_id, "input_messages": [{"role": "user", "content": f"q{i}"}], "original_answer": f"a{i}", "expected_answer": f"a{i}", "held_out": i > 4} for i in range(1, 7)])
    check(st in (200, 201), "seeded a training dataset (4 train + 2 held out) and two base models")
    supa.service("POST", "/rest/v1/platform_admins", {"user_id": op_uid})
    st, _ = supa.service("POST", "/rest/v1/providers", {"id": "selfhost-om-e2e", "display_name": "Own model e2e server", "badge": "OM", "kind": "built-in", "adapter": "selfhost", "enabled": True, "sort": 95})
    check(st in (200, 201), "seeded a self-hosted server")

    # ---- the customer submits
    st, rid = rpc(jwt, "request_own_model", {"p_project": proj, "p_name": "support-bot", "p_dataset": ds_id, "p_base": b_ok, "p_source": SRC, "p_goal": "cheaper", "p_note": "hello"})
    check(st == 200 and isinstance(rid, str), f"the customer submits a request ({st})")
    st, r = supa.as_user(jwt, "GET", f"/rest/v1/own_model_requests?id=eq.{rid}&select=*")
    check(r and r[0]["status"] == "requested" and r[0]["train_examples"] == 4 and r[0]["held_out_examples"] == 2 and r[0]["source_model"] == SRC, "status requested; 4 training and 2 held-out examples counted")
    st, d = supa.service("GET", f"/rest/v1/datasets?id=eq.{ds_id}&select=frozen")
    check(d[0]["frozen"] is True, "the dataset was frozen by the request")

    # ---- F22: the customer's own file as a training dataset (database function), and no way round the builder
    items = [{"input_messages": [{"role": "user", "content": f"u{i}"}], "expected_answer": f"u-answer{i}"} for i in range(1, 5)]
    st, up = rpc(jwt, "create_training_upload", {"p_project": proj, "p_name": "om-upload", "p_file_name": "mine.jsonl", "p_items": items})
    check(st == 200 and isinstance(up, str), f"the customer adds their own file as a training dataset ({st})")
    st, d = supa.service("GET", f"/rest/v1/datasets?id=eq.{up}&select=purpose,size,source")
    check(d and d[0]["purpose"] == "training" and d[0]["size"] == 4 and d[0]["source"]["kind"] == "upload", "it is a training dataset of 4 examples from an upload")
    st, r2 = rpc(jwt, "request_own_model", {"p_project": proj, "p_name": "upload-bot", "p_dataset": up, "p_base": b_ok, "p_source": SRC, "p_goal": "cheaper"})
    check(st == 200 and isinstance(r2, str), f"a request can use the uploaded dataset ({st})")
    st, _ = supa.as_user(jwt, "POST", "/rest/v1/datasets", {"org_id": org, "project_id": proj, "name": "sneaky", "purpose": "training"})
    check(st in (401, 403), f"writing a training dataset straight into the table is refused ({st})")
    st, _ = rpc(other_jwt, "create_training_upload", {"p_project": proj, "p_name": "intruder-file", "p_file_name": None, "p_items": items})
    check(st in (401, 403), f"another org cannot upload into this project ({st})")

    # ---- refusals
    st, b = rpc(jwt, "request_own_model", {"p_project": proj, "p_name": "too-small", "p_dataset": ds_id, "p_base": b_big, "p_source": SRC, "p_goal": "cheaper"})
    check(st == 400 and "needs at least 50 training examples" in msg(b), f"too few examples for the base model is refused in plain words ({st}: {msg(b)[:70]})")
    st, b = rpc(jwt, "request_own_model", {"p_project": proj, "p_name": "support-bot", "p_dataset": ds_id, "p_base": b_ok, "p_source": SRC, "p_goal": "cheaper"})
    check(st == 400 and "already have an open request" in msg(b), f"an open request cannot reuse its name ({st})")
    st, b = rpc(other_jwt, "request_own_model", {"p_project": proj, "p_name": "intruder", "p_dataset": ds_id, "p_base": b_ok, "p_source": SRC, "p_goal": "cheaper"})
    check(st in (401, 403), f"another org's owner cannot submit for this project ({st})")
    st, rows_ = supa.as_user(other_jwt, "GET", f"/rest/v1/own_model_requests?id=eq.{rid}&select=id")
    st2, ev_ = supa.as_user(other_jwt, "GET", f"/rest/v1/own_model_events?request_id=eq.{rid}&select=id")
    check(rows_ == [] and ev_ == [], "another org sees neither the request nor its history")
    st, b = supa.as_user(jwt, "PATCH", f"/rest/v1/own_model_requests?id=eq.{rid}", {"status": "live"})
    check(st in (401, 403), f"nobody can change a request by writing the table ({st})")

    # ---- the operator quotes; the customer cannot
    st, _ = rpc(jwt, "platform_own_model_quote", {"p_request": rid, "p_train": 1, "p_input": 1, "p_output": 1})
    check(st in (401, 403), f"a customer cannot quote ({st})")
    st, q = rpc(op_jwt, "platform_own_model_quote", {"p_request": rid, "p_train": 120, "p_input": 0.5, "p_output": 1.5, "p_note": "first price"})
    check(st == 200 and q["status"] == "quoted", f"the operator quotes ({st})")
    st, q = rpc(op_jwt, "platform_own_model_quote", {"p_request": rid, "p_train": 100, "p_input": 0.4, "p_output": 1.2, "p_note": "a better price"})
    check(st == 200 and float(q["train_price_usd"]) == 100.0, "a quote can be replaced while it is open")
    st, r = supa.as_user(jwt, "GET", f"/rest/v1/own_model_requests?id=eq.{rid}&select=status,train_price_usd,input_price_per_1m,output_price_per_1m,quote_note")
    check(r[0]["status"] == "quoted" and float(r[0]["input_price_per_1m"]) == 0.4 and r[0]["quote_note"] == "a better price", "the customer sees the quote")
    st, b = rpc(op_jwt, "platform_own_model_move", {"p_request": rid, "p_to": "accepted"})
    check(st in (401, 403), f"the operator cannot accept for the customer ({st})")

    # ---- not enough credit: refused in plain words, nothing changes
    set_balance(40_000_000)
    st, b = rpc(jwt, "own_model_accept_quote", {"p_request": rid})
    check(st == 400 and "$100.00" in msg(b) and "$40.00" in msg(b) and "Top up" in msg(b), f"accepting with too little credit is refused with the numbers ({st}: {msg(b)[:90]})")
    st, r = supa.as_user(jwt, "GET", f"/rest/v1/own_model_requests?id=eq.{rid}&select=status,charged_micro")
    check(r[0]["status"] == "quoted" and r[0]["charged_micro"] is None and balance() == 40_000_000, "the refused accept changed nothing")

    # ---- the customer accepts and is charged; training; cancelling is no longer possible
    set_balance(150_000_000)
    st, a = rpc(jwt, "own_model_accept_quote", {"p_request": rid})
    check(st == 200 and a["status"] == "accepted" and a["accepted_at"], f"the customer accepts the price ({st})")
    check(a["charged_micro"] == 100_000_000 and a["refunded_micro"] is None and balance() == 50_000_000, "accepting charged $100.00 of the $150.00")
    st, led = supa.as_user(jwt, "GET", f"/rest/v1/credit_ledger?kind=eq.training&idem=eq.train:{rid}&select=kind,amount_micro,balance_after_micro")
    check(led == [{"kind": "training", "amount_micro": -100_000_000, "balance_after_micro": 50_000_000}], "the owner sees one training line in the credit history")
    st, b = rpc(jwt, "own_model_accept_quote", {"p_request": rid})
    check(st == 400 and "cannot become" in msg(b) and balance() == 50_000_000, "a price cannot be accepted twice, and nothing more is charged")
    st, t = rpc(op_jwt, "platform_own_model_move", {"p_request": rid, "p_to": "training", "p_note": "training started"})
    check(st == 200 and t["status"] == "training", "the operator starts training")
    st, b = rpc(jwt, "own_model_cancel", {"p_request": rid})
    check(st == 400 and "cannot become" in msg(b), "a customer cannot cancel once training has started")
    st, b = rpc(op_jwt, "platform_own_model_move", {"p_request": rid, "p_to": "live"})
    check(st == 400, "training cannot jump to live")
    st, b = rpc(op_jwt, "platform_own_model_move", {"p_request": rid, "p_to": "delivered"})
    check(st == 400 and "platform_deliver_own_model" in msg(b), "the generic move cannot deliver")
    st, b = rpc(jwt, "platform_deliver_own_model", {"p_request": rid, "p_provider": "selfhost-om-e2e", "p_adapter": "x"})
    check(st in (401, 403), f"a customer cannot deliver ({st})")
    st, b = rpc(op_jwt, "platform_deliver_own_model", {"p_request": rid, "p_provider": "azure-openai", "p_adapter": "om-e2e-support-bot-v1"})
    check(st == 400 and "self-hosted" in msg(b), f"an Azure provider cannot serve an own model ({st}: {msg(b)[:60]})")
    st, x = rpc(op_jwt, "platform_deliver_own_model", {"p_request": rid, "p_provider": "selfhost-om-e2e", "p_adapter": "support-bot-v1", "p_note": "trained"})
    check(st == 200 and x["status"] == "delivered" and x["adapter_name"] == "support-bot-v1" and x["model_id"], f"the operator delivers it ({st})")
    mid = x["model_id"]
    st, mrows = supa.service("GET", f"/rest/v1/models?id=eq.{mid}&select=public_name,owner_org_id,enabled,released,fallback_model,family")
    check(mrows and mrows[0]["public_name"] == "support-bot-v1" and mrows[0]["owner_org_id"] == org and mrows[0]["enabled"] is True and mrows[0]["released"] is False and mrows[0]["fallback_model"] == SRC,
          f"the customer's own model exists, is enabled but not released, and falls back to {SRC}")
    check(x["eval_run_id"] is not None, "delivery started the quality check")
    st, rrows = supa.service("GET", f"/rest/v1/model_routes?model_id=eq.{mid}&select=provider,provider_model_id,input_price,output_price,enabled")
    check(rrows == [{"provider": "selfhost-om-e2e", "provider_model_id": "support-bot-v1", "input_price": 0.4, "output_price": 1.2, "enabled": True}], f"one route at the quoted prices: {rrows}")
    st, seen = supa.as_user(jwt, "GET", f"/rest/v1/models?id=eq.{mid}&select=id")
    check(seen == [], "the customer does not see the model before it is live")
    st, x = rpc(op_jwt, "platform_own_model_move", {"p_request": rid, "p_to": "live"})
    check(st == 400 and "quality check" in msg(x), f"going live is refused until the quality check passed or was overridden ({msg(x)[:70]})")
    st, seen = supa.as_user(jwt, "GET", f"/rest/v1/models?id=eq.{mid}&select=id")
    check(seen == [], "the customer does not see the model before it is released")
    st, x = rpc(op_jwt, "platform_override_own_model_gate", {"p_request": rid, "p_reason": "released by hand in the status test"})
    check(st == 200, "the operator overrides the check with a reason")
    st, x = rpc(op_jwt, "platform_own_model_move", {"p_request": rid, "p_to": "live"})
    check(st == 200 and x["status"] == "live", "the operator moves it to live")
    st, seen = supa.as_user(jwt, "GET", f"/rest/v1/models?id=eq.{mid}&select=public_name,enabled,fallback_model")
    check(len(seen) == 1 and seen[0]["enabled"] is True, "going live releases the model: the customer sees it")
    st, seen = supa.as_user(other_jwt, "GET", f"/rest/v1/models?id=eq.{mid}&select=id")
    check(seen == [], "another org does not see it")
    st, ev = supa.as_user(jwt, "GET", f"/rest/v1/own_model_events?request_id=eq.{rid}&select=from_status,to_status,actor_kind,note&order=id")
    got = [f"{e['from_status'] or '-'}>{e['to_status']}:{e['actor_kind']}" for e in ev]
    want = ["-" + ">requested:customer", "requested>quoted:operator", "quoted>quoted:operator", "quoted>accepted:customer", "accepted>training:operator", "training>delivered:operator", "delivered>live:operator"]
    check(got == want, f"the history lists every move with who made it: {got}")
    check(any(e["note"] == "training started" for e in ev), "the operator's note is in the history the customer reads")

    # ---- cancel before training, and the name can be reused after a final state
    st, b = rpc(op_jwt, "platform_own_model_move", {"p_request": rid, "p_to": "retired"})
    check(st == 200, "a live model can be retired")
    st, mrows = supa.service("GET", f"/rest/v1/models?id=eq.{mid}&select=enabled")
    check(mrows[0]["enabled"] is False, "retiring switches the model off")
    check(balance() == 50_000_000, "a retired live model keeps its charge (no refund)")
    st, r2 = rpc(jwt, "request_own_model", {"p_project": proj, "p_name": "support-bot", "p_dataset": ds_id, "p_base": b_ok, "p_source": SRC, "p_goal": "faster"})
    check(st == 200, f"after the first request was retired its name is free again ({st})")
    st, c = rpc(jwt, "own_model_cancel", {"p_request": r2, "p_note": "changed my mind"})
    check(st == 200 and c["status"] == "cancelled", "a customer cancels before a price")
    st, ev2 = supa.as_user(jwt, "GET", f"/rest/v1/own_model_events?request_id=eq.{r2}&select=to_status,note&order=id")
    check([e["to_status"] for e in ev2] == ["requested", "cancelled"] and ev2[1]["note"] == "changed my mind", "the cancel note is in the history")
    check(balance() == 50_000_000, "cancelling before a price refunds nothing (nothing was charged)")

    # ---- accept, then cancel before training: the whole price comes back, once
    st, r3 = rpc(jwt, "request_own_model", {"p_project": proj, "p_name": "refund-bot", "p_dataset": ds_id, "p_base": b_ok, "p_source": SRC, "p_goal": "better"})
    st, _ = rpc(op_jwt, "platform_own_model_quote", {"p_request": r3, "p_train": 20, "p_input": 0.4, "p_output": 1.2})
    st, a3 = rpc(jwt, "own_model_accept_quote", {"p_request": r3})
    check(st == 200 and balance() == 30_000_000, "the second price ($20.00) was charged")
    st, c3 = rpc(jwt, "own_model_cancel", {"p_request": r3})
    check(st == 200 and c3["status"] == "cancelled" and c3["refunded_micro"] == 20_000_000 and balance() == 50_000_000, "cancelling after paying refunds the whole $20.00")
    st, b = rpc(jwt, "own_model_cancel", {"p_request": r3})
    check(st == 400 and balance() == 50_000_000, "a second cancel refunds nothing more")
    st, led = supa.as_user(jwt, "GET", f"/rest/v1/credit_ledger?kind=eq.training_refund&idem=eq.train_refund:{r3}&select=amount_micro")
    check(led == [{"amount_micro": 20_000_000}], "the credit history shows one refund line")

    # ---- the operator declines an accepted request: refunded; another org cannot read these ledger lines
    st, r4 = rpc(jwt, "request_own_model", {"p_project": proj, "p_name": "decline-bot", "p_dataset": ds_id, "p_base": b_ok, "p_source": SRC, "p_goal": "faster"})
    rpc(op_jwt, "platform_own_model_quote", {"p_request": r4, "p_train": 10, "p_input": 0.4, "p_output": 1.2})
    rpc(jwt, "own_model_accept_quote", {"p_request": r4})
    st, x = rpc(op_jwt, "platform_own_model_move", {"p_request": r4, "p_to": "rejected", "p_note": "we cannot train this"})
    check(st == 200 and x["refunded_micro"] == 10_000_000 and balance() == 50_000_000, "the operator declining an accepted request refunds it")
    st, led = supa.as_user(other_jwt, "GET", f"/rest/v1/credit_ledger?org_id=eq.{org}&select=id")
    check(led == [], "another org cannot read this org's credit history")
finally:
    cleanup()
    set_balance(start_balance)

print("own model e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
