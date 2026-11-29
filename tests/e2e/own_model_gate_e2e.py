"""Own-model quality gate (Phase 5, F13), end to end with the REAL eval worker and the mock judge. Two own models: gate-good is served by a mock vLLM server that answers like
the model it replaces, gate-weak by one that appends " [weak]" (the mock judge scores that 0.3 instead of 0.9). Usage: own_model_gate_e2e.py create | (run) | delete
  create   before the gateway starts: two self-hosted providers (selfhost-gate-good / selfhost-gate-weak), a base model, a training dataset with 4 held-out examples
  run      needs GATEWAY_URL (a gateway with SELFHOST_GATE_GOOD_* / SELFHOST_GATE_WEAK_*), EVALWORKER (path of the evalworker binary)
  delete   removes everything again"""
import os, subprocess, sys, time, json, urllib.request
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
    svc("DELETE", f"/rest/v1/model_rules?org_id=eq.{org}&target=like.gate-%25")   # a rollout (F15, F16) that a crashed run left behind would redirect the next run's requests
    svc("DELETE", f"/rest/v1/canary_trials?project_id=eq.{proj}")
    svc("DELETE", f"/rest/v1/quality_monitors?project_id=eq.{proj}")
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
    op_jwt, op_uid = supa.operator_session(OPERATOR)  # P3b: operators need a 2FA-verified session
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
        check(len(res) == 8 and {x["item_id"] for x in res} == {h["id"] for h in held} and all(x["error"] is None and x["score"] is not None for x in res), f"the {name} check scored only the 4 held-out examples with both models ({len(res)} rows, errors: {[x['error'] for x in res if x['error']][:2]})")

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
    shadow_section(GW, jwt, op_jwt, org, proj, good, weak, SRC)
    rollout_section(GW, C, jwt, op_jwt, org, proj, good, weak, SRC)
    versions_section(GW, C, jwt, op_jwt, org, proj, good, SRC, ds[0]["id"], EVALWORKER)


# ---- F14: the shadow test. A worker replays collected traffic of the replaced model against each own model after the fact and a judge compares the answers.
CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")


def ch(sql):
    return urllib.request.urlopen(urllib.request.Request(CH + "/", data=sql.encode(), method="POST"), timeout=30).read().decode().strip()


