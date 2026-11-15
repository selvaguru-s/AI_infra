package anthropic

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

var stopToFinish = map[string]string{
	"end_turn": "stop", "stop_sequence": "stop", "pause_turn": "stop",
	"max_tokens": "length", "tool_use": "tool_calls", "refusal": "content_filter",
}

var finishToStop = map[string]string{
	"stop": "end_turn", "length": "max_tokens", "tool_calls": "tool_use", "function_call": "tool_use",
	"content_filter": "refusal",
}

// ToChatResponse converts an Anthropic message into an OpenAI chat.completion body.
func ToChatResponse(body []byte, now time.Time) ([]byte, chat.Usage, string, error) {
	var m struct {
		ID         string  `json:"id"`
		Model      string  `json:"model"`
		Content    []block `json:"content"`
		StopReason string  `json:"stop_reason"`
	}
	if err := json.Unmarshal(body, &m); err != nil {
		return nil, chat.Usage{}, "", err
	}
	usage, err := ParseUsage(body)
	if err != nil {
		return nil, chat.Usage{}, "", err
	}
	var texts []string
	var calls []any
	for _, b := range m.Content {
		switch b.Type {
		case "text":
			texts = append(texts, b.Text)
		case "tool_use":
			args := strings.TrimSpace(string(b.Input))
			if args == "" {
				args = "{}"
			}
			calls = append(calls, map[string]any{"id": b.ID, "type": "function",
				"function": map[string]any{"name": b.Name, "arguments": args}})
		}
	}
	msg := map[string]any{"role": "assistant", "content": nil}
	if len(texts) > 0 {
		msg["content"] = strings.Join(texts, "")
	}
	if len(calls) > 0 {
		msg["tool_calls"] = calls
	}
	finish := stopToFinish[m.StopReason]
	if finish == "" {
		finish = "stop"
	}
	details := map[string]any{"cached_tokens": usage.CachedTokens}
	out, err := json.Marshal(map[string]any{
		"id": "chatcmpl-" + strings.TrimPrefix(m.ID, "msg_"), "object": "chat.completion", "created": now.Unix(), "model": m.Model,
		"choices": []any{map[string]any{"index": 0, "message": msg, "finish_reason": finish}},
		"usage": map[string]any{"prompt_tokens": usage.PromptTokens, "completion_tokens": usage.CompletionTokens,
			"total_tokens": usage.TotalTokens, "prompt_tokens_details": details},
	})
	return out, usage, m.Model, err
}

// FromChatResponse converts an OpenAI chat.completion body into an Anthropic message, so an
// Anthropic-format caller can be served by any OpenAI-shaped provider. model is what the caller asked for.
func FromChatResponse(body []byte, model string) ([]byte, error) {
	var r struct {
		ID      string `json:"id"`
		Choices []struct {
			Message struct {
				Content   *string         `json:"content"`
				Refusal   *string         `json:"refusal"`
				ToolCalls []canonToolCall `json:"tool_calls"`
			} `json:"message"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(body, &r); err != nil {
		return nil, err
	}
	usage, err := chat.ParseUsage(body)
	if err != nil {
		return nil, err
	}
	content := []any{}
	stop := "end_turn"
	if len(r.Choices) > 0 {
		c := r.Choices[0]
		if c.Message.Content != nil && *c.Message.Content != "" {
			content = append(content, map[string]any{"type": "text", "text": *c.Message.Content})
		} else if c.Message.Refusal != nil && *c.Message.Refusal != "" {
			content = append(content, map[string]any{"type": "text", "text": *c.Message.Refusal})
		}
		for _, tc := range c.Message.ToolCalls {
			var input any = map[string]any{}
			if a := strings.TrimSpace(tc.Function.Arguments); a != "" {
				if json.Unmarshal([]byte(a), &input) != nil {
					input = map[string]any{}
				}
			}
			content = append(content, map[string]any{"type": "tool_use", "id": tc.ID, "name": tc.Function.Name, "input": input})
		}
		if s, ok := finishToStop[c.FinishReason]; ok {
			stop = s
		}
	}
	id := strings.TrimPrefix(r.ID, "chatcmpl-")
	if id == "" {
		id = "gw"
	}
	return json.Marshal(map[string]any{
		"id": "msg_" + id, "type": "message", "role": "assistant", "model": model,
		"content": content, "stop_reason": stop, "stop_sequence": nil,
		"usage": map[string]any{
			"input_tokens":                usage.PromptTokens - usage.CachedTokens,
			"output_tokens":               usage.CompletionTokens,
			"cache_read_input_tokens":     usage.CachedTokens,
			"cache_creation_input_tokens": 0,
		},
	})
}
