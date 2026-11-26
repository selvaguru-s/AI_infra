// Package training turns finished requests of opted-in projects into masked training samples (Phase 5, module F3).
//
//	request path:  the handler copies the request and answer bytes onto the log record (only when the project switched collection on)
//	background:    trainingSink (internal/server) -> FromRecord (parse + mask) -> Publisher -> Redis stream gw:training
//	worker:        collectorworker -> ClickHouse gateway.training_samples
//
// Only masked text ever reaches Redis or ClickHouse. A request is NOT collected when it uses tools, images or other non-text
// parts, was cut short (length limit, filter, broken stream), or does not fit the size caps: a training sample must be a clean
// text conversation with a complete answer.
package training

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/mask"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

// Why a request was not turned into a sample (the value of Skip when it is not "").
const (
	SkipNotCollected = "not_collected" // no captured bodies
	SkipTools        = "tools"         // tool or function calls
	SkipNonText      = "non_text"      // images, audio, files
	SkipTruncated    = "truncated"     // the answer hit a length limit
	SkipFiltered     = "filtered"      // content filter or refusal
	SkipIncomplete   = "incomplete"    // the stream did not finish
	SkipEmpty        = "empty"         // no answer text
	SkipMulti        = "multi"         // n > 1 (several answers)
	SkipParse        = "parse"         // body is not the expected shape
)

// Message is one turn of the conversation (roles: system, user, assistant).
type Message struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

// Sample is one masked training example. Messages is the conversation up to the answer; Answer is the assistant's reply.
type Sample struct {
	RequestID        string         `json:"request_id"`
	CreatedAt        time.Time      `json:"created_at"`
	OrgID            string         `json:"org_id"`
	ProjectID        string         `json:"project_id"`
	API              string         `json:"api"` // the caller's format: chat | messages | responses
	Stream           bool           `json:"stream"`
	Model            string         `json:"model"`
	Provider         string         `json:"provider"`
	UseCase          string         `json:"use_case,omitempty"`
	PromptHash       string         `json:"prompt_hash,omitempty"`
	SystemHash       string         `json:"system_hash,omitempty"`
	PromptTokens     int            `json:"prompt_tokens"`
	CompletionTokens int            `json:"completion_tokens"`
	Messages         []Message      `json:"messages"`
	Answer           string         `json:"answer"`
	MaskCounts       map[string]int `json:"mask_counts,omitempty"`
}

// Eligible says whether a finished request could become a sample at all (cheap checks only, no parsing).
func Eligible(rec reqlog.Record) bool {
	if len(rec.TrainReq) == 0 || len(rec.TrainResp) == 0 || rec.Status < 200 || rec.Status > 299 {
		return false
	}
	if rec.Outcome != "" && rec.Outcome != "completed" && rec.Outcome != "ok" {
		return false
	}
	if rec.Cache != "" && rec.Cache != "miss" && rec.Cache != "bypass" { // an answer from a cache is a copy of an earlier one
		return false
	}
	return rec.Source == "" || rec.Source == "app" // not the playground, evaluations or monitors
}

// FromRecord parses the captured bodies, masks them and returns the sample, or a non-empty skip reason.
func FromRecord(m mask.Masker, rec reqlog.Record) (Sample, string) {
	if len(rec.TrainReq) == 0 || len(rec.TrainResp) == 0 {
		return Sample{}, SkipNotCollected
	}
	var msgs []Message
	var skip string
	switch rec.API {
	case "chat":
		msgs, skip = parseChatRequest(rec.TrainReq)
	case "messages":
		msgs, skip = parseMessagesRequest(rec.TrainReq)
	case "responses":
		msgs, skip = parseResponsesRequest(rec.TrainReq)
	default:
		return Sample{}, SkipParse
	}
	if skip != "" {
		return Sample{}, skip
	}
	answer, skip := parseAnswer(rec.API, rec.TrainResp, rec.Stream)
	if skip != "" {
		return Sample{}, skip
	}
	if strings.TrimSpace(answer) == "" {
		return Sample{}, SkipEmpty
	}
	counts := mask.Counts{}
	for i := range msgs {
		var c mask.Counts
		msgs[i].Content, c = m.Mask(msgs[i].Content)
		counts.Add(c)
	}
	answer, c := m.Mask(answer)
	counts.Add(c)
	s := Sample{
		RequestID: rec.RequestID, CreatedAt: rec.CreatedAt, OrgID: rec.OrgID, ProjectID: rec.ProjectID, API: rec.API, Stream: rec.Stream,
		Model: rec.Model, Provider: rec.Provider, UseCase: rec.UseCase, PromptHash: rec.PromptHash, SystemHash: rec.SystemHash,
		PromptTokens: rec.PromptTokens, CompletionTokens: rec.CompletionTokens, Messages: msgs, Answer: answer,
	}
	if counts.Total() > 0 {
		s.MaskCounts = counts
	}
	return s, ""
}

func parseAnswer(api string, resp []byte, stream bool) (string, string) {
	if stream {
		switch api {
		case "chat":
			return parseChatStream(resp)
		case "messages":
			return parseMessagesStream(resp)
		default:
			return parseResponsesStream(resp)
		}
	}
	switch api {
	case "chat":
		return parseChatAnswer(resp)
	case "messages":
		return parseMessagesAnswer(resp)
	default:
		return parseResponsesAnswer(resp)
	}
}

// ---------------------------------------------------------------- shared helpers

func isRole(r string) bool { return r == "system" || r == "user" || r == "assistant" }

// textOf reads a content value that is a string or a list of text parts. ok is false when any part is not plain text; hasTool is true
// when such a part is a tool call or result.
func textOf(raw json.RawMessage, textTypes ...string) (text string, nonText, hasTool bool) {
	raw = trimRaw(raw)
	if len(raw) == 0 || string(raw) == "null" {
		return "", false, false
	}
	if raw[0] == '"' {
		var s string
		if json.Unmarshal(raw, &s) != nil {
			return "", true, false
		}
		return s, false, false
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &parts) != nil {
		return "", true, false
	}
	var b strings.Builder
	for _, p := range parts {
		switch {
		case contains(textTypes, p.Type):
			if b.Len() > 0 {
				b.WriteByte('\n')
			}
			b.WriteString(p.Text)
		case p.Type == "tool_use" || p.Type == "tool_result" || p.Type == "function_call" || p.Type == "function_call_output":
			hasTool = true
		default:
			nonText = true
		}
	}
	return b.String(), nonText, hasTool
}

func trimRaw(b json.RawMessage) json.RawMessage { return json.RawMessage(strings.TrimSpace(string(b))) }

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// isNonEmptyJSON: present and not null, [], {} or "".
func isNonEmptyJSON(raw json.RawMessage) bool {
	switch string(trimRaw(raw)) {
	case "", "null", "[]", "{}", `""`:
		return false
	}
	return true
}

// lines splits a captured SSE byte stream into events: (event name, data).
func sseEvents(b []byte) [][2]string {
	var out [][2]string
	for _, block := range strings.Split(strings.ReplaceAll(string(b), "\r\n", "\n"), "\n\n") {
		var name, data string
		for _, ln := range strings.Split(block, "\n") {
			switch {
			case strings.HasPrefix(ln, "event:"):
				name = strings.TrimSpace(ln[len("event:"):])
			case strings.HasPrefix(ln, "data:"):
				if data != "" {
					data += "\n"
				}
				data += strings.TrimSpace(ln[len("data:"):])
			}
		}
		if name != "" || data != "" {
			out = append(out, [2]string{name, data})
		}
	}
	return out
}
