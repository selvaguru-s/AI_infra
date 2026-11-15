package server

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/ratelimit"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

// the mock provider charges 70 micro-dollars of provider cost per request; with a 5% markup that is 70 + ceil(3.5) = 74
const billed70 = 74

func creditKey(mut func(*keystore.KeyInfo)) keystore.KeyInfo {
	return bkey(func(k *keystore.KeyInfo) {
		k.Billing = keystore.BillingState{Enforced: true}
		if mut != nil {
			mut(k)
		}
	})
}

func avail(t *testing.T, e bEnv) int64 {
	t.Helper()
	a, known, err := e.cr.Available(context.Background(), "org-1")
	if err != nil || !known {
		t.Fatalf("%v %v", known, err)
	}
	return a
}

func TestAnEnforcedOrgPaysProviderCostPlusMarkup(t *testing.T) {
	c := &capSink{}
	e := newBudgetEnv(t, creditKey(nil), func(d *Deps) { d.RequestLog = []reqlog.Sink{c} })
	if r := bchat(e, "100"); r.Code != 200 {
		t.Fatalf("%d %s", r.Code, r.Body)
	}
	if got := avail(t, e); got != 5_000_000-billed70 {
		t.Fatalf("charged the real cost + 5%%, not the reservation: %d", 5_000_000-got)
	}
	if r := c.all()[0]; r.BilledUSD != 0.000074 || r.CostUSD < 0.00006 || r.CostUSD > 0.00008 {
		t.Fatalf("the log shows both the provider cost and what the customer paid: %+v", r)
	}
}

func TestGrandfatheredOrgsAreNeverChargedOrBlocked(t *testing.T) {
	c := &capSink{}
	e := newBudgetEnv(t, bkey(nil), func(d *Deps) { d.RequestLog = []reqlog.Sink{c} }) // Billing.Enforced is false
	e.cr.SetBalance(context.Background(), "org-1", 0)
	for i := 0; i < 3; i++ {
		if r := bchat(e, "100"); r.Code != 200 {
			t.Fatalf("an org with enforcement off works even with a zero balance: %d", r.Code)
		}
	}
	if _, known, _ := e.cr.Available(context.Background(), "org-1"); known && avail(t, e) != 0 {
		t.Fatal("no credit is ever deducted")
	}
	if c.all()[0].BilledUSD != 0 {
		t.Fatal("nothing billed")
	}
}

func TestInsufficientCreditIs402AndRollsBackEverythingElse(t *testing.T) {
	e := newBudgetEnv(t, creditKey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(1); k.TPM = intp(1000) }), nil)
	e.cr.SetBalance(context.Background(), "org-1", 100) // $0.0001: not enough for a request that could cost ~$0.0005
	rec := bchat(e, "50")
	em := errBody(t, rec)
	if rec.Code != 402 || em["code"] != "insufficient_credits" || em["type"] != "insufficient_quota" {
		t.Fatalf("%d %v", rec.Code, em)
	}
	msg := em["message"].(string)
	if !strings.Contains(msg, "$0.0001 of credit available") || !strings.Contains(msg, "https://app.test/billing") || rec.Header().Get("x-gateway-credit-available-usd") != "0.000100" {
		t.Fatalf("the message says how much is left and where to top up: %s", msg)
	}
	if len(e.oa.used) != 0 {
		t.Fatal("a refused request never reaches a provider")
	}
	if _, m := e.spent(t); m != 0 {
		t.Fatalf("the budget reservation was released: %d", m)
	}
	if res, _ := e.limiterTake(t); res < 990 {
		t.Fatalf("the tokens-per-minute reservation was released: %d left", res)
	}
	if got := avail(t, e); got != 100 {
		t.Fatalf("and nothing is held on the credit balance: %d", got)
	}
	// topping up fixes it immediately
	e.cr.SetBalance(context.Background(), "org-1", 5_000_000)
	if r := bchat(e, "50"); r.Code != 200 {
		t.Fatalf("after a top-up the same request works: %d", r.Code)
	}
}

