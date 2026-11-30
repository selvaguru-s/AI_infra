package server

import (
	"regexp"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

func spanNames(r reqlog.Record) []string {
	var out []string
	for _, s := range r.Spans {
		out = append(out, s.Name)
	}
	return out
}

func find(r reqlog.Record, name string) []reqlog.Span {
	var out []reqlog.Span
	for _, s := range r.Spans {
		if s.Name == name {
			out = append(out, s)
		}
	}
	return out
}

func rootOf(t *testing.T, r reqlog.Record) reqlog.Span {
	t.Helper()
	var root *reqlog.Span
	for i := range r.Spans {
		if strings.HasPrefix(r.Spans[i].Name, "POST ") {
			root = &r.Spans[i]
		}
	}
	if root == nil {
		t.Fatalf("no root span in %v", spanNames(r))
	}
	return *root
}

var hex32 = regexp.MustCompile(`^[0-9a-f]{32}$`)

func TestASuccessfulRequestProducesTheFullSpanTree(t *testing.T) {
	c := &capSink{}
	e := logEnv(t, bkey(nil), c)
	rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","max_tokens":50,"messages":[{"role":"user","content":"hi"}]}`, nil, "")
	if rec.Code != 200 {
		t.Fatal(rec.Code)
	}
	r := c.all()[0]
	if !hex32.MatchString(r.TraceID) || rec.Header().Get("x-gateway-trace-id") != r.TraceID {
		t.Fatalf("trace id on the record and in the response: %q %q", r.TraceID, rec.Header().Get("x-gateway-trace-id"))
	}
	root := rootOf(t, r)
	if rec.Header().Get("traceparent") != "00-"+r.TraceID+"-"+root.SpanID+"-01" {
		t.Fatalf("the response's traceparent points at the root span: %q", rec.Header().Get("traceparent"))
	}
	for _, want := range []string{"auth.key_lookup", "limits.check", "model.resolve", "routing.select", "guardrails.input", "budget.reserve", "provider.attempt", "guardrails.output", "post_checks"} {
		if len(find(r, want)) != 1 {
			t.Errorf("span %q missing or duplicated in %v", want, spanNames(r))
		}
	}
	for _, s := range r.Spans {
		if s.Name != root.Name && s.ParentID != root.SpanID {
			t.Errorf("%s must hang off the root span: parent %s", s.Name, s.ParentID)
		}
		if len(s.SpanID) != 16 || s.StartUS == 0 {
			t.Errorf("%s: %+v", s.Name, s)
		}
	}
	att := find(r, "provider.attempt")[0]
	if att.Attrs["provider"] != "openai" || att.Attrs["outcome"] != "ok" || att.Status != "ok" || att.Attrs["attempt"] != "1" {
		t.Fatalf("%+v", att)
	}
	if find(r, "guardrails.input")[0].Attrs["policy"] != "none" || find(r, "auth.key_lookup")[0].Attrs["result"] != "valid" {
		t.Fatal("stubs are marked; auth records its result")
	}
	if root.ParentID != "" || root.Status != "ok" || root.Attrs["http.response.status_code"] != "200" || root.Attrs["org.id"] != "org-1" || root.Attrs["gen_ai.usage.input_tokens"] != "10" ||
		root.Attrs["gen_ai.system"] != "openai" || root.Attrs["gen_ai.request.model"] != "gpt-x" || root.Attrs["gateway.api"] != "chat" {
		t.Fatalf("root span: %+v", root)
	}
	if root.DurUS < att.DurUS {
		t.Fatal("the root span covers the attempt")
	}
}

func TestTheCallersTraceAndSessionAreContinued(t *testing.T) {
	c := &capSink{}
	e := logEnv(t, bkey(nil), c)
	call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","max_tokens":5,"messages":[{"role":"user","content":"hi"}]}`,
		map[string]string{"traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", "X-Gateway-Session-Id": "agent-run-42"}, "")
	r := c.all()[0]
	root := rootOf(t, r)
	if r.TraceID != "4bf92f3577b34da6a3ce929d0e0e4736" || root.ParentID != "00f067aa0ba902b7" || r.SessionID != "agent-run-42" || root.Attrs["session.id"] != "agent-run-42" {
		t.Fatalf("%+v %+v", r, root)
	}
	call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","max_tokens":5,"messages":[{"role":"user","content":"hi"}]}`, map[string]string{"X-Gateway-Trace-Id": "order-9001"}, "")
	r2 := c.all()[1]
	if !hex32.MatchString(r2.TraceID) || rootOf(t, r2).Attrs["tenant.trace_id"] != "order-9001" {
		t.Fatalf("a caller's own id is mapped to a trace id and kept as tenant.trace_id: %+v", rootOf(t, r2).Attrs)
	}
}

func TestTraceHeadersAreOnErrorResponsesToo(t *testing.T) {
	e := logEnv(t, bkey(nil), &capSink{})
	rec := call(e.h, "POST", "/v1/chat/completions", `{}`, map[string]string{"Authorization": "Bearer nope"}, "")
	if rec.Header().Get("x-gateway-trace-id") == "" || !strings.HasPrefix(rec.Header().Get("traceparent"), "00-") {
		t.Fatalf("support can ask for the trace id of a failed call: %v", rec.Header())
	}
}

