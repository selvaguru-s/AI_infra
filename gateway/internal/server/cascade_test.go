package server

import (
	"context"
	"encoding/json"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/cascade"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// module 3.14a: cascade. The fake provider answers per provider model id and counts calls per model, so every test says
// how many calls each model got (independent of the gateway's own headers).

type casProvider struct {
	mu      sync.Mutex
	calls   map[string]int
	content map[string]string // provider model id -> answer text (default "strong answer")
	usage   map[string]chat.Usage
	err     map[string]error
}

func newCas() *casProvider {
	return &casProvider{calls: map[string]int{}, content: map[string]string{}, usage: map[string]chat.Usage{}, err: map[string]error{}}
}

func (p *casProvider) Name() string { return "openai" }
func (p *casProvider) Chat(_ context.Context, c providers.ChatCall) (*providers.ChatResult, error) {
	id := c.Route.ProviderModelID
	p.mu.Lock()
	p.calls[id]++
	err := p.err[id]
	text, set := p.content[id]
	u, ok := p.usage[id]
	p.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if !ok {
		u = chat.Usage{PromptTokens: 10, CompletionTokens: 5}
	}
	if !set {
		text = id + " answer"
	}
	msg, _ := json.Marshal(text)
	return &providers.ChatResult{Body: []byte(`{"id":"x","choices":[{"message":{"role":"assistant","content":` + string(msg) + `},"finish_reason":"stop"}]}`), Usage: u}, nil
}
func (p *casProvider) ChatStream(context.Context, providers.ChatCall) (providers.ChatStream, error) {
	return newFakeStream(ck(`{"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}`)), nil
}
func (p *casProvider) n(id string) int { p.mu.Lock(); defer p.mu.Unlock(); return p.calls[id] }

func near(a, b float64) bool { return a-b < 1e-12 && b-a < 1e-12 }

// cheap-x costs (10*0.5 + 5*1) = 10 micro-dollars per call, gpt-x (10*2 + 5*10) = 70.
func casEnv(t *testing.T, cfg string, mut func(*keystore.KeyInfo), sink *capSink) (bEnv, *casProvider) {
	t.Helper()
	cp := newCas()
	key := bkey(func(k *keystore.KeyInfo) {
		k.Selection = keystore.Selection{ProfileID: "a1", Profiles: []keystore.Profile{
			{ID: "a1", Name: "cheapfirst", Mode: "specific", FixedModel: "gpt-x", Cascade: json.RawMessage(cfg)}}}
		if mut != nil {
			mut(k)
		}
	})
	e := newBudgetEnv(t, key, func(d *Deps) {
		d.Providers = providers.NewRegistry(cp)
		if sink != nil {
			d.RequestLog = append(d.RequestLog, sink)
		}
		m := d.Models.(fakeModels)
		m["cheap-x"] = &catalog.Model{PublicName: "cheap-x", Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{
			{Provider: "openai", ProviderModelID: "cheap-x", Priority: 1, Enabled: true, InputPrice: 0.5, OutputPrice: 1}}}
		m["gpt-x"].Routes[0].ProviderModelID = "gpt-x"
	})
	return e, cp
}

const casBody = `{"model":"gpt-x","temperature":0,"messages":[{"role":"user","content":"hello there"}]}`

func TestCascadeAcceptedCheapAnswerIsOneCall(t *testing.T) {
	c := &capSink{}
	e, cp := casEnv(t, `{"model":"cheap-x"}`, func(k *keystore.KeyInfo) { k.Cache = keystore.CacheSettings{ExactEnabled: true} }, c)
	rec := call(e.h, "POST", "/v1/chat/completions", casBody, nil, "")
	h := rec.Header()
	if rec.Code != 200 || cp.n("cheap-x") != 1 || cp.n("gpt-x") != 0 {
		t.Fatalf("one call to the cheap model only: %d cheap=%d strong=%d %s", rec.Code, cp.n("cheap-x"), cp.n("gpt-x"), rec.Body)
	}
	if h.Get("x-gateway-cascade") != "accepted" || h.Get("x-model-used") != "cheap-x" || !strings.Contains(rec.Body.String(), "cheap-x answer") {
		t.Fatalf("headers/body: %v %s", h, rec.Body)
	}
	r := c.all()[0]
	if r.Model != "cheap-x" || !near(r.CostUSD, 0.00001) || h.Get("x-gateway-cost-usd") != "0.00001000" {
		t.Fatalf("cost is the cheap call only: %+v header %s", r, h.Get("x-gateway-cost-usd"))
	}
	var rc cascade.Record
	if err := json.Unmarshal([]byte(r.Cascade), &rc); err != nil || rc.Escalated || len(rc.Steps) != 1 || rc.Steps[0].Outcome != "accepted" || rc.Cheap != "cheap-x" || rc.Strong != "gpt-x" {
		t.Fatalf("record: %v %s", err, r.Cascade)
	}
	// an accepted cheap answer is never stored under the strong model's cache key (the store is asynchronous: give it time)
	time.Sleep(300 * time.Millisecond)
	for _, k := range e.mr.Keys() {
		if strings.HasPrefix(k, "gw:cache:") {
			t.Fatalf("the cheap answer was cached: %s", k)
		}
	}
	rec = call(e.h, "POST", "/v1/chat/completions", casBody, nil, "")
	if rec.Header().Get("x-gateway-cache") == "hit" || cp.n("cheap-x") != 2 {
		t.Fatalf("no cache hit from a cheap answer: %v cheap=%d", rec.Header(), cp.n("cheap-x"))
	}
}

func TestCascadeRejectedAnswerEscalatesOnceAndBothCallsArePaid(t *testing.T) {
	cases := []struct {
		name, body, check string
		set               func(*casProvider)
	}{
		{"empty", casBody, "empty", func(p *casProvider) { p.content["cheap-x"] = "" }},
		{"refusal", casBody, "refusal", func(p *casProvider) { p.content["cheap-x"] = "I'm sorry, but I can't help with that." }},
		{"json", `{"model":"gpt-x","response_format":{"type":"json_object"},"messages":[{"role":"user","content":"hi"}]}`, "json", func(p *casProvider) { p.content["cheap-x"] = "this is not json" }},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sink := &capSink{}
			e, cp := casEnv(t, `{"model":"cheap-x"}`, func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(1) }, sink)
			c.set(cp)
			if c.name == "json" {
				cp.content["gpt-x"] = `{"ok":true}`
			}
			rec := call(e.h, "POST", "/v1/chat/completions", c.body, nil, "")
			h := rec.Header()
			if rec.Code != 200 || cp.n("cheap-x") != 1 || cp.n("gpt-x") != 1 {
				t.Fatalf("two calls: %d cheap=%d strong=%d %s", rec.Code, cp.n("cheap-x"), cp.n("gpt-x"), rec.Body)
			}
			if h.Get("x-gateway-cascade") != "escalated" || h.Get("x-model-used") != "gpt-x" || strings.Contains(rec.Body.String(), "cheap-x") {
				t.Fatalf("the strong answer is returned: %v %s", h, rec.Body)
			}
			r := sink.all()[0]
			// 10 + 70 micro-dollars: the header, the log row and the budget agree
			if h.Get("x-gateway-cost-usd") != "0.00008000" || !near(r.CostUSD, 0.00008) || r.PromptTokens != 20 || r.CompletionTokens != 10 || r.Model != "gpt-x" {
				t.Fatalf("both calls are billed: header %s log %+v", h.Get("x-gateway-cost-usd"), r)
			}
			if day, month := e.spent(t); day != 80 || month != 80 {
				t.Fatalf("budget settled to the sum of both calls: %d %d", day, month)
			}
			var rc cascade.Record
			if err := json.Unmarshal([]byte(r.Cascade), &rc); err != nil || !rc.Escalated || len(rc.Steps) != 2 ||
				rc.Steps[0].Outcome != "rejected" || rc.Steps[0].Check != c.check || !near(rc.Steps[0].CostUSD, 0.00001) ||
				rc.Steps[1].Role != "strong" || rc.Steps[1].Outcome != "ok" || !near(rc.Steps[1].CostUSD, 0.00007) {
				t.Fatalf("record: %v %s", err, r.Cascade)
			}
		})
	}
}

