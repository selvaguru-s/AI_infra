package server

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/breaker"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

const (
	ourOpenAI    = "OURS-openai-platform-key"
	theirOpenAI  = "THEIRS-openai-tenant-secret"
	ourAnthropic = "OURS-anthropic-platform-key"
)

// credProvider records which API key each call used and can fail for specific keys.
type credProvider struct {
	name  string
	mu    sync.Mutex
	used  []string
	fails map[string]error // api key -> error to return
}

func (p *credProvider) Name() string { return p.name }
func (p *credProvider) Chat(ctx context.Context, c providers.ChatCall) (*providers.ChatResult, error) {
	p.mu.Lock()
	p.used = append(p.used, c.Cred.APIKey)
	err := p.fails[c.Cred.APIKey]
	p.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return &providers.ChatResult{Body: []byte(`{"id":"x","choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`),
		Usage: chat.Usage{PromptTokens: 10, CompletionTokens: 5}}, nil
}
func (p *credProvider) ChatStream(ctx context.Context, c providers.ChatCall) (providers.ChatStream, error) {
	p.mu.Lock()
	p.used = append(p.used, c.Cred.APIKey)
	err := p.fails[c.Cred.APIKey]
	p.mu.Unlock()
	if err != nil {
		return nil, err
	}
	st := newFakeStream(ck(`{"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}`))
	st.ctx = ctx
	return st, nil
}
func (p *credProvider) keys() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return strings.Join(p.used, ",")
}

type memBYOK map[string]string // provider -> tenant key ("" with status unavailable handled separately)

func (m memBYOK) Lookup(_ context.Context, org, provider string) (providers.Credential, string, providers.BYOKStatus) {
	if k, ok := m[provider]; ok {
		return providers.Credential{APIKey: k}, "cred-" + provider, providers.BYOKFound
	}
	return providers.Credential{}, "", providers.BYOKNone
}

type credEnv struct {
	h    http.Handler
	oa   *credProvider
	an   *credProvider
	logs *syncBuf
	br   *breaker.Breaker
}

func newCredEnv(t *testing.T, info keystore.KeyInfo, byok memBYOK) credEnv {
	t.Helper()
	oa := &credProvider{name: "openai", fails: map[string]error{}}
	an := &credProvider{name: "anthropic", fails: map[string]error{}}
	logs := &syncBuf{}
	br := breaker.New(breaker.DefaultConfig())
	maxOut := 1000
	d := Deps{
		Keys: oneKey{info}, Providers: providers.NewRegistry(oa, an), Breaker: br, Log: slogJSON(logs),
		Creds: &providers.Resolver{Platform: fakeEnvCreds{"openai": ourOpenAI, "anthropic": ourAnthropic}, BYOK: byok},
		Models: fakeModels{
			"gpt-x":    {PublicName: "gpt-x", MaxOutputTokens: &maxOut, Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{{Provider: "openai", ProviderModelID: "gpt-x", Priority: 1, Enabled: true, InputPrice: 1, OutputPrice: 2}}},
			"claude-x": {PublicName: "claude-x", Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{{Provider: "anthropic", ProviderModelID: "claude-x", Priority: 1, Enabled: true, InputPrice: 1, OutputPrice: 2}}},
		},
	}
	return credEnv{h: New(d), oa: oa, an: an, logs: logs, br: br}
}

type fakeEnvCreds map[string]string

func (f fakeEnvCreds) Get(_ context.Context, _, _, p string) (providers.Credential, bool) {
	k, ok := f[p]
	return providers.Credential{APIKey: k}, ok
}

func keyInfo(mode string, fallback bool) keystore.KeyInfo {
	return keystore.KeyInfo{ID: "k", OrgID: "org-1", ProjectID: "p", Prefix: "gw_live_0123", CredentialMode: mode, ByokFallback: fallback}
}

func (e credEnv) chat(model string) *httptestRec {
	return post(e.h, `{"model":"`+model+`","messages":[{"role":"user","content":"hi"}]}`, goodKey)
}

type httptestRec = httptest.ResponseRecorder

func TestPlatformModeUsesOurKeysAndIgnoresTenantKeys(t *testing.T) {
	e := newCredEnv(t, keyInfo("platform", false), memBYOK{"openai": theirOpenAI})
	rec := e.chat("gpt-x")
	if rec.Code != 200 || e.oa.keys() != ourOpenAI || rec.Header().Get("x-gateway-credential") != "platform" {
		t.Fatalf("%d used=%s hdr=%v", rec.Code, e.oa.keys(), rec.Header())
	}
	if l := e.logs.String(); !strings.Contains(l, `"credential_source":"platform"`) || !strings.Contains(l, `"billed_by":"platform"`) {
		t.Fatalf("log: %s", l)
	}
	if trailOf(rec) != "openai=ok" {
		t.Errorf("trail: %s", trailOf(rec))
	}
}

