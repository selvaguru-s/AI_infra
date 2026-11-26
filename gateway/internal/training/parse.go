package training

import (
	"encoding/json"
	"strings"
)

// ---------------------------------------------------------------- requests -> messages

// /v1/chat/completions
func parseChatRequest(body []byte) ([]Message, string) {
	var req struct {
		Messages []struct {
			Role       string          `json:"role"`
			Content    json.RawMessage `json:"content"`
			ToolCalls  json.RawMessage `json:"tool_calls"`
			ToolCallID string          `json:"tool_call_id"`
		} `json:"messages"`
		Tools     json.RawMessage `json:"tools"`
		Functions json.RawMessage `json:"functions"`
		N         *int            `json:"n"`
	}
	if json.Unmarshal(body, &req) != nil || len(req.Messages) == 0 {
		return nil, SkipParse
	}
	if isNonEmptyJSON(req.Tools) || isNonEmptyJSON(req.Functions) {
		return nil, SkipTools
	}
	if req.N != nil && *req.N > 1 {
		return nil, SkipMulti
	}
	var out []Message
	for _, m := range req.Messages {
		role := m.Role
		if role == "developer" {
			role = "system"
		}
		if role == "tool" || role == "function" || isNonEmptyJSON(m.ToolCalls) || m.ToolCallID != "" {
			return nil, SkipTools
		}
		if !isRole(role) {
			return nil, SkipParse
		}
		text, nonText, tool := textOf(m.Content, "text")
		if tool {
			return nil, SkipTools
		}
		if nonText {
			return nil, SkipNonText
		}
		out = append(out, Message{Role: role, Content: text})
	}
	return out, ""
}

// /v1/messages (the Anthropic format)
func parseMessagesRequest(body []byte) ([]Message, string) {
	var req struct {
		System   json.RawMessage `json:"system"`
		Messages []struct {
			Role    string          `json:"role"`
			Content json.RawMessage `json:"content"`
		} `json:"messages"`
		Tools json.RawMessage `json:"tools"`
	}
	if json.Unmarshal(body, &req) != nil || len(req.Messages) == 0 {
		return nil, SkipParse
	}
	if isNonEmptyJSON(req.Tools) {
		return nil, SkipTools
	}
	var out []Message
	if isNonEmptyJSON(req.System) {
		text, nonText, tool := textOf(req.System, "text")
		if tool || nonText {
			return nil, SkipNonText
		}
		out = append(out, Message{Role: "system", Content: text})
	}
	for _, m := range req.Messages {
		if m.Role != "user" && m.Role != "assistant" {
			return nil, SkipParse
		}
		text, nonText, tool := textOf(m.Content, "text")
		if tool {
			return nil, SkipTools
		}
		if nonText {
			return nil, SkipNonText
		}
		out = append(out, Message{Role: m.Role, Content: text})
	}
	return out, ""
}

