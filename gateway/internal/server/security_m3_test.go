package server

import (
	"context"
	"strings"
	"sync"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/cache"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/guard"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

// M3: the guardrails on /v1/embeddings, and the re-check of cached answers.

type secEmbProvider struct {
	secProvider
	mu2    sync.Mutex
	inputs []string
}

func (p *secEmbProvider) SupportsEmbeddings() bool { return true }
func (p *secEmbProvider) Embeddings(ctx context.Context, c providers.EmbeddingsCall) (*providers.EmbeddingsResult, error) {
	p.mu2.Lock()
	p.inputs = append(p.inputs, string(c.Req.Body("emb")))
	p.mu2.Unlock()
	return &providers.EmbeddingsResult{Body: []byte(`{"object":"list","data":[{"object":"embedding","index":0,"embedding":[0.1]}],"usage":{"prompt_tokens":5,"total_tokens":5}}`),
		Usage: chat.Usage{PromptTokens: 5, TotalTokens: 5}}, nil
}
func (p *secEmbProvider) sentInputs() []string {
	p.mu2.Lock()
	defer p.mu2.Unlock()
	return append([]string(nil), p.inputs...)
}

func embSecEnv(t *testing.T, pol *keystore.SecurityPolicy) (bEnv, *secEmbProvider, *secPub) {
	t.Helper()
	sp, pub := &secEmbProvider{secProvider: secProvider{answer: "ok"}}, &secPub{}
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.Security = pol }), func(d *Deps) {
		d.Providers = providers.NewRegistry(sp)
		d.RequestLog = []reqlog.Sink{&capSink{}}
		d.Security = pub
		d.Models.(fakeModels)["emb"] = &catalog.Model{PublicName: "emb", Capabilities: catalog.Capabilities{Embeddings: true}, Kind: "embeddings",
			Routes: []catalog.Route{{Provider: "openai", ProviderModelID: "emb", Priority: 1, Enabled: true, InputPrice: 0.02}}}
	})
	return e, sp, pub
}

func TestEmbeddingsInputIsMaskedForEveryStringAndSkipsTokenArrays(t *testing.T) {
	e, sp, pub := embSecEnv(t, policy(map[string]keystore.GuardrailPolicy{"pii": gp("mask", "in"), "secrets": gp("mask", "in")}))
	rec := call(e.h, "POST", "/v1/embeddings", `{"model":"emb","input":["call ana@example.com","fine text","key `+secretKey+`"]}`, nil, "")
	if rec.Code != 200 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	got := sp.sentInputs()
	if len(got) != 1 || strings.Contains(got[0], "ana@example.com") || strings.Contains(got[0], "sk-abc") || !strings.Contains(got[0], "[EMAIL]") || !strings.Contains(got[0], "[SECRET]") || !strings.Contains(got[0], "fine text") {
		t.Fatalf("every string of the input is checked, and the provider gets the masked list: %v", got)
	}
	if len(pub.waitFor(t, 2)) < 2 {
		t.Fatal("both findings are recorded")
	}
	// a single string input
	rec = call(e.h, "POST", "/v1/embeddings", `{"model":"emb","input":"mail ana@example.com"}`, nil, "")
	if got := sp.sentInputs(); rec.Code != 200 || len(got) != 2 || strings.Contains(got[1], "ana@example.com") {
		t.Fatalf("%d %v", rec.Code, got)
	}
	// token arrays are not text: left alone, no error
	rec = call(e.h, "POST", "/v1/embeddings", `{"model":"emb","input":[[1,2,3],[4,5]]}`, nil, "")
	if got := sp.sentInputs(); rec.Code != 200 || len(got) != 3 || !strings.Contains(got[2], "[[1,2,3],[4,5]]") {
		t.Fatalf("%d %v", rec.Code, got)
	}
}

