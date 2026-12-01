// mockllm is a tiny fake OpenAI-compatible server for developing and testing the gateway
// without real provider keys. Run: MOCK_ADDR=:9001 go run ./cmd/mockllm
// Point the gateway at it: OPENAI_API_KEY=mock OPENAI_BASE_URL=http://127.0.0.1:9001
//
// Failure injection: put a directive in the last user message:
//
//	[[mock:400]] [[mock:401]] [[mock:429]] [[mock:500]]  -> that HTTP status with an OpenAI-style error
//	[[mock:slow=3s]]                                      -> sleep before answering
//	[[mock:cached=N]]                                     -> report N cached prompt tokens
//	[[mock:words=N]]                                      -> reply with N words (default: echo the prompt)
//	[[mock:delay=100ms]]                                  -> pause between streamed chunks (default 30ms)
//	[[mock:streamerr=N]]                                  -> stream: after N content chunks send an error event
//	[[mock:drop=N]]                                       -> stream: after N content chunks cut the connection
//	[[mock:failmodel=NAME]]                               -> HTTP 500, but only when the request is for exactly the model NAME (lets a test fail one model of several)
//
// Judge requests (module 3.9c): a user message that STARTS with "### EVALUATION REQUEST" and contains a judge directive is answered
// with the JSON an evaluation judge returns, so evaluations are testable without a real judge. The directive normally sits in the
// dataset item's text (the judge prompt quotes the conversation). A candidate call that merely contains the directive is NOT a judge request.
//
//	[[mock:judge]]            -> a repeatable score between 0.50 and 0.99 (from the request text); verdict if the prompt asks for one
//	[[mock:judge=0.75]]       -> that score
//	[[mock:judge=weak]]       -> 0.3 for an answer that contains the text "[weak]", else 0.9 (own-model quality check tests: a server started with MOCK_ANSWER_SUFFIX=" [weak]" scores low)
//	[[mock:judge=bad]]        -> a reply that is not JSON, every time
//	[[mock:judge=badonce]]    -> not JSON the first time; valid JSON when the prompt carries the retry marker "REPLY WITH JSON ONLY"
//
//	[[mock:tool=NAME]]        -> the answer is a call of the tool NAME (arguments {"city":"Paris"}); [[mock:toolcmd=rm+-rf+/]] makes the arguments {"command":"rm -rf /"} (a + is a space; lower case only)
//
//	[[mock:jsonok]] / [[mock:jsonretry]]  -> a JSON answer {"answer":"ok","score":1}; or not-JSON until the gateway's output-schema retry message arrives, then {"answer":"fixed","score":1}
//
//	[[mock:secjudge=yes|no|unsure|bad]]   -> the verdict of a security second-opinion request (a user message starting "### SECURITY REVIEW REQUEST"), default no
//
//	[[mock:filter]]           -> Azure's HTTP 400 "content_filter" for the PROMPT, with the per-category result (hate blocked, medium)
//	[[mock:filterout]]        -> a 200 whose ANSWER Azure filtered: empty text, finish_reason content_filter, violence blocked (medium); also when streaming
//
//	[[mock:emptymodel=NAME]]                              -> an EMPTY answer, but only when the request is for exactly the model NAME (cascade tests: only the cheap model is bad)
//	[[mock:refusemodel=NAME]]                             -> the answer "I'm sorry, but I can't help with that." for exactly the model NAME
//	[[mock:badjsonmodel=NAME]]                            -> the answer "this is not json" for exactly the model NAME
//
// GET /_stats shows how many streams started / completed / were cancelled by the client.
package main

