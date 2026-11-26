package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"github.com/selva/ai-gateway/gateway/internal/trace"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/budget"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// spendCounter is one Redis counter a request reserved against: the key's own budgets or an org tag budget.
type spendCounter struct {
	id      string
	tag     string // "customer=acme" for tag budgets, "" for the key
	daily   int64  // limits in micro-dollars (budget.NoLimit = none); tag budgets are monthly only
	monthly int64
}

// spendRes is one request's reservation against the key's budgets and any matching tag budgets.
type spendRes struct {
	micro       int64     // reserved micro-dollars (the same amount on every counter)
	at          time.Time // the reservation's time: settlement lands in THIS day/month even if midnight passes
	inputTokens int64     // estimated prompt tokens (to approximate the cost of a stream that ends without usage)
	counters    []spendCounter
}

// tagCounterID names the Redis counter of one org tag budget (hashed: tag values are arbitrary text).
func tagCounterID(orgID, tagKey, tagValue string) string {
	sum := sha256.Sum256([]byte(tagKey + "=" + tagValue))
	return "tag:" + orgID + ":" + hex.EncodeToString(sum[:12])
}

// matchingTagBudgets are the org's tag budgets whose tag this request carries.
func matchingTagBudgets(key *keystore.KeyInfo, tags map[string]string) []keystore.TagBudget {
	var out []keystore.TagBudget
	for _, tb := range key.TagBudgets {
		if v, ok := tags[tb.Key]; ok && v == tb.Value {
			out = append(out, tb)
		}
	}
	return out
}

// admit is the gate before any provider is called. Order: tokens/min, then budgets; if the budget
// says no, the token reservation is returned. It writes the 429/402 itself.
func (d Deps) admit(w http.ResponseWriter, r *http.Request, body []byte, model *catalog.Model, cands []routeAttempt, withOutput bool) bool {
	in, out := estimateParts(body, model, withOutput)
	recRequestBody(r, gwctx.Key(r.Context()), body)
	recTrainReq(r, gwctx.Key(r.Context()), body)
	tr := trace.From(r.Context())
	tr.Event("guardrails.input", "ok", "stub", "true", "policy", "none") // Phase 3 replaces this stub with the real checks
	sp := tr.Start("budget.reserve", "", "estimated_tokens", strconv.FormatInt(in+out, 10))
	if !d.reserveTokens(w, r, in+out) {
		sp.End("error", "result", "tokens_per_minute_exceeded")
		return false
	}
	if !d.reserveSpend(w, r, cands, in, out) {
		sp.End("error", "result", "budget_exceeded_or_unavailable")
		return false
	}
	if !d.reserveCredits(w, r, cands, in, out) { // prepaid credit (module 2.8); a refusal also releases the budget and token holds
		d.refundSpend(r)
		d.refundTokens(r)
		sp.End("error", "result", "insufficient_credits")
		return false
	}
	sp.End("ok")
	return true
}

// maxPrices is the most expensive input/output price (USD per 1M tokens) among the routes this request
// may use: the reservation must hold even if failover lands on the priciest one.
func maxPrices(cands []routeAttempt) (in, out float64) {
	for _, c := range cands {
		in, out = math.Max(in, c.route.InputPrice), math.Max(out, c.route.OutputPrice)
	}
	return
}

// usd formats micro-dollars for people: cents for dollar amounts, more digits for tiny ones.
func usd(micros int64) string {
	if micros >= 1_000_000 {
		return fmt.Sprintf("$%.2f", budget.USD(micros))
	}
	return strings.TrimRight(strings.TrimRight(fmt.Sprintf("$%.6f", budget.USD(micros)), "0"), ".")
}

func microsOf(usd float64) int64 { return int64(math.Ceil(usd*1e6 - 1e-9)) }

