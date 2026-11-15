"""Budgets end to end (module 1.16): REAL Supabase (keys with monthly/daily budgets made by a real owner), REAL Redis
(spend counters + threshold events), official SDKs. Budgets are stored with cent precision, so the smallest is $0.01;
[[mock:words=500]] makes the mock answer with 500 tokens so real spend (~1000 micro-dollars/request) reaches it.

GATEWAY_URL: a gateway with a 1s key-cache TTL."""
import os, sys, time, json, re, subprocess, datetime
import openai, anthropic
from concurrent.futures import ThreadPoolExecutor
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

def redis(*args):
    return subprocess.check_output(["redis-cli", "--raw", *args], text=True).strip()

def micros(kid, period="m"):
    now = datetime.datetime.now(datetime.timezone.utc)
    v = redis("get", f"gw:spend:{kid}:{period}:{now.strftime('%Y%m%d' if period == 'd' else '%Y%m')}")
    return int(v) if v else 0

def events(kid):
    out, cur = [], None
    for line in redis("xrange", "gw:events", "-", "+").split("\n"):
        if re.fullmatch(r"\d+-\d+", line):
            cur = {}
            out.append(cur)
        elif cur is not None:
            cur.setdefault("_buf", []).append(line)
    ev = []
    for e in out:
        b = e.pop("_buf", [])
        d = dict(zip(b[0::2], b[1::2]))
        if d.get("key_id") == kid:
            ev.append(d)
    return ev

def settle():
    time.sleep(1.8)

jwt, org, proj = supa.owner_setup()
def mk(name, settings):
    secret, kid = supa.new_key(jwt, org, proj, name, settings)
    return secret, kid, openai.OpenAI(base_url=GW + "/v1", api_key=secret, max_retries=0), anthropic.Anthropic(base_url=GW, api_key=secret, max_retries=0)

BIG = dict(model="gpt-5-mini", max_tokens=600, messages=[{"role": "user", "content": "[[mock:words=500]] go"}])   # estimate ~1.2k, real ~1k micro-dollars
now = datetime.datetime.now(datetime.timezone.utc)
next_month = (now.replace(day=1) + datetime.timedelta(days=32)).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
next_day = (now + datetime.timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)

# ---------- monthly budget: spend until the 402 ----------
secret, kid, O, A = mk("budget-monthly", {"monthly_budget_usd": 0.01})
n, last = 0, None
for _ in range(60):
    try:
        O.chat.completions.create(**BIG); n += 1
    except openai.APIStatusError as e:
        last = e
        break
spent = micros(kid)
check(last is not None and last.status_code == 402 and last.code == "budget_exceeded", f"monthly $0.01: {n} requests succeed, then 402 budget_exceeded")
check(7 <= n <= 11, f"each request costs ~1000 micro-dollars (real, from provider usage), so ~10 fit in $0.01 (got {n})")
check(900 * n <= spent <= 1100 * n and spent <= 10000, f"the Redis counter holds the REAL spend, settled from the reservation: {spent} micro-dollars after {n} requests (never above the budget)")
check(last.response.headers["x-gateway-budget-period"] == "monthly" and last.response.headers["x-gateway-budget-resets-at"] == next_month.strftime("%Y-%m-%dT%H:%M:%SZ"),
      f"the 402 says which budget and when it resets ({last.response.headers['x-gateway-budget-resets-at']})")
check("Monthly budget of $0.01" in str(last) and "reset at" in str(last), "the message is human-readable: " + str(last)[:150])
try:
    A.messages.create(model="gpt-5-mini", max_tokens=600, messages=[{"role": "user", "content": "[[mock:words=500]] go"}]); check(False, "anthropic 402")
except anthropic.APIStatusError as e:
    check(e.status_code == 402 and e.body["error"]["type"] == "billing_error", "Anthropic SDK: 402 billing_error from the same budget")
