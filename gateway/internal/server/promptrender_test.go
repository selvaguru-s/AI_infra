package server

import (
	"math"
	"strconv"
	"context"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/prompts"
)

type fakePrompts struct {
	vers  map[string]*prompts.Version // "slug|label-or-vN"
	err   error
	calls []prompts.Ref
	org   string
	proj  string
}

func (f *fakePrompts) Resolve(_ context.Context, org, project string, ref prompts.Ref) (*prompts.Version, error) {
	f.calls, f.org, f.proj = append(f.calls, ref), org, project
	if f.err != nil {
		return nil, f.err
	}
	k := ref.Slug + "|" + ref.Label
	if ref.Version > 0 {
		k = ref.Slug + "|v" + string(rune('0'+ref.Version))
	}
	if v, ok := f.vers[k]; ok {
		return v, nil
	}
	return nil, prompts.ErrNotFound
}

func promptEnv(t *testing.T, fp *fakePrompts) (bEnv, *capSink) {
	c := &capSink{}
	return newBudgetEnv(t, bkey(nil), func(d *Deps) { d.RequestLog = []reqlog.Sink{c}; d.Prompts = fp }), c
}

func TestStoredPromptIsRenderedAndLogged(t *testing.T) {
	fp := &fakePrompts{vers: map[string]*prompts.Version{
		"support|production": {PromptID: "pid-1", Version: 2, DefaultModel: "gpt-x", Params: []byte(`{"max_tokens":300}`),
			Messages: []prompts.Message{{Role: "system", Content: "Help {{customer}}."}, {Role: "user", Content: "{{question}}"}}},
	}}
	e, c := promptEnv(t, fp)
	rec := call(e.h, "POST", "/v1/chat/completions", `{"prompt":{"id":"support","variables":{"customer":"Acme","question":"Where is my order?"}}}`, nil, "")
	if rec.Code != 200 {
		t.Fatal(rec.Code, rec.Body.String())
	}
	if fp.org != "org-1" || fp.proj != "p" || fp.calls[0].Label != "production" {
		t.Fatalf("looked up in the caller's org and project with the default label: %+v %s %s", fp.calls, fp.org, fp.proj)
	}
	if rec.Header().Get("x-gateway-prompt-version") != "2" {
		t.Fatal("version header", rec.Header())
	}
	plain := call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","max_tokens":300,"messages":[{"role":"system","content":"Help Acme."},{"role":"user","content":"Where is my order?"}]}`, nil, "")
	if plain.Code != 200 {
		t.Fatal(plain.Code)
	}
	got := c.all()
	if len(got) != 2 {
		t.Fatalf("records: %d", len(got))
	}
	r, p := got[0], got[1]
	if r.PromptID != "pid-1" || r.PromptVersion != 2 || r.Model != "gpt-x" || r.MaxTokensRequested != 300 {
		t.Fatalf("log fields: %+v", r)
	}
	if r.PromptHash == "" || r.PromptHash != p.PromptHash || r.SystemHash != p.SystemHash {
		t.Fatal("a rendered prompt is exactly the equivalent plain request (same hashes)")
	}
	if p.PromptID != "" || p.PromptVersion != 0 {
		t.Fatal("plain requests carry no prompt id")
	}
}

func TestStoredPromptErrors(t *testing.T) {
	fp := &fakePrompts{vers: map[string]*prompts.Version{
		"support|production": {PromptID: "pid-1", Version: 1, DefaultModel: "gpt-x", Messages: []prompts.Message{{Role: "user", Content: "{{q}} {{who}}"}}},
	}}
	e, _ := promptEnv(t, fp)
	post := func(body string, hdr map[string]string) (int, string) {
		rec := call(e.h, "POST", "/v1/chat/completions", body, hdr, "")
		return rec.Code, rec.Body.String()
	}
	if code, b := post(`{"prompt":{"id":"support","variables":{"q":"x"}}}`, nil); code != 400 || !strings.Contains(b, "who") || !strings.Contains(b, "invalid_prompt") {
		t.Fatalf("missing variable names it: %d %s", code, b)
	}
	if code, b := post(`{"prompt":{"id":"nope","variables":{}}}`, nil); code != 404 || !strings.Contains(b, "prompt_not_found") {
		t.Fatalf("unknown prompt: %d %s", code, b)
	}
	if code, b := post(`{"prompt":"support"}`, nil); code != 400 || !strings.Contains(b, "invalid_prompt_reference") {
		t.Fatalf("bad reference: %d %s", code, b)
	}
	fp.err = prompts.ErrUnavailable
	if code, b := post(`{"prompt":{"id":"support","variables":{"q":"1","who":"2"}}}`, nil); code != 503 || !strings.Contains(b, "prompts_unavailable") {
		t.Fatalf("store down: %d %s", code, b)
	}
	fp.err = nil
	if code, _ := post(`{"messages":[{"role":"user","content":"q who"}]}`, map[string]string{"x-gateway-prompt": "support@production"}); code != 400 {
		t.Fatalf("header form reaches the same checks (variables missing): %d", code)
	}
}

func TestPromptsOffMeansUnavailableOnlyWhenUsed(t *testing.T) {
	e2 := newBudgetEnv(t, bkey(nil), nil)
	if rec := call(e2.h, "POST", "/v1/chat/completions", `{"prompt":{"id":"x"}}`, nil, ""); rec.Code != 503 {
		t.Fatalf("no store configured: %d", rec.Code)
	}
	if rec := call(e2.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`, nil, ""); rec.Code != 200 {
		t.Fatalf("ordinary requests are unaffected: %d", rec.Code)
	}
}

func TestChatResponseCarriesTheCostHeader(t *testing.T) {
	e, c := promptEnv(t, nil)
	rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	if rec.Code != 200 {
		t.Fatal(rec.Code)
	}
	got := rec.Header().Get("x-gateway-cost-usd")
	logged := c.all()
	if got == "" || len(logged) != 1 {
		t.Fatalf("header %q, records %d", got, len(logged))
	}
	v, err := strconv.ParseFloat(got, 64)
	if err != nil || math.Abs(v-logged[0].CostUSD) > 1e-8 || v <= 0 {
		t.Fatalf("the header must equal the logged cost: %q vs %v", got, logged[0].CostUSD)
	}
}
