package billing

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"time"
)

var (
	ErrUnknownProvider = errors.New("unknown payment provider")
	ErrAmount          = errors.New("invalid amount")
	ErrPayment         = errors.New("payment does not match")
)

type Service struct {
	Store     Store
	Providers map[string]Provider
	Credits   *Credits // refreshed after a top-up so the new balance is usable immediately (nil in tests)
	Log       *slog.Logger
}

func (s *Service) log() *slog.Logger {
	if s.Log != nil {
		return s.Log
	}
	return slog.Default()
}

type Checkout struct {
	PaymentID   string `json:"payment_id"`
	Ref         string `json:"ref"`
	URL         string `json:"checkout_url"`
	AmountCents int    `json:"amount_cents"`
	Provider    string `json:"provider"`
}

func newRef() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return "pay_" + hex.EncodeToString(b)
}

// CreateCheckout starts a top-up. The caller (the HTTP layer) has already verified that userID may manage billing for orgID.
func (s *Service) CreateCheckout(ctx context.Context, orgID, userID, provider string, amountUSD float64) (Checkout, error) {
	p, ok := s.Providers[provider]
	if !ok {
		return Checkout{}, ErrUnknownProvider
	}
	st, err := s.Store.Settings(ctx)
	if err != nil {
		return Checkout{}, fmt.Errorf("load billing settings: %w", err)
	}
	if math.IsNaN(amountUSD) || math.IsInf(amountUSD, 0) || amountUSD < st.MinTopupUSD || amountUSD > st.MaxTopupUSD {
		return Checkout{}, fmt.Errorf("%w: top-ups are between $%.2f and $%.2f", ErrAmount, st.MinTopupUSD, st.MaxTopupUSD)
	}
	cents := int(math.Round(amountUSD * 100))
	if math.Abs(float64(cents)/100-amountUSD) > 1e-9 {
		return Checkout{}, fmt.Errorf("%w: use whole cents", ErrAmount)
	}
	ref := newRef()
	pay, err := s.Store.CreatePayment(ctx, orgID, provider, ref, cents, userID)
	if err != nil {
		return Checkout{}, err
	}
	sess, err := p.CreateCheckout(ctx, CheckoutRequest{PaymentRef: ref, AmountCents: cents, Currency: "usd", OrgID: orgID})
	if err != nil {
		_ = s.Store.SetPaymentStatus(ctx, pay.ID, "failed", "could not start checkout")
		return Checkout{}, err
	}
	return Checkout{PaymentID: pay.ID, Ref: ref, URL: sess.URL, AmountCents: cents, Provider: provider}, nil
}

type Outcome string

const (
	Credited  Outcome = "credited"  // the top-up was added to the balance
	Duplicate Outcome = "duplicate" // this event (or payment) was already processed: nothing to do
	Failed    Outcome = "failed"    // the payment failed: recorded
)