func TestEmbeddingsInputIsRefusedBeforeTheCacheAndTheProvider(t *testing.T) {
	e, sp, _ := embSecEnv(t, policy(map[string]keystore.GuardrailPolicy{"secrets": gp("block", "in")}))
	rec := call(e.h, "POST", "/v1/embeddings", `{"model":"emb","input":["fine","key `+secretKey+`"]}`, nil, "")
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "blocked_by_security_policy") || strings.Contains(rec.Body.String(), "sk-abc") {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if len(sp.sentInputs()) != 0 {
		t.Fatal("a refused input never reaches the provider")
	}
}

func TestGuardInputReadsEmbeddingsInputs(t *testing.T) {
	var seen []string
	nb, err := guard.WalkRequest(guard.APIEmbeddings, []byte(`{"model":"m","input":["a","","b",[1,2]]}`), func(s string) string { seen = append(seen, s); return strings.ToUpper(s) })
	if err != nil || strings.Join(seen, ",") != "a,b" || !strings.Contains(string(nb), `"A"`) || !strings.Contains(string(nb), `"B"`) {
		t.Fatalf("%v %v %s", err, seen, nb)
	}
	if got := guard.RequestText(guard.APIEmbeddings, []byte(`{"input":"hello"}`)); got != "hello" {
		t.Fatalf("%q", got)
	}
	segs, err := guard.InputSegments(guard.APIEmbeddings, []byte(`{"input":["x","y"]}`), guard.ProfileHarmIn)
	if err != nil || len(segs) != 2 {
		t.Fatalf("every string is a segment, not just the latest: %v %v", segs, err)
	}
}

// A cached answer is checked again with the policy of TODAY.
func TestCachedAnswerIsCheckedAgainAfterThePolicyChanged(t *testing.T) {
	sp, sink, pub := &secProvider{answer: "the key is " + secretKey}, &capSink{}, &secPub{}
	var pol *keystore.SecurityPolicy // no guardrail when the answer is stored
	mk := func() bEnv {
		return newBudgetEnv(t, cacheKeyInfo(func(k *keystore.KeyInfo) { k.Security = pol }), func(d *Deps) {
			d.Providers = providers.NewRegistry(sp)
			d.RequestLog = []reqlog.Sink{sink}
			d.Security = pub
		})
	}
	e := mk()
	code, h, first := cchat(e, "what is the key", "")
	if code != 200 || h["cache"] != "miss" || !strings.Contains(first, secretKey) {
		t.Fatalf("%d %v %s", code, h, first)
	}
	waitStored(t, e)
	if _, h, _ = cchat(e, "what is the key", ""); h["cache"] != "hit" {
		t.Fatalf("with no guardrail the entry is served: %v", h)
	}
	// the owner now refuses secrets in answers: the same environment (same cache), a new policy on the key
	pol = policy(map[string]keystore.GuardrailPolicy{"secrets": gp("block", "out")})
	e2 := newBudgetEnv(t, cacheKeyInfo(func(k *keystore.KeyInfo) { k.Security = pol }), func(d *Deps) {
		d.Providers = providers.NewRegistry(sp)
		d.RequestLog = []reqlog.Sink{sink}
		d.Security = pub
		d.Cache = cache.NewRedis(e.rdb)
	})
	before := len(sp.sent())
	code, h, body := cchat(e2, "what is the key", "")
	if h["cache"] == "hit" || strings.Contains(body, "sk-abc") {
		t.Fatalf("a refused cached answer is never delivered: %d %v %s", code, h, body)
	}
	if len(sp.sent()) != before+1 {
		t.Fatalf("the model is asked again (the entry counts as a miss)")
	}
	if code != 400 || !strings.Contains(body, "blocked_by_security_policy") {
		t.Fatalf("the fresh answer is itself refused by the same rule: %d %s", code, body)
	}
	if ev := pub.waitFor(t, 1); ev[0].Guardrail != "secrets" || ev[0].Action != "block" {
		t.Fatalf("%+v", ev)
	}
}