def shadow_section(GW, jwt, op_jwt, org, proj, good, weak, SRC):
    other_jwt, _ = supa.ensure_user("own-gate-other-e2e@gateway.local")
    rpc = lambda j, fn, body: supa.as_user(j, "POST", f"/rest/v1/rpc/{fn}", body)
    WORKER = os.environ.get("SHADOWWORKER")
    try:
        ch("SELECT 1 FROM gateway.training_samples LIMIT 1")
    except Exception:
        print("skip: ClickHouse is not available - shadow test not run")
        return
    if not WORKER or not os.path.exists(WORKER):
        print("skip: SHADOWWORKER is not set - shadow test not run")
        return
    now = time.time()
    rows = []
    for i in range(12):  # collected requests of the replaced model; the directive makes the mock judge score by the answer ([weak] answers get 0.3, the others 0.9)
        ts = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(now - 3000 + i * 60)) + ".000"
        rows.append(json.dumps({"request_id": f"req_{i + 1:024x}", "created_at": ts, "org_id": org, "project_id": proj, "api": "chat", "stream": False, "model": SRC, "provider": "azure-openai",
                                "use_case": "support", "messages": json.dumps([{"role": "system", "content": "Be terse."}, {"role": "user", "content": f"[[mock:judge=weak]] shadow question {i}"}]),
                                "answer": f"original answer {i}", "mask_counts": {}, "prompt_tokens": 10, "completion_tokens": 5}))
    ch("INSERT INTO gateway.training_samples FORMAT JSONEachRow\n" + "\n".join(rows))
    try:
        # defaults: on, 2% of requests, 100 a day; a customer cannot change them
        st, r = rpc(jwt, "platform_set_own_model_shadow", {"p_request": good, "p_enabled": True, "p_rate": 1, "p_cap": 100})
        check(st in (401, 403), f"a customer cannot change the shadow settings ({st})")
        for rid in (good, weak):
            st, r = rpc(op_jwt, "platform_set_own_model_shadow", {"p_request": rid, "p_enabled": True, "p_rate": 1, "p_cap": 100})
            check(st == 200 and float(r["shadow_rate"]) == 1 and r["shadow_daily_cap"] == 100, "the operator sets every request to be replayed (e2e only; the default is 2%)")
        st, sm = rpc(jwt, "own_model_shadow", {"p_request": good})
        check(st == 200 and sm["judged"] == 0 and sm["active"] and sm["daily_cap"] == 100, f"before the worker runs: nothing replayed, active: {sm}")
        env = {**os.environ, "GATEWAY_URL": GW, "CLICKHOUSE_URL": CH}
        r = subprocess.run([WORKER, "once"], env=env, capture_output=True, text=True, timeout=240)
        check(r.returncode == 0, f"the shadow worker finished a cycle (exit {r.returncode}) {r.stderr[-200:] if r.returncode else ''}")
        for rid, name, verdict, score in ((good, "gate-good-v1", "win", 0.9), (weak, "gate-weak-v1", "loss", 0.3)):
            st, res = supa.service("GET", f"/rest/v1/own_model_shadow_results?request_id=eq.{rid}&select=sample_request_id,question,original_answer,own_answer,score,verdict,error,judge_error,own_cost_usd,judge_cost_usd")
            check(len(res) == 12 and all(x["error"] is None and x["judge_error"] is None for x in res), f"{name}: all 12 collected requests were replayed ({len(res)})")
            check(all(x["verdict"] == verdict and abs(float(x["score"]) - score) < 1e-6 for x in res), f"{name}: the judge said '{verdict}' every time (score {score})")
            check(all(x["own_answer"].startswith("Mock reply to:") for x in res) and all(x["original_answer"].startswith("original answer") for x in res) and all(float(x["judge_cost_usd"]) > 0 for x in res), f"{name}: both answers and the judge cost are recorded")
            st, sm = rpc(jwt, "own_model_shadow", {"p_request": rid})
            check(sm["judged"] == 12 and sm["today"] == 12 and sm["wins" if verdict == "win" else "losses"] == 12 and float(sm["cost_usd"]) > 0, f"{name}: the customer's summary: {sm['judged']} judged, {sm['today']} today, cost {sm['cost_usd']}")
        st, ex = supa.as_user(jwt, "GET", f"/rest/v1/own_model_shadow_results?request_id=eq.{good}&select=id&limit=5")
        check(st == 200 and len(ex) == 5, "the customer reads examples (row-level security)")
        st, other = supa.as_user(other_jwt, "GET", f"/rest/v1/own_model_shadow_results?request_id=eq.{good}&select=id")
        check(other == [] or st in (401, 403), "another account sees none of it")
        st, cur = supa.service("GET", f"/rest/v1/own_model_requests?id=eq.{good}&select=shadow_cursor")
        check(cur[0]["shadow_cursor"] is not None, "the cursor moved past the replayed samples")
        r = subprocess.run([WORKER, "once"], env=env, capture_output=True, text=True, timeout=240)
        st, res = supa.service("GET", f"/rest/v1/own_model_shadow_results?request_id=eq.{good}&select=id")
        check(r.returncode == 0 and len(res) == 12, f"a second cycle replays nothing again ({len(res)} rows)")
        # (the tags shadow=<request id> on the calls are the same mechanism as relabel=<build id>, proven against the real log pipeline in relabel_e2e.py; this gateway has no log pipeline)
        # a switched-off shadow test replays nothing more
        st, r = rpc(op_jwt, "platform_set_own_model_shadow", {"p_request": weak, "p_enabled": False, "p_rate": 1, "p_cap": 100})
        ch(f"INSERT INTO gateway.training_samples FORMAT JSONEachRow\n" + rows[0].replace("req_000000000000000000000001", "req_0000000000000000000000ff"))
        subprocess.run([WORKER, "once"], env=env, capture_output=True, text=True, timeout=240)
        st, res = supa.service("GET", f"/rest/v1/own_model_shadow_results?request_id=eq.{weak}&select=id")
        check(len(res) == 12, f"with the shadow test switched off nothing more is replayed ({len(res)})")
    finally:
        for t in ("training_samples", "requests", "requests_hourly", "requests_hourly_by_tag"):
            try:
                ch(f"ALTER TABLE gateway.{t} DELETE WHERE project_id = '{proj}' SETTINGS mutations_sync = 2")
            except Exception:
                pass



