package keystore

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSupabaseSourceFetch(t *testing.T) {
	var gotPath, gotKey, gotHash string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotKey, gotHash = r.URL.Path, r.Header.Get("apikey"), r.URL.Query().Get("secret_hash")
		w.Write([]byte(`[{"id":"k1","org_id":"o1","project_id":"p1","name":"main","environment":"live","prefix":"gw_live_ab12",
		"monthly_budget_usd":50.5,"daily_budget_usd":null,"rpm":60,"tpm":null,"allowed_models":["gpt-5"],"ip_allowlist":null,
		"default_tags":{"team":"x"},"expires_at":"2026-12-01T10:00:00.123456+00:00","revoked_at":null}]`))
	}))
	defer srv.Close()
	s := NewSupabaseSource(srv.URL+"/", "sb_secret_test")
	info, err := s.Fetch(context.Background(), h)
	if err != nil {
		t.Fatal(err)
	}
	if gotPath != "/rest/v1/api_keys" || gotKey != "sb_secret_test" || gotHash != "eq."+h {
		t.Fatalf("bad request: %s %s %s", gotPath, gotKey, gotHash)
	}
	if info.OrgID != "o1" || *info.RPM != 60 || *info.MonthlyBudgetUSD != 50.5 || info.ExpiresAt == nil ||
		info.AllowedModels[0] != "gpt-5" || info.RevokedAt != nil || info.DefaultTags["team"] != "x" {
		t.Fatalf("bad decode: %+v", info)
	}
}

func TestSupabaseSourceNotFoundAndErrors(t *testing.T) {
	status, body := 200, `[]`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(status)
		w.Write([]byte(body))
	}))
	defer srv.Close()
	s := NewSupabaseSource(srv.URL, "k")
	if _, err := s.Fetch(context.Background(), h); !errors.Is(err, ErrNotFound) {
		t.Fatalf("empty list should be ErrNotFound, got %v", err)
	}
	status, body = 401, `{"message":"Invalid API key"}`
	if _, err := s.Fetch(context.Background(), h); err == nil || errors.Is(err, ErrNotFound) {
		t.Fatalf("401 must be a hard error (not 'key not found'), got %v", err)
	}
	status, body = 200, `not json`
	if _, err := s.Fetch(context.Background(), h); err == nil {
		t.Fatal("bad JSON must error")
	}
	if _, err := s.Fetch(context.Background(), "not-a-hash'; drop"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("non-hash input must be rejected without a request, got %v", err)
	}
}

func TestFetchRetriesOnceOnATransientTransportError(t *testing.T) {
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if calls == 1 { // drop the connection without a response: the client sees "EOF"/"connection reset"
			hj, _ := w.(http.Hijacker)
			c, _, _ := hj.Hijack()
			c.Close()
			return
		}
		w.Write([]byte(`[]`))
	}))
	defer srv.Close()
	_, err := NewSupabaseSource(srv.URL, "k").Fetch(context.Background(), strings.Repeat("a", 64))
	if err != ErrNotFound || calls != 2 {
		t.Fatalf("one retry then a normal answer (not found): err=%v calls=%d", err, calls)
	}
}

func TestSupabaseSourceTrainingFlag(t *testing.T) {
	cases := []struct {
		name, embed string
		want        bool
	}{
		{"no row: off", `null`, false},
		{"row off", `{"collect":false}`, false},
		{"row on", `{"collect":true}`, true},
	}
	for _, c := range cases {
		var gotSelect string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotSelect = r.URL.Query().Get("select")
			w.Write([]byte(`[{"id":"k1","org_id":"o1","project_id":"p1","name":"main","environment":"live","prefix":"gw_live_ab12",
			"projects":{"project_training_settings":` + c.embed + `},"orgs":{}}]`))
		}))
		info, err := NewSupabaseSource(srv.URL+"/", "sb_secret_test").Fetch(context.Background(), h)
		srv.Close()
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if info.CollectTraining != c.want {
			t.Fatalf("%s: CollectTraining = %v, want %v", c.name, info.CollectTraining, c.want)
		}
		if !strings.Contains(gotSelect, "project_training_settings(collect)") {
			t.Fatalf("%s: the key query must embed the switch (one query, no extra call): %s", c.name, gotSelect)
		}
	}
}
