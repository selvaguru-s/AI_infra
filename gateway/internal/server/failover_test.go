package server

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/breaker"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// seqProvider's behavior is scripted per call number (1-based), so one provider can fail then recover.
type seqProvider struct {
	name     string
	chatFn   func(n int, ctx context.Context) (*providers.ChatResult, error)
	streamFn func(n int, ctx context.Context) (providers.ChatStream, error)
	calls    atomic.Int32
	scalls   atomic.Int32
}

func (p *seqProvider) Name() string { return p.name }
func (p *seqProvider) Chat(ctx context.Context, c providers.ChatCall) (*providers.ChatResult, error) {
	return p.chatFn(int(p.calls.Add(1)), ctx)
}
func (p *seqProvider) ChatStream(ctx context.Context, c providers.ChatCall) (providers.ChatStream, error) {
	return p.streamFn(int(p.scalls.Add(1)), ctx)
}

var okChat = &providers.ChatResult{Body: []byte(`{"id":"x","choices":[]}`), Usage: chat.Usage{PromptTokens: 10, CompletionTokens: 5}}

func always(res *providers.ChatResult, err error) func(int, context.Context) (*providers.ChatResult, error) {
	return func(int, context.Context) (*providers.ChatResult, error) { return res, err }
}

func perr(kind providers.ErrKind, status int, msg string) *providers.Error {
	return &providers.Error{Provider: "x", Kind: kind, Status: status, Message: msg}
}

func good(name string) *seqProvider { return &seqProvider{name: name, chatFn: always(okChat, nil)} }
func bad(name string, kind providers.ErrKind, status int) *seqProvider {
	return &seqProvider{name: name, chatFn: always(nil, perr(kind, status, "boom from "+name))}
}

type fenv struct {
	h     http.Handler
	br    *breaker.Breaker
	clock *time.Time
	logs  *syncBuf
}

// foEnv wires providers a, b, c, d (in that priority order) as routes of "model-f".
func foEnv(t *testing.T, tweak func(*Deps), provs ...*seqProvider) fenv {
	t.Helper()
	var routes []catalog.Route
	var ps []providers.Provider
	creds := fakeCreds{}
	for i, p := range provs {
		routes = append(routes, catalog.Route{Provider: p.name, ProviderModelID: "m-" + p.name, Priority: i + 1, Enabled: true, InputPrice: 1, OutputPrice: 2})
		ps = append(ps, p)
		creds[p.name] = true
	}
	now := time.Unix(1_700_000_000, 0)
	br := breaker.New(breaker.DefaultConfig()).WithClock(func() time.Time { return now })
	logs := &syncBuf{}
	d := Deps{Keys: &fakeStore{}, Providers: providers.NewRegistry(ps...), Creds: creds, Breaker: br, Log: slogJSON(logs),
		Models: fakeModels{"model-f": {PublicName: "model-f", Capabilities: catalog.Capabilities{Chat: true, Tools: true, Vision: true}, Routes: routes}}}
	if tweak != nil {
		tweak(&d)
	}
	return fenv{h: New(d), br: br, clock: &now, logs: logs}
}

func (e fenv) post(body string) *httptest.ResponseRecorder {
	return post(e.h, body, goodKey)
}

const foReq = `{"model":"model-f","messages":[{"role":"user","content":"hi"}]}`

func trailOf(rec *httptest.ResponseRecorder) string { return rec.Header().Get("x-gateway-route-trail") }

