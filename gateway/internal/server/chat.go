package server

import (
	"context"
	"errors"
	"fmt"
	"github.com/selva/ai-gateway/gateway/internal/selection"
	"github.com/selva/ai-gateway/gateway/internal/trace"
	"io"
	"log/slog"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/guard"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/systemkey"
)

const (
	maxBodyBytes   = 32 << 20 // images arrive as base64
	requestTimeout = 60 * time.Second
)

// ModelResolver is satisfied by *catalog.Manager.
// previewResolver is the optional extra of a model catalog: it also finds an organization's unreleased own models (see catalog.Snapshot.ResolvePreview).
type previewResolver interface {
	ResolvePreview(orgID, name string) (*catalog.Model, bool)
}

// isEvalKey: the organization's own evaluation system key (module 3.9): the one caller allowed to reach an own model before it is released, so its
// quality check can run. It is also served WITHOUT the fallback model: an evaluation must measure the model itself, not the model that replaces it.
func isEvalKey(key *keystore.KeyInfo) bool { return key != nil && key.SystemPurpose == systemkey.Eval }

// resolveFor finds a model for this key: released models, plus the org's unreleased own models for its eval key.
func (d Deps) resolveFor(key *keystore.KeyInfo, name string) (*catalog.Model, bool) {
	if isEvalKey(key) {
		if pr, ok := d.Models.(previewResolver); ok {
			return pr.ResolvePreview(key.OrgID, name)
		}
	}
	return d.Models.Resolve(key.OrgID, name)
}

type ModelResolver interface {
	Resolve(orgID, name string) (*catalog.Model, bool)
	List(orgID string) []*catalog.Model
}

func (d Deps) configured() bool { return d.Models != nil && d.Providers != nil && d.Creds != nil }

// readBody reads the request body with a size cap, writing the error response itself on failure.
func readBody(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writeErrorCode(w, r, http.StatusRequestEntityTooLarge, kindBadRequest, "request_too_large", "Request body is too large.")
		} else {
			writeError(w, r, http.StatusBadRequest, kindBadRequest, "Could not read request body.")
		}
		return nil, false
	}
	return body, true
}

// lookupModel finds a model for this tenant and enforces the KEY's model allowlist. A name the key
// may not use is a 403 (also for names that do not exist, so the allowlist cannot be used to probe
// which models exist). A name matches the allowlist if the requested name OR the canonical model
// name does (so aliases work). It writes the error response itself.
func (d Deps) lookupModel(w http.ResponseWriter, r *http.Request, key *keystore.KeyInfo, name string) (*catalog.Model, bool) {
	return d.lookupModelFor(w, r, key, name, nil)
}

// lookupModelFor is lookupModel for an endpoint that needs something of the model (see lookupModelInner).
func (d Deps) lookupModelFor(w http.ResponseWriter, r *http.Request, key *keystore.KeyInfo, name string, need func(*catalog.Model) bool) (*catalog.Model, bool) {
	sp := trace.From(r.Context()).Start("model.resolve", "", "model.requested", name)
	m, ok := d.lookupModelInner(w, r, key, name, need)
	attrs := []string{}
	if st := limitsOf(r); st != nil && st.selection != nil {
		attrs = append(attrs, "selection.mode", st.selection.Mode, "selection.reason", st.selection.Reason, "selection.agent", st.selection.Agent)
	}
	if ok {
		sp.End("ok", append(attrs, "model.resolved", m.PublicName)...)
	} else {
		sp.End("error", append(attrs, "result", "not_found_or_not_allowed")...)
	}
	return m, ok
}

