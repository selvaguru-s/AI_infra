package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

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
// returns an OpenAI-shaped answer with the right usage and cost; a stream:true request skips the route (no streaming yet).
func TestBedrockChatThroughTheGateway(t *testing.T) {
	var path, auth string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path, auth = r.RequestURI, r.Header.Get("Authorization")
		w.Header().Set("x-amzn-RequestId", "br-1")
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

	// no streaming yet: the route is skipped for stream:true, so the caller gets a clean error, not a broken stream
	rec = post(h, `{"model":"claude-x","stream":true,"messages":[{"role":"user","content":"salut"}]}`, goodKey)
	if rec.Code == 200 {
		t.Errorf("a stream request must not be served by an adapter that cannot stream: %d %s", rec.Code, rec.Body)
	}
}