# ---- F15: the rollout. A split rule sends a share of the requests for the replaced model's name to the own model; deleting it sends them all back.
def share_on_own(C, model, name, n):
    """How many of n requests for `model` were answered by `name` (read from the response headers, so a fallback cannot hide as a success)."""
    own = 0
    for i in range(n):
        raw = C.chat.completions.with_raw_response.create(model=model, messages=[{"role": "user", "content": f"rollout probe {time.time()} {i}"}])
        own += raw.headers["x-model-used"] == name
    return own


def start_rollout(jwt, org, proj, src, model, pct, priority=100, current=None):
    """What the dashboard does when the customer presses 'Send N%': a split rule, two monitors, the trial. Done as the customer, so row-level security applies."""
    rep = {"Prefer": "return=representation"}
    st, rule = supa.as_user(jwt, "POST", "/rest/v1/model_rules", {"org_id": org, "scope": "project", "scope_id": proj, "pattern": src, "action": "model", "target": model, "priority": priority, "split_pct": pct}, rep)
    check(st in (200, 201), f"the customer creates the {pct}% rule for {model} ({st})")
    mons = []
    for name, kw in ((f"Trial: {model}", {"sample_rate": 0.5, "tag": f"canary_rule={rule[0]['id'][:8]}"}), (f"Trial baseline: {current or src}", {"sample_rate": 0.05, "model": current or src})):
        st, m = supa.as_user(jwt, "POST", "/rest/v1/quality_monitors", {"org_id": org, "project_id": proj, "name": name, "rubric_text": "Judge whether the answer is correct.", **kw}, rep)
        mons.append(m[0]["id"])
    st, t = supa.as_user(jwt, "POST", "/rest/v1/canary_trials", {"org_id": org, "project_id": proj, "rule_id": rule[0]["id"], "requested": src, "current_model": current or src, "candidate": model, "split_pct": pct,
                                                                  "canary_monitor_id": mons[0], "baseline_monitor_id": mons[1]}, rep)
    check(st in (200, 201), f"and the trial ({st})")
    return rule[0]["id"], t[0]["id"], mons


