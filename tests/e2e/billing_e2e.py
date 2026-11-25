"""Prepaid credits end to end (module 2.8): real Supabase (ledger, RLS, Auth), real Redis, the real gateway and billing worker.
GATEWAY_URL: a gateway with BILLING_DUMMY_SECRET=$BILLING_DUMMY_SECRET and a 1s key-cache TTL; the billing worker runs with a 1s flush."""
import os, sys, time, json, hmac, hashlib, subprocess
import openai
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
SECRET = os.environ.get("BILLING_DUMMY_SECRET", "e2e-dummy-secret")
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1

def redis(*a):
    return subprocess.check_output(["redis-cli", "--raw", *a], text=True).strip()

def balance(org):
    st, rows = supa.service("GET", f"/rest/v1/org_balances?org_id=eq.{org}&select=balance_micro")
    return int(rows[0]["balance_micro"]) if rows else 0

def ledger(org, kind):
    st, rows = supa.service("GET", f"/rest/v1/credit_ledger?org_id=eq.{org}&kind=eq.{kind}&select=amount_micro,idem")
    return rows

def adjust(org, micro):
    st, rows = supa.service("POST", "/rest/v1/rpc/billing_apply", {"p_org": org, "p_kind": "adjustment", "p_amount": micro, "p_idem": f"e2e:{time.time_ns()}", "p_ref": "e2e", "p_meta": {}})
    assert st == 200, (st, rows)
    redis("del", f"gw:credit:{org}")  # the gateway re-reads the ledger balance on the next request

def settled_balance(org, quiet=2.5, secs=20):
    """The balance once the billing worker (1 s flush) has charged every earlier request: unchanged for `quiet` seconds."""
    end, last, since = time.time() + secs, balance(org), time.time()
    while time.time() < end:
        time.sleep(0.5)
        b = balance(org)
        if b != last:
            last, since = b, time.time()
        elif time.time() - since >= quiet:
            break
    return last

def wait(cond, secs=15):
    end = time.time() + secs
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.4)
    return False

def webhook(body, secret=SECRET, ts=None):
    raw = json.dumps(body)
    ts = ts or int(time.time())
    sig = hmac.new(secret.encode(), f"{ts}.{raw}".encode(), hashlib.sha256).hexdigest()
    return supa.http("POST", f"{GW}/billing/webhooks/dummy", {"X-Dummy-Signature": f"t={ts},v1={sig}"}, body)

jwt, org, proj = supa.owner_setup("billing-e2e@gateway.local", "billing-e2e")
other_jwt, _ = supa.ensure_user("billing-other@gateway.local")
secret, kid = supa.new_key(jwt, org, proj, "billing", {})
# enforce credit for this org; start from exactly $1.00
st, _ = supa.service("PATCH", f"/rest/v1/org_billing?org_id=eq.{org}", {"enforced": True, "markup_pct": None, "byok_fee_pct": None})
adjust(org, 1_000_000 - balance(org))
time.sleep(1.8)  # key cache TTL: the gateway picks up enforced=true
client = openai.OpenAI(base_url=GW + "/v1", api_key=secret)

def chat():
    try:
        client.chat.completions.create(model="gpt-5-mini", messages=[{"role": "user", "content": "hi"}], max_tokens=20)
        return 200
    except openai.APIStatusError as e:
        return e.status_code

base_lines = {r["idem"] for r in ledger(org, "usage")}  # the ledger is append-only: only count THIS run's usage
# 1. usage is charged and posted to the ledger by the worker
check(balance(org) == 1_000_000, "the org starts with exactly $1.00")
check(all(chat() == 200 for _ in range(3)), "an enforced org with credit can make requests")
check(wait(lambda: len({r["idem"] for r in ledger(org, "usage")} - base_lines) >= 1), "the billing worker posted the usage to the ledger")
time.sleep(2)
new_lines = [r for r in ledger(org, "usage") if r["idem"] not in base_lines]
used = -sum(int(r["amount_micro"]) for r in new_lines)
check(used > 0 and balance(org) == 1_000_000 - used, f"the balance equals $1.00 minus the posted usage ({used} micro-dollars)")
check(len({r["idem"] for r in new_lines}) == len(new_lines), "every usage line has its own idempotency key")

# 2. running out of credit
adjust(org, -(balance(org) - 5))  # leave 5 micro-dollars: less than any request can cost
time.sleep(1.5)
try:
    client.chat.completions.create(model="gpt-5-mini", messages=[{"role": "user", "content": "hi"}], max_tokens=20)
    check(False, "a request with no credit is refused")
except openai.APIStatusError as e:
    body = e.body or {}
    check(e.status_code == 402 and body.get("code") == "insufficient_credits", f"no credit: HTTP 402 insufficient_credits [{e.status_code}]")
    check("billing" in (body.get("message") or ""), "the error says where to add credit")

# 3. top-up through checkout + a signed webhook
st, d = supa.as_user(jwt, "POST", "/rest/v1/rpc/can_manage_billing", {"p_org": org})
check(d is True, "the owner can manage billing")
def checkout(token, usd, org_id=org):
    return supa.http("POST", f"{GW}/admin/v1/billing/checkout", {"Authorization": f"Bearer {token}"}, {"org_id": org_id, "amount_usd": usd, "provider": "dummy"})
