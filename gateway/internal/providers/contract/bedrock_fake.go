package contract

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/bedrock"
)

// Bedrock is a fake of the Amazon Bedrock runtime Converse API (bearer-token auth): POST /model/{modelId}/converse.
// converse-stream answers with REAL AWS event-stream frames (CRCs included), built by bedrock.EventFrame.
type Bedrock struct{}

var bedrockErrType = map[int]string{400: "ValidationException", 401: "UnrecognizedClientException", 403: "AccessDeniedException", 404: "ResourceNotFoundException",
	429: "ThrottlingException", 500: "InternalServerException", 503: "ServiceUnavailableException"}

func (Bedrock) Handler(sc *Script, obs *Observed, key string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/foundation-models" { // key validation (control plane)
			authOK := r.Header.Get("Authorization") == "Bearer "+key
			obs.record(func() { obs.Calls++; obs.AuthOK = authOK })
			switch {
			case sc.Status > 0:
				bedrockError(w, sc.Status, bedrockErrType[sc.Status], sc.ErrMessage, sc.RetryAfter)
			case !authOK:
				bedrockError(w, 403, "AccessDeniedException", "The security token included in the request is invalid.", "")
			default:
				writeJSON(w, 200, map[string]any{"modelSummaries": []any{}})
			}
			return
		}
		rest, ok := strings.CutPrefix(r.URL.Path, "/model/") // r.URL.Path is already percent-decoded ("%3A" -> ":")
		if !ok || r.Method != http.MethodPost {
			w.WriteHeader(404)
			return
		}
		model, method, _ := strings.Cut(rest, "/")
		body := readBody(r)
		obs.record(func() {
			obs.Calls++
			obs.Model = model
			obs.AuthOK = r.Header.Get("Authorization") == "Bearer "+key
			obs.Stream = method == "converse-stream"
			for _, s := range asList(body["system"]) {
				obs.System += str(s.(map[string]any)["text"])
			}
			for _, m := range asList(body["messages"]) {
				for _, c := range asList(m.(map[string]any)["content"]) {
					cm := c.(map[string]any)
					if tr, ok := cm["toolResult"].(map[string]any); ok {
						b, _ := json.Marshal(tr["content"])
						obs.ToolResult += string(b)
					}
					if _, ok := cm["image"]; ok {
						obs.Images++
					}
				}
			}
		})
		time.Sleep(sc.Delay)
		if r.Header.Get("Authorization") != "Bearer "+key && sc.Status == 0 {
			bedrockError(w, 403, "AccessDeniedException", "The security token included in the request is invalid.", "")
			return
		}
		if sc.Status > 0 {
			bedrockError(w, sc.Status, bedrockErrType[sc.Status], sc.ErrMessage, sc.RetryAfter)
			return
		}
		if method == "converse-stream" {
			bedrockStream(w, r, sc, obs)
			return
		}
		content := []any{}
		if sc.Text != "" {
			content = append(content, map[string]any{"text": sc.Text})
		}
		stop := "end_turn"
		if sc.ToolName != "" {
			var in any
			_ = json.Unmarshal([]byte(toolArgs(sc)), &in)
			content = append(content, map[string]any{"toolUse": map[string]any{"toolUseId": "tooluse_up1", "name": sc.ToolName, "input": in}})
			stop = "tool_use"
		}
		resp := map[string]any{"output": map[string]any{"message": map[string]any{"role": "assistant", "content": content}}, "stopReason": stop, "metrics": map[string]any{"latencyMs": 5}}
		if !sc.OmitUsage { // Converse's inputTokens EXCLUDES cache reads: canonical Prompt includes Cached
			resp["usage"] = map[string]any{"inputTokens": sc.Prompt - sc.Cached, "outputTokens": sc.Completion, "totalTokens": sc.Prompt + sc.Completion, "cacheReadInputTokens": sc.Cached, "cacheWriteInputTokens": 0}
		}
		w.Header().Set("x-amzn-RequestId", "bedrock-req-1")
		writeJSON(w, 200, resp)
	})
}

func asList(v any) []any { l, _ := v.([]any); return l }

// bedrockError answers the way the Bedrock runtime does: HTTP status, x-amzn-ErrorType header, {"message": ...}.
func bedrockError(w http.ResponseWriter, status int, errType, msg, retryAfter string) {
	if retryAfter != "" {
		w.Header().Set("Retry-After", retryAfter)
	}
	w.Header().Set("x-amzn-ErrorType", errType+":http://internal.amazon.com/coral/com.amazon.bedrock/")
	writeJSON(w, status, map[string]any{"message": msg})
}

func bedrockStream(w http.ResponseWriter, r *http.Request, sc *Script, obs *Observed) {
	w.Header().Set("Content-Type", "application/vnd.amazon.eventstream")
	w.Header().Set("x-amzn-RequestId", "bedrock-req-1")
	fl := w.(http.Flusher)
	send := func(frame []byte) { _, _ = w.Write(frame); fl.Flush() }
	ev := func(typ string, v any) { b, _ := json.Marshal(v); send(bedrock.EventFrame(typ, b)) }
	ev("messageStart", map[string]any{"role": "assistant"})
	for i, p := range pieces(sc) {
		if sc.StreamErrAfter > 0 && i == sc.StreamErrAfter {
			b, _ := json.Marshal(map[string]any{"message": "upstream says: boom"})
			send(bedrock.ExceptionFrame("serviceUnavailableException", b))
			return
		}
		ev("contentBlockDelta", map[string]any{"contentBlockIndex": 0, "delta": map[string]any{"text": p}})
		if sc.Hang {
			hang(r, obs)
			return
		}
	}
	if sc.Truncate {
		return
	}
	stop := "end_turn"
	if sc.ToolName != "" {
		a, b := half(toolArgs(sc)) // the arguments arrive as partial JSON strings
		ev("contentBlockStart", map[string]any{"contentBlockIndex": 1, "start": map[string]any{"toolUse": map[string]any{"toolUseId": "tooluse_up1", "name": sc.ToolName}}})
		ev("contentBlockDelta", map[string]any{"contentBlockIndex": 1, "delta": map[string]any{"toolUse": map[string]any{"input": a}}})
		ev("contentBlockDelta", map[string]any{"contentBlockIndex": 1, "delta": map[string]any{"toolUse": map[string]any{"input": b}}})
		ev("contentBlockStop", map[string]any{"contentBlockIndex": 1})
		stop = "tool_use"
	}
	ev("messageStop", map[string]any{"stopReason": stop})
	if !sc.OmitUsage {
		ev("metadata", map[string]any{"usage": map[string]any{"inputTokens": sc.Prompt - sc.Cached, "outputTokens": sc.Completion, "totalTokens": sc.Prompt + sc.Completion,
			"cacheReadInputTokens": sc.Cached, "cacheWriteInputTokens": 0}, "metrics": map[string]any{"latencyMs": 5}})
	}
}