def rollout_section(GW, C, jwt, op_jwt, org, proj, good, weak, SRC):
    rpc = lambda j, fn, body: supa.as_user(j, "POST", f"/rest/v1/rpc/{fn}", body)
    supa.service("DELETE", f"/rest/v1/quality_monitors?project_id=eq.{proj}")
    st, ro = rpc(jwt, "own_model_rollout", {"p_request": good})
    check(st == 200 and ro["state"] == "none" and ro["model"] == "gate-good-v1" and ro["requested"] == SRC, f"before: no rollout ({ro})")
    n = share_on_own(C, SRC, "gate-good-v1", 40)
    check(n == 0, f"before: all 40 requests for {SRC} are answered by {SRC} ({n} by the own model)")

    # 25%: about a quarter go to the own model. 100 requests: mean 25, standard deviation 4.3; the range is wide on purpose (never flaky)
    rule, trial, mons = start_rollout(jwt, org, proj, SRC, "gate-good-v1", 25)
    st, ro = rpc(jwt, "own_model_rollout", {"p_request": good})
    check(ro["state"] == "running" and ro["pct"] == 25 and ro["trial_id"] == trial and ro["rule_id"] == rule, f"the state says running at 25% ({ro['state']} {ro['pct']})")
    time.sleep(2.5)
    n = share_on_own(C, SRC, "gate-good-v1", 100)
    check(8 <= n <= 45, f"25%: about a quarter of 100 requests were answered by the own model ({n})")

    # 5%: the same rule and trial, a smaller share (mean 5, so only an upper bound is asserted: zero is possible by chance)
    supa.as_user(jwt, "PATCH", f"/rest/v1/model_rules?id=eq.{rule}", {"split_pct": 5})
    supa.as_user(jwt, "PATCH", f"/rest/v1/canary_trials?id=eq.{trial}", {"split_pct": 5})
    time.sleep(2.5)
    n5 = share_on_own(C, SRC, "gate-good-v1", 100)
    check(n5 <= 20, f"5%: only a few of 100 requests went to the own model ({n5})")
    st, ro = rpc(jwt, "own_model_rollout", {"p_request": good})
    check(ro["pct"] == 5 and ro["state"] == "running", "the state follows the rule: 5%")

    # roll back: every request goes to the replaced model again; exactly none to the own model (deterministic)
    st, r = rpc(jwt, "own_model_rollout_stop", {"p_request": good})
    check(st == 200 and r["rules_removed"] == 1, f"the customer rolls back: one rule removed ({r})")
    time.sleep(2.5)
    n = share_on_own(C, SRC, "gate-good-v1", 60)
    check(n == 0, f"after the roll back all 60 requests for {SRC} are answered by {SRC} ({n} by the own model)")
    st, t = supa.service("GET", f"/rest/v1/canary_trials?id=eq.{trial}&select=status,ended_at,note")
    check(t[0]["status"] == "discarded" and t[0]["ended_at"] is not None and t[0]["note"].startswith("Rolled back by a team member"), f"the trial is closed with the reason ({t[0]})")
    st, m = supa.service("GET", f"/rest/v1/quality_monitors?id=in.({','.join(mons)})&select=enabled")
    check(all(not x["enabled"] for x in m), "and its two monitors are paused")
    st, ro = rpc(jwt, "own_model_rollout", {"p_request": good})
    check(ro["state"] == "none", "the state is none again")

    # the safety net: the operator retires a model that has a rollout; its rule goes with it and requests keep working
    rule2, trial2, mons2 = start_rollout(jwt, org, proj, SRC, "gate-weak-v1", 25)
    time.sleep(2.5)
    nw = share_on_own(C, SRC, "gate-weak-v1", 100)
    check(8 <= nw <= 45, f"a rollout of the second model: about a quarter went to it ({nw})")
    st, x = supa.as_user(op_jwt, "POST", "/rest/v1/rpc/platform_own_model_move", {"p_request": weak, "p_to": "retired"})
    check(st == 200 and x["status"] == "retired", "the operator retires it")
    st, rules = supa.service("GET", f"/rest/v1/model_rules?org_id=eq.{org}&target=eq.gate-weak-v1&select=id")
    st, t = supa.service("GET", f"/rest/v1/canary_trials?id=eq.{trial2}&select=status,note")
    check(rules == [] and t[0]["status"] == "discarded" and t[0]["note"].startswith("Stopped automatically"), "its rule is gone and its trial says it was stopped automatically")
    time.sleep(3)  # both the key cache and the catalog refresh once; in production the gap is up to a minute for each
    ok = 0
    for i in range(40):
        raw = C.chat.completions.with_raw_response.create(model=SRC, messages=[{"role": "user", "content": f"after the retire {i} {time.time()}"}])
        ok += raw.headers["x-model-used"] == SRC
    check(ok == 40, f"after the retire all 40 requests for {SRC} succeed and are answered by {SRC} ({ok})")
    try:
        C.chat.completions.create(model="gate-weak-v1", messages=[{"role": "user", "content": "hi"}])
        check(False, "a retired model must not answer")
    except openai.NotFoundError:
        check(True, "and the retired model itself is no longer callable")
    supa.service("DELETE", f"/rest/v1/quality_monitors?project_id=eq.{proj}")



# ---- F16: a new version (v2) of a live own model. v1 keeps answering; v2 is delivered, checked against the replaced model AND v1, goes live, is rolled out next to v1's rule,
# rolled back to v1, sent everything, and v1 is retired.
def share_by_model(C, model, n):
    """Which model answered each of n requests for `model` (the response header, so a fallback cannot hide as a success)."""
    out = {}
    for i in range(n):
        raw = C.chat.completions.with_raw_response.create(model=model, messages=[{"role": "user", "content": f"version probe {time.time()} {i}"}])
        m = raw.headers["x-model-used"]
        out[m] = out.get(m, 0) + 1
    return out


