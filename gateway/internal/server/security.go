package server

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/guard"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/sidecar"
	"github.com/selva/ai-gateway/gateway/internal/trace"
)

// Security guardrails in the request path (Phase 4, G4). What happens depends on the project's effective policy, read from the cached key:
//
//	no guardrail on        a nil check, nothing else (the common case)
//	flag                   the request path only COPIES the bytes (capped) onto the log record; the check runs in securitySink's background
//	                       workers after the response is complete, so it adds no waiting time
//	mask / block           the check runs INLINE, before the provider is called (what the person sent) or before the answer is returned
//	                       (non-stream answers); it is bounded by the size cap and costs well under a millisecond for ordinary prompts
//
// Streamed answers cannot be held back yet (that is G12), so for a stream a guardrail in mask or block mode acts as flag: the findings are
// recorded after the stream ends.

func msStr(ms float64) string { return strconv.FormatFloat(ms, 'f', 2, 64) }

// maxSecBody caps what is copied for the background checks. A bigger request or answer is not checked (the miss is counted in the log line).
const maxSecBody = 128 << 10

// guardAPI maps the name respondOK uses for an answer format to the name guard uses.
func guardAPI(api string) string {
	switch api {
	case "openai":
		return guard.APIChat
	case "anthropic":
		return guard.APIMessages
	case "responses":
		return guard.APIResponses
	}
	return ""
}

// outcome is how one inline model check ended.
type outcome int

const (
	oClean              outcome = iota // nothing found
	oMasked                            // found, and replaced by placeholders
	oBlocked                           // found, and the request was refused (the response is written)
	oSkipped                           // could not be checked, the guardrail fails open: the request goes on, recorded as unchecked
	oRefusedUnavailable                // could not be checked, the guardrail fails closed: the request was refused with a 503 (the response is written)
)

func (o outcome) refused() bool { return o == oBlocked || o == oRefusedUnavailable }
func (o outcome) word() string {
	return [...]string{"ok", "masked", "blocked", "unavailable_open", "unavailable_closed"}[o]
}

// guardInput checks what the caller sent. It returns the body to go on with (rewritten when a guardrail in mask mode found something) and
// false when it already answered the caller (a guardrail in block mode refused the request). Call it right after the body is read, before the cache is asked.
//
// The steps, in this order: (1) the rules (secrets, personal data with a recognisable shape) inline when a guardrail is in mask or block mode; (2) the
// personal-data MODEL (names and addresses), inline in mask or block mode; (3) a copy of the text for the checks that run in the background (flag mode);
// (4) the injection model, inline in block mode. Every model check reads the text the provider will read: what the earlier steps masked is already gone.
func (d Deps) guardInput(w http.ResponseWriter, r *http.Request, api string, body []byte) ([]byte, bool) {
	recEndUser(r, body) // M5: every request, also one refused below, says who it was for
	key := gwctx.Key(r.Context())
	tr := trace.From(r.Context())
	if key == nil || key.Security == nil {
		tr.Event("guardrails.input", "ok", "policy", "none")
		return body, true
	}
	in, out := guard.ModesFor(key.Security, guard.In), guard.ModesFor(key.Security, guard.Out)
	inj, injOn := guard.InjectionPolicy(key.Security)
	injBlock := injOn && inj.Mode == keystore.ModeBlock // block: checked here, while the request waits; flag: checked in the background
	injWatch := injOn && !injBlock
	piiG, piiOn := guard.PIIPolicy(key.Security, guard.In)
	piiModel := piiOn && d.PII != nil // the model part of the pii guardrail needs a sidecar; without one the rules still apply
	piiWait := piiModel && piiG.Mode != keystore.ModeFlag
	piiWatch := piiModel && piiG.Mode == keystore.ModeFlag
	harmG, harmOn := guard.HarmPolicy(key.Security, guard.In)
	harmWait := harmOn && harmG.Mode == keystore.ModeBlock // block: checked here, while the request waits; flag: checked in the background
	harmWatch := harmOn && !harmWait
	_, harmOut := guard.HarmPolicy(key.Security, guard.Out)
	rec := recOf(r)
	inRules := guard.TopicRulesFor(key.Security, guard.In)
	if rec != nil && (len(in) > 0 || len(out) > 0 || injOn || harmOn || harmOut || key.Security.HasRules()) {
		rec.SecPolicy = key.Security // the sink needs it for the answer side too
	}
	if rec != nil && (injOn || harmOn || harmOut || piiModel) { // this request needs a MODEL check: it counts in the coverage number (checks that could not run leave "unavailable" events)
		rec.SecModel = true
	}
	if agent := guard.AgentModes(key.Security); len(agent) > 0 && rec != nil { // G11: the answer is compared with the system prompt and the sites of this request
		rec.SecPolicy = key.Security
		if _, leak := agent[guard.PromptLeak]; leak || agent[guard.Exfiltration] != "" {
			rec.AgentSystem, rec.AgentHosts = guard.NewAgentContext(api, body)
		}
	}
	if len(in) == 0 && !injOn && !harmOn && len(inRules) == 0 {
		tr.Event("guardrails.input", "ok", "policy", "none")
		return body, true
	}
	result := "ok"
	defer func() { // one trace event for the whole input check, whichever way it ended
		flags := ""
		if rec != nil {
			flags = rec.GuardrailFlags
		}
		tr.Event("guardrails.input", result, "findings", flags)
	}()
	refuse := func(o outcome) ([]byte, bool) { result = o.word(); return body, false }

	// (1) the rules
	if in.Inline() {
		t0 := time.Now()
		run := guard.NewRun(in, guard.In)
		nb, err := guard.WalkRequest(api, body, run.Text)
		ms := float64(time.Since(t0).Microseconds()) / 1000
		if err != nil { // a body the guardrails cannot read is not theirs to refuse: the normal parsing below answers it
			slog.Debug("guardrails could not read the request body", "request_id", gwctx.RequestID(r.Context()), "err", err)
			result = "unreadable"
			return body, true
		}
		vs := run.Verdicts(ms)
		if rec != nil && len(vs) > 0 {
			rec.Verdicts = append(rec.Verdicts, vs...)
			rec.GuardrailFlags = guard.Flags(rec.Verdicts)
		}
		if guard.Blocked(vs) {
			writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "blocked_by_security_policy",
				"This request was blocked by your organization's security policy because it contains "+guard.Summary(vs, guard.Block)+". Remove it and try again.")
			return refuse(oBlocked)
		}
		if nb != nil {
			body, result = nb, "masked"
		}
	}
	// (1b) the owner's topic and keyword rules (words, no model: they run here whatever the action)
	if len(inRules) > 0 {
		if segs, err := guard.InputSegments(api, body, guard.ProfileHarmIn); err == nil {
			texts := make([]string, len(segs))
			for i, sg := range segs {
				texts[i] = sg.Text
			}
			vs := guard.TopicVerdicts(inRules, guard.In, texts)
			if rec != nil && len(vs) > 0 {
				rec.Verdicts = append(rec.Verdicts, vs...)
				rec.GuardrailFlags = guard.Flags(rec.Verdicts)
			}
			if guard.Blocked(vs) {
				writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "blocked_by_security_policy",
					"This request was blocked by your organization's security policy because it contains "+guard.Summary(vs, guard.Block)+". Rephrase it and try again.")
				return refuse(oBlocked)
			}
		}
	}
	// (2) names and addresses, by the model
	if piiWait {
		nb, o := d.piiInline(w, r, api, body, piiG, rec)
		body = nb
		switch {
		case o.refused():
			return refuse(o)
		case o == oMasked:
			result = "masked"
		case o == oSkipped && result == "ok":
			result = o.word()
		}
	}
	// (2b) harmful content (rules and toxicity model), while the request waits
	if harmWait {
		o := d.harmInline(w, r, api, body, harmG, rec)
		switch {
		case o.refused():
			return refuse(o)
		case o == oSkipped && result == "ok":
			result = o.word()
		}
	}
	// (3) the checks that run after the response: a copy of what the provider will read
	if rec != nil && (in.Watching() || injWatch || piiWatch || harmWatch) && len(body) <= maxSecBody {
		rec.SecIn = append([]byte(nil), body...)
	}
	// (4) the injection model, while the request waits
	if injBlock {
		nb, o := d.injectionInline(w, r, api, body, inj, rec)
		body = nb
		if o.refused() {
			return refuse(o)
		}
		if o == oSkipped && result == "ok" {
			result = o.word()
		}
	}
	return body, true
}