// lookupModelInner runs model selection (module 3.3: agents, rules, lock, defaults) and returns the model to route to.
// need, if set, is what the endpoint requires of a model (chat, embeddings): the default chain skips models without it.
func (d Deps) lookupModelInner(w http.ResponseWriter, r *http.Request, key *keystore.KeyInfo, name string, need func(*catalog.Model) bool) (*catalog.Model, bool) {
	pin, name, perr := d.splitProvider(r, key.OrgID, name) // "bedrock/model" or X-Gateway-Provider (session D)
	if perr != nil {
		writeErrorCode(w, r, perr.Status, kindBadRequest, perr.Code, perr.Message)
		return nil, false
	}
	dec, serr := d.selectModel(key.OrgID, key.ID, key.ProjectID, key.AllowedModels, key.Selection, name, strings.TrimSpace(r.Header.Get("X-Agent")), strings.ToLower(strings.TrimSpace(r.Header.Get("x-gateway-goal"))), rollOf(gwctx.RequestID(r.Context()), "canary"), need, isEvalKey(key))
	if serr == nil && dec.Mode == selection.ModeAuto && dec.Model == "" {
		serr = d.routeAuto(w, r, key, &dec) // module 3.13b: the router picks the model for this request
	}
	setSelection(w, r, &dec)
	if serr != nil {
		if serr.Code == "model_not_allowed" {
			d.Log.Info("model not allowed for key", "request_id", gwctx.RequestID(r.Context()), "key_prefix", key.Prefix, "model", name, "reason", dec.Reason)
		}
		kind := map[int]errKind{400: kindBadRequest, 403: kindForbidden, 404: kindNotFound}[serr.Status]
		writeErrorCode(w, r, serr.Status, kind, serr.Code, serr.Message)
		return nil, false
	}
	if pin != "" && dec.Mode == selection.ModeAuto {
		perr = errPinWithAuto()
	}
	if perr != nil {
		writeErrorCode(w, r, perr.Status, kindBadRequest, perr.Code, perr.Message)
		return nil, false
	}
	model, ok := d.resolveFor(key, dec.Model)
	if !ok { // the catalog changed between the two lookups: extremely rare
		writeErrorCode(w, r, http.StatusNotFound, kindNotFound, "model_not_found", fmt.Sprintf("The model '%s' does not exist or you do not have access to it.", dec.Model))
		return nil, false
	}
	if pin != "" {
		if perr = checkPin(model, pin); perr != nil {
			writeErrorCode(w, r, perr.Status, kindBadRequest, perr.Code, perr.Message)
			return nil, false
		}
		st := limitsOf(r)
		if st == nil { // never silently ignore a pin: an endpoint without request state cannot honour it
			writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "provider_not_supported_here", "Choosing a provider is not supported on this endpoint.")
			return nil, false
		}
		st.pin = pin
		w.Header().Set("x-gateway-provider-requested", pin)
	}
	return model, true
}

// selectModel runs the resolver with the catalog and allowlist of one org/key. Shared by live requests and the
// "Why this model?" dry run, so both always give the same answer.
func (d Deps) selectModel(orgID, keyID, projectID string, allowed []string, sel keystore.Selection, name, agent, goalHeader string, roll int, need func(*catalog.Model) bool, preview bool) (selection.Decision, *selection.Error) {
	resolve := d.Models.Resolve // preview: the organization's eval key also sees its unreleased own models
	if pr, ok := d.Models.(previewResolver); ok && preview {
		resolve = pr.ResolvePreview
	}
	env := selection.Env{
		Lookup: func(n string) (string, bool) {
			if m, ok := resolve(orgID, n); ok {
				return m.PublicName, true
			}
			return "", false
		},
		Allowed: func(n, c string) bool { return modelAllowed(allowed, n) || modelAllowed(allowed, c) },
	}
	if need != nil {
		env.Fits = func(c string) bool { m, ok := resolve(orgID, c); return ok && need(m) }
	}
	return selection.Resolve(name, agent, sel, selection.Config{KeyID: keyID, ProjectID: projectID, PlatformDefault: d.PlatformDefaultModel, AutoAvailable: d.autoAvailable(), GoalHeader: goalHeader, Roll: roll}, env)
}

