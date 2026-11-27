"""Own-model quality gate (Phase 5, F13), end to end with the REAL eval worker and the mock judge. Two own models: gate-good is served by a mock vLLM server that answers like
the model it replaces, gate-weak by one that appends " [weak]" (the mock judge scores that 0.3 instead of 0.9). Usage: own_model_gate_e2e.py create | (run) | delete
  create   before the gateway starts: two self-hosted providers (selfhost-gate-good / selfhost-gate-weak), a base model, a training dataset with 4 held-out examples
  run      needs GATEWAY_URL (a gateway with SELFHOST_GATE_GOOD_* / SELFHOST_GATE_WEAK_*), EVALWORKER (path of the evalworker binary)
  delete   removes everything again"""
import os, subprocess, sys, time, json
import openai
import supa

GOOD, WEAK = "selfhost-gate-good", "selfhost-gate-weak"
BASE_REPO = "gate-e2e/Tiny-1B"
OWNER, OPERATOR = "own-gate-e2e@gateway.local", "own-gate-operator-e2e@gateway.local"
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def msg(b):
    return (b.get("message") if isinstance(b, dict) else str(b)) or ""


def delete():
    svc = supa.service
    jwt, org, proj = supa.owner_setup(email=OWNER, project="own-gate-e2e")
    svc("DELETE", f"/rest/v1/own_model_requests?project_id=eq.{proj}")
    svc("DELETE", f"/rest/v1/eval_runs?project_id=eq.{proj}")
    svc("DELETE", f"/rest/v1/datasets?project_id=eq.{proj}")
    svc("DELETE", f"/rest/v1/models?owner_org_id=eq.{org}&public_name=like.gate-%25")
    for p in (GOOD, WEAK):
        svc("DELETE", f"/rest/v1/providers?id=eq.{p}")
    svc("DELETE", f"/rest/v1/tunable_base_models?hf_repo=eq.{BASE_REPO}")
    svc("DELETE", "/rest/v1/catalog_changes?label=like.*gate-*")
    st, ops = svc("GET", "/rest/v1/platform_admins?select=user_id")
    _, op_uid = supa.ensure_user(OPERATOR)
    svc("DELETE", f"/rest/v1/platform_admins?user_id=eq.{op_uid}")


def create():
    delete()
    jwt, org, proj = supa.owner_setup(email=OWNER, project="own-gate-e2e")
    for p, name in ((GOOD, "Gate good server"), (WEAK, "Gate weak server")):
        st, _ = supa.service("POST", "/rest/v1/providers", {"id": p, "display_name": name, "badge": "GT", "kind": "built-in", "adapter": "selfhost", "enabled": True, "sort": 99})
        assert st in (200, 201), f"provider {p}: {st}"
    st, _ = supa.service("POST", "/rest/v1/tunable_base_models", {"hf_repo": BASE_REPO, "display_name": "Gate Tiny 1B", "family": "gate", "context_length": 8192, "min_examples": 3, "max_examples": 100,
                                                                    "license": "MIT", "license_url": "https://example.com/l", "license_checked_at": "2026-11-27", "enabled": True})
    assert st in (200, 201), st
    st, ds = supa.service("POST", "/rest/v1/datasets", {"org_id": org, "project_id": proj, "name": "gate-set", "purpose": "training"}, {"Prefer": "return=representation"})
    items = [{"org_id": org, "dataset_id": ds[0]["id"], "input_messages": [{"role": "user", "content": f"[[mock:judge=weak]] question {i}"}], "original_answer": f"answer {i}", "expected_answer": f"answer {i}", "held_out": i > 8} for i in range(1, 13)]
    st, _ = supa.service("POST", "/rest/v1/dataset_items", items)
    assert st in (200, 201), st
    supa.service("POST", "/rest/v1/rpc/billing_apply", {"p_org": org, "p_kind": "adjustment", "p_amount": 50_000_000, "p_idem": f"gate-e2e-{time.time_ns()}", "p_ref": "gate e2e", "p_meta": {}})
    print("own model gate fixture created")