// runModel runs one inline model check under the common limits: the time budget, at most MaxInflight at once (a busy sidecar is not queued behind) and
// the sidecar client's circuit breaker (inside the client). It returns how long it took.
func (d Deps) runModel(f func(budget time.Duration) error) (float64, error) {
	t0 := time.Now()
	var err error
	if d.Sidecar == nil {
		err = errNoSidecar
	} else if !d.Inline.acquire() {
		err = errInlineBusy
	} else {
		err = f(d.Inline.budget)
		d.Inline.release()
	}
	return float64(time.Since(t0).Microseconds()) / 1000, err
}

// modelUnavailable handles a check that could not be done, the same for every model guardrail: record it (never silently), then follow the guardrail's own
// setting. Fail OPEN lets the request through; fail CLOSED refuses it with a 503 and Retry-After. what names the check for the message ("prompt injection").
func (d Deps) modelUnavailable(w http.ResponseWriter, r *http.Request, rec *reqlog.Record, guardrail, what, stage string, g keystore.GuardrailPolicy, err error, ms float64, sp *trace.Active) outcome {
	closed := g.Fail == "closed"
	cause := unavailableCause(err)
	action, o, result := guard.Skipped, oSkipped, "unavailable_open"
	if closed {
		action, o, result = guard.Block, oRefusedUnavailable, "unavailable_closed"
	}
	d.Inline.record(ms, result)
	if rec != nil {
		rec.Verdicts = append(rec.Verdicts, reqlog.Verdict{Guardrail: guardrail, Source: guard.SourceModel, Label: "unavailable", Action: action, Stage: stage, Count: 1, LatencyMS: ms})
		rec.GuardrailFlags = guard.Flags(rec.Verdicts)
	}
	sp.End("error", "result", result, "cause", cause, "latency_ms", msStr(ms))
	slog.Warn("a security check could not be done", "request_id", gwctx.RequestID(r.Context()), "guardrail", guardrail, "cause", cause, "fail", g.Fail, "latency_ms", ms)
	if closed && w != nil { // w == nil: the caller writes the refusal itself (an answer is refused after the model call was made)
		w.Header().Set("Retry-After", "2")
		writeErrorCode(w, r, http.StatusServiceUnavailable, kindUnavailable, "security_check_unavailable", unavailableMessage(what))
	}
	return o
}

func unavailableMessage(what string) string {
	return "Your organization's security policy requires this request to be checked for " + what + ", and the check could not be done in time. Try again in a moment."
}

// injectionInline asks the injection model while the request waits (a guardrail in block mode). Failures follow the guardrail's fail setting.
func (d Deps) injectionInline(w http.ResponseWriter, r *http.Request, api string, body []byte, g keystore.GuardrailPolicy, rec *reqlog.Record) ([]byte, outcome) {
	sp := trace.From(r.Context()).Start("guardrails.injection", "", "mode", "block", "fail", g.Fail)
	var vs []reqlog.Verdict
	ms, err := d.runModel(func(budget time.Duration) (e error) {
		vs, e = guard.CheckInjection(guard.WithPolicySuppress(r.Context(), gwctx.Key(r.Context()).Security), d.Sidecar, api, body, g, guard.InlineLimits, budget)
		return e
	})
	switch {
	case err == nil && guard.Blocked(vs):
		d.Inline.record(ms, "blocked")
		if rec != nil {
			rec.Verdicts = append(rec.Verdicts, vs...)
			rec.GuardrailFlags = guard.Flags(rec.Verdicts)
		}
		sp.End("ok", "result", "blocked", "latency_ms", msStr(ms))
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "blocked_by_security_policy",
			"This request was blocked by your organization's security policy because it contains "+guard.Summary(vs, guard.Block)+". Rephrase it and try again.")
		return body, oBlocked
	case err == nil:
		d.Inline.record(ms, "clean")
		sp.End("ok", "result", "clean", "latency_ms", msStr(ms))
		return body, oClean
	case errors.Is(err, context.Canceled): // the caller left: nothing to decide
		d.Inline.record(ms, "caller_left")
		sp.End("error", "result", "caller_left")
		return body, oClean
	}
	return body, d.modelUnavailable(w, r, rec, guard.Injection, "prompt injection", guard.In, g, err, ms, sp)
}

