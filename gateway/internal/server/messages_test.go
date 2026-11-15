package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// nativeProvider speaks Anthropic natively (implements providers.AnthropicNative as well).
type nativeProvider struct {
	fakeProvider
	msgCalls  []providers.MessagesCall
	msgRes    *providers.MessagesResult
	msgErr    error
	msgStream *fakeStream
	msgStrErr error
}

func (n *nativeProvider) MessagesStream(ctx context.Context, c providers.MessagesCall) (providers.ChatStream, error) {
	n.msgCalls = append(n.msgCalls, c)
	if n.msgStrErr != nil {
		return nil, n.msgStrErr
	}
	n.msgStream.ctx = ctx
	return n.msgStream, nil
}

func (n *nativeProvider) Messages(ctx context.Context, c providers.MessagesCall) (*providers.MessagesResult, error) {
	n.msgCalls = append(n.msgCalls, c)
	return n.msgRes, n.msgErr
}

func slogJSON(w io.Writer) *slog.Logger { return slog.New(slog.NewJSONHandler(w, nil)) }

func msgEnv(provs ...providers.Provider) http.Handler { return New(msgEnvDeps(provs...)) }

func msgEnvDeps(provs ...providers.Provider) Deps {
	haiku := catalog.Route{Provider: "anthropic", ProviderModelID: "claude-haiku-5-5", Priority: 1, Enabled: true, InputPrice: 1, OutputPrice: 5}
	gpt := catalog.Route{Provider: "openai", ProviderModelID: "gpt-5-mini", Priority: 1, Enabled: true, InputPrice: 2, OutputPrice: 10}
	maxOut := 64000
	models := fakeModels{
		"claude-haiku-5-5":       {PublicName: "claude-haiku-5-5", MaxOutputTokens: &maxOut, Capabilities: catalog.Capabilities{Chat: true, Tools: true, Vision: true}, Routes: []catalog.Route{haiku}},
		"gpt-5-mini":             {PublicName: "gpt-5-mini", Capabilities: catalog.Capabilities{Chat: true, Tools: true, Vision: true}, Routes: []catalog.Route{gpt}},
		"deepseek-chat":          {PublicName: "deepseek-chat", Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{{Provider: "openai", ProviderModelID: "deepseek-chat", Priority: 1, Enabled: true}}},
		"text-embedding-3-small": {PublicName: "text-embedding-3-small", Capabilities: catalog.Capabilities{Embeddings: true}, Routes: []catalog.Route{gpt}},
	}
	return Deps{Keys: &fakeStore{}, Models: models, Providers: providers.NewRegistry(provs...),
		Creds: fakeCreds{"openai": true, "anthropic": true}, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
}

func postMsg(h http.Handler, body string, hdr map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "/v1/messages", strings.NewReader(body))
	req.Header.Set("x-api-key", goodKey) // Anthropic style auth
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func antErrBody(t *testing.T, rec *httptest.ResponseRecorder) (typ, msg string) {
	t.Helper()
	var e struct {
		Type      string `json:"type"`
		RequestID string `json:"request_id"`
		Error     struct{ Type, Message string }
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &e); err != nil || e.Type != "error" {
		t.Fatalf("not an Anthropic error body: %s", rec.Body)
	}
	if e.RequestID != rec.Header().Get("x-request-id") {
		t.Errorf("request_id missing from Anthropic error body: %s", rec.Body)
	}
	return e.Error.Type, e.Error.Message
}

const antMsg = `{"model":"claude-haiku-5-5","max_tokens":50,"messages":[{"role":"user","content":"hi"}]}`

func TestMessagesNativeRoutePassesThroughUntouched(t *testing.T) {
	const native = `{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"text","text":"hi"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}`
	p := &nativeProvider{fakeProvider: fakeProvider{name: "anthropic"},
		msgRes: &providers.MessagesResult{Body: []byte(native), Usage: chat.Usage{PromptTokens: 1000, CompletionTokens: 500, CachedTokens: 400}, ProviderRequestID: "p1"}}
	rec := postMsg(msgEnv(p), `{"model":"claude-haiku-5-5","max_tokens":50,"thinking":{"type":"enabled","budget_tokens":1024},
	  "system":[{"type":"text","text":"x","cache_control":{"type":"ephemeral"}}],"messages":[{"role":"user","content":[{"type":"document","source":{}}]}]}`,
		map[string]string{"anthropic-version": "2023-06-01", "anthropic-beta": "prompt-caching-2024-07-31", "x-evil": "1", "Authorization": ""})
	if rec.Code != 200 || rec.Body.String() != native {
		t.Fatalf("native passthrough failed: %d %s", rec.Code, rec.Body)
	}
	if len(p.msgCalls) != 1 || len(p.calls) != 0 {
		t.Fatalf("must use Messages, not Chat: %d/%d", len(p.msgCalls), len(p.calls))
	}
	c := p.msgCalls[0]
	if c.Headers.Get("anthropic-beta") != "prompt-caching-2024-07-31" || c.Headers.Get("anthropic-version") != "2023-06-01" || c.Headers.Get("x-evil") != "" {
		t.Errorf("only anthropic-version/beta are forwarded: %v", c.Headers)
	}
	if !strings.Contains(string(c.Req.Raw["system"]), "cache_control") || c.Route.ProviderModelID != "claude-haiku-5-5" {
		t.Error("raw request (cache_control, thinking, even unsupported blocks) must reach Anthropic as sent")
	}
	if rec.Header().Get("x-model-used") != "claude-haiku-5-5" || rec.Header().Get("x-gateway-provider") != "anthropic" {
		t.Errorf("route headers: %v", rec.Header())
	}
}

func TestMessagesTranslatedForOpenAIProvider(t *testing.T) {
	p := &fakeProvider{name: "openai", res: &providers.ChatResult{
		Body: []byte(`{"id":"chatcmpl-1","choices":[{"message":{"role":"assistant","content":"Paris is sunny","tool_calls":[{"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Paris\"}"}}]},"finish_reason":"tool_calls"}],
		  "usage":{"prompt_tokens":100,"completion_tokens":7,"total_tokens":107,"prompt_tokens_details":{"cached_tokens":40}}}`),
		Usage: chat.Usage{PromptTokens: 100, CompletionTokens: 7, CachedTokens: 40}}}
	rec := postMsg(msgEnv(p), `{"model":"gpt-5-mini","max_tokens":99,"system":"Be brief","stop_sequences":["END"],
	  "tools":[{"name":"get_weather","description":"w","input_schema":{"type":"object","properties":{"city":{"type":"string"}}}}],
	  "messages":[{"role":"user","content":"weather?"}]}`, map[string]string{"anthropic-version": "2023-06-01"})
	if rec.Code != 200 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	// what the OpenAI provider received: canonical OpenAI request
	c := p.calls[0]
	var msgs []map[string]any
	json.Unmarshal(c.Req.Raw["messages"], &msgs)
	if len(msgs) != 2 || msgs[0]["role"] != "system" || msgs[0]["content"] != "Be brief" || msgs[1]["content"] != "weather?" ||
		string(c.Req.Raw["max_tokens"]) != "99" || string(c.Req.Raw["stop"]) != `["END"]` || !c.Req.HasTools() {
		t.Fatalf("provider got wrong canonical request: %s", c.Req.Body("x"))
	}
	if c.Route.ProviderModelID != "gpt-5-mini" {
		t.Error("wrong route")
	}
	// what the caller got: an Anthropic message
	var out struct {
		Type, Role, Model, StopReason string `json:"-"`
	}
	_ = out
	var m map[string]any
	json.Unmarshal(rec.Body.Bytes(), &m)
	content := m["content"].([]any)
	tu := content[1].(map[string]any)
	usage := m["usage"].(map[string]any)
	if m["type"] != "message" || m["role"] != "assistant" || m["model"] != "gpt-5-mini" || m["stop_reason"] != "tool_use" ||
		content[0].(map[string]any)["text"] != "Paris is sunny" || tu["type"] != "tool_use" || tu["name"] != "get_weather" ||
		tu["input"].(map[string]any)["city"] != "Paris" || usage["input_tokens"] != float64(60) || usage["cache_read_input_tokens"] != float64(40) {
		t.Fatalf("response not a correct Anthropic message: %s", rec.Body)
	}
}

func TestMessagesClientErrorsUseAnthropicShape(t *testing.T) {
	h := msgEnv(&fakeProvider{name: "openai", res: &providers.ChatResult{}})
	cases := []struct {
		name, body string
		status     int
		typ        string
	}{
		{"bad json", `{`, 400, "invalid_request_error"},
		{"no max_tokens", `{"model":"gpt-5-mini","messages":[{"role":"user","content":"x"}]}`, 400, "invalid_request_error"},
		{"unknown model", `{"model":"nope","max_tokens":5,"messages":[{"role":"user","content":"x"}]}`, 404, "not_found_error"},
		{"embedding model", `{"model":"text-embedding-3-small","max_tokens":5,"messages":[{"role":"user","content":"x"}]}`, 400, "invalid_request_error"},
		{"vision on text model", `{"model":"deepseek-chat","max_tokens":5,"messages":[{"role":"user","content":[{"type":"image","source":{"type":"url","url":"http://x"}}]}]}`, 400, "invalid_request_error"},
		{"untranslatable block", `{"model":"gpt-5-mini","max_tokens":5,"messages":[{"role":"user","content":[{"type":"document","source":{}}]}]}`, 400, "invalid_request_error"},
		{"server tool", `{"model":"gpt-5-mini","max_tokens":5,"tools":[{"type":"web_search_20250305","name":"s"}],"messages":[{"role":"user","content":"x"}]}`, 400, "invalid_request_error"},
		{"untranslatable block when streaming", `{"model":"gpt-5-mini","max_tokens":5,"stream":true,"messages":[{"role":"user","content":[{"type":"document","source":{}}]}]}`, 400, "invalid_request_error"},
	}
	for _, c := range cases {
		rec := postMsg(h, c.body, nil)
		typ, msg := antErrBody(t, rec)
		if rec.Code != c.status || typ != c.typ || msg == "" {
			t.Errorf("%s: got %d %s %q", c.name, rec.Code, typ, msg)
		}
	}
	// auth failures also use the Anthropic shape on this path
	req := httptest.NewRequest("POST", "/v1/messages", strings.NewReader(antMsg))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if typ, _ := antErrBody(t, rec); rec.Code != 401 || typ != "authentication_error" {
		t.Errorf("auth error: %d %s", rec.Code, rec.Body)
	}
}

func TestMessagesProviderErrorMapping(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		status int
		typ    string
	}{
		{"400 passthrough", &providers.Error{Provider: "anthropic", Kind: providers.KindBadRequest, Status: 400, Message: "max_tokens too large"}, 400, "invalid_request_error"},
		{"429", &providers.Error{Provider: "anthropic", Kind: providers.KindRateLimit, Status: 429, Message: "slow", RetryAfter: 4 * time.Second}, 429, "rate_limit_error"},
		{"our key rejected", &providers.Error{Provider: "anthropic", Kind: providers.KindAuth, Status: 401, Message: "invalid x-api-key sk-ant-SECRET"}, 502, "api_error"},
		{"overloaded", &providers.Error{Provider: "anthropic", Kind: providers.KindServer, Status: 529, Message: "Overloaded"}, 502, "api_error"},
		{"timeout", &providers.Error{Provider: "anthropic", Kind: providers.KindTimeout, Message: "t"}, 504, "api_error"},
	}
	for _, c := range cases {
		p := &nativeProvider{fakeProvider: fakeProvider{name: "anthropic"}, msgErr: c.err}
		rec := postMsg(msgEnv(p), antMsg, nil)
		typ, _ := antErrBody(t, rec)
		if rec.Code != c.status || typ != c.typ {
			t.Errorf("%s: got %d %s", c.name, rec.Code, rec.Body)
		}
		if strings.Contains(rec.Body.String(), "SECRET") {
			t.Errorf("%s: leaked provider text", c.name)
		}
		if c.status == 429 && rec.Header().Get("Retry-After") != "4" {
			t.Error("Retry-After lost")
		}
	}
}

