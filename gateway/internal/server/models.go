package server

import (
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
)

// modelAllowed applies a key's model allowlist: empty = everything; entries are exact names or a
// trailing-* prefix wildcard ("claude-*"); "*" matches all. Enforcement on requests is module 1.15;
// the listing endpoints use it now so a key only ever SEES the models it may use.
func modelAllowed(patterns []string, name string) bool {
	if len(patterns) == 0 {
		return true
	}
	for _, p := range patterns {
		switch {
		case p == "*" || p == name:
			return true
		case strings.HasSuffix(p, "*") && strings.HasPrefix(name, strings.TrimSuffix(p, "*")):
			return true
		}
	}
	return false
}

func (d Deps) visibleModels(r *http.Request) []*catalog.Model {
	key := gwctx.Key(r.Context())
	var out []*catalog.Model
	for _, m := range d.Models.List(key.OrgID) {
		if m.Enabled && len(m.Routes) > 0 && modelAllowed(key.AllowedModels, m.PublicName) { // a model no route can serve is not listed
			out = append(out, m)
		}
	}
	return out
}

// The Anthropic SDK always sends anthropic-version; that selects the Anthropic response shape.
func wantsAnthropicShape(r *http.Request) bool { return r.Header.Get("anthropic-version") != "" }

func createdUnix(m *catalog.Model) int64 {
	if m.CreatedAt.IsZero() {
		return 0
	}
	return m.CreatedAt.Unix()
}

func ownedBy(m *catalog.Model) string {
	if m.OwnerOrgID != nil {
		return "organization"
	}
	return "gateway"
}

func openAIModel(m *catalog.Model) map[string]any {
	caps := []string{}
	for name, on := range map[string]bool{"chat": m.Capabilities.Chat, "embeddings": m.Capabilities.Embeddings, "json": m.Capabilities.JSON,
		"reasoning": m.Capabilities.Reasoning, "streaming": m.Capabilities.Streaming, "tools": m.Capabilities.Tools, "vision": m.Capabilities.Vision} {
		if on {
			caps = append(caps, name)
		}
	}
	sort.Strings(caps)
	out := map[string]any{"id": m.PublicName, "object": "model", "created": createdUnix(m), "owned_by": ownedBy(m),
		"context_length": m.ContextLength, "capabilities": caps, "kind": m.EffectiveKind(), "callable": callableKind(m.EffectiveKind())} // extras are ignored by SDKs; never prices or provider routes
	if m.MaxOutputTokens != nil {
		out["max_output_tokens"] = *m.MaxOutputTokens
	}
	return out
}

func anthropicModel(m *catalog.Model) map[string]any {
	return map[string]any{"type": "model", "id": m.PublicName, "display_name": m.DisplayName,
		"created_at": time.Unix(createdUnix(m), 0).UTC().Format(time.RFC3339)}
}

// GET /v1/models
func (d Deps) listModels(w http.ResponseWriter, r *http.Request) {
	if d.Models == nil {
		writeError(w, r, http.StatusServiceUnavailable, kindUnavailable, "Model catalog is not configured.")
		return
	}
	models := d.visibleModels(r)
	w.Header().Set("Content-Type", "application/json")
	if !wantsAnthropicShape(r) {
		data := make([]any, len(models))
		for i, m := range models {
			data[i] = openAIModel(m)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"object": "list", "data": data})
		return
	}
	// Anthropic shape with cursor pagination: ?limit=1..1000 (default 20), after_id, before_id
	limit := 20
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 1000 {
			writeError(w, r, http.StatusBadRequest, kindBadRequest, "limit must be between 1 and 1000")
			return
		}
		limit = n
	}
	start, end := 0, len(models)
	if id := r.URL.Query().Get("after_id"); id != "" {
		start = sort.Search(len(models), func(i int) bool { return models[i].PublicName > id })
	}
	if id := r.URL.Query().Get("before_id"); id != "" {
		end = sort.Search(len(models), func(i int) bool { return models[i].PublicName >= id })
	}
	page := models[start:max(start, end)]
	hasMore := len(page) > limit
	if hasMore {
		page = page[:limit]
	}
	data := make([]any, len(page))
	for i, m := range page {
		data[i] = anthropicModel(m)
	}
	resp := map[string]any{"data": data, "has_more": hasMore, "first_id": nil, "last_id": nil}
	if len(page) > 0 {
		resp["first_id"], resp["last_id"] = page[0].PublicName, page[len(page)-1].PublicName
	}
	_ = json.NewEncoder(w).Encode(resp)
}

// GET /v1/models/{id...}  (ids may contain slashes, e.g. org/support-v1)
func (d Deps) getModel(w http.ResponseWriter, r *http.Request) {
	if d.Models == nil {
		writeError(w, r, http.StatusServiceUnavailable, kindUnavailable, "Model catalog is not configured.")
		return
	}
	key := gwctx.Key(r.Context())
	name := r.PathValue("id")
	m, ok := d.Models.Resolve(key.OrgID, name) // aliases resolve too
	if !ok || !m.Enabled || !(modelAllowed(key.AllowedModels, name) || modelAllowed(key.AllowedModels, m.PublicName)) {
		writeErrorCode(w, r, http.StatusNotFound, kindNotFound, "model_not_found", "The model '"+name+"' does not exist or you do not have access to it.")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if wantsAnthropicShape(r) {
		_ = json.NewEncoder(w).Encode(anthropicModel(m))
		return
	}
	_ = json.NewEncoder(w).Encode(openAIModel(m))
}
