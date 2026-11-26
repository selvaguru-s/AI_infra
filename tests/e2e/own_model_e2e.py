"""Own-model requests (Phase 5, F8): a real customer submits, a real operator quotes and moves it, the customer accepts and cancels, another org sees
nothing. Real Supabase (RLS, the status machine). The base models and the dataset are created by this script and removed afterwards."""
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
op_jwt, op_uid = supa.ensure_user("own-model-operator-e2e@gateway.local")
supa.service("DELETE", f"/rest/v1/platform_admins?user_id=eq.{op_uid}")
_, src_rows = supa.service("GET", "/rest/v1/models?owner_org_id=is.null&enabled=eq.true&select=public_name&order=public_name&limit=1")
SRC = src_rows[0]["public_name"]


def cleanup():
    supa.service("DELETE", f"/rest/v1/own_model_requests?project_id=eq.{proj}")
    supa.service("DELETE", f"/rest/v1/datasets?project_id=eq.{proj}")
    supa.service("DELETE", "/rest/v1/tunable_base_models?hf_repo=like.om-e2e/*")
    supa.service("DELETE", f"/rest/v1/platform_admins?user_id=eq.{op_uid}")


cleanup()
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

    # ---- the customer submits
    st, rid = rpc(jwt, "request_own_model", {"p_project": proj, "p_name": "support-bot", "p_dataset": ds_id, "p_base": b_ok, "p_source": SRC, "p_goal": "cheaper", "p_note": "hello"})
    check(st == 200 and isinstance(rid, str), f"the customer submits a request ({st})")
    st, r = supa.as_user(jwt, "GET", f"/rest/v1/own_model_requests?id=eq.{rid}&select=*")
    check(r and r[0]["status"] == "requested" and r[0]["train_examples"] == 4 and r[0]["held_out_examples"] == 2 and r[0]["source_model"] == SRC, "status requested; 4 training and 2 held-out examples counted")
    st, d = supa.service("GET", f"/rest/v1/datasets?id=eq.{ds_id}&select=frozen")
    check(d[0]["frozen"] is True, "the dataset was frozen by the request")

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

    # ---- the customer accepts; training; cancelling is no longer possible
    st, a = rpc(jwt, "own_model_accept_quote", {"p_request": rid})
    check(st == 200 and a["status"] == "accepted" and a["accepted_at"], f"the customer accepts the price ({st})")
    st, b = rpc(jwt, "own_model_accept_quote", {"p_request": rid})
    check(st == 400 and "cannot become" in msg(b), "a price cannot be accepted twice")
    st, t = rpc(op_jwt, "platform_own_model_move", {"p_request": rid, "p_to": "training", "p_note": "training started"})
    check(st == 200 and t["status"] == "training", "the operator starts training")
    st, b = rpc(jwt, "own_model_cancel", {"p_request": rid})
    check(st == 400 and "cannot become" in msg(b), "a customer cannot cancel once training has started")
    st, b = rpc(op_jwt, "platform_own_model_move", {"p_request": rid, "p_to": "live"})
    check(st == 400, "training cannot jump to live")
    for to in ("delivered", "live"):
        st, x = rpc(op_jwt, "platform_own_model_move", {"p_request": rid, "p_to": to})
        check(st == 200 and x["status"] == to, f"the operator moves it to {to}")
    st, ev = supa.as_user(jwt, "GET", f"/rest/v1/own_model_events?request_id=eq.{rid}&select=from_status,to_status,actor_kind,note&order=id")
    got = [f"{e['from_status'] or '-'}>{e['to_status']}:{e['actor_kind']}" for e in ev]
    want = ["-" + ">requested:customer", "requested>quoted:operator", "quoted>quoted:operator", "quoted>accepted:customer", "accepted>training:operator", "training>delivered:operator", "delivered>live:operator"]
    check(got == want, f"the history lists every move with who made it: {got}")
    check(any(e["note"] == "training started" for e in ev), "the operator's note is in the history the customer reads")

    # ---- cancel before training, and the name can be reused after a final state
    st, b = rpc(op_jwt, "platform_own_model_move", {"p_request": rid, "p_to": "retired"})
    check(st == 200, "a live model can be retired")
    st, r2 = rpc(jwt, "request_own_model", {"p_project": proj, "p_name": "support-bot", "p_dataset": ds_id, "p_base": b_ok, "p_source": SRC, "p_goal": "faster"})
    check(st == 200, f"after the first request was retired its name is free again ({st})")
    st, c = rpc(jwt, "own_model_cancel", {"p_request": r2, "p_note": "changed my mind"})
    check(st == 200 and c["status"] == "cancelled", "a customer cancels before a price")
    st, ev2 = supa.as_user(jwt, "GET", f"/rest/v1/own_model_events?request_id=eq.{r2}&select=to_status,note&order=id")
    check([e["to_status"] for e in ev2] == ["requested", "cancelled"] and ev2[1]["note"] == "changed my mind", "the cancel note is in the history")
finally:
    cleanup()

print("own model e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
