// Package gemini translates between the gateway's canonical (OpenAI chat) format and the Google
// Gemini generateContent API. Everything here is pure: no I/O.
package gemini

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

func bad(format string, a ...any) error { return &chat.RequestError{Msg: fmt.Sprintf(format, a...)} }

func newCallID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return "call_" + hex.EncodeToString(b)
}

type canonMsg struct {
	Role       string          `json:"role"`
	Content    json.RawMessage `json:"content"`
	Name       string          `json:"name"`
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

// FromChatRequest converts the canonical request to a Gemini generateContent body.
func FromChatRequest(req *chat.ChatRequest) (map[string]any, error) {
	var in []canonMsg
	if err := json.Unmarshal(req.Raw["messages"], &in); err != nil {
		return nil, bad("messages must be a list of {role, content} objects")
	}
	var n int
	if v, ok := req.Raw["n"]; ok && json.Unmarshal(v, &n) == nil && n > 1 {
		return nil, bad("n > 1 is not supported for this model")
	}

	var system []string
	var contents []map[string]any // {role, parts: []map}
	push := func(role string, parts ...map[string]any) {
		if len(parts) == 0 {
			return
		}
		if k := len(contents); k > 0 && contents[k-1]["role"] == role {
			contents[k-1]["parts"] = append(contents[k-1]["parts"].([]map[string]any), parts...)
			return
		}
		contents = append(contents, map[string]any{"role": role, "parts": append([]map[string]any{}, parts...)})
	}
	callName := map[string]string{} // tool_call id -> function name (Gemini's functionResponse needs the name)

	for i, m := range in {
		switch m.Role {
		case "system", "developer":
			t, err := textContent(m.Content)
			if err != nil {
				return nil, bad("messages.%d: %v", i, err)
			}
			if strings.TrimSpace(t) != "" {
				system = append(system, t)
			}
		case "user":
			parts, err := userParts(m.Content)
			if err != nil {
				return nil, bad("messages.%d: %v", i, err)
			}
			push("user", parts...)
		case "assistant":
			var parts []map[string]any
			if t, err := textContent(m.Content); err != nil {
				return nil, bad("messages.%d: %v", i, err)
			} else if strings.TrimSpace(t) != "" {
				parts = append(parts, map[string]any{"text": t})
			}
			for _, c := range m.ToolCalls {
				callName[c.ID] = c.Function.Name
				var args any = map[string]any{}
				if a := strings.TrimSpace(c.Function.Arguments); a != "" {
					if json.Unmarshal([]byte(a), &args) != nil {
						args = map[string]any{}
					}
				}
				parts = append(parts, map[string]any{"functionCall": map[string]any{"name": c.Function.Name, "args": args}})
			}
			push("model", parts...)
		case "tool":
			name := callName[m.ToolCallID]
			if name == "" {
				name = m.Name
			}
			if name == "" {
				return nil, bad("messages.%d: tool message references unknown tool_call_id %q", i, m.ToolCallID)
			}
			t, err := textContent(m.Content)
			if err != nil {
				return nil, bad("messages.%d: %v", i, err)
			}
			var resp map[string]any
			if json.Unmarshal([]byte(t), &resp) != nil || resp == nil { // Gemini wants an object
				resp = map[string]any{"result": t}
			}
			push("user", map[string]any{"functionResponse": map[string]any{"name": name, "response": resp}})
		default:
			return nil, bad("messages.%d: unsupported role %q", i, m.Role)
		}
	}
	body := map[string]any{"contents": contents}
	if len(system) > 0 {
		body["systemInstruction"] = map[string]any{"parts": []map[string]any{{"text": strings.Join(system, "\n\n")}}}
	}

	gen := map[string]any{}
	for _, f := range []string{"max_completion_tokens", "max_tokens"} {
		var v int
		if raw, ok := req.Raw[f]; ok && json.Unmarshal(raw, &v) == nil && v > 0 {
			gen["maxOutputTokens"] = v
			break
		}
	}
	if v, ok := req.Raw["temperature"]; ok {
		gen["temperature"] = v
	}
	if v, ok := req.Raw["top_p"]; ok {
		gen["topP"] = v
	}
	if v, ok := req.Raw["stop"]; ok {
		var one string
		var many []string
		switch {
		case json.Unmarshal(v, &one) == nil && one != "":
			gen["stopSequences"] = []string{one}
		case json.Unmarshal(v, &many) == nil && len(many) > 0:
			gen["stopSequences"] = many
		}
	}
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
				gen["responseMimeType"] = "application/json"
			case "json_schema":
				gen["responseMimeType"] = "application/json"
				var sch any
				if json.Unmarshal(f.JSONSchema.Schema, &sch) == nil {
					gen["responseSchema"] = SanitizeSchema(sch)
				}
			}
		}
	}
	if len(gen) > 0 {
		body["generationConfig"] = gen
	}

	var tools []struct {
		Function struct {
			Name        string          `json:"name"`
			Description string          `json:"description"`
			Parameters  json.RawMessage `json:"parameters"`
		} `json:"function"`
	}
	if json.Unmarshal(req.Raw["tools"], &tools) == nil && len(tools) > 0 {
		var decls []map[string]any
		for _, t := range tools {
			d := map[string]any{"name": t.Function.Name}
			if t.Function.Description != "" {
				d["description"] = t.Function.Description
			}
			var params any
			if json.Unmarshal(t.Function.Parameters, &params) == nil {
				if m, ok := params.(map[string]any); ok && len(m) > 0 {
					if props, _ := m["properties"].(map[string]any); !(m["type"] == "object" && len(props) == 0) {
						d["parameters"] = SanitizeSchema(params)
					}
				}
			}
			decls = append(decls, d)
		}
		body["tools"] = []map[string]any{{"functionDeclarations": decls}}

		cfg := map[string]any{"mode": "AUTO"}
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
					cfg["mode"] = "ANY"
				case "none":
					cfg["mode"] = "NONE"
				}
			case json.Unmarshal(tc, &o) == nil && o.Function.Name != "":
				cfg = map[string]any{"mode": "ANY", "allowedFunctionNames": []string{o.Function.Name}}
			}
		}
		body["toolConfig"] = map[string]any{"functionCallingConfig": cfg}
	}
	return body, nil
}

// SanitizeSchema removes JSON-Schema keywords Gemini's OpenAPI subset rejects.
func SanitizeSchema(v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			switch k {
			case "$schema", "additionalProperties", "strict", "$id", "default", "examples":
				continue
			}
			out[k] = SanitizeSchema(val)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i := range x {
			out[i] = SanitizeSchema(x[i])
		}
		return out
	}
	return v
}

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

func userParts(raw json.RawMessage) ([]map[string]any, error) {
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
		return []map[string]any{{"text": t}}, nil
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
	var out []map[string]any
	for _, p := range parts {
		switch p.Type {
		case "text":
			if strings.TrimSpace(p.Text) != "" {
				out = append(out, map[string]any{"text": p.Text})
			}
		case "image_url":
			rest, ok := strings.CutPrefix(p.ImageURL.URL, "data:")
			if !ok {
				return nil, bad("Gemini needs base64 image data (data: URLs); http(s) image URLs are not supported for this model")
			}
			meta, data, found := strings.Cut(rest, ",")
			media, enc, _ := strings.Cut(meta, ";")
			if !found || enc != "base64" || media == "" {
				return nil, bad("image data URLs must be base64 encoded")
			}
			out = append(out, map[string]any{"inlineData": map[string]any{"mimeType": media, "data": data}})
		default:
			return nil, bad("content part type %q is not supported for this model", p.Type)
		}
	}
	return out, nil
}
