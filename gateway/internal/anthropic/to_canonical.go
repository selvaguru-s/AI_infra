package anthropic

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

func bad(format string, a ...any) error {
	return &chat.RequestError{Msg: fmt.Sprintf(format, a...)}
}

type block struct {
	Type      string          `json:"type"`
	Text      string          `json:"text"`
	Source    *imageSource    `json:"source"`
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Input     json.RawMessage `json:"input"`
	ToolUseID string          `json:"tool_use_id"`
	Content   json.RawMessage `json:"content"`
	IsError   bool            `json:"is_error"`
}

type imageSource struct {
	Type      string `json:"type"`
	MediaType string `json:"media_type"`
	Data      string `json:"data"`
	URL       string `json:"url"`
}

// blocks normalizes "string or array of blocks" content.
func blocks(raw json.RawMessage) ([]block, error) {
	raw = json.RawMessage(strings.TrimSpace(string(raw)))
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	if raw[0] == '"' {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return nil, bad("invalid content string")
		}
		return []block{{Type: "text", Text: s}}, nil
	}
	var bs []block
	if err := json.Unmarshal(raw, &bs); err != nil {
		return nil, bad("content must be a string or a list of content blocks")
	}
	return bs, nil
}

func textOf(raw json.RawMessage) (string, error) {
	bs, err := blocks(raw)
	if err != nil {
		return "", err
	}
	var parts []string
	for _, b := range bs {
		switch b.Type {
		case "text":
			parts = append(parts, b.Text)
		case "image":
			parts = append(parts, "[image]")
		default:
			return "", bad("unsupported block type %q inside tool_result content", b.Type)
		}
	}
	return strings.Join(parts, "\n"), nil
}

func j(v any) json.RawMessage { b, _ := json.Marshal(v); return b }

