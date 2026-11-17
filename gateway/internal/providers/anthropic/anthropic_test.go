package anthropic

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	ant "github.com/selva/ai-gateway/gateway/internal/anthropic"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

const okMsg = `{"id":"msg_01","type":"message","role":"assistant","model":"claude-haiku-5-5","content":[{"type":"text","text":"Hello"}],"stop_reason":"end_turn","stop_sequence":null,"usage":{"input_tokens":12,"output_tokens":4,"cache_read_input_tokens":8,"cache_creation_input_tokens":2}}`

type seen struct {
	path, key, version, beta, cid string
	body                          map[string]json.RawMessage
}

func upstream(t *testing.T, status int, body string, hdr map[string]string, s *seen) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s != nil {
			s.path, s.key, s.version, s.beta, s.cid = r.URL.Path, r.Header.Get("x-api-key"), r.Header.Get("anthropic-version"), r.Header.Get("anthropic-beta"), r.Header.Get("X-Client-Request-Id")
			b, _ := io.ReadAll(r.Body)
			s.body = nil
			json.Unmarshal(b, &s.body)
		}
		for k, v := range hdr {
			w.Header().Set(k, v)
		}
		w.WriteHeader(status)
		w.Write([]byte(body))
	}))
}

func chatCall(t *testing.T, url, body string, maxOut int) providers.ChatCall {
	req, err := chat.ParseChatRequest([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	return providers.ChatCall{Req: req, Route: catalog.Route{Provider: "anthropic", ProviderModelID: "claude-haiku-5-5"},
		Cred: providers.Credential{APIKey: "sk-ant-test", BaseURL: url}, RequestID: "req_1", MaxOutputTokens: maxOut}
}

const oaBody = `{"model":"claude-haiku-5-5","messages":[{"role":"system","content":"Be brief"},{"role":"user","content":"hi"}]}`

func TestChatTranslatesRequestAndResponse(t *testing.T) {
	var s seen
	srv := upstream(t, 200, okMsg, map[string]string{"request-id": "req_prov"}, &s)
	defer srv.Close()
	res, err := New().Chat(context.Background(), chatCall(t, srv.URL, oaBody, 64000))
	if err != nil {
		t.Fatal(err)
	}
	if s.path != "/v1/messages" || s.key != "sk-ant-test" || s.version != "2023-06-01" || s.cid != "req_1" || s.beta != "" {
		t.Fatalf("bad upstream request: %+v", s)
	}
	if string(s.body["model"]) != `"claude-haiku-5-5"` || string(s.body["system"]) != `"Be brief"` || string(s.body["max_tokens"]) != "8192" {
		t.Fatalf("translated body wrong (max_tokens defaults to min(model limit, 8192)): %v", s.body)
	}
	if _, has := s.body["stream"]; has {
		t.Error("must not send stream")
	}
	if res.ProviderRequestID != "req_prov" || res.Usage.PromptTokens != 22 || res.Usage.CachedTokens != 8 || res.Usage.CacheCreationTokens != 2 || res.Usage.CompletionTokens != 4 {
		t.Fatalf("usage/id wrong: %+v", res)
	}
	var out struct {
		Object  string `json:"object"`
		Choices []struct {
			Message      struct{ Content string } `json:"message"`
			FinishReason string                   `json:"finish_reason"`
		} `json:"choices"`
	}
	json.Unmarshal(res.Body, &out)
	if out.Object != "chat.completion" || out.Choices[0].Message.Content != "Hello" || out.Choices[0].FinishReason != "stop" {
		t.Fatalf("response not translated to OpenAI shape: %s", res.Body)
	}
}

func TestChatMaxTokensDefaults(t *testing.T) {
	var s seen
	srv := upstream(t, 200, okMsg, nil, &s)
	defer srv.Close()
	for _, c := range []struct {
		body   string
		maxOut int
		want   string
	}{
		{oaBody, 0, "4096"},     // unknown model limit
		{oaBody, 2000, "2000"},  // model limit below the cap
		{oaBody, 64000, "8192"}, // capped
		{`{"model":"m","max_tokens":123,"messages":[{"role":"user","content":"x"}]}`, 64000, "123"}, // caller wins
	} {
		New().Chat(context.Background(), chatCall(t, srv.URL, c.body, c.maxOut))
		if string(s.body["max_tokens"]) != c.want {
			t.Errorf("maxOut=%d: max_tokens=%s want %s", c.maxOut, s.body["max_tokens"], c.want)
		}
	}
}

func TestChatUntranslatableRequestIsCallerError(t *testing.T) {
	srv := upstream(t, 200, okMsg, nil, nil)
	defer srv.Close()
	_, err := New().Chat(context.Background(), chatCall(t, srv.URL, `{"model":"m","n":3,"messages":[{"role":"user","content":"x"}]}`, 0))
	if _, ok := err.(*chat.RequestError); !ok {
		t.Fatalf("n>1 should be a *chat.RequestError (HTTP 400), got %T %v", err, err)
	}
}

func TestMessagesNativePassthrough(t *testing.T) {
	var s seen
	srv := upstream(t, 200, okMsg, map[string]string{"request-id": "req_p2"}, &s)
	defer srv.Close()
	req, _ := ant.ParseMessagesRequest([]byte(`{"model":"claude-sonnet-5.5","max_tokens":50,"thinking":{"type":"enabled","budget_tokens":1024},
	  "system":[{"type":"text","text":"cached system","cache_control":{"type":"ephemeral"}}],"messages":[{"role":"user","content":"hi"}]}`))
	h := http.Header{}
	h.Set("anthropic-version", "2023-06-01")
	h.Set("anthropic-beta", "prompt-caching-2024-07-31")
	res, err := New().Messages(context.Background(), providers.MessagesCall{Req: req,
		Route: catalog.Route{Provider: "anthropic", ProviderModelID: "claude-sonnet-5-5"},
		Cred:  providers.Credential{APIKey: "k", BaseURL: srv.URL}, RequestID: "r", Headers: h})
	if err != nil {
		t.Fatal(err)
	}
	if string(res.Body) != okMsg {
		t.Fatal("native response must pass through byte for byte")
	}
	if string(s.body["model"]) != `"claude-sonnet-5-5"` || !strings.Contains(string(s.body["system"]), "cache_control") || !strings.Contains(string(s.body["thinking"]), "budget_tokens") {
		t.Fatalf("native request lost fields: %v", s.body)
	}
	if s.beta != "prompt-caching-2024-07-31" || s.version != "2023-06-01" {
		t.Fatalf("caller's anthropic headers must be forwarded: %+v", s)
	}
	if res.Usage.CachedTokens != 8 || res.Usage.PromptTokens != 22 || res.ProviderRequestID != "req_p2" {
		t.Fatalf("usage: %+v", res)
	}
}

func TestErrorClassification(t *testing.T) {
	cases := []struct {
		status int
		body   string
		hdr    map[string]string
		kind   providers.ErrKind
		retry  bool
		code   string
	}{
		{400, `{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens too large"}}`, nil, providers.KindBadRequest, false, "invalid_request_error"},
		{413, `{"type":"error","error":{"type":"request_too_large","message":"big"}}`, nil, providers.KindBadRequest, false, "request_too_large"},
		{401, `{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}`, nil, providers.KindAuth, false, "authentication_error"},
		{403, `{"type":"error","error":{"type":"permission_error","message":"no"}}`, nil, providers.KindAuth, false, "permission_error"},
		{404, `{"type":"error","error":{"type":"not_found_error","message":"model"}}`, nil, providers.KindServer, true, "not_found_error"},
		{429, `{"type":"error","error":{"type":"rate_limit_error","message":"slow"}}`, map[string]string{"Retry-After": "9"}, providers.KindRateLimit, true, "rate_limit_error"},
		{500, `{"type":"error","error":{"type":"api_error","message":"oops"}}`, nil, providers.KindServer, true, "api_error"},
		{529, `{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`, nil, providers.KindServer, true, "overloaded_error"},
	}
	for _, c := range cases {
		srv := upstream(t, c.status, c.body, c.hdr, nil)
		_, err := New().Chat(context.Background(), chatCall(t, srv.URL, oaBody, 0))
		req, _ := ant.ParseMessagesRequest([]byte(`{"model":"m","max_tokens":5,"messages":[{"role":"user","content":"x"}]}`))
		_, err2 := New().Messages(context.Background(), providers.MessagesCall{Req: req, Cred: providers.Credential{APIKey: "k", BaseURL: srv.URL}})
		srv.Close()
		for _, e := range []error{err, err2} {
			pe, ok := e.(*providers.Error)
			if !ok || pe.Kind != c.kind || pe.Retryable() != c.retry || pe.Code != c.code || pe.Status != c.status {
				t.Errorf("status %d: got %+v", c.status, e)
			}
		}
	}
}

func TestNetworkTimeoutAndGarbage(t *testing.T) {
	dead := httptest.NewServer(http.NotFoundHandler())
	url := dead.URL
	dead.Close()
	if _, err := New().Chat(context.Background(), chatCall(t, url, oaBody, 0)); err == nil || err.(*providers.Error).Kind != providers.KindNetwork {
		t.Fatalf("want network error, got %v", err)
	}
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { time.Sleep(300 * time.Millisecond) }))
	defer slow.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	if _, err := New().Chat(ctx, chatCall(t, slow.URL, oaBody, 0)); err == nil || err.(*providers.Error).Kind != providers.KindTimeout {
		t.Fatalf("want timeout, got %v", err)
	}
	bad := upstream(t, 200, `{"content":[]}`, nil, nil) // 200 without usage cannot be billed
	defer bad.Close()
	if _, err := New().Chat(context.Background(), chatCall(t, bad.URL, oaBody, 0)); err == nil || err.(*providers.Error).Kind != providers.KindServer {
		t.Fatalf("want server error for unusable 200, got %v", err)
	}
}

