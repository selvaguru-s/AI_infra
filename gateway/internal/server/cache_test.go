package server

import (
	"strings"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/cache"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

func cacheKeyInfo(mut func(*keystore.KeyInfo)) keystore.KeyInfo {
	return bkey(func(k *keystore.KeyInfo) {
		k.Cache = keystore.CacheSettings{ExactEnabled: true}
		if mut != nil {
			mut(k)
		}
	})
}

func TestCacheCacheableRules(t *testing.T) {
	on := keystore.CacheSettings{ExactEnabled: true}
	cases := []struct {
		api, body string
		s         keystore.CacheSettings
		stream    bool
		want      bool
		why       string
	}{
		{"chat", `{"temperature":0}`, on, false, true, ""},
		{"chat", `{}`, on, false, false, "temperature"},
		{"chat", `{"temperature":0.7}`, on, false, false, "temperature"},
		{"chat", `{"temperature":0.7}`, keystore.CacheSettings{ExactEnabled: true, NonzeroTemperature: true}, false, true, ""},
		{"chat", `{"temperature":0,"tools":[{"type":"function"}]}`, on, false, false, "tools"},
		{"chat", `{"temperature":0,"tools":[]}`, on, false, true, ""},
		{"chat", `{"temperature":0,"tool_choice":"auto"}`, keystore.CacheSettings{NonzeroTemperature: true}, false, false, "tools"},
		{"chat", `{"temperature":0}`, on, true, false, "stream"},
		{"embeddings", `{"input":"x"}`, on, false, true, ""},
		{"chat", `nope`, on, false, false, "body"},
	}
	for i, c := range cases {
		got, why := cacheable(c.api, []byte(c.body), c.s, c.stream)
		if got != c.want || why != c.why {
			t.Errorf("case %d (%s): got %v %q want %v %q", i, c.body, got, why, c.want, c.why)
		}
	}
}

func cchat(e bEnv, content, extra string) (code int, hdr map[string]string, body string) {
	b := `{"model":"gpt-x","temperature":0,"max_tokens":50,` + extra + `"messages":[{"role":"user","content":"` + content + `"}]}`
	rec := call(e.h, "POST", "/v1/chat/completions", b, nil, "")
	return rec.Code, map[string]string{"cache": rec.Header().Get("x-gateway-cache"), "reason": rec.Header().Get("x-gateway-cache-reason"),
		"age": rec.Header().Get("x-gateway-cache-age")}, rec.Body.String()
}

func waitStored(t *testing.T, e bEnv) {
	t.Helper()
	for i := 0; i < 100; i++ {
		for _, k := range e.mr.Keys() {
			if strings.HasPrefix(k, "gw:cache:") {
				return
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("entry was never stored")
}

func TestCacheMissThenHitSkipsTheProviderAndCostsNothing(t *testing.T) {
	e := newBudgetEnv(t, cacheKeyInfo(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(1); k.TPM = intp(100000) }), nil)
	code, h, first := cchat(e, "what is 2+2", "")
	if code != 200 || h["cache"] != "miss" {
		t.Fatalf("%d %v", code, h)
	}
	waitStored(t, e)
	_, spent1 := e.spent(t)
	*e.now = e.now.Add(90 * time.Second)
	code, h, second := cchat(e, "what is 2+2", `"stream":false,"user":"someone",`) // fields that do not change the answer
	if code != 200 || h["cache"] != "hit" || h["age"] != "90" || second != first {
		t.Fatalf("%d %v same=%v", code, h, second == first)
	}
	if len(e.oa.used) != 1 {
		t.Fatalf("a hit never reaches the provider: %d calls", len(e.oa.used))
	}
	if _, spent2 := e.spent(t); spent2 != spent1 {
		t.Fatalf("a hit costs nothing: %d -> %d", spent1, spent2)
	}
	if _, _, _ = cchat(e, "something else", ""); len(e.oa.used) != 2 {
		t.Fatal("a different prompt is a different entry")
	}
}

func TestCacheHitsAreServedEvenWhenBudgetIsExhausted(t *testing.T) {
	e := newBudgetEnv(t, cacheKeyInfo(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(0.001) }), nil)
	cchat(e, "hello", "")
	waitStored(t, e)
	for i := 0; i < 12; i++ { // use up the budget with other prompts
		cchat(e, "other prompt "+string(rune('a'+i)), "")
	}
	if code, _, _ := cchat(e, "brand new question that does not fit", ""); code != 402 {
		t.Fatalf("budget should be exhausted: %d", code)
	}
	if code, h, _ := cchat(e, "hello", ""); code != 200 || h["cache"] != "hit" {
		t.Fatalf("cached answers are free, so they work when the budget is gone: %d %v", code, h)
	}
}

func TestCacheBypassRules(t *testing.T) {
	e := newBudgetEnv(t, cacheKeyInfo(nil), nil)
	b := func(extra string) string {
		return `{"model":"gpt-x","max_tokens":50,` + extra + `"messages":[{"role":"user","content":"q"}]}`
	}
	rec := call(e.h, "POST", "/v1/chat/completions", b(""), nil, "")
	if rec.Header().Get("x-gateway-cache") != "bypass" || rec.Header().Get("x-gateway-cache-reason") != "temperature" {
		t.Fatalf("no temperature = not deterministic: %d %s %v", rec.Code, rec.Body, rec.Header())
	}
	rec = call(e.h, "POST", "/v1/chat/completions", b(`"temperature":0,"tools":[{"type":"function","function":{"name":"f","parameters":{}}}],`), nil, "")
	if rec.Header().Get("x-gateway-cache-reason") != "tools" {
		t.Fatalf("%v", rec.Header())
	}
	// per-request overrides
	cchat(e, "ovr", "")
	waitStored(t, e)
	if _, h, _ := cchatH(e, "ovr", "Cache-Control", "no-store"); h["cache"] != "bypass" {
		t.Fatalf("no-store: %v", h)
	}
	n := len(e.oa.used)
	if _, h, _ := cchatH(e, "ovr", "Cache-Control", "no-cache"); h["cache"] != "miss" || len(e.oa.used) != n+1 {
		t.Fatalf("no-cache skips the read and refreshes: %v", h)
	}
	if _, h, _ := cchatH(e, "ovr", "", ""); h["cache"] != "hit" {
		t.Fatalf("%v", h)
	}
}

func cchatH(e bEnv, content, hk, hv string) (int, map[string]string, string) {
	b := `{"model":"gpt-x","temperature":0,"max_tokens":50,"messages":[{"role":"user","content":"` + content + `"}]}`
	hd := map[string]string{}
	if hk != "" {
		hd[hk] = hv
	}
	rec := call(e.h, "POST", "/v1/chat/completions", b, hd, "")
	return rec.Code, map[string]string{"cache": rec.Header().Get("x-gateway-cache")}, rec.Body.String()
}

func TestCacheIsOffUnlessTheProjectOptsIn(t *testing.T) {
	e := newBudgetEnv(t, bkey(nil), nil) // Cache settings zero value
	cchat(e, "x", "")
	cchat(e, "x", "")
	if len(e.oa.used) != 2 {
		t.Fatal("cache off: every request reaches the provider")
	}
	for _, k := range e.mr.Keys() {
		if strings.HasPrefix(k, "gw:cache:") {
			t.Fatalf("nothing is stored when off: %s", k)
		}
	}
	if _, h, _ := cchat(e, "x", ""); h["cache"] != "" {
		t.Fatalf("no cache header at all when disabled: %v", h)
	}
}

func TestCacheNeverCrossesTenantsOrProjects(t *testing.T) {
	e := newBudgetEnv(t, cacheKeyInfo(nil), nil)
	cchat(e, "shared question", "")
	waitStored(t, e)
	for _, k := range e.mr.Keys() {
		if strings.HasPrefix(k, "gw:cache:") && !strings.HasPrefix(k, cache.Prefix("org-1", "p")) {
			t.Fatalf("entry outside the owner's namespace: %s", k)
		}
	}
	// same Redis, another org / another project of the same org: always a miss
	for _, other := range []keystore.KeyInfo{
		cacheKeyInfo(func(k *keystore.KeyInfo) { k.OrgID = "org-2" }),
		cacheKeyInfo(func(k *keystore.KeyInfo) { k.ProjectID = "p2" }),
	} {
		o := newBudgetEnv(t, other, func(d *Deps) { d.Cache = cache.NewRedis(e.rdb) })
		if _, h, _ := cchat(o, "shared question", ""); h["cache"] != "miss" || len(o.oa.used) != 1 {
			t.Fatalf("a different tenant/project must not see the entry: %v", h)
		}
	}
	if _, h, _ := cchat(e, "shared question", ""); h["cache"] != "hit" {
		t.Fatalf("the owner still hits: %v", h)
	}
}

func TestCacheDoesNotStoreFailuresAndSurvivesRedisOutage(t *testing.T) {
	e := newBudgetEnv(t, cacheKeyInfo(nil), nil)
	e.oa.fails["k-o"] = errProvider500()
	if code, _, _ := cchat(e, "boom", ""); code == 200 {
		t.Fatal("expected failure")
	}
	time.Sleep(50 * time.Millisecond)
	for _, k := range e.mr.Keys() {
		if strings.HasPrefix(k, "gw:cache:") {
			t.Fatal("errors are never cached")
		}
	}
	delete(e.oa.fails, "k-o")
	e.mr.Close() // Redis dies: the request still works (and rate limit / budget fail open)
	if code, _, _ := cchat(e, "boom", ""); code != 200 {
		t.Fatalf("a cache outage is a miss, never an error: %d", code)
	}
}

func TestCacheTTLFromProjectSettings(t *testing.T) {
	e := newBudgetEnv(t, cacheKeyInfo(func(k *keystore.KeyInfo) { k.Cache.TTLSeconds = 120 }), nil)
	cchat(e, "ttl", "")
	waitStored(t, e)
	for _, k := range e.mr.Keys() {
		if strings.HasPrefix(k, "gw:cache:") {
			if ttl := e.mr.TTL(k); ttl < 100*time.Second || ttl > 120*time.Second {
				t.Fatalf("ttl %v", ttl)
			}
		}
	}
}

func TestCacheEmbeddingsAndAnthropicFormat(t *testing.T) {
	e := newBudgetEnv(t, cacheKeyInfo(nil), nil)
	body := `{"model":"claude-x","temperature":0,"max_tokens":20,"messages":[{"role":"user","content":"hi"}]}`
	r1 := call(e.h, "POST", "/v1/messages", body, nil, "")
	waitStored(t, e)
	r2 := call(e.h, "POST", "/v1/messages", body, nil, "")
	if r1.Code != 200 || r2.Header().Get("x-gateway-cache") != "hit" || r2.Body.String() != r1.Body.String() {
		t.Fatalf("%d %v", r1.Code, r2.Header())
	}
	// the same question on another endpoint never reuses the Anthropic-shaped entry
	r3 := call(e.h, "POST", "/v1/chat/completions", `{"model":"claude-x","temperature":0,"max_tokens":20,"messages":[{"role":"user","content":"hi"}]}`, nil, "")
	if r3.Header().Get("x-gateway-cache") != "miss" {
		t.Fatalf("%v", r3.Header())
	}
}

func errProvider500() error {
	return &providers.Error{Provider: "openai", Kind: providers.KindServer, Status: 500, Message: "down"}
}