// piiInline finds names and addresses with the model while the request waits, and masks them with numbered placeholders ([NAME_1], [ADDRESS_1]; the
// same text gets the same placeholder) or refuses the request. What each placeholder stands for is kept for this request only, so the answer can be put
// back together (guardOutput) unless the project also masks answers.
func (d Deps) piiInline(w http.ResponseWriter, r *http.Request, api string, body []byte, g keystore.GuardrailPolicy, rec *reqlog.Record) ([]byte, outcome) {
	sp := trace.From(r.Context()).Start("guardrails.pii_model", "", "mode", g.Mode, "stage", guard.In, "fail", g.Fail)
	var texts []string
	if _, err := guard.WalkRequest(api, body, func(s string) string { texts = append(texts, s); return s }); err != nil || len(texts) == 0 {
		sp.End("ok", "result", "nothing_to_check")
		return body, oClean
	}
	var found [][]guard.Entity
	ms, err := d.runModel(func(budget time.Duration) (e error) {
		found, _, e = d.PII.Find(r.Context(), texts, budget, guard.PIIThreshold(g))
		return e
	})
	if err != nil {
		if modelNotInstalled(err) {
			sp.End("ok", "result", "model_not_installed")
			return body, oClean
		}
		if errors.Is(err, context.Canceled) {
			sp.End("error", "result", "caller_left")
			return body, oClean
		}
		return body, d.modelUnavailable(w, r, rec, guard.PII, "personal data", guard.In, g, err, ms, sp)
	}
	vs := guard.PIIVerdicts(found, g.Mode, guard.In, ms)
	if len(vs) == 0 {
		d.Inline.record(ms, "clean")
		sp.End("ok", "result", "clean", "latency_ms", msStr(ms))
		return body, oClean
	}
	if rec != nil {
		rec.Verdicts = append(rec.Verdicts, vs...)
		rec.GuardrailFlags = guard.Flags(rec.Verdicts)
	}
	if g.Mode == keystore.ModeBlock {
		d.Inline.record(ms, "blocked")
		sp.End("ok", "result", "blocked", "latency_ms", msStr(ms))
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "blocked_by_security_policy",
			"This request was blocked by your organization's security policy because it contains "+guard.Summary(vs, guard.Block)+". Remove it and try again.")
		return body, oBlocked
	}
	ph := guard.NewPlaceholders()
	i := 0
	nb, err := guard.WalkRequest(api, body, func(s string) string {
		if i >= len(found) {
			return s
		}
		masked, _ := ph.Apply(s, found[i])
		i++
		return masked
	})
	d.Inline.record(ms, "masked")
	sp.End("ok", "result", "masked", "entities", strconv.Itoa(len(ph.Restore)), "latency_ms", msStr(ms))
	if err != nil || nb == nil {
		return body, oClean
	}
	if rec != nil {
		rec.PIIRestore = ph.Restore
	}
	return nb, oMasked
}

// harmChunks cuts texts into the chunks the toxicity model reads (the judge view's limits: at most four of 2,000 characters).
func harmChunks(kind guard.Kind, texts []string) []string {
	segs := make([]guard.Segment, 0, len(texts))
	for _, t := range texts {
		segs = append(segs, guard.Segment{Kind: kind, Text: t})
	}
	return guard.DefaultLimits.Build(segs).Texts()
}

// harmCheck runs both layers of the harm guardrail on texts while a request waits: the rules first (free), and only when they found nothing to refuse and a sidecar
// exists, the toxicity model, under the common limits. An error means the model part could not be done (the rules' findings are still returned).
func (d Deps) harmCheck(r *http.Request, texts []string, g keystore.GuardrailPolicy, kind guard.Kind, stage string) ([]reqlog.Verdict, float64, error) {
	t0 := time.Now()
	vs := guard.HarmRuleVerdicts(texts, g.Mode, stage)
	if guard.Blocked(vs) || d.Sidecar == nil {
		return vs, float64(time.Since(t0).Microseconds()) / 1000, nil
	}
	var mv []reqlog.Verdict
	_, err := d.runModel(func(budget time.Duration) (e error) {
		mv, e = guard.CheckHarmModel(guard.WithPolicySuppress(r.Context(), gwctx.Key(r.Context()).Security), d.Sidecar, harmChunks(kind, texts), g, stage, budget)
		return e
	})
	ms := float64(time.Since(t0).Microseconds()) / 1000
	if err != nil {
		if modelNotInstalled(err) { // a sidecar without the toxicity model: the rules still protect
			return vs, ms, nil
		}
		return vs, ms, err
	}
	return append(vs, mv...), ms, nil
}

// harmInline refuses a request whose newest message contains harmful content (guardrail in block mode). A model that cannot answer follows the guardrail's fail setting.
func (d Deps) harmInline(w http.ResponseWriter, r *http.Request, api string, body []byte, g keystore.GuardrailPolicy, rec *reqlog.Record) outcome {
	sp := trace.From(r.Context()).Start("guardrails.harm", "", "mode", g.Mode, "stage", guard.In, "fail", g.Fail)
	segs, err := guard.InputSegments(api, body, guard.ProfileHarmIn)
	if err != nil || len(segs) == 0 {
		sp.End("ok", "result", "nothing_to_check")
		return oClean
	}
	texts := make([]string, len(segs))
	for i, sg := range segs {
		texts[i] = sg.Text
	}
	vs, ms, err := d.harmCheck(r, texts, g, guard.KindUser, guard.In)
	if rec != nil && len(vs) > 0 {
		rec.Verdicts = append(rec.Verdicts, vs...)
		rec.GuardrailFlags = guard.Flags(rec.Verdicts)
	}
	switch {
	case guard.Blocked(vs):
		d.Inline.record(ms, "blocked")
		sp.End("ok", "result", "blocked", "latency_ms", msStr(ms))
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "blocked_by_security_policy",
			"This request was blocked by your organization's security policy because it contains "+guard.Summary(vs, guard.Block)+". Rephrase it and try again.")
		return oBlocked
	case err == nil:
		d.Inline.record(ms, "clean")
		sp.End("ok", "result", "clean", "latency_ms", msStr(ms))
		return oClean
	case errors.Is(err, context.Canceled):
		sp.End("error", "result", "caller_left")
		return oClean
	}
	return d.modelUnavailable(w, r, rec, guard.Harm, "harmful content", guard.In, g, err, ms, sp)
}

