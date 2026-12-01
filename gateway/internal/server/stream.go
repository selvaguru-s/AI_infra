package server

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/selva/ai-gateway/gateway/internal/trace"
	"io"
	"net/http"
	"strconv"
	"sync/atomic"
	"time"

	ant "github.com/selva/ai-gateway/gateway/internal/anthropic"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/guard"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/responses"
)

// sseWriter writes Server-Sent Events and flushes after every event so tokens appear immediately.
type sseWriter struct {
	w   http.ResponseWriter
	rc  *http.ResponseController
	cap *trainBuf // training-data collection (F3): a copy of the bytes the client received; nil unless the project collects
	// hold (G12): when set, events wait here and reach the client only after the text so far has passed the project's block-mode checks
	hold *streamHold
}

// event writes `[event: name\n]data: payload\n\n` and flushes.
func (s *sseWriter) event(name string, data []byte) error {
	return s.eventBytes(name, data, false)
}

// eventBytes builds the event and either writes it or, while a hold-back is active, queues it. direct = write now whatever the hold says (the final error event).
func (s *sseWriter) eventBytes(name string, data []byte, direct bool) error {
	buf := make([]byte, 0, len(data)+len(name)+16)
	if name != "" {
		buf = append(buf, "event: "...)
		buf = append(buf, name...)
		buf = append(buf, '\n')
	}
	buf = append(buf, "data: "...)
	buf = append(buf, data...)
	buf = append(buf, '\n', '\n')
	if s.hold != nil && !direct {
		return s.hold.add(s, buf)
	}
	return s.write(buf)
}

// write sends bytes to the client and into the capture. Held events come through here once they are released.
func (s *sseWriter) write(buf []byte) error {
	if _, err := s.w.Write(buf); err != nil {
		return err
	}
	if s.cap != nil {
		s.cap.add(buf)
	}
	return s.rc.Flush()
}

// streamFront is the client-facing half of a stream: it decides how upstream chunks are written
// in the caller's API format. The generic loop (runStream) is shared by every combination of
// caller format and provider.
type streamFront interface {
	api() string
	// chunk writes one upstream chunk; false means the caller is gone.
	chunk(sse *sseWriter, c *providers.StreamChunk) bool
	// end is called once on a normal finish; usage is the last usage the provider reported (may be nil).
	end(sse *sseWriter, usage *chat.Usage)
	// fail is called when the upstream breaks after the first byte went out.
	fail(sse *sseWriter, pe *providers.Error)
}

// openAIFront: OpenAI chunks pass through as `data:` lines and the stream ends with [DONE].
type openAIFront struct{ wantUsage bool }

func (openAIFront) api() string { return "openai" }
func (f openAIFront) chunk(sse *sseWriter, c *providers.StreamChunk) bool {
	if c.UsageOnly && !f.wantUsage {
		return true // we asked upstream for usage (to bill); the caller did not
	}
	return sse.event("", c.Data) == nil
}
func (openAIFront) end(sse *sseWriter, _ *chat.Usage) { _ = sse.event("", []byte("[DONE]")) }
func (openAIFront) fail(sse *sseWriter, pe *providers.Error) {
	code, msg := streamErrorText(pe)
	b, _ := json.Marshal(map[string]any{"error": map[string]any{"message": msg, "type": "server_error", "param": nil, "code": code}})
	_ = sse.event("", b)
}

// anthropicTranslatedFront: OpenAI chunks from any provider become Anthropic events.
type anthropicTranslatedFront struct{ tr *ant.ChunksToEvents }

func (anthropicTranslatedFront) api() string { return "anthropic" }
func (f anthropicTranslatedFront) chunk(sse *sseWriter, c *providers.StreamChunk) bool {
	for _, e := range f.tr.Feed(c.Data) {
		if sse.event(e.Name, e.Data) != nil {
			return false
		}
	}
	return true
}
func (f anthropicTranslatedFront) end(sse *sseWriter, usage *chat.Usage) {
	for _, e := range f.tr.Finish(usage) {
		if sse.event(e.Name, e.Data) != nil {
			return
		}
	}
}
func (anthropicTranslatedFront) fail(sse *sseWriter, pe *providers.Error) {
	writeAnthropicStreamError(sse, pe)
}

// responsesNativeFront: OpenAI Responses events pass through untouched (event name + data).
type responsesNativeFront struct {
	req   *responses.Request
	model string
	n     *int // events forwarded so far: continues the upstream's sequence_number on failure
}

