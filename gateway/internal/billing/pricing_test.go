package billing

import (
	"net/http"
	"testing"
	"time"
)

func TestBilledAddsTheMarkupAndRoundsUp(t *testing.T) {
	p := Pricing{MarkupPct: 5, ByokFeePct: 1.25}
	for _, c := range []struct {
		cost int64
		byok bool
		want int64
	}{
		{0, false, 0}, {-5, false, 0},
		{1_000_000, false, 1_050_000}, // $1.00 -> $1.05
		{70, false, 74},               // 70 + ceil(3.5) = 74: never rounds a charge down to the provider cost
		{1, false, 2},                 // a 1 micro-dollar request still pays its markup
		{1_000_000, true, 12_500},     // BYOK: only the platform fee on provider cost
		{100, true, 2},                // ceil(1.25)
		{0, true, 0},
	} {
		if got := p.Billed(c.cost, c.byok); got != c.want {
			t.Errorf("cost %d byok=%v: %d want %d", c.cost, c.byok, got, c.want)
		}
	}
	if (Pricing{}).Billed(1_000_000, false) != 1_000_000 || (Pricing{}).Billed(1_000_000, true) != 0 {
		t.Fatal("zero markup bills exactly the provider cost; zero BYOK fee bills nothing")
	}
}

func TestBilledIsExactForAwkwardPercentagesAndLargeAmounts(t *testing.T) {
	p := Pricing{MarkupPct: 33.33}
	if got := p.Billed(3, false); got != 3+1 { // 3 * 0.3333 = 0.9999 -> 1
		t.Fatalf("%d", got)
	}
	big := int64(5_000_000_000_000) // $5M of provider cost
	if got := (Pricing{MarkupPct: 500}).Billed(big, false); got != big*6 {
		t.Fatalf("no overflow at the largest allowed markup: %d", got)
	}
	// the sum of many small charges is never below the charge of the total (rounding always goes up per request)
	var sum int64
	for i := 0; i < 1000; i++ {
		sum += p.Billed(7, false)
	}
	if sum < p.Billed(7000, false) {
		t.Fatalf("%d < %d", sum, p.Billed(7000, false))
	}
}

func TestEffectiveUsesOverridesOnlyWhenSet(t *testing.T) {
	s := Settings{DefaultMarkupPct: 5, DefaultByokFeePct: 0}
	zero, ten := 0.0, 10.0
	if p := s.Effective(nil, nil); p.MarkupPct != 5 || p.ByokFeePct != 0 {
		t.Fatalf("%+v", p)
	}
	if p := s.Effective(&zero, &ten); p.MarkupPct != 0 || p.ByokFeePct != 10 {
		t.Fatalf("an override of 0%% is a real override, not 'unset': %+v", p)
	}
}

func TestMicrosRoundsUp(t *testing.T) {
	for usd, want := range map[float64]int64{0: 0, 0.000001: 1, 0.0000011: 2, 1.5: 1_500_000, 10: 10_000_000} {
		if got := Micros(usd); got != want {
			t.Errorf("%v: %d want %d", usd, got, want)
		}
	}
	if USD(2_500_000) != 2.5 {
		t.Fatal("USD")
	}
}

func TestDummyWebhookSignatureAndReplayProtection(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	d := &Dummy{Secret: "s3cret", DashboardURL: "https://app.example.com", Now: func() time.Time { return now }}
	body := []byte(`{"id":"evt_1","type":"payment.succeeded","payment_ref":"ref1","amount_cents":2500}`)
	hdr := func(sig string) http.Header { h := http.Header{}; h.Set("X-Dummy-Signature", sig); return h }
	ev, err := d.ParseWebhook(hdr(SignDummy("s3cret", now.Unix(), body)), body)
	if err != nil || ev.ID != "evt_1" || ev.Type != EventPaymentSucceeded || ev.PaymentRef != "ref1" || ev.AmountCents != 2500 {
		t.Fatalf("%+v %v", ev, err)
	}
	for name, h := range map[string]http.Header{
		"wrong secret":    hdr(SignDummy("other", now.Unix(), body)),
		"no header":       {},
		"garbage":         hdr("nope"),
		"too old":         hdr(SignDummy("s3cret", now.Add(-10*time.Minute).Unix(), body)),
		"from the future": hdr(SignDummy("s3cret", now.Add(10*time.Minute).Unix(), body)),
		"tampered body":   hdr(SignDummy("s3cret", now.Unix(), []byte(`{"id":"evt_1","type":"payment.succeeded","payment_ref":"ref1","amount_cents":99999}`))),
	} {
		if _, err := d.ParseWebhook(h, body); err != ErrBadSignature {
			t.Errorf("%s must be rejected as a bad signature: %v", name, err)
		}
	}
	if _, err := (&Dummy{Now: d.Now}).ParseWebhook(hdr(SignDummy("", now.Unix(), body)), body); err == nil {
		t.Fatal("an unconfigured dummy provider accepts nothing (not even an empty-secret signature)")
	}
	bad := []byte(`{"id":"e","type":"refund.created","payment_ref":"r"}`)
	if _, err := d.ParseWebhook(hdr(SignDummy("s3cret", now.Unix(), bad)), bad); err == nil {
		t.Fatal("unsupported event types are rejected")
	}
	s, err := d.CreateCheckout(t.Context(), CheckoutRequest{PaymentRef: "abc"})
	if err != nil || s.URL != "https://app.example.com/billing/checkout/abc" {
		t.Fatalf("%v %v", s, err)
	}
}
