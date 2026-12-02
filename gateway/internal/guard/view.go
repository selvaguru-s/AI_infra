package guard

import (
	"bytes"
	"encoding/json"
	"io"
	"strings"
)

// What the guardrails look at (G4 version of the "security slice"; G5 refines it with caps and chunking):
//
//	request:  what a person or a tool supplied: user turns and tool results. NOT the system prompt, developer instructions, tool
//	          definitions or earlier assistant turns (those are the developer's own text, and a support email address in a system prompt
//	          must not be flagged or masked on every call).
//	answer:   the text the model wrote.
//
// The three API formats keep these in different places; the walkers below know each one.

// API names, as the server logs them.
const (
	APIChat      = "chat"
	APIMessages  = "messages"
	APIResponses = "responses"
	// APIEmbeddings is POST /v1/embeddings: the whole input (a string or a list of strings) is text a person supplied. Token arrays are not text and are skipped.
	APIEmbeddings = "embeddings"
)

func decode(b []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, io.ErrUnexpectedEOF
	}
	return v, nil
}

func encode(v any) ([]byte, error) {
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(out.Bytes(), "\n"), nil
}

// visit applies fn to a string and reports whether it changed.
type visit func(s string) string

func str(m map[string]any, k string) string { s, _ := m[k].(string); return s }

// textField applies fn to m[key] when it is a string.
func textField(m map[string]any, key string, fn visit, changed *bool) {
	if s, ok := m[key].(string); ok && s != "" {
		if n := fn(s); n != s {
			m[key] = n
			*changed = true
		}
	}
}

// parts applies fn to the text of a content value that is a string or a list of typed parts. textKey is the field holding the text of a
// part whose "type" is one of types (for example "text" in chat, "input_text" in responses).
func parts(m map[string]any, key string, types []string, textKey string, fn visit, changed *bool) {
	switch c := m[key].(type) {
	case string:
		textField(m, key, fn, changed)
	case []any:
		for _, p := range c {
			pm, ok := p.(map[string]any)
			if !ok {
				continue
			}
			t := str(pm, "type")
			for _, want := range types {
				if t == want {
					textField(pm, textKey, fn, changed)
				}
			}
		}
	}
}

// WalkRequest calls fn on every string of the request body that a person or a tool wrote and replaces it with fn's result. It returns the
// new body, or nil when nothing was replaced (the caller keeps its original bytes untouched). Bodies that are not the expected shape give
// an error and are left alone by the caller.
func WalkRequest(api string, body []byte, fn visit) ([]byte, error) {
	v, err := decode(body)
	if err != nil {
		return nil, err
	}
	top, ok := v.(map[string]any)
	if !ok {
		return nil, io.ErrUnexpectedEOF
	}
	changed := false
	switch api {
	case APIChat:
		msgs, _ := top["messages"].([]any)
		for _, m := range msgs {
			mm, ok := m.(map[string]any)
			if !ok {
				continue
			}
			switch str(mm, "role") {
			case "user", "tool", "function":
				parts(mm, "content", []string{"text"}, "text", fn, &changed)
			}
		}
	case APIMessages:
		msgs, _ := top["messages"].([]any)
		for _, m := range msgs {
			mm, ok := m.(map[string]any)
			if !ok || str(mm, "role") != "user" {
				continue
			}
			parts(mm, "content", []string{"text"}, "text", fn, &changed)
			if blocks, ok := mm["content"].([]any); ok {
				for _, b := range blocks {
					if bm, ok := b.(map[string]any); ok && str(bm, "type") == "tool_result" {
						parts(bm, "content", []string{"text"}, "text", fn, &changed)
					}
				}
			}
		}
	case APIResponses:
		switch in := top["input"].(type) {
		case string:
			if n := fn(in); n != in && in != "" {
				top["input"] = n
				changed = true
			}
		case []any:
			for _, it := range in {
				im, ok := it.(map[string]any)
				if !ok {
					continue
				}
				switch {
				case str(im, "type") == "function_call_output":
					textField(im, "output", fn, &changed)
				case str(im, "role") == "user":
					parts(im, "content", []string{"input_text", "text"}, "text", fn, &changed)
				}
			}
		}
	case APIEmbeddings:
		switch in := top["input"].(type) {
		case string:
			if n := fn(in); n != in && in != "" {
				top["input"] = n
				changed = true
			}
		case []any:
			for i, it := range in { // every string, not the latest: each one is a separate document
				if sv, ok := it.(string); ok && sv != "" {
					if n := fn(sv); n != sv {
						in[i] = n
						changed = true
					}
				}
			}
		}
	default:
		return nil, io.ErrUnexpectedEOF
	}
	if !changed {
		return nil, nil
	}
	return encode(top)
}

