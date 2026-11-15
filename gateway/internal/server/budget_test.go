package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/billing"
	"github.com/selva/ai-gateway/gateway/internal/budget"
	"github.com/selva/ai-gateway/gateway/internal/cache"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/ratelimit"
)

// A mock provider reports 10 prompt + 5 completion tokens; gpt-x costs $2/$10 per 1M: real cost = 70 micro-dollars.
// A request with max_tokens=100 reserves about 100*10 + 3*2 = 1006 micro-dollars.
const realCostMicros = 70

type testBalance struct{ bal map[string]int64 }

func (t *testBalance) Balance(_ context.Context, org string) (int64, error) { return t.bal[org], nil }

type bEnv struct {
	cr     *billing.Credits
	h      http.Handler
	mr     *miniredis.Miniredis
	rdb    *redis.Client
	store  *budget.Redis
	now    *time.Time
	oa     *credProvider
	events *redis.Client
}

func fbytes(f float64) *float64 { return &f }

func newBudgetEnv(t *testing.T, info keystore.KeyInfo, tweak func(*Deps)) bEnv {
	t.Helper()
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	now := time.Date(2026, 11, 14, 15, 30, 0, 0, time.UTC)
	mr.SetTime(now)
	store := budget.NewRedis(rdb)
	oa := &credProvider{name: "openai", fails: map[string]error{}}
	maxOut := 4096
	tbal := &testBalance{bal: map[string]int64{"org-1": 5_000_000}}
	cr := &billing.Credits{RDB: rdb, Source: tbal}
	d := Deps{Credits: cr, BillingSettings: func(context.Context) billing.Settings { return billing.Settings{DefaultMarkupPct: 5} }, DashboardURL: "https://app.test", Keys: oneKey{info}, Providers: providers.NewRegistry(oa), Log: slogJSON(&syncBuf{}),
		Limiter: ratelimit.NewRedis(rdb), Cache: cache.NewRedis(rdb), Budget: store, BudgetEvents: budget.NewRedisEvents(rdb), Now: func() time.Time { return now },
		Creds: &providers.Resolver{Platform: fakeEnvCreds{"openai": "k-o"}},
		Models: fakeModels{"gpt-x": {PublicName: "gpt-x", MaxOutputTokens: &maxOut, Capabilities: catalog.Capabilities{Chat: true, Tools: true}, Routes: []catalog.Route{
			{Provider: "openai", ProviderModelID: "gpt-x", Priority: 1, Enabled: true, InputPrice: 2, OutputPrice: 10}}},
			"claude-x": {PublicName: "claude-x", Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{
				{Provider: "openai", ProviderModelID: "claude-x", Priority: 1, Enabled: true, InputPrice: 2, OutputPrice: 10}}}}}
	if tweak != nil {
		tweak(&d)
	}
	return bEnv{cr: cr, h: New(d), mr: mr, rdb: rdb, store: store, now: &now, oa: oa, events: rdb}
}

func (e bEnv) spent(t *testing.T) (day, month int64) {
	t.Helper()
	res, err := e.store.Reserve(context.Background(), "key-1", *e.now, budget.NoLimit, budget.NoLimit, 0)
	if err != nil {
		t.Fatal(err)
	}
	return res.Totals.Daily, res.Totals.Monthly
}

func bkey(mut func(*keystore.KeyInfo)) keystore.KeyInfo {
	k := keystore.KeyInfo{ID: "key-1", OrgID: "org-1", ProjectID: "p", Prefix: "gw_live_0123"}
	if mut != nil {
		mut(&k)
	}
	return k
}

func bchat(e bEnv, maxTokens string) *httptest.ResponseRecorder {
	body := `{"model":"gpt-x","max_tokens":` + maxTokens + `,"messages":[{"role":"user","content":"hello there"}]}`
	return call(e.h, "POST", "/v1/chat/completions", body, nil, "")
}

