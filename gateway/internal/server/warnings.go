package server

import (
	"encoding/json"
	"fmt"
)

// outputLimitWarning returns a plain-words warning when a successful answer is EMPTY because the output limit was reached before the
// model wrote any text. This happens with reasoning models: the hidden thinking is counted in the output limit, so a small max_tokens can
// be used up entirely by it (found in R1: HTTP 200, finish_reason "length", empty content, and a bill). Returns "" when there is nothing to warn about.
// Only non-streaming answers can carry it: a stream has already sent its headers when the end is known.
func outputLimitWarning(api string, body []byte) string {
	switch api {
	case "openai":
		var r struct {
			Choices []struct {
				FinishReason string `json:"finish_reason"`
				Message      struct {
					Content   json.RawMessage `json:"content"`
					ToolCalls []any           `json:"tool_calls"`
				} `json:"message"`
			} `json:"choices"`
			Usage struct {
				Details struct {
					Reasoning int `json:"reasoning_tokens"`
				} `json:"completion_tokens_details"`
				Completion int `json:"completion_tokens"`
			} `json:"usage"`
		}
		if json.Unmarshal(body, &r) != nil || len(r.Choices) == 0 {
			return ""
		}
		c := r.Choices[0]
		if c.FinishReason != "length" || len(c.Message.ToolCalls) > 0 || !emptyJSONText(c.Message.Content) {
			return ""
		}
		return limitMessage("max_tokens (or max_completion_tokens)", r.Usage.Details.Reasoning, r.Usage.Completion)
	case "anthropic":
		var r struct {
			StopReason string `json:"stop_reason"`
			Content    []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
			Usage struct {
				Output int `json:"output_tokens"`
			} `json:"usage"`
		}
		if json.Unmarshal(body, &r) != nil || r.StopReason != "max_tokens" {
			return ""
		}
		for _, b := range r.Content {
			if b.Type != "text" || b.Text != "" { // a tool call or any text means the answer is not empty
				return ""
			}
		}
		return limitMessage("max_tokens", 0, r.Usage.Output)
	case "responses":
		var r struct {
			Status            string `json:"status"`
			IncompleteDetails struct {
				Reason string `json:"reason"`
			} `json:"incomplete_details"`
			Output []struct {
				Type    string `json:"type"`
				Content []struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"output"`
			Usage struct {
				Output  int `json:"output_tokens"`
				Details struct {
					Reasoning int `json:"reasoning_tokens"`
				} `json:"output_tokens_details"`
			} `json:"usage"`
		}
		if json.Unmarshal(body, &r) != nil || r.Status != "incomplete" || r.IncompleteDetails.Reason != "max_output_tokens" {
			return ""
		}
		for _, o := range r.Output {
			if o.Type == "function_call" {
				return ""
			}
			for _, c := range o.Content {
				if c.Text != "" {
					return ""
				}
			}
		}
		return limitMessage("max_output_tokens", r.Usage.Details.Reasoning, r.Usage.Output)
	}
	return ""
}

// emptyJSONText: the content field is missing, null or an empty string.
func emptyJSONText(raw json.RawMessage) bool {
	if len(raw) == 0 || string(raw) == "null" {
		return true
	}
	var s string
	return json.Unmarshal(raw, &s) == nil && s == ""
}

func limitMessage(param string, reasoning, output int) string {
	if reasoning > 0 {
		return fmt.Sprintf("The reply is empty: the model used all %d output tokens on reasoning before it wrote any text. Raise %s to 400 or more, or turn reasoning off (reasoning_effort: none).", reasoning, param)
	}
	if output > 0 {
		return fmt.Sprintf("The reply is empty: the output limit (%d tokens) was reached before the model wrote any text. Raise %s.", output, param)
	}
	return fmt.Sprintf("The reply is empty: the output limit was reached before the model wrote any text. Raise %s.", param)
}
