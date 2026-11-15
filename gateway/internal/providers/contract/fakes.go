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

// ---------------------------------------------------------------------------------------------
// Anthropic Messages upstream

type Anthropic struct{}

var antErrType = map[int]string{400: "invalid_request_error", 401: "authentication_error", 403: "permission_error",
	404: "not_found_error", 429: "rate_limit_error", 500: "api_error", 503: "api_error"}

func (Anthropic) Handler(sc *Script, obs *Observed, key string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v1/models" { // key validation
			authOK := r.Header.Get("x-api-key") == key
			obs.record(func() { obs.Calls++; obs.AuthOK = authOK })
			switch {
			case sc.Status > 0:
				writeJSON(w, sc.Status, map[string]any{"type": "error", "error": map[string]any{"type": antErrType[sc.Status], "message": sc.ErrMessage}})
			case !authOK:
				writeJSON(w, 401, map[string]any{"type": "error", "error": map[string]any{"type": "authentication_error", "message": "invalid x-api-key"}})
			default:
				writeJSON(w, 200, map[string]any{"data": []any{}, "has_more": false})
			}
			return
		}
		if r.URL.Path != "/v1/messages" {
			w.WriteHeader(404)
			return
		}
		body := readBody(r)
		obs.record(func() {
			obs.Calls++
			obs.Model = str(body["model"])
			obs.AuthOK = r.Header.Get("x-api-key") == key && r.Header.Get("anthropic-version") != ""
			obs.Stream = body["stream"] == true
			obs.System = str(body["system"])
			msgs, _ := body["messages"].([]any)
			for _, mm := range msgs {
				m, _ := mm.(map[string]any)
				blocks, _ := m["content"].([]any)
				for _, bb := range blocks {
					b, _ := bb.(map[string]any)
					switch b["type"] {
					case "tool_result":
						obs.ToolResult += str(b["content"])
					case "image":
						obs.Images++
					}
				}
			}
		})
		time.Sleep(sc.Delay)
		if sc.Status > 0 {
			if sc.RetryAfter != "" {
				w.Header().Set("Retry-After", sc.RetryAfter)
			}
			writeJSON(w, sc.Status, map[string]any{"type": "error", "error": map[string]any{"type": antErrType[sc.Status], "message": sc.ErrMessage}})
			return
		}
		usage := map[string]any{"input_tokens": sc.Prompt - sc.Cached, "output_tokens": sc.Completion, "cache_read_input_tokens": sc.Cached, "cache_creation_input_tokens": 0}
		if body["stream"] == true {
			streamAnthropic(w, r, sc, obs, usage)
			return
		}
		content, stop := []any{}, "end_turn"
		if sc.Text != "" {
			content = append(content, map[string]any{"type": "text", "text": sc.Text})
		}
		if sc.ToolName != "" {
			var in any
			_ = json.Unmarshal([]byte(toolArgs(sc)), &in)
			content = append(content, map[string]any{"type": "tool_use", "id": "toolu_up1", "name": sc.ToolName, "input": in})
			stop = "tool_use"
		}
		resp := map[string]any{"id": "msg_up", "type": "message", "role": "assistant", "model": modelID, "content": content, "stop_reason": stop, "stop_sequence": nil}
		if !sc.OmitUsage {
			resp["usage"] = usage
		}
		writeJSON(w, 200, resp)
	})
}

func streamAnthropic(w http.ResponseWriter, r *http.Request, sc *Script, obs *Observed, usage map[string]any) {
	w.Header().Set("Content-Type", "text/event-stream")
	ev := func(name string, v map[string]any) { v["type"] = name; sse(w, name, v) }
	start := map[string]any{}
	for k, v := range usage {
		start[k] = v
	}
	start["output_tokens"] = 1
	ev("message_start", map[string]any{"message": map[string]any{"id": "msg_up", "type": "message", "role": "assistant", "model": modelID, "content": []any{}, "usage": start}})
	idx := 0
	ps := pieces(sc)
	if len(ps) > 0 {
		ev("content_block_start", map[string]any{"index": idx, "content_block": map[string]any{"type": "text", "text": ""}})
		for i, p := range ps {
			if sc.StreamErrAfter > 0 && i == sc.StreamErrAfter {
				ev("error", map[string]any{"error": map[string]any{"type": "overloaded_error", "message": "upstream says: boom"}})
				return
			}
			ev("content_block_delta", map[string]any{"index": idx, "delta": map[string]any{"type": "text_delta", "text": p}})
			if sc.Hang {
				hang(r, obs)
				return
			}
		}
		if sc.Truncate {
			return
		}
		ev("content_block_stop", map[string]any{"index": idx})
		idx++
	}
	stop := "end_turn"
	if sc.ToolName != "" {
		a, b := half(toolArgs(sc))
		ev("content_block_start", map[string]any{"index": idx, "content_block": map[string]any{"type": "tool_use", "id": "toolu_up1", "name": sc.ToolName, "input": map[string]any{}}})
		ev("content_block_delta", map[string]any{"index": idx, "delta": map[string]any{"type": "input_json_delta", "partial_json": a}})
		ev("content_block_delta", map[string]any{"index": idx, "delta": map[string]any{"type": "input_json_delta", "partial_json": b}})
		ev("content_block_stop", map[string]any{"index": idx})
		stop = "tool_use"
	}
	ev("message_delta", map[string]any{"delta": map[string]any{"stop_reason": stop, "stop_sequence": nil}, "usage": map[string]any{"output_tokens": sc.Completion}})
	ev("message_stop", map[string]any{})
}

