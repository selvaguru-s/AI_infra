package anthropic

import (
	"encoding/json"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

type canonMsg struct {
	Role       string          `json:"role"`
	Content    json.RawMessage `json:"content"`
	ToolCalls  []canonToolCall `json:"tool_calls"`
	ToolCallID string          `json:"tool_call_id"`
}

type canonToolCall struct {
	ID       string `json:"id"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

// PromptCacheMinChars is the system prompt length (about 1,024 tokens at 4 characters each) from which Anthropic can cache a prefix.
const PromptCacheMinChars = 4096

// MarkSystemCacheable (module 3.5b) turns a long string `system` into one text block carrying cache_control {type: ephemeral}, so the
// provider caches that stable prefix. Short prompts, array-form systems and bodies without a system prompt are left unchanged.
func MarkSystemCacheable(body map[string]any) bool {
	sys, ok := body["system"].(string)
	if !ok || len(sys) < PromptCacheMinChars {
		return false
	}
	body["system"] = []map[string]any{{"type": "text", "text": sys, "cache_control": map[string]any{"type": "ephemeral"}}}
	return true
}

// FromChatRequest converts the canonical OpenAI chat request into an Anthropic Messages body
// (model left blank: the adapter fills in the provider model id). defaultMaxTokens is used when
// the caller gave no limit, because Anthropic requires max_tokens.
func FromChatRequest(req *chat.ChatRequest, defaultMaxTokens int) (map[string]any, error) {
	var in []canonMsg
	if err := json.Unmarshal(req.Raw["messages"], &in); err != nil {
		return nil, bad("messages must be a list of {role, content} objects")
	}
	var n int
	if v, ok := req.Raw["n"]; ok && json.Unmarshal(v, &n) == nil && n > 1 {
		return nil, bad("n > 1 is not supported for this model")
	}

	var system []string
	var out []map[string]any // {role, content: []block}
	push := func(role string, bs ...map[string]any) {
		if len(bs) == 0 {
			return
		}
		if k := len(out); k > 0 && out[k-1]["role"] == role { // Anthropic needs strictly alternating roles
			out[k-1]["content"] = append(out[k-1]["content"].([]map[string]any), bs...)
			return
		}
		out = append(out, map[string]any{"role": role, "content": append([]map[string]any{}, bs...)})
	}

	for i, m := range in {
		switch m.Role {
		case "system", "developer":
			t, err := contentText(m.Content)
			if err != nil {
				return nil, bad("messages.%d: %v", i, err)
			}
			if strings.TrimSpace(t) != "" {
				system = append(system, t)
			}
		case "user":
			bs, err := userBlocks(m.Content)
			if err != nil {
				return nil, bad("messages.%d: %v", i, err)
			}
			push("user", bs...)
		case "assistant":
			var bs []map[string]any
			if t, err := contentText(m.Content); err != nil {
				return nil, bad("messages.%d: %v", i, err)
			} else if strings.TrimSpace(t) != "" {
				bs = append(bs, map[string]any{"type": "text", "text": t})
			}
			for _, c := range m.ToolCalls {
				var input any = map[string]any{}
				if a := strings.TrimSpace(c.Function.Arguments); a != "" {
					if err := json.Unmarshal([]byte(a), &input); err != nil {
						input = map[string]any{}
					}
				}
				bs = append(bs, map[string]any{"type": "tool_use", "id": c.ID, "name": c.Function.Name, "input": input})
			}
			push("assistant", bs...)
		case "tool":
			t, err := contentText(m.Content)
			if err != nil {
				return nil, bad("messages.%d: %v", i, err)
			}
			push("user", map[string]any{"type": "tool_result", "tool_use_id": m.ToolCallID, "content": t})
		default:
			return nil, bad("messages.%d: unsupported role %q", i, m.Role)
		}
	}

	body := map[string]any{"messages": out}

	max := defaultMaxTokens
	for _, f := range []string{"max_completion_tokens", "max_tokens"} {
		var v int
		if raw, ok := req.Raw[f]; ok && json.Unmarshal(raw, &v) == nil && v > 0 {
			max = v
			break
		}
	}
	if max <= 0 {
		max = 4096
	}
	body["max_tokens"] = max

	// response_format has no Anthropic equivalent: steer with an instruction instead
	if rf := req.Raw["response_format"]; len(rf) > 0 {
		var f struct {
			Type       string `json:"type"`
			JSONSchema struct {
				Schema json.RawMessage `json:"schema"`
			} `json:"json_schema"`
		}
		if json.Unmarshal(rf, &f) == nil {
			switch f.Type {
			case "json_object":
				system = append(system, "Respond with a single valid JSON object and nothing else.")
			case "json_schema":
				system = append(system, "Respond with a single valid JSON object that matches this JSON schema, and nothing else:\n"+string(f.JSONSchema.Schema))
			}
		}
	}
	if len(system) > 0 {
		body["system"] = strings.Join(system, "\n\n")
	}

	if v, ok := req.Raw["temperature"]; ok {
		var t float64
		if json.Unmarshal(v, &t) == nil {
			if t > 1 { // OpenAI allows 0-2, Anthropic 0-1
				t = 1
			}
			body["temperature"] = t
		}
	}
	if v, ok := req.Raw["top_p"]; ok {
		body["top_p"] = v
	}
	if v, ok := req.Raw["stop"]; ok {
		var one string
		var many []string
		switch {
		case json.Unmarshal(v, &one) == nil && one != "":
			body["stop_sequences"] = []string{one}
		case json.Unmarshal(v, &many) == nil && len(many) > 0:
			body["stop_sequences"] = many
		}
	}
	var user string
	if json.Unmarshal(req.Raw["user"], &user) == nil && user != "" {
		body["metadata"] = map[string]any{"user_id": user}
	}

	// tools
	var tools []struct {
		Type     string `json:"type"`
		Function struct {
			Name        string          `json:"name"`
			Description string          `json:"description"`
			Parameters  json.RawMessage `json:"parameters"`
		} `json:"function"`
	}
	choice := "auto"
	var forced string
	if tc, ok := req.Raw["tool_choice"]; ok {
		var s string
		var o struct {
			Function struct {
				Name string `json:"name"`
			} `json:"function"`
		}
		switch {
		case json.Unmarshal(tc, &s) == nil:
			choice = s
		case json.Unmarshal(tc, &o) == nil && o.Function.Name != "":
			choice, forced = "function", o.Function.Name
		}
	}
	if json.Unmarshal(req.Raw["tools"], &tools) == nil && len(tools) > 0 && choice != "none" {
		var at []map[string]any
		for _, t := range tools {
			d := map[string]any{"name": t.Function.Name, "input_schema": json.RawMessage(orObject(t.Function.Parameters))}
			if t.Function.Description != "" {
				d["description"] = t.Function.Description
			}
			at = append(at, d)
		}
		body["tools"] = at
		tcm := map[string]any{}
		switch choice {
		case "required":
			tcm["type"] = "any"
		case "function":
			tcm["type"], tcm["name"] = "tool", forced
		default:
			tcm["type"] = "auto"
		}
		var par bool
		if raw, ok := req.Raw["parallel_tool_calls"]; ok && json.Unmarshal(raw, &par) == nil && !par {
			tcm["disable_parallel_tool_use"] = true
		}
		if tcm["type"] != "auto" || tcm["disable_parallel_tool_use"] != nil || req.Raw["tool_choice"] != nil {
			body["tool_choice"] = tcm
		}
	}
	return body, nil
}

func contentText(raw json.RawMessage) (string, error) {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" {
		return "", nil
	}
	if s[0] == '"' {
		var t string
		return t, json.Unmarshal(raw, &t)
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(raw, &parts); err != nil {
		return "", bad("content must be a string or a list of parts")
	}
	var texts []string
	for _, p := range parts {
		if p.Type != "text" {
			return "", bad("content part type %q is not supported here", p.Type)
		}
		texts = append(texts, p.Text)
	}
	return strings.Join(texts, "\n"), nil
}

func userBlocks(raw json.RawMessage) ([]map[string]any, error) {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" {
		return nil, nil
	}
	if s[0] == '"' {
		var t string
		if err := json.Unmarshal(raw, &t); err != nil {
			return nil, err
		}
		if strings.TrimSpace(t) == "" {
			return nil, nil
		}
		return []map[string]any{{"type": "text", "text": t}}, nil
	}
	var parts []struct {
		Type     string `json:"type"`
		Text     string `json:"text"`
		ImageURL struct {
			URL string `json:"url"`
		} `json:"image_url"`
	}
	if err := json.Unmarshal(raw, &parts); err != nil {
		return nil, bad("content must be a string or a list of parts")
	}
	var bs []map[string]any
	for _, p := range parts {
		switch p.Type {
		case "text":
			if strings.TrimSpace(p.Text) != "" {
				bs = append(bs, map[string]any{"type": "text", "text": p.Text})
			}
		case "image_url":
			if rest, ok := strings.CutPrefix(p.ImageURL.URL, "data:"); ok {
				meta, data, found := strings.Cut(rest, ",")
				media, enc, _ := strings.Cut(meta, ";")
				if !found || enc != "base64" || media == "" {
					return nil, bad("image data URLs must be base64 encoded")
				}
				bs = append(bs, map[string]any{"type": "image", "source": map[string]any{"type": "base64", "media_type": media, "data": data}})
			} else {
				bs = append(bs, map[string]any{"type": "image", "source": map[string]any{"type": "url", "url": p.ImageURL.URL}})
			}
		default:
			return nil, bad("content part type %q is not supported for this model", p.Type)
		}
	}
	return bs, nil
}
