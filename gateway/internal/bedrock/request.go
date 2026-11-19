// Package bedrock translates between the gateway's canonical (OpenAI chat) format and the Amazon Bedrock
// Converse API (POST /model/{modelId}/converse). Everything here is pure: no I/O.
//
// Converse is one uniform shape for every model family on Bedrock (Claude, Llama, Mistral, Nova ...):
// messages[].content[] blocks ({text}, {image}, {toolUse}, {toolResult}), a top-level system list,
// inferenceConfig and toolConfig. Known differences from OpenAI that this package handles:
//   - consecutive same-role messages are not allowed, so they are merged (tool results go into a user turn);
//   - tool_choice "none" does not exist: the tools are left out (unless the history already uses tools);
//   - response_format has no Converse equivalent and is ignored (see docs: limits).
package bedrock

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

func bad(format string, a ...any) error { return &chat.RequestError{Msg: fmt.Sprintf(format, a...)} }

func newID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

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

type block = map[string]any

// FromChatRequest converts the canonical request to a Converse body.
func FromChatRequest(req *chat.ChatRequest) (map[string]any, error) {
	var in []canonMsg
	if err := json.Unmarshal(req.Raw["messages"], &in); err != nil {
		return nil, bad("messages must be a list of {role, content} objects")
	}
	var n int
	if v, ok := req.Raw["n"]; ok && json.Unmarshal(v, &n) == nil && n > 1 {
		return nil, bad("n > 1 is not supported for this model")
	}

	var system []block
	var messages []map[string]any // {role, content: []block}
	usesTools := false
	push := func(role string, blocks ...block) {
		if len(blocks) == 0 {
			return
		}
		if k := len(messages); k > 0 && messages[k-1]["role"] == role {
			messages[k-1]["content"] = append(messages[k-1]["content"].([]block), blocks...)
			return
		}
		messages = append(messages, map[string]any{"role": role, "content": append([]block{}, blocks...)})
	}

	for i, m := range in {
		switch m.Role {
		case "system", "developer":
			t, err := textContent(m.Content)
			if err != nil {
				return nil, bad("messages.%d: %v", i, err)
			}
			if strings.TrimSpace(t) != "" {
				system = append(system, block{"text": t})
			}
		case "user":
			blocks, err := userBlocks(m.Content)
			if err != nil {
				return nil, bad("messages.%d: %v", i, err)
			}
			push("user", blocks...)
		case "assistant":
			var blocks []block
			t, err := textContent(m.Content)
			if err != nil {
				return nil, bad("messages.%d: %v", i, err)
			}
			if strings.TrimSpace(t) != "" { // Converse rejects blank text blocks
				blocks = append(blocks, block{"text": t})
			}
			for _, c := range m.ToolCalls {
				usesTools = true
				var input any = map[string]any{}
				if a := strings.TrimSpace(c.Function.Arguments); a != "" {
					var obj map[string]any
					if json.Unmarshal([]byte(a), &obj) == nil && obj != nil {
						input = obj
					}
				}
				blocks = append(blocks, block{"toolUse": map[string]any{"toolUseId": c.ID, "name": c.Function.Name, "input": input}})
			}
			push("assistant", blocks...)
		case "tool":
			if m.ToolCallID == "" {
				return nil, bad("messages.%d: tool message needs a tool_call_id", i)
			}
			usesTools = true
			t, err := textContent(m.Content)
			if err != nil {
				return nil, bad("messages.%d: %v", i, err)
			}
			if strings.TrimSpace(t) == "" {
				t = "(empty)" // a toolResult needs content
			}
			var obj map[string]any
			var content block
			if s := strings.TrimSpace(t); strings.HasPrefix(s, "{") && json.Unmarshal([]byte(s), &obj) == nil && obj != nil {
				content = block{"json": obj}
			} else {
				content = block{"text": t}
			}
			push("user", block{"toolResult": map[string]any{"toolUseId": m.ToolCallID, "content": []block{content}}})
		default:
			return nil, bad("messages.%d: unsupported role %q", i, m.Role)
		}
	}
	if len(messages) == 0 {
		return nil, bad("messages must contain at least one user or assistant message")
	}
	body := map[string]any{"messages": messages}
	if len(system) > 0 {
		body["system"] = system
	}

	inf := map[string]any{}
	for _, f := range []string{"max_completion_tokens", "max_tokens"} {
		var v int
		if raw, ok := req.Raw[f]; ok && json.Unmarshal(raw, &v) == nil && v > 0 {
			inf["maxTokens"] = v
			break
		}
	}
	if v, ok := req.Raw["temperature"]; ok && !isNull(v) {
		inf["temperature"] = v
	}
	if v, ok := req.Raw["top_p"]; ok && !isNull(v) {
		inf["topP"] = v
	}
	if v, ok := req.Raw["stop"]; ok {
		var one string
		var many []string
		switch {
		case json.Unmarshal(v, &one) == nil && one != "":
			inf["stopSequences"] = []string{one}
		case json.Unmarshal(v, &many) == nil && len(many) > 0:
			inf["stopSequences"] = many
		}
	}
	if len(inf) > 0 {
		body["inferenceConfig"] = inf
	}

	var tools []struct {
		Function struct {
			Name        string          `json:"name"`
			Description string          `json:"description"`
			Parameters  json.RawMessage `json:"parameters"`
		} `json:"function"`
	}
	if json.Unmarshal(req.Raw["tools"], &tools) == nil && len(tools) > 0 {
		choice := block{"auto": block{}}
		drop := false
		if tc, ok := req.Raw["tool_choice"]; ok {
			var s string
			var o struct {
				Function struct {
					Name string `json:"name"`
				} `json:"function"`
			}
			switch {
			case json.Unmarshal(tc, &s) == nil:
				switch s {
				case "required":
					choice = block{"any": block{}}
				case "none":
					drop = !usesTools // Converse has no "none": leave the tools out, unless the history needs toolConfig
				}
			case json.Unmarshal(tc, &o) == nil && o.Function.Name != "":
				choice = block{"tool": block{"name": o.Function.Name}}
			}
		}
		if !drop {
			var specs []block
			for _, t := range tools {
				schema := any(map[string]any{"type": "object", "properties": map[string]any{}})
				var params map[string]any
				if json.Unmarshal(t.Function.Parameters, &params) == nil && len(params) > 0 {
					schema = params
				}
				spec := map[string]any{"name": t.Function.Name, "inputSchema": map[string]any{"json": schema}}
				if t.Function.Description != "" {
					spec["description"] = t.Function.Description
				}
				specs = append(specs, block{"toolSpec": spec})
			}
			body["toolConfig"] = map[string]any{"tools": specs, "toolChoice": choice}
		}
	}
	if _, has := body["toolConfig"]; !has && usesTools {
		return nil, bad("the conversation contains tool calls or results but no tools are declared; Bedrock needs the tools list")
	}
	return body, nil
}