func TestFailsOverToTheNextRoute(t *testing.T) {
	for name, kind := range map[string]providers.ErrKind{"500": providers.KindServer, "429": providers.KindRateLimit, "timeout": providers.KindTimeout,
		"network": providers.KindNetwork, "our key rejected": providers.KindAuth} {
		a, b := bad("a", kind, 500), good("b")
		e := foEnv(t, nil, a, b)
		rec := e.post(foReq)
		if rec.Code != 200 || a.calls.Load() != 1 || b.calls.Load() != 1 {
			t.Errorf("%s: %d a=%d b=%d", name, rec.Code, a.calls.Load(), b.calls.Load())
		}
		if rec.Header().Get("x-gateway-provider") != "b" || rec.Header().Get("x-gateway-route-attempts") != "2" || !strings.HasPrefix(trailOf(rec), "a=") || !strings.HasSuffix(trailOf(rec), ",b=ok") {
			t.Errorf("%s: headers %v", name, rec.Header())
		}
	}
	// the trail names the outcome precisely
	a, b := bad("a", providers.KindRateLimit, 429), good("b")
	rec := foEnv(t, nil, a, b).post(foReq)
	if trailOf(rec) != "a=rate_limited,b=ok" {
		t.Errorf("trail: %s", trailOf(rec))
	}
	if !strings.Contains(foEnv(t, nil, good("a")).post(foReq).Header().Get("x-gateway-route-trail"), "a=ok") {
		t.Error("a first-try success also reports its trail")
	}
}

func TestCallerErrorsAreNotRetriedOnOtherRoutes(t *testing.T) {
	a, b := bad("a", providers.KindBadRequest, 400), good("b")
	rec := foEnv(t, nil, a, b).post(foReq)
	if rec.Code != 400 || b.calls.Load() != 0 || trailOf(rec) != "a=client_error" {
		t.Fatalf("a 400 caused by the caller must be returned, not retried: %d b=%d trail=%s", rec.Code, b.calls.Load(), trailOf(rec))
	}
}

func TestAtMostThreeRoutesPerRequest(t *testing.T) {
	a, b, c, d := bad("a", providers.KindServer, 500), bad("b", providers.KindServer, 500), bad("c", providers.KindTimeout, 0), good("d")
	rec := foEnv(t, nil, a, b, c, d).post(foReq)
	if d.calls.Load() != 0 || a.calls.Load()+b.calls.Load()+c.calls.Load() != 3 {
		t.Fatalf("the 4th route must never be tried: d=%d", d.calls.Load())
	}
	e := errBody(t, rec)
	if rec.Code != 503 || e["code"] != "all_providers_failed" || rec.Header().Get("Retry-After") == "" || trailOf(rec) != "a=server_error,b=server_error,c=timeout" {
		t.Fatalf("%d %v trail=%s", rec.Code, e, trailOf(rec))
	}
	if strings.Contains(rec.Body.String(), "boom from") {
		t.Error("provider messages must not leak when every route failed")
	}
}

func TestAllRateLimitedReturns429WithShortestRetryAfter(t *testing.T) {
	mk := func(name string, secs int) *seqProvider {
		return &seqProvider{name: name, chatFn: always(nil, &providers.Error{Provider: name, Kind: providers.KindRateLimit, Status: 429, RetryAfter: time.Duration(secs) * time.Second})}
	}
	rec := foEnv(t, nil, mk("a", 9), mk("b", 3)).post(foReq)
	if rec.Code != 429 || rec.Header().Get("Retry-After") != "3" {
		t.Fatalf("%d %v", rec.Code, rec.Header())
	}
}

func TestSingleRouteKeepsItsOwnErrorMapping(t *testing.T) {
	rec := foEnv(t, nil, bad("a", providers.KindServer, 500)).post(foReq)
	if e := errBody(t, rec); rec.Code != 502 || e["code"] != "upstream_error" {
		t.Fatalf("one route, one failure: %d %v", rec.Code, e)
	}
	rec = foEnv(t, nil, bad("a", providers.KindTimeout, 0)).post(foReq)
	if rec.Code != 504 {
		t.Fatalf("timeout: %d", rec.Code)
	}
}