// A cached answer that a rule only masks is delivered masked, as a hit.
func TestCachedAnswerIsMaskedWhenThePolicyMasks(t *testing.T) {
	sp := &secProvider{answer: "write to ana@example.com"}
	e := newBudgetEnv(t, cacheKeyInfo(nil), func(d *Deps) { d.Providers = providers.NewRegistry(sp) })
	cchat(e, "who", "")
	waitStored(t, e)
	e2 := newBudgetEnv(t, cacheKeyInfo(func(k *keystore.KeyInfo) {
		k.Security = policy(map[string]keystore.GuardrailPolicy{"pii": gp("mask", "out")})
	}), func(d *Deps) { d.Providers = providers.NewRegistry(sp); d.Cache = cache.NewRedis(e.rdb) })
	code, h, body := cchat(e2, "who", "")
	if code != 200 || h["cache"] != "hit" || strings.Contains(body, "ana@example.com") || !strings.Contains(body, "[EMAIL]") {
		t.Fatalf("%d %v %s", code, h, body)
	}
	if len(sp.sent()) != 1 {
		t.Fatal("still a hit: the provider was called once")
	}
}

// M5: the end user id.
func TestEndUserIDComesFromHeaderThenBodyThenTag(t *testing.T) {
	cases := []struct {
		name, path, body string
		hdr              map[string]string
		want             string
	}{
		{"header wins", "/v1/chat/completions", `{"model":"gpt-x","user":"body-user","messages":[{"role":"user","content":"hi"}]}`, map[string]string{"x-end-user-id": " hdr-user "}, "hdr-user"},
		{"openai user field", "/v1/chat/completions", `{"model":"gpt-x","user":"body-user","messages":[{"role":"user","content":"hi"}]}`, nil, "body-user"},
		{"anthropic metadata.user_id", "/v1/messages", `{"model":"claude-x","max_tokens":5,"metadata":{"user_id":"ant-user"},"messages":[{"role":"user","content":"hi"}]}`, nil, "ant-user"},
		{"the user tag is the last resort", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`, map[string]string{"x-gateway-tags": "user=tag-user,team=a"}, "tag-user"},
		{"body beats the tag", "/v1/chat/completions", `{"model":"gpt-x","user":"body-user","messages":[{"role":"user","content":"hi"}]}`, map[string]string{"x-gateway-tags": "user=tag-user"}, "body-user"},
		{"nothing given", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`, nil, ""},
		{"control characters are dropped", "/v1/chat/completions", `{"model":"gpt-x","user":"a\u0000b","messages":[{"role":"user","content":"hi"}]}`, nil, ""},
		{"a number is not an id", "/v1/chat/completions", `{"model":"gpt-x","user":42,"messages":[{"role":"user","content":"hi"}]}`, nil, ""},
		{"a long id is cut, not refused", "/v1/chat/completions", `{"model":"gpt-x","user":"` + strings.Repeat("x", 300) + `","messages":[{"role":"user","content":"hi"}]}`, nil, strings.Repeat("x", 128)},
	}
	for _, c := range cases {
		sink := &capSink{}
		e := newBudgetEnv(t, bkey(nil), func(d *Deps) { d.RequestLog = []reqlog.Sink{sink} })
		rec := call(e.h, "POST", c.path, c.body, c.hdr, "")
		if rec.Code != 200 {
			t.Fatalf("%s: %d %s", c.name, rec.Code, rec.Body)
		}
		if got := sink.all(); len(got) != 1 || got[0].EndUser != c.want {
			t.Errorf("%s: end user %+v want %q", c.name, got, c.want)
		}
	}
}

func TestEndUserIDIsOnTheEventsOfARefusedRequest(t *testing.T) {
	e, _, _, pub := secEnv(t, policy(map[string]keystore.GuardrailPolicy{"secrets": gp("block", "in")}), "ok")
	rec := call(e.h, "POST", "/v1/chat/completions", chatBody("my key is "+secretKey), map[string]string{"x-end-user-id": "cust-42"}, "")
	if rec.Code != 400 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if ev := pub.waitFor(t, 1)[0]; ev.EndUserID != "cust-42" {
		t.Fatalf("a refused request still says who it was for: %+v", ev)
	}
}
