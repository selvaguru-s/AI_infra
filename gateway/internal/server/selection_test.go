package server

import (
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// module 3.3c: model selection wired into the request path

func selKey(mut func(*keystore.Selection)) keystore.KeyInfo {
	return bkey(func(k *keystore.KeyInfo) {
		k.Selection = keystore.Selection{Profiles: []keystore.Profile{
			{ID: "a-bot", Name: "support-bot", Mode: "specific", FixedModel: "claude-x", Locked: true},
			{ID: "a-free", Name: "writer", Mode: "specific", FixedModel: "claude-x", Fallbacks: []string{"claude-y"}},
		}}
		if mut != nil {
			mut(&k.Selection)
		}
	})
}

func TestLockedAgentOnTheKeyOverridesTheCode(t *testing.T) {
	c := &capSink{}
	e := logEnv(t, selKey(func(s *keystore.Selection) { s.ProfileID = "a-bot" }), c)
	rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	h := rec.Header()
	if rec.Code != 200 || h.Get("x-model-used") != "claude-x" || h.Get("x-model-requested") != "gpt-x" || h.Get("x-selection-mode") != "specific" ||
		h.Get("x-agent") != "support-bot" || h.Get("x-selection-reason") != "agent support-bot is locked" {
		t.Fatalf("%d %v %s", rec.Code, h, rec.Body.String())
	}
	r := c.all()[0]
	if r.Agent != "support-bot" || r.SelectionMode != "specific" || r.SelectionReason != "agent support-bot is locked" || r.Model != "claude-x" || r.ModelRequested != "gpt-x" {
		t.Fatalf("log fields: %+v", r)
	}
}

func TestRuleDefaultAndHeaderPaths(t *testing.T) {
	rule := keystore.Rule{ID: "11112222-aaaa", Scope: "org", Pattern: "gpt-*", Action: "model", Target: "claude-x", Enabled: true}
	e := newBudgetEnv(t, selKey(func(s *keystore.Selection) { s.Rules = []keystore.Rule{rule}; s.ProjectDefault = "gpt-x" }), nil)
	rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	if rec.Code != 200 || rec.Header().Get("x-model-used") != "claude-x" || rec.Header().Get("x-selection-reason") != "rule 11112222" {
		t.Fatalf("rule: %d %v", rec.Code, rec.Header())
	}
	rec = call(e.h, "POST", "/v1/chat/completions", `{"model":"default","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	if rec.Code != 200 || rec.Header().Get("x-model-used") != "gpt-x" || rec.Header().Get("x-selection-mode") != "default" || rec.Header().Get("x-selection-reason") != "project default" {
		t.Fatalf("default: %d %v", rec.Code, rec.Header())
	}
	rec = call(e.h, "POST", "/v1/chat/completions", `{"model":"default","messages":[{"role":"user","content":"hi"}]}`, map[string]string{"X-Agent": "writer"}, "")
	if rec.Code != 200 || rec.Header().Get("x-model-used") != "claude-x" || rec.Header().Get("x-agent") != "writer" {
		t.Fatalf("X-Agent default: %d %v", rec.Code, rec.Header())
	}
}

func TestSelectionErrorsAreClear(t *testing.T) {
	e := newBudgetEnv(t, selKey(func(s *keystore.Selection) {}), nil)
	for _, c := range []struct {
		body, hdr, code string
		status          int
	}{
		{`{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`, "nobody", "agent_not_found", 400},
		{`{"model":"auto","messages":[{"role":"user","content":"hi"}]}`, "", "auto_not_available", 400},
		{`{"model":"default","messages":[{"role":"user","content":"hi"}]}`, "", "no_default_model", 400}, // no defaults and no platform default in tests
		{`{"model":"gpt-9000","messages":[{"role":"user","content":"hi"}]}`, "", "model_not_found", 404},
		{`{"model":"@nobody","messages":[{"role":"user","content":"hi"}]}`, "", "agent_not_found", 400},
	} {
		rec := call(e.h, "POST", "/v1/chat/completions", c.body, map[string]string{"X-Agent": c.hdr}, "")
		if rec.Code != c.status || !strings.Contains(rec.Body.String(), c.code) {
			t.Errorf("%s / %q: %d %s", c.body, c.hdr, rec.Code, rec.Body.String())
		}
	}
	// the allowlist still applies to the selected model: a locked agent cannot sneak past it
	e2 := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) {
		k.AllowedModels = []string{"gpt-x"}
		k.Selection = keystore.Selection{ProfileID: "a-bot", Profiles: []keystore.Profile{{ID: "a-bot", Name: "support-bot", Mode: "specific", FixedModel: "claude-x", Locked: true}}}
	}), nil)
	rec := call(e2.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	if rec.Code != 403 || !strings.Contains(rec.Body.String(), "agent support-bot") || rec.Header().Get("x-agent") != "support-bot" {
		t.Fatalf("not allowed via a locked agent: %d %s", rec.Code, rec.Body.String())
	}
}

func TestPlatformDefaultEndsTheChain(t *testing.T) {
	e := newBudgetEnv(t, bkey(nil), func(d *Deps) { d.PlatformDefaultModel = "gpt-x" })
	rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"default","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	if rec.Code != 200 || rec.Header().Get("x-model-used") != "gpt-x" || rec.Header().Get("x-selection-reason") != "platform default" {
		t.Fatalf("%d %v", rec.Code, rec.Header())
	}
}

func TestAgentFallbackModelAnswersWhenTheSelectedModelFails(t *testing.T) {
	c := &capSink{}
	anth := &credProvider{name: "anthropic", fails: map[string]error{}}
	e := newBudgetEnv(t, selKey(func(s *keystore.Selection) { s.ProfileID = "a-free" }), func(d *Deps) {
		d.RequestLog = append(d.RequestLog, c)
		d.Providers = providers.NewRegistry(d.Providers.Get("openai"), anth)
		d.Creds = &providers.Resolver{Platform: fakeEnvCreds{"openai": "k-o", "anthropic": "k-a"}}
		m := d.Models.(fakeModels)
		m["claude-y"] = &catalog.Model{PublicName: "claude-y", Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{
			{Provider: "anthropic", ProviderModelID: "claude-y-native", Priority: 1, Enabled: true, InputPrice: 1, OutputPrice: 5}}}
	})
	e.oa.fails["k-o"] = &providers.Error{Provider: "openai", Kind: providers.KindServer, Status: 500, Message: "down"}
	rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"claude-x","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	h := rec.Header()
	if rec.Code != 200 || h.Get("x-model-used") != "claude-y" || h.Get("x-gateway-provider") != "anthropic" || h.Get("x-gateway-route-trail") != "openai=server_error,anthropic=ok" {
		t.Fatalf("fallback model: %d %v %s", rec.Code, h, rec.Body.String())
	}
	r := c.all()[len(c.all())-1]
	if r.Model != "claude-y" || r.Provider != "anthropic" || r.CostUSD <= 0 {
		t.Fatalf("logged as the fallback model with its own price: %+v", r)
	}
	// the fallback's answer is not cached under the selected model
	rec = call(e.h, "POST", "/v1/chat/completions", `{"model":"claude-x","temperature":0,"messages":[{"role":"user","content":"hi"}]}`, nil, "")
	if rec.Header().Get("x-gateway-cache") == "hit" {
		t.Fatal("no cache hit from a fallback answer")
	}
	// without the agent, no fallback model is tried
	e2 := newBudgetEnv(t, bkey(nil), nil)
	e2.oa.fails["k-o"] = &providers.Error{Provider: "openai", Kind: providers.KindServer, Status: 500, Message: "down"}
	if rec := call(e2.h, "POST", "/v1/chat/completions", `{"model":"claude-x","messages":[{"role":"user","content":"hi"}]}`, nil, ""); rec.Code == 200 {
		t.Fatal("no agent, no fallback models")
	}
}

func TestEmbeddingsDefaultSkipsChatModels(t *testing.T) {
	e := newBudgetEnv(t, selKey(func(s *keystore.Selection) { s.ProjectDefault = "gpt-x" }), func(d *Deps) {
		d.Models.(fakeModels)["emb-x"] = &catalog.Model{PublicName: "emb-x", Capabilities: catalog.Capabilities{Embeddings: true}, Routes: []catalog.Route{{Provider: "openai", ProviderModelID: "emb-x", Enabled: true}}}
		d.PlatformDefaultModel = "emb-x"
	})
	rec := call(e.h, "POST", "/v1/embeddings", `{"model":"default","input":"hi"}`, nil, "")
	if !strings.Contains(rec.Header().Get("x-selection-reason"), "platform default") {
		t.Fatalf("the chat-only project default is skipped for embeddings: %d %v %s", rec.Code, rec.Header(), rec.Body.String())
	}
}