// setSelection publishes the decision: response headers (also on errors), log fields, and fallbacks for candidates().
func setSelection(w http.ResponseWriter, r *http.Request, dec *selection.Decision) {
	h := w.Header()
	if dec.Mode != "" {
		h.Set("x-selection-mode", dec.Mode)
	}
	if dec.Reason != "" {
		h.Set("x-selection-reason", headerSafe(dec.Reason))
	}
	if dec.Agent != "" {
		h.Set("x-agent", dec.Agent)
	}
	if rec := recOf(r); rec != nil {
		rec.Agent, rec.SelectionMode, rec.RuleID, rec.SelectionReason = dec.Agent, dec.Mode, dec.RuleID, headerSafe(dec.Reason)
		if dec.SplitPct > 0 { // a canary request: tagged so a quality monitor filtered on experiment=canary judges it (module 3.14b)
			addTag(rec, "experiment", "canary")
			addTag(rec, "canary_rule", dec.RuleID[:min(8, len(dec.RuleID))])
		}
	}
	if st := limitsOf(r); st != nil {
		st.selection = dec
	}
}

// headerSafe keeps a header value printable ASCII and short.
func headerSafe(s string) string {
	b := make([]byte, 0, len(s))
	for i := 0; i < len(s) && len(b) < 200; i++ {
		if c := s[i]; c >= 0x20 && c < 0x7f {
			b = append(b, c)
		}
	}
	return string(b)
}

// servedModel is the model an attempt belongs to: the selected one, or one of the agent's fallback models.
func servedModel(selected *catalog.Model, a routeAttempt) *catalog.Model {
	if a.model != nil {
		return a.model
	}
	return selected
}

// resolveModel is lookupModel plus the requirement that the model can chat.
func (d Deps) resolveModel(w http.ResponseWriter, r *http.Request, key *keystore.KeyInfo, name string) (*catalog.Model, bool) {
	model, ok := d.lookupModelFor(w, r, key, name, func(m *catalog.Model) bool { return m.Capabilities.Chat && m.EffectiveKind() == "chat" })
	if !ok {
		return nil, false
	}
	if msg := kindProblem(model, "chat"); msg != "" {
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "model_not_supported", msg)
		return nil, false
	}
	if !model.Capabilities.Chat {
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "model_not_supported",
			fmt.Sprintf("The model '%s' cannot be used for chat.", model.PublicName))
		return nil, false
	}
	return model, true
}

// checkFeatures rejects requests that need something the model lacks (tools, image input).
func checkFeatures(w http.ResponseWriter, r *http.Request, model *catalog.Model, req *chat.ChatRequest) bool {
	if e := featureError(model, req); e != nil {
		writeErrorCode(w, r, e.status, kindBadRequest, e.code, e.msg)
		return false
	}
	return true
}

// accept filters providers by capability when choosing a route.
type accept func(providers.Provider) bool

// canStream accepts every provider unless streaming is needed and the adapter cannot stream.
func canStream(need bool) accept {
	return func(p providers.Provider) bool {
		sc, ok := p.(providers.StreamCapable)
		return !need || !ok || sc.SupportsStreaming()
	}
}

// billedBy says who pays the provider for this call: BYOK calls cost the tenant directly.
func billedBy(src providers.Source) string {
	if src == providers.SourceBYOK {
		return "tenant"
	}
	return "platform"
}

// noRoute answers when no (route, credential) pair is usable. For BYOK tenants the usual reason is
// a missing key of their own, which is a configuration problem they can fix (a 400, not a 5xx).
func (d Deps) noRoute(w http.ResponseWriter, r *http.Request, model *catalog.Model) {
	key := gwctx.Key(r.Context())
	if key != nil && (key.CredentialMode == "byok" || key.CredentialMode == "hybrid") {
		var provs []string
		for _, rt := range model.Routes {
			if d.Providers.Get(rt.Provider) != nil {
				provs = append(provs, rt.Provider)
			}
		}
		if len(provs) > 0 {
			writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "byok_key_required", fmt.Sprintf(
				"No provider key is available for '%s' in %s mode. Add your own API key for one of: %s (or enable platform fallback).",
				model.PublicName, key.CredentialMode, strings.Join(provs, ", ")))
			return
		}
	}
	if key != nil && key.Security != nil && key.Security.Routing != nil { // G14: is it the routing policy that left nothing? (a route that works but is not allowed)
		for _, rt := range model.Routes {
			if d.Providers.Get(rt.Provider) != nil && routeForbidden(key, rt) != "" {
				writeErrorCode(w, r, http.StatusForbidden, kindForbidden, "routing_policy_no_route", fmt.Sprintf(
					"Your organization's routing policy (%s) does not allow any provider for '%s'. Ask an admin to change the policy, or choose another model.",
					key.Security.Routing.Words(), model.PublicName))
				return
			}
		}
	}
	slog.Error("no usable route", "request_id", gwctx.RequestID(r.Context()), "model", model.PublicName)
	w.Header().Set("Retry-After", "5")
	writeErrorCode(w, r, http.StatusServiceUnavailable, kindUnavailable, "no_provider_available",
		fmt.Sprintf("No provider is currently available for '%s'.", model.PublicName))
}

