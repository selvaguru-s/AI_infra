package main

// Fake Anthropic Messages API (non-streaming). Same [[mock:...]] directives as the OpenAI side, plus
//   [[mock:529]]        -> 529 overloaded_error
//   [[mock:tool=NAME]]  -> reply with a tool_use block (stop_reason tool_use)
//   [[mock:info]]       -> append "[max_tokens=N temp=T]" so tests can see what the gateway sent
// It also reports cache_read_input_tokens=5 when any cache_control is present in the request, and
// echoes "[thinking]" / "[saw image]" / "(system: ...)" so tests can prove what reached Anthropic.

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"
)

func antError(w http.ResponseWriter, status int, typ, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("request-id", "req_mock_"+strconv.FormatInt(time.Now().UnixNano(), 36))
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]any{"type": "error", "error": map[string]any{"type": typ, "message": msg}})
}

func antBlocks(v any) []map[string]any {
	switch c := v.(type) {
	case string:
		return []map[string]any{{"type": "text", "text": c}}
	case []any:
		var out []map[string]any
		for _, b := range c {
			if m, ok := b.(map[string]any); ok {
				out = append(out, m)
			}
		}
		return out
	}
	return nil
}

func messagesHandler(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("x-api-key") == "" {
		antError(w, 401, "authentication_error", "x-api-key header is required")
		return
	}
	if r.Header.Get("anthropic-version") == "" {
		antError(w, 400, "invalid_request_error", "anthropic-version header is required")
		return
	}
	switch tok := r.Header.Get("x-api-key"); {
	case strings.Contains(tok, "RATELIMITED"):
		w.Header().Set("Retry-After", "2")
		antError(w, 429, "rate_limit_error", "mock: this key is rate limited")
		return
	case strings.Contains(tok, "REVOKED"):
		antError(w, 401, "authentication_error", "mock: this key was revoked")
		return
	}
	var req map[string]any
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req["model"] == nil || req["max_tokens"] == nil {
		antError(w, 400, "invalid_request_error", "model and max_tokens are required")
		return
	}
	raw, _ := json.Marshal(req)
	cacheSeen := strings.Contains(string(raw), `"cache_control"`)

	system := ""
	for _, b := range antBlocks(req["system"]) {
		system += fmt.Sprint(b["text"])
	}
	msgs, _ := req["messages"].([]any)
	var last map[string]any
	if len(msgs) > 0 {
		last, _ = msgs[len(msgs)-1].(map[string]any)
	}
	var text, toolResult string
	sawImage := false
	for _, b := range antBlocks(last["content"]) {
		switch b["type"] {
		case "text":
			text += fmt.Sprint(b["text"])
		case "image":
			sawImage = true
		case "tool_result":
			toolResult = fmt.Sprint(b["content"])
			if bs := antBlocks(b["content"]); bs != nil && len(bs) > 0 {
				toolResult = fmt.Sprint(bs[0]["text"])
			}
		}
	}
	for _, m := range msgs { // images anywhere in the conversation
		if mm, ok := m.(map[string]any); ok {
			for _, b := range antBlocks(mm["content"]) {
				if b["type"] == "image" {
					sawImage = true
				}
			}
		}
	}

	info, tool, whoami := false, "", false
	nWords, streamErr, drop := 0, -1, -1
	delay := 30 * time.Millisecond
	for _, m := range directive.FindAllStringSubmatch(text, -1) {
		d := m[1]
		switch {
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
		case d == "400":
			antError(w, 400, "invalid_request_error", "mock: the prompt was rejected")
			return
		case d == "401":
			antError(w, 401, "authentication_error", "mock: invalid x-api-key")
			return
		case d == "429":
			w.Header().Set("Retry-After", "7")
			antError(w, 429, "rate_limit_error", "mock: slow down")
			return
		case d == "500":
			antError(w, 500, "api_error", "mock: internal failure")
			return
		case d == "529":
			antError(w, 529, "overloaded_error", "Overloaded")
			return
		case d == "info":
			info = true
		case d == "whoami":
			whoami = true
		case strings.HasPrefix(d, "tool="):
			tool = strings.TrimPrefix(d, "tool=")
		case strings.HasPrefix(d, "slow="):
			if dur, err := time.ParseDuration(strings.TrimPrefix(d, "slow=")); err == nil {
				time.Sleep(dur)
			}
		}
	}
	clean := strings.TrimSpace(directive.ReplaceAllString(text, ""))

	content := []map[string]any{}
	stop := "end_turn"
	reply := "Mock reply to: " + clean
	if nWords > 0 {
		ws := make([]string, nWords)
		for i := range ws {
			ws[i] = "w" + strconv.Itoa(i+1)
		}
		reply = strings.Join(ws, " ")
	}
	switch {
	case toolResult != "":
		reply = "Mock saw tool result: " + toolResult
	case tool != "":
		content = append(content, map[string]any{"type": "tool_use", "id": "toolu_mock1", "name": tool, "input": map[string]any{"city": "Paris"}})
		stop, reply = "tool_use", ""
	}
	if reply != "" {
		if system != "" {
			reply += " (system: " + system + ")"
		}
		if req["thinking"] != nil {
			reply += " [thinking]"
		}
		if sawImage {
			reply += " [saw image]"
		}
		if info {
			reply += fmt.Sprintf(" [max_tokens=%v temp=%v]", req["max_tokens"], req["temperature"])
		}
		if whoami {
			reply += " [key=" + tail(r.Header.Get("x-api-key"), 8) + "]"
		}
		content = append([]map[string]any{{"type": "text", "text": reply}}, content...)
	}
	in := words(clean) + words(system) + 4
	cacheRead := 0
	if cacheSeen {
		cacheRead = 5
	}
	if stream, _ := req["stream"].(bool); stream {
		streamMessage(w, r, fmt.Sprint(req["model"]), reply, tool, in, cacheRead, delay, streamErr, drop)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("request-id", "req_mock_"+strconv.FormatInt(time.Now().UnixNano(), 36))
	json.NewEncoder(w).Encode(map[string]any{
		"id": "msg_mock_" + strconv.FormatInt(time.Now().UnixNano(), 36), "type": "message", "role": "assistant",
		"model": req["model"], "content": content, "stop_reason": stop, "stop_sequence": nil,
		"usage": map[string]any{"input_tokens": in, "output_tokens": words(reply) + 1, "cache_read_input_tokens": cacheRead, "cache_creation_input_tokens": 0},
	})
}

func streamMessage(w http.ResponseWriter, r *http.Request, model, reply, tool string, in, cacheRead int, delay time.Duration, streamErr, drop int) {
	started.Add(1)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("request-id", "req_mock_"+strconv.FormatInt(time.Now().UnixNano(), 36))
	fl := w.(http.Flusher)
	send := func(name string, v map[string]any) {
		v["type"] = name
		b, _ := json.Marshal(v)
		fmt.Fprintf(w, "event: %s\ndata: %s\n\n", name, b)
		fl.Flush()
	}
	send("message_start", map[string]any{"message": map[string]any{
		"id": "msg_mock_" + strconv.FormatInt(time.Now().UnixNano(), 36), "type": "message", "role": "assistant", "model": model,
		"content": []any{}, "stop_reason": nil, "stop_sequence": nil,
		"usage": map[string]any{"input_tokens": in, "output_tokens": 1, "cache_read_input_tokens": cacheRead, "cache_creation_input_tokens": 0}}})
	send("ping", map[string]any{})
	idx, outTokens := 0, 1
	if reply != "" {
		send("content_block_start", map[string]any{"index": idx, "content_block": map[string]any{"type": "text", "text": ""}})
		for i, tok := range strings.Fields(reply) {
			select {
			case <-r.Context().Done():
				cancelled.Add(1)
				log.Printf("anthropic stream cancelled by client after %d chunks", i)
				return
			case <-time.After(delay):
			}
			if i == drop {
				log.Printf("dropping connection after %d chunks", i)
				panic(http.ErrAbortHandler)
			}
			if i == streamErr {
				send("error", map[string]any{"error": map[string]any{"type": "overloaded_error", "message": "Overloaded"}})
				return
			}
			text := tok
			if i > 0 {
				text = " " + tok
			}
			send("content_block_delta", map[string]any{"index": idx, "delta": map[string]any{"type": "text_delta", "text": text}})
			outTokens++
		}
		send("content_block_stop", map[string]any{"index": idx})
		idx++
	}
	stop := "end_turn"
	if tool != "" {
		stop = "tool_use"
		send("content_block_start", map[string]any{"index": idx, "content_block": map[string]any{"type": "tool_use", "id": "toolu_mock1", "name": tool, "input": map[string]any{}}})
		for _, part := range []string{`{"city":`, `"Paris"}`} {
			time.Sleep(delay)
			send("content_block_delta", map[string]any{"index": idx, "delta": map[string]any{"type": "input_json_delta", "partial_json": part}})
		}
		send("content_block_stop", map[string]any{"index": idx})
		outTokens += 8
	}
	send("message_delta", map[string]any{"delta": map[string]any{"stop_reason": stop, "stop_sequence": nil}, "usage": map[string]any{"output_tokens": outTokens}})
	send("message_stop", map[string]any{})
	completed.Add(1)
}