func TestBudgetExceededIsA402WithAClearMessage(t *testing.T) {
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(0.0015) }), nil) // 1500 micros
	if r := bchat(e, "100"); r.Code != 200 {
		t.Fatalf("first request fits: %d %s", r.Code, r.Body)
	}
	rec := bchat(e, "100") // spent 70, +1006 estimate = 1076 <= 1500 still fits
	if rec.Code != 200 {
		t.Fatalf("%d", rec.Code)
	}
	rec = bchat(e, "1000") // estimate ~10006 micros: more than the whole budget
	em := errBody(t, rec)
	if rec.Code != 402 || em["code"] != "budget_exceeded" || em["type"] != "insufficient_quota" {
		t.Fatalf("%d %v", rec.Code, em)
	}
	msg := em["message"].(string)
	if !strings.Contains(msg, "Monthly budget of $0.0015 for this API key") || !strings.Contains(msg, "remaining") || !strings.Contains(msg, "Lower max_tokens") || !strings.Contains(msg, "2026-12-01T00:00:00Z") {
		t.Fatalf("a request whose worst case does not fit says so and when the budget resets: %s", msg)
	}
	if rec.Header().Get("x-gateway-budget-period") != "monthly" || rec.Header().Get("x-gateway-budget-resets-at") != "2026-12-01T00:00:00Z" {
		t.Fatalf("%v", rec.Header())
	}
	if len(e.oa.used) != 2 {
		t.Fatalf("a refused request never reaches a provider: %d", len(e.oa.used))
	}
	// exhaust it for real: refused once the next request's worst case no longer fits, with the reset time in the message
	for i := 0; i < 40 && bchat(e, "10").Code == 200; i++ {
	}
	rec = bchat(e, "10")
	if em := errBody(t, rec); rec.Code != 402 || !strings.Contains(em["message"].(string), "2026-12-01T00:00:00Z") {
		t.Fatalf("%d %v", rec.Code, em)
	}
	if _, m := e.spent(t); m > 1500 {
		t.Fatalf("spend never exceeds the budget here: %d", m)
	}
}

func TestBudgetErrorsFollowTheCallersAPIFormat(t *testing.T) {
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.DailyBudgetUSD = fbytes(0) }), nil)
	rec := call(e.h, "POST", "/v1/messages", `{"model":"claude-x","max_tokens":5,"messages":[{"role":"user","content":"hi"}]}`, nil, "")
	typ, msg := antErrBody(t, rec)
	if rec.Code != 402 || typ != "billing_error" || !strings.Contains(msg, "Daily budget") {
		t.Fatalf("Anthropic-format callers get billing_error: %d %s", rec.Code, rec.Body)
	}
}

func TestSpendIsSettledToTheRealCostAndFailuresAreRefunded(t *testing.T) {
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(1) }), nil)
	if r := bchat(e, "100"); r.Code != 200 {
		t.Fatal(r.Code)
	}
	if day, month := e.spent(t); day != realCostMicros || month != realCostMicros {
		t.Fatalf("reserved ~1006 but settled to the REAL cost (%d): day=%d month=%d", realCostMicros, day, month)
	}
	e.oa.fails["k-o"] = &providers.Error{Provider: "openai", Kind: providers.KindServer, Status: 500, Message: "down"}
	for i := 0; i < 3; i++ {
		bchat(e, "100")
	}
	if _, month := e.spent(t); month != realCostMicros {
		t.Fatalf("failed requests cost nothing: %d", month)
	}
	e.oa.fails["k-o"] = &providers.Error{Provider: "openai", Kind: providers.KindBadRequest, Status: 400, Message: "bad prompt"}
	bchat(e, "100")
	if _, month := e.spent(t); month != realCostMicros {
		t.Fatalf("a rejected prompt cost nothing either: %d", month)
	}
}

func TestDailyAndMonthlyBudgetsAndTheMidnightReset(t *testing.T) {
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.DailyBudgetUSD = fbytes(0.0004); k.MonthlyBudgetUSD = fbytes(1) }), nil) // 400 micros/day
	n := 0
	for n < 30 && bchat(e, "10").Code == 200 {
		n++
	}
	rec := bchat(e, "10")
	em := errBody(t, rec)
	if rec.Code != 402 || !strings.Contains(em["message"].(string), "Daily budget") || rec.Header().Get("x-gateway-budget-period") != "daily" ||
		rec.Header().Get("x-gateway-budget-resets-at") != "2026-11-15T00:00:00Z" || n < 3 {
		t.Fatalf("after %d requests: %d %v %v", n, rec.Code, em, rec.Header())
	}
	*e.now = time.Date(2026, 11, 14, 23, 59, 59, 0, time.UTC)
	if bchat(e, "10").Code != 402 {
		t.Fatal("one second before midnight UTC the day's budget is still used up")
	}
	*e.now = time.Date(2026, 11, 15, 0, 0, 0, 0, time.UTC)
	if r := bchat(e, "10"); r.Code != 200 {
		t.Fatalf("00:00 UTC: the daily budget is fresh again: %d %s", r.Code, r.Body)
	}
	day, month := e.spent(t)
	if day != realCostMicros || month <= day {
		t.Fatalf("a new day starts at zero while the month keeps counting: day=%d month=%d", day, month)
	}
}

