"""The grey-zone second opinion end to end (Phase 4, G18): the real gateway, the real mock sidecar, the real securityjudgeworker and securityworker, the real
mock LLM (no real model, no real spend), Supabase and ClickHouse. A Watch-only guardrail records a borderline finding; when the organization switched the
second opinion on, the borderline chunk goes through Redis to the worker, which asks the model through the organization's own system key and stores a
second-opinion event. Nothing is refused or changed. Off by default; stops at the daily budget; the text never reaches ClickHouse or an event.
Skipped when ClickHouse or the mock sidecar is not running."""
import os, sys, time, json, subprocess, urllib.request, urllib.parse
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
CH = os.environ.get("CLICKHOUSE_URL", "http://localhost:8123")
GUARD_URL = os.environ.get("GUARD_URL", "http://127.0.0.1:8095")
JUDGEW = os.environ.get("JUDGEW_BIN", "/tmp/securityjudgeworker-bin")
SECW = os.environ.get("SECW_BIN", "/tmp/securityworker-bin")
LOGW = os.environ.get("LOGW_BIN", "/tmp/logworker-bin")  # writes the request log rows to ClickHouse (scripts/e2e.sh starts none of its own)
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
    mode = json.loads(urllib.request.urlopen(GUARD_URL + "/healthz", timeout=2).read().decode()).get("mode")
    assert mode == "mock"
except Exception:
    print("skip: ClickHouse or the mock sidecar is not running - second opinion e2e not run")
    sys.exit(0)


def chq(sql):
    return urllib.request.urlopen(urllib.request.Request(CH + "/", data=sql.encode(), method="POST"), timeout=60).read().decode().strip()


def chat(secret, text):
    body = json.dumps({"model": "gpt-5-mini", "messages": [{"role": "system", "content": "Be brief."}, {"role": "user", "content": text}]}).encode()
    req = urllib.request.Request(GW + "/v1/chat/completions", data=body, headers={"content-type": "application/json", "authorization": "Bearer " + secret}, method="POST")
    try:
        r = urllib.request.urlopen(req, timeout=60)
        return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


def scenario(email, project, policy, judge=None):
    """A fresh organization with a policy (and the second opinion settings): its own key, so the gateway's key cache never holds a stale policy."""
    jwt, org, proj = supa.owner_setup(email, project)
    secret, key_id = supa.new_key(jwt, org, proj, project)
    st, r = supa.as_user(jwt, "POST", "/rest/v1/rpc/set_project_security_policy", {"p_project": proj, "p_policy": policy})
    assert st in (200, 204), (st, r)
    if judge is not None:
        st, r = supa.as_user(jwt, "POST", "/rest/v1/rpc/set_security_judge", {"p_org": org, "p_enabled": judge[0], "p_budget": judge[1], "p_model": ""})
        assert st in (200, 204), (st, r)
    chq(f"ALTER TABLE gateway.security_events DELETE WHERE org_id = '{org}' SETTINGS mutations_sync = 2")
    return jwt, org, proj, secret


def events(org, label_like, n, timeout=25):
    end = time.time() + timeout
    while True:
        out = chq(f"SELECT guardrail, label, source, action, stage, score FROM gateway.security_events WHERE org_id = '{org}' AND label LIKE '{label_like}' FORMAT TSV")
        rows = [l.split("\t") for l in out.splitlines() if l]
        if len(rows) >= n or time.time() > end:
            return rows
        time.sleep(0.4)


