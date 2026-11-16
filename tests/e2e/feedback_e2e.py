"""Module 3.2a: POST/GET /v1/feedback against the real gateway, Redis, Supabase (RLS) and ClickHouse.

GATEWAY_URL: a gateway with CLICKHOUSE_URL set (the ClickHouse fallback is skipped when ClickHouse is not running).
Checks: thumbs-down stored and linked to the request; sending again updates the same row; another org's request id is
refused exactly like an unknown id; the owner reads it through RLS, another org does not; an old request (no Redis
entry any more) is found through ClickHouse; failed requests cannot be rated."""
import os, sys, time, json, subprocess, urllib.request
import openai
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
BIN = os.environ.get("LOGWORKER_BIN", "/tmp/logworker-bin")
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def fb(secret, body, method="POST", path="/v1/feedback"):
    return supa.http(method, GW + path, {"Authorization": f"Bearer {secret}"}, body if method == "POST" else None)


jwt, org, proj = supa.owner_setup("feedback-e2e@gateway.local", "feedback-e2e")
secret, kid = supa.new_key(jwt, org, proj, "feedback")
other_jwt, other_org, other_proj = supa.owner_setup("feedback-other@gateway.local", "feedback-other")
other_secret, _ = supa.new_key(other_jwt, other_org, other_proj, "feedback-other")
O = openai.OpenAI(base_url=GW + "/v1", api_key=secret, max_retries=0)

raw = O.chat.completions.with_raw_response.create(model="gpt-5-mini", messages=[{"role": "user", "content": f"[[mock:words=3]] tag this {time.time_ns()}"}])
rid = raw.headers["x-request-id"]

# 1. right after the response (Redis ownership entry)
st, r = fb(secret, {"request_id": rid, "rating": "down", "comment": "wrong tag", "labels": {"expected": "billing"}})
check(st == 200 and r["rating"] == "down" and r["score"] == 0 and r["request_id"] == rid and r["source"] == "api", f"thumbs-down stored and linked to the request [{st}]")
check(r.get("model") == "gpt-5-mini", f"the model that answered is recorded with the feedback (3.2b): {r.get('model')}")
first_id = r.get("id")
st, r = fb(secret, {"request_id": rid, "rating": "up"})
check(st == 200 and r["id"] == first_id and r["rating"] == "up" and r["comment"] is None, "sending again updates the same feedback (idempotent)")
st, r = fb(secret, None, "GET", f"/v1/feedback/{rid}")
check(st == 200 and r["object"] == "list" and len(r["data"]) == 1 and r["data"][0]["rating"] == "up", "GET /v1/feedback/{id} lists it")

# 2. tenants
st, r = fb(other_secret, {"request_id": rid, "rating": "down"})
check(st == 404 and r["error"]["code"] == "request_not_found", f"another org's key cannot rate this request: same 404 as an unknown id [{st}]")
st, _ = fb(other_secret, None, "GET", f"/v1/feedback/{rid}")
check(st == 404, "another org's key cannot read it either")
st, r = fb(secret, {"request_id": "req_" + "f" * 24, "rating": "up"})
check(st == 404, "an unknown request id is a 404")
st, rows = supa.as_user(jwt, "GET", f"/rest/v1/feedback?request_id=eq.{rid}&select=rating,score,source,key_id")
check(st == 200 and rows == [{"rating": 1, "score": 1, "source": "api", "key_id": kid}], f"the owner reads it through RLS: {rows}")
st, rows = supa.as_user(other_jwt, "GET", f"/rest/v1/feedback?request_id=eq.{rid}&select=id")
check(st == 200 and rows == [], "another org's user sees nothing")
st, _ = supa.as_user(jwt, "POST", "/rest/v1/feedback", {"org_id": org, "project_id": proj, "request_id": rid, "score": 1, "source": "api", "creator": "key:" + kid})
check(st in (401, 403), f"users cannot write feedback rows directly [{st}]")

# 3. bad input
for body, why in [({"request_id": rid}, "no rating or score"), ({"request_id": rid, "score": 2}, "score above 1"),
                  ({"request_id": rid, "rating": "up", "org_id": other_org}, "an org_id in the body")]:
    st, _ = fb(secret, body)
    check(st == 400, f"refused: {why} [{st}]")

# 4. a failed request cannot be rated
try:
    O.chat.completions.create(model="gpt-5-mini", messages=[{"role": "user", "content": "[[mock:400]]"}])
except openai.BadRequestError as e:
    bad_rid = e.response.headers["x-request-id"]
    st, _ = fb(secret, {"request_id": bad_rid, "rating": "down"})
    check(st == 404, f"a failed request cannot be rated [{st}]")

# 5. after the Redis entry is gone: found through ClickHouse
try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    print("skip: ClickHouse is not running - ClickHouse fallback not checked")
    sys.exit(1 if fails else 0)
w = subprocess.Popen([BIN], env={**os.environ, "WORKER_ID": "feedback", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    raw = O.chat.completions.with_raw_response.create(model="gpt-5-mini", messages=[{"role": "user", "content": f"[[mock:words=2]] older {time.time_ns()}"}])
    old = raw.headers["x-request-id"]
    end = time.time() + 25
    while time.time() < end:
        q = urllib.request.Request(CH + "/", data=f"SELECT count() FROM gateway.requests WHERE request_id = '{old}'".encode(), method="POST")
        if urllib.request.urlopen(q, timeout=10).read().strip() == b"1":
            break
        time.sleep(0.5)
finally:
    w.terminate(); w.wait()
subprocess.run(["redis-cli", "del", f"gw:reqown:{old}"], capture_output=True)
st, r = fb(secret, {"request_id": old, "score": 0.75})
check(st == 200 and r["score"] == 0.75 and r["rating"] is None and r.get("model") == "gpt-5-mini", f"an older request (no Redis entry) is found in ClickHouse, with its model [{st} {r.get('model')}]")
st, _ = fb(other_secret, {"request_id": old, "rating": "up"})
check(st == 404, "the ClickHouse lookup is org-scoped too")
print("feedback e2e:", "FAILED" if fails else "all passed")
sys.exit(1 if fails else 0)