func (responsesNativeFront) api() string { return "responses" }
func (f responsesNativeFront) chunk(sse *sseWriter, c *providers.StreamChunk) bool {
	*f.n++
	return sse.event(c.Event, c.Data) == nil
}
func (responsesNativeFront) end(*sseWriter, *chat.Usage) {}
func (f responsesNativeFront) fail(sse *sseWriter, pe *providers.Error) {
	code, msg := streamErrorText(pe)
	for _, e := range responses.StreamFailure(f.req, f.model, code, msg, *f.n) {
		if sse.event(e.Name, e.Data) != nil {
			return
		}
	}
}

// responsesTranslatedFront: OpenAI chunks from any provider become Responses events.
type responsesTranslatedFront struct{ tr *responses.ChunksToEvents }

func (responsesTranslatedFront) api() string { return "responses" }
func (f responsesTranslatedFront) chunk(sse *sseWriter, c *providers.StreamChunk) bool {
	for _, e := range f.tr.Feed(c.Data) {
		if sse.event(e.Name, e.Data) != nil {
			return false
		}
	}
	return true
}
func (f responsesTranslatedFront) end(sse *sseWriter, usage *chat.Usage) {
	for _, e := range f.tr.Finish(usage) {
		if sse.event(e.Name, e.Data) != nil {
			return
		}
	}
}
func (f responsesTranslatedFront) fail(sse *sseWriter, pe *providers.Error) {
	code, msg := streamErrorText(pe)
	for _, e := range f.tr.Failure(code, msg) {
		if sse.event(e.Name, e.Data) != nil {
			return
		}
	}
}

func writeAnthropicStreamError(sse *sseWriter, pe *providers.Error) {
	typ, msg := "api_error", ""
	_, msg = streamErrorText(pe)
	switch pe.Kind {
	case providers.KindRateLimit:
		typ = "rate_limit_error"
	case providers.KindServer, providers.KindNetwork, providers.KindTimeout:
		typ = "api_error"
		if pe.Code == "overloaded_error" {
			typ = "overloaded_error"
		}
	}
	b, _ := json.Marshal(map[string]any{"type": "error", "error": map[string]any{"type": typ, "message": msg}})
	_ = sse.event("error", b)
}

// streamErrorText is OUR wording for in-stream errors: provider messages are never forwarded.
func streamErrorText(pe *providers.Error) (code, msg string) {
	if pe.Code == holdCutCode { // the gateway's own security cut (G12): the message is ours and says what happened
		return pe.Code, pe.Message
	}
	switch pe.Kind {
	case providers.KindTimeout:
		return "upstream_timeout", "The upstream provider stopped responding while streaming."
	case providers.KindRateLimit:
		return "rate_limit_exceeded", "The upstream provider is rate limiting requests."
	}
	return "upstream_error", "The upstream provider failed while streaming the response."
}

// streamPlan is everything runStream needs. open starts ONE attempt on a route and also returns the
// client-facing front that matches that route (native vs translated); fronts are created per attempt.
type streamPlan struct {
	cands     []routeAttempt
	open      func(ctx context.Context, a routeAttempt) (providers.ChatStream, streamFront, error)
	requested string
	model     *catalog.Model
	start     time.Time
}

