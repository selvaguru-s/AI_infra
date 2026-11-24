package contract

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
)

func pieces(sc *Script) []string {
	if len(sc.Pieces) > 0 {
		return sc.Pieces
	}
	if sc.Text == "" {
		return nil
	}
	words := strings.Split(sc.Text, " ")
	for i := 1; i < len(words); i++ {
		words[i] = " " + words[i]
	}
	return words
}

func toolArgs(sc *Script) string {
	if sc.ToolArgs == "" {
		return "{}"
	}
	return sc.ToolArgs
}

func readBody(r *http.Request) map[string]any {
	var m map[string]any
	_ = json.NewDecoder(r.Body).Decode(&m)
	if m == nil {
		m = map[string]any{}
	}
	return m
}

func str(v any) string { s, _ := v.(string); return s }

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func sse(w http.ResponseWriter, name string, v any) {
	b, _ := json.Marshal(v)
	if name != "" {
		fmt.Fprintf(w, "event: %s\n", name)
	}
	fmt.Fprintf(w, "data: %s\n\n", b)
	w.(http.Flusher).Flush()
}

// hang blocks until the client disconnects, then signals the test.
func hang(r *http.Request, obs *Observed) {
	<-r.Context().Done()
	close(obs.Disconnected)
}

func half(s string) (string, string) { i := len(s) / 2; return s[:i], s[i:] }

// ---------------------------------------------------------------------------------------------
// OpenAI-compatible upstream (OpenAI, DeepSeek, OpenRouter ...)

type OpenAICompat struct {
	Path          string
	ModelsPath    string // GET endpoint used to validate keys (e.g. /v1/models)
	APIKeyHeader  string // if set, the key must arrive in this header as-is (Azure: "api-key") instead of "Authorization: Bearer"
	RequireQuery  string // if set, the request must carry this exact raw query (Azure classic: "api-version=2024-10-21")
	DeepSeekUsage bool   // report cache hits as usage.prompt_cache_hit_tokens (DeepSeek) instead of prompt_tokens_details
}

func (u OpenAICompat) usage(sc *Script) map[string]any {
	m := map[string]any{"prompt_tokens": sc.Prompt, "completion_tokens": sc.Completion, "total_tokens": sc.Prompt + sc.Completion}
	if u.DeepSeekUsage {
		m["prompt_cache_hit_tokens"], m["prompt_cache_miss_tokens"] = sc.Cached, sc.Prompt-sc.Cached
	} else {
		m["prompt_tokens_details"] = map[string]any{"cached_tokens": sc.Cached}
	}
	return m
}

