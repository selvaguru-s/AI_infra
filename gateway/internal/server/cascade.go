package server

import (
	"context"
	"net/http"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/cascade"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// Model cascade (module 3.14a). An agent may name a cheap model. For a chat-completions request that uses the agent:
//  1. the cheap model answers first;
//  2. its answer is checked (empty, refusal, JSON/schema, see internal/cascade);
//  3. an accepted answer is returned; a rejected one (or a cheap model that failed on every route) is discarded and the
//     request runs ONCE on the model the agent would normally use (the "strong" model), with the normal failover.
//
// The tenant pays for every call that was made, so a rejected cheap answer is charged and logged too (limitState.carry).
// The cascade is skipped, with the reason in the x-gateway-cascade header, whenever the cheap step is not safe or possible:
// streaming (a streamed answer cannot be checked before it is sent), the key may not use the cheap model, the cheap model
// cannot do what the request needs, no route is usable, or its circuit is open. Only /v1/chat/completions cascades.

// cascadeShare is the part of the request budget the cheap step may use, so that a slow cheap model cannot starve the strong one.
const cascadeShare = 2 // the cheap step gets 1/cascadeShare of the budget

// cascadeCarry is what rejected cheap steps already consumed, added to the final charge and log.
type cascadeCarry struct {
	spend, billed      int64 // micro-dollars: provider cost (budgets) and charge (credits)
	prompt, completion int
	costUSD            float64
}

func (c cascadeCarry) any() bool {
	return c.spend != 0 || c.billed != 0 || c.prompt != 0 || c.completion != 0 || c.costUSD != 0
}
func (c cascadeCarry) tokens() int64 { return int64(c.prompt + c.completion) }

// carryCost is the cost of rejected cascade steps of this request (0 when none).
func carryCost(r *http.Request) float64 {
	if st := limitsOf(r); st != nil {
		return st.carry.costUSD
	}
	return 0
}

// cascadeRun is the live state of one cascade.
type cascadeRun struct {
	cfg       cascade.Config
	cheap     *catalog.Model
	cands     []routeAttempt
	info      cascade.Request
	rec       cascade.Record
	escalated bool
	t0        time.Time
}

// planCascade decides whether this request cascades. nil plan and empty skip = the agent has no cascade.
func (d Deps) planCascade(r *http.Request, key *keystore.KeyInfo, strong *catalog.Model, req *chat.ChatRequest) (*cascadeRun, string) {
	st := limitsOf(r)
	if st == nil || st.selection == nil {
		return nil, ""
	}
	cfg, ok := cascade.Parse(st.selection.Cascade)
	if !ok {
		return nil, ""
	}
	if req.Stream {
		return nil, "streaming"
	}
	cheap, found := d.Models.Resolve(key.OrgID, cfg.Model)
	switch {
	case !found:
		return nil, "the cheap model is not in the catalog"
	case cheap.PublicName == strong.PublicName:
		return nil, "the cheap model is the same as the strong one"
	case !(modelAllowed(key.AllowedModels, cfg.Model) || modelAllowed(key.AllowedModels, cheap.PublicName)):
		return nil, "the cheap model is not allowed for this key"
	case !cheap.Capabilities.Chat:
		return nil, "the cheap model cannot chat"
	case featureError(cheap, req) != nil:
		return nil, "the cheap model lacks a feature the request needs"
	}
	cands := d.attemptsOf(r.Context(), key, cheap, canStream(false))
	usable := cands[:0:0]
	for _, a := range cands {
		if !d.Breaker.Open(breakerKey(a)) {
			usable = append(usable, a)
		}
	}
	if len(usable) == 0 {
		if len(cands) == 0 {
			return nil, "no route is usable for the cheap model"
		}
		return nil, "the cheap model's circuit is open"
	}
	return &cascadeRun{cfg: cfg, cheap: cheap, cands: usable, info: cascade.RequestOf(req.Raw["response_format"]),
		rec: cascade.Record{Cheap: cheap.PublicName, Strong: strong.PublicName}, t0: d.Now()}, ""
}

// reserveCands is the pair of calls a cascade may make, as ONE attempt priced at the sum of the two worst cases, so
// the token, budget and credit reservations hold even if the cheap answer is rejected.
func (c *cascadeRun) reserveCands(strong []routeAttempt) []routeAttempt {
	ci, co := maxPrices(c.cands)
	si, so := maxPrices(strong)
	synth := routeAttempt{source: providers.SourcePlatform}
	synth.route.InputPrice, synth.route.OutputPrice = ci+si, co+so
	return []routeAttempt{synth}
}

// tryCheap runs the cheap step. It returns the accepted answer, or ok=false after recording why it was not accepted (the
// caller then runs the strong model). gone=true means the client left: nothing more to do.
func (d Deps) tryCheap(r *http.Request, key *keystore.KeyInfo, c *cascadeRun, req *chat.ChatRequest) (res *providers.ChatResult, won routeAttempt, tr trail, ok, gone bool) {
	st := limitsOf(r)
	started := d.Now()
	dd := d
	dd.RequestBudget = max(d.RequestBudget/cascadeShare, d.AttemptTimeout)
	var out *providers.ChatResult
	t, w, done := dd.exec(r, c.cands, func(ctx context.Context, a routeAttempt) error {
		var err error
		out, err = a.prov.Chat(ctx, providers.ChatCall{Req: req, Route: a.route, Cred: a.cred,
			RequestID: gwctx.RequestID(r.Context()), MaxOutputTokens: maxOutput(servedModel(c.cheap, a)), PromptCache: promptCacheOn(r)})
		return err
	})
	step := cascade.Step{Model: c.cheap.PublicName, Role: "cheap", Latency: d.Now().Sub(started).Milliseconds()}
	if !done {
		if r.Context().Err() != nil {
			return nil, routeAttempt{}, t.tr, false, true
		}
		step.Outcome, step.Reason = "error", "the cheap model failed on every route: "+t.tr.header()
		c.rec.Steps, c.escalated = append(c.rec.Steps, step), true
		return nil, routeAttempt{}, t.tr, false, false
	}
	step.CostUSD = providers.Cost(w.route, out.Usage)
	step.Tokens = out.Usage.PromptTokens + out.Usage.CompletionTokens
	v := cascade.Check(c.cfg, c.info, out.Body)
	if v.Pass {
		step.Outcome = "accepted"
		c.rec.Steps = append(c.rec.Steps, step)
		return out, w, t.tr, true, false
	}
	// rejected: the answer is thrown away but it was produced, so it is paid for and logged
	step.Outcome, step.Check, step.Reason = "rejected", v.Check, v.Reason
	c.rec.Steps, c.escalated = append(c.rec.Steps, step), true
	if st != nil {
		micro := microsOf(step.CostUSD)
		st.carry.spend += micro
		if st.credit != nil {
			st.carry.billed += st.credit.pricing.Billed(micro, w.source == providers.SourceBYOK)
		}
		st.carry.prompt += out.Usage.PromptTokens
		st.carry.completion += out.Usage.CompletionTokens
		st.carry.costUSD += step.CostUSD
	}
	d.Breaker.Success(breakerKey(w)) // the route answered; a bad answer is not a route failure
	return nil, routeAttempt{}, t.tr, false, false
}

// finishCascade writes the cascade record into the request log and the response header. strongOutcome is "ok" or "error"
// for an escalated request, "" when the cheap answer was accepted.
func finishCascade(w http.ResponseWriter, r *http.Request, c *cascadeRun, strongModel string, strongOutcome string, strongCost float64, strongTokens int, strongMS int64) {
	if strongOutcome != "" {
		c.rec.Steps = append(c.rec.Steps, cascade.Step{Model: strongModel, Role: "strong", Outcome: strongOutcome, CostUSD: strongCost, Tokens: strongTokens, Latency: strongMS})
	}
	c.rec.Escalated = c.escalated
	if rec := recOf(r); rec != nil {
		rec.Cascade = c.rec.JSON()
	}
	v := "accepted"
	if c.escalated {
		v = "escalated"
	}
	w.Header().Set("x-gateway-cascade", v)
}

// skipCascade tells the caller why a configured cascade did not run.
func skipCascade(w http.ResponseWriter, reason string) {
	w.Header().Set("x-gateway-cascade", "skipped: "+headerSafe(reason))
}