func (d Deps) reserveSpend(w http.ResponseWriter, r *http.Request, cands []routeAttempt, inTok, outTok int64) bool {
	key := gwctx.Key(r.Context())
	st := limitsOf(r)
	var tags map[string]string
	if rec := recOf(r); rec != nil {
		tags = rec.Tags
	}
	tagBudgets := matchingTagBudgets(key, tags)
	hasKey := key.DailyBudgetUSD != nil || key.MonthlyBudgetUSD != nil
	if d.Budget == nil || st == nil || (!hasKey && len(tagBudgets) == 0) {
		return true
	}
	pin, pout := maxPrices(cands)
	cost := microsOf((float64(inTok)*pin + float64(outTok)*pout) / 1e6)
	at := d.Now()
	sp := &spendRes{micro: cost, at: at, inputTokens: inTok}

	var todo []spendCounter
	if hasKey {
		c := spendCounter{id: key.ID, daily: budget.NoLimit, monthly: budget.NoLimit}
		if key.DailyBudgetUSD != nil {
			c.daily = budget.Micros(*key.DailyBudgetUSD)
		}
		if key.MonthlyBudgetUSD != nil {
			c.monthly = budget.Micros(*key.MonthlyBudgetUSD)
		}
		todo = append(todo, c)
	}
	for _, tb := range tagBudgets {
		todo = append(todo, spendCounter{id: tagCounterID(key.OrgID, tb.Key, tb.Value), tag: tb.Key + "=" + tb.Value, daily: budget.NoLimit, monthly: budget.Micros(tb.MonthlyBudgetUSD)})
	}
	rollback := func() { // give back what earlier counters already reserved
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		for _, c := range sp.counters {
			if _, err := d.Budget.Adjust(ctx, c.id, at, -cost); err != nil {
				slog.Warn("could not roll back a spend reservation", "err", err)
			}
		}
	}
	for _, c := range todo {
		res, err := d.Budget.Reserve(r.Context(), c.id, at, c.daily, c.monthly, cost)
		if err != nil {
			if d.BudgetFailClosed { // operator chose strictness over availability
				rollback()
				d.refundTokens(r)
				slog.Error("budget store unavailable, refusing request (BUDGET_FAIL_CLOSED)", "err", err)
				w.Header().Set("Retry-After", "5")
				writeErrorCode(w, r, http.StatusServiceUnavailable, kindUnavailable, "budget_check_unavailable", "Spend limits cannot be checked right now. Please retry shortly.")
				return false
			}
			slog.Warn("budget store unavailable, allowing request (spend will be reconciled from logs)", "err", err)
			continue
		}
		if !res.Allowed {
			rollback()
			d.refundTokens(r)
			d.budgetExceeded(w, r, key, c, res, cost, at)
			return false
		}
		sp.counters = append(sp.counters, c)
	}
	if len(sp.counters) > 0 {
		st.spend = sp
	}
	return true
}

// budgetExceeded writes the 402 with a message that says which budget, how much, and when it resets.
// c is the counter that refused: the key's own budgets or an org tag budget (customer=acme).
func (d Deps) budgetExceeded(w http.ResponseWriter, r *http.Request, key *keystore.KeyInfo, c spendCounter, res budget.Result, cost int64, at time.Time) {
	period, limit, spent, resets := res.Breached, c.monthly, res.Totals.Monthly, budget.NextMonth(at)
	if period == budget.Daily {
		limit, spent, resets = c.daily, res.Totals.Daily, budget.NextDay(at)
	}
	scope, what := "key", "this API key"
	if c.tag != "" {
		scope, what = "tag", "the tag "+c.tag
		w.Header().Set("x-gateway-budget-tag", c.tag)
	}
	w.Header().Set("x-gateway-budget-scope", scope)
	w.Header().Set("x-gateway-budget-period", period.String())
	w.Header().Set("x-gateway-budget-resets-at", resets.Format(time.RFC3339))
	name := strings.ToUpper(period.String()[:1]) + period.String()[1:]
	var msg string
	if spent < limit { // there is room left, just not for this request's worst case
		msg = fmt.Sprintf("%s budget of %s for %s: %s remaining, but this request could cost up to %s. Lower max_tokens or wait for the reset at %s (UTC).",
			name, usd(limit), what, usd(limit-spent), usd(cost), resets.Format(time.RFC3339))
	} else {
		msg = fmt.Sprintf("%s budget of %s for %s has been reached (%s spent). It resets at %s (UTC).",
			name, usd(limit), what, usd(spent), resets.Format(time.RFC3339))
	}
	d.Log.Info("budget exceeded", "request_id", gwctx.RequestID(r.Context()), "key_prefix", key.Prefix, "scope", scope, "tag", c.tag, "period", period.String(),
		"limit_usd", budget.USD(limit), "spent_usd", budget.USD(spent), "estimate_usd", budget.USD(cost))
	d.emitBudget(key, c, period, limit, limit, at) // reaching the limit is the 100% event
	writeErrorCode(w, r, http.StatusPaymentRequired, kindBudget, "budget_exceeded", msg)
}

