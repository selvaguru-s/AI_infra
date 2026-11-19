package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/bedrock"
	"github.com/selva/ai-gateway/gateway/internal/breaker"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	bedrockprov "github.com/selva/ai-gateway/gateway/internal/providers/bedrock"
)

// bedrockCreds points the platform Bedrock credential at a fake Converse endpoint (like BEDROCK_BASE_URL in dev).
type bedrockCreds struct{ base string }

func (b bedrockCreds) Get(_ context.Context, _, _, p string) (providers.Credential, bool) {
	return providers.Credential{APIKey: "bearer-" + p, BaseURL: b.base}, p == "bedrock"
}
func (b bedrockCreds) Resolve(ctx context.Context, t providers.Tenant, p string) []providers.CredChoice {
	if c, ok := b.Get(ctx, t.OrgID, t.ProjectID, p); ok {
		return []providers.CredChoice{{Cred: c, Source: providers.SourcePlatform}}
	}
	return nil
}

// Module 1.21a accept check: a plain (non-streaming) chat request through the whole gateway, to a Bedrock route,
// returns an OpenAI-shaped answer with the right usage and cost; with stream:true the same route streams (module 1.21b).
func TestBedrockChatThroughTheGateway(t *testing.T) {
	var path, auth string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path, auth = r.RequestURI, r.Header.Get("Authorization")
		w.Header().Set("x-amzn-RequestId", "br-1")
		if strings.HasSuffix(r.URL.Path, "/converse-stream") {
			w.Header().Set("Content-Type", "application/vnd.amazon.eventstream")
			for _, f := range [][]byte{
				bedrock.EventFrame("messageStart", []byte(`{"role":"assistant"}`)),
				bedrock.EventFrame("contentBlockDelta", []byte(`{"contentBlockIndex":0,"delta":{"text":"Bon"}}`)),
				bedrock.EventFrame("contentBlockDelta", []byte(`{"contentBlockIndex":0,"delta":{"text":"jour"}}`)),
				bedrock.EventFrame("messageStop", []byte(`{"stopReason":"end_turn"}`)),
				bedrock.EventFrame("metadata", []byte(`{"usage":{"inputTokens":1000,"outputTokens":100,"totalTokens":1100,"cacheReadInputTokens":200}}`)),
			} {
				_, _ = w.Write(f)
			}
			return
		}
		_, _ = w.Write([]byte(`{"output":{"message":{"role":"assistant","content":[{"text":"Bonjour"}]}},"stopReason":"end_turn",
			"usage":{"inputTokens":1000,"outputTokens":100,"totalTokens":1100,"cacheReadInputTokens":200,"cacheWriteInputTokens":0}}`))
	}))
	defer up.Close()
	route := catalog.Route{Provider: "bedrock", ProviderModelID: "us.anthropic.claude-x-v1:0", Priority: 1, Enabled: true, InputPrice: 3, OutputPrice: 15}
	d := Deps{Keys: &fakeStore{}, Providers: providers.NewRegistry(bedrockprov.New()), Creds: bedrockCreds{base: up.URL}, Breaker: breaker.New(breaker.DefaultConfig()), Log: slogJSON(&syncBuf{}),
		Models: fakeModels{"claude-x": {PublicName: "claude-x", Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{route}}}}
	h := New(d)

	rec := post(h, `{"model":"claude-x","messages":[{"role":"user","content":"salut"}]}`, goodKey)
	if rec.Code != 200 {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	var out struct {
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct{ Role, Content string }
		}
		Usage struct{ Prompt_tokens, Completion_tokens int }
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || len(out.Choices) != 1 || out.Choices[0].Message.Content != "Bonjour" || out.Choices[0].FinishReason != "stop" {
		t.Fatalf("body: %s", rec.Body)
	}
	if out.Usage.Prompt_tokens != 1200 || out.Usage.Completion_tokens != 100 { // 1000 + 200 cached: canonical prompt includes the cache read
		t.Errorf("usage: %+v", out.Usage)
	}
	// (1000 fresh + 200 cached at the input price + 100 out at 15) / 1e6 = 0.0051
	if got := rec.Header().Get("x-gateway-cost-usd"); got != "0.00510000" {
		t.Errorf("cost header = %q, want 0.00510000", got)
	}
	if rec.Header().Get("x-gateway-provider") != "bedrock" {
		t.Errorf("provider header = %q", rec.Header().Get("x-gateway-provider"))
	}
	if !strings.HasSuffix(path, "/model/us.anthropic.claude-x-v1%3A0/converse") || auth != "Bearer bearer-bedrock" {
		t.Errorf("upstream saw path=%q auth=%q", path, auth)
	}

	// the same route streams: SSE chunks that spell the answer, the usage chunk the caller asked for, then [DONE]
	rec = post(h, `{"model":"claude-x","stream":true,"stream_options":{"include_usage":true},"messages":[{"role":"user","content":"salut"}]}`, goodKey)
	if rec.Code != 200 || !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/event-stream") {
		t.Fatalf("stream: %d %s %s", rec.Code, rec.Header().Get("Content-Type"), rec.Body)
	}
	var text string
	var sawUsage bool
	for _, line := range strings.Split(rec.Body.String(), "\n") {
		data, ok := strings.CutPrefix(line, "data: ")
		if !ok || data == "[DONE]" {
			continue
		}
		var c struct {
			Choices []struct{ Delta struct{ Content string } }
			Usage   *struct{ Prompt_tokens, Completion_tokens int }
		}
		if json.Unmarshal([]byte(data), &c) != nil {
			t.Fatalf("not JSON: %s", data)
		}
		if len(c.Choices) > 0 {
			text += c.Choices[0].Delta.Content
		}
		if c.Usage != nil && c.Usage.Prompt_tokens == 1200 && c.Usage.Completion_tokens == 100 {
			sawUsage = true
		}
	}
	if text != "Bonjour" || !sawUsage || !strings.HasSuffix(strings.TrimSpace(rec.Body.String()), "[DONE]") {
		t.Errorf("text=%q usage=%v body=%s", text, sawUsage, rec.Body)
	}
	if !strings.HasSuffix(path, "/model/us.anthropic.claude-x-v1%3A0/converse-stream") {
		t.Errorf("stream path: %q", path)
	}

	// Anthropic-format callers (the Anthropic SDK, /v1/messages) are served by the same Bedrock route, plain and streaming
	rec = postMsg(h, `{"model":"claude-x","max_tokens":50,"messages":[{"role":"user","content":"salut"}]}`, nil)
	var am struct {
		Type    string
		Role    string
		Content []struct{ Type, Text string }
		Usage   struct{ Input_tokens, Output_tokens int }
	}
	if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &am) != nil || am.Type != "message" || len(am.Content) != 1 || am.Content[0].Text != "Bonjour" {
		t.Fatalf("anthropic format: %d %s", rec.Code, rec.Body)
	}
	rec = postMsg(h, `{"model":"claude-x","max_tokens":50,"stream":true,"messages":[{"role":"user","content":"salut"}]}`, nil)
	body := rec.Body.String()
	for _, want := range []string{"event: message_start", "event: content_block_delta", `"text":"Bon"`, `"text":"jour"`, "event: message_delta", "event: message_stop"} {
		if rec.Code != 200 || !strings.Contains(body, want) {
			t.Fatalf("anthropic stream is missing %q (status %d):\n%s", want, rec.Code, body)
		}
	}
}