func TestFrozenKeyAndKeysWithoutBudgets(t *testing.T) {
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(0) }), nil)
	rec := bchat(e, "10")
	if em := errBody(t, rec); rec.Code != 402 || !strings.Contains(em["message"].(string), "has been reached") {
		t.Fatalf("a $0 budget freezes the key: %d %v", rec.Code, em)
	}
	e2 := newBudgetEnv(t, bkey(nil), nil)
	for i := 0; i < 5; i++ {
		if r := bchat(e2, "100"); r.Code != 200 {
			t.Fatal(r.Code)
		}
	}
	for _, k := range e2.mr.Keys() {
		if strings.HasPrefix(k, "gw:spend:") {
			t.Fatalf("a key without a budget costs no Redis traffic: %s", k)
		}
	}
}

func TestBudgetRejectionReturnsTheTokenReservation(t *testing.T) {
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(0.0005); k.TPM = intp(1000) }), nil)
	for i := 0; i < 5; i++ {
		if bchat(e, "1000").Code != 402 { // estimate $0.01 > $0.0005
			t.Fatal("expected 402")
		}
	}
	res, _ := ratelimit.NewRedis(e.rdb).Take(context.Background(), "key-1:tpm", 1000, 0)
	if res.Remaining < 990 {
		t.Fatalf("five refused requests must not eat the tokens-per-minute bucket: %d left", res.Remaining)
	}
}

func TestReservationUsesTheMostExpensiveRouteAndStreamsSettle(t *testing.T) {
	var inFlight int64
	var maxOut = 4096
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(1) }), func(d *Deps) {
		p := &peekProvider{name: "openai"}
		cheap := &peekProvider{name: "anthropic"}
		d.Providers = providers.NewRegistry(p, cheap)
		d.Creds = &providers.Resolver{Platform: fakeEnvCreds{"openai": "k", "anthropic": "k"}}
		d.Models = fakeModels{"gpt-x": {PublicName: "gpt-x", MaxOutputTokens: &maxOut, Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{
			{Provider: "anthropic", ProviderModelID: "c", Priority: 1, Enabled: true, InputPrice: 1, OutputPrice: 1}, // cheap, tried first
			{Provider: "openai", ProviderModelID: "p", Priority: 2, Enabled: true, InputPrice: 3, OutputPrice: 30}}}} // expensive fallback
		cheap.hook = func() { inFlight, _ = peek(d, "key-1", d.Now()) }
		cheap.err = &providers.Error{Provider: "anthropic", Kind: providers.KindServer, Status: 500, Message: "x"}
	})
	bchat(e, "100")
	// reserved at the PRICIEST route (3*in + 30*100 = ~3009 micros), not the cheap first route (~103)
	if inFlight < 3000 || inFlight > 3100 {
		t.Fatalf("failover may land on the expensive route, so the reservation must cover it: %d", inFlight)
	}
}

type peekProvider struct {
	name string
	hook func()
	err  error
}

func (p *peekProvider) Name() string { return p.name }
func (p *peekProvider) Chat(ctx context.Context, c providers.ChatCall) (*providers.ChatResult, error) {
	if p.hook != nil {
		p.hook()
	}
	if p.err != nil {
		return nil, p.err
	}
	return &providers.ChatResult{Body: []byte(`{"id":"x","choices":[]}`), Usage: chat.Usage{PromptTokens: 10, CompletionTokens: 5}}, nil
}
func (p *peekProvider) ChatStream(ctx context.Context, c providers.ChatCall) (providers.ChatStream, error) {
	return nil, errors.New("not used")
}

func peek(d *Deps, key string, now time.Time) (int64, error) {
	res, err := d.Budget.Reserve(context.Background(), key, now, budget.NoLimit, budget.NoLimit, 0)
	return res.Totals.Monthly, err
}

