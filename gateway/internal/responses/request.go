// Package responses handles OpenAI's Responses API (POST /v1/responses): parsing, translation to and
// from the gateway's canonical chat format, and streaming event translation. Pure: no I/O.
//
// Stateful features are deliberately NOT supported: previous_response_id, conversation, stored
// prompts, background runs, store:true and hosted tools. In a multi-tenant gateway sharing upstream
// accounts, server-side state would let one tenant reference another tenant's stored response.
package responses

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

func bad(format string, a ...any) error {
	return &chat.RequestError{Msg: fmt.Sprintf(format, a...)}
}

type Request struct {
	Raw    map[string]json.RawMessage
	Model  string
	Stream bool
}

func isNull(raw json.RawMessage) bool {
	t := bytes.TrimSpace(raw)
	return len(t) == 0 || string(t) == "null"
}

func Parse(body []byte) (*Request, error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil || raw == nil {
		return nil, bad("We could not parse the JSON body of your request. Expected a JSON object.")
	}
	r := &Request{Raw: raw}
	if v, ok := raw["model"]; !ok || json.Unmarshal(v, &r.Model) != nil || r.Model == "" {
		return nil, &chat.RequestError{Msg: "you must provide a model parameter", Param: "model"}
	}
	in := bytes.TrimSpace(raw["input"])
	if len(in) == 0 || string(in) == "null" || string(in) == `""` || string(in) == "[]" {
		return nil, &chat.RequestError{Msg: "'input' is required and must be a non-empty string or list of items", Param: "input"}
	}
	for _, f := range []string{"previous_response_id", "conversation", "prompt"} {
		if !isNull(raw[f]) {
			return nil, &chat.RequestError{Msg: f + " is not supported by this gateway (stateless Responses only: send the full conversation in `input`)", Param: f}
		}
	}
	var b bool
	if json.Unmarshal(raw["background"], &b) == nil && b {
		return nil, &chat.RequestError{Msg: "background responses are not supported by this gateway", Param: "background"}
	}
	if json.Unmarshal(raw["store"], &b) == nil && b {
		return nil, &chat.RequestError{Msg: "store:true is not supported by this gateway: responses are never stored (omit `store` or set it to false)", Param: "store"}
	}
	if v, ok := raw["stream"]; ok && !isNull(v) {
		if err := json.Unmarshal(v, &r.Stream); err != nil {
			return nil, &chat.RequestError{Msg: "'stream' must be a boolean", Param: "stream"}
		}
	}
	var tools []struct {
		Type string `json:"type"`
	}
	if json.Unmarshal(raw["tools"], &tools) == nil {
		for _, t := range tools {
			if t.Type != "function" {
				return nil, &chat.RequestError{Msg: fmt.Sprintf("tool type %q is not supported by this gateway (only function tools)", t.Type), Param: "tools"}
			}
		}
	}
	return r, nil
}

// NativeBody is the body for a provider's own Responses API: model replaced, storing forced off.
func (r *Request) NativeBody(model string) []byte {
	out := make(map[string]json.RawMessage, len(r.Raw)+1)
	for k, v := range r.Raw {
		out[k] = v
	}
	m, _ := json.Marshal(model)
	out["model"] = m
	out["store"] = json.RawMessage("false")
	b, _ := json.Marshal(out)
	return b
}

func j(v any) json.RawMessage { b, _ := json.Marshal(v); return b }

type part struct {
	Type     string `json:"type"`
	Text     string `json:"text"`
	ImageURL string `json:"image_url"`
	Detail   string `json:"detail"`
}

type item struct {
	Type      string          `json:"type"`
	Role      string          `json:"role"`
	Content   json.RawMessage `json:"content"`
	CallID    string          `json:"call_id"`
	Name      string          `json:"name"`
	Arguments string          `json:"arguments"`
	Output    json.RawMessage `json:"output"`
}

func parts(raw json.RawMessage) ([]part, error) {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 || string(t) == "null" {
		return nil, nil
	}
	if t[0] == '"' {
		var s string
		if err := json.Unmarshal(t, &s); err != nil {
			return nil, err
		}
		return []part{{Type: "input_text", Text: s}}, nil
	}
	var ps []part
	if err := json.Unmarshal(t, &ps); err != nil {
		return nil, bad("content must be a string or a list of content parts")
	}
	return ps, nil
}

func outputText(raw json.RawMessage) (string, error) {
	ps, err := parts(raw)
	if err != nil {
		return "", err
	}
	var texts []string
	for _, p := range ps {
		if p.Type == "input_text" || p.Type == "output_text" || p.Type == "text" {
			texts = append(texts, p.Text)
		}
	}
	return strings.Join(texts, "\n"), nil
}

