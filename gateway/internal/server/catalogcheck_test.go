package server

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

type fakeLister struct {
	list  providers.ModelList
	err   error
	calls atomic.Int32
	creds []providers.Credential
}

func (f *fakeLister) ListModels(_ context.Context, c providers.Credential) (providers.ModelList, error) {
	f.calls.Add(1)
	f.creds = append(f.creds, c)
	return f.list, f.err
}

func ml(ids ...string) providers.ModelList {
	var l providers.ModelList
	for _, id := range ids {
		l.Models = append(l.Models, providers.ProviderModel{ID: id})
	}
	return l
}

const platformSecret = "sk-PLATFORM-secret-4242"

type ccEnv struct {
	h                    http.Handler
	sb                   *fakeSupabase
	openai, anth, google *fakeLister
	logs                 *syncBuf
}

func newCCEnv(t *testing.T) ccEnv {
	sb := newFakeSupabase()
	srv := httptest.NewServer(sb.handler())
	t.Cleanup(srv.Close)
	ma := 8192
	models := fakeModels{
		"gpt-5":    {PublicName: "gpt-5", ContextLength: 272000, Routes: []catalog.Route{{Provider: "azure-openai", ProviderModelID: "gpt-5", Priority: 1, Enabled: true}, {Provider: "openai", ProviderModelID: "gpt-5", Priority: 2, Enabled: true}}},
		"gpt-gone": {PublicName: "gpt-gone", ContextLength: 1000, Routes: []catalog.Route{{Provider: "openai", ProviderModelID: "gpt-gone", Priority: 1, Enabled: true}}},
		"claude":   {PublicName: "claude-sonnet-5-5", ContextLength: 200000, MaxOutputTokens: &ma, Routes: []catalog.Route{{Provider: "anthropic", ProviderModelID: "claude-sonnet-5-5", Priority: 1, Enabled: true}}},
	}
	e := ccEnv{sb: sb, openai: &fakeLister{list: ml("gpt-5-2025-08-07", "gpt-5-mini", "o3")}, anth: &fakeLister{list: ml("claude-sonnet-5-5")}, google: &fakeLister{list: ml("gemini-2.5-pro")}, logs: &syncBuf{}}
	cfg := &AdminConfig{SupabaseURL: srv.URL, PublishableKey: "sb_publishable_x", ServiceKey: "sb_secret_svc",
		Listers: map[string]providers.ModelLister{"openai": e.openai, "anthropic": e.anth, "google": e.google},
		PlatformCred: func(_ context.Context, p string) (providers.Credential, bool) {
			if p == "google" {
				return providers.Credential{}, false // no platform key for Google on this gateway
			}
			return providers.Credential{APIKey: platformSecret, BaseURL: "http://mock-" + p}, true
		}}
	e.h = New(Deps{Keys: &fakeStore{}, Admin: cfg, Models: models, Log: slog.New(slog.NewJSONHandler(e.logs, nil))})
	return e
}

