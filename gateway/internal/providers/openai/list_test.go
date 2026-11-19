package openai

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/providers"
)

func TestListModelsReadsIdsWithTheBearerKey(t *testing.T) {
	var auth, path string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth, path = r.Header.Get("Authorization"), r.URL.Path
		w.Write([]byte(`{"object":"list","data":[{"id":"gpt-5","object":"model"},{"id":"gpt-5-mini"},{"id":""},{"id":"o3"}]}`))
	}))
	defer srv.Close()
	l, err := New().ListModels(context.Background(), providers.Credential{APIKey: "sk-list-1234", BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	if auth != "Bearer sk-list-1234" || !strings.HasSuffix(path, "/models") {
		t.Errorf("upstream saw %q %q", auth, path)
	}
	var ids []string
	for _, m := range l.Models {
		ids = append(ids, m.ID)
	}
	if strings.Join(ids, ",") != "gpt-5,gpt-5-mini,o3" {
		t.Errorf("ids (the empty one is dropped): %v", ids)
	}
}

func TestListModelsErrors(t *testing.T) {
	for status, kind := range map[int]providers.ErrKind{401: providers.KindAuth, 403: providers.KindAuth, 429: providers.KindRateLimit, 500: providers.KindServer} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(status)
			w.Write([]byte(`{"error":{"message":"nope sk-list-1234"}}`))
		}))
		_, err := New().ListModels(context.Background(), providers.Credential{APIKey: "sk-list-1234", BaseURL: srv.URL})
		srv.Close()
		if pe, ok := err.(*providers.Error); !ok || pe.Kind != kind {
			t.Errorf("status %d: want kind %d, got %v", status, kind, err)
		}
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(`not json`)) }))
	defer srv.Close()
	if _, err := New().ListModels(context.Background(), providers.Credential{APIKey: "k", BaseURL: srv.URL}); err == nil {
		t.Error("an unreadable list must be an error")
	}
}
