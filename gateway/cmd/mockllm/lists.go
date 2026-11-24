package main

// Controllable model lists for the catalog check: POST /_models {"openai":[...]} sets what each
// provider "offers". The default is an empty list, which is all key validation needs.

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

func openaiList(w http.ResponseWriter) {
	data := []map[string]any{}
	for _, id := range listOf("openai") {
		data = append(data, map[string]any{"id": id, "object": "model"})
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"object": "list", "data": data})
}