func TestByokModeUsesTheTenantKeyOnly(t *testing.T) {
	e := newCredEnv(t, keyInfo("byok", false), memBYOK{"openai": theirOpenAI})
	rec := e.chat("gpt-x")
	if rec.Code != 200 || e.oa.keys() != theirOpenAI || rec.Header().Get("x-gateway-credential") != "byok" || trailOf(rec) != "openai:byok=ok" {
		t.Fatalf("%d used=%s hdr=%v", rec.Code, e.oa.keys(), rec.Header())
	}
	if l := e.logs.String(); !strings.Contains(l, `"credential_source":"byok"`) || !strings.Contains(l, `"billed_by":"tenant"`) {
		t.Fatalf("BYOK traffic must be marked as paid by the tenant: %s", l)
	}
	// no key of theirs for anthropic: a clear, fixable 400 — and our key is NEVER used
	rec = e.chat("claude-x")
	em := errBody(t, rec)
	if rec.Code != 400 || em["code"] != "byok_key_required" || !strings.Contains(em["message"].(string), "anthropic") || e.an.keys() != "" {
		t.Fatalf("%d %v used=%q", rec.Code, em, e.an.keys())
	}
}

func TestHybridUsesTheirKeyWhereTheyHaveOneAndOursElsewhere(t *testing.T) {
	e := newCredEnv(t, keyInfo("hybrid", false), memBYOK{"openai": theirOpenAI})
	if e.chat("gpt-x"); e.oa.keys() != theirOpenAI {
		t.Fatalf("openai: %s", e.oa.keys())
	}
	rec := e.chat("claude-x")
	if rec.Code != 200 || e.an.keys() != ourAnthropic || rec.Header().Get("x-gateway-credential") != "platform" {
		t.Fatalf("provider without a tenant key goes to the platform: %d %s", rec.Code, e.an.keys())
	}
}

func TestByokFallbackToPlatformOnlyWhenOptedIn(t *testing.T) {
	rate := &providers.Error{Provider: "openai", Kind: providers.KindRateLimit, Status: 429, Message: "slow", RetryAfter: 3 * time.Second}
	// opted in: their key is rate limited -> ours serves the request
	e := newCredEnv(t, keyInfo("byok", true), memBYOK{"openai": theirOpenAI})
	e.oa.fails[theirOpenAI] = rate
	rec := e.chat("gpt-x")
	if rec.Code != 200 || e.oa.keys() != theirOpenAI+","+ourOpenAI || trailOf(rec) != "openai:byok=rate_limited,openai=ok" || rec.Header().Get("x-gateway-credential") != "platform" {
		t.Fatalf("%d used=%s trail=%s", rec.Code, e.oa.keys(), trailOf(rec))
	}
	if l := e.logs.String(); !strings.Contains(l, `"billed_by":"platform"`) {
		t.Errorf("the fallback call is paid by the platform: %s", l)
	}
	// default (opt-out): the tenant's own rate limit is THEIR problem; our key is never touched
	e2 := newCredEnv(t, keyInfo("byok", false), memBYOK{"openai": theirOpenAI})
	e2.oa.fails[theirOpenAI] = rate
	rec = e2.chat("gpt-x")
	if rec.Code != 429 || strings.Contains(e2.oa.keys(), "OURS") || rec.Header().Get("Retry-After") != "3" {
		t.Fatalf("without fallback: %d used=%s", rec.Code, e2.oa.keys())
	}
	// a rejected tenant key (revoked at the provider) also fails over when allowed; caller errors do not
	e3 := newCredEnv(t, keyInfo("hybrid", true), memBYOK{"openai": theirOpenAI})
	e3.oa.fails[theirOpenAI] = &providers.Error{Provider: "openai", Kind: providers.KindAuth, Status: 401, Message: "bad key"}
	if rec := e3.chat("gpt-x"); rec.Code != 200 || trailOf(rec) != "openai:byok=auth_error,openai=ok" {
		t.Fatalf("%d %s", rec.Code, trailOf(rec))
	}
	e4 := newCredEnv(t, keyInfo("hybrid", true), memBYOK{"openai": theirOpenAI})
	e4.oa.fails[theirOpenAI] = &providers.Error{Provider: "openai", Kind: providers.KindBadRequest, Status: 400, Message: "bad prompt"}
	if rec := e4.chat("gpt-x"); rec.Code != 400 || strings.Contains(e4.oa.keys(), "OURS") {
		t.Fatalf("a 400 caused by the prompt is returned, not retried on our key: %d %s", rec.Code, e4.oa.keys())
	}
}

