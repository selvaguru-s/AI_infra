package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

type fakeModels map[string]*catalog.Model

func (f fakeModels) Resolve(org, name string) (*catalog.Model, bool) { m, ok := f[name]; return m, ok }
func (f fakeModels) List(org string) []*catalog.Model {
	var out []*catalog.Model
	for _, m := range f {
		out = append(out, m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].PublicName < out[j].PublicName })
	return out
}

type fakeProvider struct {
	name        string
	calls       []providers.ChatCall
	res         *providers.ChatResult
	err         error
	stream      *fakeStream // returned by ChatStream when set
	streamErr   error
	streamCalls []providers.ChatCall
}

func (f *fakeProvider) ChatStream(ctx context.Context, c providers.ChatCall) (providers.ChatStream, error) {
	f.streamCalls = append(f.streamCalls, c)
	if f.streamErr != nil {
		return nil, f.streamErr
	}
	f.stream.ctx = ctx
	return f.stream, nil
}

func (f *fakeProvider) Name() string { return f.name }
func (f *fakeProvider) Chat(ctx context.Context, c providers.ChatCall) (*providers.ChatResult, error) {
	f.calls = append(f.calls, c)
	return f.res, f.err
}

type fakeCreds map[string]bool

// Resolve makes fakeCreds a platform-only CredentialResolver (tests that need BYOK use credEnv).
func (f fakeCreds) Resolve(ctx context.Context, t providers.Tenant, p string) []providers.CredChoice {
	if c, ok := f.Get(ctx, t.OrgID, t.ProjectID, p); ok {
		return []providers.CredChoice{{Cred: c, Source: providers.SourcePlatform}}
	}
	return nil
}

func (f fakeCreds) Get(_ context.Context, _, _, p string) (providers.Credential, bool) {
	return providers.Credential{APIKey: "k-" + p}, f[p]
}

func rt(provider, id string, prio int) catalog.Route {
	return catalog.Route{Provider: provider, ProviderModelID: id, Priority: prio, Enabled: true, InputPrice: 2, OutputPrice: 10}
}

