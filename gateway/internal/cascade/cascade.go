// Package cascade is the pure part of the model cascade (module 3.14a): an agent can name a cheap model that answers
// first; its answer is checked, and when a check fails the request is retried once on the agent's normal ("strong")
// model. This package parses the agent's cascade settings and runs the checks on a chat completion body. It does no
// I/O; the gateway (server/cascade.go) does the routing, billing and logging around it.
package cascade

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

// Check names.
const (
	CheckEmpty   = "empty"   // no text and no tool call
	CheckRefusal = "refusal" // the model declined (refusal field or a refusal phrase)
	CheckJSON    = "json"    // the request asked for JSON (and a schema): the answer must be that
)

var allChecks = []string{CheckEmpty, CheckRefusal, CheckJSON}

// Config is an agent's cascade setting (public.model_profiles.cascade). A missing or empty object means no cascade.
type Config struct {
	Model  string   `json:"model"`            // the cheap model that answers first
	Checks []string `json:"checks,omitempty"` // which checks apply; empty = all
}

// Parse reads the stored JSON. ok is false for no cascade (null, {}, no model, or damaged JSON: never an error on a request).
func Parse(raw json.RawMessage) (Config, bool) {
	var c Config
	if len(bytes.TrimSpace(raw)) == 0 || json.Unmarshal(raw, &c) != nil {
		return Config{}, false
	}
	c.Model = strings.TrimSpace(c.Model)
	if c.Model == "" {
		return Config{}, false
	}
	var checks []string
	for _, k := range c.Checks {
		for _, a := range allChecks {
			if k == a {
				checks = append(checks, k)
			}
		}
	}
	if len(checks) == 0 {
		checks = allChecks
	}
	c.Checks = checks
	return c, true
}

// Has reports whether check k is switched on.
func (c Config) Has(k string) bool {
	for _, x := range c.Checks {
		if x == k {
			return true
		}
	}
	return false
}

// refusal phrases a model uses when it declines. Matched only at the START of the answer (a long answer that merely
// mentions "I can't" is not a refusal) and only for short answers, so a real answer is not escalated by accident.
var refusalRe = regexp.MustCompile(`(?i)^\s*(i(?:'m| am) sorry,? (?:but )?i (?:can(?:'|no)t|am (?:not able|unable) to|won't)|i(?:'m| am) (?:unable|not able) to (?:help|assist|comply|provide)|i can(?:'|no)t (?:help|assist|comply|provide)|i (?:cannot|can't|won't) (?:help|assist|comply|provide|do that)|as an ai(?: language model)?,? i (?:cannot|can't|am unable))`)

const refusalMaxLen = 400 // characters: longer answers are never treated as a refusal by phrase

// Result is the verdict on one cheap answer.
type Result struct {
	Pass   bool
	Check  string // the check that failed ("" when Pass)
	Reason string // a short sentence for the logs and the dashboard
}

func fail(check, format string, a ...any) Result {
	return Result{Check: check, Reason: fmt.Sprintf(format, a...)}
}

// Request is what the checks need to know about the request: whether it asked for JSON, and the schema if it gave one.
type Request struct {
	JSON   bool            // response_format is json_object or json_schema
	Schema json.RawMessage // response_format.json_schema.schema, if any
}

// RequestOf reads the response_format of a chat request body field.
func RequestOf(responseFormat json.RawMessage) Request {
	var rf struct {
		Type       string `json:"type"`
		JSONSchema struct {
			Schema json.RawMessage `json:"schema"`
		} `json:"json_schema"`
	}
	if json.Unmarshal(responseFormat, &rf) != nil {
		return Request{}
	}
	switch rf.Type {
	case "json_object":
		return Request{JSON: true}
	case "json_schema":
		return Request{JSON: true, Schema: rf.JSONSchema.Schema}
	}
	return Request{}
}

