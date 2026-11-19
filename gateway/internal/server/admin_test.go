package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/providers"
)

const (
	userJWT  = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJl"
	adminOrg = "92dc9d6c-7940-4b31-89d8-652ed39fc3d2"
	adminKey = "sk-tenant-ADMINTEST-9f3a"
)

// fakeSupabase records every RPC call so tests can assert ORDER and WHO the caller was.
type fakeSupabase struct {
	mu       sync.Mutex
	calls    []rpcCall
	canMng   string // JSON returned by can_manage_provider_credentials
	canCode  int
	create   string
	crCode   int
	markCode int
	isAdmin  string // JSON returned by is_platform_admin
	adminCode int
}

type rpcCall struct {
	fn, apikey, auth string
	payload          map[string]any
}

func newFakeSupabase() *fakeSupabase {
	return &fakeSupabase{canMng: "true", canCode: 200, crCode: 200, markCode: 204, isAdmin: "true", adminCode: 200,
		create: `[{"id":"cred-123","provider":"openai","key_hint":"…9f3a","base_url":null}]`}
}

func (f *fakeSupabase) names() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var n []string
	for _, c := range f.calls {
		n = append(n, c.fn)
	}
	return strings.Join(n, ",")
}

func (f *fakeSupabase) call(fn string) *rpcCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.calls {
		if f.calls[i].fn == fn {
			return &f.calls[i]
		}
	}
	return nil
}

func (f *fakeSupabase) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fn := strings.TrimPrefix(r.URL.Path, "/rest/v1/rpc/")
		var p map[string]any
		b, _ := io.ReadAll(r.Body)
		json.Unmarshal(b, &p)
		f.mu.Lock()
		f.calls = append(f.calls, rpcCall{fn, r.Header.Get("apikey"), r.Header.Get("Authorization"), p})
		f.mu.Unlock()
		switch fn {
		case "can_manage_provider_credentials":
			w.WriteHeader(f.canCode)
			w.Write([]byte(f.canMng))
		case "is_platform_admin":
			w.WriteHeader(f.adminCode)
			w.Write([]byte(f.isAdmin))
		case "create_provider_credential":
			w.WriteHeader(f.crCode)
			w.Write([]byte(f.create))
		case "mark_provider_credential_validated":
			w.WriteHeader(f.markCode)
		default:
			w.WriteHeader(404)
		}
	})
}

type fakeValidator struct {
	err   error
	calls []providers.Credential
	mu    sync.Mutex
}

func (v *fakeValidator) ValidateKey(_ context.Context, c providers.Credential) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.calls = append(v.calls, c)
	return v.err
}

type adminEnv struct {
	h    http.Handler
	sb   *fakeSupabase
	val  *fakeValidator
	logs *syncBuf
	cfg  *AdminConfig
}

func newAdminEnv(t *testing.T) adminEnv {
	sb := newFakeSupabase()
	srv := httptest.NewServer(sb.handler())
	t.Cleanup(srv.Close)
	val := &fakeValidator{}
	logs := &syncBuf{}
	cfg := &AdminConfig{SupabaseURL: srv.URL, PublishableKey: "sb_publishable_x", ServiceKey: "sb_secret_svc",
		Validators: map[string]providers.KeyValidator{"openai": val, "azure-openai": val, "bedrock": val},
		Endpoint: func(p string) string {
			if p == "openai" {
				return "http://mock-openai"
			}
			return ""
		}}
	d := Deps{Keys: &fakeStore{}, Admin: cfg, Log: slog.New(slog.NewJSONHandler(logs, nil))}
	return adminEnv{h: New(d), sb: sb, val: val, logs: logs, cfg: cfg}
}

