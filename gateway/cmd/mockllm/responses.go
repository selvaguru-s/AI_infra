package main

// Fake OpenAI Responses API (POST /v1/responses, /openai/v1/responses), embeddings and Anthropic count_tokens.
// Same [[mock:...]] directives; extras: [[mock:info]] appends "[store=<v>]" so tests can see what the gateway sent.

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"github.com/selva/ai-gateway/gateway/internal/mockembed"
	"log"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
)

func respObject(model, id, status string, output []any, usage map[string]any, store any) map[string]any {
	r := map[string]any{"id": id, "object": "response", "created_at": time.Now().Unix(), "status": status, "model": model, "output": output,
		"error": nil, "incomplete_details": nil, "instructions": nil, "metadata": map[string]any{}, "parallel_tool_calls": true,
		"tool_choice": "auto", "tools": []any{}, "temperature": 1.0, "top_p": 1.0, "store": store, "truncation": "disabled",
		"text": map[string]any{"format": map[string]any{"type": "text"}}}
	if usage != nil {
		r["usage"] = usage
	}
	return r
}

func responsesHandler(w http.ResponseWriter, r *http.Request) {
	azure := strings.HasPrefix(r.URL.Path, "/openai/")
	if (azure && r.Header.Get("api-key") == "") || (!azure && !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ")) {
		apiError(w, 401, "invalid_request_error", "invalid_api_key", "missing credentials")
		return
	}
	var req map[string]any
	if json.NewDecoder(r.Body).Decode(&req) != nil || req["model"] == nil || req["input"] == nil {
		apiError(w, 400, "invalid_request_error", "invalid_request", "model and input are required")
		return
	}
	model := fmt.Sprint(req["model"])
	system := ""
	if s, ok := req["instructions"].(string); ok {
		system = s
	}
	var text, toolResult string
	sawImage := false
	switch in := req["input"].(type) {
	case string:
		text = in
	case []any:
		for _, it := range in {
			m, _ := it.(map[string]any)
			switch {
			case m["type"] == "function_call_output":
				toolResult = fmt.Sprint(m["output"])
			case m["role"] == "user":
				switch c := m["content"].(type) {
				case string:
					text = c
				case []any:
					text = ""
					for _, p := range c {
						pm, _ := p.(map[string]any)
						if pm["type"] == "input_text" {
							text += fmt.Sprint(pm["text"])
						}
						if pm["type"] == "input_image" {
							sawImage = true
						}
					}
				}
			}
		}
	}
	nWords, streamErr, drop, tool, info := 0, -1, -1, "", false
	delay := 30 * time.Millisecond
	for _, m := range directive.FindAllStringSubmatch(text, -1) {
		d := m[1]
		switch {
		case d == "400":
			apiError(w, 400, "invalid_request_error", "invalid_prompt", "mock: the prompt was rejected")
			return
		case d == "429":
			w.Header().Set("Retry-After", "7")
			apiError(w, 429, "rate_limit_error", "rate_limit_exceeded", "mock: slow down")
			return
		case d == "500":
			apiError(w, 500, "server_error", "server_error", "mock: internal failure")
			return
		case d == "info":
			info = true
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
		if info {
			reply += fmt.Sprintf(" [store=%v]", req["store"])
		}
	}
	prompt := words(clean) + words(system) + 4
	usage := map[string]any{"input_tokens": prompt, "output_tokens": words(reply), "total_tokens": prompt + words(reply),
		"input_tokens_details": map[string]any{"cached_tokens": 0}, "output_tokens_details": map[string]any{"reasoning_tokens": 0}}
	id := "resp_mock" + strconv.FormatInt(time.Now().UnixNano(), 36)
	var callItem map[string]any
	if tool != "" {
		reply = ""
		callItem = map[string]any{"id": "fc_mock1", "type": "function_call", "status": "completed", "call_id": "call_mock1", "name": tool, "arguments": `{"city":"Paris"}`}
	}
	msgItem := func(t, status string) map[string]any {
		return map[string]any{"id": "msg_mock1", "type": "message", "status": status, "role": "assistant",
			"content": []any{map[string]any{"type": "output_text", "text": t, "annotations": []any{}}}}
	}
	output := []any{}
	if reply != "" {
		output = append(output, msgItem(reply, "completed"))
	}
	if callItem != nil {
		output = append(output, callItem)
	}

	if stream, _ := req["stream"].(bool); !stream {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("x-request-id", "mockreq_resp")
		json.NewEncoder(w).Encode(respObject(model, id, "completed", output, usage, req["store"]))
		return
	}

	started.Add(1)
	w.Header().Set("Content-Type", "text/event-stream")
	fl := w.(http.Flusher)
	seq := 0
	send := func(name string, v map[string]any) {
		v["type"], v["sequence_number"] = name, seq
		seq++
		b, _ := json.Marshal(v)
		fmt.Fprintf(w, "event: %s\ndata: %s\n\n", name, b)
		fl.Flush()
	}
	inProg := respObject(model, id, "in_progress", []any{}, nil, req["store"])
	send("response.created", map[string]any{"response": inProg})
	send("response.in_progress", map[string]any{"response": inProg})
	idx := 0
	if reply != "" {
		send("response.output_item.added", map[string]any{"output_index": idx, "item": map[string]any{"id": "msg_mock1", "type": "message", "status": "in_progress", "role": "assistant", "content": []any{}}})
		send("response.content_part.added", map[string]any{"item_id": "msg_mock1", "output_index": idx, "content_index": 0, "part": map[string]any{"type": "output_text", "text": "", "annotations": []any{}}})
		for i, tok := range strings.Fields(reply) {
			select {
			case <-r.Context().Done():
				cancelled.Add(1)
				log.Printf("responses stream cancelled by client after %d chunks", i)
				return
			case <-time.After(delay):
			}
			if i == drop {
				panic(http.ErrAbortHandler)
			}
			if i == streamErr {
				send("error", map[string]any{"code": "server_error", "message": "mock: stream failure", "param": nil})
				return
			}
			t := tok
			if i > 0 {
				t = " " + tok
			}
			send("response.output_text.delta", map[string]any{"item_id": "msg_mock1", "output_index": idx, "content_index": 0, "delta": t, "logprobs": []any{}})
		}
		send("response.output_text.done", map[string]any{"item_id": "msg_mock1", "output_index": idx, "content_index": 0, "text": reply, "logprobs": []any{}})
		send("response.content_part.done", map[string]any{"item_id": "msg_mock1", "output_index": idx, "content_index": 0, "part": map[string]any{"type": "output_text", "text": reply, "annotations": []any{}}})
		send("response.output_item.done", map[string]any{"output_index": idx, "item": msgItem(reply, "completed")})
		idx++
	}
	if callItem != nil {
		send("response.output_item.added", map[string]any{"output_index": idx, "item": map[string]any{"id": "fc_mock1", "type": "function_call", "status": "in_progress", "call_id": "call_mock1", "name": tool, "arguments": ""}})
		for _, part := range []string{`{"city":`, `"Paris"}`} {
			time.Sleep(delay)
			send("response.function_call_arguments.delta", map[string]any{"item_id": "fc_mock1", "output_index": idx, "delta": part})
		}
		send("response.function_call_arguments.done", map[string]any{"item_id": "fc_mock1", "output_index": idx, "arguments": `{"city":"Paris"}`})
		send("response.output_item.done", map[string]any{"output_index": idx, "item": callItem})
	}
	send("response.completed", map[string]any{"response": respObject(model, id, "completed", output, usage, req["store"])})
	completed.Add(1)
}

func embeddingsHandler(w http.ResponseWriter, r *http.Request) {
	embedRequests.Add(1) // background embeddings (the use-case classifier) are not chat traffic: tests that count chat calls subtract them
	azure := strings.HasPrefix(r.URL.Path, "/openai/")
	if (azure && r.Header.Get("api-key") == "") || (!azure && !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ")) {
		apiError(w, 401, "invalid_request_error", "invalid_api_key", "missing credentials")
		return
	}
	var req struct {
		Model          string `json:"model"`
		Input          any    `json:"input"`
		Dimensions     int    `json:"dimensions"`
		EncodingFormat string `json:"encoding_format"`
	}
	if json.NewDecoder(r.Body).Decode(&req) != nil || req.Input == nil {
		apiError(w, 400, "invalid_request_error", "invalid_request", "input is required")
		return
	}
	var inputs []string
	switch in := req.Input.(type) {
	case string:
		inputs = []string{in}
	case []any:
		for _, v := range in {
			inputs = append(inputs, fmt.Sprint(v))
		}
	}
	dim := req.Dimensions
	if dim == 0 {
		dim = mockembed.DefaultDimensions
	}
	data, tokens := []any{}, 0
	for i, s := range inputs {
		tokens += words(s)
		vec := mockembed.Vector(s, dim) // hashed bag of words: similar wording -> similar vectors (module 3.1b)
		var emb any = vec
		if req.EncodingFormat == "base64" {
			buf := make([]byte, 4*dim)
			for k, f := range vec {
				binary.LittleEndian.PutUint32(buf[4*k:], math.Float32bits(f))
			}
			emb = base64.StdEncoding.EncodeToString(buf)
		}
		data = append(data, map[string]any{"object": "embedding", "index": i, "embedding": emb})
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"object": "list", "data": data, "model": req.Model, "usage": map[string]any{"prompt_tokens": tokens, "total_tokens": tokens}})
}

func countTokensHandler(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("x-api-key") == "" {
		antError(w, 401, "authentication_error", "x-api-key header is required")
		return
	}
	var req map[string]any
	if json.NewDecoder(r.Body).Decode(&req) != nil || req["messages"] == nil {
		antError(w, 400, "invalid_request_error", "messages is required")
		return
	}
	if _, bad := req["max_tokens"]; bad {
		antError(w, 400, "invalid_request_error", "max_tokens: Extra inputs are not permitted") // like the real API
		return
	}
	raw, _ := json.Marshal(req["messages"])
	n := words(string(raw)) + 7
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]int{"input_tokens": n})
}