// RequestText returns what the guardrails would look at in a request, joined with newlines (for the background check, which does not
// rewrite anything). Empty when the body is not the expected shape.
func RequestText(api string, body []byte) string {
	var b strings.Builder
	_, err := WalkRequest(api, body, func(s string) string {
		if b.Len() > 0 {
			b.WriteByte('\n')
		}
		b.WriteString(s)
		return s
	})
	if err != nil {
		return ""
	}
	return b.String()
}

// WalkAnswer is WalkRequest for the (non-stream) answer of one API format: the text the model wrote. nil when nothing was replaced.
func WalkAnswer(api string, body []byte, fn visit) ([]byte, error) {
	v, err := decode(body)
	if err != nil {
		return nil, err
	}
	top, ok := v.(map[string]any)
	if !ok {
		return nil, io.ErrUnexpectedEOF
	}
	changed := false
	switch api {
	case APIChat:
		choices, _ := top["choices"].([]any)
		for _, c := range choices {
			if cm, ok := c.(map[string]any); ok {
				if msg, ok := cm["message"].(map[string]any); ok {
					parts(msg, "content", []string{"text"}, "text", fn, &changed)
				}
			}
		}
	case APIMessages:
		parts(top, "content", []string{"text"}, "text", fn, &changed)
	case APIResponses:
		out, _ := top["output"].([]any)
		for _, o := range out {
			if om, ok := o.(map[string]any); ok && str(om, "type") == "message" {
				parts(om, "content", []string{"output_text", "text"}, "text", fn, &changed)
			}
		}
	default:
		return nil, io.ErrUnexpectedEOF
	}
	if !changed {
		return nil, nil
	}
	return encode(top)
}

// WalkChatAnswer is WalkAnswer for /v1/chat/completions.
func WalkChatAnswer(body []byte, fn visit) ([]byte, error) { return WalkAnswer(APIChat, body, fn) }

// AnswerText extracts the text of an answer for the background check. body is one JSON answer, or (stream) the raw event stream as the
// client received it. api is the caller's format.
func AnswerText(api string, stream bool, body []byte) string {
	if stream {
		return streamText(api, body)
	}
	v, err := decode(body)
	if err != nil {
		return ""
	}
	top, _ := v.(map[string]any)
	var b strings.Builder
	add := func(s string) {
		if s != "" {
			if b.Len() > 0 {
				b.WriteByte('\n')
			}
			b.WriteString(s)
		}
	}
	switch api {
	case APIChat:
		choices, _ := top["choices"].([]any)
		for _, c := range choices {
			if cm, ok := c.(map[string]any); ok {
				if msg, ok := cm["message"].(map[string]any); ok {
					collect(msg["content"], "text", add)
				}
			}
		}
	case APIMessages:
		collect(top["content"], "text", add)
	case APIResponses:
		out, _ := top["output"].([]any)
		for _, o := range out {
			if om, ok := o.(map[string]any); ok && str(om, "type") == "message" {
				collect(om["content"], "text", add)
			}
		}
	}
	return b.String()
}

// collect calls add with the text of a content value: a string, or the textKey of every part that has one.
func collect(c any, textKey string, add func(string)) {
	switch t := c.(type) {
	case string:
		add(t)
	case []any:
		for _, p := range t {
			if pm, ok := p.(map[string]any); ok {
				if s, ok := pm[textKey].(string); ok {
					add(s)
				}
			}
		}
	}
}

// streamText joins the text deltas of a captured event stream: chat chunks (choices[].delta.content), Anthropic content_block_delta
// events (delta.text) and Responses output_text deltas (delta).
func streamText(api string, raw []byte) string {
	var b strings.Builder
	for _, line := range bytes.Split(raw, []byte("\n")) {
		line = bytes.TrimSpace(line)
		if !bytes.HasPrefix(line, []byte("data:")) {
			continue
		}
		data := bytes.TrimSpace(line[5:])
		if len(data) == 0 || data[0] != '{' {
			continue
		}
		var ev struct {
			Type    string `json:"type"`
			Choices []struct {
				Delta struct {
					Content string `json:"content"`
				} `json:"delta"`
			} `json:"choices"`
			Delta json.RawMessage `json:"delta"`
		}
		if json.Unmarshal(data, &ev) != nil {
			continue
		}
		for _, c := range ev.Choices {
			b.WriteString(c.Delta.Content)
		}
		if len(ev.Delta) > 0 {
			var s string
			if json.Unmarshal(ev.Delta, &s) == nil && strings.HasSuffix(ev.Type, "output_text.delta") {
				b.WriteString(s)
			} else {
				var d struct {
					Text string `json:"text"`
				}
				if json.Unmarshal(ev.Delta, &d) == nil && ev.Type == "content_block_delta" {
					b.WriteString(d.Text)
				}
			}
		}
	}
	return b.String()
}
