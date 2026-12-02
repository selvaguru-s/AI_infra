package server

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/semcache"
	"github.com/selva/ai-gateway/gateway/internal/trace"
)

// Semantic cache (module 3.4b, spec Feature 5): after an exact-cache miss, the LAST user message is embedded and
// compared with earlier ones of the same namespace (org, project, API + model, and a hash of everything else in the
// request: system prompt, earlier turns, parameters). A close enough match returns its stored answer. Any failure
// (embedder, Supabase, time budget) is a normal miss: the semantic cache can never fail or noticeably slow a request.

const (
	defaultSemanticThreshold = 0.95
	defaultSemanticBudget    = 250 * time.Millisecond
	maxSemanticText          = 8 << 10 // longer questions are unlikely to repeat; not worth embedding
)

// semanticState is carried from the lookup to the store (the vector is reused, not computed twice).
type semanticState struct {
	ns         semcache.Namespace
	vec        []float32
	promptHash string
	ttl        time.Duration
}

// skipped fields: they do not change the answer (or are handled elsewhere)
var semanticIgnored = map[string]bool{"messages": true, "model": true, "stream": true, "stream_options": true, "user": true, "metadata": true, "store": true}

// semanticInput returns the text to embed (the last user message) and the hash of everything else that shapes the answer.
// ok=false with a reason when the request is not suitable (only text questions of the chat and messages APIs are).
func semanticInput(api string, body []byte) (text, contextHash string, ok bool, reason string) {
	if api != "chat" && api != "messages" {
		return "", "", false, "api"
	}
	var raw map[string]json.RawMessage
	if json.Unmarshal(body, &raw) != nil {
		return "", "", false, "body"
	}
	var msgs []json.RawMessage
	if json.Unmarshal(raw["messages"], &msgs) != nil || len(msgs) == 0 {
		return "", "", false, "body"
	}
	var last struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(msgs[len(msgs)-1], &last) != nil || last.Role != "user" {
		return "", "", false, "last_message_not_user"
	}
	var s string
	if json.Unmarshal(last.Content, &s) != nil {
		var parts []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		}
		if json.Unmarshal(last.Content, &parts) != nil {
			return "", "", false, "body"
		}
		var b strings.Builder
		for _, p := range parts {
			if p.Type != "text" && p.Type != "input_text" {
				return "", "", false, "non_text" // images, audio, files: never answered from a text match
			}
			if b.Len() > 0 {
				b.WriteByte('\n')
			}
			b.WriteString(p.Text)
		}
		s = b.String()
	}
	s = strings.TrimSpace(s)
	if s == "" || len(s) > maxSemanticText {
		return "", "", false, "length"
	}
	params := map[string]json.RawMessage{}
	for k, v := range raw {
		if !semanticIgnored[k] {
			params[k] = v
		}
	}
	pb, _ := json.Marshal(params)
	earlier, _ := json.Marshal(msgs[:len(msgs)-1])
	return s, hashJSON("semctx:"+api, []json.RawMessage{pb, earlier}), true, ""
}

