package billing

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"testing"
	"time"
)

// memLedger is an in-memory Store with the same idempotency rules as the SQL functions.
type memLedger struct {
	mu         sync.Mutex
	settings   Settings
	bal        map[string]int64
	idems      map[string]bool
	lines      []string
	payments   map[string]*Payment // by id
	events     map[string]bool
	n          int
	failApply  error
	failStatus error
	gone       map[string]bool // deleted organizations: posting for them fails for good
}

func newLedger() *memLedger {
	return &memLedger{settings: Settings{MinTopupUSD: 10, MaxTopupUSD: 1000}, bal: map[string]int64{}, idems: map[string]bool{}, payments: map[string]*Payment{}, events: map[string]bool{}}
}

func (m *memLedger) Settings(context.Context) (Settings, error) { return m.settings, nil }
func (m *memLedger) Balance(_ context.Context, o string) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.bal[o], nil
}
func (m *memLedger) Balances(_ context.Context, orgs []string) (map[string]int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := map[string]int64{}
	for _, o := range orgs {
		out[o] = m.bal[o]
	}
	return out, nil
}
func (m *memLedger) Apply(_ context.Context, org, kind string, amt int64, idem, ref string, _ map[string]any) (bool, int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.gone[org] {
		return false, 0, fmt.Errorf("billing_apply: %w", ErrOrgGone)
	}
	if m.failApply != nil {
		return false, 0, m.failApply
	}
	k := org + "|" + idem
	if m.idems[k] {
		return false, m.bal[org], nil
	}
	m.idems[k] = true
	m.bal[org] += amt
	m.lines = append(m.lines, fmt.Sprintf("%s %s %d", org, kind, amt))
	return true, m.bal[org], nil
}
func (m *memLedger) CreatePayment(_ context.Context, org, provider, ref string, cents int, by string) (Payment, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.n++
	p := &Payment{ID: fmt.Sprintf("p%d", m.n), OrgID: org, Provider: provider, ProviderRef: ref, AmountCents: cents, Status: "pending", ReceiptNo: int64(m.n)}
	m.payments[p.ID] = p
	return *p, nil
}
func (m *memLedger) PaymentByRef(_ context.Context, provider, ref string) (*Payment, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, p := range m.payments {
		if p.Provider == provider && p.ProviderRef == ref {
			c := *p
			return &c, nil
		}
	}
	return nil, nil
}
func (m *memLedger) SetPaymentStatus(_ context.Context, id, status, _ string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.failStatus != nil {
		return m.failStatus
	}
	if p := m.payments[id]; p != nil && p.Status == "pending" {
		p.Status = status
	}
	return nil
}
func (m *memLedger) RecordEvent(_ context.Context, provider, id, _, _ string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	k := provider + "|" + id
	if m.events[k] {
		return false, nil
	}
	m.events[k] = true
	return true, nil
}
func (m *memLedger) EventSeen(_ context.Context, provider, id string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.events[provider+"|"+id], nil
}

var testNow = time.Unix(1_800_000_000, 0)

func newSvc(t *testing.T) (*Service, *memLedger, *Credits) {
	led := newLedger()
	cr, _ := newCredits(t, 0)
	cr.Source = led
	svc := &Service{Store: led, Credits: cr, Providers: map[string]Provider{"dummy": &Dummy{Secret: "s", DashboardURL: "https://app.test", Now: func() time.Time { return testNow }}}}
	return svc, led, cr
}

func webhook(t *testing.T, svc *Service, typ, evID, ref string, cents int) (Outcome, error) {
	body, _ := json.Marshal(map[string]any{"id": evID, "type": typ, "payment_ref": ref, "amount_cents": cents})
	h := http.Header{}
	h.Set("X-Dummy-Signature", SignDummy("s", testNow.Unix(), body))
	return svc.HandleWebhook(context.Background(), "dummy", h, body)
}