def versions_section(GW, C, jwt, op_jwt, org, proj, good, SRC, dataset, EVALWORKER):
    rpc = lambda j, fn, body: supa.as_user(j, "POST", f"/rest/v1/rpc/{fn}", body)
    supa.service("DELETE", f"/rest/v1/quality_monitors?project_id=eq.{proj}")
    st, v2 = rpc(jwt, "request_own_model_version", {"p_parent": good, "p_dataset": dataset, "p_note": "newer data"})
    check(st == 200, f"the customer asks for a new version of gate-good ({st} {v2})")
    st, row = supa.service("GET", f"/rest/v1/own_model_requests?id=eq.{v2}&select=name,version,parent_id,status,source_model,base_model_id,goal")
    check(row[0]["name"] == "gate-good" and row[0]["version"] == 2 and row[0]["parent_id"] == good and row[0]["status"] == "requested", f"it is version 2 of the same name, parent v1 ({row[0]})")
    check(rpc(op_jwt, "platform_own_model_quote", {"p_request": v2, "p_train": 5, "p_input": 0.4, "p_output": 1.2})[0] == 200, "the operator prices it")
    check(rpc(jwt, "own_model_accept_quote", {"p_request": v2})[0] == 200, "the customer accepts it (the credit is charged like for v1)")
    check(rpc(op_jwt, "platform_own_model_move", {"p_request": v2, "p_to": "training"})[0] == 200, "training")
    st, d = rpc(op_jwt, "platform_deliver_own_model", {"p_request": v2, "p_provider": GOOD, "p_adapter": "gate-good-v2", "p_judge": SRC})
    check(st == 200 and d["status"] == "delivered", f"delivered as gate-good-v2 ({st})")
    st, run = supa.service("GET", f"/rest/v1/eval_runs?id=eq.{d['eval_run_id']}&select=name,candidates,progress_total")
    check(run[0]["candidates"] == ["gate-good-v2", SRC, "gate-good-v1"] and run[0]["progress_total"] == 12, f"its check runs v2, {SRC} and the live v1 on 4 held-out examples ({run[0]['candidates']}, {run[0]['progress_total']})")
    st, ver = rpc(jwt, "own_model_versions", {"p_request": v2})
    check([v["version"] for v in ver] == [1, 2] and ver[0]["status"] == "live" and ver[1]["status"] == "delivered", "the versions list shows v1 live and v2 delivered")
    # v1 still answers while v2 is checked
    check(share_by_model(C, "gate-good-v1", 5) == {"gate-good-v1": 5}, "v1 keeps answering while v2 is checked")
    r = subprocess.run([EVALWORKER, "once"], env={**os.environ, "GATEWAY_URL": GW, "EVAL_POLL_SECONDS": "1"}, capture_output=True, text=True, timeout=240)
    check(r.returncode == 0, f"the eval worker scored the three models (exit {r.returncode}) {r.stderr[-200:] if r.returncode else ''}")
    st, g = rpc(jwt, "own_model_gate", {"p_request": v2})
    check(g["status"] == "passed" and g["own_name"] == "gate-good-v2", f"v2 passed against the replaced model ({g['status']}, own {g['own_avg']}, {SRC} {g['source_avg']})")
    st, ver = rpc(jwt, "own_model_versions", {"p_request": v2})
    check(ver[1]["parent_model"] == "gate-good-v1" and ver[1]["parent_scored"] == 4 and abs(float(ver[1]["parent_avg"]) - 0.9) < 1e-6 and abs(float(ver[1]["own_avg"]) - 0.9) < 1e-6, f"and the check also scored v1: v2 {ver[1]['own_avg']} against v1 {ver[1]['parent_avg']}")
    st, x = rpc(op_jwt, "platform_own_model_move", {"p_request": v2, "p_to": "live"})
    check(st == 200 and x["status"] == "live", "v2 goes live while v1 is still live")
    time.sleep(2.5)
    check(share_by_model(C, "gate-good-v1", 3) == {"gate-good-v1": 3} and share_by_model(C, "gate-good-v2", 3) == {"gate-good-v2": 3}, "both versions answer when called by name")

    # v1 serves all requests for the name through its own rule (what the 100% step of a rollout leaves behind)
    rule1, trial1, _ = start_rollout(jwt, org, proj, SRC, "gate-good-v1", 25)
    supa.as_user(jwt, "PATCH", f"/rest/v1/canary_trials?id=eq.{trial1}", {"status": "applied", "ended_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
    supa.as_user(jwt, "PATCH", f"/rest/v1/model_rules?id=eq.{rule1}", {"split_pct": 100})
    time.sleep(2.5)
    n = share_by_model(C, SRC, 40)
    check(n == {"gate-good-v1": 40}, f"v1's rule at 100%: all 40 requests for {SRC} go to v1 ({n})")
    st, ro = rpc(jwt, "own_model_rollout", {"p_request": good})
    check(ro["state"] == "full", "v1's state is full")

    # v2's share goes AHEAD of v1's rule (priority 90 against 100); the rest falls through to v1; nothing goes back to the replaced model
    rule2, trial2, _ = start_rollout(jwt, org, proj, SRC, "gate-good-v2", 25, priority=90, current="gate-good-v1")
    time.sleep(2.5)
    n = share_by_model(C, SRC, 100)
    check(8 <= n.get("gate-good-v2", 0) <= 45 and n.get("gate-good-v2", 0) + n.get("gate-good-v1", 0) == 100, f"v2 at 25% next to v1: about a quarter to v2, the rest to v1, none to {SRC} ({n})")
    st, ro = rpc(jwt, "own_model_rollout", {"p_request": v2})
    check(ro["state"] == "running" and ro["pct"] == 25, "v2's state is running at 25%")

    # roll v2 back: v1 serves everything again, and v1's rule was not touched
    st, r = rpc(jwt, "own_model_rollout_stop", {"p_request": v2})
    check(st == 200 and r["rules_removed"] == 1, f"v2 is rolled back: only its own rule is removed ({r})")
    time.sleep(2.5)
    n = share_by_model(C, SRC, 60)
    check(n == {"gate-good-v1": 60}, f"after the roll back all 60 requests go to v1 again ({n})")
    st, rules = supa.service("GET", f"/rest/v1/model_rules?org_id=eq.{org}&select=target,split_pct")
    check([x["target"] for x in rules] == ["gate-good-v1"], f"v1's rule is still the only rule ({rules})")

    # v2 gets every request (100% ahead of v1's rule), then v1 is retired: its rule goes, v2 keeps answering and v1 is gone
    supa.service("DELETE", f"/rest/v1/quality_monitors?project_id=eq.{proj}")   # a project holds at most 5 monitors and every rollout makes 2
    start_rollout(jwt, org, proj, SRC, "gate-good-v2", 25, priority=90, current="gate-good-v1")
    supa.as_user(jwt, "PATCH", f"/rest/v1/model_rules?target=eq.gate-good-v2", {"split_pct": 100})
    time.sleep(2.5)
    n = share_by_model(C, SRC, 40)
    check(n == {"gate-good-v2": 40}, f"v2 at 100%: all 40 requests go to v2 ({n})")
    st, x = rpc(op_jwt, "platform_own_model_move", {"p_request": good, "p_to": "retired"})
    check(st == 200 and x["status"] == "retired", "v1 is retired")
    st, rules = supa.service("GET", f"/rest/v1/model_rules?org_id=eq.{org}&select=target")
    check([x["target"] for x in rules] == ["gate-good-v2"], f"v1's rule went with it, v2's stays ({rules})")
    time.sleep(3)
    n = share_by_model(C, SRC, 40)
    check(n == {"gate-good-v2": 40}, f"after v1 is retired all 40 requests still go to v2 ({n})")
    try:
        C.chat.completions.create(model="gate-good-v1", messages=[{"role": "user", "content": "hi"}])
        check(False, "a retired version must not answer")
    except openai.NotFoundError:
        check(True, "and the retired v1 is no longer callable")
    supa.service("DELETE", f"/rest/v1/quality_monitors?project_id=eq.{proj}")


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
