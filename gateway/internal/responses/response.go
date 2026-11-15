package responses

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

func rawOr(raw json.RawMessage, def any) any {
	if isNull(raw) {
		return def
	}
	return raw
}

func usageJSON(u chat.Usage) map[string]any {
	return map[string]any{"input_tokens": u.PromptTokens, "output_tokens": u.CompletionTokens, "total_tokens": u.TotalTokens,
		"input_tokens_details":  map[string]any{"cached_tokens": u.CachedTokens},
		"output_tokens_details": map[string]any{"reasoning_tokens": 0}}
}

// baseResponse builds a Response object. Required SDK fields are always present; request settings are echoed.
func baseResponse(req *Request, id, model string, created int64, status string, output []any, usage *chat.Usage, incomplete string) map[string]any {
	format := rawOr(nil, map[string]any{"type": "text"})
	var t struct {
		Format json.RawMessage `json:"format"`
	}
	if json.Unmarshal(req.Raw["text"], &t) == nil && !isNull(t.Format) {
		format = t.Format
	}
	if output == nil {
		output = []any{}
	}
	r := map[string]any{
		"id": id, "object": "response", "created_at": created, "status": status, "model": model, "output": output,
		"error": nil, "incomplete_details": nil, "instructions": rawOr(req.Raw["instructions"], nil), "metadata": map[string]any{},
		"parallel_tool_calls": rawOr(req.Raw["parallel_tool_calls"], true), "tool_choice": rawOr(req.Raw["tool_choice"], "auto"),
		"tools": rawOr(req.Raw["tools"], []any{}), "temperature": rawOr(req.Raw["temperature"], nil), "top_p": rawOr(req.Raw["top_p"], nil),
		"max_output_tokens": rawOr(req.Raw["max_output_tokens"], nil), "previous_response_id": nil, "store": false,
		"text": map[string]any{"format": format}, "truncation": "disabled", "user": rawOr(req.Raw["user"], nil),
	}
	if incomplete != "" {
		r["incomplete_details"] = map[string]any{"reason": incomplete}
	}
	if usage != nil {
		r["usage"] = usageJSON(*usage)
	}
	return r
}

type toolCall struct {
	ID       string `json:"id"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

func statusFor(finish string) (status, incomplete string) {
	switch finish {
	case "length":
		return "incomplete", "max_output_tokens"
	case "content_filter":
		return "incomplete", "content_filter"
	}
	return "completed", ""
}

// FromChatResponse converts a canonical chat.completion body into a Responses object.
func FromChatResponse(chatBody []byte, req *Request, now time.Time) ([]byte, error) {
	var r struct {
		ID      string `json:"id"`
		Model   string `json:"model"`
		Choices []struct {
			Message struct {
				Content   *string    `json:"content"`
				Refusal   *string    `json:"refusal"`
				ToolCalls []toolCall `json:"tool_calls"`
			} `json:"message"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(chatBody, &r); err != nil {
		return nil, err
	}
	usage, err := chat.ParseUsage(chatBody)
	if err != nil {
		return nil, err
	}
	id := strings.TrimPrefix(r.ID, "chatcmpl-")
	if id == "" {
		id = "gw"
	}
	var output []any
	finish := "stop"
	if len(r.Choices) > 0 {
		c := r.Choices[0]
		finish = c.FinishReason
		text := ""
		if c.Message.Content != nil {
			text = *c.Message.Content
		} else if c.Message.Refusal != nil {
			text = *c.Message.Refusal
		}
		if text != "" {
			output = append(output, map[string]any{"id": "msg_" + id, "type": "message", "status": "completed", "role": "assistant",
				"content": []any{map[string]any{"type": "output_text", "text": text, "annotations": []any{}}}})
		}
		for _, tc := range c.Message.ToolCalls {
			args := tc.Function.Arguments
			if strings.TrimSpace(args) == "" {
				args = "{}"
			}
			output = append(output, map[string]any{"id": "fc_" + tc.ID, "type": "function_call", "status": "completed",
				"call_id": tc.ID, "name": tc.Function.Name, "arguments": args})
		}
	}
	status, incomplete := statusFor(finish)
	model := r.Model
	if model == "" {
		model = req.Model
	}
	return json.Marshal(baseResponse(req, "resp_"+id, model, now.Unix(), status, output, &usage, incomplete))
}

// ParseUsage reads usage from a Responses object (or from the `response` inside a stream event).
func ParseUsage(body []byte) (chat.Usage, bool) {
	var o struct {
		Usage    *usageIn `json:"usage"`
		Response *struct {
			Usage *usageIn `json:"usage"`
		} `json:"response"`
	}
	if json.Unmarshal(body, &o) != nil {
		return chat.Usage{}, false
	}
	u := o.Usage
	if u == nil && o.Response != nil {
		u = o.Response.Usage
	}
	if u == nil {
		return chat.Usage{}, false
	}
	total := u.Total
	if total == 0 {
		total = u.Input + u.Output
	}
	return chat.Usage{PromptTokens: u.Input, CompletionTokens: u.Output, TotalTokens: total, CachedTokens: u.Details.Cached}, true
}

type usageIn struct {
	Input   int `json:"input_tokens"`
	Output  int `json:"output_tokens"`
	Total   int `json:"total_tokens"`
	Details struct {
		Cached int `json:"cached_tokens"`
	} `json:"input_tokens_details"`
}