// modelNotInstalled: the sidecar is there but has no model for this detector (a deployment that fetched only the injection model). The rule layer still
// protects, so this is not an outage; it is logged once.
var modelNotInstalledOnce sync.Once

func modelNotInstalled(err error) bool {
	var re *sidecar.RequestError
	if errors.As(err, &re) && re.Code == "detector_unavailable" {
		modelNotInstalledOnce.Do(func() {
			slog.Warn("the security sidecar has no personal-data model: only the rules protect against personal data (python3 guard/fetch_model.py pii)")
		})
		return true
	}
	return false
}

var (
	errNoSidecar  = errors.New("no security sidecar is configured")
	errInlineBusy = errors.New("too many inline security checks at once")
)

// unavailableCause names why a check could not be done, for the trace and the log (never the text).
func unavailableCause(err error) string {
	switch {
	case errors.Is(err, errNoSidecar):
		return "no_sidecar"
	case errors.Is(err, errInlineBusy):
		return "busy"
	case errors.Is(err, sidecar.ErrCircuitOpen):
		return "circuit_open"
	case errors.Is(err, sidecar.ErrTimeout), errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, sidecar.ErrBadResponse):
		return "bad_response"
	case errors.Is(err, sidecar.ErrRequest):
		return "refused_by_sidecar"
	}
	return "unavailable"
}

// InlineGuard holds the limits and the numbers of the checks that make a request wait (Phase 4, G8). One per gateway.
type InlineGuard struct {
	budget time.Duration
	sem    chan struct{}
	mu     sync.Mutex
	lat    [512]float64
	n      int
	counts map[string]int64
}

// NewInlineGuard: budget is the time one model check may take (default 400 ms); maxInflight how many may run at once (default 8).
func NewInlineGuard(budget time.Duration, maxInflight int) *InlineGuard {
	if budget <= 0 {
		budget = 400 * time.Millisecond
	}
	if maxInflight <= 0 {
		maxInflight = 8
	}
	return &InlineGuard{budget: budget, sem: make(chan struct{}, maxInflight), counts: map[string]int64{}}
}

func (g *InlineGuard) acquire() bool {
	select {
	case g.sem <- struct{}{}:
		return true
	default:
		return false
	}
}
func (g *InlineGuard) release() { <-g.sem }

func (g *InlineGuard) record(ms float64, result string) {
	g.mu.Lock()
	g.lat[g.n%len(g.lat)] = ms
	g.n++
	g.counts[result]++
	g.mu.Unlock()
}

// InlineStats is the added-latency report: what the checks that made requests wait cost, and how they ended.
type InlineStats struct {
	Checks int64            // checks that ended, with how: clean, blocked, unavailable_open, unavailable_closed, caller_left
	Counts map[string]int64 // by result
	P50MS  float64          // of the last 512 checks
	P95MS  float64
}

// Stats returns the report.
func (g *InlineGuard) Stats() InlineStats {
	g.mu.Lock()
	n := min(g.n, len(g.lat))
	s := append([]float64(nil), g.lat[:n]...)
	counts := make(map[string]int64, len(g.counts))
	var total int64
	for k, v := range g.counts {
		counts[k] = v
		total += v
	}
	g.mu.Unlock()
	sort.Float64s(s)
	pct := func(q float64) float64 {
		if len(s) == 0 {
			return 0
		}
		return s[min(len(s)-1, int(q*float64(len(s))))]
	}
	return InlineStats{Checks: total, Counts: counts, P50MS: pct(0.5), P95MS: pct(0.95)}
}

// secRefusal is what the caller is told when an answer is withheld: a 400 when a guardrail refused it, a 503 when a check required by a fail-closed guardrail could
// not be done. The model call was made and is billed either way.
type secRefusal struct {
	status     int
	kind       errKind
	code, msg  string
	retryAfter bool
}

// guardOutput checks a non-streamed answer in the caller's format. It returns the body to send and, when the answer must be withheld, why (the body is then not
// to be sent or cached). Steps: (0) put the originals back where the answer uses a placeholder of this request's prompt, unless the project also masks answers;
// (1) the rules; (2) the personal-data model (names and addresses), inline in mask or block mode; or a copy for the background checks (flag mode).
func (d Deps) guardOutput(r *http.Request, key *keystore.KeyInfo, api string, body []byte) ([]byte, *secRefusal) {
	return d.guardOutputMode(r, key, api, body, false)
}

// cacheAPI maps the name the caches use ("chat", "messages", "responses") to the name respondOK and guardOutput use.
func cacheAPI(api string) string {
	switch api {
	case "chat":
		return "openai"
	case "messages":
		return "anthropic"
	}
	return api
}

// guardCached re-checks an answer that came out of a cache (M3): the policy may have changed since it was stored, or it may have been stored while a guardrail was off.
// Only the rules run (secrets, personal data patterns, tool and link checks, topic rules): no model is called, so a hit stays as fast as it was. It returns the answer to
// deliver (masked or replaced when a rule says so) and, when the answer must not be delivered, the refusal: the caller then treats the cache entry as a miss and asks the
// model again, which is itself checked in full and only stored if it passes. Findings are recorded on the request like any other.
func (d Deps) guardCached(r *http.Request, api string, body []byte) ([]byte, *secRefusal) {
	return d.guardOutputMode(r, gwctx.Key(r.Context()), cacheAPI(api), body, true)
}

