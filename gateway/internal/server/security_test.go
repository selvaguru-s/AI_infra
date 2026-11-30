package server

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/guard"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

// Phase 4 G4: the security guardrails in the request path, with a fake provider that records what it was sent and answers what the test says.

type secProvider struct {
	mu     sync.Mutex
	bodies []string
	answer string // the text of a non-stream answer
	stream string // the text of a stream answer
}

func (p *secProvider) Name() string { return "openai" }
func (p *secProvider) Chat(ctx context.Context, c providers.ChatCall) (*providers.ChatResult, error) {
	p.mu.Lock()
	p.bodies = append(p.bodies, string(c.Req.Body(c.Route.ProviderModelID)))
	p.mu.Unlock()
	return &providers.ChatResult{Body: []byte(`{"id":"x","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"` + p.answer + `"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`),
		Usage: chat.Usage{PromptTokens: 10, CompletionTokens: 5}}, nil
}
func (p *secProvider) ChatStream(ctx context.Context, c providers.ChatCall) (providers.ChatStream, error) {
	p.mu.Lock()
	p.bodies = append(p.bodies, string(c.Req.Body(c.Route.ProviderModelID)))
	p.mu.Unlock()
	st := newFakeStream(ck(`{"choices":[{"delta":{"role":"assistant","content":""},"finish_reason":null}]}`),
		ck(`{"choices":[{"delta":{"content":"`+p.stream+`"},"finish_reason":null}]}`), ck(`{"choices":[{"delta":{},"finish_reason":"stop"}]}`), usageCk(10, 5, true))
	st.ctx = ctx
	return st, nil
}
func (p *secProvider) sent() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.bodies...)
}

type secPub struct {
	mu sync.Mutex
	ev []guard.Event
}

func (c *secPub) Put(e guard.Event) bool {
	c.mu.Lock()
	c.ev = append(c.ev, e)
	c.mu.Unlock()
	return true
}
func (c *secPub) all() []guard.Event {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]guard.Event(nil), c.ev...)
}
func (c *secPub) waitFor(t *testing.T, n int) []guard.Event {
	t.Helper()
	for i := 0; i < 200; i++ {
		if ev := c.all(); len(ev) >= n {
			return ev
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("expected %d security events, got %v", n, c.all())
	return nil
}

func secEnv(t *testing.T, policy *keystore.SecurityPolicy, answer string) (bEnv, *secProvider, *capSink, *secPub) {
	t.Helper()
	sp, sink, pub := &secProvider{answer: answer, stream: answer}, &capSink{}, &secPub{}
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.Security = policy }), func(d *Deps) {
		d.Providers = providers.NewRegistry(sp)
		d.RequestLog = []reqlog.Sink{sink}
		d.Security = pub
	})
	return e, sp, sink, pub
}

func gp(mode, stage string) keystore.GuardrailPolicy {
	return keystore.GuardrailPolicy{Mode: mode, Fail: "open", Stage: stage}
}
func policy(m map[string]keystore.GuardrailPolicy) *keystore.SecurityPolicy {
	return &keystore.SecurityPolicy{Guardrails: m}
}

const secretKey = "sk-abcdefghijklmnopqrstuvwx"

func chatBody(user string) string {
	return `{"model":"gpt-x","max_tokens":50,"messages":[{"role":"system","content":"Mail support@company.example for help."},{"role":"user","content":"` + user + `"}]}`
}

func TestSecurityBlockRefusesASecretBeforeAnyProviderIsCalled(t *testing.T) {
	e, sp, sink, pub := secEnv(t, policy(map[string]keystore.GuardrailPolicy{"secrets": gp("block", "in")}), "ok")
	rec := call(e.h, "POST", "/v1/chat/completions", chatBody("my key is "+secretKey), nil, "")
	body := rec.Body.String()
	if rec.Code != 400 || !strings.Contains(body, `"code":"blocked_by_security_policy"`) || !strings.Contains(body, "secrets (secret)") {
		t.Fatalf("got %d %s", rec.Code, body)
	}
	if strings.Contains(body, "sk-abc") {
		t.Fatalf("the error must never repeat what was found: %s", body)
	}
	if len(sp.sent()) != 0 {
		t.Fatal("a blocked request must not reach a provider (and so costs nothing)")
	}
	got := sink.all()
	if len(got) != 1 || got[0].GuardrailFlags != "secrets:block:in" || got[0].ErrorCode != "blocked_by_security_policy" || got[0].Status != 400 || len(got[0].Verdicts) != 0 {
		t.Fatalf("the log says what happened (verdicts go to the event stream, not the log row): %+v", got)
	}
	ev := pub.waitFor(t, 1)[0]
	if ev.Guardrail != "secrets" || ev.Label != "secret" || ev.Action != "block" || ev.Stage != "in" || ev.Count != 1 || ev.OrgID != "org-1" || ev.RequestID == "" || ev.API != "chat" {
		t.Fatalf("event: %+v", ev)
	}
}