func TestCheckoutValidatesTheAmountAndCreatesAPendingPayment(t *testing.T) {
	svc, led, _ := newSvc(t)
	c, err := svc.CreateCheckout(bg, "org1", "user1", "dummy", 25)
	if err != nil || c.AmountCents != 2500 || c.URL != "https://app.test/billing/checkout/"+c.Ref || len(led.payments) != 1 || led.payments[c.PaymentID].Status != "pending" {
		t.Fatalf("%+v %v", c, err)
	}
	for name, amt := range map[string]float64{"below the minimum": 9.99, "above the maximum": 1000.01, "zero": 0, "negative": -5, "NaN": nanF(), "fractions of a cent": 10.001} {
		if _, err := svc.CreateCheckout(bg, "org1", "u", "dummy", amt); !errors.Is(err, ErrAmount) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := svc.CreateCheckout(bg, "org1", "u", "stripe", 20); !errors.Is(err, ErrUnknownProvider) {
		t.Fatalf("%v", err)
	}
	if len(led.payments) != 1 {
		t.Fatal("refused checkouts create no payment rows")
	}
}

func nanF() float64 { var z float64; return z / z }

func TestWebhookCreditsOnceNoMatterHowOftenItIsDelivered(t *testing.T) {
	svc, led, cr := newSvc(t)
	c, _ := svc.CreateCheckout(bg, "org1", "u", "dummy", 25)
	out, err := webhook(t, svc, EventPaymentSucceeded, "evt_1", c.Ref, 2500)
	if err != nil || out != Credited || led.bal["org1"] != 25_000_000 || led.payments[c.PaymentID].Status != "succeeded" {
		t.Fatalf("%v %v %d", out, err, led.bal["org1"])
	}
	if av, known, _ := cr.Available(bg, "org1"); !known || av != 25_000_000 {
		t.Fatalf("the new balance is usable immediately: %d %v", av, known)
	}
	if out, err := webhook(t, svc, EventPaymentSucceeded, "evt_1", c.Ref, 2500); err != nil || out != Duplicate || led.bal["org1"] != 25_000_000 {
		t.Fatalf("a replayed event does nothing: %v %v", out, err)
	}
	// a DIFFERENT event id for the same payment (a processor retry with a new id) still credits only once
	if out, err := webhook(t, svc, EventPaymentSucceeded, "evt_2", c.Ref, 2500); err != nil || out != Duplicate || led.bal["org1"] != 25_000_000 {
		t.Fatalf("one payment credits once: %v %v %d", out, err, led.bal["org1"])
	}
	if len(led.lines) != 1 {
		t.Fatalf("exactly one ledger line: %v", led.lines)
	}
}

func TestWebhookRejectsWhatItCannotTrust(t *testing.T) {
	svc, led, _ := newSvc(t)
	c, _ := svc.CreateCheckout(bg, "org1", "u", "dummy", 25)
	if _, err := webhook(t, svc, EventPaymentSucceeded, "e", c.Ref, 9999); !errors.Is(err, ErrPayment) || led.bal["org1"] != 0 {
		t.Fatalf("an amount different from the checkout is never credited: %v", err)
	}
	if _, err := webhook(t, svc, EventPaymentSucceeded, "e2", "pay_does_not_exist", 2500); !errors.Is(err, ErrPayment) {
		t.Fatalf("unknown payment: %v", err)
	}
	body := []byte(`{"id":"x","type":"payment.succeeded","payment_ref":"` + c.Ref + `","amount_cents":2500}`)
	h := http.Header{}
	h.Set("X-Dummy-Signature", SignDummy("wrong", testNow.Unix(), body))
	if _, err := svc.HandleWebhook(bg, "dummy", h, body); !errors.Is(err, ErrBadSignature) || led.bal["org1"] != 0 {
		t.Fatalf("an unsigned/forged webhook credits nothing: %v", err)
	}
	if _, err := svc.HandleWebhook(bg, "nope", h, body); !errors.Is(err, ErrUnknownProvider) {
		t.Fatal("unknown provider")
	}
}

func TestFailedPaymentsAreRecordedAndCannotBeCreditedLater(t *testing.T) {
	svc, led, _ := newSvc(t)
	c, _ := svc.CreateCheckout(bg, "org1", "u", "dummy", 25)
	if out, err := webhook(t, svc, EventPaymentFailed, "evt_f", c.Ref, 2500); err != nil || out != Failed || led.payments[c.PaymentID].Status != "failed" {
		t.Fatalf("%v %v", out, err)
	}
	if _, err := webhook(t, svc, EventPaymentSucceeded, "evt_late", c.Ref, 2500); !errors.Is(err, ErrPayment) || led.bal["org1"] != 0 {
		t.Fatalf("a failed payment is final: %v", err)
	}
}

func TestACrashBetweenLedgerAndConfirmationIsRetriedWithoutDoubleCrediting(t *testing.T) {
	svc, led, _ := newSvc(t)
	c, _ := svc.CreateCheckout(bg, "org1", "u", "dummy", 25)
	led.failApply = errors.New("supabase down")
	if _, err := webhook(t, svc, EventPaymentSucceeded, "evt", c.Ref, 2500); err == nil {
		t.Fatal("a failure is reported so the processor retries")
	}
	led.failApply = nil
	if out, err := webhook(t, svc, EventPaymentSucceeded, "evt", c.Ref, 2500); err != nil || out != Credited || led.bal["org1"] != 25_000_000 {
		t.Fatalf("the retry credits: %v %v", out, err)
	}
}

func TestFlusherPostsUsageExactlyOnceEvenWhenConfirmationIsLost(t *testing.T) {
	led := newLedger()
	led.bal["org1"] = 10_000_000
	cr, _ := newCredits(t, 0)
	cr.Source = led
	cr.Reserve(bg, "org1", 1_000_000)
	cr.Settle(bg, "org1", 1_000_000, 600_000)
	n := 0
	f := &Flusher{Store: led, Credits: cr, NewID: func() string { n++; return fmt.Sprintf("f%d", n) }}
	// crash simulation: post to the ledger but never confirm to Redis
	id, amt, _ := cr.BeginFlush(bg, "org1", "f-crash")
	led.Apply(bg, "org1", "usage", -amt, "usage:"+id, "x", nil)
	if led.bal["org1"] != 9_400_000 {
		t.Fatal("setup")
	}
	flushed, err := f.Tick(bg)
	if err != nil || flushed != 1 {
		t.Fatalf("%d %v", flushed, err)
	}
	if led.bal["org1"] != 9_400_000 || len(led.lines) != 1 {
		t.Fatalf("the retry used the same idempotency key: charged once, not twice: balance %d, lines %v", led.bal["org1"], led.lines)
	}
	if av, _, _ := cr.Available(bg, "org1"); av != 9_400_000 {
		t.Fatalf("Redis now agrees with the ledger: %d", av)
	}
	// new usage flushes normally, and an external top-up is picked up by the periodic re-sync
	cr.Reserve(bg, "org1", 500_000)
	cr.Settle(bg, "org1", 500_000, 300_000)
	led.bal["org1"] += 5_000_000 // a platform admin granted $5 directly in the database
	if _, err := f.Tick(bg); err != nil {
		t.Fatal(err)
	}
	if led.bal["org1"] != 9_400_000+5_000_000-300_000 {
		t.Fatalf("%d", led.bal["org1"])
	}
	if av, _, _ := cr.Available(bg, "org1"); av != led.bal["org1"] {
		t.Fatalf("balances agree after the cycle: redis %d ledger %d", av, led.bal["org1"])
	}
	// a failing ledger keeps the usage pending for the next cycle
	cr.Reserve(bg, "org1", 100_000)
	cr.Settle(bg, "org1", 100_000, 100_000)
	led.failApply = errors.New("down")
	if flushed, err := f.Tick(bg); err == nil || flushed != 0 {
		t.Fatalf("%d %v", flushed, err)
	}
	led.failApply = nil
	if flushed, err := f.Tick(bg); err != nil || flushed != 1 {
		t.Fatalf("%d %v", flushed, err)
	}
}

// B1: usage of a deleted organization used to be retried forever.
func TestFlusherDropsADeletedOrganizationAndKeepsFlushingTheOthers(t *testing.T) {
	led := newLedger()
	led.bal["live"], led.bal["dead"] = 10_000_000, 10_000_000
	cr, _ := newCredits(t, 0)
	cr.Source = led
	for _, org := range []string{"live", "dead"} {
		cr.Reserve(bg, org, 1_000_000)
		cr.Settle(bg, org, 1_000_000, 400_000)
	}
	led.gone = map[string]bool{"dead": true}
	f := &Flusher{Store: led, Credits: cr}
	flushed, err := f.Tick(bg)
	if err != nil || flushed != 1 {
		t.Fatalf("the deleted org is not an error and the live org is flushed: %d %v", flushed, err)
	}
	if led.bal["live"] != 9_600_000 {
		t.Fatalf("live org charged once: %d", led.bal["live"])
	}
	orgs, _ := cr.Orgs(bg)
	if len(orgs) != 1 || orgs[0] != "live" {
		t.Fatalf("the deleted org's Redis entry must be gone, got %v", orgs)
	}
	// the next cycle has nothing left to retry for it
	if flushed, err := f.Tick(bg); err != nil || flushed != 0 {
		t.Fatalf("second cycle: %d %v", flushed, err)
	}
	// an ordinary failure still keeps the usage for a retry (only a deleted org is dropped)
	cr.Reserve(bg, "live", 100_000)
	cr.Settle(bg, "live", 100_000, 100_000)
	led.failApply = errors.New("supabase down")
	if _, err := f.Tick(bg); err == nil {
		t.Fatal("a transient failure is still reported")
	}
	if orgs, _ := cr.Orgs(bg); len(orgs) != 1 {
		t.Fatalf("a transient failure must not drop the org: %v", orgs)
	}
}

// B1: a lost status write must not leave a failed payment pending (a later 'succeeded' event would credit it).
func TestLostFailedStatusWriteIsReportedSoTheProcessorRetries(t *testing.T) {
	svc, led, _ := newSvc(t)
	c, _ := svc.CreateCheckout(bg, "org1", "u", "dummy", 25)
	led.failStatus = errors.New("db dropped the call")
	if _, err := webhook(t, svc, EventPaymentFailed, "evt_f", c.Ref, 2500); err == nil {
		t.Fatal("the failure must be reported")
	}
	led.failStatus = nil
	if out, err := webhook(t, svc, EventPaymentFailed, "evt_f", c.Ref, 2500); err != nil || out != Failed || led.payments[c.PaymentID].Status != "failed" {
		t.Fatalf("the retried event records the failure: %v %v", out, err)
	}
	if _, err := webhook(t, svc, EventPaymentSucceeded, "evt_late", c.Ref, 2500); !errors.Is(err, ErrPayment) || led.bal["org1"] != 0 {
		t.Fatalf("and a late success credits nothing: %v", err)
	}
}