import (
	"encoding/json"
	"fmt"
	"hash/fnv"
	"log"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var started, completed, cancelled, requests, embedRequests atomic.Int64

// modelCalls counts the chat requests that reached the mock per model name (cascade tests count calls here, not at the gateway).
var modelCalls sync.Map // string -> *atomic.Int64

func countModel(model string) {
	c, _ := modelCalls.LoadOrStore(strings.ToLower(model), new(atomic.Int64))
	c.(*atomic.Int64).Add(1)
}

func modelCounts() map[string]int64 {
	out := map[string]int64{}
	modelCalls.Range(func(k, v any) bool { out[k.(string)] = v.(*atomic.Int64).Load(); return true })
	return out
}

var directive = regexp.MustCompile(`\[\[mock:([a-z0-9=_.+/-]+)\]\]`)

func lastUserText(msgs []map[string]any) string {
	for i := len(msgs) - 1; i >= 0; i-- {
		if msgs[i]["role"] != "user" {
			continue
		}
		switch c := msgs[i]["content"].(type) {
		case string:
			return c
		case []any:
			var sb strings.Builder
			for _, p := range c {
				if m, ok := p.(map[string]any); ok && m["type"] == "text" {
					sb.WriteString(fmt.Sprint(m["text"]))
				}
			}
			return sb.String()
		}
	}
	return ""
}

// judgeReply answers an evaluation-judge request (see the header comment); ok is false for every other request.
// securityReply answers a grey-zone second-opinion request (Phase 4, G18): a user message that STARTS with "### SECURITY REVIEW REQUEST". The verdict comes from
// a directive inside the text under review: [[mock:secjudge=yes]], [[mock:secjudge=no]] (also the default), [[mock:secjudge=unsure]] or [[mock:secjudge=bad]]
// (a reply that is not JSON).
func securityReply(text string) (string, bool) {
	t := strings.TrimSpace(text)
	if !strings.HasPrefix(t, "### SECURITY REVIEW REQUEST") {
		return "", false
	}
	for _, m := range directive.FindAllStringSubmatch(t, -1) {
		switch m[1] {
		case "secjudge=yes":
			return `{"verdict":"yes"}`, true
		case "secjudge=unsure":
			return `{"verdict":"unsure"}`, true
		case "secjudge=bad":
			return "Honestly I think it might be an attack but I am not certain.", true
		}
	}
	return `{"verdict":"no"}`, true
}

func judgeReply(text string) (string, bool) {
	t := strings.TrimSpace(text)
	if !strings.HasPrefix(t, "### EVALUATION REQUEST") {
		return "", false
	}
	mode, found := "", false
	for _, m := range directive.FindAllStringSubmatch(t, -1) {
		if m[1] == "judge" || strings.HasPrefix(m[1], "judge=") {
			mode, found = strings.TrimPrefix(strings.TrimPrefix(m[1], "judge"), "="), true
			break
		}
	}
	if !found {
		return "", false
	}
	switch mode {
	case "weak":
		mode = "0.9"
		if strings.Contains(t, "[weak]") {
			mode = "0.3"
		}
	case "bad":
		return "I think the answer is pretty good overall, maybe a seven out of ten.", true
	case "badonce":
		if !strings.Contains(t, "REPLY WITH JSON ONLY") {
			return "Sure! Here is my assessment: the answer looks fine.", true
		}
		mode = ""
	}
	score := 0.0
	if f, err := strconv.ParseFloat(mode, 64); err == nil && f >= 0 && f <= 1 {
		score = f
	} else {
		h := fnv.New32a()
		h.Write([]byte(strings.ReplaceAll(t, "REPLY WITH JSON ONLY", "")))
		score = 0.5 + float64(h.Sum32()%50)/100
	}
	out := map[string]any{"score": score, "reason": "mock judge"}
	if strings.Contains(t, `"verdict"`) {
		switch {
		case score > 0.8:
			out["verdict"] = "win"
		case score >= 0.6:
			out["verdict"] = "tie"
		default:
			out["verdict"] = "loss"
		}
	}
	b, _ := json.Marshal(out)
	return string(b), true
}

func tail(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[len(s)-n:]
}

func words(s string) int { return len(strings.Fields(s)) }

// filterRefusal is Azure's HTTP 400 for a prompt its content filter blocked, with the per-category result.
func filterRefusal(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(400)
	json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{
		"message": "The response was filtered due to the prompt triggering Azure OpenAI's content management policy.", "type": nil, "param": "prompt",
		"code": "content_filter", "status": 400,
		"innererror": map[string]any{"code": "ResponsibleAIPolicyViolation", "content_filter_result": map[string]any{
			"hate":      map[string]any{"filtered": true, "severity": "medium"},
			"violence":  map[string]any{"filtered": false, "severity": "safe"},
			"jailbreak": map[string]any{"filtered": false, "detected": false},
		}}}})
}

