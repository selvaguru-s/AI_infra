"""Training-dataset builder (Phase 5, F5): a member queues a build, builderworker cleans and balances the collected samples and writes a
dataset version with a health report. Real Supabase (RLS, the claim function), real ClickHouse, the real worker binary. Skipped without
ClickHouse. Expected numbers are computed by hand from the seeded data (see the comments), so the report is checked exactly.
GATEWAY_URL is not used; BUILDER_BIN defaults to /tmp/builderworker-bin."""
import os, sys, json, time, subprocess, urllib.request, urllib.parse
import supa

CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
BIN = os.environ.get("BUILDER_BIN", "/tmp/builderworker-bin")
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def q(sql):
    return urllib.request.urlopen(urllib.request.Request(CH + "/", data=sql.encode(), method="POST"), timeout=30).read().decode().strip()


try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
    q("SELECT 1 FROM gateway.training_samples LIMIT 1")
except Exception:
    print("skip: ClickHouse or gateway.training_samples is not available - dataset build e2e not run")
    sys.exit(0)

jwt, org, proj = supa.owner_setup(email="collect-e2e@gateway.local", project="dataset-build-e2e")
_, uid = supa.ensure_user("collect-e2e@gateway.local")
other_jwt, other_org, _ = supa.owner_setup(email="training-other-e2e@gateway.local", project="dataset-build-x")


def fnv32(s):
    h = 2166136261
    for b in s.encode():
        h = ((h ^ b) * 16777619) & 0xFFFFFFFF
    return h


def words(tag, n, prefix):  # n words no other item shares: no accidental near-duplicates
    return " ".join(f"{prefix}{tag}w{j}" for j in range(n))


# ---- seed. created_at: one minute apart, newest first by index.
now = time.time()
rows, scores, down = [], [], []
counter = [0]


def add(kind, q_text, answer, use_case, score=None, thumbs_down=False):
    i = counter[0]
    counter[0] += 1
    rid = f"req_{i + 1:024x}"
    ts = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(now - 3600 - i * 60)) + ".000"
    rows.append(json.dumps({"request_id": rid, "created_at": ts, "org_id": org, "project_id": proj, "api": "chat", "stream": False, "model": "gpt-5-mini", "provider": "azure-openai",
                            "use_case": use_case, "messages": json.dumps([{"role": "system", "content": "Be terse."}, {"role": "user", "content": q_text}]),
                            "answer": answer, "mask_counts": {"email": 1}, "prompt_tokens": 10, "completion_tokens": 5}))
    if score is not None:
        scores.append(json.dumps({"monitor_id": "00000000-0000-0000-0000-0000000000f5", "org_id": org, "project_id": proj, "request_id": rid, "created_at": ts,
                                  "model": "gpt-5-mini", "score": score, "judge_model": "mock-judge"}))
    if thumbs_down:
        down.append(rid)
    return rid


A = [add("A", words(i, 80, "sup"), f"support answer {i} " + words(i, 5, "ans"), "support", 0.9) for i in range(14)]        # 14 distinct, long, score 0.9
B = [add("B", f"please translate sentence {words(i, 6, 'tr')} into german", f"german text {words(i, 4, 'de')}", "translation", 0.8) for i in range(6)]  # 6, score 0.8
C = [add("C", f"what is {words(i, 7, 'qa')} exactly", f"it is {words(i, 5, 'ra')}", "") for i in range(4)]                      # 4, no use case, no score
D = [add("D", words(0, 80, "sup"), "support answer 0 " + words(0, 5, "ans"), "support", 0.5) for _ in range(2)]                    # 2 exact duplicates of A[0], lower score
E = [add("E", words(1, 80, "sup") + f" thanks{k}", "support answer 1 " + words(1, 5, "ans"), "support", 0.5) for k in range(2)]    # 2 near-duplicates of A[1]
F = [add("F", words(100 + i, 80, "dn"), f"bad answer {i}", "support", 0.9, thumbs_down=True) for i in range(3)]                  # 3 thumbs-down
G = [add("G", words(200 + i, 80, "lo"), f"weak answer {i}", "support", 0.2) for i in range(2)]                                    # 2 below min score 0.3
READ = len(rows)  # 33