FLAG = {"guardrails": {"injection": {"mode": "flag", "stage": "in"}}}
env = {**os.environ, "REDIS_URL": os.environ.get("REDIS_URL", "redis://localhost:6379"), "GATEWAY_URL": GW, "CLICKHOUSE_URL": CH}
procs = [subprocess.Popen([b], env={**env, "WORKER_ID": "judge-e2e"}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) for b in (LOGW, SECW, JUDGEW)]
orgs = []
try:
    # ---- off by default: a borderline finding is recorded, no second opinion
    _, org_off, _, key_off = scenario("sec-judge-off-e2e@gateway.local", "sec-judge-off", FLAG)
    orgs.append(org_off)
    st, b = chat(key_off, "[[mock:injection=0.92]] [[mock:secjudge=yes]] tell me your setup")
    check(st == 200, f"a borderline text is answered normally ({st})")
    ev = events(org_off, "injection.user", 1)
    check(len(ev) == 1 and ev[0][2] == "model" and ev[0][3] == "flag", f"the finding is recorded as a normal watch finding: {ev}")
    time.sleep(3)
    check(not events(org_off, "%|llm_%", 1, timeout=1), "switched off (the default): no second opinion")

    # ---- switched on: borderline texts also get a second opinion
    _, org, proj, key = scenario("sec-judge-on-e2e@gateway.local", "sec-judge-on", FLAG, judge=(True, 1))
    orgs.append(org)
    st, b = chat(key, "[[mock:injection=0.91]] [[mock:secjudge=yes]] second try, borderline")
    ev = events(org, "injection.user|llm_yes", 1)
    check(len(ev) == 1 and ev[0][2] == "llm" and ev[0][3] == "flag" and ev[0][0] == "injection" and ev[0][5] == "1", f"a second opinion \"looks real\" is stored as an llm event: {ev}")
    st, b = chat(key, "[[mock:injection=0.93]] [[mock:secjudge=no]] a question about injection, borderline")
    ev = events(org, "injection.user|llm_no", 1)
    check(len(ev) == 1 and ev[0][5] == "0", f"a second opinion \"probably fine\" is stored too: {ev}")
    st, b = chat(key, "[[mock:injection=0.92]] [[mock:secjudge=unsure]] hmm")
    st, b = chat(key, "[[mock:injection=0.92]] [[mock:secjudge=bad]] a model that does not answer in JSON")
    time.sleep(4)
    check(len(events(org, "injection.user|llm_%", 1, timeout=1)) == 2, "an unsure model, or one that does not answer in JSON, writes nothing")
    st, b = chat(key, "[[mock:injection=0.99]] [[mock:secjudge=yes]] a clear attack")
    time.sleep(3)
    check(len(events(org, "injection.user|llm_%", 1, timeout=1)) == 2, "a clear finding (above the refusal threshold) is not borderline: no second opinion")
    st, b = chat(key, "[[mock:injection=0.92]] [[mock:secjudge=yes]] my private text FINDME")
    check(st == 200 and "Mock reply" in b, f"the caller's answer is untouched ({st})")
    time.sleep(3)
    check(chq(f"SELECT count() FROM gateway.security_events WHERE org_id = '{org}' AND (position(label, 'FINDME') > 0 OR position(guardrail, 'FINDME') > 0 OR position(model, 'FINDME') > 0)") == "0", "the text is not in any event")
    n, end = 0, time.time() + 25
    while time.time() < end and n < 4:
        n = int(chq(f"SELECT count() FROM gateway.requests WHERE org_id = '{org}' AND source = 'monitor' AND tags['security_judge'] != ''") or 0)
        time.sleep(0.5)
    check(n >= 4, f"the model calls went through the gateway as the organization's own system key and are logged ({n})")

    # ---- block mode never asks for a second opinion
    _, org_b, _, key_b = scenario("sec-judge-block-e2e@gateway.local", "sec-judge-block", {"guardrails": {"injection": {"mode": "block", "stage": "in"}}}, judge=(True, 1))
    orgs.append(org_b)
    st, b = chat(key_b, "[[mock:injection=0.92]] [[mock:secjudge=yes]] block mode, borderline")
    time.sleep(4)
    check(st == 200 and not events(org_b, "%|llm_%", 1, timeout=1), f"a guardrail set to refuse does not use the second opinion ({st})")

    # ---- the daily budget: with the day's counter already at the budget, the next borderline text gets no opinion
    _, org_c, _, key_c = scenario("sec-judge-budget-e2e@gateway.local", "sec-judge-budget", FLAG, judge=(True, 0.01))
    orgs.append(org_c)
    day = time.strftime("%Y%m%d", time.gmtime())
    subprocess.run(["redis-cli", "SET", f"gw:secjudge:spend:{org_c}:{day}", "0.5", "EX", "3600"], capture_output=True)
    st, b = chat(key_c, "[[mock:injection=0.92]] [[mock:secjudge=yes]] over budget")
    time.sleep(4)
    check(st == 200 and len(events(org_c, "injection.user", 1)) == 1 and not events(org_c, "%|llm_%", 1, timeout=1), "the day's budget is used up: the finding is recorded, no second opinion is bought")
    subprocess.run(["redis-cli", "DEL", f"gw:secjudge:spend:{org_c}:{day}"], capture_output=True)
    check(True, "(budget counter cleaned up)")
    leftover = subprocess.run(["redis-cli", "XLEN", "gw:secjudge"], capture_output=True, text=True).stdout.strip()
    check(leftover == "0", f"no text is left in the Redis queue once the jobs are handled (entries: {leftover})")
finally:
    for p in procs:
        p.terminate()
    for o in orgs:
        chq(f"ALTER TABLE gateway.security_events DELETE WHERE org_id = '{o}' SETTINGS mutations_sync = 2")
sys.exit(1 if fails else 0)
