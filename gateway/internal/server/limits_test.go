package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/ratelimit"
)

type limEnv struct {
	h   http.Handler
	mr  *miniredis.Miniredis
	now *time.Time
	rl  *ratelimit.Redis
	oa  *credProvider
	an  *credProvider
}

func intp(n int) *int { return &n }

func newLimEnv(t *testing.T, info keystore.KeyInfo, tweak func(*Deps)) limEnv {
	t.Helper()
	mr := miniredis.RunT(t)
	now := time.Unix(1_700_000_000, 0)
	mr.SetTime(now)
	rl := ratelimit.NewRedis(redis.NewClient(&redis.Options{Addr: mr.Addr()}))
	oa := &credProvider{name: "openai", fails: map[string]error{}}
	an := &credProvider{name: "anthropic", fails: map[string]error{}}
	maxOut := 4096
	d := Deps{Keys: oneKey{info}, Providers: providers.NewRegistry(oa, an), Limiter: rl, Log: slogJSON(&syncBuf{}),
		Creds: &providers.Resolver{Platform: fakeEnvCreds{"openai": "k-o", "anthropic": "k-a"}},
		Models: fakeModels{
			"gpt-x":    {PublicName: "gpt-x", MaxOutputTokens: &maxOut, Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{{Provider: "openai", ProviderModelID: "gpt-x", Priority: 1, Enabled: true}}},
			"claude-x": {PublicName: "claude-x", Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{{Provider: "anthropic", ProviderModelID: "claude-x", Priority: 1, Enabled: true}}},
		}}
	if tweak != nil {
		tweak(&d)
	}
	return limEnv{h: New(d), mr: mr, now: &now, rl: rl, oa: oa, an: an}
}

func (e limEnv) tick(d time.Duration) { *e.now = e.now.Add(d); e.mr.SetTime(*e.now) }

func lkey(mut func(*keystore.KeyInfo)) keystore.KeyInfo {
	k := keystore.KeyInfo{ID: "key-1", OrgID: "org-1", ProjectID: "p", Prefix: "gw_live_0123"}
	if mut != nil {
		mut(&k)
	}
	return k
}