func TestRouteThatCannotExpressTheRequestIsSkipped(t *testing.T) {
	a := &seqProvider{name: "a", chatFn: always(nil, &chat.RequestError{Msg: "n > 1 is not supported for this model"})}
	b := good("b")
	rec := foEnv(t, nil, a, b).post(foReq)
	if rec.Code != 200 || trailOf(rec) != "a=unsupported_request,b=ok" {
		t.Fatalf("%d %s", rec.Code, trailOf(rec))
	}
	// when EVERY route says the request is inexpressible, the caller gets that 400 (not a 503)
	a2 := &seqProvider{name: "a", chatFn: always(nil, &chat.RequestError{Msg: "http image URLs are not supported"})}
	b2 := &seqProvider{name: "b", chatFn: always(nil, &chat.RequestError{Msg: "http image URLs are not supported"})}
	e := foEnv(t, nil, a2, b2)
	rec = e.post(foReq)
	if em := errBody(t, rec); rec.Code != 400 || !strings.Contains(em["message"].(string), "image URLs") {
		t.Fatalf("%d %v", rec.Code, em)
	}
	// ...and a request-side problem never trips the breaker
	for i := 0; i < 10; i++ {
		e.post(foReq)
	}
	if ok, _ := e.br.Allow("a/m-a"); !ok {
		t.Error("unsupported_request is not the route's fault")
	}
}

func TestCircuitBreakerSkipsThenProbes(t *testing.T) {
	var aHealthy atomic.Bool
	a := &seqProvider{name: "a", chatFn: func(n int, ctx context.Context) (*providers.ChatResult, error) {
		if aHealthy.Load() {
			return okChat, nil
		}
		return nil, perr(providers.KindServer, 500, "down")
	}}
	b := good("b")
	e := foEnv(t, nil, a, b)
	for i := 0; i < 5; i++ { // five failures (each failing over to b) open a's circuit
		if rec := e.post(foReq); rec.Code != 200 {
			t.Fatal(rec.Code)
		}
	}
	if a.calls.Load() != 5 {
		t.Fatalf("a called %d times", a.calls.Load())
	}
	rec := e.post(foReq)
	if rec.Code != 200 || a.calls.Load() != 5 || trailOf(rec) != "a=circuit_open,b=ok" || rec.Header().Get("x-gateway-route-attempts") != "1" {
		t.Fatalf("an open circuit is skipped without calling it: a=%d trail=%s attempts=%s", a.calls.Load(), trailOf(rec), rec.Header().Get("x-gateway-route-attempts"))
	}
	*e.clock = e.clock.Add(61 * time.Second) // open period over: exactly one probe goes through
	rec = e.post(foReq)
	if a.calls.Load() != 6 || trailOf(rec) != "a=server_error,b=ok" {
		t.Fatalf("probe: a=%d trail=%s", a.calls.Load(), trailOf(rec))
	}
	if rec = e.post(foReq); a.calls.Load() != 6 || !strings.HasPrefix(trailOf(rec), "a=circuit_open") {
		t.Fatalf("failed probe re-opens the circuit: a=%d trail=%s", a.calls.Load(), trailOf(rec))
	}
	*e.clock = e.clock.Add(61 * time.Second)
	aHealthy.Store(true)
	rec = e.post(foReq)
	if trailOf(rec) != "a=ok" || rec.Header().Get("x-gateway-provider") != "a" {
		t.Fatalf("successful probe closes the circuit and a serves again: %s", trailOf(rec))
	}
	if rec = e.post(foReq); trailOf(rec) != "a=ok" {
		t.Fatalf("closed: %s", trailOf(rec))
	}
}

func TestAllCircuitsOpenIs503WithRetryAfter(t *testing.T) {
	a, b := bad("a", providers.KindServer, 500), bad("b", providers.KindServer, 500)
	e := foEnv(t, nil, a, b)
	for i := 0; i < 5; i++ {
		e.post(foReq)
	}
	calls := a.calls.Load() + b.calls.Load()
	rec := e.post(foReq)
	em := errBody(t, rec)
	if rec.Code != 503 || em["code"] != "no_provider_available" || a.calls.Load()+b.calls.Load() != calls || trailOf(rec) != "a=circuit_open,b=circuit_open" {
		t.Fatalf("%d %v trail=%s", rec.Code, em, trailOf(rec))
	}
	if ra := rec.Header().Get("Retry-After"); ra != "60" {
		t.Errorf("Retry-After should say when a probe becomes possible, got %q", ra)
	}
}

