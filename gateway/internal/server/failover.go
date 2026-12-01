package server

import (
	"context"
	"errors"
	"github.com/selva/ai-gateway/gateway/internal/trace"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

const maxAttempts = 3 // spec: at most 3 routes per request

// routeAttempt is one usable (route, credential) pair: a catalog route, its adapter and the
// credential to call it with. A route can appear twice: with the tenant's own key and, when the
// tenant allows it, with ours as a fallback.
type routeAttempt struct {
	route  catalog.Route
	prov   providers.Provider
	cred   providers.Credential
	source providers.Source
	credID string         // BYOK credential id
	model  *catalog.Model // the model this attempt serves (the selected one, or an agent fallback model)
}

// breakerKey isolates circuits: platform traffic shares one circuit per route, but each tenant KEY
// has its own, so one tenant's revoked or rate-limited key can never block anyone else.
func breakerKey(a routeAttempt) string {
	k := a.route.Provider + "/" + a.route.ProviderModelID
	if a.source == providers.SourceBYOK {
		k += "|byok:" + a.credID
	}
	return k
}

// label names the attempt in the route trail: "openai" (platform) or "openai:byok".
func (a routeAttempt) label() string {
	if a.source == providers.SourceBYOK {
		return a.route.Provider + ":byok"
	}
	return a.route.Provider
}

func tenantOf(key *keystore.KeyInfo) providers.Tenant {
	return providers.Tenant{OrgID: key.OrgID, ProjectID: key.ProjectID, Mode: key.CredentialMode, ByokFallback: key.ByokFallback}
}

// candidates returns the usable attempts in priority order: catalog routes whose provider has an
// adapter that passes the capability filter, each expanded to the credentials this key's access
// mode allows (see providers.Resolver). The circuit breaker is consulted later, per attempt.
func (d Deps) candidates(ctx context.Context, key *keystore.KeyInfo, m *catalog.Model, ok accept) []routeAttempt {
	sp := trace.From(ctx).Start("routing.select", "", "model", m.PublicName)
	var out []routeAttempt
	defer func() {
		labels := make([]string, len(out))
		for i, a := range out {
			labels[i] = a.label()
		}
		sp.End("ok", "candidates", strings.Join(labels, ","), "count", strconv.Itoa(len(out)))
	}()
	models := []*catalog.Model{m}
	if st, _ := ctx.Value(limitKey{}).(*limitState); st != nil && st.selection != nil {
		for _, f := range st.selection.Fallbacks { // the agent's fallback models, after the selected model's own routes
			if fm, found := d.Models.Resolve(key.OrgID, f); found && fm != m && sameKind(m, fm) {
				models = append(models, fm)
			}
		}
	}
	if m.FallbackModel != "" && !isEvalKey(key) { // an own model (an evaluation measures the model itself, so its eval key gets no fallback): when its routes fail, the public model it replaces answers (billed at that model's price)
		if fm, found := d.Models.Resolve(key.OrgID, m.FallbackModel); found && fm != m && sameKind(m, fm) {
			models = append(models, fm)
		}
	}
	for _, mm := range models {
		out = append(out, d.attemptsOf(ctx, key, mm, ok)...)
	}
	return out
}

// attemptsOf expands one model's catalog routes into the usable (route, credential) pairs for this key.
func (d Deps) attemptsOf(ctx context.Context, key *keystore.KeyInfo, mm *catalog.Model, ok accept) []routeAttempt {
	var out []routeAttempt
	pin := pinOf(ctx)
	for _, rt := range mm.Routes {
		if pin != "" && rt.Provider != pin { // the caller chose the provider: failover stays inside it
			continue
		}
		p := d.Providers.Get(rt.Provider)
		if p == nil || (ok != nil && !ok(p)) {
			continue
		}
		if why := routeForbidden(key, rt); why != "" { // G14: the project's routing policy (no training, regions)
			trace.From(ctx).Event("routing.policy_skipped", "ok", "provider", rt.Provider, "region", rt.Region, "reason", why)
			continue
		}
		for _, c := range d.Creds.Resolve(ctx, tenantOf(key), rt.Provider) {
			out = append(out, routeAttempt{route: rt, prov: p, cred: c.Cred, source: c.Source, credID: c.ID, model: mm})
		}
	}
	return out
}

// routeForbidden is the routing policy's verdict on one catalog route ("" = allowed).
func routeForbidden(key *keystore.KeyInfo, rt catalog.Route) string {
	if key == nil {
		return ""
	}
	return key.Security.RouteForbidden(rt.Provider, rt.Region, rt.TrainsOnData)
}

// sameKind: a fallback model must serve the same endpoint as the selected one (chat for chat, embeddings for embeddings).
func sameKind(a, b *catalog.Model) bool {
	return (!a.Capabilities.Chat || b.Capabilities.Chat) && (!a.Capabilities.Embeddings || b.Capabilities.Embeddings)
}

// ---- trail: what happened on each route, exposed to the caller in a response header ----

type trailEntry struct{ provider, outcome string }
type trail []trailEntry

// header renders e.g. "openai=server_error,azure-openai=ok".
func (t trail) header() string {
	parts := make([]string, len(t))
	for i, e := range t {
		parts[i] = e.provider + "=" + e.outcome
	}
	return strings.Join(parts, ",")
}

// attempts counts routes that were actually tried (circuit-open skips are not attempts).
func (t trail) attempts() int {
	n := 0
	for _, e := range t {
		if e.outcome != "circuit_open" {
			n++
		}
	}
	return n
}

func setRouteHeaders(h http.Header, won routeAttempt, tr trail) {
	h.Set("x-gateway-provider", won.route.Provider)
	h.Set("x-gateway-credential", string(won.source)) // whose provider account served the request
	h.Set("x-gateway-route-attempts", strconv.Itoa(max(1, tr.attempts())))
	h.Set("x-gateway-route-trail", tr.header())
}

// ---- classification ----

type action int

const (
	actOK       action = iota // success
	actGone                   // the CLIENT went away: not the route's fault
	actFailover               // this route failed; try the next one
	actReturn                 // the caller's own request is at fault: return the error, do not try other routes
)

// classify decides how a failed attempt is treated. Failover applies to 429, 5xx/404/402, timeouts,
// connection errors and to OUR credential being rejected (the caller did nothing wrong). A request
// that THIS provider cannot express (chat.RequestError, e.g. n>1 on Claude or an http image URL on
// Gemini) also moves on: another route may support it. Upstream 4xx caused by the caller are returned.
func classify(err error) (outcome string, act action, countsAgainstRoute bool) {
	var re *chat.RequestError
	if errors.As(err, &re) {
		return "unsupported_request", actFailover, false
	}
	var pe *providers.Error
	if !errors.As(err, &pe) {
		return "internal_error", actReturn, false
	}
	switch pe.Kind {
	case providers.KindRateLimit:
		return "rate_limited", actFailover, true
	case providers.KindServer:
		return "server_error", actFailover, true
	case providers.KindTimeout:
		return "timeout", actFailover, true
	case providers.KindNetwork:
		return "network_error", actFailover, true
	case providers.KindAuth:
		return "auth_error", actFailover, true
	}
	return "client_error", actReturn, false
}

// tracker is the per-request bookkeeping shared by the streaming and non-streaming paths.
type tracker struct {
	d        Deps
	tr       trail
	last     routeAttempt
	lastErr  error
	firstReq error // first "unsupported_request" error (returned as a 400 if EVERY route says so)
	returned bool  // the final error is a caller error that must be returned as is
	rate     int   // failed attempts that were rate limits
	reqFails int   // failed attempts that were "unsupported_request"
	failed   int   // all failed attempts
	minRetry time.Duration
	skipWait time.Duration // shortest wait until a skipped (circuit-open) route may be probed
}

func (t *tracker) skip(a routeAttempt, retry time.Duration) {
	t.tr = append(t.tr, trailEntry{a.label(), "circuit_open"})
	if t.skipWait == 0 || retry < t.skipWait {
		t.skipWait = retry
	}
}

// lastOutcome is the outcome recorded for the most recent attempt ("ok", "server_error", "timeout", ...).
func (t *tracker) lastOutcome() string {
	if n := len(t.tr); n > 0 {
		return t.tr[n-1].outcome
	}
	return ""
}

// record accounts for a finished attempt (breaker + trail) and says what to do next.
func (t *tracker) record(parent context.Context, a routeAttempt, err error) action {
	key := breakerKey(a)
	if err == nil {
		t.d.Breaker.Success(key)
		t.tr = append(t.tr, trailEntry{a.label(), "ok"})
		return actOK
	}
	if parent.Err() != nil { // client hung up: no verdict on the route
		t.d.Breaker.Neutral(key)
		t.tr = append(t.tr, trailEntry{a.label(), "client_gone"})
		t.last, t.lastErr = a, err
		return actGone
	}
	outcome, act, counts := classify(err)
	t.tr = append(t.tr, trailEntry{a.label(), outcome})
	t.last, t.lastErr = a, err
	if act == actReturn {
		t.d.Breaker.Success(key) // the route answered properly; the caller's request was the problem
		t.returned = true
		return actReturn
	}
	if counts {
		t.d.Breaker.Failure(key)
	} else {
		t.d.Breaker.Neutral(key)
	}
	t.failed++
	var pe *providers.Error
	switch {
	case outcome == "unsupported_request":
		t.reqFails++
		if t.firstReq == nil {
			t.firstReq = err
		}
	case errors.As(err, &pe) && pe.Kind == providers.KindRateLimit:
		t.rate++
		if pe.RetryAfter > 0 && (t.minRetry == 0 || pe.RetryAfter < t.minRetry) {
			t.minRetry = pe.RetryAfter
		}
	}
	return actFailover
}

// attemptTimeout: each attempt gets at most AttemptTimeout, except the last one which gets
// whatever is left of the overall budget; the budget (spec: 60s) bounds the whole request.
func (d Deps) attemptTimeout(remaining time.Duration, lastChance bool) time.Duration {
	if lastChance || remaining <= d.AttemptTimeout {
		return remaining
	}
	return d.AttemptTimeout
}

// exec runs a non-streaming request across the candidate routes with failover. call performs ONE
// attempt (including reading its whole response) under the given context.
func (d Deps) exec(r *http.Request, cands []routeAttempt, call func(ctx context.Context, a routeAttempt) error) (*tracker, routeAttempt, bool) {
	t := &tracker{d: d}
	deadline := d.Now().Add(d.RequestBudget)
	tried := 0
	for i, a := range cands {
		if tried >= maxAttempts {
			break
		}
		if ok, retry := d.Breaker.Allow(breakerKey(a)); !ok {
			t.skip(a, retry)
			trace.From(r.Context()).Event("provider.skipped", "error", "provider", a.route.Provider, "route", a.label(), "reason", "circuit_open")
			continue
		}
		remaining := deadline.Sub(d.Now())
		if remaining <= 0 {
			d.Breaker.Neutral(breakerKey(a))
			break
		}
		last := i == len(cands)-1 || tried+1 == maxAttempts
		ctx, cancel := context.WithTimeout(r.Context(), d.attemptTimeout(remaining, last))
		asp := trace.From(r.Context()).Start("provider.attempt", "", "provider", a.route.Provider, "route", a.label(), "credential", string(a.source), "attempt", strconv.Itoa(tried+1))
		err := call(ctx, a)
		cancel()
		tried++
		act := t.record(r.Context(), a, err)
		if act == actOK {
			asp.End("ok", "outcome", "ok")
		} else {
			asp.End("error", "outcome", t.lastOutcome())
		}
		switch act {
		case actOK:
			return t, a, true
		case actGone, actReturn:
			return t, a, false
		}
	}
	return t, routeAttempt{}, false
}

// fail writes the final error for a request that ended without a successful attempt.
func (d Deps) fail(w http.ResponseWriter, r *http.Request, m *catalog.Model, t *tracker) {
	d.refundTokens(r) // nothing was consumed: give the reserved tokens and money back
	d.refundSpend(r)
	d.refundCredits(r)
	if len(t.tr) > 0 {
		w.Header().Set("x-gateway-route-trail", t.tr.header())
	}
	attempts := t.tr.attempts()
	switch {
	case t.returned || attempts == 1:
		d.writeProviderError(w, r, t.last.route, t.lastErr) // the caller's error, or the only route's error, as is
	case attempts == 0: // every route was skipped by an open circuit (or the budget was gone)
		wait := int((t.skipWait + time.Second - 1) / time.Second)
		w.Header().Set("Retry-After", strconv.Itoa(max(wait, 1)))
		writeErrorCode(w, r, http.StatusServiceUnavailable, kindUnavailable, "no_provider_available",
			"No provider is currently available for '"+m.PublicName+"' (circuit breakers open).")
	case t.rate == attempts: // every route is rate limiting
		if t.minRetry > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(int(t.minRetry.Seconds())))
		}
		writeErrorCode(w, r, http.StatusTooManyRequests, kindRateLimit, "", "All upstream providers for '"+m.PublicName+"' are rate limiting requests.")
	case t.reqFails == attempts: // no route can express this request: the request is the problem
		d.writeProviderError(w, r, t.last.route, t.firstReq)
	default:
		w.Header().Set("Retry-After", "5")
		writeErrorCode(w, r, http.StatusServiceUnavailable, kindUnavailable, "all_providers_failed",
			"All upstream providers for '"+m.PublicName+"' failed.")
	}
}