func TestAdapterAdvertisesStreamingAndNativeInterfaces(t *testing.T) {
	a := New()
	var _ providers.StreamCapable = a
	var _ providers.AnthropicNative = a
	if !a.SupportsStreaming() {
		t.Fatal("streaming is supported since 1.9")
	}
}

func TestCountTokens(t *testing.T) {
	var path, key, version, beta string
	var body map[string]json.RawMessage
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path, key, version, beta = r.URL.Path, r.Header.Get("x-api-key"), r.Header.Get("anthropic-version"), r.Header.Get("anthropic-beta")
		b, _ := io.ReadAll(r.Body)
		json.Unmarshal(b, &body)
		w.Write([]byte(`{"input_tokens":123}`))
	}))
	defer srv.Close()
	req, _ := ant.ParseCountTokensRequest([]byte(`{"model":"public","messages":[{"role":"user","content":"x"}],"temperature":1}`))
	h := http.Header{}
	h.Set("anthropic-beta", "token-counting-2024-11-01")
	out, err := New().CountTokens(context.Background(), providers.MessagesCall{Req: req,
		Route: catalog.Route{ProviderModelID: "claude-haiku-5-5"}, Cred: providers.Credential{APIKey: "k", BaseURL: srv.URL}, Headers: h})
	if err != nil || string(out) != `{"input_tokens":123}` {
		t.Fatalf("%s %v", out, err)
	}
	if path != "/v1/messages/count_tokens" || key != "k" || version != "2023-06-01" || beta != "token-counting-2024-11-01" ||
		string(body["model"]) != `"claude-haiku-5-5"` || body["temperature"] != nil || body["max_tokens"] != nil {
		t.Fatalf("request: %s %s %s %s %v", path, key, version, beta, body)
	}
	// errors are classified like every other call; a 200 without input_tokens is unusable
	for status, kind := range map[int]providers.ErrKind{400: providers.KindBadRequest, 401: providers.KindAuth, 429: providers.KindRateLimit, 529: providers.KindServer} {
		s := upstream(t, status, `{"type":"error","error":{"type":"x","message":"boom"}}`, nil, nil)
		_, err := New().CountTokens(context.Background(), providers.MessagesCall{Req: req, Cred: providers.Credential{APIKey: "k", BaseURL: s.URL}})
		s.Close()
		if pe, ok := err.(*providers.Error); !ok || pe.Kind != kind {
			t.Errorf("%d: %v", status, err)
		}
	}
	s := upstream(t, 200, `{"nope":1}`, nil, nil)
	defer s.Close()
	if _, err := New().CountTokens(context.Background(), providers.MessagesCall{Req: req, Cred: providers.Credential{APIKey: "k", BaseURL: s.URL}}); err == nil {
		t.Error("missing input_tokens must be an error")
	}
	var _ providers.TokenCounter = New()
}

