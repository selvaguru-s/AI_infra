package server

import (
	"context"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/billing"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// creditRes is one request's hold on its organization's prepaid credit.
type creditRes struct {
	org         string
	est         int64 // reserved micro-dollars
	inputTokens int64 // estimated prompt tokens (to approximate the charge of a stream that ends without usage)
	pricing     billing.Pricing
}

func (d Deps) creditsOn(key *keystore.KeyInfo) bool { return d.Credits != nil && key.Billing.Enforced }

func (d Deps) pricing(ctx context.Context, key *keystore.KeyInfo) billing.Pricing {
	s := billing.Settings{DefaultMarkupPct: 5}
	if d.BillingSettings != nil {
		s = d.BillingSettings(ctx)
	}
	return s.Effective(key.Billing.MarkupPct, key.Billing.ByokFeePct)
}

// finalPriced says the attempt's route price is the customer's final price: an own model on a self-hosted server is sold at the price on the customer's
// accepted quote, with no markup on top (decision 2026-11-27, F12). The fallback model's routes are normal public routes and keep the markup.
func finalPriced(a routeAttempt) bool {
	f, ok := a.prov.(interface{ FinalPrice() bool })
	return ok && f.FinalPrice()
}

// billedFor is what this attempt costs the customer given the provider cost: the price as it is for a final-priced route, else markup or platform fee.
func billedFor(pr billing.Pricing, a routeAttempt, cost int64) int64 {
	if finalPriced(a) {
		return max(cost, 0)
	}
	return pr.Billed(cost, a.source == providers.SourceBYOK)
}

// reserveCredits holds the worst-case CHARGE of this request (provider cost x markup on our keys, the platform fee on the
// customer's own key, whichever candidate route costs most) against the org's balance. false = it already wrote the 402.
func (d Deps) reserveCredits(w http.ResponseWriter, r *http.Request, cands []routeAttempt, inTok, outTok int64) bool {
	key := gwctx.Key(r.Context())
	st := limitsOf(r)
	if !d.creditsOn(key) || st == nil {
		return true
	}
	pr := d.pricing(r.Context(), key)
	var est int64
	for _, a := range cands {
		cost := microsOf((float64(inTok)*a.route.InputPrice + float64(outTok)*a.route.OutputPrice) / 1e6)
		est = max(est, billedFor(pr, a, cost))
	}
	if est == 0 { // nothing billable (e.g. only BYOK keys with a 0% platform fee)
		return true
	}
	res, err := d.Credits.Reserve(r.Context(), key.OrgID, est)
	if err != nil {
		if d.CreditFailClosed {
			slog.Error("credit balance unavailable, refusing request (CREDIT_FAIL_CLOSED)", "err", err)
			w.Header().Set("Retry-After", "5")
			writeErrorCode(w, r, http.StatusServiceUnavailable, kindUnavailable, "credit_check_unavailable", "Your credit balance cannot be checked right now. Please retry shortly.")
			return false
		}
		slog.Warn("credit balance unavailable, allowing request", "err", err)
		return true
	}
	if !res.OK {
		w.Header().Set("x-gateway-credit-available-usd", strconv.FormatFloat(billing.USD(max(res.Available, 0)), 'f', 6, 64))
		msg := "Your organization has " + usd(max(res.Available, 0)) + " of credit available, but this request could cost up to " + usd(est) + "."
		if res.Available <= 0 {
			msg = "Your organization is out of credit."
		}
		if d.DashboardURL != "" {
			msg += " Add credit at " + d.DashboardURL + "/billing."
		}
		d.Log.Info("insufficient credit", "request_id", gwctx.RequestID(r.Context()), "key_prefix", key.Prefix, "available_usd", billing.USD(res.Available), "estimate_usd", billing.USD(est))
		writeErrorCode(w, r, http.StatusPaymentRequired, kindBudget, "insufficient_credits", msg)
		return false
	}
	st.credit = &creditRes{org: key.OrgID, est: est, inputTokens: inTok, pricing: pr}
	return true
}

// settleCredits replaces the reservation with the real charge.
func (d Deps) settleCredits(r *http.Request, won routeAttempt, u chat.Usage) {
	if st := limitsOf(r); st != nil && st.credit != nil {
		d.finishCredit(r, billedFor(st.credit.pricing, won, microsOf(providers.Cost(won.route, u)))+st.carry.billed)
	}
}

// settleCreditsApprox is for a stream that ended without usage (the client left): prompt estimate plus about one token per chunk.
func (d Deps) settleCreditsApprox(r *http.Request, won routeAttempt, chunks int) {
	if st := limitsOf(r); st != nil && st.credit != nil {
		cost := microsOf((float64(st.credit.inputTokens)*won.route.InputPrice + float64(chunks)*won.route.OutputPrice) / 1e6)
		d.finishCredit(r, min(billedFor(st.credit.pricing, won, cost), st.credit.est))
	}
}

// refundCredits releases the reservation: the request failed and costs nothing (except a rejected cascade step, already charged).
func (d Deps) refundCredits(r *http.Request) {
	if st := limitsOf(r); st != nil && st.credit != nil {
		d.finishCredit(r, st.carry.billed)
	}
}

func (d Deps) finishCredit(r *http.Request, billed int64) {
	st := limitsOf(r)
	c := st.credit
	st.credit = nil
	ctx, cancel := context.WithTimeout(context.Background(), time.Second) // the request context may already be gone
	defer cancel()
	if err := d.Credits.Settle(ctx, c.org, c.est, billed); err != nil {
		slog.Warn("could not settle the credit charge", "org", c.org, "billed_micro", billed, "err", err)
		return
	}
	if rec := recOf(r); rec != nil {
		rec.BilledUSD = billing.USD(billed)
	}
}
