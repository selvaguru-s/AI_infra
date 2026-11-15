package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	ant "github.com/selva/ai-gateway/gateway/internal/anthropic"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// embedProvider implements providers.Embedder (and TokenCounter when counter is set).
type embedProvider struct {
	fakeProvider
	supports bool
	calls2   []providers.EmbeddingsCall
	res      *providers.EmbeddingsResult
	err      error
}

func (e *embedProvider) SupportsEmbeddings() bool { return e.supports }
func (e *embedProvider) Embeddings(ctx context.Context, c providers.EmbeddingsCall) (*providers.EmbeddingsResult, error) {
	e.calls2 = append(e.calls2, c)
	return e.res, e.err
}

type counterProvider struct {
	nativeProvider
	body  []byte
	err   error
	calls []providers.MessagesCall
}

func (c *counterProvider) CountTokens(ctx context.Context, call providers.MessagesCall) ([]byte, error) {
	c.calls = append(c.calls, call)
	return c.body, c.err
}

func embedEnv(logs io.Writer, provs ...providers.Provider) http.Handler {
	emb := catalog.Route{Provider: "openai", ProviderModelID: "text-embedding-3-small", Priority: 1, Enabled: true, InputPrice: 0.02}
	models := fakeModels{
		"text-embedding-3-small": {PublicName: "text-embedding-3-small", Capabilities: catalog.Capabilities{Embeddings: true}, Routes: []catalog.Route{
			{Provider: "deepseek", ProviderModelID: "nope", Priority: 0, Enabled: true}, emb}},
		"gpt-5-mini":       {PublicName: "gpt-5-mini", Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{emb}},
		"claude-haiku-5-5": {PublicName: "claude-haiku-5-5", Capabilities: catalog.Capabilities{Chat: true, Tools: true, Vision: true}, Routes: []catalog.Route{{Provider: "anthropic", ProviderModelID: "claude-haiku-5-5", Priority: 1, Enabled: true}}},
	}
	return New(Deps{Keys: &fakeStore{}, Models: models, Providers: providers.NewRegistry(provs...),
		Creds: fakeCreds{"openai": true, "deepseek": true, "anthropic": true}, Log: slog.New(slog.NewJSONHandler(logs, nil))})
}

func postTo(h http.Handler, path, body string, hdr map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+goodKey)
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

const embBody = `{"model":"text-embedding-3-small","input":["hello","world"],"dimensions":256}`