// HandleWebhook authenticates a processor's webhook and applies it. It is idempotent at every step, so the processor may
// retry or replay freely: crediting uses the PAYMENT id as the ledger idempotency key (one payment credits once, whichever
// event delivers it), and the event id is recorded only after the work is done (a crash before that just means a retry).
func (s *Service) HandleWebhook(ctx context.Context, provider string, h http.Header, body []byte) (Outcome, error) {
	p, ok := s.Providers[provider]
	if !ok {
		return "", ErrUnknownProvider
	}
	ev, err := p.ParseWebhook(h, body)
	if err != nil {
		return "", err
	}
	if seen, err := s.Store.EventSeen(ctx, provider, ev.ID); err != nil {
		return "", err
	} else if seen {
		return Duplicate, nil
	}
	pay, err := s.Store.PaymentByRef(ctx, provider, ev.PaymentRef)
	if err != nil {
		return "", err
	}
	if pay == nil {
		return "", fmt.Errorf("%w: unknown payment reference", ErrPayment)
	}
	done := func(o Outcome) (Outcome, error) {
		if _, err := s.Store.RecordEvent(ctx, provider, ev.ID, pay.ID, ev.Type); err != nil {
			return "", err
		}
		return o, nil
	}
	switch ev.Type {
	case EventPaymentFailed:
		if pay.Status == "pending" {
			// a lost status write would leave the payment pending, and a later "succeeded" event would credit it: report the failure
			// so the processor retries this event (the event is recorded only after this succeeds)
			if err := s.Store.SetPaymentStatus(ctx, pay.ID, "failed", ev.FailureReason); err != nil {
				return "", err
			}
		}
		return done(Failed)
	case EventPaymentSucceeded:
		if ev.AmountCents != pay.AmountCents { // never credit an amount we did not ask for
			s.log().Error("payment webhook amount mismatch, not credited", "payment", pay.ID, "expected_cents", pay.AmountCents, "got_cents", ev.AmountCents)
			return "", fmt.Errorf("%w: amount differs from the checkout", ErrPayment)
		}
		if pay.Status == "failed" || pay.Status == "refunded" {
			return "", fmt.Errorf("%w: payment is already %s", ErrPayment, pay.Status)
		}
		applied, bal, err := s.Store.Apply(ctx, pay.OrgID, "topup", int64(pay.AmountCents)*10_000, "pay:"+pay.ID, fmt.Sprintf("receipt #%d", pay.ReceiptNo),
			map[string]any{"payment_id": pay.ID, "provider": provider, "amount_cents": pay.AmountCents})
		if err != nil {
			return "", err
		}
		if err := s.Store.SetPaymentStatus(ctx, pay.ID, "succeeded", ""); err != nil {
			return "", err
		}
		if s.Credits != nil {
			if err := s.Credits.SetBalance(ctx, pay.OrgID, bal); err != nil {
				s.log().Warn("could not refresh the credit cache after a top-up (the worker will)", "err", err)
			}
		}
		if applied {
			return done(Credited)
		}
		return done(Duplicate)
	}
	return "", fmt.Errorf("unsupported event type %q", ev.Type)
}

// ---------------------------------------------------------------- usage flusher

// Flusher posts the usage that accumulated in Redis to the ledger and keeps the Redis balances in step with it.
type Flusher struct {
	Store   Store
	Credits *Credits
	NewID   func() string
	Log     *slog.Logger
}

func (f *Flusher) newID() string {
	if f.NewID != nil {
		return f.NewID()
	}
	return "flush_" + newRef()[4:]
}

// Tick runs one cycle and returns how many orgs had usage posted.
func (f *Flusher) Tick(ctx context.Context) (int, error) {
	orgs, err := f.Credits.Orgs(ctx)
	if err != nil || len(orgs) == 0 {
		return 0, err
	}
	// 1. re-sync balances from the ledger (picks up top-ups, grants and admin adjustments made elsewhere). An org with an
	//    unconfirmed flush is skipped: FinishFlush sets its balance.
	bal, err := f.Store.Balances(ctx, orgs)
	if err != nil {
		return 0, err
	}
	flushed := 0
	var firstErr error
	for _, org := range orgs {
		id, amount, err := f.Credits.BeginFlush(ctx, org, f.newID())
		if err != nil {
			firstErr = err
			continue
		}
		if amount == 0 {
			if b, ok := bal[org]; ok {
				_ = f.Credits.SetBalance(ctx, org, b)
			}
			continue
		}
		// 2. post with the flush id as the idempotency key: retrying after a crash cannot charge twice
		_, newBal, err := f.Store.Apply(ctx, org, "usage", -amount, "usage:"+id, "metered usage", map[string]any{"flush_id": id})
		if errors.Is(err, ErrOrgGone) {
			// the organization was deleted: its usage can never be posted, so retrying forever only fills the log. Drop its cache entry.
			if f.Log != nil {
				f.Log.Info("organization no longer exists, dropping its unposted usage", "org", org, "amount_micro", amount)
			}
			if ferr := f.Credits.Forget(ctx, org); ferr != nil {
				firstErr = ferr
			}
			continue
		}
		if err != nil {
			if f.Log != nil {
				f.Log.Warn("could not post usage, will retry the same flush", "org", org, "err", err)
			}
			firstErr = err
			continue
		}
		// 3. confirm: only now does the Redis side forget the in-flight amount
		if err := f.Credits.FinishFlush(ctx, org, id, newBal); err != nil {
			firstErr = err
			continue
		}
		flushed++
	}
	return flushed, firstErr
}

var _ = time.Second