// ToChatRequest converts an Anthropic Messages request to the canonical OpenAI chat request, for
// serving it with a non-Anthropic provider. Features without an OpenAI equivalent are dropped
// (top_k, thinking, cache_control) or rejected with a clear 400 when dropping would change meaning
// (documents, server tools).
func ToChatRequest(r *MessagesRequest) (*chat.ChatRequest, error) {
	out := map[string]json.RawMessage{"model": j(r.Model), "max_tokens": j(r.MaxTokens)}
	var msgs []any

	if sys, ok := r.Raw["system"]; ok {
		t, err := textOf(sys)
		if err != nil {
			return nil, bad("system: %v", err)
		}
		if strings.TrimSpace(t) != "" {
			msgs = append(msgs, map[string]any{"role": "system", "content": t})
		}
	}

	var in []struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	}
	if err := json.Unmarshal(r.Raw["messages"], &in); err != nil {
		return nil, bad("messages must be a list of {role, content} objects")
	}
	for i, m := range in {
		bs, err := blocks(m.Content)
		if err != nil {
			return nil, bad("messages.%d: %v", i, err)
		}
		switch m.Role {
		case "user":
			var parts []any
			var toolMsgs []any
			for _, b := range bs {
				switch b.Type {
				case "text":
					parts = append(parts, map[string]any{"type": "text", "text": b.Text})
				case "image":
					url, err := imageURL(b.Source)
					if err != nil {
						return nil, bad("messages.%d: %v", i, err)
					}
					parts = append(parts, map[string]any{"type": "image_url", "image_url": map[string]any{"url": url}})
				case "tool_result":
					t, err := textOf(b.Content)
					if err != nil {
						return nil, bad("messages.%d: %v", i, err)
					}
					if b.IsError {
						t = "Error: " + t
					}
					toolMsgs = append(toolMsgs, map[string]any{"role": "tool", "tool_call_id": b.ToolUseID, "content": t})
				default:
					return nil, bad("messages.%d: content block type %q is not supported for this model", i, b.Type)
				}
			}
			msgs = append(msgs, toolMsgs...) // tool results must directly follow the assistant tool_calls
			if len(parts) == 1 {
				if p := parts[0].(map[string]any); p["type"] == "text" {
					msgs = append(msgs, map[string]any{"role": "user", "content": p["text"]})
					break
				}
			}
			if len(parts) > 0 {
				msgs = append(msgs, map[string]any{"role": "user", "content": parts})
			}
		case "assistant":
			var texts []string
			var calls []any
			for _, b := range bs {
				switch b.Type {
				case "text":
					texts = append(texts, b.Text)
				case "tool_use":
					args := strings.TrimSpace(string(b.Input))
					if args == "" || args == "null" {
						args = "{}"
					}
					calls = append(calls, map[string]any{"id": b.ID, "type": "function",
						"function": map[string]any{"name": b.Name, "arguments": args}})
				case "thinking", "redacted_thinking":
					// no OpenAI equivalent; dropped
				default:
					return nil, bad("messages.%d: assistant block type %q is not supported for this model", i, b.Type)
				}
			}
			am := map[string]any{"role": "assistant"}
			if len(texts) > 0 {
				am["content"] = strings.Join(texts, "\n")
			} else {
				am["content"] = nil
			}
			if len(calls) > 0 {
				am["tool_calls"] = calls
			}
			if len(texts) > 0 || len(calls) > 0 {
				msgs = append(msgs, am)
			}
		default:
			return nil, bad("messages.%d: role must be 'user' or 'assistant'", i)
		}
	}
	out["messages"] = j(msgs)

	for _, f := range []string{"temperature", "top_p"} {
		if v, ok := r.Raw[f]; ok {
			out[f] = v
		}
	}
	if v, ok := r.Raw["stop_sequences"]; ok {
		out["stop"] = v
	}
	if v, ok := r.Raw["stream"]; ok {
		out["stream"] = v
	}
	var meta struct {
		UserID string `json:"user_id"`
	}
	if json.Unmarshal(r.Raw["metadata"], &meta) == nil && meta.UserID != "" {
		out["user"] = j(meta.UserID)
	}

	if tv, ok := r.Raw["tools"]; ok {
		var tools []struct {
			Type        string          `json:"type"`
			Name        string          `json:"name"`
			Description string          `json:"description"`
			InputSchema json.RawMessage `json:"input_schema"`
		}
		if err := json.Unmarshal(tv, &tools); err != nil {
			return nil, bad("tools must be a list")
		}
		var ot []any
		for _, t := range tools {
			if t.Type != "" && t.Type != "custom" {
				return nil, bad("tool type %q (Anthropic server/built-in tool) is not supported for this model", t.Type)
			}
			fn := map[string]any{"name": t.Name, "parameters": json.RawMessage(orObject(t.InputSchema))}
			if t.Description != "" {
				fn["description"] = t.Description
			}
			ot = append(ot, map[string]any{"type": "function", "function": fn})
		}
		if len(ot) > 0 {
			out["tools"] = j(ot)
		}
	}
	if tc, ok := r.Raw["tool_choice"]; ok {
		var c struct {
			Type                   string `json:"type"`
			Name                   string `json:"name"`
			DisableParallelToolUse bool   `json:"disable_parallel_tool_use"`
		}
		if err := json.Unmarshal(tc, &c); err != nil {
			return nil, bad("tool_choice must be an object")
		}
		switch c.Type {
		case "auto":
			out["tool_choice"] = j("auto")
		case "any":
			out["tool_choice"] = j("required")
		case "none":
			out["tool_choice"] = j("none")
		case "tool":
			out["tool_choice"] = j(map[string]any{"type": "function", "function": map[string]any{"name": c.Name}})
		default:
			return nil, bad("unsupported tool_choice type %q", c.Type)
		}
		if c.DisableParallelToolUse {
			out["parallel_tool_calls"] = j(false)
		}
	}

	b, _ := json.Marshal(out)
	return chat.ParseChatRequest(b)
}

func orObject(raw json.RawMessage) json.RawMessage {
	if len(strings.TrimSpace(string(raw))) == 0 || string(raw) == "null" {
		return json.RawMessage(`{"type":"object","properties":{}}`)
	}
	return raw
}

func imageURL(s *imageSource) (string, error) {
	if s == nil {
		return "", bad("image block needs a source")
	}
	switch s.Type {
	case "base64":
		if s.MediaType == "" || s.Data == "" {
			return "", bad("base64 image source needs media_type and data")
		}
		return "data:" + s.MediaType + ";base64," + s.Data, nil
	case "url":
		if s.URL == "" {
			return "", bad("url image source needs a url")
		}
		return s.URL, nil
	}
	return "", bad("unsupported image source type %q", s.Type)
}
