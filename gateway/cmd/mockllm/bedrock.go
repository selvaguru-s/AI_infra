package main

// Fake Amazon Bedrock runtime (Converse API, bearer-token auth): POST /model/<modelId>/converse.
// Same [[mock:...]] directives as the other mocks (400/401/429/500/503, tool=NAME, words, delay, cached).
// 401 mimics Bedrock: HTTP 403 AccessDeniedException. /converse-stream answers with real AWS event-stream frames
// (streamerr=N sends an exception frame after N words, drop=N cuts the connection).

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	bedrockfmt "github.com/selva/ai-gateway/gateway/internal/bedrock"
)

func bedrockError(w http.ResponseWriter, code int, errType, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("x-amzn-ErrorType", errType+":http://internal.amazon.com/coral/com.amazon.bedrock/")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(map[string]any{"message": msg})
}

func bedrockHandler(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/model/") // percent-decoded: "us.anthropic.claude-x-v1%3A0" arrives as "...-v1:0"
	i := strings.LastIndex(rest, "/")
	if i < 0 {
		http.NotFound(w, r)
		return
	}
	model, method := rest[:i], rest[i+1:]
	if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
		bedrockError(w, 403, "AccessDeniedException", "missing bearer token")
		return
	}
	if method != "converse" && method != "converse-stream" {
		http.NotFound(w, r)
		return
	}
	var req map[string]any
	if json.NewDecoder(r.Body).Decode(&req) != nil || req["messages"] == nil {
		bedrockError(w, 400, "ValidationException", "messages is required")
		return
	}
	system := ""
	for _, s := range asSlice(req["system"]) {
		system += fmt.Sprint(s.(map[string]any)["text"])
	}
	var text, toolResult string
	sawImage := false
	msgs := asSlice(req["messages"])
	for i, m := range msgs {
		for _, cc := range asSlice(m.(map[string]any)["content"]) {
			c := cc.(map[string]any)
			if _, ok := c["image"]; ok {
				sawImage = true
			}
			if i == len(msgs)-1 {
				if t, ok := c["text"].(string); ok {
					text += t
				}
				if tr, ok := c["toolResult"].(map[string]any); ok {
					for _, x := range asSlice(tr["content"]) {
						xm := x.(map[string]any)
						if t, ok := xm["text"].(string); ok {
							toolResult += t
						} else if j, ok := xm["json"]; ok {
							b, _ := json.Marshal(j)
							toolResult += string(b)
						}
					}
				}
			}
		}
	}
	nWords, cached, tool, streamErr, drop := 0, 0, "", -1, -1
	delay := 30 * time.Millisecond
	for _, m := range directive.FindAllStringSubmatch(text, -1) {
		d := m[1]
		switch {
		case d == "400":
			bedrockError(w, 400, "ValidationException", "mock: the prompt was rejected")
			return
		case d == "401":
			bedrockError(w, 403, "AccessDeniedException", "mock: the bearer token is invalid")
			return
		case d == "429":
			w.Header().Set("Retry-After", "7")
			bedrockError(w, 429, "ThrottlingException", "mock: too many requests")
			return
		case d == "500":
			bedrockError(w, 500, "InternalServerException", "mock: internal failure")
			return
		case d == "503":
			bedrockError(w, 503, "ServiceUnavailableException", "mock: overloaded")
			return
		case strings.HasPrefix(d, "words="):
			nWords, _ = strconv.Atoi(strings.TrimPrefix(d, "words="))
		case strings.HasPrefix(d, "delay="):
			if dur, err := time.ParseDuration(strings.TrimPrefix(d, "delay=")); err == nil {
				delay = dur
			}
		case strings.HasPrefix(d, "cached="):
			cached, _ = strconv.Atoi(strings.TrimPrefix(d, "cached="))
		case strings.HasPrefix(d, "streamerr="):
			streamErr, _ = strconv.Atoi(strings.TrimPrefix(d, "streamerr="))
		case strings.HasPrefix(d, "drop="):
			drop, _ = strconv.Atoi(strings.TrimPrefix(d, "drop="))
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
	if method == "converse-stream" {
		started.Add(1)
		w.Header().Set("Content-Type", "application/vnd.amazon.eventstream")
		w.Header().Set("x-amzn-RequestId", "mock-"+strconv.FormatInt(time.Now().UnixNano(), 36))
		fl := w.(http.Flusher)
		send := func(frame []byte) { w.Write(frame); fl.Flush() }
		ev := func(typ string, v any) { b, _ := json.Marshal(v); send(bedrockfmt.EventFrame(typ, b)) }
		ev("messageStart", map[string]any{"role": "assistant"})
		if tool == "" {
			for i, tok := range strings.Fields(reply) {
				select {
				case <-r.Context().Done():
					cancelled.Add(1)
					log.Printf("bedrock stream cancelled by client after %d chunks", i)
					return
				case <-time.After(delay):
				}
				if i == drop {
					panic(http.ErrAbortHandler)
				}
				if i == streamErr {
					b, _ := json.Marshal(map[string]any{"message": "mock: overloaded"})
					send(bedrockfmt.ExceptionFrame("serviceUnavailableException", b))
					return
				}
				t := tok
				if i > 0 {
					t = " " + tok
				}
				ev("contentBlockDelta", map[string]any{"contentBlockIndex": 0, "delta": map[string]any{"text": t}})
			}
			ev("contentBlockStop", map[string]any{"contentBlockIndex": 0})
		} else {
			ev("contentBlockStart", map[string]any{"contentBlockIndex": 0, "start": map[string]any{"toolUse": map[string]any{"toolUseId": "tooluse_mock", "name": tool}}})
			for _, part := range []string{`{"city":`, `"Paris"}`} {
				ev("contentBlockDelta", map[string]any{"contentBlockIndex": 0, "delta": map[string]any{"toolUse": map[string]any{"input": part}}})
			}
			ev("contentBlockStop", map[string]any{"contentBlockIndex": 0})
		}
		stopReason := "end_turn"
		if tool != "" {
			stopReason = "tool_use"
		}
		ev("messageStop", map[string]any{"stopReason": stopReason})
		out := words(reply) + 1
		ev("metadata", map[string]any{"usage": map[string]any{"inputTokens": max(prompt-cached, 0), "outputTokens": out, "totalTokens": prompt + out, "cacheReadInputTokens": cached, "cacheWriteInputTokens": 0},
			"metrics": map[string]any{"latencyMs": 30}})
		completed.Add(1)
		return
	}
	time.Sleep(delay)
	content, stop := []any{}, "end_turn"
	if tool != "" {
		content = append(content, map[string]any{"toolUse": map[string]any{"toolUseId": "tooluse_mock", "name": tool, "input": map[string]any{"city": "Paris"}}})
		stop, reply = "tool_use", ""
	}
	if reply != "" {
		content = append([]any{map[string]any{"text": reply}}, content...)
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("x-amzn-RequestId", "mock-"+strconv.FormatInt(time.Now().UnixNano(), 36))
	json.NewEncoder(w).Encode(map[string]any{
		"output":     map[string]any{"message": map[string]any{"role": "assistant", "content": content}},
		"stopReason": stop, "metrics": map[string]any{"latencyMs": 30},
		// Converse's inputTokens EXCLUDES cache reads
		"usage": map[string]any{"inputTokens": max(prompt-cached, 0), "outputTokens": words(reply) + 1, "totalTokens": prompt + words(reply) + 1, "cacheReadInputTokens": cached, "cacheWriteInputTokens": 0},
	})
	_ = model
}

func asSlice(v any) []any { s, _ := v.([]any); return s }

// bedrockModelsHandler is the control-plane key check (GET /foundation-models) the gateway uses to validate a Bedrock key.
// A key containing BADKEY is rejected like Bedrock does (403); RATELIMITED answers 429.
func bedrockModelsHandler(w http.ResponseWriter, r *http.Request) {
	tok := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	switch {
	case tok == "" || tok == r.Header.Get("Authorization") || strings.Contains(tok, "BADKEY") || strings.Contains(tok, "REVOKED"):
		bedrockError(w, 403, "AccessDeniedException", "The security token included in the request is invalid.")
	case strings.Contains(tok, "RATELIMITED"):
		w.Header().Set("Retry-After", "2")
		bedrockError(w, 429, "ThrottlingException", "mock: this key is rate limited")
	default:
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"modelSummaries": []any{}})
	}
}