func maxOutput(m *catalog.Model) int {
	if m.MaxOutputTokens != nil {
		return *m.MaxOutputTokens
	}
	return 0
}

// POST /v1/chat/completions (OpenAI-compatible; stream:true is handled by streamChat).
func (d Deps) chatCompletions(w http.ResponseWriter, r *http.Request) {
	if !d.configured() {
		writeError(w, r, http.StatusServiceUnavailable, kindUnavailable, "Model routing is not configured.")
		return
	}
	key := gwctx.Key(r.Context())
	start := d.Now()

	body, ok := readBody(w, r)
	if !ok {
		return
	}
	if body, ok = d.renderPrompt(w, r, body); !ok { // module 3.7b: a stored prompt becomes an ordinary chat body
		return
	}
	if body, ok = d.guardInput(w, r, guard.APIChat, body); !ok { // Phase 4 G4: security guardrails on what the caller sent (before the cache is asked)
		return
	}
	req, err := chat.ParseChatRequest(body)
	if err != nil {
		var re *chat.RequestError
		errors.As(err, &re)
		writeError(w, r, http.StatusBadRequest, kindBadRequest, re.Msg)
		return
	}
	setAuto(r, "chat", body)
	model, ok := d.resolveModel(w, r, key, req.Model)
	if !ok || !checkFeatures(w, r, model, req) {
		return
	}
	cands := d.candidates(r.Context(), key, model, canStream(req.Stream))
	if len(cands) == 0 {
		d.noRoute(w, r, model)
		return
	}
	if d.cacheLookup(w, r, "chat", body, model, req.Stream) {
		return
	}
	cs, skipped := d.planCascade(r, key, model, req) // module 3.14a: the agent's cheap-model-first option
	admitCands := cands
	if cs != nil {
		admitCands = cs.reserveCands(cands)
	} else if !req.Stream && schemaFor(key) != nil {
		admitCands = doubleReservation(cands) // G13b: a wrong answer is asked for again, so reserve for two calls
	}
	if !d.admit(w, r, body, model, admitCands, true) {
		return
	}
	if req.Stream {
		if skipped != "" {
			skipCascade(w, skipped)
		}
		d.streamChat(w, r, req, model, cands, start)
		return
	}
	if skipped != "" {
		skipCascade(w, skipped)
	}

	strongBudget := d
	if cs != nil {
		res, won, tr, accepted, gone := d.tryCheap(r, key, cs, req)
		switch {
		case gone:
			d.refundTokens(r)
			d.refundSpend(r)
			d.refundCredits(r)
			return
		case accepted:
			if st := limitsOf(r); st != nil { // the cheap answer must not be stored under the strong model's cache key
				st.cacheKey, st.semantic = "", nil
			}
			finishCascade(w, r, cs, "", "", 0, 0, 0)
			d.respondOK(w, r, key, "openai", req.Model, cs.cheap, won, tr, res.Body, res.Usage, res.ProviderRequestID, start)
			return
		}
		strongBudget.RequestBudget = max(d.RequestBudget-d.Now().Sub(cs.t0), d.AttemptTimeout) // what the cheap step left
	}

	var res *providers.ChatResult
	strongStart := d.Now()
	t, won, ok := strongBudget.exec(r, cands, func(ctx context.Context, a routeAttempt) error {
		var err error
		res, err = a.prov.Chat(ctx, providers.ChatCall{Req: req, Route: a.route, Cred: a.cred,
			RequestID: gwctx.RequestID(r.Context()), MaxOutputTokens: maxOutput(servedModel(model, a))})
		return err
	})
	if cs != nil {
		ms := d.Now().Sub(strongStart).Milliseconds()
		if ok {
			finishCascade(w, r, cs, servedModel(model, won).PublicName, "ok", providers.Cost(won.route, res.Usage), res.Usage.PromptTokens+res.Usage.CompletionTokens, ms)
		} else {
			finishCascade(w, r, cs, model.PublicName, "error", 0, 0, ms)
			if rec, st := recOf(r), limitsOf(r); rec != nil && st != nil { // the rejected cheap answer was paid for even though the request failed
				rec.PromptTokens, rec.CompletionTokens, rec.CostUSD = st.carry.prompt, st.carry.completion, st.carry.costUSD
			}
		}
	}
	if !ok {
		d.fail(w, r, model, t)
		return
	}
	if sc := schemaFor(key); sc != nil && cs == nil { // G13b: the answer must match the project's JSON schema; one retry
		if res, won, t, ok = d.schemaRetry(w, r, sc, req, model, cands, res, won, t); !ok {
			return
		}
	}
	d.respondOK(w, r, key, "openai", req.Model, model, won, t.tr, res.Body, res.Usage, res.ProviderRequestID, start)
}

