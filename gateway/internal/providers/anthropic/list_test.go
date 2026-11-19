package anthropic

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/providers"
)

func TestListModelsFollowsPagesAndReadsLimits(t *testing.T) {
	var afters []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-api-key") != "ant-key-1234" || r.Header.Get("anthropic-version") == "" || r.URL.Query().Get("limit") != "1000" {
			w.WriteHeader(401)
			return
		}
		after := r.URL.Query().Get("after_id")
		afters = append(afters, after)
		switch after {
		case "":
			w.Write([]byte(`{"data":[{"id":"claude-opus-5-5","max_input_tokens":200000,"max_tokens":32000},{"id":"claude-sonnet-5-5"}],"has_more":true,"last_id":"claude-sonnet-5-5"}`))
		case "claude-sonnet-5-5":
			w.Write([]byte(`{"data":[{"id":"claude-haiku-5-5"}],"has_more":false,"last_id":"claude-haiku-5-5"}`))
		}
	}))
	defer srv.Close()
	l, err := New().ListModels(context.Background(), providers.Credential{APIKey: "ant-key-1234", BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	if len(l.Models) != 3 || l.Models[0] != (providers.ProviderModel{ID: "claude-opus-5-5", ContextLength: 200000, MaxOutput: 32000}) || l.Models[2].ID != "claude-haiku-5-5" {
		t.Errorf("%+v", l.Models)
	}
	if strings.Join(afters, "|") != "|claude-sonnet-5-5" || len(l.Notes) != 0 {
		t.Errorf("pages: %v notes: %v", afters, l.Notes)
	}
}

func TestListModelsStopsAtThePageCapAndSaysSo(t *testing.T) {
	n := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { // a server that never stops paging
		n++
		fmt.Fprintf(w, `{"data":[{"id":"m-%d"}],"has_more":true,"last_id":"m-%d"}`, n, n)
	}))
	defer srv.Close()
	l, err := New().ListModels(context.Background(), providers.Credential{APIKey: "k", BaseURL: srv.URL})
	if err != nil || n != providers.MaxListPages || len(l.Models) != providers.MaxListPages || len(l.Notes) != 1 {
		t.Errorf("pages=%d models=%d notes=%v err=%v", n, len(l.Models), l.Notes, err)
	}
	// a server that repeats the same cursor ends the loop at once
	n = 0
	srv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n++
		w.Write([]byte(`{"data":[{"id":"a"}],"has_more":true,"last_id":"a"}`))
	}))
	defer srv2.Close()
	if _, err := New().ListModels(context.Background(), providers.Credential{APIKey: "k", BaseURL: srv2.URL}); err != nil || n > 2 {
		t.Errorf("a repeated cursor must not loop: %d calls, %v", n, err)
	}
}

func TestListModelsAuthFailure(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(401)
		w.Write([]byte(`{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}`))
	}))
	defer srv.Close()
	if _, err := New().ListModels(context.Background(), providers.Credential{APIKey: "bad", BaseURL: srv.URL}); err == nil || err.(*providers.Error).Kind != providers.KindAuth {
		t.Errorf("%v", err)
	}
}
