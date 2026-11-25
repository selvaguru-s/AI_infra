package openai

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

func call(t *testing.T, baseURL, pmid, body string) providers.ChatCall {
	t.Helper()
	req, err := chat.ParseChatRequest([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	return providers.ChatCall{Req: req, Route: catalog.Route{Provider: "openai", ProviderModelID: pmid},
		Cred: providers.Credential{APIKey: "sk-test", BaseURL: baseURL}, RequestID: "req_abc"}
}

const okBody = `{"id":"c1","object":"chat.completion","model":"gpt-5-mini-2026","choices":[{"index":0,"message":{"role":"assistant","content":"hello"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":3,"total_tokens":13,"prompt_tokens_details":{"cached_tokens":4}}}`

func TestChatSuccessAndRequestShape(t *testing.T) {
	var gotPath, gotAuth, gotCID string
	var gotBody map[string]json.RawMessage
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotAuth, gotCID = r.URL.Path, r.Header.Get("Authorization"), r.Header.Get("X-Client-Request-Id")
		b, _ := io.ReadAll(r.Body)
		json.Unmarshal(b, &gotBody)
		w.Header().Set("x-request-id", "prov-123")
		w.Write([]byte(okBody))
	}))
	defer srv.Close()

	res, err := New().Chat(context.Background(), call(t, srv.URL, "gpt-5-mini", `{"model":"claude-x","messages":[{"role":"user","content":"hi"}],"temperature":0.3,"new_param":true}`))
	if err != nil {
		t.Fatal(err)
	}
	if gotPath != "/v1/chat/completions" || gotAuth != "Bearer sk-test" || gotCID != "req_abc" {
		t.Fatalf("bad upstream request: %s %s %s", gotPath, gotAuth, gotCID)
	}
	if string(gotBody["model"]) != `"gpt-5-mini"` || string(gotBody["temperature"]) != "0.3" || string(gotBody["new_param"]) != "true" {
		t.Fatalf("model must be the provider id and other fields untouched: %v", gotBody)
	}
	if res.Usage.PromptTokens != 10 || res.Usage.CompletionTokens != 3 || res.Usage.CachedTokens != 4 || res.ProviderRequestID != "prov-123" {
		t.Fatalf("bad result: %+v", res)
	}
	if string(res.Body) != okBody {
		t.Fatal("response body must be passed through byte for byte")
	}
}

func TestMaxTokensTranslation(t *testing.T) {
	var got map[string]json.RawMessage
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = nil
		json.Unmarshal(b, &got)
		w.Write([]byte(okBody))
	}))
	defer srv.Close()
	body := `{"model":"m","messages":[{"role":"user","content":"x"}],"max_tokens":77}`
	New().Chat(context.Background(), call(t, srv.URL, "gpt-5", body))
	if _, has := got["max_tokens"]; has || string(got["max_completion_tokens"]) != "77" {
		t.Fatalf("gpt-5 needs max_completion_tokens: %v", got)
	}
	New().Chat(context.Background(), call(t, srv.URL, "gpt-4o", body))
	if string(got["max_tokens"]) != "77" || got["max_completion_tokens"] != nil {
		t.Fatalf("older models keep max_tokens: %v", got)
	}
	both := `{"model":"m","messages":[{"role":"user","content":"x"}],"max_tokens":77,"max_completion_tokens":5}`
	New().Chat(context.Background(), call(t, srv.URL, "gpt-5", both))
	if string(got["max_completion_tokens"]) != "5" {
		t.Fatalf("explicit max_completion_tokens must win: %v", got)
	}
}

