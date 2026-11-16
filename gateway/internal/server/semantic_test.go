package server

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/mockembed"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/semcache"
)

// ---- which requests qualify, and what must match exactly ----

func TestSemanticInput(t *testing.T) {
	text, h1, ok, _ := semanticInput("chat", []byte(`{"model":"a","temperature":0,"messages":[{"role":"system","content":"Be brief"},{"role":"user","content":"  How do I reset my password? "}]}`))
	if !ok || text != "How do I reset my password?" || len(h1) != 32 {
		t.Fatalf("%q %q %v", text, h1, ok)
	}
	_, h2, _, _ := semanticInput("chat", []byte(`{"model":"b","stream":false,"user":"u1","temperature":0,"messages":[{"role":"system","content":"Be brief"},{"role":"user","content":"something else"}]}`))
	if h1 != h2 {
		t.Fatal("model, user and the last question do not change the context hash")
	}
	for name, body := range map[string]string{
		"system prompt": `{"temperature":0,"messages":[{"role":"system","content":"Be LONG"},{"role":"user","content":"x"}]}`,
		"earlier turns": `{"temperature":0,"messages":[{"role":"system","content":"Be brief"},{"role":"user","content":"a"},{"role":"assistant","content":"b"},{"role":"user","content":"x"}]}`,
		"parameters":    `{"temperature":0,"max_tokens":5,"messages":[{"role":"system","content":"Be brief"},{"role":"user","content":"x"}]}`,
	} {
		if _, h, _, _ := semanticInput("chat", []byte(body)); h == h1 {
			t.Errorf("%s must change the context hash", name)
		}
	}
	if _, hm, _, _ := semanticInput("messages", []byte(`{"temperature":0,"messages":[{"role":"user","content":"x"}]}`)); hm == "" {
		t.Fatal("the messages API qualifies")
	}
	text, _, ok, _ = semanticInput("chat", []byte(`{"messages":[{"role":"user","content":[{"type":"text","text":"part one"},{"type":"text","text":"part two"}]}]}`))
	if !ok || text != "part one\npart two" {
		t.Fatalf("text parts are joined: %q", text)
	}
	for body, why := range map[string]string{
		`{"messages":[{"role":"user","content":[{"type":"text","text":"what is this?"},{"type":"image_url","image_url":{"url":"x"}}]}]}`: "non_text",
		`{"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":"hello"}]}`:                                           "last_message_not_user",
		`{"messages":[{"role":"user","content":"   "}]}`:                                                                                 "length",
		`{"messages":[{"role":"user","content":"` + strings.Repeat("x", maxSemanticText+1) + `"}]}`:                                      "length",
	} {
		if _, _, ok, got := semanticInput("chat", []byte(body)); ok || got != why {
			t.Errorf("%.60s: %v %q want %q", body, ok, got, why)
		}
	}
	if _, _, ok, why := semanticInput("responses", []byte(`{"input":"x"}`)); ok || why != "api" {
		t.Fatal("responses API not supported yet")
	}
}

// ---- the request path, with a fake embedder and an in-memory fake of the two Supabase functions ----

type fakeEmbedder struct{ down bool }

func (f fakeEmbedder) Embed1(_ context.Context, s string) ([]float32, bool) {
	if f.down {
		return nil, false
	}
	return mockembed.Vector(s, 512), true
}

type fakeSemDB struct {
	mu      sync.Mutex
	entries []map[string]any
	down    bool
	stores  int
	srv     *httptest.Server
}

func parseVec(s string) []float64 {
	var v []float64
	_ = json.Unmarshal([]byte(s), &v)
	return v
}