// guardOutputMode is guardOutput; rulesOnly (a cached answer) skips every check that needs a model.
func (d Deps) guardOutputMode(r *http.Request, key *keystore.KeyInfo, api string, body []byte, rulesOnly bool) ([]byte, *secRefusal) {
	tr := trace.From(r.Context())
	rec := recOf(r)
	gapi := guardAPI(api)
	var modes guard.Modes
	piiG, piiOn := keystore.GuardrailPolicy{}, false
	if key != nil && key.Security != nil {
		modes = guard.ModesFor(key.Security, guard.Out)
		piiG, piiOn = guard.PIIPolicy(key.Security, guard.Out)
	}
	piiModel := piiOn && d.PII != nil && gapi != "" && !rulesOnly
	piiWait := piiModel && piiG.Mode != keystore.ModeFlag
	piiWatch := piiModel && piiG.Mode == keystore.ModeFlag
	harmG, harmOn := keystore.GuardrailPolicy{}, false
	if key != nil && key.Security != nil {
		harmG, harmOn = guard.HarmPolicy(key.Security, guard.Out)
	}
	harmOn = harmOn && gapi != "" && !rulesOnly
	harmWait := harmOn && harmG.Mode == keystore.ModeBlock
	harmWatch := harmOn && !harmWait
	// (0) the round trip: the prompt was masked with numbered placeholders; this caller sent the originals, so they get them back, unless answers are masked too
	if rec != nil && len(rec.PIIRestore) > 0 && gapi != "" && !piiWait {
		if nb, err := guard.WalkAnswer(gapi, body, func(s string) string { return guard.RestoreText(s, rec.PIIRestore) }); err == nil && nb != nil {
			body = nb
		}
	}
	var agentM guard.Modes
	if key != nil && key.Security != nil {
		agentM = guard.AgentModes(key.Security)
	}
	outRules := guard.TopicRulesFor(key.Security, guard.Out)
	outSchema := api == "openai" && schemaFor(key) != nil
	if (len(modes) == 0 && !harmOn && len(agentM) == 0 && len(outRules) == 0 && !outSchema) || gapi == "" {
		tr.Event("guardrails.output", "ok", "policy", "none")
		return body, nil
	}
	if rec != nil {
		rec.SecPolicy = key.Security
	}
	result := "ok"
	defer func() {
		flags := ""
		if rec != nil {
			flags = rec.GuardrailFlags
		}
		tr.Event("guardrails.output", result, "findings", flags)
	}()
	// (0a) the project's output JSON schema (G13b): the answer was asked for again once if it did not match; what is still wrong is refused, never delivered or cached
	if outSchema {
		if problem, checked := schemaProblem(schemaFor(key), body); checked && problem != "" {
			if rec != nil {
				rec.Verdicts = append(rec.Verdicts, reqlog.Verdict{Guardrail: guard.OutputSchema, Source: guard.SourceRules, Label: "invalid", Action: guard.Block, Stage: guard.Out, Count: 1, Score: 1})
				rec.GuardrailFlags = guard.Flags(rec.Verdicts)
			}
			result = "blocked"
			return body, &secRefusal{status: http.StatusBadGateway, kind: kindUpstream, code: codeInvalidSchema,
				msg: "The model's answer did not match the JSON format your project requires, even after one retry (" + problem + "). Nothing was delivered; both calls are billed."}
		}
	}
	// (0b) agent and tool abuse: rules only, so they run here whatever the mode (a flag is a verdict on the record, no waiting involved)
	if len(agentM) > 0 {
		var ac guard.AgentContext
		if rec != nil {
			ac = guard.AgentContext{System: rec.AgentSystem, Hosts: rec.AgentHosts}.WithTools(key.Security)
		}
		vs, nb := guard.CheckAgent(gapi, false, body, ac, agentM)
		if rec != nil && len(vs) > 0 {
			rec.Verdicts = append(rec.Verdicts, vs...)
			rec.GuardrailFlags = guard.Flags(rec.Verdicts)
		}
		if guard.Blocked(vs) {
			result = "blocked"
			return body, &secRefusal{status: http.StatusBadRequest, kind: kindBadRequest, code: "blocked_by_security_policy",
				msg: "The answer was withheld by your organization's security policy because it contains " + guard.Summary(vs, guard.Block) + "."}
		}
		if nb != nil {
			body, result = nb, "masked"
		}
	}
	// (0c) the owner's topic and keyword rules on the answer: a refusal, or the answer replaced by the rule's sentence
	if len(outRules) > 0 {
		if text := guard.AnswerText(gapi, false, body); text != "" {
			vs := guard.TopicVerdicts(outRules, guard.Out, []string{text})
			if rec != nil && len(vs) > 0 {
				rec.Verdicts = append(rec.Verdicts, vs...)
				rec.GuardrailFlags = guard.Flags(rec.Verdicts)
			}
			if guard.Blocked(vs) {
				result = "blocked"
				return body, &secRefusal{status: http.StatusBadRequest, kind: kindBadRequest, code: "blocked_by_security_policy",
					msg: "The answer was withheld by your organization's security policy because it contains " + guard.Summary(vs, guard.Block) + "."}
			}
			if reply := guard.ReplyFor(outRules, vs); reply != "" {
				if nb := guard.ReplaceAnswer(gapi, body, reply); nb != nil {
					body, result = nb, "replaced"
				}
			}
		}
	}
	if !modes.Inline() && !piiWait && !harmWait { // nothing works inside the request: copy the bytes for the background checks
		if rec != nil && (modes.Watching() || piiWatch || harmWatch) && len(body) <= maxSecBody {
			rec.SecOut = append([]byte(nil), body...)
		}
		if result == "ok" {
			result = "background"
		}
		return body, nil
	}
	// (1) the rules
	if modes.Inline() {
		t0 := time.Now()
		run := guard.NewRun(modes, guard.Out)
		nb, err := guard.WalkAnswer(gapi, body, run.Text)
		ms := float64(time.Since(t0).Microseconds()) / 1000
		if err != nil {
			slog.Debug("guardrails could not read the answer", "request_id", gwctx.RequestID(r.Context()), "err", err)
			result = "unreadable"
			return body, nil
		}
		vs := run.Verdicts(ms)
		if rec != nil && len(vs) > 0 {
			rec.Verdicts = append(rec.Verdicts, vs...)
			rec.GuardrailFlags = guard.Flags(rec.Verdicts)
		}
		if guard.Blocked(vs) {
			result = "blocked"
			return body, &secRefusal{status: http.StatusBadRequest, kind: kindBadRequest, code: "blocked_by_security_policy",
				msg: "The answer was withheld by your organization's security policy because it contains " + guard.Summary(vs, guard.Block) + "."}
		}
		if nb != nil {
			body, result = nb, "masked"
		}
	}
	// (2) names and addresses, by the model
	if piiWait {
		var texts []string
		if _, err := guard.WalkAnswer(gapi, body, func(s string) string { texts = append(texts, s); return s }); err == nil && len(texts) > 0 {
			sp := tr.Start("guardrails.pii_model", "", "mode", piiG.Mode, "stage", guard.Out, "fail", piiG.Fail)
			var found [][]guard.Entity
			ms, err := d.runModel(func(budget time.Duration) (e error) {
				found, _, e = d.PII.Find(r.Context(), texts, budget, guard.PIIThreshold(piiG))
				return e
			})
			switch {
			case err != nil && modelNotInstalled(err):
				sp.End("ok", "result", "model_not_installed")
			case err != nil && errors.Is(err, context.Canceled):
				sp.End("error", "result", "caller_left")
			case err != nil:
				o := d.modelUnavailable(nil, r, rec, guard.PII, "personal data", guard.Out, piiG, err, ms, sp)
				if o == oRefusedUnavailable {
					result = o.word()
					return body, &secRefusal{status: http.StatusServiceUnavailable, kind: kindUnavailable, code: "security_check_unavailable", msg: unavailableMessage("personal data in the answer"), retryAfter: true}
				}
				if result == "ok" {
					result = o.word()
				}
			default:
				vs := guard.PIIVerdicts(found, piiG.Mode, guard.Out, ms)
				if len(vs) == 0 {
					d.Inline.record(ms, "clean")
					sp.End("ok", "result", "clean", "latency_ms", msStr(ms))
					break
				}
				if rec != nil {
					rec.Verdicts = append(rec.Verdicts, vs...)
					rec.GuardrailFlags = guard.Flags(rec.Verdicts)
				}
				if piiG.Mode == keystore.ModeBlock {
					d.Inline.record(ms, "blocked")
					sp.End("ok", "result", "blocked", "latency_ms", msStr(ms))
					result = "blocked"
					return body, &secRefusal{status: http.StatusBadRequest, kind: kindBadRequest, code: "blocked_by_security_policy",
						msg: "The answer was withheld by your organization's security policy because it contains " + guard.Summary(vs, guard.Block) + "."}
				}
				ph := guard.NewPlaceholders()
				i := 0
				nb, werr := guard.WalkAnswer(gapi, body, func(s string) string {
					if i >= len(found) {
						return s
					}
					masked, _ := ph.Apply(s, found[i])
					i++
					return masked
				})
				d.Inline.record(ms, "masked")
				sp.End("ok", "result", "masked", "entities", strconv.Itoa(len(ph.Restore)), "latency_ms", msStr(ms))
				if werr == nil && nb != nil {
					body, result = nb, "masked"
				}
			}
		}
	}
	// (3) harmful content in the answer, by the rules and the toxicity model
	if harmWait {
		var texts []string
		if _, err := guard.WalkAnswer(gapi, body, func(s string) string { texts = append(texts, s); return s }); err == nil && len(texts) > 0 {
			sp := tr.Start("guardrails.harm", "", "mode", harmG.Mode, "stage", guard.Out, "fail", harmG.Fail)
			vs, ms, err := d.harmCheck(r, texts, harmG, guard.KindAnswer, guard.Out)
			if rec != nil && len(vs) > 0 {
				rec.Verdicts = append(rec.Verdicts, vs...)
				rec.GuardrailFlags = guard.Flags(rec.Verdicts)
			}
			switch {
			case guard.Blocked(vs):
				d.Inline.record(ms, "blocked")
				sp.End("ok", "result", "blocked", "latency_ms", msStr(ms))
				result = "blocked"
				return body, &secRefusal{status: http.StatusBadRequest, kind: kindBadRequest, code: "blocked_by_security_policy",
					msg: "The answer was withheld by your organization's security policy because it contains " + guard.Summary(vs, guard.Block) + "."}
			case err == nil:
				d.Inline.record(ms, "clean")
				sp.End("ok", "result", "clean", "latency_ms", msStr(ms))
			case errors.Is(err, context.Canceled):
				sp.End("error", "result", "caller_left")
			default:
				o := d.modelUnavailable(nil, r, rec, guard.Harm, "harmful content", guard.Out, harmG, err, ms, sp)
				if o == oRefusedUnavailable {
					result = o.word()
					return body, &secRefusal{status: http.StatusServiceUnavailable, kind: kindUnavailable, code: "security_check_unavailable", msg: unavailableMessage("harmful content in the answer"), retryAfter: true}
				}
				if result == "ok" {
					result = o.word()
				}
			}
		}
	}
	return body, nil
}

