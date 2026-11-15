package openai

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

const embOK = `{"object":"list","data":[{"object":"embedding","index":0,"embedding":[0.1,0.2]}],"model":"text-embedding-3-small","usage":{"prompt_tokens":8,"total_tokens":8}}`

func embCall(t *testing.T, name, url string) providers.EmbeddingsCall {
	t.Helper()
	req, err := chat.ParseEmbeddingsRequest([]byte(`{"model":"public","input":["a","b"],"dimensions":64,"encoding_format":"float"}`))
	if err != nil {
		t.Fatal(err)
	}
	return providers.EmbeddingsCall{Req: req, Route: catalog.Route{Provider: name, ProviderModelID: "text-embedding-3-small"},
		Cred: providers.Credential{APIKey: "k", BaseURL: url}, RequestID: "r"}
}

func TestEmbeddingsURLsAuthAndBody(t *testing.T) {
	var path, query, bearer, apiKey, body string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path, query, bearer, apiKey = r.URL.Path, r.URL.RawQuery, r.Header.Get("Authorization"), r.Header.Get("api-key")
		b, _ := io.ReadAll(r.Body)
		body = string(b)
		w.Write([]byte(embOK))
	}))
	defer srv.Close()
	for _, c := range []struct {
		a                 *Adapter
		path, query, auth string
	}{
		{New(), "/v1/embeddings", "", "bearer"},
		{NewAzure(""), "/openai/v1/embeddings", "", "api-key"},
		{NewAzure("2024-10-21"), "/openai/deployments/text-embedding-3-small/embeddings", "api-version=2024-10-21", "api-key"},
	} {
		res, err := c.a.Embeddings(context.Background(), embCall(t, c.a.Name(), srv.URL))
		if err != nil {
			t.Fatalf("%s: %v", c.a.Name(), err)
		}
		if path != c.path || query != c.query || (c.auth == "bearer") != (bearer == "Bearer k") || (c.auth == "api-key") != (apiKey == "k") {
			t.Errorf("%s: path=%s query=%s bearer=%q api-key=%q", c.a.Name(), path, query, bearer, apiKey)
		}
		if !strings.Contains(body, `"model":"text-embedding-3-small"`) || !strings.Contains(body, `"dimensions":64`) || !strings.Contains(body, `"encoding_format":"float"`) {
			t.Errorf("model replaced, everything else passed through: %s", body)
		}
		if res.Usage.PromptTokens != 8 || res.Usage.CompletionTokens != 0 || string(res.Body) != embOK {
			t.Errorf("%+v", res)
		}
	}
}

func TestEmbeddingsErrorsAndUnsupported(t *testing.T) {
	if _, err := NewDeepSeek().Embeddings(context.Background(), embCall(t, "deepseek", "http://x")); err == nil || NewDeepSeek().SupportsEmbeddings() {
		t.Fatal("DeepSeek has no embeddings API")
	}
	for _, c := range []struct {
		status int
		body   string
		kind   providers.ErrKind
	}{
		{400, `{"error":{"message":"input too long"}}`, providers.KindBadRequest},
		{401, `{"error":{"message":"bad key"}}`, providers.KindAuth},
		{429, `{"error":{"message":"slow"}}`, providers.KindRateLimit},
		{503, `{"error":{"message":"down"}}`, providers.KindServer},
		{200, `{"error":{"code":502,"message":"upstream failed"}}`, providers.KindServer},
		{200, `{"object":"list","data":[]}`, providers.KindServer}, // no usage: cannot be billed
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(c.status); w.Write([]byte(c.body)) }))
		_, err := New().Embeddings(context.Background(), embCall(t, "openai", srv.URL))
		srv.Close()
		if pe, ok := err.(*providers.Error); !ok || pe.Kind != c.kind {
			t.Errorf("%d %s: %v", c.status, c.body, err)
		}
	}
}