func TestMessagesNoUsableRoute(t *testing.T) {
	p := &nativeProvider{fakeProvider: fakeProvider{name: "anthropic"}}
	h := New(Deps{Keys: &fakeStore{}, Providers: providers.NewRegistry(p), Creds: fakeCreds{}, // no credentials at all
		Models: fakeModels{"claude-haiku-5-5": {PublicName: "claude-haiku-5-5", Capabilities: catalog.Capabilities{Chat: true},
			Routes: []catalog.Route{{Provider: "anthropic", ProviderModelID: "x", Priority: 1, Enabled: true}}}},
		Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
	rec := postMsg(h, antMsg, nil)
	typ, _ := antErrBody(t, rec)
	if rec.Code != 503 || typ != "overloaded_error" || rec.Header().Get("Retry-After") == "" {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
}

func TestStreamRequestsSkipRoutesThatCannotStream(t *testing.T) {
	// anthropic adapter cannot stream yet (1.9): a model with only that route has no usable route for stream:true
	ns := &noStreamProvider{nativeProvider: nativeProvider{fakeProvider: fakeProvider{name: "anthropic"}}}
	h := msgEnv(ns)
	rec := post(h, `{"model":"claude-haiku-5-5","stream":true,"messages":[{"role":"user","content":"x"}]}`, goodKey)
	if rec.Code != 503 {
		t.Fatalf("want 503 (no streaming-capable route), got %d %s", rec.Code, rec.Body)
	}
}

type noStreamProvider struct{ nativeProvider }

func (n *noStreamProvider) SupportsStreaming() bool { return false }

func TestChatCompletionsToAnthropicBackedModel(t *testing.T) {
	p := &fakeProvider{name: "anthropic", res: &providers.ChatResult{Body: []byte(`{"id":"x","choices":[]}`), Usage: chat.Usage{PromptTokens: 10, CompletionTokens: 5}}}
	rec := post(msgEnv(p), `{"model":"claude-haiku-5-5","messages":[{"role":"user","content":"hi"}]}`, goodKey)
	if rec.Code != 200 || p.calls[0].MaxOutputTokens != 64000 {
		t.Fatalf("OpenAI-format call to a Claude model: %d, MaxOutputTokens=%d (catalog limit must reach the adapter)", rec.Code, p.calls[0].MaxOutputTokens)
	}
}

func TestProviderSideRequestErrorBecomes400(t *testing.T) {
	// e.g. the Anthropic adapter refusing n>1 returns a *chat.RequestError, which must be a 400 and not a 502
	p := &fakeProvider{name: "anthropic", err: &chat.RequestError{Msg: "n > 1 is not supported for this model"}}
	rec := post(msgEnv(p), `{"model":"claude-haiku-5-5","n":2,"messages":[{"role":"user","content":"hi"}]}`, goodKey)
	if e := errBody(t, rec); rec.Code != 400 || !strings.Contains(e["message"].(string), "n > 1") {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
}