// settleSpend replaces the reservation with the real cost.
func (d Deps) settleSpend(r *http.Request, route catalog.Route, u chat.Usage) {
	if st := limitsOf(r); st != nil && st.spend != nil {
		d.finishSpend(r, microsOf(providers.Cost(route, u))+st.carry.spend)
	}
}

// settleSpendApprox is for a stream that ended without usage (the client left): about one token per
// chunk, plus the estimated prompt. Better than charging the full worst-case reservation.
func (d Deps) settleSpendApprox(r *http.Request, route catalog.Route, chunks int) {
	if st := limitsOf(r); st != nil && st.spend != nil {
		cost := (float64(st.spend.inputTokens)*route.InputPrice + float64(chunks)*route.OutputPrice) / 1e6
		d.finishSpend(r, min(microsOf(cost), st.spend.micro))
	}
}

// refundSpend returns the reservation: the request failed and cost nothing (except a rejected cascade step, already paid for).
func (d Deps) refundSpend(r *http.Request) {
	if st := limitsOf(r); st != nil && st.spend != nil {
		d.finishSpend(r, st.carry.spend)
	}
}

func (d Deps) finishSpend(r *http.Request, actual int64) {
	st := limitsOf(r)
	sp := st.spend
	st.spend = nil
	key := gwctx.Key(r.Context())
	ctx, cancel := context.WithTimeout(context.Background(), time.Second) // the request context may already be gone
	defer cancel()
	for _, c := range sp.counters {
		tot, err := d.Budget.Adjust(ctx, c.id, sp.at, actual-sp.micro)
		if err != nil {
			slog.Warn("budget store unavailable, could not settle spend", "err", err)
			continue
		}
		if actual > 0 {
			if c.daily != budget.NoLimit {
				d.emitBudget(key, c, budget.Daily, c.daily, tot.Daily, sp.at)
			}
			if c.monthly != budget.NoLimit {
				d.emitBudget(key, c, budget.Monthly, c.monthly, tot.Monthly, sp.at)
			}
		}
	}
}

// emitBudget publishes the 80% / 100% events (once per counter, period and threshold).
func (d Deps) emitBudget(key *keystore.KeyInfo, c spendCounter, p budget.Period, limit, spent int64, at time.Time) {
	if d.BudgetEvents == nil || limit <= 0 {
		return
	}
	scope := "key"
	if c.tag != "" {
		scope = "tag"
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	for _, th := range []int{100, 80, 50} {
		if spent*100 >= limit*int64(th) {
			err := d.BudgetEvents.Emit(ctx, budget.Event{Type: "budget.threshold", Scope: scope, Tag: c.tag, KeyID: c.id, KeyPrefix: key.Prefix, OrgID: key.OrgID, ProjectID: key.ProjectID,
				Period: p, PeriodID: budget.PeriodID(p, at), Threshold: th, SpentUSD: budget.USD(spent), LimitUSD: budget.USD(limit)})
			if err != nil {
				slog.Warn("could not publish budget event", "err", err)
			}
		}
	}
}