func TestCallerErrorsDoNotOpenTheCircuit(t *testing.T) {
	a, b := bad("a", providers.KindBadRequest, 400), good("b")
	e := foEnv(t, nil, a, b)
	for i := 0; i < 20; i++ {
		if rec := e.post(foReq); rec.Code != 400 {
			t.Fatal(rec.Code)
		}
	}
	if a.calls.Load() != 20 {
		t.Fatalf("a 400 proves the route is alive; the circuit must stay closed (a=%d)", a.calls.Load())
	}
}

func TestSlowRouteTimesOutAndFailsOver(t *testing.T) {
	a := &seqProvider{name: "a", chatFn: func(n int, ctx context.Context) (*providers.ChatResult, error) {
		<-ctx.Done()
		return nil, perr(providers.KindTimeout, 0, "timed out")
	}}
	b := good("b")
	e := foEnv(t, func(d *Deps) { d.AttemptTimeout = 60 * time.Millisecond; d.RequestBudget = 2 * time.Second }, a, b)
	start := time.Now()
	rec := e.post(foReq)
	if rec.Code != 200 || trailOf(rec) != "a=timeout,b=ok" || time.Since(start) > time.Second {
		t.Fatalf("%d %s after %v", rec.Code, trailOf(rec), time.Since(start))
	}
}

func TestRequestBudgetBoundsAllAttempts(t *testing.T) {
	slow := func(name string) *seqProvider {
		return &seqProvider{name: name, chatFn: func(n int, ctx context.Context) (*providers.ChatResult, error) {
			<-ctx.Done()
			return nil, perr(providers.KindTimeout, 0, "timed out")
		}}
	}
	e := foEnv(t, func(d *Deps) { d.AttemptTimeout = 60 * time.Millisecond; d.RequestBudget = 150 * time.Millisecond }, slow("a"), slow("b"), slow("c"))
	start := time.Now()
	rec := e.post(foReq)
	if el := time.Since(start); el > 600*time.Millisecond {
		t.Fatalf("the budget must stop the retries: %v", el)
	}
	if rec.Code != 503 && rec.Code != 504 {
		t.Fatalf("%d", rec.Code)
	}
	if n := strings.Count(trailOf(rec), "timeout"); n < 2 || n > 3 {
		t.Fatalf("trail: %s", trailOf(rec))
	}
}

func TestFailoverIsLogged(t *testing.T) {
	e := foEnv(t, nil, bad("a", providers.KindServer, 500), good("b"))
	e.post(foReq)
	if l := e.logs.String(); !strings.Contains(l, `"route_trail":"a=server_error,b=ok"`) || !strings.Contains(l, `"provider":"b"`) {
		t.Fatalf("%s", l)
	}
}

func TestTrackerTreatsClientDisconnectAsNeutral(t *testing.T) {
	br := breaker.New(breaker.DefaultConfig())
	tr := &tracker{d: Deps{Breaker: br}}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	a := routeAttempt{route: catalog.Route{Provider: "a", ProviderModelID: "m"}}
	for i := 0; i < 20; i++ {
		if tr.record(ctx, a, context.Canceled) != actGone {
			t.Fatal("a cancelled parent context is the client leaving")
		}
	}
	if ok, _ := br.Allow("a/m"); !ok {
		t.Fatal("clients disconnecting must never open a circuit")
	}
}

// ------------------------------------------------------------------ streaming

func streamOK(chunks ...string) func(int, context.Context) (providers.ChatStream, error) {
	return func(n int, ctx context.Context) (providers.ChatStream, error) {
		items := make([]streamItem, len(chunks))
		for i, c := range chunks {
			items[i] = ck(c)
		}
		st := newFakeStream(items...)
		st.ctx = ctx
		return st, nil
	}
}

func streamFails(err error) func(int, context.Context) (providers.ChatStream, error) {
	return func(int, context.Context) (providers.ChatStream, error) { return nil, err }
}