// runStream drives one streaming request. Order matters:
//  1. for each candidate route: open the upstream stream and read the FIRST chunk before committing any
//     response bytes. Failure up to the first token is still an ordinary failover situation: the next
//     route is tried (spec: only before the first token), up to 3 routes within the request budget;
//  2. the first route that produces a chunk wins: SSE headers are committed and chunks are forwarded;
//  3. after the first byte reached the caller a failure can only end the stream with an error event.
func (d Deps) runStream(w http.ResponseWriter, r *http.Request, p streamPlan) {
	key := gwctx.Key(r.Context())
	rid := gwctx.RequestID(r.Context())
	t := &tracker{d: d}
	deadline := d.Now().Add(d.RequestBudget)

	var (
		won     routeAttempt
		st      providers.ChatStream
		front   streamFront
		first   *providers.StreamChunk
		cancel  context.CancelFunc
		idle    *time.Timer
		stalled *atomic.Bool
		tried   int
		haveWin bool
		winSpan string // span id of the winning provider.attempt (parent of provider.stream)
	)
	for i, a := range p.cands {
		if tried >= maxAttempts {
			break
		}
		bkey := breakerKey(a)
		if ok, retry := d.Breaker.Allow(bkey); !ok {
			t.skip(a, retry)
			trace.From(r.Context()).Event("provider.skipped", "error", "provider", a.route.Provider, "route", a.label(), "reason", "circuit_open")
			continue
		}
		remaining := deadline.Sub(d.Now())
		if remaining <= 0 {
			d.Breaker.Neutral(bkey)
			break
		}
		last := i == len(p.cands)-1 || tried+1 == maxAttempts
		// the stream itself may run up to StreamMaxDuration; the wait for the FIRST token is bounded
		// by the idle timeout, the per-attempt cap and what is left of the request budget
		actx, acancel := context.WithTimeout(r.Context(), d.StreamMaxDuration)
		attemptStalled := &atomic.Bool{}
		wait := min(d.StreamIdleTimeout, d.attemptTimeout(remaining, last))
		aidle := time.AfterFunc(wait, func() { attemptStalled.Store(true); acancel() })

		asp := trace.From(r.Context()).Start("provider.attempt", "", "provider", a.route.Provider, "route", a.label(), "credential", string(a.source), "attempt", strconv.Itoa(tried+1), "stream", "true")
		ast, afront, err := p.open(actx, a)
		var afirst *providers.StreamChunk
		if err == nil {
			afirst, err = ast.Next()
			if errors.Is(err, io.EOF) {
				err = &providers.Error{Provider: a.route.Provider, Kind: providers.KindServer, Message: "upstream returned an empty stream"}
			}
		}
		tried++
		if err != nil {
			aidle.Stop()
			if ast != nil {
				ast.Close()
			}
			acancel()
			if r.Context().Err() == nil && attemptStalled.Load() {
				err = &providers.Error{Provider: a.route.Provider, Kind: providers.KindTimeout, Message: "upstream did not answer in time"}
			}
			act := t.record(r.Context(), a, err)
			asp.End("error", "outcome", t.lastOutcome())
			if act != actFailover {
				d.fail(w, r, p.model, t)
				return
			}
			continue
		}
		// this route produced a first chunk: it wins. (Its breaker verdict is given when the stream ends.)
		won, st, front, first, cancel, idle, haveWin = a, ast, afront, afirst, acancel, aidle, true
		_ = actx
		stalled = attemptStalled
		t.tr = append(t.tr, trailEntry{a.label(), "ok"})
		asp.End("ok", "outcome", "ok")
		winSpan = asp.ID
		break
	}
	if !haveWin {
		d.fail(w, r, p.model, t)
		return
	}
	defer cancel()
	defer idle.Stop()
	defer st.Close() // closing aborts the upstream request: no tokens are generated for a gone client
	route := won.route
	ttft := d.Now().Sub(p.start)
	ssp := trace.From(r.Context()).Start("provider.stream", winSpan, "provider", route.Provider)

	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache")
	h.Set("X-Accel-Buffering", "no") // tell nginx-style proxies not to buffer
	h.Set("x-model-requested", p.requested)
	served := servedModel(p.model, won)
	h.Set("x-model-used", served.PublicName)
	setRouteHeaders(h, won, t.tr)
	w.WriteHeader(http.StatusOK)
	sse := &sseWriter{w: w, rc: http.NewResponseController(w)}
	if (key.CollectTraining && trainAPI(r)) || secStreamWanted(key) { // a copy of what the client receives, for training samples and/or the security check
		sse.cap = &trainBuf{}
	}
	sse.hold = newStreamHold(key, recOf(r), front.api(), d.Now) // G12: nil unless the project asked for held-back streams and has a refusing guardrail

	var usage *chat.Usage
	outcome := "completed"
	var streamErr *providers.Error
	chunks := 0

	forward := func(c *providers.StreamChunk) bool {
		if c.Usage != nil {
			usage = c.Usage // latest (cumulative) usage wins; used for billing
		}
		if !front.chunk(sse, c) {
			return false
		}
		chunks++
		return true
	}

	ok := forward(first)
	for ok {
		idle.Reset(d.StreamIdleTimeout)
		c, err := st.Next()
		if err == nil {
			ok = forward(c)
			continue
		}
		if errors.Is(err, io.EOF) {
			front.end(sse, usage)
			break
		}
		if r.Context().Err() != nil {
			break // client left; handled below
		}
		var pe *providers.Error
		if !errors.As(err, &pe) {
			pe = &providers.Error{Provider: route.Provider, Kind: providers.KindServer, Message: err.Error()}
		}
		if stalled.Load() {
			pe = &providers.Error{Provider: route.Provider, Kind: providers.KindTimeout, Message: "upstream stream stalled"}
		}
		streamErr = pe
		outcome = "upstream_error"
		front.fail(sse, pe) // headers are already sent: the only honest signal left is an error event
		break
	}
	if sse.hold != nil {
		cut := sse.hold.finish(sse) // the last window is checked and released, or the stream is cut here
		if cut {
			outcome = "blocked"
			if rec := recOf(r); rec != nil {
				rec.Verdicts = append(rec.Verdicts, sse.hold.verdicts...)
				rec.GuardrailFlags = guard.Flags(rec.Verdicts)
			}
			front.fail(sse, &providers.Error{Provider: route.Provider, Kind: providers.KindServer, Code: holdCutCode, Message: sse.hold.message()})
			trace.From(r.Context()).Event("guardrails.stream", "blocked", "findings", guard.Flags(sse.hold.verdicts), "checks", strconv.Itoa(sse.hold.checks))
		} else {
			trace.From(r.Context()).Event("guardrails.stream", "ok", "checks", strconv.Itoa(sse.hold.checks), "unchecked", sse.hold.note())
		}
	}
	if outcome != "blocked" && (r.Context().Err() != nil || !ok) {
		outcome = "client_disconnected"
	}
	if usage != nil {
		d.settleTokens(r, *usage) // unknown usage (client left early): keep the token estimate, never refund blindly
		d.settleSpend(r, route, *usage)
		d.settleCredits(r, won, *usage)
	} else {
		d.settleSpendApprox(r, route, chunks) // money: charge what was actually streamed, not the worst case
		d.settleCreditsApprox(r, won, chunks)
	}
	// the breaker's verdict on the winning route: judged by how its stream ended
	bkey := breakerKey(won)
	switch outcome {
	case "completed":
		d.Breaker.Success(bkey)
	case "upstream_error":
		d.Breaker.Failure(bkey)
	default:
		d.Breaker.Neutral(bkey)
	}

	sstatus := "ok"
	if outcome == "upstream_error" {
		sstatus = "error"
	}
	ssp.End(sstatus, "outcome", outcome, "chunks", strconv.Itoa(chunks), "ttft_ms", strconv.FormatInt(ttft.Milliseconds(), 10))
	recSecStream(r, key, sse.cap) // Phase 4 G4: a streamed answer is checked in the background, after it ended
	trace.From(r.Context()).Event("post_checks", "ok", "stub", "true")
	if rec := recOf(r); rec != nil {
		recServed(r, p.requested, served, won, usage)
		rec.Stream, rec.Outcome = true, outcome
		if key.CollectTraining && sse.cap != nil && outcome == "completed" && !sse.cap.over && len(sse.cap.buf) > 0 {
			rec.TrainResp = sse.cap.buf // the sink drops TrainReq/TrainResp before the record goes on
		}
		ms := ttft.Milliseconds()
		rec.TTFTMS = &ms
		if streamErr != nil {
			rec.ErrorCode = "stream_error"
		}
		if outcome == "blocked" {
			rec.ErrorCode = holdCutCode
		}
	}
	attrs := []any{"request_id", rid, "api", front.api(), "org_id", key.OrgID, "key_prefix", key.Prefix, "stream", true, "outcome", outcome,
		"model_requested", p.requested, "model", served.PublicName, "provider", route.Provider, "route_trail", t.tr.header(),
		"credential_source", string(won.source), "billed_by", billedBy(won.source),
		"chunks", chunks, "ttft_ms", ttft.Milliseconds(), "latency_ms", d.Now().Sub(p.start).Milliseconds(),
		"usage_known", usage != nil}
	if usage != nil {
		attrs = append(attrs, "prompt_tokens", usage.PromptTokens, "completion_tokens", usage.CompletionTokens,
			"cached_tokens", usage.CachedTokens, "cache_creation_tokens", usage.CacheCreationTokens,
			"cost_usd", providers.Cost(route, *usage))
	}
	if streamErr != nil {
		attrs = append(attrs, "error", streamErr.Message)
	}
	d.Log.Info("chat.stream", attrs...)
}

// streamChat serves stream:true on /v1/chat/completions (OpenAI format).
func (d Deps) streamChat(w http.ResponseWriter, r *http.Request, req *chat.ChatRequest, model *catalog.Model,
	cands []routeAttempt, start time.Time) {
	d.runStream(w, r, streamPlan{requested: req.Model, model: model, cands: cands, start: start,
		open: func(ctx context.Context, a routeAttempt) (providers.ChatStream, streamFront, error) {
			st, err := a.prov.ChatStream(ctx, providers.ChatCall{Req: req, Route: a.route, Cred: a.cred,
				RequestID: gwctx.RequestID(r.Context()), MaxOutputTokens: maxOutput(servedModel(model, a))})
			return st, openAIFront{wantUsage: req.WantsStreamUsage()}, err
		}})
}