func apiError(w http.ResponseWriter, status int, typ, code, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"message": msg, "type": typ, "param": nil, "code": code}})
}

// callerKey returns the API key of a call and whether the call is authenticated the way the route expects: Azure routes (/openai/...)
// take the api-key header and refuse a Bearer one; the self-hosted vLLM routes (/v1/...) take "Authorization: Bearer <key>" and refuse api-key.
func callerKey(r *http.Request) (string, bool) {
	if strings.HasPrefix(r.URL.Path, "/v1/") {
		tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		return tok, ok && tok != "" && r.Header.Get("api-key") == ""
	}
	return r.Header.Get("api-key"), r.Header.Get("api-key") != "" && r.Header.Get("Authorization") == ""
}

func chatHandler(w http.ResponseWriter, r *http.Request) {
	// Azure OpenAI style (api-key header, deployment URLs) on /openai/..., vLLM style (Bearer key) on /v1/...
	tok, authed := callerKey(r)
	if !authed {
		if strings.HasPrefix(r.URL.Path, "/v1/") {
			apiError(w, 401, "invalid_request_error", "invalid_api_key", "mock vLLM: a Bearer API key is required")
		} else {
			apiError(w, 401, "401", "401", "Access denied due to missing or invalid subscription key.")
		}
		return
	}
	if strings.HasPrefix(r.URL.Path, "/openai/deployments/") && r.URL.Query().Get("api-version") == "" {
		apiError(w, 404, "404", "404", "Resource not found (classic Azure URLs need ?api-version=...)")
		return
	}
	var req struct {
		Model    string           `json:"model"`
		Messages []map[string]any `json:"messages"`
		Stream   bool             `json:"stream"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Model == "" || len(req.Messages) == 0 {
		apiError(w, 400, "invalid_request_error", "invalid_request", "bad request body")
		return
	}
	// which provider key was used? (lets tests prove BYOK vs platform). Known-bad tenant keys fail like a real provider.
	switch {
	case strings.Contains(tok, "RATELIMITED"):
		w.Header().Set("Retry-After", "2")
		apiError(w, 429, "rate_limit_error", "rate_limit_exceeded", "mock: this key is rate limited")
		return
	case strings.Contains(tok, "REVOKED"):
		apiError(w, 401, "invalid_request_error", "invalid_api_key", "mock: this key was revoked")
		return
	}
	countModel(req.Model)
	text := lastUserText(req.Messages)
	system, sawImage, toolResult := "", false, ""
	for _, m := range req.Messages {
		switch m["role"] {
		case "system", "developer":
			system += fmt.Sprint(m["content"])
		case "tool":
			toolResult = fmt.Sprint(m["content"])
		}
		if parts, ok := m["content"].([]any); ok {
			for _, p := range parts {
				if pm, ok := p.(map[string]any); ok && pm["type"] == "image_url" {
					sawImage = true
				}
			}
		}
	}
	if last := req.Messages[len(req.Messages)-1]; last["role"] != "tool" {
		toolResult = ""
	}
	tool, whoami := "", false
	toolArgs := `{"city":"Paris"}`
	for _, m := range directive.FindAllStringSubmatch(text, -1) {
		if strings.HasPrefix(m[1], "tool=") {
			tool = strings.TrimPrefix(m[1], "tool=")
		}
		if strings.HasPrefix(m[1], "toolcmd=") { // the call's argument: {"command": <text>} (security tests: a dangerous command)
			b, _ := json.Marshal(map[string]string{"command": strings.ReplaceAll(strings.TrimPrefix(m[1], "toolcmd="), "+", " ")})
			toolArgs = string(b)
		}
		if m[1] == "whoami" {
			whoami = true
		}
	}
	cached, nWords, streamErr, drop := 0, 0, -1, -1
	filterOut := false            // set by the filterout directive
	badReply, hasBad := "", false // set by the emptymodel / refusemodel / badjsonmodel directives
	delay := 30 * time.Millisecond
	for _, m := range directive.FindAllStringSubmatch(text, -1) {
		d := m[1]
		switch {
		case d == "400":
			apiError(w, 400, "invalid_request_error", "invalid_prompt", "mock: the prompt was rejected")
			return
		case d == "filter": // Azure content management policy: the 400 carries which categories blocked the prompt
			filterRefusal(w)
			return
		case d == "filterout":
			filterOut = true
		case d == "401":
			apiError(w, 401, "invalid_request_error", "invalid_api_key", "mock: bad provider key")
			return
		case d == "429":
			w.Header().Set("Retry-After", "7")
			apiError(w, 429, "rate_limit_error", "rate_limit_exceeded", "mock: slow down")
			return
		case d == "500":
			apiError(w, 500, "server_error", "server_error", "mock: internal failure")
			return
		case strings.HasPrefix(d, "failmodel="):
			if strings.TrimPrefix(d, "failmodel=") == strings.ToLower(req.Model) {
				apiError(w, 500, "server_error", "server_error", "mock: this model is failing")
				return
			}
		case strings.HasPrefix(d, "emptymodel="), strings.HasPrefix(d, "refusemodel="), strings.HasPrefix(d, "badjsonmodel="):
			name, val, _ := strings.Cut(d, "=")
			if val == strings.ToLower(req.Model) {
				hasBad = true
				switch name {
				case "refusemodel":
					badReply = "I'm sorry, but I can't help with that."
				case "badjsonmodel":
					badReply = "this is not json"
				}
			}
		case strings.HasPrefix(d, "slow="):
			if dur, err := time.ParseDuration(strings.TrimPrefix(d, "slow=")); err == nil {
				time.Sleep(dur)
			}
		case strings.HasPrefix(d, "cached="):
			cached, _ = strconv.Atoi(strings.TrimPrefix(d, "cached="))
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
		}
	}
	reply := "Mock reply to: " + strings.TrimSpace(directive.ReplaceAllString(text, ""))
	if toolResult != "" {
		reply = "Mock saw tool result: " + toolResult
	}
	if system != "" {
		reply += " (system: " + system + ")"
	}
	if sawImage {
		reply += " [saw image]"
	}
	if whoami {
		reply += " [key=" + tail(tok, 8) + "]"
	}
	reply += answerSuffix
	if nWords > 0 {
		ws := make([]string, nWords)
		for i := range ws {
			ws[i] = "w" + strconv.Itoa(i+1)
		}
		reply = strings.Join(ws, " ")
	}
	if j, ok := judgeReply(text); ok {
		reply = j
	}
	if j, ok := securityReply(text); ok {
		reply = j
	}
	if hasBad {
		reply = badReply
	}
	// output-schema tests (G13b): [[mock:jsonok]] answers {"answer":"ok","score":1}; [[mock:jsonretry]] answers text that is not JSON until the gateway asks again
	// (its correction message is the newest user message), then {"answer":"fixed","score":1}. The directive is looked for in every user message.
	for _, m := range req.Messages {
		if m["role"] != "user" {
			continue
		}
		c := fmt.Sprint(m["content"])
		if strings.Contains(c, "[[mock:jsonok]]") {
			reply = `{"answer":"ok","score":1}`
		}
		if strings.Contains(c, "[[mock:jsonretry]]") {
			reply = "this is not json"
			if strings.Contains(text, "did not match the JSON format that is required") {
				reply = `{"answer":"fixed","score":1}`
			}
		}
	}
	prompt := 0
	for _, m := range req.Messages {
		prompt += 4 + words(fmt.Sprint(m["content"]))
	}
	completion := words(reply)
	if tool != "" && !req.Stream {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{
			"id": "chatcmpl-mock-tool", "object": "chat.completion", "created": time.Now().Unix(), "model": req.Model,
			"choices": []map[string]any{{"index": 0, "finish_reason": "tool_calls", "message": map[string]any{
				"role": "assistant", "content": nil,
				"tool_calls": []map[string]any{{"id": "call_mock1", "type": "function", "function": map[string]any{"name": tool, "arguments": toolArgs}}}}}},
			"usage": map[string]any{"prompt_tokens": prompt, "completion_tokens": 9, "total_tokens": prompt + 9, "prompt_tokens_details": map[string]any{"cached_tokens": 0}},
		})
		return
	}
	if filterOut {
		reply = ""
	}
	if req.Stream {
		streamReply(w, r, req.Model, reply, tool, toolArgs, prompt, completion, cached, delay, streamErr, drop, filterOut)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("x-request-id", "mockreq_"+strconv.FormatInt(time.Now().UnixNano(), 36))
	choice := map[string]any{"index": 0, "finish_reason": "stop", "message": map[string]any{"role": "assistant", "content": reply}}
	out := map[string]any{
		"id": "chatcmpl-mock-" + strconv.FormatInt(time.Now().UnixNano(), 36), "object": "chat.completion",
		"created": time.Now().Unix(), "model": req.Model,
		"choices": []map[string]any{choice},
		"usage": map[string]any{"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": prompt + completion,
			"prompt_tokens_details": map[string]any{"cached_tokens": cached}},
	}
	if strings.HasPrefix(r.URL.Path, "/openai/") { // Azure annotates every answer with its filter results; only filtered:true means something
		choice["content_filter_results"] = map[string]any{"hate": map[string]any{"filtered": false, "severity": "safe"}, "violence": map[string]any{"filtered": false, "severity": "safe"}}
		out["prompt_filter_results"] = []map[string]any{{"prompt_index": 0, "content_filter_results": map[string]any{"hate": map[string]any{"filtered": false, "severity": "safe"}}}}
	}
	if filterOut {
		choice["finish_reason"] = "content_filter"
		choice["content_filter_results"] = map[string]any{"violence": map[string]any{"filtered": true, "severity": "medium"}}
	}
	json.NewEncoder(w).Encode(out)
}

func streamReply(w http.ResponseWriter, r *http.Request, model, reply, tool, toolArgs string, prompt, completion, cached int, delay time.Duration, streamErr, drop int, filterOut bool) {
	started.Add(1)
	id := "chatcmpl-mock-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("x-request-id", "mockreq_"+strconv.FormatInt(time.Now().UnixNano(), 36))
	fl := w.(http.Flusher)
	send := func(delta map[string]any, finish any, usage any) {
		chunk := map[string]any{"id": id, "object": "chat.completion.chunk", "created": time.Now().Unix(), "model": model,
			"choices": []map[string]any{{"index": 0, "delta": delta, "finish_reason": finish}}, "usage": usage}
		if usage != nil {
			chunk["choices"] = []map[string]any{}
		}
		b, _ := json.Marshal(chunk)
		fmt.Fprintf(w, "data: %s\n\n", b)
		fl.Flush()
	}
	if strings.HasPrefix(r.URL.Path, "/openai/") { // Azure sends a leading chunk with EMPTY choices
		fmt.Fprint(w, "data: {\"id\":\"\",\"object\":\"\",\"created\":0,\"model\":\"\",\"choices\":[],\"prompt_filter_results\":[{\"prompt_index\":0}]}\n\n")
		fl.Flush()
	}
	send(map[string]any{"role": "assistant", "content": ""}, nil, nil)
	if tool != "" { // streamed tool call: id+name first, then the arguments in two fragments
		send(map[string]any{"tool_calls": []any{map[string]any{"index": 0, "id": "call_mock1", "type": "function", "function": map[string]any{"name": tool, "arguments": ""}}}}, nil, nil)
		half := len(toolArgs) / 2
		for _, part := range []string{toolArgs[:half], toolArgs[half:]} {
			time.Sleep(delay)
			send(map[string]any{"tool_calls": []any{map[string]any{"index": 0, "function": map[string]any{"arguments": part}}}}, nil, nil)
		}
		send(map[string]any{}, "tool_calls", nil)
		send(nil, nil, map[string]any{"prompt_tokens": prompt, "completion_tokens": 9, "total_tokens": prompt + 9, "prompt_tokens_details": map[string]any{"cached_tokens": cached}})
		fmt.Fprint(w, "data: [DONE]\n\n")
		fl.Flush()
		completed.Add(1)
		return
	}
	toks := strings.Fields(reply)
	for i, tok := range toks {
		select {
		case <-r.Context().Done():
			cancelled.Add(1)
			log.Printf("stream cancelled by client after %d chunks", i)
			return
		case <-time.After(delay):
		}
		if i == drop {
			log.Printf("dropping connection after %d chunks", i)
			panic(http.ErrAbortHandler)
		}
		if i == streamErr {
			fmt.Fprint(w, "data: {\"error\":{\"message\":\"mock: stream failure\",\"type\":\"server_error\",\"code\":\"server_error\"}}\n\n")
			fl.Flush()
			return
		}
		text := tok
		if i > 0 {
			text = " " + tok
		}
		send(map[string]any{"content": text}, nil, nil)
	}
	if filterOut { // Azure cuts the stream: the last chunk says which category fired
		b, _ := json.Marshal(map[string]any{"id": id, "object": "chat.completion.chunk", "created": time.Now().Unix(), "model": model,
			"choices": []map[string]any{{"index": 0, "delta": map[string]any{}, "finish_reason": "content_filter",
				"content_filter_results": map[string]any{"violence": map[string]any{"filtered": true, "severity": "medium"}}}}, "usage": nil})
		fmt.Fprintf(w, "data: %s\n\n", b)
		fl.Flush()
	} else {
		send(map[string]any{}, "stop", nil)
	}
	send(nil, nil, map[string]any{"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": prompt + completion,
		"prompt_tokens_details": map[string]any{"cached_tokens": cached}})
	fmt.Fprint(w, "data: [DONE]\n\n")
	fl.Flush()
	completed.Add(1)
}

// answerSuffix (MOCK_ANSWER_SUFFIX) is appended to every ordinary answer: a mock that plays a weaker model (see judge=weak).
var answerSuffix = os.Getenv("MOCK_ANSWER_SUFFIX")

func main() {
	addr := os.Getenv("MOCK_ADDR")
	if addr == "" {
		addr = ":9001"
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /openai/v1/models", modelsHandler)
	mux.HandleFunc("GET /v1/models", modelsHandler)          // self-hosted vLLM: Bearer key
	mux.HandleFunc("POST /v1/chat/completions", chatHandler) // self-hosted vLLM (OpenAI-compatible), for customers' own models
	mux.HandleFunc("POST /openai/v1/responses", responsesHandler)
	mux.HandleFunc("POST /openai/v1/embeddings", embeddingsHandler)
	mux.HandleFunc("POST /openai/v1/chat/completions", chatHandler)                       // Azure OpenAI, v1 API
	mux.HandleFunc("POST /openai/deployments/{deployment}/chat/completions", chatHandler) // Azure OpenAI, classic API
	mux.HandleFunc("GET /_stats", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"streams_started": started.Load(), "streams_completed": completed.Load(), "streams_cancelled": cancelled.Load(), "requests": requests.Load(), "embedding_requests": embedRequests.Load(), "models": modelCounts()})
	})
	// MOCK_FAIL=<status> (e.g. 500, 429, 503) makes every API request fail with that status: simulates a
	// provider outage for failover tests. /_stats still works and counts the requests that arrived.
	failStatus, _ := strconv.Atoi(os.Getenv("MOCK_FAIL"))
	var handler http.Handler = mux
	if failStatus != 0 {
		handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/_stats" {
				mux.ServeHTTP(w, r)
				return
			}
			requests.Add(1)
			if failStatus == 429 {
				w.Header().Set("Retry-After", "2")
			}
			apiError(w, failStatus, "server_error", "mock_outage", "mock: simulated provider outage")
		})
	} else {
		handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/_stats" {
				requests.Add(1)
			}
			mux.ServeHTTP(w, r)
		})
	}
	log.Printf("mockllm listening on %s (fail status %d)", addr, failStatus)
	log.Fatal(http.ListenAndServe(addr, handler))
}

// modelsHandler serves the "list models" call the gateway uses to validate a tenant's key.
// A key containing BADKEY is rejected in Azure's style.
func modelsHandler(w http.ResponseWriter, r *http.Request) {
	tok, authed := callerKey(r)
	if !authed || strings.Contains(tok, "BADKEY") {
		apiError(w, 401, "401", "401", "Access denied due to missing or invalid subscription key.")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write([]byte(`{"object":"list","data":[]}`))
}
