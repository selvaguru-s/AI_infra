package billing

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Provider is a payment processor. Dummy is built in; Stripe and Razorpay implement the same interface later: creating a
// checkout and turning the processor's signed webhook into an Event are the only two things the rest of the system needs.
type Provider interface {
	Name() string
	CreateCheckout(ctx context.Context, req CheckoutRequest) (CheckoutSession, error)
	// ParseWebhook verifies the signature and returns the event. It must reject anything it cannot authenticate.
	ParseWebhook(h http.Header, body []byte) (Event, error)
}

type CheckoutRequest struct {
	PaymentRef  string // our reference, unique per attempt
	AmountCents int
	Currency    string
	OrgID       string
}

type CheckoutSession struct {
	URL string // where to send the customer
}

const (
	EventPaymentSucceeded = "payment.succeeded"
	EventPaymentFailed    = "payment.failed"
)

type Event struct {
	ID            string // the processor's event id: processed once
	Type          string
	PaymentRef    string
	AmountCents   int
	FailureReason string
}

var ErrBadSignature = errors.New("invalid webhook signature")

// ---------------------------------------------------------------- Dummy provider (development)

// Dummy simulates a processor. Its "checkout" is a page in the dashboard with Pay / Fail buttons; pressing one makes the
// DASHBOARD SERVER send a signed webhook to the gateway, exactly the path a real processor's webhook takes.
type Dummy struct {
	Secret       string // shared with the dashboard's server (BILLING_DUMMY_SECRET)
	DashboardURL string
	Tolerance    time.Duration // accepted clock skew / replay window (default 5 min)
	Now          func() time.Time
}

func (d *Dummy) Name() string { return "dummy" }

func (d *Dummy) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}

func (d *Dummy) CreateCheckout(_ context.Context, r CheckoutRequest) (CheckoutSession, error) {
	if d.DashboardURL == "" {
		return CheckoutSession{}, errors.New("DASHBOARD_URL is not configured")
	}
	return CheckoutSession{URL: strings.TrimRight(d.DashboardURL, "/") + "/billing/checkout/" + r.PaymentRef}, nil
}

// SignDummy is the signature the dummy processor puts in X-Dummy-Signature: "t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + body)>".
func SignDummy(secret string, ts int64, body []byte) string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(strconv.FormatInt(ts, 10) + "."))
	m.Write(body)
	return fmt.Sprintf("t=%d,v1=%s", ts, hex.EncodeToString(m.Sum(nil)))
}

func (d *Dummy) ParseWebhook(h http.Header, body []byte) (Event, error) {
	if d.Secret == "" {
		return Event{}, errors.New("dummy payments are not configured (BILLING_DUMMY_SECRET)")
	}
	var ts int64
	var sig string
	for _, part := range strings.Split(h.Get("X-Dummy-Signature"), ",") {
		k, v, _ := strings.Cut(strings.TrimSpace(part), "=")
		switch k {
		case "t":
			ts, _ = strconv.ParseInt(v, 10, 64)
		case "v1":
			sig = v
		}
	}
	tol := d.Tolerance
	if tol == 0 {
		tol = 5 * time.Minute
	}
	age := d.now().Sub(time.Unix(ts, 0))
	if ts == 0 || sig == "" || age > tol || age < -tol {
		return Event{}, ErrBadSignature
	}
	want := SignDummy(d.Secret, ts, body)
	if !hmac.Equal([]byte(want), []byte(fmt.Sprintf("t=%d,v1=%s", ts, sig))) {
		return Event{}, ErrBadSignature
	}
	var raw struct {
		ID            string `json:"id"`
		Type          string `json:"type"`
		PaymentRef    string `json:"payment_ref"`
		AmountCents   int    `json:"amount_cents"`
		FailureReason string `json:"failure_reason"`
	}
	if err := json.Unmarshal(body, &raw); err != nil || raw.ID == "" || raw.PaymentRef == "" {
		return Event{}, errors.New("malformed webhook body")
	}
	if raw.Type != EventPaymentSucceeded && raw.Type != EventPaymentFailed {
		return Event{}, fmt.Errorf("unsupported event type %q", raw.Type)
	}
	return Event{ID: raw.ID, Type: raw.Type, PaymentRef: raw.PaymentRef, AmountCents: raw.AmountCents, FailureReason: raw.FailureReason}, nil
}
