package main

// Fake Gemini API: POST /v1beta/models/<model>:generateContent and :streamGenerateContent?alt=sse.
// Same [[mock:...]] directives as the other mocks (400/401/429/500/503, tool=NAME, words, delay,
// streamerr, drop, cached). 401 mimics real Gemini: HTTP 400 with API_KEY_INVALID.

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"
)

func gemError(w http.ResponseWriter, code int, status, msg string, details ...any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	if details == nil {
		details = []any{}
	}
	json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": code, "message": msg, "status": status, "details": details}})
}

func geminiHandler(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/v1beta/models/")
	model, method, _ := strings.Cut(rest, ":")
	if r.Header.Get("x-goog-api-key") == "" {
		gemError(w, 403, "PERMISSION_DENIED", "missing API key")
		return
	}
	var req map[string]any
	if json.NewDecoder(r.Body).Decode(&req) != nil || req["contents"] == nil {
		gemError(w, 400, "INVALID_ARGUMENT", "contents is required")
		return
	}
	system := ""
	if si, ok := req["systemInstruction"].(map[string]any); ok {
		for _, p := range si["parts"].([]any) {
			system += fmt.Sprint(p.(map[string]any)["text"])
		}
	}
	var text, toolResult string
	sawImage := false
	contents, _ := req["contents"].([]any)
	for i, c := range contents {
		parts, _ := c.(map[string]any)["parts"].([]any)
		for _, pp := range parts {
			p := pp.(map[string]any)
			if _, ok := p["inlineData"]; ok {
				sawImage = true
			}
			if i == len(contents)-1 {
				if t, ok := p["text"].(string); ok {
					text += t
				}
				if fr, ok := p["functionResponse"].(map[string]any); ok {
					b, _ := json.Marshal(fr["response"])
					toolResult = string(b)
					if resp, ok := fr["response"].(map[string]any); ok && resp["result"] != nil {
						toolResult = fmt.Sprint(resp["result"])
					}
				}
			}
		}
	}
	nWords, streamErr, drop, cached, tool := 0, -1, -1, 0, ""
	delay := 30 * time.Millisecond
	for _, m := range directive.FindAllStringSubmatch(text, -1) {
		d := m[1]
		switch {
		case d == "400":
			gemError(w, 400, "INVALID_ARGUMENT", "mock: the prompt was rejected")
			return
		case d == "401":
			gemError(w, 400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key.", map[string]any{"reason": "API_KEY_INVALID"})
			return
		case d == "429":
			w.Header().Set("Retry-After", "7")
			gemError(w, 429, "RESOURCE_EXHAUSTED", "mock: quota exceeded")
			return
		case d == "500":
			gemError(w, 500, "INTERNAL", "mock: internal failure")
			return
		case d == "503":
			gemError(w, 503, "UNAVAILABLE", "mock: overloaded")
			return
		case strings.HasPrefix(d, "words="):
			nWords, _ = strconv.Atoi(strings.TrimPrefix(d, "words="))
		case strings.HasPrefix(d, "delay="):
			if dur, err := time.ParseDuration(strings.TrimPrefix(d, "delay=")); err == nil {
				delay = dur
			}
		case strings.HasPrefix(d, "streamerr="):
			streamErr, _ = strconv.Atoi(strings.TrimPrefix(d, "streamerr="))
		case strings.HasPrefix(d, "drop="):
			drop, _ = strconv.Atoi(strings.TrimPrefix(d, "drop="))
		case strings.HasPrefix(d, "cached="):
			cached, _ = strconv.Atoi(strings.TrimPrefix(d, "cached="))
		case strings.HasPrefix(d, "tool="):
			tool = strings.TrimPrefix(d, "tool=")
		}
	}
	clean := strings.TrimSpace(directive.ReplaceAllString(text, ""))
	reply := "Mock reply to: " + clean
	if toolResult != "" {
		reply = "Mock saw tool result: " + toolResult
	}
	if nWords > 0 {
		ws := make([]string, nWords)
		for i := range ws {
			ws[i] = "w" + strconv.Itoa(i+1)
		}
		reply = strings.Join(ws, " ")
	} else {
		if system != "" {
			reply += " (system: " + system + ")"
		}
		if sawImage {
			reply += " [saw image]"
		}
	}
	prompt := words(clean) + words(system) + 4
	usage := map[string]any{"promptTokenCount": prompt, "cachedContentTokenCount": cached, "candidatesTokenCount": words(reply),
		"totalTokenCount": prompt + words(reply)}
	var call map[string]any
	if tool != "" {
		call = map[string]any{"functionCall": map[string]any{"name": tool, "args": map[string]any{"city": "Paris"}}}
		reply = ""
	}
	response := func(parts []any, fin string, withUsage bool) map[string]any {
		cand := map[string]any{"content": map[string]any{"role": "model", "parts": parts}, "index": 0}
		if fin != "" {
			cand["finishReason"] = fin
		}
		m := map[string]any{"candidates": []any{cand}, "modelVersion": model, "responseId": "mock" + strconv.FormatInt(time.Now().UnixNano(), 36)}
		if withUsage {
			m["usageMetadata"] = usage
		}
		return m
	}

	if method == "streamGenerateContent" {
		started.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fl := w.(http.Flusher)
		send := func(v any) {
			b, _ := json.Marshal(v)
			fmt.Fprintf(w, "data: %s\r\n\r\n", b) // real Gemini uses CRLF framing
			fl.Flush()
		}
		for i, tok := range strings.Fields(reply) {
			select {
			case <-r.Context().Done():
				cancelled.Add(1)
				log.Printf("gemini stream cancelled by client after %d chunks", i)
				return
			case <-time.After(delay):
			}
			if i == drop {
				panic(http.ErrAbortHandler)
			}
			if i == streamErr {
				send(map[string]any{"error": map[string]any{"code": 503, "message": "mock: overloaded", "status": "UNAVAILABLE"}})
				return
			}
			t := tok
			if i > 0 {
				t = " " + tok
			}
			send(response([]any{map[string]any{"text": t}}, "", false))
		}
		last := []any{map[string]any{"text": ""}}
		if call != nil {
			last = []any{call}
		}
		send(response(last, "STOP", true))
		completed.Add(1)
		return
	}
	parts := []any{}
	if reply != "" {
		parts = append(parts, map[string]any{"text": reply})
	}
	if call != nil {
		parts = append(parts, call)
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(response(parts, "STOP", true))
}