// Module 3.5b: cache_control is added to a long system prompt only when the project opted in.
func TestPromptCacheAssist(t *testing.T) {
	long := strings.Repeat("You are a careful support agent. ", 200) // > 4096 chars
	mk := func(sys string) string {
		return `{"model":"claude-haiku-5-5","messages":[{"role":"system","content":` + string(mustJSON(sys)) + `},{"role":"user","content":"hi"}]}`
	}
	run := func(sys string, on bool) string {
		var s seen
		srv := upstream(t, 200, okMsg, nil, &s)
		defer srv.Close()
		c := chatCall(t, srv.URL, mk(sys), 0)
		c.PromptCache = on
		if _, err := New().Chat(context.Background(), c); err != nil {
			t.Fatal(err)
		}
		return string(s.body["system"])
	}
	if got := run(long, false); strings.Contains(got, "cache_control") {
		t.Fatalf("setting off must not add cache_control: %.80s", got)
	}
	if got := run(long, true); !strings.Contains(got, `"cache_control":{"type":"ephemeral"}`) {
		t.Fatalf("long prompt with the setting on must be marked: %.120s", got)
	}
	if got := run("Be brief.", true); strings.Contains(got, "cache_control") {
		t.Fatalf("a short prompt must not be marked: %s", got)
	}
}

func mustJSON(v any) []byte { b, _ := json.Marshal(v); return b }