// semanticLookup runs after an exact-cache miss. It returns true when it has written the response.
func (d Deps) semanticLookup(w http.ResponseWriter, r *http.Request, api string, body []byte, model *catalog.Model, stream bool) bool {
	key := gwctx.Key(r.Context())
	st := limitsOf(r)
	if d.SemCache == nil || d.Embed == nil || st == nil || !key.Cache.SemanticEnabled {
		return false
	}
	h := w.Header()
	setMiss := func(why string) bool {
		if h.Get("x-gateway-cache") == "" {
			h.Set("x-gateway-cache", "miss")
		}
		if why != "" {
			h.Set("x-gateway-semantic", why)
		}
		return false
	}
	cc := strings.ToLower(r.Header.Get("Cache-Control"))
	if strings.Contains(cc, "no-store") {
		return setMiss("bypass:no-store")
	}
	if ok, why := cacheable(api, body, key.Cache, stream); !ok {
		return setMiss("bypass:" + why)
	}
	text, ctxHash, ok, why := semanticInput(api, body)
	if !ok {
		return setMiss("bypass:" + why)
	}
	threshold := key.Cache.SemanticThreshold
	if threshold == 0 {
		threshold = defaultSemanticThreshold
	}
	if v, err := strconv.ParseFloat(r.Header.Get("x-gateway-semantic-threshold"), 64); err == nil && v >= 0.5 && v <= 1 {
		threshold = v
	}
	budget := d.SemanticBudget
	if budget <= 0 {
		budget = defaultSemanticBudget
	}
	ctx, cancel := context.WithTimeout(r.Context(), budget)
	defer cancel()
	sp := trace.From(r.Context()).Start("cache.semantic", "")
	start := d.Now()
	vec, ok := d.Embed.Embed1(ctx, text)
	if !ok {
		sp.End("ok", "result", "skip", "reason", "embedding")
		return setMiss("skip:embedding")
	}
	ns := semcache.Namespace{OrgID: key.OrgID, ProjectID: key.ProjectID, Model: api + ":" + model.PublicName, ContextHash: ctxHash}
	ttl := time.Duration(key.Cache.SemanticTTLSeconds) * time.Second
	if ttl <= 0 {
		ttl = st.cacheTTL
	}
	if ttl <= 0 {
		ttl = defaultCacheTTL
	}
	promptHash := ""
	if rec := recOf(r); rec != nil {
		promptHash = rec.PromptHash
	}
	if promptHash == "" {
		_, promptHash, _ = promptInfo(api, body)
	}
	st.semantic = &semanticState{ns: ns, vec: vec, promptHash: promptHash, ttl: min(ttl, 30*24*time.Hour)}
	if strings.Contains(cc, "no-cache") { // refresh: skip the read, still store the new answer
		sp.End("ok", "result", "skip", "reason", "no-cache")
		return setMiss("skip:no-cache")
	}
	hit, err := d.SemCache.Lookup(ctx, ns, vec, threshold)
	took := d.Now().Sub(start)
	switch {
	case err != nil:
		sp.End("error", "result", "unavailable", "ms", strconv.FormatInt(took.Milliseconds(), 10))
		slog.Warn("semantic cache unavailable, treating as a miss", "err", err, "ms", took.Milliseconds())
		return setMiss("skip:unavailable")
	case hit == nil:
		sp.End("ok", "result", "miss", "ms", strconv.FormatInt(took.Milliseconds(), 10))
		return setMiss("miss")
	}
	hitBody, refusal := d.guardCached(r, api, hit.Response) // M3: the policy may have changed since the answer was stored
	if refusal != nil {
		sp.End("ok", "result", "rejected_by_policy", "similarity", strconv.FormatFloat(hit.Similarity, 'f', 4, 64), "ms", strconv.FormatInt(took.Milliseconds(), 10))
		return setMiss("miss") // the model is asked again, and that answer is checked in full and stored in its place
	}
	sp.End("ok", "result", "hit", "similarity", strconv.FormatFloat(hit.Similarity, 'f', 4, 64), "ms", strconv.FormatInt(took.Milliseconds(), 10))
	st.semantic = nil // answered: nothing to store
	h.Set("Content-Type", "application/json")
	h.Set("x-gateway-cache", "semantic")
	h.Set("x-gateway-cache-similarity", strconv.FormatFloat(hit.Similarity, 'f', 4, 64))
	h.Set("x-gateway-cache-age", strconv.Itoa(max(int(d.Now().Sub(hit.CreatedAt).Seconds()), 0))) // clocks may differ slightly
	h.Set("x-model-requested", model.PublicName)
	h.Set("x-model-used", model.PublicName)
	h.Del("x-gateway-cache-reason")
	h.Del("x-gateway-semantic")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(hitBody)
	if rec := recOf(r); rec != nil {
		rec.ModelRequested, rec.Model, rec.Provider, rec.SavedCostUSD = model.PublicName, model.PublicName, hit.Provider, hit.CostUSD
		rec.PromptTokens, rec.CompletionTokens, rec.CachedTokens = 0, 0, 0
		rec.SavedTokens = hit.PromptTokens + hit.CompletionTokens
	}
	d.Log.Info("chat.semantic_cache_hit", "request_id", gwctx.RequestID(r.Context()), "api", api, "org_id", key.OrgID, "key_prefix", key.Prefix,
		"model", model.PublicName, "similarity", hit.Similarity, "saved_cost_usd", hit.CostUSD, "lookup_ms", took.Milliseconds())
	return true
}

// semanticStore saves a successful answer for later rephrased questions (asynchronously, best effort).
func (d Deps) semanticStore(r *http.Request, body []byte, model *catalog.Model, route catalog.Route, u chat.Usage) {
	st := limitsOf(r)
	if d.SemCache == nil || st == nil || st.semantic == nil || len(body) == 0 || len(body) > maxCacheEntryLen || !json.Valid(body) {
		return
	}
	s := st.semantic
	if s.ns.Model != "" && !strings.HasSuffix(s.ns.Model, ":"+model.PublicName) {
		return // answered by another model (an agent fallback): not stored under the selected model
	}
	e := semcache.Entry{PromptHash: s.promptHash, Response: append([]byte(nil), body...), Provider: route.Provider,
		PromptTokens: u.PromptTokens, CompletionTokens: u.CompletionTokens, CostUSD: providers.Cost(route, u), TTL: s.ttl}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := d.SemCache.Put(ctx, s.ns, s.vec, e); err != nil {
			slog.Warn("could not store semantic cache entry", "err", err)
		}
	}()
}
