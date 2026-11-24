package server

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// kindEnv serves one model of each kind that matters. The image model is marked chat-capable on purpose: the kind alone must keep it out of the chat endpoints.
func kindEnv(t *testing.T) http.Handler {
	t.Helper()
	models := fakeModels{
		"gpt-5":              {Enabled: true, PublicName: "gpt-5", Kind: "chat", Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{rt("openai", "gpt-5", 1)}},
		"embed-small":        {Enabled: true, PublicName: "embed-small", Kind: "embeddings", Capabilities: catalog.Capabilities{Embeddings: true}, Routes: []catalog.Route{rt("openai", "embed-small", 1)}},
		"default-kind-embed": {Enabled: true, PublicName: "default-kind-embed", Kind: "chat", Capabilities: catalog.Capabilities{Embeddings: true}, Routes: []catalog.Route{rt("openai", "x", 1)}}, // made by an operator: kind left at the column default
		"old-embed":          {Enabled: true, PublicName: "old-embed", Capabilities: catalog.Capabilities{Embeddings: true}, Routes: []catalog.Route{rt("openai", "old-embed", 1)}},                // an older row without a kind
		"gpt-image-2":        {Enabled: true, PublicName: "gpt-image-2", Kind: "image", Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{rt("openai", "gpt-image-2", 1)}},
		"whisper":            {Enabled: true, PublicName: "whisper", Kind: "stt", Routes: []catalog.Route{rt("openai", "whisper", 1)}},
		"rerank-pro":         {Enabled: true, PublicName: "rerank-pro", Kind: "rerank", Routes: []catalog.Route{rt("openai", "rerank-pro", 1)}},
		"gpt-audio":          {Enabled: true, PublicName: "gpt-audio", Kind: "audio", Routes: []catalog.Route{rt("openai", "gpt-audio", 1)}},
		"no-route-img":       {Enabled: true, PublicName: "no-route-img", Kind: "image"},
	}
	return New(Deps{Keys: &fakeStore{}, Models: models, Providers: providers.NewRegistry(okProv()), Creds: fakeCreds{"openai": true},
		Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
}

func postJSON(h http.Handler, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+goodKey)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestModelKindMustMatchTheEndpoint(t *testing.T) {
	h := kindEnv(t)
	chatBody := func(m string) string { return `{"model":"` + m + `","messages":[{"role":"user","content":"x"}]}` }
	respBody := func(m string) string { return `{"model":"` + m + `","input":"x"}` }
	msgBody := func(m string) string {
		return `{"model":"` + m + `","max_tokens":5,"messages":[{"role":"user","content":"x"}]}`
	}
	cases := []struct {
		name, path, body, want string
	}{
		{"image on chat", "/v1/chat/completions", chatBody("gpt-image-2"), "Image models are not available yet"},
		{"stt on chat", "/v1/chat/completions", chatBody("whisper"), "Speech-to-text models are not available yet"},
		{"rerank on chat", "/v1/chat/completions", chatBody("rerank-pro"), "Rerank models are not available yet"},
		{"audio on chat", "/v1/chat/completions", chatBody("gpt-audio"), "Audio chat models are not available yet"},
		{"embeddings on chat", "/v1/chat/completions", chatBody("embed-small"), "Use /v1/embeddings"},
		{"older embeddings row on chat", "/v1/chat/completions", chatBody("old-embed"), "Use /v1/embeddings"},
		{"image on responses", "/v1/responses", respBody("gpt-image-2"), "Image models are not available yet"},
		{"image on messages", "/v1/messages", msgBody("gpt-image-2"), "Image models are not available yet"},
		{"image on count_tokens", "/v1/messages/count_tokens", msgBody("gpt-image-2"), "Image models are not available yet"},
		{"image on embeddings", "/v1/embeddings", `{"model":"gpt-image-2","input":"x"}`, "Image models are not available yet"},
		{"chat on embeddings", "/v1/embeddings", `{"model":"gpt-5","input":"x"}`, "Use /v1/chat/completions"},
	}
	for _, c := range cases {
		rec := postJSON(h, c.path, c.body)
		// /v1/messages answers in the Anthropic error shape, the other endpoints carry the code model_not_supported
		body := rec.Body.String()
		if rec.Code != 400 || !(strings.Contains(body, `"model_not_supported"`) || strings.Contains(body, `"invalid_request_error"`)) || !strings.Contains(body, c.want) {
			t.Errorf("%s: got %d %s, want 400 model_not_supported containing %q", c.name, rec.Code, body, c.want)
		}
	}
	// an embeddings-only model whose kind is still the column default works on /v1/embeddings
	if rec := postJSON(h, "/v1/embeddings", `{"model":"default-kind-embed","input":"x"}`); rec.Code == 400 {
		t.Errorf("embeddings-only model with the default kind refused: %s", rec.Body)
	}
	// the right kind on the right endpoint still works
	if rec := postJSON(h, "/v1/chat/completions", chatBody("gpt-5")); rec.Code != 200 {
		t.Errorf("chat model on chat: %d %s", rec.Code, rec.Body)
	}
}

func TestModelsListMarksTheKind(t *testing.T) {
	h := kindEnv(t)
	req := httptest.NewRequest("GET", "/v1/models", nil)
	req.Header.Set("Authorization", "Bearer "+goodKey)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	body := rec.Body.String()
	for _, want := range []string{`"id":"gpt-5"`, `"kind":"chat"`, `"callable":true`, `"id":"gpt-image-2"`, `"kind":"image"`, `"callable":false`, `"id":"old-embed"`, `"kind":"embeddings"`} {
		if !strings.Contains(body, want) {
			t.Errorf("/v1/models lacks %s: %s", want, body)
		}
	}
	if strings.Contains(body, "no-route-img") {
		t.Error("a model without a route must stay unlisted")
	}
}