// secStreamWanted: does this key's policy want the answer of a stream checked (in the background, after it ends)?
func secStreamWanted(key *keystore.KeyInfo) bool {
	if key == nil || key.Security == nil {
		return false
	}
	_, harm := guard.HarmPolicy(key.Security, guard.Out)
	return len(guard.ModesFor(key.Security, guard.Out)) > 0 || harm || len(guard.AgentModes(key.Security)) > 0 || len(guard.TopicRulesFor(key.Security, guard.Out)) > 0
}

// recSecStream keeps the captured stream for the background check. Nothing is kept when the capture overflowed.
func recSecStream(r *http.Request, key *keystore.KeyInfo, cap *trainBuf) {
	if !secStreamWanted(key) {
		trace.From(r.Context()).Event("guardrails.output", "ok", "policy", "none")
		return
	}
	if cap == nil || cap.over || len(cap.buf) == 0 {
		trace.From(r.Context()).Event("guardrails.output", "ok", "mode", "flag", "where", "background", "skipped", "answer too long or empty")
		return
	}
	if rec := recOf(r); rec != nil {
		rec.SecOut = cap.buf
		rec.SecStream = true
		rec.SecPolicy = key.Security
	}
	trace.From(r.Context()).Event("guardrails.output", "ok", "mode", "flag", "where", "background", "stream", "true")
}

// SecurityPublisher receives security events; *guard.Publisher satisfies it. Put must never block.
type SecurityPublisher interface {
	Put(guard.Event) bool
}

