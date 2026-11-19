package bedrock

import (
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

// ErrNoUsage means the response could not be billed: the gateway never guesses token counts.
var ErrNoUsage = errors.New("response has no usage")

type converseUsage struct {
	Input      int `json:"inputTokens"`
	Output     int `json:"outputTokens"`
	Total      int `json:"totalTokens"`
	CacheRead  int `json:"cacheReadInputTokens"`
	CacheWrite int `json:"cacheWriteInputTokens"`
}

// canonical converts to the gateway's meaning. Converse's inputTokens EXCLUDES cache reads and writes (like
// Anthropic), while canonical PromptTokens includes them.
func (u converseUsage) canonical() chat.Usage {
	p := u.Input + u.CacheRead + u.CacheWrite
	return chat.Usage{PromptTokens: p, CompletionTokens: u.Output, TotalTokens: p + u.Output,
		CachedTokens: u.CacheRead, CacheCreationTokens: u.CacheWrite}
}

var stopMap = map[string]string{
	"end_turn": "stop", "stop_sequence": "stop", "max_tokens": "length", "tool_use": "tool_calls",
	"guardrail_intervened": "content_filter", "content_filtered": "content_filter",
	"model_context_window_exceeded": "length",
}

// Finish maps a Converse stopReason to an OpenAI finish_reason (unknown reasons count as a normal stop).
func Finish(stopReason string) string {
	if f, ok := stopMap[stopReason]; ok {
		return f
	}
	return "stop"
}

type converseResponse struct {
	Output struct {
		Message struct {
			Content []struct {
				Text    *string `json:"text"`
				ToolUse *struct {
					ToolUseID string          `json:"toolUseId"`
					Name      string          `json:"name"`
					Input     json.RawMessage `json:"input"`
				} `json:"toolUse"`
			} `json:"content"`
		} `json:"message"`
	} `json:"output"`
	StopReason string         `json:"stopReason"`
	Usage      *converseUsage `json:"usage"`
}

// ToChatResponse converts a Converse response to an OpenAI chat.completion body. requestID is the
// provider's request id (used to build the completion id); model is echoed back.
func ToChatResponse(body []byte, now time.Time, requestID, model string) ([]byte, chat.Usage, error) {
	var r converseResponse
	if err := json.Unmarshal(body, &r); err != nil {
		return nil, chat.Usage{}, err
	}
	if r.Usage == nil {
		return nil, chat.Usage{}, ErrNoUsage
	}
	usage := r.Usage.canonical()
	var texts []string
	var calls []any
	for _, c := range r.Output.Message.Content {
		switch {
		case c.ToolUse != nil:
			args := strings.TrimSpace(string(c.ToolUse.Input))
			if args == "" || args == "null" {
				args = "{}"
			}
			calls = append(calls, map[string]any{"id": c.ToolUse.ToolUseID, "type": "function",
				"function": map[string]any{"name": c.ToolUse.Name, "arguments": args}})
		case c.Text != nil && *c.Text != "":
			texts = append(texts, *c.Text)
		}
	}
	msg := map[string]any{"role": "assistant", "content": nil}
	if len(texts) > 0 {
		msg["content"] = strings.Join(texts, "")
	}
	if len(calls) > 0 {
		msg["tool_calls"] = calls
	}
	finish := Finish(r.StopReason)
	if len(calls) > 0 && finish == "stop" {
		finish = "tool_calls"
	}
	id := requestID
	if id == "" {
		id = newID()
	}
	out, err := json.Marshal(map[string]any{
		"id": "chatcmpl-" + id, "object": "chat.completion", "created": now.Unix(), "model": model,
		"choices": []any{map[string]any{"index": 0, "message": msg, "finish_reason": finish}},
		"usage": map[string]any{"prompt_tokens": usage.PromptTokens, "completion_tokens": usage.CompletionTokens,
			"total_tokens": usage.TotalTokens, "prompt_tokens_details": map[string]any{"cached_tokens": usage.CachedTokens}},
	})
	return out, usage, err
}