// Check runs the switched-on checks on a chat-completions response body, in the order empty, refusal, json.
func Check(c Config, req Request, body []byte) Result {
	var resp struct {
		Choices []struct {
			Message struct {
				Content   json.RawMessage   `json:"content"`
				Refusal   *string           `json:"refusal"`
				ToolCalls []json.RawMessage `json:"tool_calls"`
			} `json:"message"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(body, &resp); err != nil || len(resp.Choices) == 0 {
		return fail(CheckEmpty, "the answer could not be read") // an unreadable answer is never good enough
	}
	msg := resp.Choices[0].Message
	var text string
	_ = json.Unmarshal(msg.Content, &text) // null or a parts array leaves text empty
	if text == "" {
		text = partsText(msg.Content)
	}
	text = strings.TrimSpace(text)
	hasRefusal := msg.Refusal != nil && strings.TrimSpace(*msg.Refusal) != ""
	hasTools := len(msg.ToolCalls) > 0

	if c.Has(CheckEmpty) && text == "" && !hasTools && !hasRefusal {
		return fail(CheckEmpty, "the answer is empty")
	}
	if c.Has(CheckRefusal) {
		switch {
		case hasRefusal:
			return fail(CheckRefusal, "the model refused (refusal field)")
		case resp.Choices[0].FinishReason == "content_filter":
			return fail(CheckRefusal, "the answer was cut by a content filter")
		case !hasTools && len(text) <= refusalMaxLen && refusalRe.MatchString(text):
			return fail(CheckRefusal, "the answer is a refusal")
		}
	}
	if c.Has(CheckJSON) && req.JSON && !hasTools {
		if r := checkJSON(text, req.Schema); !r.Pass {
			return r
		}
	}
	return Result{Pass: true}
}

func partsText(raw json.RawMessage) string {
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &parts) != nil {
		return ""
	}
	var sb strings.Builder
	for _, p := range parts {
		if p.Type == "text" || p.Type == "" {
			sb.WriteString(p.Text)
		}
	}
	return sb.String()
}

// checkJSON: the text must be a JSON value (an object when a schema or json_object is requested) and, when a schema is
// given, satisfy its basics: top-level type, required keys, and the type of each listed property. A hand-written
// subset on purpose (no new library): anything fancier (oneOf, patterns, ranges) is not checked, only the shape.
func checkJSON(text string, schema json.RawMessage) Result {
	dec := json.NewDecoder(strings.NewReader(text))
	var v any
	if err := dec.Decode(&v); err != nil || dec.More() {
		return fail(CheckJSON, "the answer is not valid JSON")
	}
	if len(bytes.TrimSpace(schema)) == 0 {
		if _, isObj := v.(map[string]any); !isObj {
			return fail(CheckJSON, "the answer is JSON but not an object")
		}
		return Result{Pass: true}
	}
	var s map[string]any
	if json.Unmarshal(schema, &s) != nil {
		return Result{Pass: true} // a schema we cannot read is not the cheap model's fault
	}
	if msg := validate(v, s, "$"); msg != "" {
		return fail(CheckJSON, "the answer does not match the schema: %s", msg)
	}
	return Result{Pass: true}
}

// validate checks v against the type / required / properties / items of s. Returns "" when it fits.
func validate(v any, s map[string]any, path string) string {
	if t, ok := s["type"].(string); ok && !typeIs(v, t) {
		return fmt.Sprintf("%s should be %s", path, t)
	}
	switch x := v.(type) {
	case map[string]any:
		if req, ok := s["required"].([]any); ok {
			for _, k := range req {
				if name, ok := k.(string); ok {
					if _, present := x[name]; !present {
						return fmt.Sprintf("%s.%s is missing", path, name)
					}
				}
			}
		}
		if props, ok := s["properties"].(map[string]any); ok {
			for name, sub := range props {
				ps, ok := sub.(map[string]any)
				if !ok {
					continue
				}
				if val, present := x[name]; present {
					if msg := validate(val, ps, path+"."+name); msg != "" {
						return msg
					}
				}
			}
		}
	case []any:
		if items, ok := s["items"].(map[string]any); ok {
			for i, el := range x {
				if msg := validate(el, items, fmt.Sprintf("%s[%d]", path, i)); msg != "" {
					return msg
				}
			}
		}
	}
	return ""
}

func typeIs(v any, t string) bool {
	switch t {
	case "object":
		_, ok := v.(map[string]any)
		return ok
	case "array":
		_, ok := v.([]any)
		return ok
	case "string":
		_, ok := v.(string)
		return ok
	case "boolean":
		_, ok := v.(bool)
		return ok
	case "null":
		return v == nil
	case "number":
		_, ok := v.(float64)
		return ok
	case "integer":
		f, ok := v.(float64)
		return ok && f == float64(int64(f))
	}
	return true // an unknown type name is not checked
}

// Step is one entry of the per-step record stored with the request (JSON in gateway.requests.cascade).
type Step struct {
	Model   string  `json:"model"`
	Role    string  `json:"role"`             // "cheap" or "strong"
	Outcome string  `json:"outcome"`          // "accepted", "rejected", "error" (cheap), "ok" or "error" (strong)
	Check   string  `json:"check,omitempty"`  // the failed check
	Reason  string  `json:"reason,omitempty"` // why it was rejected
	CostUSD float64 `json:"cost_usd"`         // what this step cost
	Tokens  int     `json:"tokens,omitempty"` // prompt + completion tokens of this step
	Latency int64   `json:"latency_ms"`       // wall time of this step
}

// Record is the whole cascade outcome of one request.
type Record struct {
	Cheap     string `json:"cheap"`
	Strong    string `json:"strong"`
	Escalated bool   `json:"escalated"`
	Steps     []Step `json:"steps"`
}

// JSON renders the record for the request log.
func (r Record) JSON() string {
	b, err := json.Marshal(r)
	if err != nil {
		return ""
	}
	return string(b)
}
