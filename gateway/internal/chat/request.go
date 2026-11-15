// Package chat holds the gateway's canonical chat request (OpenAI chat-completions shape).
// Requests keep their raw JSON so unknown/new provider fields pass through untouched; only the
// fields the gateway needs are parsed.
package chat

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
)

// RequestError is a client-side problem with the request body (HTTP 400).
type RequestError struct{ Msg, Param string }

func (e *RequestError) Error() string { return e.Msg }

type ChatRequest struct {
	Raw    map[string]json.RawMessage
	Model  string
	Stream bool
}

type Usage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
	TotalTokens      int `json:"total_tokens"`
	// PromptTokens always INCLUDES the two cache fields below (OpenAI semantics). Providers whose
	// native usage excludes them (Anthropic) are normalized by their adapter.
	CachedTokens        int `json:"-"` // prompt tokens read from the provider's prompt cache
	CacheCreationTokens int `json:"-"` // prompt tokens written to the cache (Anthropic only)
}

func ParseChatRequest(body []byte) (*ChatRequest, error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil || raw == nil {
		return nil, &RequestError{Msg: "We could not parse the JSON body of your request. Expected a JSON object."}
	}
	r := &ChatRequest{Raw: raw}
	if v, ok := raw["model"]; !ok || json.Unmarshal(v, &r.Model) != nil || r.Model == "" {
		return nil, &RequestError{Msg: "you must provide a model parameter", Param: "model"}
	}
	var msgs []json.RawMessage
	if v, ok := raw["messages"]; !ok || json.Unmarshal(v, &msgs) != nil || len(msgs) == 0 {
		return nil, &RequestError{Msg: "'messages' is a required property and must be a non-empty array", Param: "messages"}
	}
	if v, ok := raw["stream"]; ok {
		if err := json.Unmarshal(v, &r.Stream); err != nil {
			return nil, &RequestError{Msg: "'stream' must be a boolean", Param: "stream"}
		}
	}
	return r, nil
}

// Body returns the request JSON with the model replaced (e.g. by the provider's own model id).
func (r *ChatRequest) Body(model string) []byte {
	return r.BodyWith(model, nil)
}

// BodyWith also applies field edits: a nil value deletes the field, otherwise it is set.
func (r *ChatRequest) BodyWith(model string, edits map[string]json.RawMessage) []byte {
	out := make(map[string]json.RawMessage, len(r.Raw)+len(edits))
	for k, v := range r.Raw {
		out[k] = v
	}
	m, _ := json.Marshal(model)
	out["model"] = m
	for k, v := range edits {
		if v == nil {
			delete(out, k)
		} else {
			out[k] = v
		}
	}
	b, _ := json.Marshal(out)
	return b
}

func (r *ChatRequest) Has(field string) bool {
	v, ok := r.Raw[field]
	return ok && !bytes.Equal(bytes.TrimSpace(v), []byte("null"))
}

// HasTools is true when the caller declared tools/functions.
func (r *ChatRequest) HasTools() bool {
	for _, f := range []string{"tools", "functions"} {
		var arr []json.RawMessage
		if v, ok := r.Raw[f]; ok && json.Unmarshal(v, &arr) == nil && len(arr) > 0 {
			return true
		}
	}
	return false
}

// HasImages is true when any message carries an image content part.
func (r *ChatRequest) HasImages() bool {
	var msgs []struct {
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(r.Raw["messages"], &msgs) != nil {
		return false
	}
	for _, m := range msgs {
		var parts []struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(m.Content, &parts) != nil {
			continue // plain string content
		}
		for _, p := range parts {
			if p.Type == "image_url" || p.Type == "image" || p.Type == "input_image" {
				return true
			}
		}
	}
	return false
}

// ParseUsage extracts token usage from an OpenAI-shaped response body.
func ParseUsage(body []byte) (Usage, error) {
	var resp struct {
		Usage *struct {
			Usage
			Details struct {
				Cached int `json:"cached_tokens"`
			} `json:"prompt_tokens_details"`
			DeepSeekHit int `json:"prompt_cache_hit_tokens"` // DeepSeek's name for cached prompt tokens
		} `json:"usage"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return Usage{}, fmt.Errorf("decode response: %w", err)
	}
	if resp.Usage == nil {
		return Usage{}, errors.New("response has no usage")
	}
	u := resp.Usage.Usage
	u.CachedTokens = resp.Usage.Details.Cached
	if u.CachedTokens == 0 {
		u.CachedTokens = resp.Usage.DeepSeekHit
	}
	if u.TotalTokens == 0 {
		u.TotalTokens = u.PromptTokens + u.CompletionTokens
	}
	return u, nil
}

// WantsStreamUsage reports whether the caller asked for a final usage chunk
// (stream_options.include_usage). The gateway always asks upstream (it needs usage to bill) and
// drops the extra chunk when the caller did not ask for it.
func (r *ChatRequest) WantsStreamUsage() bool {
	var so struct {
		IncludeUsage bool `json:"include_usage"`
	}
	return json.Unmarshal(r.Raw["stream_options"], &so) == nil && so.IncludeUsage
}

// BodyError reports a provider-style error object inside a response body or stream chunk
// ({"error":{"code":..,"message":..}}). OpenRouter delivers some failures this way, with HTTP 200.
// code is the numeric HTTP-like code when present (0 otherwise).
func BodyError(body []byte) (code int, msg string, ok bool) {
	var p struct {
		Error *struct {
			Code    any    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &p) != nil || p.Error == nil {
		return 0, "", false
	}
	if f, isNum := p.Error.Code.(float64); isNum {
		code = int(f)
	}
	return code, p.Error.Message, true
}

// EmbeddingsRequest is an OpenAI-style embeddings request (raw fields preserved).
type EmbeddingsRequest struct {
	Raw   map[string]json.RawMessage
	Model string
}

func ParseEmbeddingsRequest(body []byte) (*EmbeddingsRequest, error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil || raw == nil {
		return nil, &RequestError{Msg: "We could not parse the JSON body of your request. Expected a JSON object."}
	}
	r := &EmbeddingsRequest{Raw: raw}
	if v, ok := raw["model"]; !ok || json.Unmarshal(v, &r.Model) != nil || r.Model == "" {
		return nil, &RequestError{Msg: "you must provide a model parameter", Param: "model"}
	}
	in := bytes.TrimSpace(raw["input"])
	empty := len(in) == 0 || string(in) == "null" || string(in) == `""` || string(in) == "[]"
	if empty {
		return nil, &RequestError{Msg: "'input' is required and must be a non-empty string or array", Param: "input"}
	}
	return r, nil
}

// Body returns the request JSON with the model replaced by the provider's own model id.
func (r *EmbeddingsRequest) Body(model string) []byte {
	out := make(map[string]json.RawMessage, len(r.Raw))
	for k, v := range r.Raw {
		out[k] = v
	}
	m, _ := json.Marshal(model)
	out["model"] = m
	b, _ := json.Marshal(out)
	return b
}