func call(h http.Handler, method, path, body string, hdr map[string]string, remote string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+goodKey)
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	if remote != "" {
		req.RemoteAddr = remote
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

const lchat = `{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`

func chatFrom(h http.Handler, remote string, hdr map[string]string) *httptest.ResponseRecorder {
	return call(h, "POST", "/v1/chat/completions", lchat, hdr, remote)
}

// ---------------------------------------------------------------- IP allowlist

func TestIPAllowlist(t *testing.T) {
	for name, c := range map[string]struct {
		list   []string
		remote string
		want   int
	}{
		"empty list = everyone":        {nil, "203.0.113.9:4000", 200},
		"cidr match":                   {[]string{"203.0.113.0/24"}, "203.0.113.9:4000", 200},
		"cidr miss":                    {[]string{"203.0.113.0/24"}, "198.51.100.7:4000", 403},
		"single address":               {[]string{"198.51.100.7"}, "198.51.100.7:1", 200},
		"single address miss":          {[]string{"198.51.100.7"}, "198.51.100.8:1", 403},
		"one of several":               {[]string{"10.0.0.0/8", "203.0.113.9/32"}, "203.0.113.9:1", 200},
		"ipv6":                         {[]string{"2001:db8::/32"}, "[2001:db8::5]:443", 200},
		"ipv6 miss":                    {[]string{"2001:db8::/32"}, "[2001:db9::5]:443", 403},
		"ipv4-mapped ipv6 peer":        {[]string{"203.0.113.0/24"}, "[::ffff:203.0.113.9]:1", 200},
		"host bits set are tolerated":  {[]string{"203.0.113.9/24"}, "203.0.113.200:1", 200},
		"garbage entries are ignored":  {[]string{"not-an-ip", "203.0.113.9"}, "203.0.113.9:1", 200},
		"ONLY garbage denies everyone": {[]string{"not-an-ip", "999.1.1.1/8"}, "203.0.113.9:1", 403},
	} {
		e := newLimEnv(t, lkey(func(k *keystore.KeyInfo) { k.IPAllowlist = c.list }), nil)
		rec := chatFrom(e.h, c.remote, nil)
		if rec.Code != c.want {
			t.Errorf("%s: %d %s", name, rec.Code, rec.Body)
		}
		if c.want == 403 {
			if em := errBody(t, rec); em["code"] != "ip_not_allowed" || em["type"] != "permission_error" {
				t.Errorf("%s: %v", name, em)
			}
			if len(e.oa.used) != 0 {
				t.Errorf("%s: a blocked request must never reach a provider", name)
			}
		}
	}
}

func TestClientIPOnlyBelievesTrustedProxies(t *testing.T) {
	trusted := []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
	mk := func(remote string, hdr map[string]string) netip.Addr {
		req := httptest.NewRequest("GET", "/", nil)
		req.RemoteAddr = remote
		for k, v := range hdr {
			req.Header.Set(k, v)
		}
		return clientIP(req, trusted)
	}
	for name, c := range map[string]struct {
		remote string
		hdr    map[string]string
		want   string
	}{
		"direct client":                            {"203.0.113.9:1", nil, "203.0.113.9"},
		"spoofed XFF from an UNTRUSTED peer":       {"203.0.113.9:1", map[string]string{"X-Forwarded-For": "198.51.100.1"}, "203.0.113.9"},
		"spoofed CF header from an untrusted peer": {"203.0.113.9:1", map[string]string{"CF-Connecting-IP": "198.51.100.1"}, "203.0.113.9"},
		"trusted proxy + CF-Connecting-IP":         {"10.0.0.2:1", map[string]string{"CF-Connecting-IP": "198.51.100.1"}, "198.51.100.1"},
		"trusted proxy + XFF":                      {"10.0.0.2:1", map[string]string{"X-Forwarded-For": "198.51.100.1"}, "198.51.100.1"},
		"XFF chain through two of our proxies":     {"10.0.0.2:1", map[string]string{"X-Forwarded-For": "198.51.100.1, 10.0.0.9"}, "198.51.100.1"},
		"client-supplied prefix in XFF is skipped": {"10.0.0.2:1", map[string]string{"X-Forwarded-For": "1.2.3.4, 198.51.100.1"}, "198.51.100.1"},
		"garbage XFF falls back to the peer":       {"10.0.0.2:1", map[string]string{"X-Forwarded-For": "nonsense"}, "10.0.0.2"},
		"trusted peer, no headers":                 {"10.0.0.2:1", nil, "10.0.0.2"},
		"ipv6 client behind a proxy":               {"10.0.0.2:1", map[string]string{"X-Forwarded-For": "2001:db8::7"}, "2001:db8::7"},
	} {
		if got := mk(c.remote, c.hdr).String(); got != c.want {
			t.Errorf("%s: %s want %s", name, got, c.want)
		}
	}
	// end to end: the allowlist uses the real client behind a trusted proxy, and cannot be bypassed from outside
	e := newLimEnv(t, lkey(func(k *keystore.KeyInfo) { k.IPAllowlist = []string{"198.51.100.1"} }), func(d *Deps) { d.TrustedProxies = trusted })
	if rec := chatFrom(e.h, "10.0.0.2:5", map[string]string{"X-Forwarded-For": "198.51.100.1"}); rec.Code != 200 {
		t.Errorf("behind the trusted proxy: %d", rec.Code)
	}
	if rec := chatFrom(e.h, "203.0.113.50:5", map[string]string{"X-Forwarded-For": "198.51.100.1"}); rec.Code != 403 {
		t.Errorf("an outsider forging X-Forwarded-For must stay blocked: %d", rec.Code)
	}
}

func TestBlockedIPsCannotBurnTheRateLimit(t *testing.T) {
	e := newLimEnv(t, lkey(func(k *keystore.KeyInfo) { k.IPAllowlist = []string{"203.0.113.9"}; k.RPM = intp(2) }), nil)
	for i := 0; i < 50; i++ {
		if rec := chatFrom(e.h, "198.51.100.7:1", nil); rec.Code != 403 {
			t.Fatal(rec.Code)
		}
	}
	for i := 0; i < 2; i++ {
		if rec := chatFrom(e.h, "203.0.113.9:1", nil); rec.Code != 200 {
			t.Fatalf("the legitimate IP still has its full quota: request %d got %d", i+1, rec.Code)
		}
	}
}

// ---------------------------------------------------------------- requests per minute

func TestRequestsPerMinuteLimit(t *testing.T) {
	e := newLimEnv(t, lkey(func(k *keystore.KeyInfo) { k.RPM = intp(3) }), nil)
	for i := 1; i <= 3; i++ {
		rec := chatFrom(e.h, "", nil)
		if rec.Code != 200 || rec.Header().Get("x-ratelimit-limit-requests") != "3" || rec.Header().Get("x-ratelimit-remaining-requests") != strconv.Itoa(3-i) {
			t.Fatalf("request %d: %d %v", i, rec.Code, rec.Header())
		}
	}
	rec := chatFrom(e.h, "", nil)
	em := errBody(t, rec)
	ra, _ := strconv.Atoi(rec.Header().Get("Retry-After"))
	if rec.Code != 429 || em["code"] != "rate_limit_exceeded" || ra < 19 || ra > 21 || rec.Header().Get("x-gateway-limit-type") != "requests" || rec.Header().Get("x-ratelimit-remaining-requests") != "0" {
		t.Fatalf("%d %v retry-after=%s %v", rec.Code, em, rec.Header().Get("Retry-After"), rec.Header())
	}
	if len(e.oa.used) != 3 {
		t.Fatalf("a rate-limited request never reaches a provider: %d", len(e.oa.used))
	}
	e.tick(21 * time.Second) // 3/min = one unit per 20s
	if rec := chatFrom(e.h, "", nil); rec.Code != 200 {
		t.Fatalf("after the advertised wait it succeeds: %d", rec.Code)
	}
	if rec := chatFrom(e.h, "", nil); rec.Code != 429 {
		t.Fatalf("but only one: %d", rec.Code)
	}
}

func TestRateLimitErrorsFollowTheCallersAPIFormat(t *testing.T) {
	e := newLimEnv(t, lkey(func(k *keystore.KeyInfo) { k.RPM = intp(1) }), nil)
	call(e.h, "POST", "/v1/messages", `{"model":"claude-x","max_tokens":5,"messages":[{"role":"user","content":"hi"}]}`, nil, "")
	rec := call(e.h, "POST", "/v1/messages", `{"model":"claude-x","max_tokens":5,"messages":[{"role":"user","content":"hi"}]}`, nil, "")
	typ, _ := antErrBody(t, rec)
	if rec.Code != 429 || typ != "rate_limit_error" || rec.Header().Get("Retry-After") == "" {
		t.Fatalf("Anthropic-format callers get an Anthropic rate_limit_error: %d %s", rec.Code, rec.Body)
	}
}

func TestOnlyGenerativeEndpointsAreCounted(t *testing.T) {
	e := newLimEnv(t, lkey(func(k *keystore.KeyInfo) { k.RPM = intp(2) }), nil)
	for i := 0; i < 10; i++ { // free, read-only endpoints are never limited
		if rec := call(e.h, "GET", "/v1/models", "", nil, ""); rec.Code != 200 {
			t.Fatalf("models: %d", rec.Code)
		}
		if rec := call(e.h, "GET", "/v1/whoami", "", nil, ""); rec.Code != 200 {
			t.Fatalf("whoami: %d", rec.Code)
		}
	}
	// every endpoint that costs money (or provider capacity) draws from the SAME bucket
	call(e.h, "POST", "/v1/embeddings", `{"model":"gpt-x","input":"x"}`, nil, "")
	call(e.h, "POST", "/v1/responses", `{"model":"gpt-x","input":"x"}`, nil, "")
	for _, p := range []string{"/v1/chat/completions", "/v1/messages", "/v1/messages/count_tokens", "/v1/embeddings", "/v1/responses"} {
		if rec := call(e.h, "POST", p, `{}`, nil, ""); rec.Code != 429 {
			t.Errorf("%s: the bucket is empty for every generative endpoint, got %d", p, rec.Code)
		}
	}
}

func TestLimitsArePerKeyAndOptional(t *testing.T) {
	mr := miniredis.RunT(t)
	rl := ratelimit.NewRedis(redis.NewClient(&redis.Options{Addr: mr.Addr()}))
	mk := func(id string, rpm *int) http.Handler {
		oa := &credProvider{name: "openai", fails: map[string]error{}}
		return New(Deps{Keys: oneKey{lkey(func(k *keystore.KeyInfo) { k.ID = id; k.RPM = rpm })}, Providers: providers.NewRegistry(oa), Limiter: rl, Log: slogJSON(&syncBuf{}),
			Creds:  &providers.Resolver{Platform: fakeEnvCreds{"openai": "k"}},
			Models: fakeModels{"gpt-x": {PublicName: "gpt-x", Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{{Provider: "openai", ProviderModelID: "g", Priority: 1, Enabled: true}}}}})
	}
	a, b, none := mk("key-A", intp(1)), mk("key-B", intp(1)), mk("key-C", nil)
	chatFrom(a, "", nil)
	if chatFrom(a, "", nil).Code != 429 || chatFrom(b, "", nil).Code != 200 {
		t.Fatal("each key has its own bucket, even through the same Redis")
	}
	for i := 0; i < 30; i++ {
		if chatFrom(none, "", nil).Code != 200 {
			t.Fatal("no rpm configured = unlimited")
		}
	}
}

// ---------------------------------------------------------------- tokens per minute

func tpmPeek(t *testing.T, e limEnv, limit int64) int64 {
	t.Helper()
	res, err := e.rl.Take(context.Background(), "key-1:tpm", limit, 0)
	if err != nil {
		t.Fatal(err)
	}
	return res.Remaining
}

func TestTokensPerMinuteReserveSettleAndRefund(t *testing.T) {
	e := newLimEnv(t, lkey(func(k *keystore.KeyInfo) { k.TPM = intp(1000) }), nil)
	body := `{"model":"gpt-x","max_tokens":100,"messages":[{"role":"user","content":"hello there"}]}`
	rec := call(e.h, "POST", "/v1/chat/completions", body, nil, "")
	if rec.Code != 200 || rec.Header().Get("x-ratelimit-limit-tokens") != "1000" {
		t.Fatalf("%d %v", rec.Code, rec.Header())
	}
	reserved, _ := strconv.Atoi(rec.Header().Get("x-ratelimit-remaining-tokens"))
	if reserved < 880 || reserved > 900 { // ~105 estimated (prompt + max_tokens)
		t.Errorf("remaining right after the reservation: %d", reserved)
	}
	// the provider reported 15 tokens: the estimate is replaced by the real usage
	if r := tpmPeek(t, e, 1000); r < 980 || r > 990 {
		t.Fatalf("settled to real usage (985): %d", r)
	}
	// a provider failure refunds everything
	e.oa.fails["k-o"] = &providers.Error{Provider: "openai", Kind: providers.KindServer, Status: 500, Message: "down"}
	before := tpmPeek(t, e, 1000)
	for i := 0; i < 3; i++ {
		call(e.h, "POST", "/v1/chat/completions", body, nil, "")
	}
	if after := tpmPeek(t, e, 1000); after < before-5 {
		t.Fatalf("failed requests consumed nothing: %d -> %d", before, after)
	}
}

func TestTokensPerMinuteRefusesWhenTheBucketIsEmpty(t *testing.T) {
	e := newLimEnv(t, lkey(func(k *keystore.KeyInfo) { k.TPM = intp(600) }), nil)
	big := `{"model":"gpt-x","max_tokens":550,"messages":[{"role":"user","content":"hi"}]}`
	rec := call(e.h, "POST", "/v1/chat/completions", big, nil, "") // reserves ~555, real use 15
	if rec.Code != 200 {
		t.Fatalf("%d", rec.Code)
	}
	// settled down to ~585 left: a second big request fits
	if rec := call(e.h, "POST", "/v1/chat/completions", big, nil, ""); rec.Code != 200 {
		t.Fatalf("settling frees the bucket: %d", rec.Code)
	}
	// but a request whose estimate exceeds what is left is refused with an exact wait
	e.oa.fails["k-o"] = nil
	huge := `{"model":"gpt-x","max_tokens":4000,"messages":[{"role":"user","content":"hi"}]}`
	rec = call(e.h, "POST", "/v1/chat/completions", huge, nil, "")
	em := errBody(t, rec)
	ra, _ := strconv.Atoi(rec.Header().Get("Retry-After"))
	if rec.Code != 429 || em["code"] != "rate_limit_exceeded" || rec.Header().Get("x-gateway-limit-type") != "tokens" || ra < 1 || ra > 5 {
		t.Fatalf("%d %v retry=%s", rec.Code, em, rec.Header().Get("Retry-After"))
	}
	e.tick(time.Duration(ra+1) * time.Second)
	if rec := call(e.h, "POST", "/v1/chat/completions", huge, nil, ""); rec.Code != 200 {
		t.Fatalf("after the advertised wait an oversized request is admitted (clamped to the bucket): %d", rec.Code)
	}
}

func TestTokensPerMinuteOnEveryEndpointAndStreams(t *testing.T) {
	for name, c := range map[string]struct{ path, body string }{
		"messages":  {"/v1/messages", `{"model":"claude-x","max_tokens":200,"messages":[{"role":"user","content":"hi"}]}`},
		"responses": {"/v1/responses", `{"model":"gpt-x","max_output_tokens":200,"input":"hi"}`},
		"stream":    {"/v1/chat/completions", `{"model":"gpt-x","stream":true,"max_tokens":200,"messages":[{"role":"user","content":"hi"}]}`},
	} {
		e := newLimEnv(t, lkey(func(k *keystore.KeyInfo) { k.TPM = intp(100) }), nil) // 100 < the ~205 estimate: clamped, admitted once
		if rec := call(e.h, "POST", c.path, c.body, nil, ""); rec.Code == 429 {
			t.Errorf("%s: the first request is admitted (estimate clamped to the bucket): %d", name, rec.Code)
		}
		if rec := call(e.h, "POST", c.path, c.body, nil, ""); rec.Code != 429 || rec.Header().Get("x-gateway-limit-type") != "tokens" {
			t.Errorf("%s: the second is refused: %d", name, rec.Code)
		}
	}
	// embeddings count prompt tokens only (no output estimate)
	e := newLimEnv(t, lkey(func(k *keystore.KeyInfo) { k.TPM = intp(1000) }), func(d *Deps) {})
	_ = e
}

func TestRedisOutageFailsOpen(t *testing.T) {
	e := newLimEnv(t, lkey(func(k *keystore.KeyInfo) { k.RPM = intp(1); k.TPM = intp(10) }), nil)
	e.mr.Close()
	for i := 0; i < 5; i++ {
		if rec := chatFrom(e.h, "", nil); rec.Code != 200 {
			t.Fatalf("a limiter outage must not take the API down: %d", rec.Code)
		}
	}
	e2 := newLimEnv(t, lkey(func(k *keystore.KeyInfo) { k.RPM = intp(1) }), func(d *Deps) { d.Limiter = brokenLimiter{} })
	if rec := chatFrom(e2.h, "", nil); rec.Code != 200 {
		t.Fatalf("%d", rec.Code)
	}
}

type brokenLimiter struct{}

func (brokenLimiter) Take(context.Context, string, int64, int64) (ratelimit.Result, error) {
	return ratelimit.Result{}, errors.New("redis down")
}
func (brokenLimiter) Adjust(context.Context, string, int64, int64) error {
	return errors.New("redis down")
}

func TestNoLimiterConfiguredMeansNoLimits(t *testing.T) {
	e := newLimEnv(t, lkey(func(k *keystore.KeyInfo) { k.RPM = intp(1); k.TPM = intp(1) }), func(d *Deps) { d.Limiter = nil })
	for i := 0; i < 5; i++ {
		if chatFrom(e.h, "", nil).Code != 200 {
			t.Fatal("limits need a limiter")
		}
	}
}

// ---------------------------------------------------------------- estimation

func TestEstimateTokensJSON(t *testing.T) {
	short := estimateTokensJSON([]byte(`{"model":"a-very-long-model-name-that-is-a-KEY-value","messages":[{"role":"user","content":"hi"}]}`))
	long := estimateTokensJSON([]byte(`{"messages":[{"role":"user","content":"` + strings.Repeat("abcd", 500) + `"}]}`))
	if short > 40 || long < 500 || long > 520 {
		t.Fatalf("short=%d long=%d (about 4 characters per token)", short, long)
	}
	// keys are not content: a body with huge key names and tiny values is tiny
	if n := estimateTokensJSON([]byte(`{"` + strings.Repeat("k", 4000) + `":1}`)); n > 10 {
		t.Errorf("keys are not counted: %d", n)
	}
	img := estimateTokensJSON([]byte(`{"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,` + strings.Repeat("A", 300000) + `"}}]}]}`))
	if img < 800 || img > 850 {
		t.Errorf("an inline image is a flat ~800, not 75k tokens of base64: %d", img)
	}
	// raw base64 (Anthropic image/document blocks, no data: prefix) is a flat image cost, never 250k tokens
	bigRaw := estimateTokensJSON([]byte(`{"messages":[{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"` + strings.Repeat("QUJD", 400000) + `"}}]}]}`))
	if bigRaw < 800 || bigRaw > 850 {
		t.Errorf("a 1.6MB base64 image must not be counted as text: %d", bigRaw)
	}
	prose := estimateTokensJSON([]byte(`{"x":"` + strings.Repeat("The quick brown fox jumps over the lazy dog. ", 400) + `"}`))
	if prose < 4000 || prose > 5000 {
		t.Errorf("long ordinary prose is still counted as text: %d", prose)
	}
	anth := estimateTokensJSON([]byte(`{"system":[{"type":"text","text":"` + strings.Repeat("x", 400) + `"}],"messages":[{"role":"user","content":[{"type":"text","text":"` + strings.Repeat("y", 400) + `"},{"type":"image","source":{"type":"base64","data":"` + strings.Repeat("A", 1000) + `"}}]}]}`))
	if anth < 200 || anth > 1000 { // 100 + 100 + a 1000-char base64 string (below the "binary" threshold: counted as text)
		t.Errorf("anthropic block format: %d", anth)
	}
	for _, bad := range []string{``, `{`, `not json`, `[1,2,`, `null`, `{"a":{"b":[1,{"c":"x"}]},"d":"yyyy"}`} {
		estimateTokensJSON([]byte(bad)) // never panics
	}
	if n := estimateTokensJSON([]byte(`{"a":{"b":"xxxx"},"c":"yyyyyyyy"}`)); n < 4 || n > 9 {
		t.Errorf("nested objects keep key/value tracking correct: %d", n)
	}
	if n := estimateTokensJSON([]byte(`{"input":["` + strings.Repeat("é", 400) + `"]}`)); n > 110 {
		t.Errorf("characters, not bytes: %d", n)
	}
}

func TestRequestedMaxTokensAndEstimateDefaults(t *testing.T) {
	for body, want := range map[string]int64{`{"max_tokens":50}`: 50, `{"max_completion_tokens":70}`: 70, `{"max_output_tokens":90}`: 90, `{}`: 0, `bad`: 0} {
		if got := requestedMaxTokens([]byte(body)); got != want {
			t.Errorf("%s: %d", body, got)
		}
	}
	small := 300
	m := &catalog.Model{MaxOutputTokens: &small}
	if n := tpmEstimate([]byte(`{"messages":[]}`), m, true); n < 300 || n > 310 {
		t.Errorf("no max given: the default is capped by the model's output limit: %d", n)
	}
	if n := tpmEstimate([]byte(`{"messages":[]}`), &catalog.Model{}, true); n < 1024 || n > 1034 {
		t.Errorf("unknown model limit: default 1024: %d", n)
	}
	if n := tpmEstimate([]byte(`{"max_tokens":9,"messages":[]}`), m, true); n > 20 {
		t.Errorf("caller's own max wins: %d", n)
	}
	if n := tpmEstimate([]byte(`{"input":"x"}`), m, false); n > 10 {
		t.Errorf("embeddings have no output estimate: %d", n)
	}
}

// ---------------------------------------------------------------- model allowlist

func TestModelAllowlistIsEnforcedOnEveryEndpoint(t *testing.T) {
	e := newLimEnv(t, lkey(func(k *keystore.KeyInfo) { k.AllowedModels = []string{"gpt-x"} }), nil)
	if rec := chatFrom(e.h, "", nil); rec.Code != 200 {
		t.Fatalf("allowed model: %d", rec.Code)
	}
	for name, c := range map[string]struct{ path, body string }{
		"chat":      {"/v1/chat/completions", `{"model":"claude-x","messages":[{"role":"user","content":"hi"}]}`},
		"responses": {"/v1/responses", `{"model":"claude-x","input":"hi"}`},
		"embedding": {"/v1/embeddings", `{"model":"claude-x","input":"hi"}`},
		"unknown":   {"/v1/chat/completions", `{"model":"does-not-exist","messages":[{"role":"user","content":"hi"}]}`},
	} {
		rec := call(e.h, "POST", c.path, c.body, nil, "")
		em := errBody(t, rec)
		if rec.Code != 403 || em["code"] != "model_not_allowed" || em["type"] != "permission_error" {
			t.Errorf("%s: want 403 model_not_allowed, got %d %v", name, rec.Code, em)
		}
	}
	// a name that does not exist is 403 too (the allowlist must not reveal which models exist)
	rec := call(e.h, "POST", "/v1/messages", `{"model":"claude-x","max_tokens":5,"messages":[{"role":"user","content":"hi"}]}`, nil, "")
	if typ, _ := antErrBody(t, rec); rec.Code != 403 || typ != "permission_error" {
		t.Errorf("anthropic format: %d %s", rec.Code, rec.Body)
	}
	rec = call(e.h, "POST", "/v1/messages/count_tokens", `{"model":"claude-x","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	if rec.Code != 403 {
		t.Errorf("count_tokens: %d", rec.Code)
	}
	if len(e.an.used) != 0 {
		t.Error("a forbidden model never reaches a provider")
	}
}

func TestModelAllowlistPatternsAndAliases(t *testing.T) {
	var rows []catalog.Model
	if err := json.Unmarshal([]byte(catalogJSON), &rows); err != nil {
		t.Fatal(err)
	}
	snap := catalog.Build(rows, time.Now())
	mk := func(allow ...string) http.Handler {
		an := &credProvider{name: "anthropic", fails: map[string]error{}}
		return New(Deps{Keys: oneKey{lkey(func(k *keystore.KeyInfo) { k.AllowedModels = allow })}, Models: snapResolver{snap}, Providers: providers.NewRegistry(an),
			Creds: &providers.Resolver{Platform: fakeEnvCreds{"anthropic": "k"}}, Log: slogJSON(&syncBuf{})})
	}
	body := func(model string) string {
		return `{"model":"` + model + `","messages":[{"role":"user","content":"hi"}]}`
	}
	for name, c := range map[string]struct {
		allow []string
		model string
		want  int
	}{
		"canonical name allowed":               {[]string{"claude-sonnet-5-5"}, "claude-sonnet-5-5", 200},
		"alias request, canonical allowlisted": {[]string{"claude-sonnet-5-5"}, "claude-sonnet-5.5", 200},
		"alias allowlisted, alias requested":   {[]string{"claude-sonnet-5.5"}, "claude-sonnet-5.5", 200},
		"wildcard":                             {[]string{"claude-*"}, "claude-sonnet-5-5", 200},
		"star":                                 {[]string{"*"}, "claude-sonnet-5-5", 200},
		"other family blocked":                 {[]string{"gpt-*"}, "claude-sonnet-5-5", 403},
		"empty list = all":                     {nil, "claude-sonnet-5-5", 200},
	} {
		if rec := call(mk(c.allow...), "POST", "/v1/chat/completions", body(c.model), nil, ""); rec.Code != c.want {
			t.Errorf("%s: %d %s", name, rec.Code, rec.Body)
		}
	}
	// the model retrieve endpoint agrees: a forbidden model is invisible
	h := mk("gpt-*")
	if rec := call(h, "GET", "/v1/models/claude-sonnet-5-5", "", nil, ""); rec.Code != 404 {
		t.Errorf("retrieve: %d", rec.Code)
	}
	if rec := call(mk("claude-sonnet-5-5"), "GET", "/v1/models/claude-sonnet-5.5", "", nil, ""); rec.Code != 200 {
		t.Errorf("retrieve via alias: %d", rec.Code)
	}
}

var _ = chat.Usage{}
