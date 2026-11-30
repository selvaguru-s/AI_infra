package server

import (
	"context"
	"log/slog"
	"net/http"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/guard"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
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

// guardInput checks what the caller sent. It returns the body to go on with (rewritten when a guardrail in mask mode found something) and
// false when it already answered the caller (a guardrail in block mode refused the request). Call it right after the body is read,
// before the cache is asked.
func (d Deps) guardInput(w http.ResponseWriter, r *http.Request, api string, body []byte) ([]byte, bool) {
	key := gwctx.Key(r.Context())
	tr := trace.From(r.Context())
	if key == nil || key.Security == nil {
		tr.Event("guardrails.input", "ok", "policy", "none")
		return body, true
	}
	in, out := guard.ModesFor(key.Security, guard.In), guard.ModesFor(key.Security, guard.Out)
	_, injOn := guard.InjectionPolicy(key.Security) // the model guardrail: needs the sidecar, always checked in the background for now (G8 adds the inline refusal)
	rec := recOf(r)
	if rec != nil && (len(in) > 0 || len(out) > 0 || injOn) {
		rec.SecPolicy = key.Security // the sink needs it for the answer side too
	}
	// copyForBackground keeps the (possibly masked) body for the background checks: the rules in flag mode and the injection model
	copyForBackground := func(b []byte) {
		if rec != nil && (in.Watching() || injOn) && len(b) <= maxSecBody {
			rec.SecIn = append([]byte(nil), b...)
		}
	}
	if len(in) == 0 && !injOn {
		tr.Event("guardrails.input", "ok", "policy", "none")
		return body, true
	}
	if !in.Inline() { // nothing to do inside the request: copy the bytes, check later in the background
		copyForBackground(body)
		tr.Event("guardrails.input", "ok", "mode", "flag", "where", "background")
		return body, true
	}
	t0 := time.Now()
	run := guard.NewRun(in, guard.In)
	nb, err := guard.WalkRequest(api, body, run.Text)
	ms := float64(time.Since(t0).Microseconds()) / 1000
	if err != nil { // a body the guardrails cannot read is not theirs to refuse: the normal parsing below answers it
		slog.Debug("guardrails could not read the request body", "request_id", gwctx.RequestID(r.Context()), "err", err)
		return body, true
	}
	vs := run.Verdicts(ms)
	if rec != nil && len(vs) > 0 {
		rec.Verdicts = append(rec.Verdicts, vs...)
		rec.GuardrailFlags = guard.Flags(rec.Verdicts)
	}
	if guard.Blocked(vs) {
		tr.Event("guardrails.input", "blocked", "findings", guard.Flags(vs), "latency_ms", msStr(ms))
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "blocked_by_security_policy",
			"This request was blocked by your organization's security policy because it contains "+guard.Summary(vs, guard.Block)+". Remove it and try again.")
		return body, false
	}
	result := "ok"
	if nb != nil {
		body, result = nb, "masked"
	}
	copyForBackground(body) // the injection model reads what the provider will read: the masked text
	tr.Event("guardrails.input", result, "findings", guard.Flags(vs), "latency_ms", msStr(ms))
	return body, true
}

// guardOutput checks a non-streamed answer in the caller's format. It returns the body to send and, when a guardrail in block mode refuses
// the answer, the sentence to tell the caller (the body is then not to be sent or cached). The model call was made and is billed either way.
func (d Deps) guardOutput(r *http.Request, key *keystore.KeyInfo, api string, body []byte) (out []byte, refusal string) {
	tr := trace.From(r.Context())
	var modes guard.Modes
	if key != nil && key.Security != nil {
		modes = guard.ModesFor(key.Security, guard.Out)
	}
	gapi := guardAPI(api)
	if len(modes) == 0 || gapi == "" {
		tr.Event("guardrails.output", "ok", "policy", "none")
		return body, ""
	}
	rec := recOf(r)
	if rec != nil {
		rec.SecPolicy = key.Security
	}
	if !modes.Inline() {
		if rec != nil && len(body) <= maxSecBody {
			rec.SecOut = append([]byte(nil), body...)
		}
		tr.Event("guardrails.output", "ok", "mode", "flag", "where", "background")
		return body, ""
	}
	t0 := time.Now()
	run := guard.NewRun(modes, guard.Out)
	nb, err := guard.WalkAnswer(gapi, body, run.Text)
	ms := float64(time.Since(t0).Microseconds()) / 1000
	if err != nil {
		slog.Debug("guardrails could not read the answer", "request_id", gwctx.RequestID(r.Context()), "err", err)
		return body, ""
	}
	vs := run.Verdicts(ms)
	if rec != nil && len(vs) > 0 {
		rec.Verdicts = append(rec.Verdicts, vs...)
		rec.GuardrailFlags = guard.Flags(rec.Verdicts)
	}
	if guard.Blocked(vs) {
		tr.Event("guardrails.output", "blocked", "findings", guard.Flags(vs), "latency_ms", msStr(ms))
		return body, "The answer was withheld by your organization's security policy because it contains " + guard.Summary(vs, guard.Block) + "."
	}
	result := "ok"
	if nb != nil {
		body, result = nb, "masked"
	}
	tr.Event("guardrails.output", result, "findings", guard.Flags(vs), "latency_ms", msStr(ms))
	return body, ""
}

// secStreamWanted: does this key's policy want the answer of a stream checked (in the background, after it ends)?
func secStreamWanted(key *keystore.KeyInfo) bool {
	return key != nil && len(guard.ModesFor(key.Security, guard.Out)) > 0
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
	model   guard.Classifier // the sidecar for the model guardrails (nil = they are not checked)
	q       chan reqlog.Record
	log     *slog.Logger
	Dropped atomic.Int64 // background checks dropped because the queue was full
	Checked atomic.Int64
	Events  atomic.Int64
	Unavail atomic.Int64 // model checks that could not be done (the sidecar was slow, down or refused)
}

func newSecuritySink(pub SecurityPublisher, model guard.Classifier, next []reqlog.Sink, workers, queue int, log *slog.Logger) *securitySink {
	if workers <= 0 {
		workers = 2
	}
	if queue <= 0 {
		queue = 512
	}
	s := &securitySink{next: next, pub: pub, model: model, q: make(chan reqlog.Record, queue), log: log}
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
		if g, ok := guard.InjectionPolicy(rec.SecPolicy); ok && s.model != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second) // background: generous, it holds up nothing
			found, err := guard.CheckInjection(ctx, s.model, rec.API, rec.SecIn, g)
			cancel()
			if err != nil {
				if n := s.Unavail.Add(1); n == 1 || n%100 == 0 {
					s.log.Warn("injection check could not be done (is the security sidecar up?)", "err", err, "unavailable_total", n)
				}
			}
			vs = append(vs, found...)
		}
		if m := guard.ModesFor(rec.SecPolicy, guard.In); len(m) > 0 {
			t0 := time.Now()
			run := guard.NewRun(m, guard.In)
			run.Text(guard.RequestText(rec.API, rec.SecIn))
			vs = append(vs, guard.Cap(run.Verdicts(float64(time.Since(t0).Microseconds())/1000), guard.Flag)...)
		}
	}
	if len(rec.SecOut) > 0 {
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

// noInputGuardrails emits the trace event for a request kind that has no security guardrails (embeddings).
func noInputGuardrails(r *http.Request) {
	trace.From(r.Context()).Event("guardrails.input", "ok", "policy", "none")
}