func TestAZeroBalanceMeansOutOfCredit(t *testing.T) {
	e := newBudgetEnv(t, creditKey(nil), nil)
	e.cr.SetBalance(context.Background(), "org-1", 0)
	rec := bchat(e, "10")
	if em := errBody(t, rec); rec.Code != 402 || em["message"] != "Your organization is out of credit. Add credit at https://app.test/billing." {
		t.Fatalf("%d %v", rec.Code, em)
	}
	e.cr.SetBalance(context.Background(), "org-1", -500) // usage posted after the fact can overdraw slightly
	if rec := bchat(e, "10"); rec.Code != 402 {
		t.Fatalf("an overdrawn org is blocked until it tops up: %d", rec.Code)
	}
}

func TestFailedRequestsCostNothing(t *testing.T) {
	e := newBudgetEnv(t, creditKey(nil), nil)
	e.oa.fails["k-o"] = errProvider500()
	for i := 0; i < 3; i++ {
		bchat(e, "100")
	}
	if got := avail(t, e); got != 5_000_000 {
		t.Fatalf("provider failures are refunded in full: %d", got)
	}
	e.oa.fails["k-o"] = &providers.Error{Provider: "openai", Kind: providers.KindBadRequest, Status: 400, Message: "bad prompt"}
	bchat(e, "100")
	if got := avail(t, e); got != 5_000_000 {
		t.Fatalf("a rejected prompt is free too: %d", got)
	}
}

func TestPerOrgMarkupOverridesAndTheByokFee(t *testing.T) {
	zero, hundred := 0.0, 100.0
	e0 := newBudgetEnv(t, creditKey(func(k *keystore.KeyInfo) { k.Billing.MarkupPct = &zero }), nil)
	bchat(e0, "100")
	if got := avail(t, e0); got != 5_000_000-70 {
		t.Fatalf("an org negotiated to 0%% markup pays provider cost: %d", 5_000_000-got)
	}
	e1 := newBudgetEnv(t, creditKey(func(k *keystore.KeyInfo) { k.Billing.MarkupPct = &hundred }), nil)
	bchat(e1, "100")
	if got := avail(t, e1); got != 5_000_000-140 {
		t.Fatalf("100%% markup doubles it: %d", 5_000_000-got)
	}
	// BYOK: only the platform fee on provider cost (2% of 70 = 1.4 -> 2); with the default 0% fee nothing at all
	fee := 2.0
	byok := func(k *keystore.KeyInfo) { k.CredentialMode = "byok"; k.Billing.ByokFeePct = &fee }
	e2 := newBudgetEnv(t, creditKey(byok), func(d *Deps) {
		d.Creds = &providers.Resolver{Platform: fakeEnvCreds{}, BYOK: memBYOK{"openai": "THEIRS"}}
	})
	bchat(e2, "100")
	if got := avail(t, e2); got != 5_000_000-2 {
		t.Fatalf("BYOK pays only the fee: %d", 5_000_000-got)
	}
	e3 := newBudgetEnv(t, creditKey(func(k *keystore.KeyInfo) { k.CredentialMode = "byok" }), func(d *Deps) {
		d.Creds = &providers.Resolver{Platform: fakeEnvCreds{}, BYOK: memBYOK{"openai": "THEIRS"}}
	})
	e3.cr.SetBalance(context.Background(), "org-1", 0)
	if r := bchat(e3, "100"); r.Code != 200 {
		t.Fatalf("BYOK with a 0%% fee needs no credit at all: %d", r.Code)
	}
}