// respondOK writes a successful non-streaming response and the structured log line.
func (d Deps) respondOK(w http.ResponseWriter, r *http.Request, key *keystore.KeyInfo, api, requested string,
	model *catalog.Model, won routeAttempt, tr trail, body []byte, usage chat.Usage, providerReqID string, start time.Time) {
	route := won.route
	fromFallback := won.model != nil && won.model != model
	model = servedModel(model, won)

	body, refusal := d.guardOutput(r, key, api, body) // Phase 4 G4: security guardrails on the answer (masked here, or refused below)
	trace.From(r.Context()).Event("post_checks", "ok", "stub", "true")
	d.settleTokens(r, usage)           // replace the tokens-per-minute estimate with real usage
	d.settleSpend(r, won.route, usage) // ...and the cost reservation with the real cost
	d.settleCredits(r, won, usage)     // ...and the credit hold with the real charge
	if refusal != nil {                // the model was called and is paid for; the caller gets the refusal, and nothing is cached or logged as a body
		recServed(r, requested, model, won, &usage)
		w.Header().Set("x-model-requested", requested)
		w.Header().Set("x-model-used", model.PublicName)
		w.Header().Set("x-gateway-cost-usd", strconv.FormatFloat(providers.Cost(route, usage)+carryCost(r), 'f', 8, 64))
		setRouteHeaders(w.Header(), won, tr)
		if refusal.retryAfter {
			w.Header().Set("Retry-After", "2")
		}
		writeErrorCode(w, r, refusal.status, refusal.kind, refusal.code, refusal.msg)
		return
	}
	if !fromFallback { // an agent fallback's answer is not cached under the selected model's key
		d.cacheStore(r, body, model, route, usage)
		d.semanticStore(r, body, model, route, usage)
	}
	recServed(r, requested, model, won, &usage)
	recResponseBody(r, key, body)
	recTrainResp(r, key, body)
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("x-model-requested", requested)
	h.Set("x-model-used", model.PublicName)
	h.Set("x-gateway-cost-usd", strconv.FormatFloat(providers.Cost(route, usage)+carryCost(r), 'f', 8, 64)) // equals the logged cost_usd (module 3.9b: the eval worker records it)
	setRouteHeaders(h, won, tr)
	if warn := outputLimitWarning(api, body); warn != "" { // a 200 with no text and a bill: say why (reasoning models count thinking in the limit)
		h.Set("x-gateway-warning", warn)
		d.Log.Warn("empty reply: output limit reached", "request_id", gwctx.RequestID(r.Context()), "api", api, "model", model.PublicName, "completion_tokens", usage.CompletionTokens)
	}
	if where, _ := gwctx.FilterFrom(r.Context()).Get(); where != "" { // Azure's filter touched the answer (G1); the body is passed on as it is
		h.Set("x-gateway-filter", where)
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)

	d.Log.Info("chat.completed", "request_id", gwctx.RequestID(r.Context()), "api", api, "org_id", key.OrgID, "key_prefix", key.Prefix,
		"model_requested", requested, "model", model.PublicName, "provider", route.Provider,
		"provider_request_id", providerReqID, "prompt_tokens", usage.PromptTokens,
		"completion_tokens", usage.CompletionTokens, "cached_tokens", usage.CachedTokens,
		"cache_creation_tokens", usage.CacheCreationTokens, "route_trail", tr.header(),
		"credential_source", string(won.source), "billed_by", billedBy(won.source),
		"cost_usd", providers.Cost(route, usage)+carryCost(r), "latency_ms", d.Now().Sub(start).Milliseconds())
}

