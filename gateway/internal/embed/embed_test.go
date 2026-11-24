package embed

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/mockembed"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/providers/openai"
)

type models map[string]*catalog.Model

func (m models) Resolve(_, name string) (*catalog.Model, bool) { x, ok := m[name]; return x, ok }

type creds map[string]providers.Credential

func (c creds) Get(_ context.Context, _, _, p string) (providers.Credential, bool) {
	x, ok := c[p]
	return x, ok
}

// upstream is an OpenAI-style embeddings server backed by the mock embedding model.
type upstream struct {
	srv     *httptest.Server
	calls   atomic.Int64
	fail    bool
	delay   time.Duration
	gotDims atomic.Int64
}

func newUpstream(t *testing.T) *upstream {
	u := &upstream{}
	u.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u.calls.Add(1)
		if u.delay > 0 {
			time.Sleep(u.delay)
		}
		if u.fail {
			w.WriteHeader(500)
			w.Write([]byte(`{"error":{"message":"boom"}}`))
			return
		}
		var req struct {
			Input      []string `json:"input"`
			Dimensions int      `json:"dimensions"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		u.gotDims.Store(int64(req.Dimensions))
		data := []map[string]any{}
		for i, s := range req.Input {
			v := mockembed.Vector(s, req.Dimensions)
			for k := range v {
				v[k] *= 3 // providers may return unnormalised vectors: Embed normalises
			}
			data = append(data, map[string]any{"object": "embedding", "index": i, "embedding": v})
		}
		json.NewEncoder(w).Encode(map[string]any{"object": "list", "data": data, "usage": map[string]int{"prompt_tokens": 10 * len(req.Input), "total_tokens": 10 * len(req.Input)}})
	}))
	t.Cleanup(u.srv.Close)
	return u
}

func setup(t *testing.T, routes ...string) (*Embedder, map[string]*upstream, *miniredis.Miniredis) {
	mr := miniredis.RunT(t)
	ups := map[string]*upstream{}
	m := &catalog.Model{PublicName: DefaultModel, Capabilities: catalog.Capabilities{Embeddings: true}}
	cr := creds{}
	for i, p := range routes {
		ups[p] = newUpstream(t)
		m.Routes = append(m.Routes, catalog.Route{Provider: p, ProviderModelID: DefaultModel, Priority: i + 1, InputPrice: 0.02, Enabled: true})
		cr[p] = providers.Credential{APIKey: "platform-" + p, BaseURL: ups[p].srv.URL + "/v1"}
	}
	e := &Embedder{
		Models:    models{DefaultModel: m},
		Providers: providers.NewRegistry(openai.NewAzureNamed("openai", "")),
		Creds:     &providers.Resolver{Platform: cr},
		RDB:       redis.NewClient(&redis.Options{Addr: mr.Addr()}),
	}
	return e, ups, mr
}

func TestEmbedReturnsUnitVectorsAndSimilarityWorks(t *testing.T) {
	e, ups, _ := setup(t, "openai")
	v, ok := e.Embed(context.Background(), []string{"how do I reset my password", "I forgot my password, how to reset it", "weather in Chennai"})
	if !ok || len(v) != 3 || len(v[0]) != DefaultDimensions {
		t.Fatalf("ok=%v n=%d", ok, len(v))
	}
	if ups["openai"].gotDims.Load() != DefaultDimensions {
		t.Fatal("asks the provider for 512 dimensions")
	}
	if c := Cosine(v[0], v[0]); c < 0.9999 {
		t.Fatalf("unit length: %f", c)
	}
	if c := Cosine(v[0], v[1]); c < 0.8 {
		t.Fatalf("rephrasing similar: %.3f", c)
	}
	if c := Cosine(v[0], v[2]); c > 0.3 {
		t.Fatalf("unrelated not similar: %.3f", c)
	}
	if ups["openai"].calls.Load() != 1 {
		t.Fatal("one batched call")
	}
}

func TestCacheSavesCallsAndOnlyMissesAreSent(t *testing.T) {
	e, ups, _ := setup(t, "openai")
	ctx := context.Background()
	a, _ := e.Embed1(ctx, "You tag support tickets.")
	time.Sleep(50 * time.Millisecond) // cache write is async
	b, ok := e.Embed1(ctx, "You tag support tickets.")
	if !ok || Cosine(a, b) < 0.9999 || ups["openai"].calls.Load() != 1 || e.CacheHits.Load() != 1 {
		t.Fatalf("second embed of the same text comes from Redis: calls=%d hits=%d", ups["openai"].calls.Load(), e.CacheHits.Load())
	}
	v, ok := e.Embed(ctx, []string{"You tag support tickets.", "something new"})
	if !ok || len(v) != 2 || v[0] == nil || v[1] == nil || ups["openai"].calls.Load() != 2 {
		t.Fatal("mixed batch: only the miss goes upstream")
	}
}

func TestFailoverToTheNextRouteAndPlatformCostCounter(t *testing.T) {
	e, ups, mr := setup(t, "azure-openai", "openai")
	e.Providers = providers.NewRegistry(openai.NewAzure(""), openai.NewAzureNamed("openai", ""))
	ups["azure-openai"].fail = true
	if _, ok := e.Embed1(context.Background(), "hello"); !ok {
		t.Fatal("azure fails, openai answers")
	}
	if ups["azure-openai"].calls.Load() != 1 || ups["openai"].calls.Load() != 1 {
		t.Fatal("tried in route order")
	}
	time.Sleep(50 * time.Millisecond)
	k := UsageKey(time.Now())
	if mr.HGet(k, "calls") != "1" || mr.HGet(k, "tokens") != "10" {
		t.Fatalf("platform usage counted: %v", mr.Keys())
	}
}

func TestEveryFailureIsASkipNeverAnError(t *testing.T) {
	ctx := context.Background()
	e, ups, _ := setup(t, "openai")
	ups["openai"].delay = 200 * time.Millisecond
	e.Timeout = 50 * time.Millisecond
	start := time.Now()
	if _, ok := e.Embed1(ctx, "slow"); ok || time.Since(start) > 150*time.Millisecond || e.Skips.Load() != 1 {
		t.Fatal("over budget: skip quickly")
	}
	e2, ups2, _ := setup(t, "openai")
	ups2["openai"].fail = true
	if _, ok := e2.Embed1(ctx, "x"); ok {
		t.Fatal("provider error: skip")
	}
	e3, _, _ := setup(t)
	if _, ok := e3.Embed1(ctx, "x"); ok {
		t.Fatal("no routes: skip")
	}
	e4, _, mr := setup(t, "openai")
	mr.Close()
	if _, ok := e4.Embed1(ctx, "x"); !ok {
		t.Fatal("Redis down: still works, just uncached")
	}
	var nilE *Embedder
	if _, ok := nilE.Embed1(ctx, "x"); ok {
		t.Fatal("nil embedder: skip")
	}
	if _, ok := e4.Embed(ctx, make([]string, maxBatch+1)); ok {
		t.Fatal("oversized batch: skip")
	}
}

func TestTenantCredentialsAreNeverUsed(t *testing.T) {
	e, _, _ := setup(t, "openai")
	var seen []providers.Tenant
	e.Creds = spy{inner: e.Creds, seen: &seen}
	e.Embed1(context.Background(), "x")
	if len(seen) == 0 || seen[0].Mode != "platform" || seen[0].OrgID != "" {
		t.Fatalf("platform credentials only: %+v", seen)
	}
}

type spy struct {
	inner providers.CredentialResolver
	seen  *[]providers.Tenant
}

func (s spy) Resolve(ctx context.Context, t providers.Tenant, p string) []providers.CredChoice {
	*s.seen = append(*s.seen, t)
	return s.inner.Resolve(ctx, t, p)
}

func TestClipKeepsUTF8(t *testing.T) {
	s := strings.Repeat("é", maxTextBytes) // 2 bytes each
	c := clipText(s)
	if len(c) > maxTextBytes || !strings.HasPrefix(s, c) || strings.ContainsRune(c, '�') {
		t.Fatal("clipped on a rune boundary")
	}
}