def seed():
    q("INSERT INTO gateway.training_samples FORMAT JSONEachRow\n" + "\n".join(rows))
    q("INSERT INTO gateway.quality_scores (monitor_id, org_id, project_id, request_id, created_at, model, score, judge_model) FORMAT JSONEachRow\n" + "\n".join(scores))
    for rid in down:
        st, body = supa.service("POST", "/rest/v1/feedback", {"org_id": org, "project_id": proj, "request_id": rid, "rating": -1, "score": 0, "source": "dashboard", "user_id": uid, "creator": f"user:{uid}"})
        assert st in (200, 201), (st, body)


def cleanup():
    supa.service("DELETE", f"/rest/v1/datasets?project_id=eq.{proj}")
    supa.service("DELETE", f"/rest/v1/dataset_builds?project_id=eq.{proj}")
    supa.service("DELETE", f"/rest/v1/feedback?project_id=eq.{proj}")
    q(f"ALTER TABLE gateway.training_samples DELETE WHERE project_id = '{proj}' SETTINGS mutations_sync = 2")
    q(f"ALTER TABLE gateway.quality_scores DELETE WHERE project_id = '{proj}' SETTINGS mutations_sync = 2")


def queue(name, params, token=None):
    st, body = supa.as_user(token or jwt, "POST", "/rest/v1/dataset_builds", {"org_id": org, "project_id": proj, "name": name, "params": params}, {"Prefer": "return=representation"})
    return st, body


def wait(bid, timeout=90):
    end = time.time() + timeout
    while time.time() < end:
        st, rows_ = supa.as_user(jwt, "GET", f"/rest/v1/dataset_builds?id=eq.{bid}&select=*")
        if rows_ and rows_[0]["status"] in ("done", "failed"):
            return rows_[0]
        time.sleep(1)
    return rows_[0]


def items(ds):
    st, r = supa.as_user(jwt, "GET", f"/rest/v1/dataset_items?dataset_id=eq.{ds}&select=source_request_id,label,held_out,expected_answer,original_answer,input_messages&limit=1000")
    return r


