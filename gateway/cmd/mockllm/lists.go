package main

// Controllable model lists for the catalog check: POST /_models {"openai":[...],"anthropic":[...],"google":[...],"bedrock":[...]} sets what each
// provider "offers" (ids; Bedrock ids starting with a region prefix such as "us." are served as inference profiles). The default is an empty
// list, which is all key validation needs. Anthropic and Google lists are paged (2 per page) and Bedrock profiles too, so the adapters'
// paging is exercised end to end.

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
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

func googleList(w http.ResponseWriter, r *http.Request) {
	ids := listOf("google")
	start, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Query().Get("pageToken"), "p"))
	end := min(start+mockPage, len(ids))
	models := []map[string]any{}
	for _, id := range ids[min(start, len(ids)):end] {
		models = append(models, map[string]any{"name": "models/" + id, "supportedGenerationMethods": []string{"generateContent", "countTokens"}})
	}
	out := map[string]any{"models": models}
	if end < len(ids) {
		out["nextPageToken"] = "p" + strconv.Itoa(end)
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(out)
}

func isProfile(id string) bool {
	p, _, ok := strings.Cut(id, ".")
	return ok && (p == "us" || p == "eu" || p == "apac" || p == "global")
}

func bedrockFoundationModels(w http.ResponseWriter) {
	ms := []map[string]any{}
	for _, id := range listOf("bedrock") {
		if !isProfile(id) {
			ms = append(ms, map[string]any{"modelId": id})
		}
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"modelSummaries": ms})
}

func bedrockProfilesHandler(w http.ResponseWriter, r *http.Request) {
	if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") || strings.Contains(r.Header.Get("Authorization"), "BADKEY") {
		bedrockError(w, 403, "AccessDeniedException", "The security token included in the request is invalid.")
		return
	}
	var ids []string
	for _, id := range listOf("bedrock") {
		if isProfile(id) {
			ids = append(ids, id)
		}
	}
	start, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Query().Get("nextToken"), "t"))
	end := min(start+mockPage, len(ids))
	ps := []map[string]any{}
	for _, id := range ids[min(start, len(ids)):end] {
		ps = append(ps, map[string]any{"inferenceProfileId": id})
	}
	out := map[string]any{"inferenceProfileSummaries": ps}
	if end < len(ids) {
		out["nextToken"] = "t" + strconv.Itoa(end)
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(out)
}