func TestCascadeCheapFailureEscalatesAndStrongFailureStillChargesTheRejectedStep(t *testing.T) {
	sink := &capSink{}
	e, cp := casEnv(t, `{"model":"cheap-x"}`, func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(1) }, sink)
	cp.err["cheap-x"] = &providers.Error{Provider: "openai", Kind: providers.KindServer, Status: 500, Message: "down"}
	rec := call(e.h, "POST", "/v1/chat/completions", casBody, nil, "")
	if rec.Code != 200 || cp.n("gpt-x") != 1 || rec.Header().Get("x-gateway-cascade") != "escalated" {
		t.Fatalf("a cheap model that errors escalates: %d %v", rec.Code, rec.Header())
	}
	if day, _ := e.spent(t); day != 70 {
		t.Fatalf("a failed cheap call costs nothing: %d", day)
	}
	var rc cascade.Record
	_ = json.Unmarshal([]byte(sink.all()[0].Cascade), &rc)
	if len(rc.Steps) != 2 || rc.Steps[0].Outcome != "error" {
		t.Fatalf("record: %+v", rc)
	}

	// the cheap answer is rejected AND the strong model then fails: the request fails, the cheap call is still paid for
	sink2 := &capSink{}
	e2, cp2 := casEnv(t, `{"model":"cheap-x"}`, func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(1) }, sink2)
	cp2.content["cheap-x"] = "I cannot help with that."
	cp2.err["gpt-x"] = &providers.Error{Provider: "openai", Kind: providers.KindServer, Status: 500, Message: "down"}
	rec = call(e2.h, "POST", "/v1/chat/completions", casBody, nil, "")
	if rec.Code < 500 {
		t.Fatalf("the strong failure is the request's failure: %d", rec.Code)
	}
	if day, month := e2.spent(t); day != 10 || month != 10 {
		t.Fatalf("the rejected cheap call stays charged, the strong reservation is returned: %d %d", day, month)
	}
	r := sink2.all()[0]
	var rc2 cascade.Record
	_ = json.Unmarshal([]byte(r.Cascade), &rc2)
	if !near(r.CostUSD, 0.00001) || len(rc2.Steps) != 2 || rc2.Steps[1].Outcome != "error" {
		t.Fatalf("log: cost %v record %s", r.CostUSD, r.Cascade)
	}
}

