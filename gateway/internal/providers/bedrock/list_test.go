package bedrock

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/providers"
)

func ids(l providers.ModelList) string {
	var out []string
	for _, m := range l.Models {
		out = append(out, m.ID)
	}
	return strings.Join(out, ",")
}

func TestListModelsMergesModelsAndInferenceProfiles(t *testing.T) {
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.RequestURI)
		if r.Header.Get("Authorization") != "Bearer bedrock-list-key" {
			w.Header().Set("x-amzn-ErrorType", "AccessDeniedException")
			w.WriteHeader(403)
			w.Write([]byte(`{"message":"denied"}`))
			return
		}
		switch r.URL.Path {
		case "/foundation-models":
			w.Write([]byte(`{"modelSummaries":[{"modelId":"anthropic.claude-sonnet-5-5-v1:0"},{"modelId":"amazon.nova-pro-v1:0"},{"modelId":"amazon.nova-pro-v1:0"}]}`))
		case "/inference-profiles":
			if r.URL.Query().Get("nextToken") == "" {
				w.Write([]byte(`{"inferenceProfileSummaries":[{"inferenceProfileId":"us.anthropic.claude-sonnet-5-5-v1:0"}],"nextToken":"t2"}`))
			} else {
				w.Write([]byte(`{"inferenceProfileSummaries":[{"inferenceProfileId":"us.amazon.nova-pro-v1:0"}]}`))
			}
		}
	}))
	defer srv.Close()
	l, err := New().ListModels(context.Background(), providers.Credential{APIKey: "bedrock-list-key", BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	if ids(l) != "anthropic.claude-sonnet-5-5-v1:0,amazon.nova-pro-v1:0,us.anthropic.claude-sonnet-5-5-v1:0,us.amazon.nova-pro-v1:0" || len(l.Notes) != 0 {
		t.Errorf("ids=%s notes=%v (duplicates removed, both pages read)", ids(l), l.Notes)
	}
	if len(seen) != 3 || !strings.Contains(seen[0], "byOutputModality=TEXT") || !strings.Contains(seen[1], "maxResults=1000") || !strings.Contains(seen[2], "nextToken=t2") {
		t.Errorf("calls: %v", seen)
	}
}

func TestListModelsWithoutTheProfilesPermissionKeepsTheModelsAndSaysSo(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/inference-profiles" {
			w.Header().Set("x-amzn-ErrorType", "AccessDeniedException")
			w.WriteHeader(403)
			w.Write([]byte(`{"message":"not authorized to perform bedrock:ListInferenceProfiles"}`))
			return
		}
		w.Write([]byte(`{"modelSummaries":[{"modelId":"amazon.nova-lite-v1:0"}]}`))
	}))
	defer srv.Close()
	l, err := New().ListModels(context.Background(), providers.Credential{APIKey: "k", BaseURL: srv.URL})
	if err != nil || ids(l) != "amazon.nova-lite-v1:0" || len(l.Notes) != 1 || !strings.Contains(l.Notes[0], "inference profiles") {
		t.Errorf("ids=%s notes=%v err=%v", ids(l), l.Notes, err)
	}
	if strings.Contains(strings.Join(l.Notes, " "), "ListInferenceProfiles") {
		t.Error("notes never carry the provider's raw error text")
	}
}

func TestListModelsRejectedKeyAndRegion(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("x-amzn-ErrorType", "AccessDeniedException")
		w.WriteHeader(403)
		w.Write([]byte(`{"message":"The security token included in the request is invalid."}`))
	}))
	defer srv.Close()
	if _, err := New().ListModels(context.Background(), providers.Credential{APIKey: "bad", BaseURL: srv.URL}); err == nil || err.(*providers.Error).Kind != providers.KindAuth {
		t.Errorf("a rejected key on the models call is an auth error: %v", err)
	}
	if _, err := New().ListModels(context.Background(), providers.Credential{APIKey: "k", Region: "evil.example.com"}); err == nil || err.(*providers.Error).Kind != providers.KindAuth {
		t.Errorf("a bad region is refused before any call: %v", err)
	}
	if b, perr := controlBase(providers.Credential{Region: "eu-west-1"}); perr != nil || b != "https://bedrock.eu-west-1.amazonaws.com" {
		t.Errorf("control-plane host (not bedrock-runtime): %q %v", b, perr)
	}
}
