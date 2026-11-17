package keystore

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestEffectiveCredentialSettingsMostSpecificWins(t *testing.T) {
	str := func(s string) *string { return &s }
	yes, no := true, false
	cases := []struct {
		name     string
		o        overrides
		mode     string
		fallback bool
	}{
		{"nothing set anywhere", overrides{}, "platform", false},
		{"org only", overrides{Org: orgFields{modeFields: modeFields{str("byok"), &yes}}}, "byok", true},
		{"project beats org", overrides{Org: orgFields{modeFields: modeFields{str("byok"), &yes}}, Project: projectFields{modeFields: modeFields{str("hybrid"), &no}}}, "hybrid", false},
		{"key beats project and org", overrides{modeFields: modeFields{str("platform"), nil}, Project: projectFields{modeFields: modeFields{str("hybrid"), &yes}}, Org: orgFields{modeFields: modeFields{str("byok"), nil}}}, "platform", true},
		{"null project inherits org fallback", overrides{Org: orgFields{modeFields: modeFields{str("hybrid"), &yes}}, Project: projectFields{modeFields: modeFields{str("byok"), nil}}}, "byok", true},
		{"empty string mode is ignored", overrides{Org: orgFields{modeFields: modeFields{str("hybrid"), nil}}, modeFields: modeFields{str(""), nil}}, "hybrid", false},
	}
	for _, c := range cases {
		if m, f := c.o.effective(); m != c.mode || f != c.fallback {
			t.Errorf("%s: got %s/%v want %s/%v", c.name, m, f, c.mode, c.fallback)
		}
	}
}

func TestSupabaseSourceResolvesEffectiveMode(t *testing.T) {
	var gotSelect string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotSelect = r.URL.Query().Get("select")
		w.Write([]byte(`[{"id":"k1","org_id":"o1","project_id":"p1","name":"main","environment":"live","prefix":"gw_live_ab12",
		  "credential_mode":null,"byok_fallback_to_platform":null,
		  "projects":{"credential_mode":"hybrid","byok_fallback_to_platform":null},
		  "orgs":{"credential_mode":"byok","byok_fallback_to_platform":true},"revoked_at":null}]`))
	}))
	defer srv.Close()
	info, err := NewSupabaseSource(srv.URL, "k").Fetch(context.Background(), h)
	if err != nil {
		t.Fatal(err)
	}
	if info.CredentialMode != "hybrid" || !info.ByokFallback {
		t.Fatalf("project hybrid overrides org byok, fallback inherited from org: %s %v", info.CredentialMode, info.ByokFallback)
	}
	if !strings.Contains(gotSelect, "projects(") || !strings.Contains(gotSelect, "orgs(") {
		t.Errorf("the effective settings must come from ONE query: %s", gotSelect)
	}
}

func TestParseCacheSettings(t *testing.T) {
	for in, want := range map[string]CacheSettings{
		``:                           {},
		`{}`:                         {},
		`not json`:                   {},
		`{"exact":{"enabled":true}}`: {ExactEnabled: true},
		`{"exact":{"enabled":true,"ttl_seconds":600,"cache_nonzero_temperature":true}}`: {ExactEnabled: true, TTLSeconds: 600, NonzeroTemperature: true},
		`{"exact":{"enabled":false,"ttl_seconds":600}}`:                                 {TTLSeconds: 600},
		`{"semantic":{"enabled":true}}`:                                                 {SemanticEnabled: true},
		`{"semantic":{"enabled":true,"threshold":0.9,"ttl_seconds":600}}`:               {SemanticEnabled: true, SemanticThreshold: 0.9, SemanticTTLSeconds: 600},
		`{"semantic":{"enabled":true,"threshold":0.2}}`:                                 {SemanticEnabled: true}, // out of range -> default
		`{"prompt_cache":{"enabled":true}}`:                                             {PromptCacheEnabled: true},
	} {
		if got := ParseCacheSettings([]byte(in)); got != want {
			t.Errorf("%q: %+v want %+v", in, got, want)
		}
	}
}

func TestSupabaseSourceLoadsTheProjectsCacheSettings(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`[{"id":"k1","org_id":"o1","project_id":"p1","credential_mode":null,"byok_fallback_to_platform":null,
		  "projects":{"credential_mode":null,"byok_fallback_to_platform":null,"cache_settings":{"exact":{"enabled":true,"ttl_seconds":120}}},
		  "orgs":{"credential_mode":"platform","byok_fallback_to_platform":false}}]`))
	}))
	defer srv.Close()
	info, err := NewSupabaseSource(srv.URL, "k").Fetch(context.Background(), h)
	if err != nil || !info.Cache.ExactEnabled || info.Cache.TTLSeconds != 120 {
		t.Fatalf("%+v %v", info, err)
	}
}