// ---- features that need translation, computed once per request ----

// httpErr is an error response decided before any provider is called.
type httpErr struct {
	status    int
	code, msg string
}

func (e *httpErr) Error() string { return e.msg }

// featureError reports a request that needs something the MODEL lacks (tools, image input).
func featureError(m *catalog.Model, req *chat.ChatRequest) *httpErr {
	if req.HasTools() && !m.Capabilities.Tools {
		return &httpErr{http.StatusBadRequest, "unsupported_feature", "The model '" + m.PublicName + "' does not support tools."}
	}
	if req.HasImages() && !m.Capabilities.Vision {
		return &httpErr{http.StatusBadRequest, "unsupported_feature", "The model '" + m.PublicName + "' does not support image input."}
	}
	return nil
}

// lazyTranslate runs a translation (plus the model feature check) at most once. Routes whose
// provider takes the request natively never need it.
type lazyTranslate struct {
	once sync.Once
	fn   func() (*chat.ChatRequest, *httpErr)
	req  *chat.ChatRequest
	err  *httpErr
}

func (l *lazyTranslate) get() (*chat.ChatRequest, *httpErr) {
	l.once.Do(func() { l.req, l.err = l.fn() })
	return l.req, l.err
}

// asRequestError lets a translation failure take part in failover as "this route cannot express it".
func (e *httpErr) asRequestError() *chat.RequestError { return &chat.RequestError{Msg: e.msg} }