func TestOneTenantsBrokenKeyNeverTripsAnotherCircuit(t *testing.T) {
	e := newCredEnv(t, keyInfo("hybrid", true), memBYOK{"openai": theirOpenAI})
	e.oa.fails[theirOpenAI] = &providers.Error{Provider: "openai", Kind: providers.KindAuth, Status: 401, Message: "revoked"}
	for i := 0; i < 5; i++ { // five failures on the tenant's key open ITS circuit
		if rec := e.chat("gpt-x"); rec.Code != 200 {
			t.Fatal(rec.Code)
		}
	}
	rec := e.chat("gpt-x")
	if trailOf(rec) != "openai:byok=circuit_open,openai=ok" {
		t.Fatalf("the tenant's circuit is open; our key still serves: %s", trailOf(rec))
	}
	// the PLATFORM circuit for the same route is untouched (it saw only successes)
	plat := breakerKey(routeAttempt{route: catalog.Route{Provider: "openai", ProviderModelID: "gpt-x"}, source: providers.SourcePlatform})
	if ok, _ := e.br.Allow(plat); !ok {
		t.Fatal("platform traffic must not be blocked by a tenant's bad key")
	}
	e.br.Success(plat)
	// and a different tenant key has a different circuit
	a := routeAttempt{route: catalog.Route{Provider: "openai", ProviderModelID: "gpt-x"}, source: providers.SourceBYOK, credID: "cred-A"}
	b := a
	b.credID = "cred-B"
	if breakerKey(a) == breakerKey(b) || breakerKey(a) == plat {
		t.Fatal("circuits are keyed per tenant credential")
	}
}

func TestSecretsNeverAppearInResponsesLogsOrErrors(t *testing.T) {
	e := newCredEnv(t, keyInfo("byok", true), memBYOK{"openai": theirOpenAI})
	e.oa.fails[theirOpenAI] = &providers.Error{Provider: "openai", Kind: providers.KindServer, Status: 500, Message: "upstream error for key " + theirOpenAI}
	e.oa.fails[ourOpenAI] = &providers.Error{Provider: "openai", Kind: providers.KindServer, Status: 500, Message: "upstream error for key " + ourOpenAI}
	rec := e.chat("gpt-x")
	all := rec.Body.String() + rec.Header().Get("x-gateway-route-trail") + e.logs.String()
	for h, v := range rec.Header() {
		all += h + strings.Join(v, ",")
	}
	if strings.Contains(all, "THEIRS-openai-tenant-secret") || strings.Contains(all, "OURS-openai-platform-key") {
		t.Fatalf("a provider key leaked into the response or logs:\n%s", all)
	}
}

func TestStreamingAndOtherEndpointsUseTheSameCredentialRules(t *testing.T) {
	e := newCredEnv(t, keyInfo("byok", false), memBYOK{"openai": theirOpenAI})
	rec := post(e.h, `{"model":"gpt-x","stream":true,"messages":[{"role":"user","content":"hi"}]}`, goodKey)
	if rec.Code != 200 || e.oa.keys() != theirOpenAI || rec.Header().Get("x-gateway-credential") != "byok" || trailOf(rec) != "openai:byok=ok" {
		t.Fatalf("stream: %d %s %v", rec.Code, e.oa.keys(), rec.Header())
	}
	if l := e.logs.String(); !strings.Contains(l, `"credential_source":"byok"`) {
		t.Errorf("stream log: %s", l)
	}
	// BYOK + a model nobody can serve for this tenant: the stream error is the same helpful 400
	rec = post(e.h, `{"model":"claude-x","stream":true,"messages":[{"role":"user","content":"hi"}]}`, goodKey)
	if em := errBody(t, rec); rec.Code != 400 || em["code"] != "byok_key_required" {
		t.Fatalf("%d %v", rec.Code, em)
	}
}

func TestFallbackAttemptsCountTowardTheThreeRouteLimit(t *testing.T) {
	// one route expands to two attempts (theirs, ours); both fail -> exactly those two are tried
	e := newCredEnv(t, keyInfo("byok", true), memBYOK{"openai": theirOpenAI})
	e.oa.fails[theirOpenAI] = &providers.Error{Provider: "openai", Kind: providers.KindServer, Status: 500, Message: "a"}
	e.oa.fails[ourOpenAI] = &providers.Error{Provider: "openai", Kind: providers.KindServer, Status: 500, Message: "b"}
	rec := e.chat("gpt-x")
	if em := errBody(t, rec); rec.Code != 503 || em["code"] != "all_providers_failed" || e.oa.keys() != theirOpenAI+","+ourOpenAI || trailOf(rec) != "openai:byok=server_error,openai=server_error" {
		t.Fatalf("%d %v used=%s trail=%s", rec.Code, em, e.oa.keys(), trailOf(rec))
	}
	_ = io.Discard
}
