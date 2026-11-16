package openai

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// Defensive handling shared by every OpenAI-compatible provider (OpenAI, DeepSeek, Azure ...):
// some deliver failures as HTTP 200 bodies or as error chunks inside a stream.

func qCall(t *testing.T, name, url, body string) providers.ChatCall {
	t.Helper()
	req, err := chat.ParseChatRequest([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	return providers.ChatCall{Req: req, Route: catalog.Route{Provider: name, ProviderModelID: "gpt-5"},
		Cred: providers.Credential{APIKey: "k", BaseURL: url}, RequestID: "r"}
}

const qReq = `{"model":"m","messages":[{"role":"user","content":"hi"}]}`
const qStream = `{"model":"m","stream":true,"messages":[{"role":"user","content":"x"}]}`

func TestErrorInsideHTTP200(t *testing.T) {
	for _, c := range []struct {
		body string
		kind providers.ErrKind
		msg  string
	}{
		{`{"error":{"code":502,"message":"Provider returned error"}}`, providers.KindServer, "Provider returned error"},
		{`{"error":{"code":429,"message":"Rate limit exceeded"}}`, providers.KindRateLimit, "Rate limit exceeded"},
		{`{"error":{"code":402,"message":"Insufficient credits"}}`, providers.KindServer, "Insufficient credits"},
		{`{"error":{"code":400,"message":"bad param"}}`, providers.KindBadRequest, "bad param"},
		{`{"error":{"message":"no code at all"}}`, providers.KindServer, "no code at all"}, // missing code => treated as 502
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(c.body)) }))
		_, err := NewDeepSeek().Chat(context.Background(), qCall(t, "deepseek", srv.URL, qReq))
		srv.Close()
		pe, ok := err.(*providers.Error)
		if !ok || pe.Kind != c.kind || pe.Message != c.msg || pe.Provider != "deepseek" {
			t.Errorf("%s: got %+v", c.body, err)
		}
	}
}

func TestStreamErrorChunksAndCommentLines(t *testing.T) {
	// keep-alive comments some providers send must be skipped, not parsed as JSON
	ok := ": PROCESSING\n\n" +
		"data: {\"id\":\"g\",\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"\"},\"finish_reason\":null}]}\n\n" +
		": PROCESSING\n\n" +
		"data: {\"id\":\"g\",\"choices\":[{\"delta\":{\"content\":\"Hi\"},\"finish_reason\":null}]}\n\n" +
		"data: {\"id\":\"g\",\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n" +
		"data: {\"id\":\"g\",\"choices\":[],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":1,\"total_tokens\":6}}\n\n" +
		"data: [DONE]\n\n"
	srv := sseServer(t, ok, nil)
	defer srv.Close()
	st, err := New().ChatStream(context.Background(), qCall(t, "openai", srv.URL, qStream))
	if err != nil {
		t.Fatal(err)
	}
	chunks, err := drain(st)
	if err != nil || len(chunks) != 4 || chunks[3].Usage == nil || !chunks[3].UsageOnly {
		t.Fatalf("comments must be skipped: %d chunks, err=%v", len(chunks), err)
	}

	// failure mid-stream: HTTP stays 200; a chunk carries a top-level error (+ finish_reason "error")
	bad := "data: {\"id\":\"g2\",\"choices\":[{\"delta\":{\"content\":\"partial\"},\"finish_reason\":null}]}\n\n" +
		"data: {\"id\":\"g2\",\"error\":{\"code\":502,\"message\":\"Upstream provider failed\"},\"choices\":[{\"index\":0,\"delta\":{\"content\":\"\"},\"finish_reason\":\"error\"}]}\n\n"
	srv2 := sseServer(t, bad, nil)
	defer srv2.Close()
	st2, _ := New().ChatStream(context.Background(), qCall(t, "openai", srv2.URL, qStream))
	chunks, err = drain(st2)
	if pe, isPE := err.(*providers.Error); len(chunks) != 1 || !isPE || pe.Kind != providers.KindServer || !pe.Retryable() || pe.Message != "Upstream provider failed" {
		t.Fatalf("want 1 chunk then a retryable server error, got %d %v", len(chunks), err)
	}

	// finish_reason "error" without an error object is still a failure, never a clean end
	srv3 := sseServer(t, "data: {\"choices\":[{\"delta\":{\"content\":\"x\"},\"finish_reason\":null}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"error\"}]}\n\n", nil)
	defer srv3.Close()
	st3, _ := New().ChatStream(context.Background(), qCall(t, "openai", srv3.URL, qStream))
	if _, err := drain(st3); err == nil {
		t.Fatal("finish_reason=error must fail the stream")
	}
	// content that merely MENTIONS the word error is not an error
	srv4 := sseServer(t, "data: {\"choices\":[{\"delta\":{\"content\":\"the \\\"error\\\" key\"},\"finish_reason\":null}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n", nil)
	defer srv4.Close()
	st4, _ := New().ChatStream(context.Background(), qCall(t, "openai", srv4.URL, qStream))
	if chunks, err := drain(st4); err != nil || len(chunks) != 2 {
		t.Fatalf("content mentioning 'error' must pass through: %d %v", len(chunks), err)
	}
}

