package training

import (
	"strings"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/mask"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

func rec(api string, stream bool, req, resp string) reqlog.Record {
	return reqlog.Record{RequestID: "req1", CreatedAt: time.Unix(1, 0).UTC(), OrgID: "o", ProjectID: "p", API: api, Stream: stream, Status: 200, Outcome: "completed",
		Model: "gpt-5-mini", Provider: "azure-openai", TrainReq: []byte(req), TrainResp: []byte(resp)}
}

const (
	chatReq  = `{"model":"m","messages":[{"role":"developer","content":"Be terse."},{"role":"user","content":[{"type":"text","text":"mail a@b.com"},{"type":"text","text":"now"}]}]}`
	chatResp = `{"choices":[{"message":{"role":"assistant","content":"sent to a@b.com"},"finish_reason":"stop"}]}`
)

func TestChatNonStream(t *testing.T) {
	s, skip := FromRecord(mask.Basic{}, rec("chat", false, chatReq, chatResp))
	if skip != "" {
		t.Fatal(skip)
	}
	if len(s.Messages) != 2 || s.Messages[0] != (Message{"system", "Be terse."}) || s.Messages[1].Content != "mail [EMAIL]\nnow" || s.Answer != "sent to [EMAIL]" {
		t.Fatalf("%+v", s)
	}
	if s.MaskCounts["email"] != 2 || s.OrgID != "o" || s.Model != "gpt-5-mini" {
		t.Fatalf("%+v", s)
	}
}

func TestChatStream(t *testing.T) {
	sse := "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"hel\"}}]}\n\n" +
		"data: {\"choices\":[{\"delta\":{\"content\":\"lo a@b.com\"}}]}\n\n" +
		"data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n" +
		"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":1}}\n\n" +
		"data: [DONE]\n\n"
	s, skip := FromRecord(mask.Basic{}, rec("chat", true, chatReq, sse))
	if skip != "" || s.Answer != "hello [EMAIL]" {
		t.Fatalf("%q %q", s.Answer, skip)
	}
}

func TestMessagesFormat(t *testing.T) {
	req := `{"model":"m","max_tokens":9,"system":[{"type":"text","text":"Be terse."}],"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":[{"type":"text","text":"yo"}]},{"role":"user","content":"again"}]}`
	resp := `{"type":"message","content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn"}`
	s, skip := FromRecord(mask.Basic{}, rec("messages", false, req, resp))
	if skip != "" || len(s.Messages) != 4 || s.Messages[0].Role != "system" || s.Answer != "ok" {
		t.Fatalf("%+v %q", s, skip)
	}
	sse := "event: message_start\ndata: {\"type\":\"message_start\"}\n\n" +
		"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"content_block\":{\"type\":\"text\"}}\n\n" +
		"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"o\"}}\n\n" +
		"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"k\"}}\n\n" +
		"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n" +
		"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
	s, skip = FromRecord(mask.Basic{}, rec("messages", true, req, sse))
	if skip != "" || s.Answer != "ok" {
		t.Fatalf("%q %q", s.Answer, skip)
	}
}

func TestResponsesFormat(t *testing.T) {
	req := `{"model":"m","instructions":"Be terse.","input":[{"role":"user","content":[{"type":"input_text","text":"hi"}]}]}`
	resp := `{"status":"completed","output":[{"type":"reasoning","summary":[]},{"type":"message","content":[{"type":"output_text","text":"hello"}]}]}`
	s, skip := FromRecord(mask.Basic{}, rec("responses", false, req, resp))
	if skip != "" || len(s.Messages) != 2 || s.Answer != "hello" {
		t.Fatalf("%+v %q", s, skip)
	}
	sse := "event: response.created\ndata: {\"type\":\"response.created\"}\n\n" +
		"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hel\"}\n\n" +
		"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"lo\"}\n\n" +
		"event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n"
	s, skip = FromRecord(mask.Basic{}, rec("responses", true, `{"input":"hi"}`, sse))
	if skip != "" || s.Answer != "hello" || len(s.Messages) != 1 {
		t.Fatalf("%q %q", s.Answer, skip)
	}
}