// ---------------------------------------------------------------------------------------------
// Google Gemini upstream

type Gemini struct{}

var gemStatus = map[int]string{400: "INVALID_ARGUMENT", 403: "PERMISSION_DENIED", 404: "NOT_FOUND", 429: "RESOURCE_EXHAUSTED", 500: "INTERNAL", 503: "UNAVAILABLE"}

func (Gemini) Handler(sc *Script, obs *Observed, key string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v1beta/models" { // key validation
			authOK := r.Header.Get("x-goog-api-key") == key
			obs.record(func() { obs.Calls++; obs.AuthOK = authOK })
			switch {
			case sc.Status > 0:
				writeJSON(w, sc.Status, map[string]any{"error": map[string]any{"code": sc.Status, "message": sc.ErrMessage, "status": gemStatus[sc.Status]}})
			case !authOK: // Gemini reports a bad key as HTTP 400
				writeJSON(w, 400, map[string]any{"error": map[string]any{"code": 400, "message": "API key not valid. Please pass a valid API key.", "status": "INVALID_ARGUMENT",
					"details": []any{map[string]any{"reason": "API_KEY_INVALID"}}}})
			default:
				writeJSON(w, 200, map[string]any{"models": []any{}})
			}
			return
		}
		const prefix = "/v1beta/models/"
		if !strings.HasPrefix(r.URL.Path, prefix) {
			w.WriteHeader(404)
			return
		}
		rest := strings.TrimPrefix(r.URL.Path, prefix)
		model, method, _ := strings.Cut(rest, ":")
		body := readBody(r)
		obs.record(func() {
			obs.Calls++
			obs.Model = model
			obs.AuthOK = r.Header.Get("x-goog-api-key") == key && r.URL.Query().Get("key") == ""
			obs.Stream = method == "streamGenerateContent"
			if si, ok := body["systemInstruction"].(map[string]any); ok {
				ps, _ := si["parts"].([]any)
				for _, p := range ps {
					obs.System += str(p.(map[string]any)["text"])
				}
			}
			cs, _ := body["contents"].([]any)
			for _, c := range cs {
				ps, _ := c.(map[string]any)["parts"].([]any)
				for _, p := range ps {
					pm := p.(map[string]any)
					if fr, ok := pm["functionResponse"].(map[string]any); ok {
						b, _ := json.Marshal(fr["response"])
						obs.ToolResult += string(b)
					}
					if _, ok := pm["inlineData"]; ok {
						obs.Images++
					}
				}
			}
		})
		time.Sleep(sc.Delay)
		if sc.Status > 0 {
			if sc.RetryAfter != "" {
				w.Header().Set("Retry-After", sc.RetryAfter)
			}
			code, msg, details := sc.Status, sc.ErrMessage, []any{}
			if sc.Status == 401 { // Gemini reports a bad API key as HTTP 400
				code, msg = 400, "API key not valid. Please pass a valid API key. "+sc.ErrMessage
				details = []any{map[string]any{"reason": "API_KEY_INVALID"}}
			}
			writeJSON(w, code, map[string]any{"error": map[string]any{"code": code, "message": msg, "status": gemStatus[code], "details": details}})
			return
		}
		usage := map[string]any{"promptTokenCount": sc.Prompt, "cachedContentTokenCount": sc.Cached, "candidatesTokenCount": sc.Completion, "totalTokenCount": sc.Prompt + sc.Completion}
		resp := func(parts []any, fin string, withUsage bool) map[string]any {
			cand := map[string]any{"content": map[string]any{"role": "model", "parts": parts}}
			if fin != "" {
				cand["finishReason"] = fin
			}
			m := map[string]any{"candidates": []any{cand}, "modelVersion": modelID, "responseId": "up1"}
			if withUsage && !sc.OmitUsage {
				m["usageMetadata"] = usage
			}
			return m
		}
		var callPart map[string]any
		if sc.ToolName != "" {
			var args any
			_ = json.Unmarshal([]byte(toolArgs(sc)), &args)
			callPart = map[string]any{"functionCall": map[string]any{"name": sc.ToolName, "args": args}}
		}
		if method == "streamGenerateContent" {
			w.Header().Set("Content-Type", "text/event-stream")
			for i, p := range pieces(sc) {
				if sc.StreamErrAfter > 0 && i == sc.StreamErrAfter {
					sse(w, "", map[string]any{"error": map[string]any{"code": 503, "message": "upstream says: boom", "status": "UNAVAILABLE"}})
					return
				}
				sse(w, "", resp([]any{map[string]any{"text": p}}, "", false))
				if sc.Hang {
					hang(r, obs)
					return
				}
			}
			if sc.Truncate {
				return
			}
			last := []any{map[string]any{"text": ""}}
			if callPart != nil {
				last = []any{callPart}
			}
			sse(w, "", resp(last, "STOP", true))
			return
		}
		parts := []any{}
		if sc.Text != "" {
			parts = append(parts, map[string]any{"text": sc.Text})
		}
		if callPart != nil {
			parts = append(parts, callPart)
		}
		writeJSON(w, 200, resp(parts, "STOP", true))
	})
}