func TestStreamsAreChargedForUsageOrForWhatWasStreamed(t *testing.T) {
	mk := func(items ...streamItem) bEnv {
		st := newFakeStream(items...)
		return newBudgetEnv(t, creditKey(nil), func(d *Deps) { d.Providers = providers.NewRegistry(&fakeProvider{name: "openai", stream: st}) })
	}
	body := `{"model":"gpt-x","stream":true,"max_tokens":500,"messages":[{"role":"user","content":"hello there"}]}`
	e := mk(ck(`{"choices":[{"delta":{"content":"a"},"finish_reason":null}]}`), usageCk(10, 5, true))
	call(e.h, "POST", "/v1/chat/completions", body, nil, "")
	if got := avail(t, e); got != 5_000_000-billed70 {
		t.Fatalf("with usage: the real charge: %d", 5_000_000-got)
	}
	e = mk(ck(`{"choices":[{"delta":{"content":"a"},"finish_reason":null}]}`), ck(`{"choices":[{"delta":{"content":"b"},"finish_reason":null}]}`))
	call(e.h, "POST", "/v1/chat/completions", body, nil, "")
	if paid := 5_000_000 - avail(t, e); paid < 20 || paid > 100 {
		t.Fatalf("a stream that ended without usage pays for what was streamed, not the %d-micro worst case: %d", 5000, paid)
	}
}

func TestCreditStoreOutagePolicy(t *testing.T) {
	e := newBudgetEnv(t, creditKey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(1); k.TPM = intp(1000) }), nil)
	e.mr.Close()
	if r := bchat(e, "100"); r.Code != 200 {
		t.Fatalf("default: availability first: %d", r.Code)
	}
	e2 := newBudgetEnv(t, creditKey(nil), func(d *Deps) { d.CreditFailClosed = true })
	e2.mr.Close()
	rec := bchat(e2, "100")
	if em := errBody(t, rec); rec.Code != 503 || em["code"] != "credit_check_unavailable" || len(e2.oa.used) != 0 {
		t.Fatalf("CREDIT_FAIL_CLOSED refuses: %d %v", rec.Code, em)
	}
}

func TestParallelRequestsCannotSpendMoreCreditThanTheBalance(t *testing.T) {
	slow := &slowProvider{name: "openai", delay: 80 * time.Millisecond}
	e := newBudgetEnv(t, creditKey(nil), func(d *Deps) { d.Providers = providers.NewRegistry(slow) })
	e.cr.SetBalance(context.Background(), "org-1", 3000) // each request holds ~532 (worst case 506 x 1.05): five fit at once
	var ok, refused atomic.Int64
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			switch bchat(e, "50").Code {
			case 200:
				ok.Add(1)
			case 402:
				refused.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()
	if ok.Load() != 5 || refused.Load() != 35 || slow.maxConcurrent.Load() != 5 {
		t.Fatalf("40 simultaneous requests, credit for 5 in flight: ok=%d refused=%d concurrent=%d", ok.Load(), refused.Load(), slow.maxConcurrent.Load())
	}
	if got := avail(t, e); got != 3000-5*billed70 {
		t.Fatalf("settled to the real charge, reservations released: %d", got)
	}
	if bchat(e, "50").Code != 200 {
		t.Fatal("released headroom admits more")
	}
}

func TestCacheHitsAreFree(t *testing.T) {
	c := &capSink{}
	e := newBudgetEnv(t, creditKey(func(k *keystore.KeyInfo) { k.Cache = keystore.CacheSettings{ExactEnabled: true} }), func(d *Deps) { d.RequestLog = []reqlog.Sink{c} })
	cchat(e, "hello", "")
	waitStored(t, e)
	before := avail(t, e)
	cchat(e, "hello", "")
	if avail(t, e) != before || c.all()[1].BilledUSD != 0 {
		t.Fatal("a cache hit is never billed")
	}
	e.cr.SetBalance(context.Background(), "org-1", 0)
	if code, h, _ := cchat(e, "hello", ""); code != 200 || h["cache"] != "hit" {
		t.Fatalf("hits work even with no credit: %d %v", code, h)
	}
}

func (e bEnv) limiterTake(t *testing.T) (int64, error) {
	t.Helper()
	res, err := ratelimit.NewRedis(e.rdb).Take(context.Background(), "key-1:tpm", 1000, 0)
	return res.Remaining, err
}