func (u OpenAICompat) Handler(sc *Script, obs *Observed, key string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && u.ModelsPath != "" && r.URL.Path == u.ModelsPath { // key validation
			authOK := r.Header.Get("Authorization") == "Bearer "+key
			if u.APIKeyHeader != "" {
				authOK = r.Header.Get(u.APIKeyHeader) == key
			}
			obs.record(func() { obs.Calls++; obs.AuthOK = authOK })
			switch {
			case sc.Status > 0:
				writeJSON(w, sc.Status, map[string]any{"error": map[string]any{"message": sc.ErrMessage, "type": "t", "code": "c"}})
			case !authOK:
				writeJSON(w, 401, map[string]any{"error": map[string]any{"message": "Incorrect API key provided", "type": "invalid_request_error", "code": "invalid_api_key"}})
			default:
				writeJSON(w, 200, map[string]any{"object": "list", "data": []any{}})
			}
			return
		}
		if r.URL.Path != u.Path || (u.RequireQuery != "" && r.URL.RawQuery != u.RequireQuery) {
			w.WriteHeader(404)
			return
		}
		body := readBody(r)
		obs.record(func() {
			obs.Calls++
			obs.Model = str(body["model"])
			if u.APIKeyHeader != "" {
				obs.AuthOK = r.Header.Get(u.APIKeyHeader) == key && r.Header.Get("Authorization") == ""
			} else {
				obs.AuthOK = r.Header.Get("Authorization") == "Bearer "+key
			}
			obs.Stream = body["stream"] == true
			msgs, _ := body["messages"].([]any)
			for _, mm := range msgs {
				m, _ := mm.(map[string]any)
				switch m["role"] {
				case "system", "developer":
					obs.System += str(m["content"])
				case "tool":
					obs.ToolResult += str(m["content"])
				}
				if parts, ok := m["content"].([]any); ok {
					for _, p := range parts {
						if pm, _ := p.(map[string]any); pm["type"] == "image_url" {
							obs.Images++
						}
					}
				}
			}
		})
		time.Sleep(sc.Delay)
		if sc.Status > 0 {
			if sc.RetryAfter != "" {
				w.Header().Set("Retry-After", sc.RetryAfter)
			}
			writeJSON(w, sc.Status, map[string]any{"error": map[string]any{"message": sc.ErrMessage, "type": "t", "code": "c"}})
			return
		}
		if body["stream"] == true {
			u.stream(w, r, sc, obs)
			return
		}
		msg := map[string]any{"role": "assistant", "content": nil}
		if sc.Text != "" {
			msg["content"] = sc.Text
		}
		fin := "stop"
		if sc.ToolName != "" {
			msg["tool_calls"] = []any{map[string]any{"id": "call_up1", "type": "function", "function": map[string]any{"name": sc.ToolName, "arguments": toolArgs(sc)}}}
			fin = "tool_calls"
		}
		resp := map[string]any{"id": "chatcmpl-up", "object": "chat.completion", "model": modelID,
			"choices": []any{map[string]any{"index": 0, "message": msg, "finish_reason": fin}}}
		if !sc.OmitUsage {
			resp["usage"] = u.usage(sc)
		}
		writeJSON(w, 200, resp)
	})
}

func (u OpenAICompat) stream(w http.ResponseWriter, r *http.Request, sc *Script, obs *Observed) {
	w.Header().Set("Content-Type", "text/event-stream")
	chunk := func(delta map[string]any, fin any) {
		sse(w, "", map[string]any{"id": "chatcmpl-up", "object": "chat.completion.chunk", "model": modelID,
			"choices": []any{map[string]any{"index": 0, "delta": delta, "finish_reason": fin}}, "usage": nil})
	}
	chunk(map[string]any{"role": "assistant", "content": ""}, nil)
	for i, p := range pieces(sc) {
		if sc.StreamErrAfter > 0 && i == sc.StreamErrAfter {
			sse(w, "", map[string]any{"error": map[string]any{"message": "upstream says: boom", "type": "server_error"}})
			return
		}
		chunk(map[string]any{"content": p}, nil)
		if sc.Hang {
			hang(r, obs)
			return
		}
	}
	if sc.Truncate {
		return
	}
	fin := "stop"
	if sc.ToolName != "" {
		a, b := half(toolArgs(sc))
		chunk(map[string]any{"tool_calls": []any{map[string]any{"index": 0, "id": "call_up1", "type": "function", "function": map[string]any{"name": sc.ToolName, "arguments": ""}}}}, nil)
		chunk(map[string]any{"tool_calls": []any{map[string]any{"index": 0, "function": map[string]any{"arguments": a}}}}, nil)
		chunk(map[string]any{"tool_calls": []any{map[string]any{"index": 0, "function": map[string]any{"arguments": b}}}}, nil)
		fin = "tool_calls"
	}
	chunk(map[string]any{}, fin)
	sse(w, "", map[string]any{"id": "chatcmpl-up", "object": "chat.completion.chunk", "model": modelID, "choices": []any{}, "usage": u.usage(sc)})
	fmt.Fprint(w, "data: [DONE]\n\n")
	w.(http.Flusher).Flush()
}