func TestErrorClassification(t *testing.T) {
	cases := []struct {
		status    int
		body      string
		hdr       map[string]string
		kind      providers.ErrKind
		retryable bool
		msg       string
	}{
		{400, `{"error":{"message":"bad prompt","code":"invalid_prompt"}}`, nil, providers.KindBadRequest, false, "bad prompt"},
		{413, `{"error":{"message":"too big"}}`, nil, providers.KindBadRequest, false, "too big"},
		{422, `{"error":{"message":"nope"}}`, nil, providers.KindBadRequest, false, "nope"},
		{401, `{"error":{"message":"bad key"}}`, nil, providers.KindAuth, false, "bad key"},
		{403, `{"error":{"message":"forbidden"}}`, nil, providers.KindAuth, false, "forbidden"},
		{429, `{"error":{"message":"slow","code":"rate_limit_exceeded"}}`, map[string]string{"Retry-After": "7"}, providers.KindRateLimit, true, "slow"},
		{404, `{"error":{"message":"model gone"}}`, nil, providers.KindServer, true, "model gone"},
		{500, `{"error":{"message":"oops"}}`, nil, providers.KindServer, true, "oops"},
		{503, `<html>bad gateway</html>`, nil, providers.KindServer, true, "provider returned HTTP 503"},
		{408, `{}`, nil, providers.KindTimeout, true, "provider returned HTTP 408"},
	}
	for _, c := range cases {
		c := c
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			for k, v := range c.hdr {
				w.Header().Set(k, v)
			}
			w.WriteHeader(c.status)
			w.Write([]byte(c.body))
		}))
		_, err := New().Chat(context.Background(), call(t, srv.URL, "gpt-5", `{"model":"m","messages":[{"role":"user","content":"x"}]}`))
		srv.Close()
		pe, ok := err.(*providers.Error)
		if !ok {
			t.Fatalf("status %d: want *providers.Error, got %T %v", c.status, err, err)
		}
		if pe.Kind != c.kind || pe.Retryable() != c.retryable || pe.Message != c.msg || pe.Status != c.status {
			t.Errorf("status %d: got kind=%d retry=%v msg=%q", c.status, pe.Kind, pe.Retryable(), pe.Message)
		}
		if c.status == 429 && pe.RetryAfter != 7*time.Second {
			t.Errorf("Retry-After not parsed: %v", pe.RetryAfter)
		}
		if c.status == 400 && pe.Code != "invalid_prompt" {
			t.Errorf("code not captured: %q", pe.Code)
		}
	}
}

func TestNetworkAndTimeoutErrors(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	dead := srv.URL
	srv.Close()
	_, err := New().Chat(context.Background(), call(t, dead, "gpt-5", `{"model":"m","messages":[{"role":"user","content":"x"}]}`))
	if pe, ok := err.(*providers.Error); !ok || pe.Kind != providers.KindNetwork || !pe.Retryable() {
		t.Fatalf("connection refused should be a retryable network error, got %v", err)
	}

	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { time.Sleep(300 * time.Millisecond) }))
	defer slow.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, err = New().Chat(ctx, call(t, slow.URL, "gpt-5", `{"model":"m","messages":[{"role":"user","content":"x"}]}`))
	if pe, ok := err.(*providers.Error); !ok || pe.Kind != providers.KindTimeout || !pe.Retryable() {
		t.Fatalf("deadline should be a retryable timeout, got %v", err)
	}
}

func TestUnreadableSuccessBodyIsServerError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(`{"choices":[]}`)) }))
	defer srv.Close()
	_, err := New().Chat(context.Background(), call(t, srv.URL, "gpt-5", `{"model":"m","messages":[{"role":"user","content":"x"}]}`))
	if pe, ok := err.(*providers.Error); !ok || pe.Kind != providers.KindServer {
		t.Fatalf("a 200 without usage cannot be billed; want KindServer, got %v", err)
	}
}

func TestNewAzureNamedUsesItsOwnProviderIDAndTheSameWireFormat(t *testing.T) {
	a, b := NewAzure("2024-10-21"), NewAzureNamed("azure-eastus2", "2024-10-21")
	if a.Name() != "azure-openai" || b.Name() != "azure-eastus2" {
		t.Fatalf("names: %s %s", a.Name(), b.Name())
	}
	if a.urlFor("https://x", "gpt-5", "chat/completions") != b.urlFor("https://x", "gpt-5", "chat/completions") || b.authHeader != "api-key" {
		t.Error("a named Azure resource must speak exactly the Azure wire format")
	}
}

// R1: the real Azure resource rejected max_tokens for gpt-6-sol, which the old prefix list did not know.
func TestUsesCompletionTokensByFamily(t *testing.T) {
	for model, want := range map[string]bool{
		"gpt-5": true, "gpt-5-mini": true, "gpt-5.2-chat": true, "gpt-6-sol": true, "gpt-10-x": true, "o1": true, "o3-mini": true, "o4-mini": true,
		"gpt-4o": false, "gpt-4.1": false, "gpt-4.1-mini": false, "gpt-4": false, "gpt-35-turbo": false, "gpt-oss-120b": false,
		"DeepSeek-V3.2": false, "Kimi-K2.6": false, "llama-4-maverick": false, "omni-moderation-latest": false, "text-embedding-3-small": false, "": false,
	} {
		if got := usesCompletionTokens(model); got != want {
			t.Errorf("usesCompletionTokens(%q) = %v, want %v", model, got, want)
		}
	}
}