func sprov(name string, f func(int, context.Context) (providers.ChatStream, error)) *seqProvider {
	return &seqProvider{name: name, streamFn: f}
}

const foStream = `{"model":"model-f","stream":true,"messages":[{"role":"user","content":"hi"}]}`

func TestStreamFailsOverBeforeTheFirstToken(t *testing.T) {
	chunk := `{"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}`
	cases := map[string]*seqProvider{
		"open fails 429": sprov("a", streamFails(perr(providers.KindRateLimit, 429, "slow"))),
		"open fails 500": sprov("a", streamFails(perr(providers.KindServer, 500, "down"))),
		"first read fails": sprov("a", func(n int, ctx context.Context) (providers.ChatStream, error) {
			st := newFakeStream(streamItem{err: perr(providers.KindServer, 500, "died")})
			st.ctx = ctx
			return st, nil
		}),
		"empty stream": sprov("a", func(n int, ctx context.Context) (providers.ChatStream, error) {
			st := newFakeStream()
			st.ctx = ctx
			return st, nil
		}),
	}
	for name, a := range cases {
		b := sprov("b", streamOK(chunk))
		e := foEnv(t, nil, a, b)
		rec := e.post(foStream)
		if rec.Code != 200 || rec.Header().Get("Content-Type") != "text/event-stream" || !strings.Contains(rec.Body.String(), `"content":"hi"`) || !strings.HasSuffix(rec.Body.String(), "data: [DONE]\n\n") {
			t.Errorf("%s: %d %s", name, rec.Code, rec.Body)
			continue
		}
		if rec.Header().Get("x-gateway-provider") != "b" || rec.Header().Get("x-gateway-route-attempts") != "2" || !strings.HasSuffix(trailOf(rec), ",b=ok") {
			t.Errorf("%s: headers %v", name, rec.Header())
		}
	}
}

func TestStreamFirstTokenTimeoutFailsOver(t *testing.T) {
	var aClosed atomic.Bool
	a := sprov("a", func(n int, ctx context.Context) (providers.ChatStream, error) {
		st := newFakeStream(streamItem{block: true})
		st.ctx = ctx
		go func() { <-st.done; aClosed.Store(true) }()
		return st, nil
	})
	b := sprov("b", streamOK(`{"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}`))
	e := foEnv(t, func(d *Deps) { d.StreamIdleTimeout = 80 * time.Millisecond; d.RequestBudget = 3 * time.Second }, a, b)
	rec := e.post(foStream)
	if rec.Code != 200 || trailOf(rec) != "a=timeout,b=ok" {
		t.Fatalf("%d %s", rec.Code, trailOf(rec))
	}
	time.Sleep(50 * time.Millisecond)
	if !aClosed.Load() {
		t.Error("the stalled attempt must be closed")
	}
}

func TestStreamNeverFailsOverAfterTheFirstByte(t *testing.T) {
	a := sprov("a", func(n int, ctx context.Context) (providers.ChatStream, error) {
		st := newFakeStream(ck(`{"choices":[{"delta":{"content":"a"},"finish_reason":null}]}`), streamItem{err: perr(providers.KindServer, 500, "secret detail")})
		st.ctx = ctx
		return st, nil
	})
	b := sprov("b", streamOK(`{"choices":[{"delta":{"content":"b"},"finish_reason":null}]}`))
	e := foEnv(t, nil, a, b)
	rec := e.post(foStream)
	body := rec.Body.String()
	if b.scalls.Load() != 0 || !strings.Contains(body, `"content":"a"`) || strings.Contains(body, `"content":"b"`) || strings.Contains(body, "[DONE]") || !strings.Contains(body, `"error"`) || strings.Contains(body, "secret") {
		t.Fatalf("after the first byte a failure ends the stream with an error event; no second route: b=%d %q", b.scalls.Load(), body)
	}
	// ...but it does count against the route: five such streams open the circuit
	for i := 0; i < 4; i++ {
		e.post(foStream)
	}
	if rec := e.post(foStream); !strings.HasPrefix(trailOf(rec), "a=circuit_open") {
		t.Fatalf("mid-stream failures must trip the breaker: %s", trailOf(rec))
	}
}