func TestStreamsSettleToRealUsageOrToWhatWasActuallyStreamed(t *testing.T) {
	mk := func(items ...streamItem) bEnv {
		st := newFakeStream(items...)
		return newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(1) }), func(d *Deps) {
			d.Providers = providers.NewRegistry(&fakeProvider{name: "openai", stream: st})
		})
	}
	sbody := `{"model":"gpt-x","stream":true,"max_tokens":500,"messages":[{"role":"user","content":"hello there"}]}`
	// with usage: the real cost
	e := mk(ck(`{"choices":[{"delta":{"content":"a"},"finish_reason":null}]}`), usageCk(10, 5, true))
	call(e.h, "POST", "/v1/chat/completions", sbody, nil, "")
	if _, m := e.spent(t); m != realCostMicros {
		t.Fatalf("stream with usage settles to the real cost: %d", m)
	}
	// the client left: no usage; charge the prompt estimate + roughly one token per chunk, NOT the 5000-micro reservation
	e = mk(ck(`{"choices":[{"delta":{"content":"a"},"finish_reason":null}]}`), ck(`{"choices":[{"delta":{"content":"b"},"finish_reason":null}]}`),
		ck(`{"choices":[{"delta":{"content":"c"},"finish_reason":null}]}`))
	call(e.h, "POST", "/v1/chat/completions", sbody, nil, "")
	_, m := e.spent(t)
	if m < 30 || m > 80 { // ~3 chunks * 10 + prompt ~6
		t.Fatalf("a stream that ended without usage is charged for what was streamed (~40 micros), not the worst case: %d", m)
	}
	// a stream that fails before the first token is refunded entirely
	e = newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(1) }), func(d *Deps) {
		d.Providers = providers.NewRegistry(&fakeProvider{name: "openai", streamErr: &providers.Error{Provider: "openai", Kind: providers.KindServer, Status: 500, Message: "x"}})
	})
	call(e.h, "POST", "/v1/chat/completions", sbody, nil, "")
	if _, m := e.spent(t); m != 0 {
		t.Fatalf("%d", m)
	}
}

func TestParallelRequestsThroughHTTPCannotOverspend(t *testing.T) {
	slow := &slowProvider{name: "openai", delay: 80 * time.Millisecond}
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(0.0025) }), func(d *Deps) { // 2500 micros
		d.Providers = providers.NewRegistry(slow)
	})
	var ok, refused atomic.Int64
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			switch bchat(e, "100").Code {
			case 200:
				ok.Add(1)
			case 402:
				refused.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()
	// each reserves ~1006: only two fit in 2500 at the same time; the other 38 are refused while those are in flight
	if ok.Load() != 2 || refused.Load() != 38 {
		t.Fatalf("40 simultaneous requests, budget for 2 in flight: ok=%d refused=%d", ok.Load(), refused.Load())
	}
	if slow.maxConcurrent.Load() != 2 {
		t.Fatalf("at most 2 reached the provider at once: %d", slow.maxConcurrent.Load())
	}
	if _, m := e.spent(t); m != 2*realCostMicros {
		t.Fatalf("settled spend is the real cost of the two: %d", m)
	}
	// once they settle, the freed headroom admits more
	if bchat(e, "100").Code != 200 {
		t.Fatal("settlement releases the unused part of the reservations")
	}
}

type slowProvider struct {
	name          string
	delay         time.Duration
	cur           atomic.Int64
	maxConcurrent atomic.Int64
}

func (p *slowProvider) Name() string { return p.name }
func (p *slowProvider) Chat(ctx context.Context, c providers.ChatCall) (*providers.ChatResult, error) {
	n := p.cur.Add(1)
	for {
		old := p.maxConcurrent.Load()
		if n <= old || p.maxConcurrent.CompareAndSwap(old, n) {
			break
		}
	}
	time.Sleep(p.delay)
	p.cur.Add(-1)
	return &providers.ChatResult{Body: []byte(`{"id":"x","choices":[]}`), Usage: chat.Usage{PromptTokens: 10, CompletionTokens: 5}}, nil
}
func (p *slowProvider) ChatStream(ctx context.Context, c providers.ChatCall) (providers.ChatStream, error) {
	return nil, errors.New("not used")
}

