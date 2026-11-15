"""Tag budgets + hourly rollups end to end (module 2.2): real Supabase (budget created by a real owner), real Redis,
real ClickHouse (skipped if not running). GATEWAY_URL: a gateway with a 1s key-cache TTL."""
import os, sys, time, json, subprocess, urllib.request, datetime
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

def redis(*a):
    return subprocess.check_output(["redis-cli", "--raw", *a], text=True).strip()

def chq(sql):
    return urllib.request.urlopen(urllib.request.Request(CH + "/", data=sql.encode(), method="POST"), timeout=30).read().decode().strip()

ch_up = True
try:
    urllib.request.urlopen(CH + "/ping", timeout=2)
except Exception:
    ch_up = False

jwt, org, proj = supa.owner_setup(project="tagbudget-e2e")
st, me = supa.as_user(jwt, "GET", "/auth/v1/user")
uid = me["id"]
supa.service("DELETE", f"/rest/v1/tag_budgets?org_id=eq.{org}")
# spend counters are monthly and survive between runs: start from zero
for _k in redis("keys", "gw:spend:tag:" + org + ":*").split("\n"):
    if _k:
        redis("del", _k)

def create_budget(k, v, usd):
    return supa.as_user(jwt, "POST", "/rest/v1/tag_budgets", {"org_id": org, "tag_key": k, "tag_value": v, "monthly_budget_usd": usd, "created_by": uid}, {"Prefer": "return=representation"})

st, rows = create_budget("customer", "acme", 0.01)
check(st == 201, f"owner creates a tag budget through the Data API (RLS): customer=acme $0.01 [{st}]")
bid = rows[0]["id"]
st, _ = create_budget("customer", "acme", 5)
check(st == 409, "a second budget for the same tag is refused")
st, _ = create_budget("bad key!", "x", 1)
check(st == 400, "an invalid tag key is refused by the database")
time.sleep(1.8)  # key cache TTL: the gateway picks the org's budgets up with the next key lookup

secret, kid = supa.new_key(jwt, org, proj, "tagbudget", {})
O = openai.OpenAI(base_url=GW + "/v1", api_key=secret, max_retries=0)
BIG = dict(model="gpt-5-mini", max_tokens=600, messages=[{"role": "user", "content": "[[mock:words=500]] go"}])  # ~1000 micro-dollars real

w = None
if ch_up:
    w = subprocess.Popen([BIN], env={**os.environ, "WORKER_ID": "tag-e2e", "CLICKHOUSE_URL": CH}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    n, err = 0, None
    for _ in range(40):
        try:
            O.chat.completions.create(**BIG, extra_headers={"x-gateway-tags": "customer=acme,feature=summarize"}); n += 1
        except openai.APIStatusError as e:
            err = e
            break
    check(err is not None and err.status_code == 402 and err.code == "budget_exceeded", f"customer=acme: {n} requests succeed, then 402 budget_exceeded")
    check(6 <= n <= 11, f"each costs ~1000 micro-dollars, so ~9 fit in $0.01 (got {n})")
    h = err.response.headers
    check(h["x-gateway-budget-scope"] == "tag" and h["x-gateway-budget-tag"] == "customer=acme" and h["x-gateway-budget-period"] == "monthly", "the 402 names the tag budget")
    check("the tag customer=acme" in str(err) and "reset at" in str(err), "human-readable message: " + str(err)[:140])
    for tags in ("customer=globex", "feature=summarize", ""):
        r = O.chat.completions.with_raw_response.create(**BIG, extra_headers={"x-gateway-tags": tags} if tags else {})
        check(r.status_code == 200, f"other traffic is not limited by acme's budget (tags {tags!r})")
    mkeys = [x for x in redis("keys", "gw:spend:tag:" + org + ":*").split("\n") if ":m:" in x]
    spent = int(redis("get", mkeys[0])) if mkeys else 0
    check(900 * n <= spent <= 1100 * n and spent <= 10000, f"tag counter in Redis = real spend: {spent} micro-dollars after {n} requests")

    # Anthropic SDK path gets the same refusal
    import anthropic
    A = anthropic.Anthropic(base_url=GW, api_key=secret, max_retries=0)
    try:
        A.messages.create(model="gpt-5-mini", max_tokens=600, messages=BIG["messages"], extra_headers={"x-gateway-tags": "customer=acme"}); check(False, "anthropic 402")
    except anthropic.APIStatusError as e:
        check(e.status_code == 402 and e.body["error"]["type"] == "billing_error", "Anthropic SDK: 402 billing_error for the tag budget")

    # raising the budget takes effect; the counter persists
    st, _ = supa.as_user(jwt, "PATCH", f"/rest/v1/tag_budgets?id=eq.{bid}", {"monthly_budget_usd": 1})
    time.sleep(1.8)
    r = O.chat.completions.with_raw_response.create(**BIG, extra_headers={"x-gateway-tags": "customer=acme"})
    check(st in (200, 204) and r.status_code == 200, "owner raises the budget to $1: customer=acme works again")

    # events for the alerts engine
    ev = redis("xrange", "gw:events", "-", "+")
    check("customer=acme" in ev and "tag" in ev, "threshold events with scope=tag were published for the alerts engine")

    # ---- ClickHouse rollups ----
    if ch_up:
        time.sleep(1)
        end = time.time() + 25
        want = None
        while time.time() < end:
            got = int(chq(f"SELECT count() FROM gateway.requests WHERE key_id = '{kid}'"))
            if got >= n + 1 + 3 + 2 + 1:
                break
            time.sleep(0.5)
        raw = chq(f"SELECT tags['customer'] c, count(), toInt64(round(sum(cost_usd) * 1000000)) FROM gateway.requests FINAL WHERE org_id = '{org}' AND project_id = '{proj}' AND mapContains(tags, 'customer') GROUP BY c ORDER BY c FORMAT TSV")
        roll = chq(f"SELECT tag_value, sum(requests), toInt64(round(sum(cost_usd) * 1000000)) FROM gateway.requests_hourly_by_tag WHERE org_id = '{org}' AND tag_key = 'customer' AND project_id = '{proj}' GROUP BY tag_value ORDER BY tag_value FORMAT TSV")
        raw_tagged = raw
        check(raw_tagged == roll and "acme" in roll, f"per-tag spend from the hourly rollup equals the raw sums:\n{roll}")
        refused = chq(f"SELECT count() FROM gateway.requests WHERE key_id = '{kid}' AND status = 402")
        check(int(refused) >= 2, f"the 402s are logged ({refused} rows with status 402)")
        tot = chq(f"SELECT sum(requests), toInt64(round(sum(cost_usd) * 1000000)) FROM gateway.requests_hourly WHERE key_id = '{kid}' FORMAT TSV")
        rawt = chq(f"SELECT count(), toInt64(round(sum(cost_usd) * 1000000)) FROM gateway.requests WHERE key_id = '{kid}' FORMAT TSV")
        check(tot == rawt, f"per-key hourly rollup equals raw: {tot}")
    else:
        print("skip: ClickHouse not running - rollup comparison not run")
finally:
    if w:
        w.terminate()
    supa.service("DELETE", f"/rest/v1/tag_budgets?org_id=eq.{org}")
sys.exit(1 if fails else 0)