func TestSecurityMaskReplacesWhatAPersonWroteAndLeavesTheSystemPromptAlone(t *testing.T) {
	e, sp, _, pub := secEnv(t, policy(map[string]keystore.GuardrailPolicy{"pii": gp("mask", "in"), "secrets": gp("mask", "in")}), "ok")
	rec := call(e.h, "POST", "/v1/chat/completions", chatBody("write to ana@example.com with "+secretKey), nil, "")
	if rec.Code != 200 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	sent := sp.sent()
	if len(sent) != 1 || strings.Contains(sent[0], "ana@example.com") || strings.Contains(sent[0], "sk-abc") || !strings.Contains(sent[0], "write to [EMAIL] with [SECRET]") {
		t.Fatalf("the provider must receive the masked text: %v", sent)
	}
	if !strings.Contains(sent[0], "support@company.example") {
		t.Fatalf("the developer's own system prompt is not touched: %v", sent)
	}
	ev := pub.waitFor(t, 2)
	labels := map[string]string{}
	for _, x := range ev {
		labels[x.Label] = x.Action
	}
	if labels["email"] != "mask" || labels["secret"] != "mask" {
		t.Fatalf("%+v", ev)
	}
}

func TestSecurityFlagWatchesInTheBackgroundAndChangesNothing(t *testing.T) {
	e, sp, sink, pub := secEnv(t, policy(map[string]keystore.GuardrailPolicy{"pii": gp("flag", "in")}), "ok")
	orig := chatBody("my mail is ana@example.com")
	rec := call(e.h, "POST", "/v1/chat/completions", orig, nil, "")
	if rec.Code != 200 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if sent := sp.sent(); len(sent) != 1 || !strings.Contains(sent[0], "ana@example.com") {
		t.Fatalf("flag mode never changes the request: %v", sent)
	}
	ev := pub.waitFor(t, 1)[0]
	if ev.Guardrail != "pii" || ev.Label != "email" || ev.Action != "flag" || ev.Stage != "in" {
		t.Fatalf("event: %+v", ev)
	}
	got := sink.all()
	if len(got) != 1 || got[0].SecIn != nil || got[0].SecOut != nil || got[0].SecPolicy != nil {
		t.Fatalf("the copied bodies must not travel on to the log sinks: %+v", got)
	}
}

func TestSecurityNoPolicyNoEvents(t *testing.T) {
	e, sp, sink, pub := secEnv(t, nil, "mail ana@example.com")
	rec := call(e.h, "POST", "/v1/chat/completions", chatBody("ana@example.com "+secretKey), nil, "")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "ana@example.com") || len(sp.sent()) != 1 || !strings.Contains(sp.sent()[0], secretKey) {
		t.Fatalf("without a policy nothing is touched: %d %s", rec.Code, rec.Body)
	}
	time.Sleep(50 * time.Millisecond)
	if len(pub.all()) != 0 || len(sink.all()) != 1 || sink.all()[0].GuardrailFlags != "" {
		t.Fatalf("%v %+v", pub.all(), sink.all())
	}
}