func TestFailoverShowsEveryAttemptAsItsOwnSpan(t *testing.T) {
	c := &capSink{}
	maxOut := 4096
	e := newBudgetEnv(t, bkey(nil), func(d *Deps) {
		bad := &peekProvider{name: "anthropic", err: &providers.Error{Provider: "anthropic", Kind: providers.KindServer, Status: 500, Message: "x"}}
		d.Providers = providers.NewRegistry(bad, &peekProvider{name: "openai"})
		d.Creds = &providers.Resolver{Platform: fakeEnvCreds{"openai": "k", "anthropic": "k"}}
		d.RequestLog = []reqlog.Sink{c}
		d.Models = fakeModels{"gpt-x": {PublicName: "gpt-x", MaxOutputTokens: &maxOut, Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{
			{Provider: "anthropic", ProviderModelID: "c", Priority: 1, Enabled: true, InputPrice: 1, OutputPrice: 1},
			{Provider: "openai", ProviderModelID: "p", Priority: 2, Enabled: true, InputPrice: 1, OutputPrice: 1}}}}
	})
	if rec := bchat(e, "50"); rec.Code != 200 {
		t.Fatal(rec.Code)
	}
	r := c.all()[0]
	att := find(r, "provider.attempt")
	if len(att) != 2 || att[0].Attrs["provider"] != "anthropic" || att[0].Status != "error" || att[0].Attrs["outcome"] != "server_error" ||
		att[1].Attrs["provider"] != "openai" || att[1].Status != "ok" || att[1].Attrs["attempt"] != "2" {
		t.Fatalf("both attempts, in order, with their outcomes: %+v", att)
	}
	sel := find(r, "routing.select")[0]
	if !strings.Contains(sel.Attrs["candidates"], "anthropic") || sel.Attrs["count"] != "2" {
		t.Fatalf("%+v", sel)
	}
}

func TestCacheHitSkipsTheProviderSpans(t *testing.T) {
	c := &capSink{}
	e := logEnv(t, cacheKeyInfo(nil), c)
	cchat(e, "hello", "")
	waitStored(t, e)
	cchat(e, "hello", "")
	all := c.all()
	if v := find(all[0], "cache.lookup"); len(v) != 1 || v[0].Attrs["result"] != "miss" {
		t.Fatalf("%+v", v)
	}
	hit := all[1]
	if v := find(hit, "cache.lookup"); len(v) != 1 || v[0].Attrs["result"] != "hit" || len(find(hit, "provider.attempt")) != 0 || len(find(hit, "budget.reserve")) != 0 {
		t.Fatalf("a hit has a cache span and no provider or budget spans: %v", spanNames(hit))
	}
	if v := find(all[1], "model.resolve"); len(v) != 1 {
		t.Fatal("the steps before the cache still show")
	}
}

func TestBudgetRefusalIsVisibleInTheTrace(t *testing.T) {
	c := &capSink{}
	e := logEnv(t, bkey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(0) }), c)
	bchat(e, "10")
	r := c.all()[0]
	b := find(r, "budget.reserve")
	if len(b) != 1 || b[0].Status != "error" || len(find(r, "provider.attempt")) != 0 || rootOf(t, r).Attrs["http.response.status_code"] != "402" {
		t.Fatalf("%v %+v", spanNames(r), b)
	}
}

func TestSamplingKeepsErrorsAndDropsTheRest(t *testing.T) {
	zero := 0.0
	c := &capSink{}
	e := newBudgetEnv(t, bkey(nil), func(d *Deps) { d.RequestLog = []reqlog.Sink{c}; d.TraceRatio = &zero })
	bchat(e, "10")
	if r := c.all()[0]; len(r.Spans) != 0 || !hex32.MatchString(r.TraceID) {
		t.Fatalf("with ratio 0 a healthy request keeps its trace id but no spans: %d spans", len(r.Spans))
	}
	e.oa.fails["k-o"] = errProvider500()
	bchat(e, "10")
	if r := c.all()[1]; len(r.Spans) == 0 || rootOf(t, r).Status != "error" {
		t.Fatalf("a failing request is always traced: %v", spanNames(r))
	}
}

func TestStreamTraceHasAStreamSpanUnderTheWinningAttempt(t *testing.T) {
	c := &capSink{}
	st := newFakeStream(ck(`{"choices":[{"delta":{"content":"a"},"finish_reason":null}]}`), usageCk(10, 5, true))
	e := newBudgetEnv(t, bkey(nil), func(d *Deps) {
		d.RequestLog = []reqlog.Sink{c}
		d.Providers = providers.NewRegistry(&fakeProvider{name: "openai", stream: st})
	})
	call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","stream":true,"max_tokens":50,"messages":[{"role":"user","content":"hi"}]}`, nil, "")
	r := c.all()[0]
	att, str := find(r, "provider.attempt"), find(r, "provider.stream")
	if len(att) != 1 || len(str) != 1 || str[0].ParentID != att[0].SpanID || str[0].Attrs["outcome"] != "completed" || str[0].Attrs["ttft_ms"] == "" || str[0].Attrs["chunks"] == "" {
		t.Fatalf("%v %+v", spanNames(r), str)
	}
	if rootOf(t, r).Attrs["gateway.stream"] != "true" {
		t.Fatal("root marks the stream")
	}
}