func TestCascadeIsSkippedWhenItCannotRun(t *testing.T) {
	cases := []struct {
		name, body, want string
		mut              func(*keystore.KeyInfo)
		cfg              string
	}{
		{"stream", `{"model":"gpt-x","stream":true,"messages":[{"role":"user","content":"hi"}]}`, "skipped: streaming", nil, `{"model":"cheap-x"}`},
		{"not allowed", casBody, "skipped: the cheap model is not allowed for this key", func(k *keystore.KeyInfo) { k.AllowedModels = []string{"gpt-x"} }, `{"model":"cheap-x"}`},
		{"same model", casBody, "skipped: the cheap model is the same as the strong one", nil, `{"model":"gpt-x"}`},
		{"unknown", casBody, "skipped: the cheap model is not in the catalog", nil, `{"model":"nope-x"}`},
		{"needs tools", `{"model":"gpt-x","tools":[{"type":"function","function":{"name":"f"}}],"messages":[{"role":"user","content":"hi"}]}`, "skipped: the cheap model lacks a feature the request needs", nil, `{"model":"cheap-x"}`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e, cp := casEnv(t, c.cfg, c.mut, nil)
			rec := call(e.h, "POST", "/v1/chat/completions", c.body, nil, "")
			if rec.Code != 200 || rec.Header().Get("x-gateway-cascade") != c.want || cp.n("cheap-x") != 0 {
				t.Fatalf("%d %q cheap=%d %s", rec.Code, rec.Header().Get("x-gateway-cascade"), cp.n("cheap-x"), rec.Body)
			}
		})
	}
	// no cascade configured, or a damaged setting: no header, no change
	for _, cfg := range []string{`{}`, `null`, `[1]`, `{"model":""}`} {
		e, cp := casEnv(t, cfg, nil, nil)
		rec := call(e.h, "POST", "/v1/chat/completions", casBody, nil, "")
		if rec.Code != 200 || rec.Header().Get("x-gateway-cascade") != "" || cp.n("gpt-x") != 1 || cp.n("cheap-x") != 0 {
			t.Fatalf("cfg %s: %d %v", cfg, rec.Code, rec.Header())
		}
	}
}

func TestCascadeSkippedWhenTheCheapModelsCircuitIsOpen(t *testing.T) {
	e, cp := casEnv(t, `{"model":"cheap-x"}`, nil, nil)
	cp.err["cheap-x"] = &providers.Error{Provider: "openai", Kind: providers.KindServer, Status: 500, Message: "down"}
	var open bool
	for i := 0; i < 30 && !open; i++ { // each request fails the cheap route once (and escalates); the breaker opens after enough failures
		call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"user","content":"q`+strconv.Itoa(i)+`"}]}`, nil, "")
		rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"user","content":"probe"}]}`, nil, "")
		open = strings.Contains(rec.Header().Get("x-gateway-cascade"), "circuit is open")
	}
	if !open {
		t.Fatal("after repeated failures the cheap model is skipped because its circuit is open")
	}
}

func TestCascadeReservationCoversBothCalls(t *testing.T) {
	// a budget that fits the strong call alone but not strong + cheap is refused up front: the worst case is both calls
	e, cp := casEnv(t, `{"model":"cheap-x"}`, func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(0.0011) }, nil) // 1100 micros
	rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","max_tokens":100,"messages":[{"role":"user","content":"hello there"}]}`, nil, "")
	// strong alone ~ 100*10 + 3*2 = 1006 fits; strong + cheap ~ 1006 + 100*1 + 3*.5 = 1108 does not
	if rec.Code != 402 || cp.n("cheap-x")+cp.n("gpt-x") != 0 {
		t.Fatalf("%d cheap=%d strong=%d %s", rec.Code, cp.n("cheap-x"), cp.n("gpt-x"), rec.Body)
	}
}