try:
    with O.chat.completions.with_streaming_response.create(**BIG, stream=True) as r:
        list(r.parse())
    check(False, "stream refused")
except openai.APIStatusError as e:
    check(e.status_code == 402, "a streaming request is refused with a normal 402 BEFORE any SSE byte")
ev = events(kid)
th = sorted((e["period"], e["threshold"]) for e in ev)
check(th == [("monthly", "100"), ("monthly", "50"), ("monthly", "80")], f"threshold events for the alerts engine: one each at 50%, 80% and 100% ({th})")
e100 = [e for e in ev if e["threshold"] == "100"][0]
check(e100["limit_usd"] == "0.010000" and e100["org_id"] == org and e100["key_prefix"] == secret[:12], "the event carries key, org, period and amounts")

# ---------- raising the budget takes effect; the counter persists ----------
st, _ = supa.as_user(jwt, "PATCH", f"/rest/v1/api_keys?id=eq.{kid}", {"monthly_budget_usd": 1})
settle()
before = micros(kid)
O.chat.completions.create(**BIG)
check(st in (200, 204) and micros(kid) > before, "owner raises the budget to $1.00: requests work again and keep adding to the SAME month's counter")

# ---------- daily budget ----------
secret, kid, O, A = mk("budget-daily", {"daily_budget_usd": 0.01, "monthly_budget_usd": 100})
derr = None
for _ in range(60):
    try:
        O.chat.completions.create(**BIG)
    except openai.APIStatusError as e:
        derr = e
        break
check(derr is not None and derr.status_code == 402 and derr.response.headers["x-gateway-budget-period"] == "daily" and derr.response.headers["x-gateway-budget-resets-at"] == next_day.strftime("%Y-%m-%dT%H:%M:%SZ") and "Daily budget" in str(derr),
      f"daily budget: 402 naming the DAILY budget, resetting at 00:00 UTC ({derr.response.headers['x-gateway-budget-resets-at']})")
check(micros(kid, "d") == micros(kid, "m") and micros(kid, "d") > 0, "daily and monthly counters advance together")
# simulate the next UTC day: the daily counter is keyed by the date, so tomorrow starts at zero without any job
today = now.strftime("%Y%m%d")
redis("rename", f"gw:spend:{kid}:d:{today}", f"gw:spend:{kid}:d:19990101")
check(O.chat.completions.with_raw_response.create(**BIG).status_code == 200, "with a fresh date the daily budget is available again (resets are period-keyed counters, not a job)")

# ---------- parallel requests cannot overspend ----------
secret, kid, O, A = mk("budget-parallel", {"monthly_budget_usd": 0.01})
SLOW = dict(model="gpt-5-mini", max_tokens=2500, messages=[{"role": "user", "content": "[[mock:slow=700ms]] hi"}])   # estimate ~5000 micro-dollars, real ~20
def go(_):
    try:
        O.chat.completions.create(**SLOW)
        return 200
    except openai.APIStatusError as e:
        return e.status_code
with ThreadPoolExecutor(30) as ex:
    codes = list(ex.map(go, range(30)))
ok, refused = codes.count(200), codes.count(402)
check(ok + refused == 30 and 1 <= ok <= 2 and refused >= 28, f"30 simultaneous requests whose worst case is ~$0.005 against $0.01: {ok} admitted, {refused} refused while those were in flight")
check(micros(kid) < 200, f"and afterwards the counter shows the real tiny spend ({micros(kid)} micro-dollars): the unused reservations were released")
check(O.chat.completions.with_raw_response.create(**SLOW).status_code == 200, "once settled, the headroom is available again")

# ---------- keys without a budget are untouched ----------
secret, kid, O, A = mk("no-budget", {})
for _ in range(5):
    O.chat.completions.create(**BIG)
check(micros(kid) == 0 and redis("keys", f"gw:spend:{kid}:*") == "", "a key without a budget creates no spend counters (no hot-path cost)")

sys.exit(1 if fails else 0)
