package server

import (
	"context"
	"encoding/json"
	"github.com/selva/ai-gateway/gateway/internal/trace"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/cache"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

const (
	defaultCacheTTL  = time.Hour
	maxCacheTTL      = 7 * 24 * time.Hour
	maxCacheEntryLen = 1 << 20 // bigger responses are not worth keeping
)

// cacheable decides whether a request may use the exact cache and says why not.
// Safe by default: tools, streaming and non-deterministic sampling are never cached unless the project opted in to the latter.
func cacheable(api string, body []byte, s keystore.CacheSettings, stream bool) (bool, string) {
	if stream {
		return false, "stream"
	}
	var m map[string]json.RawMessage
	if json.Unmarshal(body, &m) != nil {
		return false, "body"
	}
	for _, f := range []string{"tools", "tool_choice", "functions", "function_call"} {
		if v, ok := m[f]; ok && string(v) != "null" && string(v) != "[]" {
			return false, "tools"
		}
	}
	if api == "embeddings" || s.NonzeroTemperature {
		return true, ""
	}
	var t *float64
	if raw, ok := m["temperature"]; ok {
		_ = json.Unmarshal(raw, &t)
	}
	if t == nil || *t != 0 {
		return false, "temperature"
	}
	return true, ""
}

// cacheLookup runs after model resolution and BEFORE admit: a hit consumes no tokens-per-minute, no budget and no
// provider call. It returns true when it has already written the response.
func (d Deps) cacheLookup(w http.ResponseWriter, r *http.Request, api string, body []byte, model *catalog.Model, stream bool) bool {
	recPromptInfo(r, api, body) // every generative call passes here (hit or miss), so the prompt hashes are always logged
	if d.exactLookup(w, r, api, body, model, stream) {
		return true
	}
	return d.semanticLookup(w, r, api, body, model, stream) // module 3.4b: only after an exact miss
}

// exactLookup is the exact cache (module 1.17): same model, messages and parameters -> the stored answer.
func (d Deps) exactLookup(w http.ResponseWriter, r *http.Request, api string, body []byte, model *catalog.Model, stream bool) bool {
	key := gwctx.Key(r.Context())
	st := limitsOf(r)
	if d.Cache == nil || st == nil || !key.Cache.ExactEnabled {
		return false
	}
	cc := strings.ToLower(r.Header.Get("Cache-Control"))
	if strings.Contains(cc, "no-store") {
		w.Header().Set("x-gateway-cache", "bypass")
		trace.From(r.Context()).Event("cache.lookup", "ok", "result", "bypass", "reason", "no-store")
		return false
	}
	if ok, why := cacheable(api, body, key.Cache, stream); !ok {
		w.Header().Set("x-gateway-cache", "bypass")
		w.Header().Set("x-gateway-cache-reason", why)
		trace.From(r.Context()).Event("cache.lookup", "ok", "result", "bypass", "reason", why)
		return false
	}
	ck, err := cache.Key(key.OrgID, key.ProjectID, api, model.PublicName, body)
	if err != nil {
		return false
	}
	st.cacheKey = ck
	st.cacheTTL = defaultCacheTTL
	if s := key.Cache.TTLSeconds; s > 0 {
		st.cacheTTL = min(time.Duration(s)*time.Second, maxCacheTTL)
	}
	w.Header().Set("x-gateway-cache", "miss")
	if strings.Contains(cc, "no-cache") { // refresh: skip the read, still write the new answer
		return false
	}
	ctx, cancel := context.WithTimeout(r.Context(), 200*time.Millisecond) // the cache must never slow a request down
	defer cancel()
	csp := trace.From(r.Context()).Start("cache.lookup", "")
	e, err := d.Cache.Get(ctx, ck)
	if err != nil {
		csp.End("error", "result", "unavailable")
		slog.Warn("cache unavailable, treating as a miss", "err", err)
		return false
	}
	if e == nil {
		csp.End("ok", "result", "miss")
		return false
	}
	hitBody, refusal := d.guardCached(r, api, []byte(e.Body)) // M3: the policy may have changed since the answer was stored
	if refusal != nil {
		csp.End("ok", "result", "rejected_by_policy")
		return false // a miss: the model is asked again, and that answer is checked in full
	}
	csp.End("ok", "result", "hit", "saved_cost_usd", strconv.FormatFloat(e.CostUSD, 'f', 8, 64))
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("x-gateway-cache", "hit")
	h.Set("x-gateway-cache-age", strconv.Itoa(int(d.Now().Sub(e.CreatedAt).Seconds())))
	h.Set("x-model-requested", model.PublicName)
	h.Set("x-model-used", e.Model)
	h.Del("x-gateway-cache-reason")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(hitBody)
	if rec := recOf(r); rec != nil {
		rec.ModelRequested, rec.Model, rec.Provider, rec.SavedCostUSD = model.PublicName, e.Model, e.Provider, e.CostUSD
		rec.PromptTokens, rec.CompletionTokens, rec.CachedTokens = 0, 0, 0
		rec.SavedTokens = e.PromptTokens + e.CompletionTokens
	}
	d.Log.Info("chat.cache_hit", "request_id", gwctx.RequestID(r.Context()), "api", api, "org_id", key.OrgID, "key_prefix", key.Prefix,
		"model", e.Model, "provider", e.Provider, "saved_cost_usd", e.CostUSD, "saved_prompt_tokens", e.PromptTokens,
		"saved_completion_tokens", e.CompletionTokens, "cache_age_s", int(d.Now().Sub(e.CreatedAt).Seconds()))
	return true
}

// cacheStore saves a successful response (best effort, asynchronously: a slow Redis must not delay the caller).
func (d Deps) cacheStore(r *http.Request, body []byte, model *catalog.Model, route catalog.Route, u chat.Usage) {
	st := limitsOf(r)
	if d.Cache == nil || st == nil || st.cacheKey == "" || len(body) == 0 || len(body) > maxCacheEntryLen {
		return
	}
	e := &cache.Entry{Body: string(body), Model: model.PublicName, Provider: route.Provider, PromptTokens: u.PromptTokens,
		CompletionTokens: u.CompletionTokens, CachedTokens: u.CachedTokens, CostUSD: providers.Cost(route, u), CreatedAt: d.Now()}
	ck, ttl := st.cacheKey, st.cacheTTL
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if err := d.Cache.Set(ctx, ck, e, ttl); err != nil {
			slog.Warn("could not store cache entry", "err", err)
		}
	}()
}
