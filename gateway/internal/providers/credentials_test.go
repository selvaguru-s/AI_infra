package providers

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakePlatform map[string]string // provider -> key

func (f fakePlatform) Get(_ context.Context, _, _, p string) (Credential, bool) {
	k, ok := f[p]
	return Credential{APIKey: k}, ok
}

type fakeBYOK struct {
	keys   map[string]string // provider -> key
	status map[string]BYOKStatus
}

func (f fakeBYOK) Lookup(_ context.Context, org, p string) (Credential, string, BYOKStatus) {
	if st, ok := f.status[p]; ok {
		return Credential{}, "", st
	}
	if k, ok := f.keys[p]; ok {
		return Credential{APIKey: k}, "cred-" + p, BYOKFound
	}
	return Credential{}, "", BYOKNone
}

func keysOf(cs []CredChoice) string {
	var out []string
	for _, c := range cs {
		out = append(out, string(c.Source)+":"+c.Cred.APIKey)
	}
	return strings.Join(out, ",")
}

func TestAccessModesMatrix(t *testing.T) {
	plat := fakePlatform{"openai": "OURS-openai", "anthropic": "OURS-anthropic"}
	byok := fakeBYOK{keys: map[string]string{"openai": "THEIRS-openai"}, status: map[string]BYOKStatus{"google": BYOKUnavailable}}
	r := &Resolver{Platform: plat, BYOK: byok}
	plat["google"] = "OURS-google"
	cases := []struct {
		name     string
		mode     string
		fallback bool
		provider string
		want     string
	}{
		{"platform ignores tenant keys", "platform", false, "openai", "platform:OURS-openai"},
		{"empty mode is platform", "", false, "openai", "platform:OURS-openai"},
		{"platform without our key", "platform", false, "deepseek", ""},
		{"byok uses only the tenant key", "byok", false, "openai", "byok:THEIRS-openai"},
		{"byok never uses ours when the tenant has no key", "byok", false, "anthropic", ""},
		{"byok with fallback: theirs first, then ours", "byok", true, "openai", "byok:THEIRS-openai,platform:OURS-openai"},
		{"byok with fallback but no key of theirs stays unavailable", "byok", true, "anthropic", ""},
		{"hybrid: their key where they have one", "hybrid", false, "openai", "byok:THEIRS-openai"},
		{"hybrid: ours where they have none", "hybrid", false, "anthropic", "platform:OURS-anthropic"},
		{"hybrid without our key for that provider", "hybrid", false, "deepseek", ""},
		{"hybrid + fallback: theirs then ours", "hybrid", true, "openai", "byok:THEIRS-openai,platform:OURS-openai"},
		{"key store down, hybrid, no fallback: never silently use ours", "hybrid", false, "google", ""},
		{"key store down, no fallback, byok", "byok", false, "google", ""},
		{"key store down, fallback opted in: ours", "hybrid", true, "google", "platform:OURS-google"},
		{"unknown mode is refused", "weird", false, "openai", ""},
	}
	for _, c := range cases {
		got := keysOf(r.Resolve(context.Background(), Tenant{OrgID: "o", Mode: c.mode, ByokFallback: c.fallback}, c.provider))
		if got != c.want {
			t.Errorf("%s: got %q want %q", c.name, got, c.want)
		}
	}
	// BYOK choices carry the credential id (per-tenant breaker isolation); platform choices do not
	cs := r.Resolve(context.Background(), Tenant{OrgID: "o", Mode: "hybrid", ByokFallback: true}, "openai")
	if cs[0].ID != "cred-openai" || cs[1].ID != "" {
		t.Errorf("ids: %+v", cs)
	}
	if (&Resolver{Platform: plat}).Resolve(context.Background(), Tenant{Mode: "byok"}, "openai") != nil {
		t.Error("no BYOK source configured: byok finds nothing")
	}
}

func TestCredentialNeverPrintsItsSecret(t *testing.T) {
	c := Credential{APIKey: "sk-SUPER-SECRET", BaseURL: "https://x"}
	for _, s := range []string{fmt.Sprint(c), fmt.Sprintf("%v", c), fmt.Sprintf("%+v", c), fmt.Sprintf("%#v", c), fmt.Sprint(&c), fmt.Sprint(CredChoice{Cred: c})} {
		if strings.Contains(s, "SUPER-SECRET") {
			t.Errorf("secret leaked via formatting: %s", s)
		}
	}
	e := &Error{Provider: "p", Cause: fmt.Errorf("call failed for %v", c)}
	if strings.Contains(e.Error(), "SUPER-SECRET") {
		t.Error("secret leaked via an error")
	}
}

// ---------- VaultBYOK ----------

type storeFake struct {
	mu      sync.Mutex
	rows    map[string]string // org|provider -> JSON row
	status  int
	calls   atomic.Int32
	lastKey string
	lastReq map[string]string
}