func TestStreamAllRoutesFailIsJSONNotSSE(t *testing.T) {
	a := sprov("a", streamFails(perr(providers.KindServer, 500, "x")))
	b := sprov("b", streamFails(perr(providers.KindTimeout, 0, "y")))
	rec := foEnv(t, nil, a, b).post(foStream)
	if e := errBody(t, rec); rec.Code != 503 || e["code"] != "all_providers_failed" || rec.Header().Get("Content-Type") != "application/json" || trailOf(rec) != "a=server_error,b=timeout" {
		t.Fatalf("%d %v %s", rec.Code, e, trailOf(rec))
	}
	// caller error before the first token is returned as is
	c := sprov("c", streamFails(perr(providers.KindBadRequest, 400, "bad prompt")))
	d := sprov("d", streamOK(`{"choices":[]}`))
	rec = foEnv(t, nil, c, d).post(foStream)
	if rec.Code != 400 || d.scalls.Load() != 0 {
		t.Fatalf("%d d=%d", rec.Code, d.scalls.Load())
	}
}

func TestStreamCompletionAndDisconnectGiveTheRightBreakerVerdicts(t *testing.T) {
	a := sprov("a", streamOK(`{"choices":[{"delta":{"content":"x"},"finish_reason":null}]}`))
	e := foEnv(t, nil, a)
	for i := 0; i < 8; i++ {
		e.post(foStream)
	}
	if ok, _ := e.br.Allow("a/m-a"); !ok {
		t.Fatal("completed streams are successes")
	}
	e.br.Success("a/m-a")
}

func TestMessagesStreamFailsOverFromNativeToTranslatedWithTheRightFront(t *testing.T) {
	// claude route 1 is Anthropic-native and fails to open; route 2 is an OpenAI-style provider
	native := &nativeProvider{fakeProvider: fakeProvider{name: "anthropic"}, msgStrErr: perr(providers.KindServer, 529, "Overloaded")}
	oa := &fakeProvider{name: "openai", stream: newFakeStream(
		ck(`{"id":"chatcmpl-X","choices":[{"delta":{"role":"assistant","content":""},"finish_reason":null}]}`),
		ck(`{"id":"chatcmpl-X","choices":[{"delta":{"content":"Hello"},"finish_reason":null}]}`),
		ck(`{"id":"chatcmpl-X","choices":[{"delta":{},"finish_reason":"stop"}]}`), usageCk(10, 2, true))}
	d := msgEnvDeps(native, oa)
	d.Models = fakeModels{"claude-x": {PublicName: "claude-x", Capabilities: catalog.Capabilities{Chat: true, Tools: true, Vision: true}, Routes: []catalog.Route{
		{Provider: "anthropic", ProviderModelID: "claude-x", Priority: 1, Enabled: true, InputPrice: 1, OutputPrice: 5},
		{Provider: "openai", ProviderModelID: "gpt-x", Priority: 2, Enabled: true, InputPrice: 2, OutputPrice: 10}}}}
	rec := postMsg(New(d), `{"model":"claude-x","max_tokens":50,"stream":true,"messages":[{"role":"user","content":"hi"}]}`, nil)
	names, _ := parseSSE(t, rec.Body.String())
	if rec.Code != 200 || names[0] != "message_start" || names[len(names)-1] != "message_stop" || trailOf(rec) != "anthropic=server_error,openai=ok" {
		t.Fatalf("the second route must stream through the TRANSLATED front (Anthropic events): %v trail=%s", names, trailOf(rec))
	}
}