func (e ccEnv) post(jwt string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "/admin/v1/catalog-check", strings.NewReader("{}"))
	if jwt != "" {
		req.Header.Set("Authorization", "Bearer "+jwt)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

type ccOut struct {
	Providers []struct {
		Provider string `json:"provider"`
		Status   string `json:"status"`
		Message  string `json:"message"`
		Listed   int    `json:"listed"`
		Checked  int    `json:"checked"`
		Missing  []struct {
			Model           string `json:"model"`
			ProviderModelID string `json:"provider_model_id"`
		} `json:"missing"`
		FoundAs []struct {
			ProviderModelID string `json:"provider_model_id"`
			FoundAs         string `json:"found_as"`
		} `json:"found_as"`
		Extra []struct {
			ID string `json:"id"`
		} `json:"extra"`
	} `json:"providers"`
}

func TestCatalogCheckReportsMissingDatedAndExtraAndSkipsProvidersWithoutKeys(t *testing.T) {
	e := newCCEnv(t)
	rec := e.post(userJWT)
	if rec.Code != 200 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	var out ccOut
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || len(out.Providers) != 3 {
		t.Fatalf("%v %s", err, rec.Body)
	}
	by := map[string]int{}
	for i, p := range out.Providers {
		by[p.Provider] = i
	}
	if out.Providers[0].Provider != "anthropic" || out.Providers[1].Provider != "google" || out.Providers[2].Provider != "openai" {
		t.Errorf("providers are sorted: %+v", out.Providers)
	}
	o := out.Providers[by["openai"]]
	// our openai routes: gpt-5 (found as the dated id) and gpt-gone (not listed); azure-openai routes are not part of this check
	if o.Status != "ok" || o.Checked != 2 || o.Listed != 3 || len(o.Missing) != 1 || o.Missing[0].ProviderModelID != "gpt-gone" || len(o.FoundAs) != 1 || o.FoundAs[0].FoundAs != "gpt-5-2025-08-07" {
		t.Errorf("openai: %+v", o)
	}
	if len(o.Extra) != 2 || o.Extra[0].ID != "gpt-5-mini" || o.Extra[1].ID != "o3" {
		t.Errorf("openai extras: %+v", o.Extra)
	}
	if a := out.Providers[by["anthropic"]]; a.Status != "ok" || len(a.Missing) != 0 || a.Checked != 1 {
		t.Errorf("anthropic: %+v", a)
	}
	g := out.Providers[by["google"]]
	if g.Status != "no_credentials" || e.google.calls.Load() != 0 || g.Listed != 0 {
		t.Errorf("google has no platform key: no call, clear status: %+v calls=%d", g, e.google.calls.Load())
	}
	// the lister got the PLATFORM credential (with the endpoint override), and the response never carries a key
	if len(e.openai.creds) != 1 || e.openai.creds[0].APIKey != platformSecret || e.openai.creds[0].BaseURL != "http://mock-openai" {
		t.Errorf("credential used: %+v", e.openai.creds)
	}
	if strings.Contains(rec.Body.String(), platformSecret) || strings.Contains(e.logs.String(), platformSecret) {
		t.Error("the platform key must never appear in the response or the logs")
	}
	// authorization ran as the signed-in USER, and nothing was written
	if c := e.sb.call("is_platform_admin"); c == nil || c.auth != "Bearer "+userJWT || c.apikey != "sb_publishable_x" {
		t.Errorf("is_platform_admin must run as the user: %+v", c)
	}
	if got := e.sb.names(); got != "is_platform_admin" {
		t.Errorf("only the permission check touches the backend: %s", got)
	}
}

func TestCatalogCheckIsForPlatformAdminsOnlyAndCallsNoProviderOtherwise(t *testing.T) {
	for name, tc := range map[string]struct {
		jwt     string
		isAdmin string
		code    int
		want    int
	}{
		"not a platform admin": {userJWT, "false", 200, 403},
		"no token":             {"", "true", 200, 401},
		"expired session":      {userJWT, "{}", 401, 401},
		"backend down":         {userJWT, "{}", 500, 502},
		"garbage answer":       {userJWT, "maybe", 200, 403},
	} {
		e := newCCEnv(t)
		e.sb.isAdmin, e.sb.adminCode = tc.isAdmin, tc.code
		rec := e.post(tc.jwt)
		if rec.Code != tc.want {
			t.Errorf("%s: %d, want %d: %s", name, rec.Code, tc.want, rec.Body)
		}
		if e.openai.calls.Load()+e.anth.calls.Load()+e.google.calls.Load() != 0 {
			t.Errorf("%s: no provider may be called for a refused request", name)
		}
	}
}

func TestCatalogCheckProviderFailuresAreClassifiedWithoutLeakingText(t *testing.T) {
	e := newCCEnv(t)
	e.openai.err = &providers.Error{Provider: "openai", Kind: providers.KindAuth, Status: 401, Message: "Incorrect API key provided: " + platformSecret}
	e.anth.err = &providers.Error{Provider: "anthropic", Kind: providers.KindNetwork, Message: "dial tcp 10.1.2.3: connection refused, key " + platformSecret, Cause: errors.New("boom")}
	rec := e.post(userJWT)
	var out ccOut
	json.Unmarshal(rec.Body.Bytes(), &out)
	got := map[string]string{}
	for _, p := range out.Providers {
		got[p.Provider] = p.Status
	}
	if rec.Code != 200 || got["openai"] != "auth_failed" || got["anthropic"] != "unavailable" || got["google"] != "no_credentials" {
		t.Errorf("%d %v", rec.Code, got)
	}
	if strings.Contains(rec.Body.String(), platformSecret) || strings.Contains(rec.Body.String(), "10.1.2.3") || strings.Contains(e.logs.String(), platformSecret) {
		t.Errorf("provider error text must not reach the caller or the logs: %s", rec.Body)
	}
}

func TestCatalogCheckIsRateLimited(t *testing.T) {
	e := newCCEnv(t)
	for i := 0; i < catalogCheckPerMinute; i++ {
		if rec := e.post(userJWT); rec.Code != 200 {
			t.Fatalf("call %d: %d", i+1, rec.Code)
		}
	}
	before := e.openai.calls.Load()
	rec := e.post(userJWT)
	if rec.Code != 429 || rec.Header().Get("Retry-After") != "60" || e.openai.calls.Load() != before {
		t.Errorf("%d retry-after=%q calls %d->%d", rec.Code, rec.Header().Get("Retry-After"), before, e.openai.calls.Load())
	}
}