func (s *storeFake) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.calls.Add(1)
		s.mu.Lock()
		defer s.mu.Unlock()
		s.lastKey = r.Header.Get("apikey")
		b, _ := io.ReadAll(r.Body)
		json.Unmarshal(b, &s.lastReq)
		if r.URL.Path != "/rest/v1/rpc/get_provider_credentials" {
			w.WriteHeader(404)
			return
		}
		if s.status != 0 {
			w.WriteHeader(s.status)
			w.Write([]byte(`{"message":"boom p_org=` + s.lastReq["p_org"] + `"}`))
			return
		}
		if row, ok := s.rows[s.lastReq["p_org"]+"|"+s.lastReq["p_provider"]]; ok {
			w.Write([]byte("[" + row + "]"))
			return
		}
		w.Write([]byte("[]"))
	})
}

func newVault(t *testing.T, s *storeFake) (*VaultBYOK, *time.Time) {
	srv := httptest.NewServer(s.handler())
	t.Cleanup(srv.Close)
	v := NewVaultBYOK(srv.URL, "sb_secret_service", 60*time.Second, func(p string) string {
		if p == "openai" {
			return "http://mock-openai"
		}
		return ""
	})
	now := time.Unix(1_700_000_000, 0)
	v.now = func() time.Time { return now }
	return v, &now
}

const row = `{"id":"cred-1","provider":"openai","secret":"sk-tenant-key","base_url":null}`

func TestVaultBYOKLookupAndCaching(t *testing.T) {
	s := &storeFake{rows: map[string]string{"org-1|openai": row, "org-1|azure-openai": `{"id":"cred-2","secret":"azk","base_url":"https://my.openai.azure.com/"}`}}
	v, now := newVault(t, s)
	c, id, st := v.Lookup(context.Background(), "org-1", "openai")
	if st != BYOKFound || c.APIKey != "sk-tenant-key" || id != "cred-1" || c.BaseURL != "http://mock-openai" {
		t.Fatalf("%+v %s %v", c, id, st)
	}
	if s.lastKey != "sb_secret_service" || s.lastReq["p_org"] != "org-1" || s.lastReq["p_provider"] != "openai" {
		t.Errorf("service-role RPC call: %s %v", s.lastKey, s.lastReq)
	}
	for i := 0; i < 5; i++ {
		v.Lookup(context.Background(), "org-1", "openai")
	}
	if s.calls.Load() != 1 {
		t.Fatalf("fresh entries are served from memory: %d calls", s.calls.Load())
	}
	// the tenant's own Azure endpoint wins over any platform override; trailing slash trimmed
	if c, _, _ := v.Lookup(context.Background(), "org-1", "azure-openai"); c.BaseURL != "https://my.openai.azure.com" || c.APIKey != "azk" {
		t.Errorf("azure: %+v", c)
	}
	// no key: cached briefly as "none"
	if _, _, st := v.Lookup(context.Background(), "org-2", "openai"); st != BYOKNone {
		t.Errorf("no key: %v", st)
	}
	n := s.calls.Load()
	v.Lookup(context.Background(), "org-2", "openai")
	if s.calls.Load() != n {
		t.Error("negative result is cached")
	}
	// a key saved later shows up after the TTL
	s.rows["org-2|openai"] = row
	*now = now.Add(61 * time.Second)
	if _, _, st := v.Lookup(context.Background(), "org-2", "openai"); st != BYOKFound {
		t.Errorf("after TTL: %v", st)
	}
}

func TestVaultBYOKRevocationAfterTTLAndOutageBehavior(t *testing.T) {
	s := &storeFake{rows: map[string]string{"org-1|openai": row}}
	v, now := newVault(t, s)
	v.Lookup(context.Background(), "org-1", "openai")

	delete(s.rows, "org-1|openai") // revoked
	*now = now.Add(61 * time.Second)
	if _, _, st := v.Lookup(context.Background(), "org-1", "openai"); st != BYOKNone {
		t.Fatalf("a revoked key stops working after the TTL: %v", st)
	}

	// outage: an already-known key keeps working (stale) ...
	s.rows["org-1|openai"] = row
	*now = now.Add(61 * time.Second)
	v.Lookup(context.Background(), "org-1", "openai")
	s.status = 503
	*now = now.Add(61 * time.Second)
	c, _, st := v.Lookup(context.Background(), "org-1", "openai")
	if st != BYOKFound || c.APIKey != "sk-tenant-key" {
		t.Fatalf("stale key during an outage: %v", st)
	}
	n := s.calls.Load()
	for i := 0; i < 20; i++ {
		v.Lookup(context.Background(), "org-1", "openai")
	}
	if s.calls.Load() != n {
		t.Errorf("after a failed fetch the store is not hammered (backoff): %d extra calls", s.calls.Load()-n)
	}
	// ... but never beyond StaleMax
	*now = now.Add(2 * time.Hour)
	*now = now.Add(10 * time.Second)
	if _, _, st := v.Lookup(context.Background(), "org-1", "openai"); st != BYOKUnavailable {
		t.Errorf("past StaleMax the state is unknown: %v", st)
	}
	// an org we never looked up + outage = unavailable (NOT "none": the resolver must not fall back silently)
	if _, _, st := v.Lookup(context.Background(), "org-9", "openai"); st != BYOKUnavailable {
		t.Errorf("unknown during outage: %v", st)
	}
	// recovery
	s.status = 0
	*now = now.Add(10 * time.Second)
	if _, _, st := v.Lookup(context.Background(), "org-1", "openai"); st != BYOKFound {
		t.Errorf("recovered: %v", st)
	}
}