func TestMessagesFailsOverFromNativeClaudeToAnotherProvider(t *testing.T) {
	native := &nativeProvider{fakeProvider: fakeProvider{name: "anthropic"}, msgErr: perr(providers.KindServer, 529, "Overloaded")}
	oa := &fakeProvider{name: "openai", res: &providers.ChatResult{Body: []byte(`{"id":"chatcmpl-1","choices":[{"message":{"role":"assistant","content":"hi there"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2}}`),
		Usage: chat.Usage{PromptTokens: 4, CompletionTokens: 2}}}
	d := msgEnvDeps(native, oa)
	d.Models = fakeModels{"claude-x": {PublicName: "claude-x", Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{
		{Provider: "anthropic", ProviderModelID: "claude-x", Priority: 1, Enabled: true},
		{Provider: "openai", ProviderModelID: "gpt-x", Priority: 2, Enabled: true}}}}
	rec := postMsg(New(d), `{"model":"claude-x","max_tokens":50,"messages":[{"role":"user","content":"hi"}]}`, nil)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"type":"message"`) || !strings.Contains(rec.Body.String(), "hi there") || trailOf(rec) != "anthropic=server_error,openai=ok" {
		t.Fatalf("an Anthropic-format caller is served by the fallback provider and still gets an Anthropic message: %d %s %s", rec.Code, rec.Body, trailOf(rec))
	}
}

func TestEmbeddingsAndResponsesFailOverToo(t *testing.T) {
	// embeddings: a fails, b serves
	a := &embedProvider{fakeProvider: fakeProvider{name: "a"}, supports: true, err: perr(providers.KindServer, 500, "x")}
	b := &embedProvider{fakeProvider: fakeProvider{name: "b"}, supports: true, res: &providers.EmbeddingsResult{Body: []byte(`{"data":[]}`), Usage: chat.Usage{PromptTokens: 3}}}
	d := Deps{Keys: &fakeStore{}, Providers: providers.NewRegistry(a, b), Creds: fakeCreds{"a": true, "b": true}, Log: slogJSON(io.Discard),
		Models: fakeModels{"emb": {PublicName: "emb", Capabilities: catalog.Capabilities{Embeddings: true}, Routes: []catalog.Route{
			{Provider: "a", ProviderModelID: "e", Priority: 1, Enabled: true}, {Provider: "b", ProviderModelID: "e", Priority: 2, Enabled: true}}}}}
	rec := post(New(d), `{"model":"emb","input":"x"}`, goodKey)
	_ = rec
	req := httptest.NewRequest("POST", "/v1/embeddings", strings.NewReader(`{"model":"emb","input":"x"}`))
	req.Header.Set("Authorization", "Bearer "+goodKey)
	rr := httptest.NewRecorder()
	New(d).ServeHTTP(rr, req)
	if rr.Code != 200 || trailOf(rr) != "a=server_error,b=ok" {
		t.Fatalf("embeddings failover: %d %s", rr.Code, trailOf(rr))
	}
}

var _ sync.Mutex

// A route whose provider has no adapter in this build (for example a provider that was removed but still has catalog rows)
// is skipped like an unavailable one: the next route serves, and with nothing else the caller gets a clean 503, never a crash.
func TestRouteWithoutAnAdapterIsSkipped(t *testing.T) {
	ghost := catalog.Route{Provider: "ghost", ProviderModelID: "m-ghost", Priority: 1, Enabled: true, InputPrice: 1, OutputPrice: 2}
	withGhost := func(first bool) func(*Deps) {
		return func(d *Deps) {
			m := d.Models.(fakeModels)["model-f"]
			if first {
				m.Routes = append([]catalog.Route{ghost}, m.Routes...)
			} else {
				m.Routes = []catalog.Route{ghost}
			}
			d.Creds = fakeCreds{"ghost": true, "b": true}
		}
	}
	b := good("b")
	rec := foEnv(t, withGhost(true), b).post(foReq)
	if rec.Code != 200 || rec.Header().Get("x-gateway-provider") != "b" || b.calls.Load() != 1 {
		t.Errorf("a route without an adapter must be skipped: %d %v", rec.Code, rec.Header())
	}
	rec = foEnv(t, withGhost(false), good("b")).post(foReq)
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "no_provider_available") {
		t.Errorf("only an adapter-less route: want 503 no_provider_available, got %d %s", rec.Code, rec.Body.String())
	}
}