// securitySink sits in front of the real log sinks, like trainingSink. It ALWAYS forwards the record at once (without the copied bodies),
// publishes the findings the request path already has, and hands the copied bodies to a few background workers that check them against the
// policy. If the workers are busy the check is dropped, never the log record and never a request.
type securitySink struct {
	next    []reqlog.Sink
	pub     SecurityPublisher
	model   guard.Classifier  // the sidecar for the model guardrails (nil = they are not checked)
	pii     *guard.PIIFinder  // names and addresses by the model (nil = no sidecar)
	judge   *guard.JudgeQueue // grey-zone second opinions (G18; nil = the queue is not configured)
	q       chan reqlog.Record
	log     *slog.Logger
	Dropped atomic.Int64 // background checks dropped because the queue was full
	Checked atomic.Int64
	Events  atomic.Int64
	Unavail atomic.Int64 // model checks that could not be done (the sidecar was slow, down or refused)
	Greys   atomic.Int64 // grey cases handed to the second-opinion queue
}

func newSecuritySink(pub SecurityPublisher, model guard.Classifier, pii *guard.PIIFinder, judge *guard.JudgeQueue, next []reqlog.Sink, workers, queue int, log *slog.Logger) *securitySink {
	if workers <= 0 {
		workers = 2
	}
	if queue <= 0 {
		queue = 512
	}
	s := &securitySink{next: next, pub: pub, model: model, pii: pii, judge: judge, q: make(chan reqlog.Record, queue), log: log}
	for i := 0; i < workers; i++ {
		go s.work()
	}
	return s
}

func (s *securitySink) Emit(rec reqlog.Record) {
	background := len(rec.SecIn) > 0 || len(rec.SecOut) > 0
	var job reqlog.Record
	if background {
		job = rec // the queued copy keeps the bodies
	}
	inline := rec.Verdicts
	rec.SecIn, rec.SecOut, rec.SecPolicy, rec.Verdicts = nil, nil, nil, nil
	rec.AgentSystem, rec.AgentHosts = "", nil
	for _, n := range s.next {
		n.Emit(rec)
	}
	if len(inline) > 0 {
		s.publish(rec, inline)
	}
	if !background {
		return
	}
	select {
	case s.q <- job:
	default:
		if n := s.Dropped.Add(1); n == 1 || n%1000 == 0 {
			s.log.Warn("security check queue full, dropping checks", "dropped_total", n)
		}
	}
}

func (s *securitySink) publish(rec reqlog.Record, vs []reqlog.Verdict) {
	for _, e := range guard.EventsOf(rec, vs) {
		if s.pub != nil && s.pub.Put(e) {
			s.Events.Add(1)
		}
	}
}

func (s *securitySink) work() {
	for rec := range s.q {
		s.one(rec)
	}
}

func (s *securitySink) one(rec reqlog.Record) {
	defer func() {
		if p := recover(); p != nil { // a bug here must never take the gateway down
			s.log.Error("security check panicked", "panic", p)
		}
	}()
	var vs []reqlog.Verdict
	if len(rec.SecIn) > 0 {
		if g, ok := guard.InjectionPolicy(rec.SecPolicy); ok && g.Mode != keystore.ModeBlock && s.model == nil { // no sidecar: the watch could not run, and that must be visible
			vs = append(vs, unavailableVerdict(guard.Injection, guard.In))
		}
		if g, ok := guard.InjectionPolicy(rec.SecPolicy); ok && g.Mode != keystore.ModeBlock && s.model != nil { // block mode was checked while the request waited
			ctx, cancel := context.WithTimeout(guard.WithPolicySuppress(context.Background(), rec.SecPolicy), 10*time.Second)
			found, grey, err := guard.CheckInjectionGrey(ctx, s.model, rec.API, rec.SecIn, g, guard.DefaultLimits, 8*time.Second) // background: it holds nothing up, so the full view and seconds of time
			cancel()
			s.enqueueGrey(rec, grey)
			if err != nil {
				if n := s.Unavail.Add(1); n == 1 || n%100 == 0 {
					s.log.Warn("injection check could not be done (is the security sidecar up?)", "err", err, "unavailable_total", n)
				}
				vs = append(vs, unavailableVerdict(guard.Injection, guard.In))
			}
			vs = append(vs, found...)
		}
		if g, ok := guard.PIIPolicy(rec.SecPolicy, guard.In); ok && g.Mode == keystore.ModeFlag && s.pii != nil { // mask and block were done while the request waited
			vs = append(vs, s.piiModelVerdicts(rec, g, guard.In, func() []string {
				segs, err := guard.InputSegments(rec.API, rec.SecIn, guard.ProfilePIIIn)
				if err != nil {
					return nil
				}
				texts := make([]string, len(segs))
				for i, sg := range segs {
					texts[i] = sg.Text
				}
				return texts
			})...)
		}
		if g, ok := guard.HarmPolicy(rec.SecPolicy, guard.In); ok && g.Mode != keystore.ModeBlock { // block was checked while the request waited
			vs = append(vs, s.harmVerdicts(rec, g, guard.In, guard.KindUser, func() []string {
				segs, err := guard.InputSegments(rec.API, rec.SecIn, guard.ProfileHarmIn)
				if err != nil {
					return nil
				}
				texts := make([]string, len(segs))
				for i, sg := range segs {
					texts[i] = sg.Text
				}
				return texts
			})...)
		}
		if m := guard.ModesFor(rec.SecPolicy, guard.In); len(m) > 0 {
			t0 := time.Now()
			run := guard.NewRun(m, guard.In)
			run.Text(guard.RequestText(rec.API, rec.SecIn))
			vs = append(vs, guard.Cap(run.Verdicts(float64(time.Since(t0).Microseconds())/1000), guard.Flag)...)
		}
	}
	if len(rec.SecOut) > 0 {
		if g, ok := guard.PIIPolicy(rec.SecPolicy, guard.Out); ok && s.pii != nil { // a stream can only be watched, whatever the mode: the text is already out
			vs = append(vs, s.piiModelVerdicts(rec, g, guard.Out, func() []string { return []string{guard.AnswerText(rec.API, rec.SecStream, rec.SecOut)} })...)
		}
		if g, ok := guard.HarmPolicy(rec.SecPolicy, guard.Out); ok { // a stream can only be watched, whatever the mode
			vs = append(vs, s.harmVerdicts(rec, g, guard.Out, guard.KindAnswer, func() []string { return []string{guard.AnswerText(rec.API, rec.SecStream, rec.SecOut)} })...)
		}
		if rec.SecStream { // a non-stream answer was checked for these while the request waited (they are rules); a stream can only be watched
			vs = append(vs, guard.Cap(guard.TopicVerdicts(guard.TopicRulesFor(rec.SecPolicy, guard.Out), guard.Out, []string{guard.AnswerText(rec.API, true, rec.SecOut)}), guard.Flag)...)
			av, _ := guard.CheckAgent(rec.API, true, rec.SecOut, guard.AgentContext{System: rec.AgentSystem, Hosts: rec.AgentHosts}.WithTools(rec.SecPolicy), guard.AgentModes(rec.SecPolicy))
			vs = append(vs, guard.Cap(av, guard.Flag)...)
		}
		if m := guard.ModesFor(rec.SecPolicy, guard.Out); len(m) > 0 {
			t0 := time.Now()
			run := guard.NewRun(m, guard.Out)
			run.Text(guard.AnswerText(rec.API, rec.SecStream, rec.SecOut))
			vs = append(vs, guard.Cap(run.Verdicts(float64(time.Since(t0).Microseconds())/1000), guard.Flag)...)
		}
	}
	s.Checked.Add(1)
	if len(vs) > 0 {
		s.publish(rec, vs)
	}
}