func chatEnv(t *testing.T, creds fakeCreds, prov *fakeProvider) http.Handler {
	t.Helper()
	models := fakeModels{
		"gpt-5": {PublicName: "gpt-5", Capabilities: catalog.Capabilities{Chat: true, Tools: true, Vision: true},
			Routes: []catalog.Route{rt("openrouter", "openai/gpt-5", 1), rt("openai", "gpt-5", 2)}},
		"deepseek-chat": {PublicName: "deepseek-chat", Capabilities: catalog.Capabilities{Chat: true},
			Routes: []catalog.Route{rt("openai", "deepseek-chat", 1)}},
		"text-embedding-3-small": {PublicName: "text-embedding-3-small", Capabilities: catalog.Capabilities{Embeddings: true},
			Routes: []catalog.Route{rt("openai", "text-embedding-3-small", 1)}},
	}
	return New(Deps{Keys: &fakeStore{}, Models: models, Providers: providers.NewRegistry(prov), Creds: creds,
		Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
}

func post(h http.Handler, body string, key string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(body))
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

const goodBody = `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}`

func okProv() *fakeProvider {
	return &fakeProvider{name: "openai", res: &providers.ChatResult{
		Body: []byte(`{"id":"x","choices":[]}`), Usage: chat.Usage{PromptTokens: 1000, CompletionTokens: 500}, ProviderRequestID: "p1"}}
}

func errBody(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	var m map[string]map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil {
		t.Fatalf("error body is not JSON: %s", rec.Body)
	}
	return m["error"]
}

func TestChatSuccessSkipsRoutesWithoutAdapterAndReturnsHeaders(t *testing.T) {
	prov := okProv()
	// openrouter route (priority 1) has no adapter registered; openai (priority 2) is used
	h := chatEnv(t, fakeCreds{"openai": true, "openrouter": true}, prov)
	rec := post(h, goodBody, goodKey)
	if rec.Code != 200 || rec.Body.String() != `{"id":"x","choices":[]}` {
		t.Fatalf("status %d body %s", rec.Code, rec.Body)
	}
	if len(prov.calls) != 1 || prov.calls[0].Route.ProviderModelID != "gpt-5" || prov.calls[0].Cred.APIKey != "k-openai" {
		t.Fatalf("wrong route/credential used: %+v", prov.calls)
	}
	for k, v := range map[string]string{"x-model-requested": "gpt-5", "x-model-used": "gpt-5", "x-gateway-provider": "openai", "x-gateway-route-attempts": "1"} {
		if rec.Header().Get(k) != v {
			t.Errorf("header %s = %q, want %q", k, rec.Header().Get(k), v)
		}
	}
	if prov.calls[0].RequestID != rec.Header().Get("x-request-id") {
		t.Error("provider call should carry the gateway request id")
	}
}

func TestChatRequiresAuth(t *testing.T) {
	h := chatEnv(t, fakeCreds{"openai": true}, okProv())
	if rec := post(h, goodBody, ""); rec.Code != 401 {
		t.Fatalf("want 401, got %d", rec.Code)
	}
}

func TestChatClientErrors(t *testing.T) {
	h := chatEnv(t, fakeCreds{"openai": true}, okProv())
	img := `{"model":"deepseek-chat","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"x"}}]}]}`
	tools := `{"model":"deepseek-chat","messages":[{"role":"user","content":"x"}],"tools":[{"type":"function","function":{"name":"f"}}]}`
	cases := []struct {
		name, body string
		status     int
		code       string
	}{
		{"bad json", `{oops`, 400, "invalid_request"},
		{"no model", `{"messages":[{"role":"user","content":"x"}]}`, 400, "invalid_request"},
		{"unknown model", `{"model":"nope","messages":[{"role":"user","content":"x"}]}`, 404, "model_not_found"},
		{"embedding model on chat", `{"model":"text-embedding-3-small","messages":[{"role":"user","content":"x"}]}`, 400, "model_not_supported"},
		{"tools unsupported", tools, 400, "unsupported_feature"},
		{"vision unsupported", img, 400, "unsupported_feature"},
	}
	for _, c := range cases {
		rec := post(h, c.body, goodKey)
		e := errBody(t, rec)
		if rec.Code != c.status || e["code"] != c.code || e["message"] == "" {
			t.Errorf("%s: got %d %v", c.name, rec.Code, e)
		}
	}
}

func TestChatBodyTooLarge(t *testing.T) {
	h := chatEnv(t, fakeCreds{"openai": true}, okProv())
	big := `{"model":"gpt-5","messages":[{"role":"user","content":"` + strings.Repeat("a", maxBodyBytes+10) + `"}]}`
	if rec := post(h, big, goodKey); rec.Code != 413 {
		t.Fatalf("want 413, got %d", rec.Code)
	}
}

func TestChatNoUsableRoute(t *testing.T) {
	h := chatEnv(t, fakeCreds{}, okProv()) // adapter exists but no credentials (the "no API keys yet" case)
	rec := post(h, goodBody, goodKey)
	e := errBody(t, rec)
	if rec.Code != 503 || e["code"] != "no_provider_available" || rec.Header().Get("Retry-After") == "" {
		t.Fatalf("got %d %v", rec.Code, e)
	}
}

func TestProviderErrorMapping(t *testing.T) {
	cases := []struct {
		name   string
		err    *providers.Error
		status int
		code   string
		retry  string
	}{
		{"400 passthrough", &providers.Error{Provider: "openai", Kind: providers.KindBadRequest, Status: 400, Code: "invalid_prompt", Message: "bad prompt"}, 400, "invalid_prompt", ""},
		{"422 passthrough", &providers.Error{Provider: "openai", Kind: providers.KindBadRequest, Status: 422, Message: "nope"}, 422, "invalid_request", ""},
		{"our provider key rejected is NOT a 401", &providers.Error{Provider: "openai", Kind: providers.KindAuth, Status: 401, Message: "Incorrect API key sk-live-SECRET"}, 502, "provider_auth_error", ""},
		{"429 with Retry-After", &providers.Error{Provider: "openai", Kind: providers.KindRateLimit, Status: 429, Message: "slow", RetryAfter: 7 * time.Second}, 429, "rate_limit_exceeded", "7"},
		{"500", &providers.Error{Provider: "openai", Kind: providers.KindServer, Status: 500, Message: "oops"}, 502, "upstream_error", ""},
		{"timeout", &providers.Error{Provider: "openai", Kind: providers.KindTimeout, Message: "t"}, 504, "upstream_timeout", ""},
		{"network", &providers.Error{Provider: "openai", Kind: providers.KindNetwork, Message: "n"}, 502, "upstream_error", ""},
	}
	for _, c := range cases {
		h := chatEnv(t, fakeCreds{"openai": true}, &fakeProvider{name: "openai", err: c.err})
		rec := post(h, goodBody, goodKey)
		e := errBody(t, rec)
		if rec.Code != c.status || e["code"] != c.code || rec.Header().Get("Retry-After") != c.retry {
			t.Errorf("%s: got %d %v retry=%q", c.name, rec.Code, e, rec.Header().Get("Retry-After"))
		}
		if strings.Contains(rec.Body.String(), "SECRET") {
			t.Errorf("%s: provider auth error text leaked to the caller: %s", c.name, rec.Body)
		}
	}
}

func TestChatLogsCost(t *testing.T) {
	var buf bytes.Buffer
	prov := okProv()
	d := Deps{Keys: &fakeStore{}, Providers: providers.NewRegistry(prov), Creds: fakeCreds{"openai": true},
		Models: fakeModels{"gpt-5": {PublicName: "gpt-5", Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{rt("openai", "gpt-5", 1)}}},
		Log:    slog.New(slog.NewJSONHandler(&buf, nil))}
	post(New(d), goodBody, goodKey)
	// 1000*2 + 500*10 = 7000 per 1M tokens => $0.007
	if !strings.Contains(buf.String(), `"cost_usd":0.007`) || strings.Contains(buf.String(), goodKey) {
		t.Fatalf("log should contain the cost and never the key: %s", buf.String())
	}
}

var _ keystore.Store = (*fakeStore)(nil)