func TestSecurityOutputMaskAndBlockForChatAnswers(t *testing.T) {
	// mask: the caller sees the placeholder
	e, _, _, pub := secEnv(t, policy(map[string]keystore.GuardrailPolicy{"pii": gp("mask", "out")}), "write to ana@example.com")
	rec := call(e.h, "POST", "/v1/chat/completions", chatBody("who do I write to?"), nil, "")
	if rec.Code != 200 || strings.Contains(rec.Body.String(), "ana@example.com") || !strings.Contains(rec.Body.String(), "write to [EMAIL]") {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if ev := pub.waitFor(t, 1)[0]; ev.Stage != "out" || ev.Action != "mask" || ev.Label != "email" {
		t.Fatalf("%+v", ev)
	}
	// block: the model was called and is paid for, the caller gets a refusal and never sees the answer
	e2, sp2, sink2, pub2 := secEnv(t, policy(map[string]keystore.GuardrailPolicy{"secrets": gp("block", "out")}), "the key is "+secretKey)
	rec2 := call(e2.h, "POST", "/v1/chat/completions", chatBody("what is the key?"), nil, "")
	if rec2.Code != 400 || !strings.Contains(rec2.Body.String(), "blocked_by_security_policy") || !strings.Contains(rec2.Body.String(), "withheld") || strings.Contains(rec2.Body.String(), "sk-abc") {
		t.Fatalf("%d %s", rec2.Code, rec2.Body)
	}
	if len(sp2.sent()) != 1 {
		t.Fatal("the provider was called once")
	}
	got := sink2.all()
	if len(got) != 1 || got[0].PromptTokens != 10 || got[0].CostUSD <= 0 || got[0].GuardrailFlags != "secrets:block:out" {
		t.Fatalf("the refused answer is still logged with its cost: %+v", got)
	}
	if ev := pub2.waitFor(t, 1)[0]; ev.Action != "block" || ev.Stage != "out" || ev.Guardrail != "secrets" {
		t.Fatalf("%+v", ev)
	}
}

func TestSecurityOnlyLooksAtTheStagesThePolicyNames(t *testing.T) {
	e, sp, _, pub := secEnv(t, policy(map[string]keystore.GuardrailPolicy{"pii": gp("block", "out")}), "fine")
	rec := call(e.h, "POST", "/v1/chat/completions", chatBody("my mail is ana@example.com"), nil, "")
	if rec.Code != 200 || len(sp.sent()) != 1 {
		t.Fatalf("a guardrail that only looks at answers does not refuse a prompt: %d %s", rec.Code, rec.Body)
	}
	time.Sleep(50 * time.Millisecond)
	if len(pub.all()) != 0 {
		t.Fatalf("%+v", pub.all())
	}
}

func TestSecurityOnMessagesAndResponsesRequests(t *testing.T) {
	e, sp, _, pub := secEnv(t, policy(map[string]keystore.GuardrailPolicy{"secrets": gp("block", "in")}), "ok")
	rec := call(e.h, "POST", "/v1/messages", `{"model":"gpt-x","max_tokens":50,"system":"Mail support@company.example","messages":[{"role":"user","content":"key `+secretKey+`"}]}`,
		map[string]string{"anthropic-version": "2023-06-01"}, "")
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), `"type":"error"`) || !strings.Contains(rec.Body.String(), "secrets (secret)") {
		t.Fatalf("messages: %d %s", rec.Code, rec.Body)
	}
	rec = call(e.h, "POST", "/v1/responses", `{"model":"gpt-x","instructions":"Mail support@company.example","input":"key `+secretKey+`"}`, nil, "")
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "blocked_by_security_policy") {
		t.Fatalf("responses: %d %s", rec.Code, rec.Body)
	}
	if len(sp.sent()) != 0 {
		t.Fatal("neither request reached a provider")
	}
	ev := pub.waitFor(t, 2)
	apis := map[string]bool{}
	for _, x := range ev {
		apis[x.API] = true
	}
	if !apis["messages"] || !apis["responses"] {
		t.Fatalf("%+v", ev)
	}
}

func TestSecurityStreamsAreCheckedAfterTheyEndAndNeverCut(t *testing.T) {
	// block mode on a stream behaves as flag: the text has already gone out, only G12's hold-back can stop it
	e, _, sink, pub := secEnv(t, policy(map[string]keystore.GuardrailPolicy{"secrets": gp("block", "out")}), "key "+secretKey)
	rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","stream":true,"max_tokens":50,"messages":[{"role":"user","content":"hi"}]}`, nil, "")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), secretKey) || !strings.Contains(rec.Body.String(), "[DONE]") {
		t.Fatalf("the stream is delivered as it is: %d %s", rec.Code, rec.Body)
	}
	ev := pub.waitFor(t, 1)[0]
	if ev.Guardrail != "secrets" || ev.Action != "flag" || ev.Stage != "out" {
		t.Fatalf("a stream finding is recorded as flag (not block): %+v", ev)
	}
	if got := sink.all(); len(got) != 1 || got[0].SecOut != nil {
		t.Fatalf("%+v", got)
	}
}

func TestSecurityGuardrailsLeaveOtherKeysAlone(t *testing.T) {
	e, sp, _, _ := secEnv(t, policy(map[string]keystore.GuardrailPolicy{"injection": gp("block", "in"), "harm": gp("flag", "both")}), "ok")
	rec := call(e.h, "POST", "/v1/chat/completions", chatBody("ana@example.com "+secretKey), nil, "")
	if rec.Code != 200 || len(sp.sent()) != 1 {
		t.Fatalf("guardrails without a rule check are not run here: %d %s", rec.Code, rec.Body)
	}
}
