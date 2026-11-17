package monitor

import (
	"encoding/json"
	"strings"
)

const maxMessagesJSON = 100_000

var roles = map[string]bool{"system": true, "developer": true, "user": true, "assistant": true, "tool": true}

func textOf(raw json.RawMessage) (string, bool) {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s, true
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
		if p.Type != "text" {
			return "", false // images, tool use: not plain text
		}
		out = append(out, p.Text)
	}
	return strings.Join(out, "\n"), true
}

// Extract turns a stored request and response into what the judge needs: the conversation (as chat messages JSON) and the answer.
// ok is false for anything that is not plain-text chat (images, tool use, over 100 KB, empty answers): such a request is recorded
// as "not judged" instead of being cut or guessed.
func Extract(api, requestBody, responseBody string) (messages json.RawMessage, answer string, ok bool) {
	var req map[string]json.RawMessage
	var res map[string]json.RawMessage
	if json.Unmarshal([]byte(requestBody), &req) != nil || json.Unmarshal([]byte(responseBody), &res) != nil {
		return nil, "", false
	}
	switch api {
	case "chat":
		var msgs []struct {
			Role string `json:"role"`
		}
		if json.Unmarshal(req["messages"], &msgs) != nil || len(msgs) == 0 || len(msgs) > 200 {
			return nil, "", false
		}
		for _, m := range msgs {
			if !roles[m.Role] {
				return nil, "", false
			}
		}
		messages = req["messages"]
		var choices []struct {
			Message struct {
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(res["choices"], &choices) != nil || len(choices) == 0 {
			return nil, "", false
		}
		answer, ok = textOf(choices[0].Message.Content)
	case "messages":
		var in []struct {
			Role    string          `json:"role"`
			Content json.RawMessage `json:"content"`
		}
		if json.Unmarshal(req["messages"], &in) != nil || len(in) == 0 || len(in) > 200 {
			return nil, "", false
		}
		var out []map[string]string
		if sys, has := req["system"]; has {
			t, good := textOf(sys)
			if !good {
				return nil, "", false
			}
			if strings.TrimSpace(t) != "" {
				out = append(out, map[string]string{"role": "system", "content": t})
			}
		}
		for _, m := range in {
			t, good := textOf(m.Content)
			if !good || !roles[m.Role] {
				return nil, "", false
			}
			out = append(out, map[string]string{"role": m.Role, "content": t})
		}
		b, _ := json.Marshal(out)
		messages = b
		answer, ok = textOf(res["content"])
	default:
		return nil, "", false
	}
	if !ok || strings.TrimSpace(answer) == "" || len(messages) > maxMessagesJSON {
		return nil, "", false
	}
	return messages, answer, true
}