func newFakeSemDB(t *testing.T) *fakeSemDB {
	f := &fakeSemDB{}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.down {
			w.WriteHeader(503)
			return
		}
		var in map[string]any
		b, _ := io.ReadAll(r.Body)
		json.Unmarshal(b, &in)
		same := func(e map[string]any) bool {
			for _, k := range []string{"p_org", "p_project", "p_model", "p_system_hash"} {
				if e[k] != in[k] {
					return false
				}
			}
			return true
		}
		switch r.URL.Path {
		case "/rest/v1/rpc/semantic_store":
			f.stores++
			f.entries = append(f.entries, in)
			w.Write([]byte("1"))
		case "/rest/v1/rpc/semantic_lookup":
			q := parseVec(in["p_embedding"].(string))
			best, sim := map[string]any(nil), -1.0
			for _, e := range f.entries {
				if !same(e) {
					continue
				}
				v := parseVec(e["p_embedding"].(string))
				var d float64
				for i := range v {
					d += v[i] * q[i]
				}
				if d > sim {
					best, sim = e, d
				}
			}
			if best == nil || sim < in["p_threshold"].(float64) {
				w.Write([]byte("[]"))
				return
			}
			json.NewEncoder(w).Encode([]map[string]any{{"similarity": sim, "response": best["p_response"], "provider": best["p_provider"],
				"prompt_tokens": best["p_prompt_tokens"], "completion_tokens": best["p_completion_tokens"], "cost_usd": best["p_cost_usd"], "created_at": time.Now().UTC()}})
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeSemDB) waitStores(n int) bool {
	for i := 0; i < 100; i++ {
		f.mu.Lock()
		got := f.stores
		f.mu.Unlock()
		if got >= n {
			return true
		}
		time.Sleep(10 * time.Millisecond)
	}
	return false
}

func semEnv(t *testing.T, mut func(*keystore.KeyInfo), sink *capSink) (bEnv, *fakeSemDB) {
	db := newFakeSemDB(t)
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) {
		k.Cache = keystore.CacheSettings{SemanticEnabled: true}
		if mut != nil {
			mut(k)
		}
	}), func(d *Deps) {
		d.Embed = fakeEmbedder{}
		d.SemCache = &semcache.Store{URL: db.srv.URL, ServiceKey: "svc"}
		d.SemanticBudget = 2 * time.Second
		if sink != nil {
			d.RequestLog = []reqlog.Sink{sink}
		}
	})
	return e, db
}

func ask(e bEnv, q string, hdr map[string]string) *httptest.ResponseRecorder {
	return call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","temperature":0,"messages":[{"role":"system","content":"You help with accounts."},{"role":"user","content":"`+q+`"}]}`, hdr, "")
}

func TestRephrasedQuestionIsAnsweredFromTheSemanticCache(t *testing.T) {
	c := &capSink{}
	// the mock embedding model only knows shared words: these two questions score ~0.81, so the project uses 0.8 here
	// (real embedding models put paraphrases much closer; the default threshold is 0.95)
	e, db := semEnv(t, func(k *keystore.KeyInfo) { k.Cache.SemanticThreshold = 0.8 }, c)
	r1 := ask(e, "How do I reset my password?", nil)
	if r1.Code != 200 || r1.Header().Get("x-gateway-cache") != "miss" || r1.Header().Get("x-gateway-semantic") != "miss" || !db.waitStores(1) {
		t.Fatalf("first ask: %d %v", r1.Code, r1.Header())
	}
	calls := len(e.oa.used)
	r2 := ask(e, "I forgot my password, how to reset it", nil)
	h := r2.Header()
	sim := h.Get("x-gateway-cache-similarity")
	var a, b any
	json.Unmarshal(r1.Body.Bytes(), &a)
	json.Unmarshal(r2.Body.Bytes(), &b)
	same, _ := json.Marshal(a)
	got, _ := json.Marshal(b) // stored as jsonb: same JSON, keys may come back in another order
	if r2.Code != 200 || h.Get("x-gateway-cache") != "semantic" || sim == "" || string(same) != string(got) || len(e.oa.used) != calls || h.Get("x-gateway-cache-age") != "0" {
		t.Fatalf("rephrased: %d %v %s (provider calls %d -> %d)", r2.Code, h, r2.Body.String(), calls, len(e.oa.used))
	}
	last := c.all()[len(c.all())-1]
	if last.Cache != "semantic" || last.SavedCostUSD <= 0 || last.PromptTokens != 0 || last.Model != "gpt-x" {
		t.Fatalf("logged as a semantic hit with the saved cost: %+v", last)
	}
	if r3 := ask(e, "What is the weather in Chennai?", nil); r3.Header().Get("x-gateway-cache") == "semantic" {
		t.Fatal("an unrelated question is not answered from the cache")
	}
}

