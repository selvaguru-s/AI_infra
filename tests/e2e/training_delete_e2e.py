"""Deleting collected training data (Phase 5, F4): POST /admin/v1/training/delete with a real session token, real Supabase role check
(can_manage_training), real ClickHouse. Seeds samples for two projects of two orgs, then checks: one-sample delete, delete-all of a project,
another project and another org untouched, a non-member and a bad token are refused, bad ids are refused. Skipped without ClickHouse.
GATEWAY_URL: the normal e2e gateway."""
import os, sys, json, uuid, urllib.request, urllib.error
import supa

CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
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
    print("skip: ClickHouse or gateway.training_samples is not available - training delete e2e not run")
    sys.exit(0)


def delete(jwt, body):
    h = {"Content-Type": "application/json"}
    if jwt:
        h["Authorization"] = f"Bearer {jwt}"
    req = urllib.request.Request(GW + "/admin/v1/training/delete", data=json.dumps(body).encode(), headers=h, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read())
        except Exception:
            return e.code, {}


def seed(org, proj, n):
    ids = ["req_" + uuid.uuid4().hex[:24] for _ in range(n)]
    rows = [json.dumps({"request_id": i, "created_at": "2026-11-26 10:00:00.000", "org_id": org, "project_id": proj, "api": "chat", "stream": False, "model": "gpt-5-mini",
                        "provider": "azure-openai", "messages": json.dumps([{"role": "user", "content": "q"}]), "answer": "a", "mask_counts": {}}) for i in ids]
    q("INSERT INTO gateway.training_samples FORMAT JSONEachRow\n" + "\n".join(rows))
    return ids


def count(org, proj):
    return int(q(f"SELECT count() FROM gateway.training_samples FINAL WHERE org_id = '{org}' AND project_id = '{proj}'"))


jwt, org, proj = supa.owner_setup(email="collect-e2e@gateway.local", project="training-delete-a")
_, _, proj_b = supa.owner_setup(email="collect-e2e@gateway.local", project="training-delete-b")
other_jwt, other_org, other_proj = supa.owner_setup(email="training-other-e2e@gateway.local", project="training-delete-x")
try:
    a_ids, b_ids, x_ids = seed(org, proj, 5), seed(org, proj_b, 3), seed(other_org, other_proj, 2)
    check((count(org, proj), count(org, proj_b), count(other_org, other_proj)) == (5, 3, 2), "seeded 5 + 3 + 2 samples in three projects of two orgs")

    st, _ = delete(None, {"org_id": org, "project_id": proj})
    check(st == 401, f"no token: refused ({st})")
    st, _ = delete("not.a.jwt", {"org_id": org, "project_id": proj})
    check(st == 401, f"a bad token: refused ({st})")
    st, body = delete(other_jwt, {"org_id": org, "project_id": proj})
    check(st == 403, f"another org's owner cannot delete these samples ({st})")
    check(count(org, proj) == 5, "nothing was deleted by the refused calls")
    for bad in ({"org_id": "x", "project_id": proj}, {"org_id": org, "project_id": "1' OR '1'='1"}, {"org_id": org, "project_id": proj, "request_id": "req_' OR '1'='1"}, {"org_id": org, "project_id": proj, "extra": 1}):
        st, _ = delete(jwt, bad)
        check(st == 400, f"a malformed body is refused ({bad.get('request_id') or bad.get('project_id')}) -> {st}")
    check(count(org, proj) == 5, "nothing was deleted by the malformed calls")

    # an owner can never reach another org's project: the org id must be theirs, and the statement carries it
    st, _ = delete(jwt, {"org_id": other_org, "project_id": other_proj})
    check(st == 403 and count(other_org, other_proj) == 2, f"an owner cannot delete another org's samples ({st}, {count(other_org, other_proj)} left)")
    st, _ = delete(jwt, {"org_id": org, "project_id": other_proj})
    check(st == 200 and count(other_org, other_proj) == 2, f"own org id with another org's project id deletes nothing ({st}, {count(other_org, other_proj)} left)")

    st, body = delete(jwt, {"org_id": org, "project_id": proj, "request_id": a_ids[0]})
    check(st == 200 and body.get("scope") == "sample" and count(org, proj) == 4, f"delete one sample ({st}, {count(org, proj)} left)")
    check(int(q(f"SELECT count() FROM gateway.training_samples FINAL WHERE request_id = '{a_ids[0]}'")) == 0, "the deleted sample is gone")
    st, body = delete(jwt, {"org_id": org, "project_id": proj})
    check(st == 200 and body.get("scope") == "project" and count(org, proj) == 0, f"delete all of a project leaves 0 ({st}, {count(org, proj)} left)")
    check(count(org, proj_b) == 3 and count(other_org, other_proj) == 2, "the other project and the other org keep all their samples")
finally:
    for o, p in ((org, proj), (org, proj_b), (other_org, other_proj)):
        q(f"ALTER TABLE gateway.training_samples DELETE WHERE org_id = '{o}' AND project_id = '{p}' SETTINGS mutations_sync = 2")

print("training delete e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