// ---------- Azure specifics ----------

func TestAzureURLShapesAndAuthHeader(t *testing.T) {
	var path, query, key, authz, body string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path, query, key, authz = r.URL.Path, r.URL.RawQuery, r.Header.Get("api-key"), r.Header.Get("Authorization")
		b := make([]byte, 4096)
		n, _ := r.Body.Read(b)
		body = string(b[:n])
		w.Write([]byte(`{"id":"x","choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`))
	}))
	defer srv.Close()
	call := qCall(t, "azure-openai", srv.URL+"/", `{"model":"public","max_tokens":9,"messages":[{"role":"user","content":"hi"}]}`)
	call.Route.ProviderModelID = "my deployment/1" // deployment names are owner-chosen: must be path-escaped

	if _, err := NewAzure("").Chat(context.Background(), call); err != nil {
		t.Fatal(err)
	}
	if path != "/openai/v1/chat/completions" || query != "" || key != "k" || authz != "" {
		t.Errorf("v1: path=%s query=%s api-key=%q authorization=%q", path, query, key, authz)
	}
	if !strings.Contains(body, `"model":"my deployment/1"`) || !strings.Contains(body, `"max_tokens":9`) {
		t.Errorf("v1 body: the deployment goes in the model field (max_tokens kept for non-reasoning names): %s", body)
	}

	if _, err := NewAzure("2024-10-21").Chat(context.Background(), call); err != nil {
		t.Fatal(err)
	}
	if path != "/openai/deployments/my deployment/1/chat/completions" || query != "api-version=2024-10-21" {
		t.Errorf("classic: path=%s query=%s", path, query)
	}

	// reasoning-style deployment names get max_completion_tokens, as on OpenAI
	call.Route.ProviderModelID = "gpt-5-mini"
	NewAzure("").Chat(context.Background(), call)
	if !strings.Contains(body, `"max_completion_tokens":9`) || strings.Contains(body, `"max_tokens"`) {
		t.Errorf("gpt-5 deployments need max_completion_tokens: %s", body)
	}
}

func TestAzureWithoutEndpointIsOurConfigurationError(t *testing.T) {
	call := qCall(t, "azure-openai", "", qReq) // no BaseURL and Azure has no default endpoint
	_, err := NewAzure("").Chat(context.Background(), call)
	if pe, ok := err.(*providers.Error); !ok || pe.Kind != providers.KindAuth || !strings.Contains(pe.Message, "BASE_URL") {
		t.Fatalf("want an auth-class configuration error, got %v", err)
	}
	if _, err := NewAzure("").ChatStream(context.Background(), qCall(t, "azure-openai", "", qStream)); err == nil {
		t.Fatal("stream must fail the same way")
	}
}

func TestAzureContentFilterBehavior(t *testing.T) {
	// a filtered PROMPT is a 400 with code content_filter: the caller's problem, passed through
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(400)
		w.Write([]byte(`{"error":{"code":"content_filter","message":"The response was filtered due to the prompt triggering Azure OpenAI's content management policy.","innererror":{"code":"ResponsibleAIPolicyViolation"}}}`))
	}))
	defer srv.Close()
	_, err := NewAzure("").Chat(context.Background(), qCall(t, "azure-openai", srv.URL, qReq))
	if pe, ok := err.(*providers.Error); !ok || pe.Kind != providers.KindBadRequest || pe.Code != "content_filter" || pe.Retryable() {
		t.Fatalf("got %+v", err)
	}
	// Azure streams start with a chunk that has EMPTY choices (prompt_filter_results): dropped, so callers get an
	// OpenAI-shaped stream (clients reading choices[0] would crash on it)
	azStream := "data: {\"id\":\"\",\"choices\":[],\"created\":0,\"model\":\"\",\"object\":\"\",\"prompt_filter_results\":[{\"prompt_index\":0}]}\n\n" +
		"data: {\"id\":\"c\",\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"\"},\"finish_reason\":null}]}\n\n" +
		"data: {\"id\":\"c\",\"choices\":[{\"delta\":{\"content\":\"Hi\"},\"finish_reason\":null}]}\n\n" +
		"data: {\"id\":\"c\",\"choices\":[{\"delta\":{},\"finish_reason\":\"content_filter\"}]}\n\n" +
		"data: {\"id\":\"c\",\"choices\":[],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":1,\"total_tokens\":4}}\n\ndata: [DONE]\n\n"
	srv2 := sseServer(t, azStream, nil)
	defer srv2.Close()
	st, _ := NewAzure("").ChatStream(context.Background(), qCall(t, "azure-openai", srv2.URL, qStream))
	chunks, err := drain(st)
	if err != nil || len(chunks) != 4 {
		t.Fatalf("got %d chunks, err %v", len(chunks), err)
	}
	if bytes.Contains(chunks[0].Data, []byte("prompt_filter_results")) || chunks[0].UsageOnly || chunks[0].Usage != nil {
		t.Error("the leading empty-choices prompt_filter chunk is dropped and the role chunk comes first")
	}
	if !chunks[3].UsageOnly || chunks[3].Usage.PromptTokens != 3 {
		t.Error("final usage chunk")
	}
}
