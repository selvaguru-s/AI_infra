package providers

import (
	"math"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
)

func near(a, b float64) bool { return math.Abs(a-b) < 1e-12 }

func TestCost(t *testing.T) {
	cachedP := 0.125
	r := catalog.Route{InputPrice: 1.25, OutputPrice: 10, CachedInputPrice: &cachedP}
	// 1000 prompt (400 cached) + 500 completion
	got := Cost(r, chat.Usage{PromptTokens: 1000, CompletionTokens: 500, CachedTokens: 400})
	want := (600*1.25 + 400*0.125 + 500*10.0) / 1e6
	if !near(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
	// no cached price => cached tokens billed at the normal input price
	r.CachedInputPrice = nil
	if got := Cost(r, chat.Usage{PromptTokens: 1000, CompletionTokens: 0, CachedTokens: 400}); !near(got, 1000*1.25/1e6) {
		t.Fatalf("fallback cached price wrong: %v", got)
	}
	// bogus provider data (cached > prompt) must not produce a negative cost
	if got := Cost(r, chat.Usage{PromptTokens: 10, CachedTokens: 99}); got < 0 {
		t.Fatalf("negative cost %v", got)
	}
	if Cost(r, chat.Usage{}) != 0 {
		t.Fatal("zero usage must cost zero")
	}
}

func TestRetryable(t *testing.T) {
	for k, want := range map[ErrKind]bool{KindBadRequest: false, KindAuth: false, KindRateLimit: true, KindServer: true, KindTimeout: true, KindNetwork: true} {
		if got := (&Error{Kind: k}).Retryable(); got != want {
			t.Errorf("kind %d: retryable=%v want %v", k, got, want)
		}
	}
}

func TestEnvCredentials(t *testing.T) {
	env := map[string]string{"OPENAI_API_KEY": "sk-x", "OPENAI_BASE_URL": "http://mock", "OPEN_ROUTER_API_KEY": "or"}
	c := &EnvCredentials{env: func(k string) string { return env[k] }}
	if cr, ok := c.Get(nil, "", "", "openai"); !ok || cr.APIKey != "sk-x" || cr.BaseURL != "http://mock" {
		t.Fatalf("openai: %+v %v", cr, ok)
	}
	if _, ok := c.Get(nil, "", "", "anthropic"); ok {
		t.Fatal("missing key must report not found")
	}
	if cr, ok := c.Get(nil, "", "", "open-router"); !ok || cr.APIKey != "or" {
		t.Fatalf("dash in provider name should map to underscore: %+v %v", cr, ok)
	}
}

func TestCostWithCacheCreation(t *testing.T) {
	cachedP := 0.3
	r := catalog.Route{InputPrice: 3, OutputPrice: 15, CachedInputPrice: &cachedP}
	// 1000 prompt = 700 fresh + 200 cache reads + 100 cache writes; 50 completion
	got := Cost(r, chat.Usage{PromptTokens: 1000, CompletionTokens: 50, CachedTokens: 200, CacheCreationTokens: 100})
	want := (700*3 + 200*0.3 + 100*3*1.25 + 50*15) / 1e6
	if !near(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
}

func TestNewStatusError(t *testing.T) {
	if e := NewStatusError("p", 429, "12", "", ""); e.Kind != KindRateLimit || e.RetryAfter != 12*time.Second || e.Message != "provider returned HTTP 429" {
		t.Fatalf("%+v", e)
	}
	if e := NewStatusError("p", 529, "", "Overloaded", "overloaded_error"); e.Kind != KindServer || !e.Retryable() {
		t.Fatalf("%+v", e)
	}
}