def run():
    GW, EVALWORKER = os.environ["GATEWAY_URL"], os.environ["EVALWORKER"]
    jwt, org, proj = supa.owner_setup(email=OWNER, project="own-gate-e2e")
    op_jwt, op_uid = supa.ensure_user(OPERATOR)
    supa.service("POST", "/rest/v1/platform_admins", {"user_id": op_uid})
    st, base = supa.service("GET", f"/rest/v1/tunable_base_models?hf_repo=eq.{BASE_REPO}&select=id")
    st, ds = supa.service("GET", f"/rest/v1/datasets?project_id=eq.{proj}&name=eq.gate-set&select=id")
    st, src = supa.service("GET", "/rest/v1/models?owner_org_id=is.null&public_name=eq.gpt-5-mini&select=public_name")
    SRC = src[0]["public_name"]
    rpc = lambda j, fn, body: supa.as_user(j, "POST", f"/rest/v1/rpc/{fn}", body)
    key, _ = supa.new_key(jwt, org, proj, "own-gate-e2e")
    C = openai.OpenAI(base_url=GW + "/v1", api_key=key, max_retries=0)

    def make(name, provider):
        st, rid = rpc(jwt, "request_own_model", {"p_project": proj, "p_name": name, "p_dataset": ds[0]["id"], "p_base": base[0]["id"], "p_source": SRC, "p_goal": "cheaper"})
        assert st == 200, (st, rid)
        assert rpc(op_jwt, "platform_own_model_quote", {"p_request": rid, "p_train": 5, "p_input": 0.4, "p_output": 1.2})[0] == 200
        assert rpc(jwt, "own_model_accept_quote", {"p_request": rid})[0] == 200
        assert rpc(op_jwt, "platform_own_model_move", {"p_request": rid, "p_to": "training"})[0] == 200
        st, d = rpc(op_jwt, "platform_deliver_own_model", {"p_request": rid, "p_provider": provider, "p_adapter": f"{name}-v1", "p_judge": SRC})
        assert st == 200, (st, d)
        return rid, d

    good, dgood = make("gate-good", GOOD)
    weak, dweak = make("gate-weak", WEAK)
    check(dgood["eval_run_id"] and dweak["eval_run_id"] and dgood["judge_model"] == SRC, "delivery started a quality check for each model")
    st, run = supa.service("GET", f"/rest/v1/eval_runs?id=eq.{dgood['eval_run_id']}&select=status,held_out_only,candidates,progress_total,max_cost_usd")
    check(run[0]["status"] == "queued" and run[0]["held_out_only"] and run[0]["progress_total"] == 8 and float(run[0]["max_cost_usd"]) == 2 and run[0]["candidates"] == ["gate-good-v1", SRC], f"a queued held-out check of 4 examples x 2 models, capped at $2: {run[0]}")
    st, g = rpc(jwt, "own_model_gate", {"p_request": good})
    check(st == 200 and g["status"] == "pending", f"the customer sees the check as pending ({st} {g.get('status') if isinstance(g, dict) else g})")
    st, b = rpc(op_jwt, "platform_own_model_move", {"p_request": good, "p_to": "live"})
    check(st == 400 and "has not finished" in msg(b), f"going live is refused while the check runs: {msg(b)[:70]}")

    # before release only the eval key can reach the model: the customer's own key gets 404, and the lists do not show it
    try:
        C.chat.completions.create(model="gate-good-v1", messages=[{"role": "user", "content": "hi"}])
        check(False, "an unreleased model must not answer a customer key")
    except openai.NotFoundError:
        check(True, "an unreleased own model answers 404 to the customer's normal key")
    check("gate-good-v1" not in [m.id for m in C.models.list()], "and it is not in the model list")

    # run the real eval worker once: it scores both models through the gateway with the project's eval key
    env = {**os.environ, "GATEWAY_URL": GW, "EVAL_POLL_SECONDS": "1"}
    r = subprocess.run([EVALWORKER, "once"], env=env, capture_output=True, text=True, timeout=240)
    check(r.returncode == 0, f"the eval worker finished the checks (exit {r.returncode}) {r.stderr[-200:] if r.returncode else ''}")
    for rid, name in ((good, "good"), (weak, "weak")):
        st, rr = supa.service("GET", f"/rest/v1/eval_runs?id=eq.{(dgood if rid == good else dweak)['eval_run_id']}&select=id,status,progress_done,progress_total,totals")
        check(rr[0]["status"] == "done" and rr[0]["progress_done"] == 8, f"the {name} check is done: {rr[0]['status']} {rr[0]['progress_done']}/{rr[0]['progress_total']}")
        st, res = supa.service("GET", f"/rest/v1/eval_results?run_id=eq.{rr[0]['id']}&select=item_id,model,score,error")
        st, held = supa.service("GET", f"/rest/v1/dataset_items?dataset_id=eq.{ds[0]['id']}&held_out=eq.true&select=id")
        check(len(res) == 8 and {x["item_id"] for x in res} == {h["id"] for h in held} and all(x["error"] is None and x["score"] is not None for x in res), f"the {name} check scored only the 4 held-out examples with both models")

    st, g = rpc(jwt, "own_model_gate", {"p_request": good})
    check(g["status"] == "passed" and abs(float(g["own_avg"]) - 0.9) < 1e-6 and abs(float(g["source_avg"]) - 0.9) < 1e-6, f"gate-good passed (own {g['own_avg']}, {SRC} {g['source_avg']})")
    st, g = rpc(jwt, "own_model_gate", {"p_request": weak})
    check(g["status"] == "failed" and abs(float(g["own_avg"]) - 0.3) < 1e-6 and abs(float(g["source_avg"]) - 0.9) < 1e-6 and "override_reason" not in g, f"gate-weak failed (own {g['own_avg']} vs {g['source_avg']}), reason {g['reason'][:60]}")

    # the weak model is blocked, then released by hand with a reason; the good one goes live straight away
    st, b = rpc(op_jwt, "platform_own_model_move", {"p_request": weak, "p_to": "live"})
    check(st == 400 and "did not pass" in msg(b) and "Override" in msg(b), f"a failed check blocks going live: {msg(b)[:80]}")
    st, b = rpc(jwt, "platform_override_own_model_gate", {"p_request": weak, "p_reason": "a customer trying to release their own model"})
    check(st in (401, 403), f"a customer cannot override ({st})")
    st, b = rpc(op_jwt, "platform_override_own_model_gate", {"p_request": weak, "p_reason": "short"})
    check(st == 400, "an override needs a real reason")
    st, x = rpc(op_jwt, "platform_override_own_model_gate", {"p_request": weak, "p_reason": "the customer knows it is weaker and wants it for a trial"})
    check(st == 200 and x["gate_override_reason"] and x["gate_overridden_by"] == op_uid, "the operator overrides with a reason")
    st, x = rpc(op_jwt, "platform_own_model_move", {"p_request": good, "p_to": "live"})
    check(st == 200 and x["status"] == "live", "the model that passed goes live without an override")
    st, x = rpc(op_jwt, "platform_own_model_move", {"p_request": weak, "p_to": "live"})
    check(st == 200 and x["status"] == "live", "the overridden model goes live")
    st, aud = supa.service("GET", f"/rest/v1/audit_log?action=eq.own_model.gate_overridden&target_id=eq.{weak}&select=metadata")
    check(len(aud) == 1 and aud[0]["metadata"]["gate_before"]["status"] == "failed" and "trial" in aud[0]["metadata"]["reason"], "the override is in the audit log with the gate as it was")
    st, g = rpc(jwt, "own_model_gate", {"p_request": weak})
    check(g["status"] == "overridden" and "override_reason" not in g and "overridden_by_email" not in g, "the customer sees 'overridden' and never the reason")

    time.sleep(2.5)  # the gateway refreshes its catalog every second
    for name, provider in (("gate-good-v1", GOOD), ("gate-weak-v1", WEAK)):
        raw = C.chat.completions.with_raw_response.create(model=name, messages=[{"role": "user", "content": "hello there"}])
        check(raw.headers["x-gateway-provider"] == provider and raw.headers["x-model-used"] == name, f"once live, the customer's own key calls {name} on {provider}")
    check({"gate-good-v1", "gate-weak-v1"} <= {m.id for m in C.models.list()}, "and both are in the model list")
    # the check was billed to the customer like any evaluation: the eval key's calls are in the request log (billing is posted by the worker, not asserted here)
    st, runs = supa.service("GET", f"/rest/v1/eval_runs?project_id=eq.{proj}&select=totals")
    check(all(float(r["totals"].get("cost_usd", 0)) >= 0 for r in runs) and len(runs) == 2, "each check recorded its cost")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "run"
    if cmd == "create":
        create()
    elif cmd == "delete":
        delete()
        print("own model gate fixture removed")
    else:
        run()
        print("own model gate e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
        sys.exit(1 if fails else 0)