func TestVaultBYOKConcurrentLookupsShareOneFetch(t *testing.T) {
	s := &storeFake{rows: map[string]string{"org-1|openai": row}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(100 * time.Millisecond)
		s.handler().ServeHTTP(w, r)
	}))
	defer srv.Close()
	v := NewVaultBYOK(srv.URL, "k", time.Minute, nil)
	var wg sync.WaitGroup
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); v.Lookup(context.Background(), "org-1", "openai") }()
	}
	wg.Wait()
	if s.calls.Load() != 1 {
		t.Fatalf("%d fetches for 40 concurrent lookups", s.calls.Load())
	}
}

func TestVaultBYOKNeverLogsOrExposesSecrets(t *testing.T) {
	s := &storeFake{rows: map[string]string{"org-1|openai": row}, status: 500}
	v, _ := newVault(t, s)
	_, _, st := v.Lookup(context.Background(), "org-1", "openai")
	if st != BYOKUnavailable {
		t.Fatal(st)
	}
	// the error path never includes the response body (which can echo parameters)
	if _, err := v.fetch("org-1", "openai"); err == nil || strings.Contains(err.Error(), "p_org") {
		t.Errorf("error text must not include the response body: %v", err)
	}
	s.status = 0
	c, _, _ := func() (Credential, string, BYOKStatus) {
		v.failUntil = time.Time{}
		return v.Lookup(context.Background(), "org-1", "openai")
	}()
	if strings.Contains(fmt.Sprintf("%v %+v %#v", c, c, c), "sk-tenant-key") {
		t.Error("the Credential type redacts its key when printed")
	}
}

func TestVaultBYOKBoundedMemory(t *testing.T) {
	s := &storeFake{rows: map[string]string{}}
	v, _ := newVault(t, s)
	v.maxEntries = 50
	for i := 0; i < 500; i++ {
		v.Lookup(context.Background(), fmt.Sprintf("org-%d", i), "openai")
	}
	v.mu.Lock()
	n := len(v.cache)
	v.mu.Unlock()
	if n > 51 {
		t.Fatalf("cache must stay bounded: %d entries", n)
	}
}

// Module 1.21c: a tenant's own Bedrock key carries its region; the endpoint override (a mock) still applies when the platform sets one.
func TestVaultBYOKReturnsTheBedrockRegion(t *testing.T) {
	s := &storeFake{rows: map[string]string{
		"org-1|bedrock": `{"id":"cred-b","secret":"bedrock-api-key-1","base_url":null,"region":"eu-west-1"}`,
		"org-2|bedrock": `{"id":"cred-c","secret":"bedrock-api-key-2","base_url":null,"region":null}`,
	}}
	v, _ := newVault(t, s)
	if c, id, st := v.Lookup(context.Background(), "org-1", "bedrock"); st != BYOKFound || id != "cred-b" || c.APIKey != "bedrock-api-key-1" || c.Region != "eu-west-1" || c.BaseURL != "" {
		t.Errorf("%+v %s %v", c, id, st)
	}
	if c, _, st := v.Lookup(context.Background(), "org-2", "bedrock"); st != BYOKFound || c.Region != "" {
		t.Errorf("a row without a region has none: %+v", c)
	}
	// the key never shows up when a credential is printed, the region may
	c := Credential{APIKey: "bedrock-api-key-1", Region: "eu-west-1"}
	if strings.Contains(c.String(), "bedrock-api-key-1") || !strings.Contains(c.String(), "eu-west-1") {
		t.Errorf("String(): %s", c.String())
	}
	// platform credentials read the region from the environment
	env := &EnvCredentials{env: func(k string) string {
		return map[string]string{"BEDROCK_API_KEY": "platform-key-1", "BEDROCK_REGION": "us-west-2"}[k]
	}}
	if got, ok := env.Get(context.Background(), "", "", "bedrock"); !ok || got.Region != "us-west-2" || got.APIKey != "platform-key-1" {
		t.Errorf("env: %+v %v", got, ok)
	}
}