// /v1/responses
func parseResponsesRequest(body []byte) ([]Message, string) {
	var req struct {
		Instructions string          `json:"instructions"`
		Input        json.RawMessage `json:"input"`
		Tools        json.RawMessage `json:"tools"`
	}
	if json.Unmarshal(body, &req) != nil {
		return nil, SkipParse
	}
	if isNonEmptyJSON(req.Tools) {
		return nil, SkipTools
	}
	var out []Message
	if strings.TrimSpace(req.Instructions) != "" {
		out = append(out, Message{Role: "system", Content: req.Instructions})
	}
	in := trimRaw(req.Input)
	if len(in) == 0 {
		return nil, SkipParse
	}
	if in[0] == '"' {
		var s string
		if json.Unmarshal(in, &s) != nil {
			return nil, SkipParse
		}
		return append(out, Message{Role: "user", Content: s}), ""
	}
	var items []struct {
		Type    string          `json:"type"`
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(in, &items) != nil || len(items) == 0 {
		return nil, SkipParse
	}
	for _, it := range items {
		if it.Type != "" && it.Type != "message" {
			if strings.Contains(it.Type, "call") || strings.Contains(it.Type, "tool") {
				return nil, SkipTools
			}
			return nil, SkipNonText
		}
		role := it.Role
		if role == "developer" {
			role = "system"
		}
		if !isRole(role) {
			return nil, SkipParse
		}
		text, nonText, tool := textOf(it.Content, "input_text", "output_text", "text")
		if tool {
			return nil, SkipTools
		}
		if nonText {
			return nil, SkipNonText
		}
		out = append(out, Message{Role: role, Content: text})
	}
	return out, ""
}

// ---------------------------------------------------------------- answers (not streamed)

func parseChatAnswer(body []byte) (string, string) {
	var resp struct {
		Choices []struct {
			Message struct {
				Content   json.RawMessage `json:"content"`
				ToolCalls json.RawMessage `json:"tool_calls"`
			} `json:"message"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
	}
	if json.Unmarshal(body, &resp) != nil || len(resp.Choices) == 0 {
		return "", SkipParse
	}
	if len(resp.Choices) > 1 {
		return "", SkipMulti
	}
	c := resp.Choices[0]
	if isNonEmptyJSON(c.Message.ToolCalls) || c.FinishReason == "tool_calls" || c.FinishReason == "function_call" {
		return "", SkipTools
	}
	if skip := finishSkip(c.FinishReason); skip != "" {
		return "", skip
	}
	text, nonText, _ := textOf(c.Message.Content, "text")
	if nonText {
		return "", SkipNonText
	}
	return text, ""
}

func parseMessagesAnswer(body []byte) (string, string) {
	var resp struct {
		Content    json.RawMessage `json:"content"`
		StopReason string          `json:"stop_reason"`
	}
	if json.Unmarshal(body, &resp) != nil {
		return "", SkipParse
	}
	if resp.StopReason == "tool_use" {
		return "", SkipTools
	}
	if skip := finishSkip(resp.StopReason); skip != "" {
		return "", skip
	}
	text, nonText, tool := textOf(resp.Content, "text")
	if tool {
		return "", SkipTools
	}
	if nonText {
		return "", SkipNonText
	}
	return text, ""
}

func parseResponsesAnswer(body []byte) (string, string) {
	var resp struct {
		Status string `json:"status"`
		Output []struct {
			Type    string          `json:"type"`
			Content json.RawMessage `json:"content"`
		} `json:"output"`
	}
	if json.Unmarshal(body, &resp) != nil {
		return "", SkipParse
	}
	if resp.Status != "" && resp.Status != "completed" {
		return "", SkipTruncated
	}
	var b strings.Builder
	for _, o := range resp.Output {
		switch {
		case o.Type == "message":
			text, nonText, _ := textOf(o.Content, "output_text", "text")
			if nonText {
				return "", SkipNonText
			}
			b.WriteString(text)
		case o.Type == "reasoning":
			// hidden thinking is not part of the answer
		case strings.Contains(o.Type, "call") || strings.Contains(o.Type, "tool"):
			return "", SkipTools
		default:
			return "", SkipNonText
		}
	}
	return b.String(), ""
}

// finishSkip maps a finish/stop reason that is not a clean end to a skip reason.
func finishSkip(reason string) string {
	switch reason {
	case "", "stop", "end_turn", "stop_sequence", "completed":
		return ""
	case "length", "max_tokens", "max_output_tokens", "model_context_window_exceeded":
		return SkipTruncated
	case "content_filter", "refusal":
		return SkipFiltered
	}
	return SkipIncomplete
}

// ---------------------------------------------------------------- answers (streamed): the captured bytes are the SSE the caller received

func parseChatStream(b []byte) (string, string) {
	var text strings.Builder
	finish, done := "", false
	for _, ev := range sseEvents(b) {
		if ev[1] == "[DONE]" {
			done = true
			continue
		}
		var ch struct {
			Choices []struct {
				Delta struct {
					Content   json.RawMessage `json:"content"`
					ToolCalls json.RawMessage `json:"tool_calls"`
				} `json:"delta"`
				FinishReason string `json:"finish_reason"`
			} `json:"choices"`
			Error json.RawMessage `json:"error"`
		}
		if json.Unmarshal([]byte(ev[1]), &ch) != nil {
			return "", SkipParse
		}
		if isNonEmptyJSON(ch.Error) {
			return "", SkipIncomplete
		}
		for _, c := range ch.Choices {
			if isNonEmptyJSON(c.Delta.ToolCalls) {
				return "", SkipTools
			}
			if s, nonText, _ := textOf(c.Delta.Content, "text"); !nonText {
				text.WriteString(s)
			}
			if c.FinishReason != "" {
				finish = c.FinishReason
			}
		}
	}
	if !done && finish == "" {
		return "", SkipIncomplete
	}
	if finish == "tool_calls" || finish == "function_call" {
		return "", SkipTools
	}
	if finish == "" {
		return "", SkipIncomplete
	}
	if skip := finishSkip(finish); skip != "" {
		return "", skip
	}
	return text.String(), ""
}

func parseMessagesStream(b []byte) (string, string) {
	var text strings.Builder
	stop, ended := "", false
	for _, ev := range sseEvents(b) {
		var d struct {
			Type         string `json:"type"`
			ContentBlock struct {
				Type string `json:"type"`
			} `json:"content_block"`
			Delta struct {
				Type       string `json:"type"`
				Text       string `json:"text"`
				StopReason string `json:"stop_reason"`
			} `json:"delta"`
		}
		name := ev[0]
		if ev[1] != "" && json.Unmarshal([]byte(ev[1]), &d) != nil {
			return "", SkipParse
		}
		if name == "" {
			name = d.Type
		}
		switch name {
		case "error":
			return "", SkipIncomplete
		case "content_block_start":
			if d.ContentBlock.Type == "tool_use" || d.ContentBlock.Type == "server_tool_use" {
				return "", SkipTools
			}
			if d.ContentBlock.Type != "text" && d.ContentBlock.Type != "thinking" {
				return "", SkipNonText
			}
		case "content_block_delta":
			switch d.Delta.Type {
			case "text_delta":
				text.WriteString(d.Delta.Text)
			case "input_json_delta":
				return "", SkipTools
			}
		case "message_delta":
			if d.Delta.StopReason != "" {
				stop = d.Delta.StopReason
			}
		case "message_stop":
			ended = true
		}
	}
	if !ended || stop == "" {
		return "", SkipIncomplete
	}
	if stop == "tool_use" {
		return "", SkipTools
	}
	if skip := finishSkip(stop); skip != "" {
		return "", skip
	}
	return text.String(), ""
}

func parseResponsesStream(b []byte) (string, string) {
	var text strings.Builder
	completed := false
	for _, ev := range sseEvents(b) {
		if ev[1] == "" || ev[1] == "[DONE]" {
			continue
		}
		var d struct {
			Type  string `json:"type"`
			Delta string `json:"delta"`
			Item  struct {
				Type string `json:"type"`
			} `json:"item"`
		}
		if json.Unmarshal([]byte(ev[1]), &d) != nil {
			return "", SkipParse
		}
		t := d.Type
		if t == "" {
			t = ev[0]
		}
		switch t {
		case "response.output_text.delta":
			text.WriteString(d.Delta)
		case "response.output_item.added", "response.output_item.done":
			if strings.Contains(d.Item.Type, "call") || strings.Contains(d.Item.Type, "tool") {
				return "", SkipTools
			}
		case "response.completed":
			completed = true
		case "response.incomplete":
			return "", SkipTruncated
		case "response.failed", "error":
			return "", SkipIncomplete
		}
	}
	if !completed {
		return "", SkipIncomplete
	}
	return text.String(), ""
}