func TestSemanticCacheRespectsSettingsAndHeaders(t *testing.T) {
	e, db := semEnv(t, func(k *keystore.KeyInfo) { k.Cache.SemanticThreshold = 0.99 }, nil)
	ask(e, "How do I reset my password?", nil)
	db.waitStores(1)
	if r := ask(e, "I forgot my password, how to reset it", nil); r.Header().Get("x-gateway-cache") == "semantic" {
		t.Fatal("the project's stricter threshold (0.99) applies")
	}
	if r := ask(e, "I forgot my password, how to reset it", map[string]string{"x-gateway-semantic-threshold": "0.8"}); r.Header().Get("x-gateway-cache") != "semantic" {
		t.Fatalf("a request may loosen it with the header: %v", r.Header())
	}
	if r := ask(e, "I forgot my password, how to reset it", map[string]string{"Cache-Control": "no-store"}); r.Header().Get("x-gateway-semantic") != "bypass:no-store" {
		t.Fatalf("no-store bypasses: %v", r.Header())
	}
	before := db.stores
	if r := ask(e, "How do I reset my password?", map[string]string{"Cache-Control": "no-cache", "x-gateway-semantic-threshold": "0.8"}); r.Header().Get("x-gateway-semantic") != "skip:no-cache" {
		t.Fatalf("no-cache skips the read: %v", r.Header())
	}
	if !db.waitStores(before + 1) {
		t.Fatal("...but stores the fresh answer")
	}
	// tools, a non-zero temperature, streaming: never
	r := call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","temperature":0.7,"messages":[{"role":"user","content":"How do I reset my password?"}]}`, nil, "")
	if r.Header().Get("x-gateway-semantic") != "bypass:temperature" {
		t.Fatalf("temperature: %v", r.Header())
	}
	// switched off for the project: nothing happens at all
	e2, db2 := semEnv(t, func(k *keystore.KeyInfo) { k.Cache.SemanticEnabled = false }, nil)
	if r := ask(e2, "How do I reset my password?", nil); r.Header().Get("x-gateway-semantic") != "" || db2.stores != 0 {
		t.Fatal("off means off")
	}
}

func TestSemanticCacheIsolationAndFailures(t *testing.T) {
	e, db := semEnv(t, nil, nil)
	ask(e, "How do I reset my password?", nil)
	db.waitStores(1)
	// another project with the same question: separate namespace (the fake keys by org/project/model/context)
	e2 := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) {
		k.ProjectID = "other-project"
		k.Cache = keystore.CacheSettings{SemanticEnabled: true}
	}), func(d *Deps) {
		d.Embed, d.SemCache, d.SemanticBudget = fakeEmbedder{}, &semcache.Store{URL: db.srv.URL, ServiceKey: "svc"}, 2*time.Second
	})
	if r := ask(e2, "I forgot my password, how to reset it", nil); r.Header().Get("x-gateway-cache") == "semantic" {
		t.Fatal("another project never sees our answer")
	}
	// a different conversation history: different namespace
	r := call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","temperature":0,"messages":[{"role":"system","content":"You help with accounts."},{"role":"user","content":"I use SSO"},{"role":"assistant","content":"ok"},{"role":"user","content":"I forgot my password, how to reset it"}]}`, nil, "")
	if r.Header().Get("x-gateway-cache") == "semantic" {
		t.Fatal("earlier turns must match exactly")
	}
	// Supabase down or the embedder down: a normal answer from the provider
	db.mu.Lock()
	db.down = true
	db.mu.Unlock()
	if r := ask(e, "I forgot my password, how to reset it", nil); r.Code != 200 || r.Header().Get("x-gateway-semantic") != "skip:unavailable" {
		t.Fatalf("store down: %d %v", r.Code, r.Header())
	}
	e3h := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.Cache = keystore.CacheSettings{SemanticEnabled: true} }), func(d *Deps) {
		d.Embed, d.SemCache = fakeEmbedder{down: true}, &semcache.Store{URL: "http://127.0.0.1:1", ServiceKey: "svc"}
	})
	if r := ask(e3h, "How do I reset my password?", nil); r.Code != 200 || r.Header().Get("x-gateway-semantic") != "skip:embedding" {
		t.Fatalf("embedder down: %d %v", r.Code, r.Header())
	}
}

func TestVectorText(t *testing.T) {
	v := mockembed.Vector("hello world", 8)
	var back []float64
	if json.Unmarshal([]byte(semcache.VectorText(v)), &back) != nil || len(back) != 8 {
		t.Fatal("pgvector text is a JSON-style array")
	}
	for i := range v {
		if math.Abs(back[i]-float64(v[i])) > 1e-6 {
			t.Fatal("values round-trip")
		}
	}
}
