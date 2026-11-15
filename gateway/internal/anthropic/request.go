// Package anthropic holds the Anthropic Messages wire format and the translation between it and
// the gateway's canonical (OpenAI chat) format. Everything here is pure: no I/O.
package anthropic

import (
	"encoding/json"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

// MessagesRequest keeps the raw body so an Anthropic-format request sent to an Anthropic provider
// goes through untouched (prompt caching, thinking, betas ...).
type MessagesRequest struct {
	Raw       map[string]json.RawMessage
	Model     string
	Stream    bool
	MaxTokens int
}

func ParseMessagesRequest(body []byte) (*MessagesRequest, error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil || raw == nil {
		return nil, &chat.RequestError{Msg: "Request body must be a valid JSON object."}
	}
	r := &MessagesRequest{Raw: raw}
	if v, ok := raw["model"]; !ok || json.Unmarshal(v, &r.Model) != nil || r.Model == "" {
		return nil, &chat.RequestError{Msg: "model: Field required", Param: "model"}
	}
	var msgs []json.RawMessage
	if v, ok := raw["messages"]; !ok || json.Unmarshal(v, &msgs) != nil || len(msgs) == 0 {
		return nil, &chat.RequestError{Msg: "messages: Field required and must be a non-empty list", Param: "messages"}
	}
	if v, ok := raw["max_tokens"]; !ok || json.Unmarshal(v, &r.MaxTokens) != nil || r.MaxTokens <= 0 {
		return nil, &chat.RequestError{Msg: "max_tokens: Field required and must be a positive integer", Param: "max_tokens"}
	}
	if v, ok := raw["stream"]; ok {
		if err := json.Unmarshal(v, &r.Stream); err != nil {
			return nil, &chat.RequestError{Msg: "stream: Input should be a valid boolean", Param: "stream"}
		}
	}
	return r, nil
}

// Body returns the request JSON with the model replaced by the provider's model id.
func (r *MessagesRequest) Body(model string) []byte {
	out := make(map[string]json.RawMessage, len(r.Raw))
	for k, v := range r.Raw {
		out[k] = v
	}
	m, _ := json.Marshal(model)
	out["model"] = m
	b, _ := json.Marshal(out)
	return b
}

// ParseUsage reads token usage from an Anthropic message and normalizes it to the canonical
// meaning: PromptTokens includes cache reads and writes (Anthropic's input_tokens excludes them).
func ParseUsage(body []byte) (chat.Usage, error) {
	var m struct {
		Usage *struct {
			Input         int `json:"input_tokens"`
			Output        int `json:"output_tokens"`
			CacheRead     int `json:"cache_read_input_tokens"`
			CacheCreation int `json:"cache_creation_input_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(body, &m); err != nil {
		return chat.Usage{}, err
	}
	if m.Usage == nil {
		return chat.Usage{}, errNoUsage
	}
	u := m.Usage
	p := u.Input + u.CacheRead + u.CacheCreation
	return chat.Usage{PromptTokens: p, CompletionTokens: u.Output, TotalTokens: p + u.Output,
		CachedTokens: u.CacheRead, CacheCreationTokens: u.CacheCreation}, nil
}

// ParseCountTokensRequest parses a /v1/messages/count_tokens request. It is a Messages request
// WITHOUT the mandatory max_tokens (the counting API takes model, messages, system, tools, ...).
func ParseCountTokensRequest(body []byte) (*MessagesRequest, error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil || raw == nil {
		return nil, &chat.RequestError{Msg: "Request body must be a valid JSON object."}
	}
	if _, has := raw["max_tokens"]; !has { // lets the shared parser's check pass; never sent upstream
		raw["max_tokens"] = json.RawMessage("1")
		body, _ = json.Marshal(raw)
	}
	r, err := ParseMessagesRequest(body)
	if err != nil {
		return nil, err
	}
	r.Stream = false
	return r, nil
}

// CountBody is the body for Anthropic's count_tokens API: generation-only fields are removed
// (the API rejects unknown inputs) and the model is replaced by the provider's id.
func (r *MessagesRequest) CountBody(model string) []byte {
	out := map[string]json.RawMessage{}
	for _, k := range []string{"messages", "system", "tools", "tool_choice", "thinking", "mcp_servers"} {
		if v, ok := r.Raw[k]; ok {
			out[k] = v
		}
	}
	m, _ := json.Marshal(model)
	out["model"] = m
	b, _ := json.Marshal(out)
	return b
}
