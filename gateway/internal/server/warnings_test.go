package server

import (
	"context"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

func TestOutputLimitWarning(t *testing.T) {
	cases := []struct {
		name, api, body string
		want            []string // substrings of the warning; nil = no warning
	}{
		{"openai: empty text, all tokens spent on reasoning", "openai",
			`{"choices":[{"finish_reason":"length","message":{"role":"assistant","content":""}}],"usage":{"completion_tokens":50,"completion_tokens_details":{"reasoning_tokens":50}}}`,
			[]string{"empty", "all 50 output tokens on reasoning", "max_tokens", "reasoning_effort"}},
		{"openai: null content", "openai",
			`{"choices":[{"finish_reason":"length","message":{"role":"assistant","content":null}}],"usage":{"completion_tokens":20,"completion_tokens_details":{"reasoning_tokens":20}}}`,
			[]string{"all 20 output tokens on reasoning"}},
		{"openai: empty without reasoning detail", "openai",
			`{"choices":[{"finish_reason":"length","message":{"content":""}}],"usage":{"completion_tokens":7}}`,
			[]string{"output limit (7 tokens)"}},
		{"openai: a normal length stop that has text is not warned about", "openai",
			`{"choices":[{"finish_reason":"length","message":{"content":"An API gateway is"}}],"usage":{"completion_tokens":50,"completion_tokens_details":{"reasoning_tokens":0}}}`, nil},
		{"openai: a tool call with no text is an answer", "openai",
			`{"choices":[{"finish_reason":"length","message":{"content":"","tool_calls":[{"id":"c"}]}}],"usage":{"completion_tokens":9}}`, nil},
		{"openai: a normal stop", "openai",
			`{"choices":[{"finish_reason":"stop","message":{"content":""}}],"usage":{"completion_tokens":1}}`, nil},
		{"openai: not json", "openai", `oops`, nil},
		{"openai: no choices", "openai", `{"choices":[]}`, nil},
		{"anthropic: max_tokens with no text", "anthropic",
			`{"type":"message","stop_reason":"max_tokens","content":[],"usage":{"output_tokens":50}}`, []string{"output limit (50 tokens)", "max_tokens"}},
		{"anthropic: empty text block", "anthropic",
			`{"stop_reason":"max_tokens","content":[{"type":"text","text":""}],"usage":{"output_tokens":50}}`, []string{"empty"}},
		{"anthropic: text present", "anthropic",
			`{"stop_reason":"max_tokens","content":[{"type":"text","text":"Hi"}],"usage":{"output_tokens":50}}`, nil},
		{"anthropic: tool use present", "anthropic",
			`{"stop_reason":"max_tokens","content":[{"type":"tool_use","id":"t"}],"usage":{"output_tokens":50}}`, nil},
		{"anthropic: end_turn", "anthropic", `{"stop_reason":"end_turn","content":[],"usage":{"output_tokens":1}}`, nil},
		{"responses: incomplete, only reasoning", "responses",
			`{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[{"type":"reasoning"}],"usage":{"output_tokens":50,"output_tokens_details":{"reasoning_tokens":50}}}`,
			[]string{"all 50 output tokens on reasoning", "max_output_tokens"}},
		{"responses: incomplete but text present", "responses",
			`{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[{"type":"message","content":[{"text":"Hi"}]}],"usage":{"output_tokens":50}}`, nil},
		{"responses: completed", "responses", `{"status":"completed","output":[{"type":"message","content":[{"text":"Hi"}]}]}`, nil},
		{"responses: a function call is an answer", "responses",
			`{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[{"type":"function_call"}],"usage":{"output_tokens":50}}`, nil},
		{"embeddings: never", "embeddings", `{"data":[]}`, nil},
	}
	for _, c := range cases {
		got := outputLimitWarning(c.api, []byte(c.body))
		if c.want == nil {
			if got != "" {
				t.Errorf("%s: no warning expected, got %q", c.name, got)
			}
			continue
		}
		if got == "" {
			t.Errorf("%s: a warning was expected", c.name)
			continue
		}
		for _, w := range c.want {
			if !strings.Contains(got, w) {
				t.Errorf("%s: warning %q should contain %q", c.name, got, w)
			}
		}
		if strings.ContainsAny(got, "\r\n") {
			t.Errorf("%s: a header value must not contain a line break: %q", c.name, got)
		}
	}
}

// bodyProvider answers every chat call with a fixed body (provider name "openai", the one the test catalog routes to).
type bodyProvider struct{ body string }

func (p bodyProvider) Name() string { return "openai" }
func (p bodyProvider) Chat(context.Context, providers.ChatCall) (*providers.ChatResult, error) {
	return &providers.ChatResult{Body: []byte(p.body), Usage: chat.Usage{PromptTokens: 10, CompletionTokens: 50}}, nil
}
func (p bodyProvider) ChatStream(context.Context, providers.ChatCall) (providers.ChatStream, error) {
	return nil, context.Canceled
}

func TestEmptyReplyAtTheOutputLimitCarriesAWarningHeader(t *testing.T) {
	const req = `{"model":"gpt-x","messages":[{"role":"user","content":"hello there"}],"max_tokens":50}`
	run := func(body string) (int, string, string) {
		e := newBudgetEnv(t, bkey(nil), func(d *Deps) { d.Providers = providers.NewRegistry(bodyProvider{body}) })
		rec := call(e.h, "POST", "/v1/chat/completions", req, nil, "")
		return rec.Code, rec.Header().Get("x-gateway-warning"), rec.Body.String()
	}
	empty := `{"id":"x","choices":[{"index":0,"message":{"role":"assistant","content":""},"finish_reason":"length"}],"usage":{"prompt_tokens":10,"completion_tokens":50,"completion_tokens_details":{"reasoning_tokens":50}}}`
	code, warn, body := run(empty)
	if code != 200 || !strings.Contains(warn, "all 50 output tokens on reasoning") || body != empty {
		t.Fatalf("an empty length stop is still a 200 with the provider's body untouched, plus the warning: %d %q %s", code, warn, body)
	}
	normal := `{"id":"x","choices":[{"index":0,"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}`
	if code, warn, _ := run(normal); code != 200 || warn != "" {
		t.Fatalf("a normal answer carries no warning: %d %q", code, warn)
	}
}