func TestThresholdEventsAt80And100Percent(t *testing.T) {
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(0.001) }), nil) // 1000 micros
	for i := 0; i < 40; i++ {
		bchat(e, "10")
	}
	msgs, err := e.events.XRange(context.Background(), "gw:events", "-", "+").Result()
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]int{}
	for _, m := range msgs {
		if m.Values["type"] == "budget.threshold" && m.Values["period"] == "monthly" && m.Values["key_id"] == "key-1" && m.Values["org_id"] == "org-1" {
			got[m.Values["threshold"].(string)]++
		}
	}
	if got["50"] != 1 || got["80"] != 1 || got["100"] != 1 || len(got) != 3 {
		t.Fatalf("exactly one 50%%, one 80%% and one 100%% event over 40 requests: %v", got)
	}
	// the next month is a new period: the events can fire again
	*e.now = time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)
	e.mr.SetTime(*e.now)
	for i := 0; i < 40; i++ {
		bchat(e, "10")
	}
	msgs, _ = e.events.XRange(context.Background(), "gw:events", "-", "+").Result()
	if len(msgs) != 6 {
		t.Fatalf("a new period gets its own events: %d", len(msgs))
	}
}

func TestBudgetStoreOutagePolicy(t *testing.T) {
	broken := &brokenBudget{}
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(0.001); k.TPM = intp(1000) }), func(d *Deps) { d.Budget = broken })
	if r := bchat(e, "100"); r.Code != 200 {
		t.Fatalf("default: availability first, spend is reconciled from logs later: %d", r.Code)
	}
	e = newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(0.001); k.TPM = intp(1000) }), func(d *Deps) { d.Budget = broken; d.BudgetFailClosed = true })
	rec := bchat(e, "100")
	if em := errBody(t, rec); rec.Code != 503 || em["code"] != "budget_check_unavailable" || len(e.oa.used) != 0 {
		t.Fatalf("BUDGET_FAIL_CLOSED refuses: %d %v", rec.Code, em)
	}
	if res, _ := ratelimit.NewRedis(e.rdb).Take(context.Background(), "key-1:tpm", 1000, 0); res.Remaining < 990 {
		t.Fatalf("and gives the token reservation back: %d", res.Remaining)
	}
	// a key with no budget is unaffected by a broken budget store
	e = newBudgetEnv(t, bkey(nil), func(d *Deps) { d.Budget = broken; d.BudgetFailClosed = true })
	if r := bchat(e, "100"); r.Code != 200 {
		t.Fatalf("%d", r.Code)
	}
}

type brokenBudget struct{}

func (brokenBudget) Reserve(context.Context, string, time.Time, int64, int64, int64) (budget.Result, error) {
	return budget.Result{}, errors.New("redis down")
}
func (brokenBudget) Adjust(context.Context, string, time.Time, int64) (budget.Totals, error) {
	return budget.Totals{}, errors.New("redis down")
}

func TestByokSpendCountsAgainstTheBudgetToo(t *testing.T) {
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(1); k.CredentialMode = "byok" }), func(d *Deps) {
		d.Creds = &providers.Resolver{Platform: fakeEnvCreds{}, BYOK: memBYOK{"openai": "THEIRS"}}
	})
	if r := bchat(e, "100"); r.Code != 200 {
		t.Fatal(r.Code)
	}
	if _, m := e.spent(t); m != realCostMicros {
		t.Fatalf("budgets are the tenant's own spend caps: BYOK usage counts too: %d", m)
	}
}

func TestMaxPricesAndMicros(t *testing.T) {
	in, out := maxPrices([]routeAttempt{{route: catalog.Route{InputPrice: 1, OutputPrice: 5}}, {route: catalog.Route{InputPrice: 3, OutputPrice: 2}}})
	if in != 3 || out != 5 {
		t.Errorf("%v %v", in, out)
	}
	for usd, want := range map[float64]int64{0: 0, 0.000001: 1, 0.0000011: 2, 1.5: 1500000, 0.00007: 70} {
		if got := microsOf(usd); got != want {
			t.Errorf("%v: %d want %d", usd, got, want)
		}
	}
}

func TestUSDFormatting(t *testing.T) {
	for micros, want := range map[int64]string{1500: "$0.0015", 70: "$0.00007", 1000000: "$1.00", 12345678: "$12.35", 0: "$0", 500000: "$0.5"} {
		if got := usd(micros); got != want {
			t.Errorf("%d: %s want %s", micros, got, want)
		}
	}
}
