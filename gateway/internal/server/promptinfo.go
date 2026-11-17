package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math"
	"net/http"
)

// promptInfo extracts what the intelligence features need from a request body without storing any text (module 3.1a):
//   - systemHash: the system prompt (chat system/developer messages, Messages "system", Responses "instructions");
//     empty when there is none. Agents reuse one system prompt, so this groups traffic per agent/use case.
//   - promptHash: the whole prompt (system + conversation / input). Repeats mean the cache could have answered.
//   - maxTokens: the output cap the caller asked for (0 = not set).
//
// Hashes are over canonical JSON (keys sorted, insignificant whitespace removed), so formatting does not matter.
func promptInfo(api string, body []byte) (systemHash, promptHash string, maxTokens int) {
	var raw map[string]json.RawMessage
	if json.Unmarshal(body, &raw) != nil {
		return "", "", 0
	}
	var system, prompt []json.RawMessage
	switch api {
	case "chat":
		var msgs []json.RawMessage
		_ = json.Unmarshal(raw["messages"], &msgs)
		for _, m := range msgs {
			var head struct {
				Role    string          `json:"role"`
				Content json.RawMessage `json:"content"`
			}
			if json.Unmarshal(m, &head) == nil && (head.Role == "system" || head.Role == "developer") {
				system = append(system, head.Content)
			}
		}
		prompt = []json.RawMessage{raw["messages"]}
		maxTokens = intField(raw, "max_completion_tokens", "max_tokens")
	case "messages":
		if v, ok := raw["system"]; ok {
			system = []json.RawMessage{v}
		}
		prompt = []json.RawMessage{raw["system"], raw["messages"]}
		maxTokens = intField(raw, "max_tokens")
	case "responses":
		if v, ok := raw["instructions"]; ok {
			system = []json.RawMessage{v}
		}
		prompt = []json.RawMessage{raw["instructions"], raw["input"]}
		maxTokens = intField(raw, "max_output_tokens")
	case "embeddings":
		prompt = []json.RawMessage{raw["input"]}
	default:
		return "", "", 0
	}
	if len(system) > 0 {
		systemHash = hashJSON(api+":system", system)
	}
	return systemHash, hashJSON(api, prompt), maxTokens
}

// hashJSON is a 128-bit hex sha256 of the canonical form of parts (enough to group prompts; not a security boundary).
func hashJSON(label string, parts []json.RawMessage) string {
	h := sha256.New()
	h.Write([]byte(label))
	for _, p := range parts {
		h.Write([]byte{0})
		h.Write(canonicalJSON(p))
	}
	return hex.EncodeToString(h.Sum(nil)[:16])
}

func canonicalJSON(raw json.RawMessage) []byte {
	if len(raw) == 0 {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if dec.Decode(&v) != nil {
		return raw
	}
	out, err := json.Marshal(v) // Go sorts map keys
	if err != nil {
		return raw
	}
	return out
}

// intField is the first of names that holds a non-negative whole number (clamped to the ClickHouse UInt32 range).
func intField(raw map[string]json.RawMessage, names ...string) int {
	for _, n := range names {
		var f float64
		if v, ok := raw[n]; ok && json.Unmarshal(v, &f) == nil && f >= 0 && f == math.Trunc(f) {
			return int(min(f, math.MaxUint32))
		}
	}
	return 0
}

// recPromptInfo stamps the prompt hashes and requested output cap on the request's log record.
func recPromptInfo(r *http.Request, api string, body []byte) {
	if rec := recOf(r); rec != nil {
		rec.SystemHash, rec.PromptHash, rec.MaxTokensRequested = promptInfo(api, body)
		recClassifyBody(r, body) // module 3.11b: labelled after the response by the background classifier
	}
}
