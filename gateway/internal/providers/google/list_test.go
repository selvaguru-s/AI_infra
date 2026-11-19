package google

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/providers"
)

func TestListModelsStripsThePrefixFiltersAndFollowsPages(t *testing.T) {
	var tokens []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-goog-api-key") != "AIza-list-key" || r.URL.Query().Get("key") != "" {
			w.WriteHeader(400)
			return
		}
		tok := r.URL.Query().Get("pageToken")
		tokens = append(tokens, tok)
		if tok == "" {
			w.Write([]byte(`{"models":[{"name":"models/gemini-2.5-pro","inputTokenLimit":1048576,"outputTokenLimit":65536,"supportedGenerationMethods":["generateContent","countTokens"]},
				{"name":"models/text-embedding-004","supportedGenerationMethods":["embedContent"]}],"nextPageToken":"p2"}`))
			return
		}
		w.Write([]byte(`{"models":[{"name":"models/gemini-2.5-flash","inputTokenLimit":1048576,"outputTokenLimit":65536,"supportedGenerationMethods":["generateContent"]}]}`))
	}))
	defer srv.Close()
	l, err := New().ListModels(context.Background(), providers.Credential{APIKey: "AIza-list-key", BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	if len(l.Models) != 2 || l.Models[0] != (providers.ProviderModel{ID: "gemini-2.5-pro", ContextLength: 1048576, MaxOutput: 65536}) || l.Models[1].ID != "gemini-2.5-flash" {
		t.Errorf("%+v (embedding-only models are left out, the models/ prefix is removed)", l.Models)
	}
	if len(tokens) != 2 || tokens[1] != "p2" {
		t.Errorf("pages: %v", tokens)
	}
}

func TestListModelsBadKeyIsAnAuthError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(400)
		w.Write([]byte(`{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}`))
	}))
	defer srv.Close()
	if _, err := New().ListModels(context.Background(), providers.Credential{APIKey: "bad", BaseURL: srv.URL}); err == nil || err.(*providers.Error).Kind != providers.KindAuth {
		t.Errorf("Gemini reports a bad key as HTTP 400: %v", err)
	}
}