cleanup()
w = None
try:
    seed()
    check(int(q(f"SELECT count() FROM gateway.training_samples WHERE project_id = '{proj}'")) == READ == 33, "seeded 33 samples (14 + 6 + 4 + 2 + 2 + 3 + 2)")

    # who may queue a build
    st, _ = queue("nope", {}, other_jwt)
    check(st in (401, 403), f"another org's owner cannot queue a build for this project ({st})")
    st, _ = supa.as_user(jwt, "POST", "/rest/v1/dataset_builds", {"org_id": org, "project_id": proj, "name": "x", "status": "done"})
    check(st in (401, 403), f"a build cannot be queued as 'done' ({st})")

    w = subprocess.Popen([BIN], env={**os.environ, "WORKER_ID": "build-e2e", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    # ---- build 1: min score 0.3, everything else default
    st, b1 = queue("support-data", {"min_score": 0.3, "max_items": 1000})
    check(st == 201 and b1[0]["status"] == "queued", f"a member queues a build ({st})")
    r1 = wait(b1[0]["id"])
    check(r1["status"] == "done" and r1["dataset_id"], f"build 1 is done: {r1.get('status')} {r1.get('error')}")
    rep = r1["report"]
    check(rep["read"] == 33 and rep["kept"] == 24, f"read 33, kept 24 ({rep['read']}, {rep['kept']})")
    check(rep["removed"] == {"thumbs_down": 3, "low_score": 2, "duplicate": 2, "near_duplicate": 2}, f"removed: 3 thumbs-down, 2 low score, 2 exact duplicates, 2 near-duplicates: {rep['removed']}")
    check(rep["kept"] + sum(rep["removed"].values()) == rep["read"], "kept + removed = read")
    check(rep["use_cases"] == {"support": 14, "translation": 6, "not labelled": 4}, f"use-case mix: {rep['use_cases']}")
    check(rep["avg_score"] == 0.87 and rep["scored"] == 20, f"average score 0.87 over 20 scored (A 14 x 0.9 + B 6 x 0.8): {rep['avg_score']} / {rep['scored']}")
    check(rep["tokens"] == {"p50": 15, "p95": 15, "total": 360}, f"tokens: {rep['tokens']}")
    check(rep["masked"] == {"email": 24}, f"masked counts add up: {rep['masked']}")
    its = items(r1["dataset_id"])
    ids = {i["source_request_id"] for i in its}
    check(len(its) == 24 and ids == set(A + B + C), "the items are exactly the 14 + 6 + 4 distinct good samples")
    check(not ({A[0], A[1]} - ids) and not (set(D + E + F + G) & ids), "duplicates, near-duplicates, thumbs-down and low-score samples are not in it (the better duplicate survived)")
    expected_held = {rid for rid in ids if fnv32(rid) % 100 < 10}
    if not expected_held:
        expected_held = {min(ids, key=fnv32)}
    got_held = {i["source_request_id"] for i in its if i["held_out"]}
    check(got_held == expected_held and rep["held_out"] == len(expected_held) and rep["train"] == 24 - len(expected_held), f"held-out split is the stable hash rule ({len(expected_held)} of 24)")
    it = next(i for i in its if i["source_request_id"] == A[0])
    check(it["expected_answer"] == it["original_answer"] and it["label"] == "support" and it["input_messages"][-1]["role"] == "user" and it["input_messages"][0]["role"] == "system", "an item: conversation as input, the production answer as the expected answer, the use case as label")
    st, ds = supa.as_user(jwt, "GET", f"/rest/v1/datasets?id=eq.{r1['dataset_id']}&select=*")
    d1 = ds[0]
    check(d1["purpose"] == "training" and d1["version"] == 1 and d1["parent_id"] is None and d1["size"] == 24 and d1["report"] == rep and not d1["frozen"], "dataset: training, version 1, size 24, the report is stored on it, not frozen")
    st, other = supa.as_user(other_jwt, "GET", f"/rest/v1/datasets?id=eq.{r1['dataset_id']}&select=id")
    st2, otherb = supa.as_user(other_jwt, "GET", f"/rest/v1/dataset_builds?id=eq.{b1[0]['id']}&select=id")
    check(other == [] and otherb == [], "another org sees neither the dataset nor the build")

    # ---- build 2, same name: version 2, balanced down to 10
    st, b2 = queue("support-data", {"min_score": 0.3, "max_items": 10})
    r2 = wait(b2[0]["id"])
    rep2 = r2["report"]
    check(r2["status"] == "done" and rep2["kept"] == 10 and rep2["removed"].get("over_limit") == 14, f"build 2 keeps 10, 14 over the limit: {rep2['kept']} {rep2['removed']}")
    check(rep2["use_cases"] == {"not labelled": 4, "support": 3, "translation": 3}, f"balanced: use cases take turns, not newest first: {rep2['use_cases']}")
    st, ds2 = supa.as_user(jwt, "GET", f"/rest/v1/datasets?id=eq.{r2['dataset_id']}&select=*")
    d2 = ds2[0]
    check(d2["version"] == 2 and d2["parent_id"] == r1["dataset_id"] and d2["size"] == 10, f"version 2 points at version 1 and has 10 items (v{d2['version']}, size {d2['size']})")
    check(d1["size"] == 24, "version 1 is unchanged")
    check(rep2["removed"].get("duplicate") == 2 and rep2["removed"].get("thumbs_down") == 3, "the same cleaning ran again")

    # ---- a build that cannot run fails cleanly and leaves no dataset
    st, b3 = queue("broken", {"model": "x' OR 1=1 --"})
    r3 = wait(b3[0]["id"])
    st, ds3 = supa.as_user(jwt, "GET", f"/rest/v1/datasets?project_id=eq.{proj}&name=eq.broken&select=id")
    check(r3["status"] == "failed" and r3["error"] and ds3 == [], f"bad settings fail the build and write no dataset: {r3.get('error')}")

    # ---- nothing to build: the build FAILS in plain words and no empty dataset is left behind (changed 2026-11-28; it used to end 'done' with kept 0)
    st, b4 = queue("empty-one", {"model": "no-such-model"})
    r4 = wait(b4[0]["id"])
    st, ds4 = supa.as_user(jwt, "GET", f"/rest/v1/datasets?project_id=eq.{proj}&name=eq.empty-one&select=id")
    check(r4["status"] == "failed" and "Nothing to build" in (r4["error"] or "") and ds4 == [], f"no matching samples: the build fails with a plain message and writes no dataset: {r4.get('error')}")

    # ---- members can delete finished builds, not queued ones
    st, _ = supa.as_user(jwt, "DELETE", f"/rest/v1/dataset_builds?id=eq.{b3[0]['id']}")
    st2, left = supa.as_user(jwt, "GET", f"/rest/v1/dataset_builds?id=eq.{b3[0]['id']}&select=id")
    check(left == [], "a finished build can be deleted by a member")
finally:
    if w:
        w.terminate()
    cleanup()

print("dataset build e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