func TestEmbeddingsSuccessSkipsRoutesThatCannotEmbed(t *testing.T) {
	good := &embedProvider{fakeProvider: fakeProvider{name: "openai"}, supports: true,
		res: &providers.EmbeddingsResult{Body: []byte(`{"object":"list","data":[{"object":"embedding","index":0,"embedding":[0.1]}],"usage":{"prompt_tokens":5000,"total_tokens":5000}}`),
			Usage: chat.Usage{PromptTokens: 5000, TotalTokens: 5000}, ProviderRequestID: "p9"}}
	noEmb := &embedProvider{fakeProvider: fakeProvider{name: "deepseek"}, supports: false} // priority 0 route comes first but cannot embed
	var logs syncBuf
	rec := postTo(embedEnv(&logs, good, noEmb), "/v1/embeddings", embBody, nil)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"embedding":[0.1]`) {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if len(noEmb.calls2) != 0 || len(good.calls2) != 1 || good.calls2[0].Route.ProviderModelID != "text-embedding-3-small" || string(good.calls2[0].Req.Raw["dimensions"]) != "256" {
		t.Fatalf("routing/pass-through wrong: %+v", good.calls2)
	}
	if rec.Header().Get("x-model-used") != "text-embedding-3-small" || rec.Header().Get("x-gateway-provider") != "openai" {
		t.Errorf("headers: %v", rec.Header())
	}
	// 5000 tokens * $0.02 / 1M = $0.0001
	if !strings.Contains(logs.String(), `"api":"embeddings"`) || !strings.Contains(logs.String(), `"cost_usd":0.0001`) {
		t.Fatalf("cost log: %s", logs.String())
	}
}

func TestEmbeddingsClientErrors(t *testing.T) {
	h := embedEnv(io.Discard, &embedProvider{fakeProvider: fakeProvider{name: "openai"}, supports: true, res: &providers.EmbeddingsResult{}})
	for name, c := range map[string]struct {
		body   string
		status int
		code   string
	}{
		"bad json":        {`{`, 400, "invalid_request"},
		"no model":        {`{"input":"x"}`, 400, "invalid_request"},
		"no input":        {`{"model":"text-embedding-3-small"}`, 400, "invalid_request"},
		"empty input":     {`{"model":"text-embedding-3-small","input":""}`, 400, "invalid_request"},
		"empty array":     {`{"model":"text-embedding-3-small","input":[]}`, 400, "invalid_request"},
		"unknown model":   {`{"model":"nope","input":"x"}`, 404, "model_not_found"},
		"chat-only model": {`{"model":"gpt-5-mini","input":"x"}`, 400, "model_not_supported"},
	} {
		rec := postTo(h, "/v1/embeddings", c.body, nil)
		e := errBody(t, rec)
		if rec.Code != c.status || e["code"] != c.code {
			t.Errorf("%s: %d %v", name, rec.Code, e)
		}
	}
	// no provider can embed => 503
	rec := postTo(embedEnv(io.Discard, &embedProvider{fakeProvider: fakeProvider{name: "openai"}, supports: false}), "/v1/embeddings", embBody, nil)
	if e := errBody(t, rec); rec.Code != 503 || e["code"] != "no_provider_available" {
		t.Errorf("no embedder: %d %v", rec.Code, e)
	}
	// provider error mapping goes through the shared path
	rec = postTo(embedEnv(io.Discard, &embedProvider{fakeProvider: fakeProvider{name: "openai"}, supports: true,
		err: &providers.Error{Provider: "openai", Kind: providers.KindRateLimit, Status: 429, Message: "slow"}}), "/v1/embeddings", embBody, nil)
	if rec.Code != 429 {
		t.Errorf("provider 429: %d", rec.Code)
	}
}

const countBody = `{"model":"claude-haiku-5-5","system":"Be brief","messages":[{"role":"user","content":"hello world, how are you doing today?"}]}`

func TestCountTokensNativeClaude(t *testing.T) {
	cp := &counterProvider{nativeProvider: nativeProvider{fakeProvider: fakeProvider{name: "anthropic"}}, body: []byte(`{"input_tokens":42}`)}
	rec := postTo(embedEnv(io.Discard, cp), "/v1/messages/count_tokens", countBody, map[string]string{"anthropic-beta": "token-counting-2024-11-01"})
	if rec.Code != 200 || rec.Body.String() != `{"input_tokens":42}` || rec.Header().Get("x-gateway-token-count") != "exact" || rec.Header().Get("x-gateway-provider") != "anthropic" {
		t.Fatalf("%d %s %v", rec.Code, rec.Body, rec.Header())
	}
	c := cp.calls[0]
	if c.Req.Model != "claude-haiku-5-5" || c.Route.ProviderModelID != "claude-haiku-5-5" || c.Headers.Get("anthropic-beta") != "token-counting-2024-11-01" {
		t.Fatalf("call: %+v", c)
	}
	// no max_tokens needed; provider error uses the Anthropic error shape on this path
	cp.err = &providers.Error{Provider: "anthropic", Kind: providers.KindRateLimit, Status: 429, Message: "slow"}
	rec = postTo(embedEnv(io.Discard, cp), "/v1/messages/count_tokens", countBody, nil)
	if typ, _ := antErrBody(t, rec); rec.Code != 429 || typ != "rate_limit_error" {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
}

func TestCountTokensEstimateForOtherModels(t *testing.T) {
	// gpt-5-mini routes to a provider without a token counter: the answer is an estimate and says so
	rec := postTo(embedEnv(io.Discard, &fakeProvider{name: "openai"}), "/v1/messages/count_tokens",
		`{"model":"gpt-5-mini","messages":[{"role":"user","content":"`+strings.Repeat("abcd", 100)+`"}]}`, nil)
	var out struct {
		InputTokens int `json:"input_tokens"`
	}
	json.Unmarshal(rec.Body.Bytes(), &out)
	if rec.Code != 200 || rec.Header().Get("x-gateway-token-count") != "estimated" || out.InputTokens < 100 || out.InputTokens > 130 {
		t.Fatalf("400 chars is about 100 tokens plus overhead: %d %s %v", rec.Code, rec.Body, rec.Header())
	}
}

func TestCountTokensValidation(t *testing.T) {
	h := embedEnv(io.Discard, &fakeProvider{name: "openai"})
	for name, c := range map[string]struct {
		body   string
		status int
		typ    string
	}{
		"bad json":                      {`{`, 400, "invalid_request_error"},
		"no messages":                   {`{"model":"gpt-5-mini"}`, 400, "invalid_request_error"},
		"unknown model":                 {`{"model":"nope","messages":[{"role":"user","content":"x"}]}`, 404, "not_found_error"},
		"embedding":                     {`{"model":"text-embedding-3-small","messages":[{"role":"user","content":"x"}]}`, 400, "invalid_request_error"},
		"untranslatable for non-Claude": {`{"model":"gpt-5-mini","messages":[{"role":"user","content":[{"type":"document","source":{}}]}]}`, 400, "invalid_request_error"},
	} {
		rec := postTo(h, "/v1/messages/count_tokens", c.body, nil)
		typ, _ := antErrBody(t, rec)
		if rec.Code != c.status || typ != c.typ {
			t.Errorf("%s: %d %s", name, rec.Code, rec.Body)
		}
	}
}

func TestEstimateTokens(t *testing.T) {
	mk := func(body string) *chat.ChatRequest {
		r, err := chat.ParseChatRequest([]byte(body))
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	small := estimateTokens(mk(`{"model":"m","messages":[{"role":"user","content":"hi"}]}`))
	big := estimateTokens(mk(`{"model":"m","messages":[{"role":"user","content":"` + strings.Repeat("x", 4000) + `"}]}`))
	img := estimateTokens(mk(`{"model":"m","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}}]}]}`))
	tools := estimateTokens(mk(`{"model":"m","tools":[{"type":"function","function":{"name":"f","description":"` + strings.Repeat("d", 400) + `"}}],"messages":[{"role":"user","content":"hi"}]}`))
	calls := estimateTokens(mk(`{"model":"m","messages":[{"role":"assistant","content":null,"tool_calls":[{"id":"1","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Paris\"}"}}]}]}`))
	if !(small > 3 && small < 15) || big < 1000 || big > 1020 || img < 800 || tools < small+90 || calls <= 7 {
		t.Fatalf("small=%d big=%d img=%d tools=%d calls=%d", small, big, img, tools, calls)
	}
	// multibyte text counts characters, not bytes
	if r := estimateTokens(mk(`{"model":"m","messages":[{"role":"user","content":"` + strings.Repeat("é", 400) + `"}]}`)); r > 120 {
		t.Errorf("runes, not bytes: %d", r)
	}
}

func TestCountTokensRequestParsing(t *testing.T) {
	r, err := ant.ParseCountTokensRequest([]byte(`{"model":"m","messages":[{"role":"user","content":"x"}],"tools":[{"name":"f","input_schema":{"type":"object"}}],"temperature":0.5,"stream":true,"max_tokens":99}`))
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]json.RawMessage
	json.Unmarshal(r.CountBody("claude-x"), &out)
	if string(out["model"]) != `"claude-x"` || out["tools"] == nil || out["messages"] == nil {
		t.Fatalf("%s", r.CountBody("claude-x"))
	}
	for _, k := range []string{"temperature", "stream", "max_tokens"} {
		if _, has := out[k]; has {
			t.Errorf("%s must not be sent to the counting API", k)
		}
	}
	if _, err := ant.ParseCountTokensRequest([]byte(`{"model":"m"}`)); err == nil {
		t.Error("messages are required")
	}
	_ = bytes.NewReader
}
