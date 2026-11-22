package main

// Controllable model lists for the catalog check: POST /_models {"openai":[...],"anthropic":[...]} sets what each
// provider "offers". The default is an empty list, which is all key validation needs. The Anthropic list is paged (2 per page), so the
// adapter's paging is exercised end to end.

import (
	"encoding/json"
	"net/http"
	"sync"
)

var (
	listMu    sync.Mutex
	listState = map[string][]string{}
)

func setLists(w http.ResponseWriter, r *http.Request) {
	var in map[string][]string
	if json.NewDecoder(r.Body).Decode(&in) != nil {
		http.Error(w, "bad body", 400)
		return
	}
	listMu.Lock()
	listState = in
	listMu.Unlock()
	w.WriteHeader(204)
}

func listOf(provider string) []string {
	listMu.Lock()
	defer listMu.Unlock()
	return append([]string(nil), listState[provider]...)
}

const mockPage = 2

func openaiList(w http.ResponseWriter) {
	data := []map[string]any{}
	for _, id := range listOf("openai") {
		data = append(data, map[string]any{"id": id, "object": "model"})
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"object": "list", "data": data})
}

func anthropicList(w http.ResponseWriter, r *http.Request) {
	ids := listOf("anthropic")
	start := 0
	if after := r.URL.Query().Get("after_id"); after != "" {
		for i, id := range ids {
			if id == after {
				start = i + 1
			}
		}
	}
	end := min(start+mockPage, len(ids))
	data := []map[string]any{}
	for _, id := range ids[start:end] {
		data = append(data, map[string]any{"id": id, "type": "model", "display_name": id})
	}
	out := map[string]any{"data": data, "has_more": end < len(ids)}
	if end > start {
		out["last_id"] = ids[end-1]
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(out)
}