// ToChatRequest converts a Responses request to the canonical chat request, to be served by any provider.
func ToChatRequest(r *Request) (*chat.ChatRequest, error) {
	out := map[string]json.RawMessage{"model": j(r.Model)}
	var msgs []map[string]any

	if v, ok := r.Raw["instructions"]; ok && !isNull(v) {
		var s string
		if json.Unmarshal(v, &s) == nil && strings.TrimSpace(s) != "" {
			msgs = append(msgs, map[string]any{"role": "system", "content": s})
		}
	}

	in := bytes.TrimSpace(r.Raw["input"])
	var items []item
	if in[0] == '"' {
		var s string
		_ = json.Unmarshal(in, &s)
		items = []item{{Type: "message", Role: "user", Content: j(s)}}
	} else if err := json.Unmarshal(in, &items); err != nil {
		return nil, bad("input must be a string or a list of input items")
	}

	lastAssistantForCalls := func() map[string]any { // a trailing assistant message that function_call items attach to
		if n := len(msgs); n > 0 && msgs[n-1]["role"] == "assistant" {
			return msgs[n-1]
		}
		return nil
	}
	for i, it := range items {
		switch {
		case it.Type == "function_call":
			am := lastAssistantForCalls()
			if am == nil {
				am = map[string]any{"role": "assistant", "content": nil}
				msgs = append(msgs, am)
			}
			calls, _ := am["tool_calls"].([]any)
			args := it.Arguments
			if strings.TrimSpace(args) == "" {
				args = "{}"
			}
			am["tool_calls"] = append(calls, map[string]any{"id": it.CallID, "type": "function", "function": map[string]any{"name": it.Name, "arguments": args}})
		case it.Type == "function_call_output":
			text, err := outputText(it.Output)
			if err != nil {
				return nil, bad("input.%d: %v", i, err)
			}
			if t := bytes.TrimSpace(it.Output); len(t) > 0 && t[0] == '"' {
				_ = json.Unmarshal(t, &text)
			}
			msgs = append(msgs, map[string]any{"role": "tool", "tool_call_id": it.CallID, "content": text})
		case it.Type == "reasoning":
			// reasoning items carry provider-private state: dropped
		case it.Type == "" || it.Type == "message":
			ps, err := parts(it.Content)
			if err != nil {
				return nil, bad("input.%d: %v", i, err)
			}
			switch it.Role {
			case "assistant":
				text, _ := outputText(it.Content)
				var content any
				if text != "" {
					content = text
				}
				msgs = append(msgs, map[string]any{"role": "assistant", "content": content})
			case "user", "system", "developer":
				var cps []any
				for _, p := range ps {
					switch p.Type {
					case "input_text", "output_text", "text":
						cps = append(cps, map[string]any{"type": "text", "text": p.Text})
					case "input_image":
						if p.ImageURL == "" {
							return nil, bad("input.%d: input_image needs image_url (file_id images are not supported)", i)
						}
						cps = append(cps, map[string]any{"type": "image_url", "image_url": map[string]any{"url": p.ImageURL}})
					default:
						return nil, bad("input.%d: content part type %q is not supported by this gateway", i, p.Type)
					}
				}
				role := it.Role
				if role != "user" && len(cps) > 0 { // system/developer content is plain text
					var texts []string
					for _, c := range cps {
						if m := c.(map[string]any); m["type"] == "text" {
							texts = append(texts, m["text"].(string))
						}
					}
					msgs = append(msgs, map[string]any{"role": role, "content": strings.Join(texts, "\n")})
				} else if len(cps) == 1 && cps[0].(map[string]any)["type"] == "text" {
					msgs = append(msgs, map[string]any{"role": role, "content": cps[0].(map[string]any)["text"]})
				} else if len(cps) > 0 {
					msgs = append(msgs, map[string]any{"role": role, "content": cps})
				}
			default:
				return nil, bad("input.%d: unsupported role %q", i, it.Role)
			}
		default:
			return nil, bad("input.%d: item type %q is not supported by this gateway (stateless Responses: messages, function_call, function_call_output)", i, it.Type)
		}
	}
	if len(msgs) == 0 {
		return nil, bad("input contains no usable messages")
	}
	out["messages"] = j(msgs)

	for _, f := range []string{"temperature", "top_p", "user", "stream", "parallel_tool_calls"} {
		if v, ok := r.Raw[f]; ok && !isNull(v) {
			out[f] = v
		}
	}
	if v, ok := r.Raw["max_output_tokens"]; ok && !isNull(v) {
		out["max_tokens"] = v
	}

	var tools []struct {
		Name        string          `json:"name"`
		Description string          `json:"description"`
		Parameters  json.RawMessage `json:"parameters"`
	}
	if json.Unmarshal(r.Raw["tools"], &tools) == nil && len(tools) > 0 {
		var ct []any
		for _, t := range tools {
			fn := map[string]any{"name": t.Name}
			if t.Description != "" {
				fn["description"] = t.Description
			}
			if !isNull(t.Parameters) {
				fn["parameters"] = t.Parameters
			} else {
				fn["parameters"] = map[string]any{"type": "object", "properties": map[string]any{}}
			}
			ct = append(ct, map[string]any{"type": "function", "function": fn})
		}
		out["tools"] = j(ct)
	}
	if tc, ok := r.Raw["tool_choice"]; ok && !isNull(tc) {
		var s string
		var o struct{ Type, Name string }
		switch {
		case json.Unmarshal(tc, &s) == nil:
			out["tool_choice"] = j(s) // auto | none | required
		case json.Unmarshal(tc, &o) == nil && o.Type == "function" && o.Name != "":
			out["tool_choice"] = j(map[string]any{"type": "function", "function": map[string]any{"name": o.Name}})
		default:
			return nil, bad("unsupported tool_choice")
		}
	}
	var text struct {
		Format struct {
			Type   string          `json:"type"`
			Name   string          `json:"name"`
			Schema json.RawMessage `json:"schema"`
			Strict *bool           `json:"strict"`
		} `json:"format"`
	}
	if json.Unmarshal(r.Raw["text"], &text) == nil {
		switch text.Format.Type {
		case "json_object":
			out["response_format"] = j(map[string]any{"type": "json_object"})
		case "json_schema":
			js := map[string]any{"name": text.Format.Name, "schema": text.Format.Schema}
			if text.Format.Strict != nil {
				js["strict"] = *text.Format.Strict
			}
			out["response_format"] = j(map[string]any{"type": "json_schema", "json_schema": js})
		}
	}
	b, _ := json.Marshal(out)
	return chat.ParseChatRequest(b)
}