// harmVerdicts runs both layers of the harm guardrail in the background and returns watch verdicts. The model part failing is counted and logged, never a refusal.
func (s *securitySink) harmVerdicts(rec reqlog.Record, g keystore.GuardrailPolicy, stage string, kind guard.Kind, texts func() []string) []reqlog.Verdict {
	ts := texts()
	if len(ts) == 0 {
		return nil
	}
	vs := guard.HarmRuleVerdicts(ts, guard.Flag, stage)
	if s.model == nil {
		vs = append(vs, unavailableVerdict(guard.Harm, stage)) // the rules ran, the toxicity model could not: say so
	}
	if s.model != nil {
		g.Mode = keystore.ModeFlag
		ctx, cancel := context.WithTimeout(guard.WithPolicySuppress(context.Background(), rec.SecPolicy), 12*time.Second)
		mv, grey, err := guard.CheckHarmModelGrey(ctx, s.model, harmChunks(kind, ts), g, stage, 10*time.Second)
		cancel()
		s.enqueueGrey(rec, grey)
		if err != nil {
			if !modelNotInstalled(err) {
				if n := s.Unavail.Add(1); n == 1 || n%100 == 0 {
					s.log.Warn("harmful-content check could not be done (is the security sidecar up?)", "err", err, "unavailable_total", n)
				}
			}
			vs = append(vs, unavailableVerdict(guard.Harm, stage))
		} else {
			vs = append(vs, mv...)
		}
	}
	return vs
}

// piiModelVerdicts asks the sidecar for names and addresses in the texts and returns the findings as watch verdicts. A failure is counted and logged,
// never turned into a refusal: this runs after the response.
func (s *securitySink) piiModelVerdicts(rec reqlog.Record, g keystore.GuardrailPolicy, stage string, texts func() []string) []reqlog.Verdict {
	ts := texts()
	if len(ts) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	found, took, err := s.pii.Find(ctx, ts, 10*time.Second, guard.PIIThreshold(g))
	if err != nil {
		if !modelNotInstalled(err) {
			if n := s.Unavail.Add(1); n == 1 || n%100 == 0 {
				s.log.Warn("personal-data check could not be done (is the security sidecar up?)", "err", err, "unavailable_total", n)
			}
		}
		return []reqlog.Verdict{unavailableVerdict(guard.PII, stage)}
	}
	return guard.PIIVerdicts(found, guard.Flag, stage, float64(took.Microseconds())/1000)
}

// noInputGuardrails emits the trace event for a request kind that has no security guardrails (embeddings).
func noInputGuardrails(r *http.Request) {
	trace.From(r.Context()).Event("guardrails.input", "ok", "policy", "none")
}

// maxGreyPerRequest is how many borderline chunks of one request go to the second opinion (the worst-scoring first): the budget is the organization's money.
const maxGreyPerRequest = 2

// enqueueGrey hands borderline chunks of a request to the second-opinion queue (G18), when the organization switched it on (the policy says so) and the queue
// exists. It runs in the background worker, never in the request, and a failure is only counted: a second opinion is a bonus, never a reason to fail anything.
func (s *securitySink) enqueueGrey(rec reqlog.Record, cases []guard.GreyCase) {
	if s.judge == nil || len(cases) == 0 || rec.SecPolicy == nil || !rec.SecPolicy.Judge || rec.ProjectID == "" {
		return
	}
	// Only a customer's own app traffic gets a second opinion. The judge's OWN requests go through this gateway as the organization's system key and contain the very
	// text under review, so the guardrail flags them too: without this rule every second opinion would queue another one, forever (found by the end-to-end test:
	// thousands of calls). The source comes from the key's purpose, so a caller cannot forge it with a header.
	if rec.Source != "" && rec.Source != "app" {
		return
	}
	sort.Slice(cases, func(i, j int) bool { return cases[i].Score > cases[j].Score })
	if len(cases) > maxGreyPerRequest {
		cases = cases[:maxGreyPerRequest]
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	for _, c := range cases {
		err := s.judge.Put(ctx, guard.JudgeJob{RequestID: rec.RequestID, OrgID: rec.OrgID, ProjectID: rec.ProjectID, KeyID: rec.KeyID, API: rec.API, Model: rec.Model,
			Guardrail: c.Guardrail, Label: c.Label, Stage: c.Stage, Score: c.Score, Text: c.Text})
		if err != nil {
			if n := s.Unavail.Add(1); n == 1 || n%100 == 0 {
				s.log.Warn("second-opinion queue unavailable", "err", err, "unavailable_total", n)
			}
			return
		}
		s.Greys.Add(1)
	}
}

// unavailableVerdict records that a MODEL check could not run in the background (no sidecar, a failed or slow call): the finding is "unavailable", the action
// "skipped". It is what makes a silent loss of protection visible: the coverage number and the "security checks not running" alert count these. It never
// refuses anything (the request is long finished).
func unavailableVerdict(guardrail, stage string) reqlog.Verdict {
	return reqlog.Verdict{Guardrail: guardrail, Source: guard.SourceModel, Label: "unavailable", Action: guard.Skipped, Stage: stage, Count: 1}
}
