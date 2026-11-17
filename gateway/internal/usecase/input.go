package usecase

import (
	"encoding/json"
	"strings"
)

// Input is what the classifier looks at. It never carries a customer's text beyond what is needed here and nothing is stored.
type Input struct {
	OrgID          string
	SystemHash     string // hash of the system prompt (module 3.1a): agents reuse one system prompt, so the label is cached by it
	User           string // the last user message (text parts joined)
	Turns          int    // number of messages in the conversation
	HasTools       bool
	HasImages      bool
	ResponseFormat string // "", "json_object" or "json_schema"
	Text           string // the whole conversation text (difficulty looks at it); user messages only when long
	MaxTokens      int
}

const maxText = 20000

// InputFromChat reads a chat completions request body. Unparseable bodies give an empty Input (classified "other").
func InputFromChat(body []byte) Input {
	var req struct {
		Messages []struct {
			Role    string          `json:"role"`
			Content json.RawMessage `json:"content"`
		} `json:"messages"`
		Tools          []json.RawMessage `json:"tools"`
		Functions      []json.RawMessage `json:"functions"`
		ResponseFormat struct {
			Type string `json:"type"`
		} `json:"response_format"`
		MaxTokens           int `json:"max_tokens"`
		MaxCompletionTokens int `json:"max_completion_tokens"`
	}
	if json.Unmarshal(body, &req) != nil {
		return Input{}
	}
	in := Input{HasTools: len(req.Tools) > 0 || len(req.Functions) > 0, Turns: len(req.Messages), MaxTokens: max(req.MaxTokens, req.MaxCompletionTokens)}
	if rf := req.ResponseFormat.Type; rf == "json_object" || rf == "json_schema" {
		in.ResponseFormat = rf
	}
	var all []string
	for _, m := range req.Messages {
		text, image := contentText(m.Content)
		if image {
			in.HasImages = true
		}
		if m.Role == "user" {
			in.User = text
		}
		if m.Role == "user" || m.Role == "assistant" {
			all = append(all, text)
		}
	}
	in.Text = strings.Join(all, "\n")
	if len(in.Text) > maxText {
		in.Text = in.Text[:maxText]
	}
	return in
}

// contentText joins the text parts of a message content (string or list of parts) and reports whether it carries an image.
func contentText(raw json.RawMessage) (text string, image bool) {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s, false
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &parts) != nil {
		return "", false
	}
	var out []string
	for _, p := range parts {
		switch p.Type {
		case "text", "input_text":
			out = append(out, p.Text)
		case "image_url", "input_image", "image":
			image = true
		}
	}
	return strings.Join(out, "\n"), image
}