func isNull(v json.RawMessage) bool { return strings.TrimSpace(string(v)) == "null" }

func textContent(raw json.RawMessage) (string, error) {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" {
		return "", nil
	}
	if s[0] == '"' {
		var t string
		return t, json.Unmarshal(raw, &t)
	}
	var parts []struct{ Type, Text string }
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

var imageFormats = map[string]string{"image/png": "png", "image/jpeg": "jpeg", "image/jpg": "jpeg", "image/gif": "gif", "image/webp": "webp"}

func userBlocks(raw json.RawMessage) ([]block, error) {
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
		return []block{{"text": t}}, nil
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
	var out []block
	for _, p := range parts {
		switch p.Type {
		case "text":
			if strings.TrimSpace(p.Text) != "" {
				out = append(out, block{"text": p.Text})
			}
		case "image_url":
			rest, ok := strings.CutPrefix(p.ImageURL.URL, "data:")
			if !ok {
				return nil, bad("Bedrock needs base64 image data (data: URLs); http(s) image URLs are not supported for this model")
			}
			meta, data, found := strings.Cut(rest, ",")
			media, enc, _ := strings.Cut(meta, ";")
			format := imageFormats[strings.ToLower(media)]
			if !found || enc != "base64" || format == "" {
				return nil, bad("image data URLs must be base64 encoded PNG, JPEG, GIF or WebP")
			}
			out = append(out, block{"image": map[string]any{"format": format, "source": map[string]any{"bytes": data}}})
		default:
			return nil, bad("content part type %q is not supported for this model", p.Type)
		}
	}
	return out, nil
}