func TestSkips(t *testing.T) {
	tool := `{"type":"function","function":{"name":"f"}}`
	cases := []struct {
		name, api, req, resp, want string
		stream                     bool
	}{
		{"tools in request", "chat", `{"messages":[{"role":"user","content":"x"}],"tools":[` + tool + `]}`, chatResp, SkipTools, false},
		{"tool message", "chat", `{"messages":[{"role":"tool","content":"x","tool_call_id":"1"}]}`, chatResp, SkipTools, false},
		{"image part", "chat", `{"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"x"}}]}]}`, chatResp, SkipNonText, false},
		{"n above 1", "chat", `{"messages":[{"role":"user","content":"x"}],"n":2}`, chatResp, SkipMulti, false},
		{"tool call answer", "chat", chatReq, `{"choices":[{"message":{"content":null,"tool_calls":[{"id":"1"}]},"finish_reason":"tool_calls"}]}`, SkipTools, false},
		{"length", "chat", chatReq, `{"choices":[{"message":{"content":"par"},"finish_reason":"length"}]}`, SkipTruncated, false},
		{"filtered", "chat", chatReq, `{"choices":[{"message":{"content":""},"finish_reason":"content_filter"}]}`, SkipFiltered, false},
		{"empty", "chat", chatReq, `{"choices":[{"message":{"content":"  "},"finish_reason":"stop"}]}`, SkipEmpty, false},
		{"stream cut", "chat", chatReq, "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n", SkipIncomplete, true},
		{"stream tool call", "chat", chatReq, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0}]}}]}\n\ndata: [DONE]\n\n", SkipTools, true},
		{"messages tool_use", "messages", `{"messages":[{"role":"user","content":"x"}]}`, `{"content":[{"type":"tool_use","name":"f"}],"stop_reason":"tool_use"}`, SkipTools, false},
		{"messages tool_result", "messages", `{"messages":[{"role":"user","content":[{"type":"tool_result","content":"x"}]}]}`, `{"content":[{"type":"text","text":"a"}],"stop_reason":"end_turn"}`, SkipTools, false},
		{"messages max_tokens", "messages", `{"messages":[{"role":"user","content":"x"}]}`, `{"content":[{"type":"text","text":"a"}],"stop_reason":"max_tokens"}`, SkipTruncated, false},
		{"responses incomplete", "responses", `{"input":"x"}`, `{"status":"incomplete","output":[]}`, SkipTruncated, false},
		{"responses function call", "responses", `{"input":"x"}`, `{"status":"completed","output":[{"type":"function_call"}]}`, SkipTools, false},
		{"responses stream no end", "responses", `{"input":"x"}`, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"a\"}\n\n", SkipIncomplete, true},
		{"bad json", "chat", `{`, chatResp, SkipParse, false},
		{"unknown api", "embeddings", chatReq, chatResp, SkipParse, false},
	}
	for _, c := range cases {
		if _, skip := FromRecord(mask.Basic{}, rec(c.api, c.stream, c.req, c.resp)); skip != c.want {
			t.Errorf("%s: skip = %q, want %q", c.name, skip, c.want)
		}
	}
}

func TestEligible(t *testing.T) {
	ok := rec("chat", false, chatReq, chatResp)
	if !Eligible(ok) {
		t.Fatal("a clean request is eligible")
	}
	for name, mod := range map[string]func(*reqlog.Record){
		"no bodies":     func(r *reqlog.Record) { r.TrainReq = nil },
		"error status":  func(r *reqlog.Record) { r.Status = 502 },
		"client left":   func(r *reqlog.Record) { r.Outcome = "client_disconnected" },
		"cache hit":     func(r *reqlog.Record) { r.Cache = "hit" },
		"semantic hit":  func(r *reqlog.Record) { r.Cache = "semantic" },
		"playground":    func(r *reqlog.Record) { r.Source = "playground" },
		"eval traffic":  func(r *reqlog.Record) { r.Source = "eval" },
		"upstream_fail": func(r *reqlog.Record) { r.Outcome = "upstream_error" },
	} {
		r := ok
		mod(&r)
		if Eligible(r) {
			t.Errorf("%s must not be eligible", name)
		}
	}
	r := ok
	r.Cache, r.Source = "miss", "app"
	if !Eligible(r) {
		t.Error("a cache miss from an app key is eligible")
	}
}

// Whatever the masker is told, no raw secret survives into a Sample (the only thing that leaves the gateway).
func TestSampleNeverCarriesRawText(t *testing.T) {
	req := `{"messages":[{"role":"user","content":"my key is sk-abcdefghijklmnopqrstuvwx and mail z@y.io"}]}`
	resp := `{"choices":[{"message":{"content":"ok, called +91 98765 43210"},"finish_reason":"stop"}]}`
	s, skip := FromRecord(mask.Basic{}, rec("chat", false, req, resp))
	if skip != "" {
		t.Fatal(skip)
	}
	all := s.Messages[0].Content + s.Answer
	for _, raw := range []string{"sk-abc", "z@y.io", "98765"} {
		if strings.Contains(all, raw) {
			t.Fatalf("raw %q survived: %q", raw, all)
		}
	}
}