st, _ = checkout(other_jwt, 10)
check(st == 403, f"a user who is not in the org cannot start a checkout [{st}]")
st, _ = supa.http("POST", f"{GW}/admin/v1/billing/checkout", {}, {"org_id": org, "amount_usd": 10})
check(st == 401, f"no session: 401 [{st}]")
st, _ = checkout(jwt, 1)
check(st == 400, f"below the minimum top-up is refused [{st}]")
st, _ = checkout(jwt, 99999999)
check(st == 400, f"above the maximum is refused [{st}]")
st, co = checkout(jwt, 25)
check(st == 200 and co["amount_cents"] == 2500 and co["checkout_url"].endswith("/billing/checkout/" + co["ref"]), f"checkout created [{st}]")
ref = co["ref"]
before = balance(org)
evt = {"id": f"evt_{time.time_ns()}", "type": "payment.succeeded", "payment_ref": ref, "amount_cents": 2500}
st, _ = webhook(evt, secret="wrong-secret")
check(st == 401 and balance(org) == before, "a webhook with a wrong signature is rejected and credits nothing")
st, _ = webhook(evt, ts=int(time.time()) - 3600)
check(st == 401, "a correctly signed but old (replayed) webhook is rejected")
st, _ = webhook({**evt, "amount_cents": 99900})
check(st == 422 and balance(org) == before, "a webhook whose amount differs from the checkout credits nothing")
st, r = webhook(evt)
check(st == 200 and r.get("result") == "credited", f"the signed webhook credits the payment [{st} {r}]")
check(balance(org) == before + 25_000_000, "balance went up by exactly $25.00")
st, r = webhook(evt)
check(st == 200 and r.get("result") == "duplicate" and balance(org) == before + 25_000_000, "delivering the same event again changes nothing")
st, r = webhook({**evt, "id": f"evt_{time.time_ns()}"})
check(st == 200 and balance(org) == before + 25_000_000, "a retry with a NEW event id for the same payment still credits once")
st, rows = supa.as_user(jwt, "GET", f"/rest/v1/payments?provider_ref=eq.{ref}&select=status,receipt_no")
check(rows and rows[0]["status"] == "succeeded", "the payment shows as succeeded to the owner (RLS)")
st, rows = supa.as_user(other_jwt, "GET", f"/rest/v1/payments?provider_ref=eq.{ref}&select=status")
check(rows == [], "another organization's user cannot see this payment")
time.sleep(1.5)
check(chat() == 200, "after the top-up requests work again immediately")

# 4. a declined payment credits nothing and is final
st, co2 = checkout(jwt, 10)
b2 = settled_balance(org)  # the chat above is charged asynchronously; read the balance after that
st, r = webhook({"id": f"evt_{time.time_ns()}", "type": "payment.failed", "payment_ref": co2["ref"], "amount_cents": 1000, "failure_reason": "Declined (test)"})
check(st == 200 and r.get("result") == "failed" and balance(org) == b2, f"a failed payment is recorded and credits nothing [{st} {r} {balance(org) - b2}]")
st, _ = webhook({"id": f"evt_{time.time_ns()}", "type": "payment.succeeded", "payment_ref": co2["ref"], "amount_cents": 1000})
check(st == 422 and balance(org) == b2, f"a failed payment cannot be paid afterwards [{st} {balance(org) - b2}]")

# 5. the ledger is append-only and readable by the owner only
st, rows = supa.as_user(jwt, "GET", f"/rest/v1/credit_ledger?org_id=eq.{org}&select=id&limit=1")
check(st == 200 and len(rows) == 1, "the owner reads the credit ledger")
st, rows = supa.as_user(jwt, "PATCH", f"/rest/v1/credit_ledger?org_id=eq.{org}", {"amount_micro": 1})
check(st in (401, 403) or rows in ([], None), f"a user cannot edit the ledger [{st}]")
st, rows = supa.as_user(other_jwt, "GET", f"/rest/v1/credit_ledger?org_id=eq.{org}&select=id")
check(rows == [], "another organization's user cannot read the ledger")

# 6. B1: usage of a deleted organization is dropped, not retried forever
gone_email = f"billing-gone-{time.time_ns()}@gateway.local"
gone_jwt, gone_org, _ = supa.owner_setup(gone_email, "billing-gone")
st, _ = supa.service("DELETE", f"/rest/v1/orgs?id=eq.{gone_org}")
check(st in (200, 204), f"setup: the organization is deleted [{st}]")
# a stale Redis entry with usage nobody can post any more (what a deleted org left behind before this fix)
redis("hset", f"gw:credit:{gone_org}", "sb", "1000000", "pending", "500000")
check(redis("exists", f"gw:credit:{gone_org}") == "1", "setup: the stale credit entry exists")
check(wait(lambda: redis("exists", f"gw:credit:{gone_org}") == "0", 20), "the worker drops the deleted organization's entry instead of retrying it forever")
check(balance(org) is not None and chat() in (200, 402), "other organizations are still served and charged after that")
supa.service("DELETE", f"/auth/v1/admin/users/{supa.ensure_user(gone_email)[1]}")  # clean up the throwaway user

print("\nbilling e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