func (e adminEnv) post(body, jwt string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "/admin/v1/provider-credentials", strings.NewReader(body))
	if jwt != "" {
		req.Header.Set("Authorization", "Bearer "+jwt)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func adminReqBody() string {
	return `{"org_id":"` + adminOrg + `","provider":"openai","label":"prod","api_key":"` + adminKey + `"}`
}

func TestAdminSavesAValidatedKeyInTheRightOrder(t *testing.T) {
	e := newAdminEnv(t)
	rec := e.post(adminReqBody(), userJWT)
	if rec.Code != 201 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	var out map[string]any
	json.Unmarshal(rec.Body.Bytes(), &out)
	if out["id"] != "cred-123" || out["key_hint"] != "…9f3a" || out["validated"] != true || out["provider"] != "openai" {
		t.Fatalf("%v", out)
	}
	if strings.Contains(rec.Body.String(), adminKey) {
		t.Fatal("the secret is never returned")
	}
	if got := e.sb.names(); got != "can_manage_provider_credentials,create_provider_credential,mark_provider_credential_validated" {
		t.Fatalf("authorize -> (validate with the provider) -> store -> mark validated, in that order: %s", got)
	}
	// who called what: the user's JWT for authorization and storage; the service key only to mark validated
	for _, fn := range []string{"can_manage_provider_credentials", "create_provider_credential"} {
		c := e.sb.call(fn)
		if c.auth != "Bearer "+userJWT || c.apikey != "sb_publishable_x" {
			t.Errorf("%s must run as the signed-in USER: %+v", fn, c)
		}
	}
	if c := e.sb.call("mark_provider_credential_validated"); c.apikey != "sb_secret_svc" || c.auth != "" || c.payload["p_id"] != "cred-123" {
		t.Errorf("mark validated uses the service key only: %+v", c)
	}
	if c := e.sb.call("create_provider_credential"); c.payload["p_secret"] != adminKey || c.payload["p_provider"] != "openai" || c.payload["p_org"] != adminOrg || c.payload["p_label"] != "prod" || c.payload["p_base_url"] != nil {
		t.Errorf("stored payload: %v", c.payload)
	}
	// the provider was asked with the tenant's key, at the (mock) endpoint override
	if len(e.val.calls) != 1 || e.val.calls[0].APIKey != adminKey || e.val.calls[0].BaseURL != "http://mock-openai" {
		t.Errorf("validation call: %+v", e.val.calls)
	}
}

func TestAdminAuthorizesBeforeTouchingTheProvider(t *testing.T) {
	// not an owner/admin: 403, the provider is NEVER called with the submitted key, nothing is stored
	e := newAdminEnv(t)
	e.sb.canMng = "false"
	rec := e.post(adminReqBody(), userJWT)
	if rec.Code != 403 || len(e.val.calls) != 0 || e.sb.names() != "can_manage_provider_credentials" {
		t.Fatalf("%d validator=%d calls=%s", rec.Code, len(e.val.calls), e.sb.names())
	}
	// invalid/expired session
	e = newAdminEnv(t)
	e.sb.canCode, e.sb.canMng = 401, `{"message":"JWT expired"}`
	if rec := e.post(adminReqBody(), userJWT); rec.Code != 401 || len(e.val.calls) != 0 {
		t.Fatalf("%d", rec.Code)
	}
	// missing / malformed token: rejected before any backend call
	e = newAdminEnv(t)
	for _, tok := range []string{"", "notajwt", "a.b", strings.Repeat("a.", 3000) + "b"} {
		if rec := e.post(adminReqBody(), tok); rec.Code != 401 {
			t.Errorf("token %.12q: %d", tok, rec.Code)
		}
	}
	if len(e.sb.calls) != 0 {
		t.Error("no backend call for an unauthenticated request")
	}
	// backend down: 502, and still no provider call
	e = newAdminEnv(t)
	e.sb.canCode = 500
	if rec := e.post(adminReqBody(), userJWT); rec.Code != 502 || len(e.val.calls) != 0 {
		t.Fatalf("%d", rec.Code)
	}
}

func TestAdminRequestValidation(t *testing.T) {
	e := newAdminEnv(t)
	cases := map[string]string{
		"not json":              `{`,
		"unknown field":         `{"org_id":"` + adminOrg + `","provider":"openai","api_key":"` + adminKey + `","evil":1}`,
		"bad org id":            `{"org_id":"nope","provider":"openai","api_key":"` + adminKey + `"}`,
		"unsupported":           `{"org_id":"` + adminOrg + `","provider":"mistral","api_key":"` + adminKey + `"}`,
		"short key":             `{"org_id":"` + adminOrg + `","provider":"openai","api_key":"short"}`,
		"whitespace key":        `{"org_id":"` + adminOrg + `","provider":"openai","api_key":"sk-has space inside"}`,
		"long label":            `{"org_id":"` + adminOrg + `","provider":"openai","label":"` + strings.Repeat("x", 121) + `","api_key":"` + adminKey + `"}`,
		"base_url on non-azure": `{"org_id":"` + adminOrg + `","provider":"openai","api_key":"` + adminKey + `","base_url":"https://evil.example.com"}`,
	}
	for name, body := range cases {
		if rec := e.post(body, userJWT); rec.Code != 400 {
			t.Errorf("%s: %d %s", name, rec.Code, rec.Body)
		}
	}
	if len(e.sb.calls) != 0 || len(e.val.calls) != 0 {
		t.Error("invalid requests must be rejected before any backend or provider call")
	}
	big := `{"org_id":"` + adminOrg + `","provider":"openai","api_key":"` + strings.Repeat("a", 20000) + `"}`
	if rec := e.post(big, userJWT); rec.Code != 400 {
		t.Errorf("oversized body: %d", rec.Code)
	}
}

func TestAdminSSRFGuardOnAzureEndpoints(t *testing.T) {
	for _, u := range []string{"http://res.openai.azure.com", "https://169.254.169.254", "https://127.0.0.1", "https://localhost", "https://evil.example.com",
		"https://res.openai.azure.com.evil.com", "https://user:pw@res.openai.azure.com", "https://res.openai.azure.com:8443", "https://res.openai.azure.com/path",
		"https://res.openai.azure.com?x=1", "https://[::1]", "https://10.0.0.5", "ftp://res.openai.azure.com", "https://openai.azure.com.attacker.io", ""} {
		e := newAdminEnv(t)
		body := `{"org_id":"` + adminOrg + `","provider":"azure-openai","api_key":"azurekey1234567","base_url":"` + u + `"}`
		if rec := e.post(body, userJWT); rec.Code != 400 || len(e.val.calls) != 0 {
			t.Errorf("%q must be rejected before validation: %d calls=%d", u, rec.Code, len(e.val.calls))
		}
	}
	for in, want := range map[string]string{"https://my-res.openai.azure.com": "https://my-res.openai.azure.com", "https://My-Res.OpenAI.Azure.com/": "https://my-res.openai.azure.com",
		"https://x1.cognitiveservices.azure.com:443": "https://x1.cognitiveservices.azure.com"} {
		e := newAdminEnv(t)
		body := `{"org_id":"` + adminOrg + `","provider":"azure-openai","api_key":"azurekey1234567","base_url":"` + in + `"}`
		rec := e.post(body, userJWT)
		if rec.Code != 201 || len(e.val.calls) != 1 || e.val.calls[0].BaseURL != want {
			t.Errorf("%q: %d calls=%+v", in, rec.Code, e.val.calls)
		}
	}
}

func TestAdminDoesNotStoreKeysTheProviderRejects(t *testing.T) {
	e := newAdminEnv(t)
	e.val.err = &providers.Error{Provider: "openai", Kind: providers.KindAuth, Status: 401, Message: "Incorrect API key " + adminKey}
	rec := e.post(adminReqBody(), userJWT)
	em := errBody(t, rec)
	if rec.Code != 400 || em["code"] != "invalid_provider_key" || e.sb.call("create_provider_credential") != nil {
		t.Fatalf("%d %v calls=%s", rec.Code, em, e.sb.names())
	}
	if strings.Contains(rec.Body.String(), adminKey) {
		t.Fatal("never echo the key")
	}
	// provider trouble is not a verdict on the key: 502, nothing saved, try again
	for _, kind := range []providers.ErrKind{providers.KindServer, providers.KindRateLimit, providers.KindTimeout, providers.KindNetwork} {
		e := newAdminEnv(t)
		e.val.err = &providers.Error{Provider: "openai", Kind: kind, Message: "boom " + adminKey}
		rec := e.post(adminReqBody(), userJWT)
		if rec.Code != 502 || errBody(t, rec)["code"] != "could_not_verify_key" || e.sb.call("create_provider_credential") != nil || strings.Contains(rec.Body.String()+e.logs.String(), adminKey) {
			t.Errorf("kind %d: %d %s", kind, rec.Code, rec.Body)
		}
	}
}

func TestAdminMapsDatabaseErrorsWithoutForwardingTheirText(t *testing.T) {
	for _, c := range []struct {
		code   int
		body   string
		status int
		apiErr string
	}{
		{403, `{"code":"42501","message":"not allowed ` + adminKey + `"}`, 403, "forbidden"},
		{400, `{"code":"22023","message":"bad ` + adminKey + `"}`, 400, "invalid_request"},
		{500, `{"code":"XX000","message":"internal ` + adminKey + `"}`, 502, "store_failed"},
	} {
		e := newAdminEnv(t)
		e.sb.crCode, e.sb.create = c.code, c.body
		rec := e.post(adminReqBody(), userJWT)
		if rec.Code != c.status || errBody(t, rec)["code"] != c.apiErr || strings.Contains(rec.Body.String()+e.logs.String(), adminKey) {
			t.Errorf("%d: got %d %s", c.code, rec.Code, rec.Body)
		}
		if e.sb.call("mark_provider_credential_validated") != nil {
			t.Error("nothing to mark when the key was not stored")
		}
	}
	// the key was saved but marking it validated failed: still 201, honestly reported
	e := newAdminEnv(t)
	e.sb.markCode = 500
	rec := e.post(adminReqBody(), userJWT)
	var out map[string]any
	json.Unmarshal(rec.Body.Bytes(), &out)
	if rec.Code != 201 || out["validated"] != false {
		t.Fatalf("%d %v", rec.Code, out)
	}
}

func TestAdminRateLimitIsPerOrg(t *testing.T) {
	e := newAdminEnv(t)
	now := time.Unix(1_700_000_000, 0)
	e.cfg.now = func() time.Time { return now }
	for i := 0; i < adminAttemptsPerMinute; i++ {
		if rec := e.post(adminReqBody(), userJWT); rec.Code != 201 {
			t.Fatalf("attempt %d: %d", i, rec.Code)
		}
	}
	rec := e.post(adminReqBody(), userJWT)
	if rec.Code != 429 || rec.Header().Get("Retry-After") == "" || len(e.val.calls) != adminAttemptsPerMinute {
		t.Fatalf("the 11th attempt must be refused BEFORE calling the provider: %d validations=%d", rec.Code, len(e.val.calls))
	}
	other := strings.Replace(adminReqBody(), adminOrg, "11111111-2222-3333-4444-555555555555", 1)
	if rec := e.post(other, userJWT); rec.Code != 201 {
		t.Errorf("another org is unaffected: %d", rec.Code)
	}
	now = now.Add(61 * time.Second)
	if rec := e.post(adminReqBody(), userJWT); rec.Code != 201 {
		t.Errorf("the window slides: %d", rec.Code)
	}
}

func TestAdminNeverLogsTheKeyAndIsOffWhenNotConfigured(t *testing.T) {
	e := newAdminEnv(t)
	e.post(adminReqBody(), userJWT)
	e.val.err = &providers.Error{Provider: "openai", Kind: providers.KindServer, Message: "x " + adminKey}
	e.post(adminReqBody(), userJWT)
	if strings.Contains(e.logs.String(), adminKey) || strings.Contains(e.logs.String(), userJWT) {
		t.Fatalf("secrets in logs: %s", e.logs.String())
	}
	if !strings.Contains(e.logs.String(), "provider credential saved") {
		t.Errorf("the save is logged (without the key): %s", e.logs.String())
	}
	req := httptest.NewRequest("POST", "/admin/v1/provider-credentials", strings.NewReader(adminReqBody()))
	rec := httptest.NewRecorder()
	New(Deps{Keys: &fakeStore{}, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}).ServeHTTP(rec, req)
	if rec.Code != 404 && rec.Code != 405 {
		t.Errorf("without Admin config the endpoint does not exist: %d", rec.Code)
	}
}

// Module 1.21c: a Bedrock key comes with a REGION (never a URL): the gateway builds the endpoint from it.
func TestAdminBedrockKeyNeedsAValidRegion(t *testing.T) {
	bedrockBody := func(extra string) string {
		return `{"org_id":"` + adminOrg + `","provider":"bedrock","api_key":"` + adminKey + `"` + extra + `}`
	}
	// saved: the region reaches the provider check (as the credential's Region) and the database call, and comes back in the answer
	e := newAdminEnv(t)
	e.sb.create = `[{"id":"cred-b","provider":"bedrock","key_hint":"…9f3a","base_url":null,"region":"eu-central-1"}]`
	rec := e.post(bedrockBody(`,"region":" EU-Central-1 "`), userJWT)
	if rec.Code != 201 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	var out map[string]any
	json.Unmarshal(rec.Body.Bytes(), &out)
	if out["region"] != "eu-central-1" || out["provider"] != "bedrock" {
		t.Errorf("%v", out)
	}
	if len(e.val.calls) != 1 || e.val.calls[0].Region != "eu-central-1" || e.val.calls[0].BaseURL != "" || e.val.calls[0].APIKey != adminKey {
		t.Errorf("validation call: %+v", e.val.calls)
	}
	if c := e.sb.call("create_provider_credential"); c.payload["p_region"] != "eu-central-1" || c.payload["p_provider"] != "bedrock" || c.payload["p_base_url"] != nil {
		t.Errorf("stored payload: %v", c.payload)
	}
	// rejected before ANY backend or provider call
	for name, body := range map[string]string{
		"no region":               bedrockBody(``),
		"host instead of region":  bedrockBody(`,"region":"evil.example.com"`),
		"region with a path":      bedrockBody(`,"region":"us-east-1/../x"`),
		"look-alike host":         bedrockBody(`,"region":"us-east-1.evil.com"`),
		"a URL":                   bedrockBody(`,"region":"https://bedrock-runtime.us-east-1.amazonaws.com"`),
		"base_url on bedrock":     bedrockBody(`,"region":"us-east-1","base_url":"https://evil.example.com"`),
		"region on another provider": `{"org_id":"` + adminOrg + `","provider":"openai","api_key":"` + adminKey + `","region":"us-east-1"}`,
	} {
		e := newAdminEnv(t)
		if rec := e.post(body, userJWT); rec.Code != 400 || len(e.sb.calls) != 0 || len(e.val.calls) != 0 {
			t.Errorf("%s: %d calls=%d/%d %s", name, rec.Code, len(e.sb.calls), len(e.val.calls), rec.Body)
		}
	}
}