// writeProviderError turns a provider failure into the caller-facing error. Provider auth
// failures are OUR problem (bad platform key) and must never look like the caller's 401.
func (d Deps) writeProviderError(w http.ResponseWriter, r *http.Request, route catalog.Route, err error) {
	var re *chat.RequestError
	if errors.As(err, &re) { // the request cannot be expressed for this provider (e.g. n>1 on Claude)
		writeError(w, r, http.StatusBadRequest, kindBadRequest, re.Msg)
		return
	}
	var pe *providers.Error
	if !errors.As(err, &pe) {
		slog.Error("unexpected provider error", "request_id", gwctx.RequestID(r.Context()), "err", err)
		writeError(w, r, http.StatusBadGateway, kindUpstream, "Upstream provider error.")
		return
	}
	attrs := []any{"request_id", gwctx.RequestID(r.Context()), "provider", pe.Provider, "kind", pe.Kind, "upstream_status", pe.Status, "msg", pe.Message}
	if pe.Cause != nil { // the transport error behind "could not reach provider" (found in R1: an intermittent first-request failure)
		attrs = append(attrs, "cause", pe.Cause.Error())
	}
	slog.Warn("provider error", attrs...)
	w.Header().Set("x-gateway-provider", route.Provider)
	switch pe.Kind {
	case providers.KindBadRequest:
		status := pe.Status
		if status < 400 || status > 499 {
			status = http.StatusBadRequest
		}
		if pe.Code == "content_filter" { // Azure's content filter refused the prompt (G1): a clear, provider-neutral message
			gwctx.NoteFilter(r.Context(), "input", pe.Filter)
			w.Header().Set("x-gateway-filter", "input")
			writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "content_filter", filterMessage(pe.Filter))
			return
		}
		writeErrorCode(w, r, status, kindBadRequest, pe.Code, pe.Message)
	case providers.KindRateLimit:
		if pe.RetryAfter > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(int(pe.RetryAfter.Seconds())))
		}
		writeErrorCode(w, r, http.StatusTooManyRequests, kindRateLimit, "", "The upstream provider is rate limiting requests. "+pe.Message)
	case providers.KindTimeout:
		writeErrorCode(w, r, http.StatusGatewayTimeout, kindUpstream, "upstream_timeout", "The upstream provider timed out.")
	case providers.KindAuth:
		writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "provider_auth_error", "The gateway could not authenticate with the upstream provider.")
	default:
		writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "upstream_error", "The upstream provider returned an error.")
	}
}

// filterMessage is what a caller reads when the provider's content filter refused the prompt: what happened, which categories fired
// (when the provider said), and what to do. The code is "content_filter", the same one Azure and the OpenAI SDKs already use.
func filterMessage(cats map[string]string) string {
	msg := "The prompt was blocked by the AI provider's content filter. Rephrase it and try again."
	if len(cats) == 0 {
		return msg
	}
	names := make([]string, 0, len(cats))
	for k, sev := range cats {
		names = append(names, k+" ("+sev+")")
	}
	sort.Strings(names)
	return "The prompt was blocked by the AI provider's content filter: " + strings.Join(names, ", ") + ". Rephrase it and try again."
}
