package anthropic

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

type rawEv struct{ name, data string }

// ---------- Anthropic events -> OpenAI chunks ----------

func feedAll(t *testing.T, evs []rawEv) (chunks []Chunk, c *EventToChunks) {
	t.Helper()
	c = NewEventToChunks(1700000000)
	for _, e := range evs {
		out, err := c.Feed(e.name, []byte(e.data))
		if err != nil {
			t.Fatalf("%s: %v", e.name, err)
		}
		chunks = append(chunks, out...)
	}
	return
}

func delta(t *testing.T, ch Chunk) (delta map[string]any, finish any) {
	t.Helper()
	var m struct {
		Choices []struct {
			Delta        map[string]any `json:"delta"`
			FinishReason any            `json:"finish_reason"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(ch.Data, &m); err != nil || len(m.Choices) != 1 {
		t.Fatalf("not a chunk with one choice: %s", ch.Data)
	}
	return m.Choices[0].Delta, m.Choices[0].FinishReason
}

func TestEventsToChunksText(t *testing.T) {
	chunks, c := feedAll(t, []rawEv{
		{"message_start", `{"type":"message_start","message":{"id":"msg_01","model":"claude-haiku-5-5","usage":{"input_tokens":10,"output_tokens":1,"cache_read_input_tokens":90,"cache_creation_input_tokens":5}}}`},
		{"ping", `{"type":"ping"}`},
		{"content_block_start", `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`},
		{"content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}`},
		{"content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":""}}`},
		{"content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}`},
		{"content_block_stop", `{"type":"content_block_stop","index":0}`},
		{"message_delta", `{"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":7}}`},
		{"message_stop", `{"type":"message_stop"}`},
	})
	if len(chunks) != 5 { // role, "Hel", "lo", finish, usage (ping/empty delta/stops produce nothing)
		t.Fatalf("want 5 chunks, got %d", len(chunks))
	}
	if d, f := delta(t, chunks[0]); d["role"] != "assistant" || f != nil {
		t.Errorf("first chunk must carry the role: %v", d)
	}
	if d, _ := delta(t, chunks[1]); d["content"] != "Hel" {
		t.Errorf("%v", d)
	}
	if d, f := delta(t, chunks[3]); len(d) != 0 || f != "length" {
		t.Errorf("finish chunk: %v %v", d, f)
	}
	var first struct{ ID, Model string }
	json.Unmarshal(chunks[0].Data, &first)
	if first.ID != "chatcmpl-01" || first.Model != "claude-haiku-5-5" {
		t.Errorf("id/model: %+v", first)
	}
	last := chunks[4]
	if !last.UsageOnly || last.Usage == nil || last.Usage.PromptTokens != 105 || last.Usage.CachedTokens != 90 || last.Usage.CacheCreationTokens != 5 || last.Usage.CompletionTokens != 7 {
		t.Fatalf("usage chunk: %+v", last.Usage)
	}
	if u, err := chat.ParseUsage(last.Data); err != nil || u.PromptTokens != 105 || u.CachedTokens != 90 {
		t.Errorf("usage chunk JSON must be valid OpenAI usage: %+v %v", u, err)
	}
	if !c.Done() {
		t.Error("Done after message_stop")
	}
}

func TestEventsToChunksToolCallsAndThinking(t *testing.T) {
	chunks, _ := feedAll(t, []rawEv{
		{"message_start", `{"type":"message_start","message":{"id":"msg_2","model":"m","usage":{"input_tokens":3,"output_tokens":1}}}`},
		{"content_block_start", `{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}`},
		{"content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}`},
		{"content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"abc"}}`},
		{"content_block_stop", `{"type":"content_block_stop","index":0}`},
		{"content_block_start", `{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}`},
		{"content_block_delta", `{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Checking"}}`},
		{"content_block_start", `{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_A","name":"get_weather","input":{}}}`},
		{"content_block_delta", `{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":""}}`},
		{"content_block_delta", `{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"city\":"}}`},
		{"content_block_delta", `{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\"Paris\"}"}}`},
		{"content_block_start", `{"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"toolu_B","name":"get_time","input":{}}}`},
		{"content_block_delta", `{"type":"content_block_delta","index":3,"delta":{"type":"input_json_delta","partial_json":"{}"}}`},
		{"message_delta", `{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":20}}`},
		{"message_stop", `{"type":"message_stop"}`},
	})
	// role, text, tool A start, 2 arg fragments, tool B start, 1 arg fragment, finish, usage  = 9 (thinking dropped)
	if len(chunks) != 9 {
		for _, c := range chunks {
			t.Log(string(c.Data))
		}
		t.Fatalf("want 9 chunks, got %d", len(chunks))
	}
	d, _ := delta(t, chunks[2])
	tc := d["tool_calls"].([]any)[0].(map[string]any)
	fn := tc["function"].(map[string]any)
	if tc["index"] != float64(0) || tc["id"] != "toolu_A" || tc["type"] != "function" || fn["name"] != "get_weather" || fn["arguments"] != "" {
		t.Errorf("tool call start: %v", tc)
	}
	var args strings.Builder
	for _, c := range chunks[3:5] {
		d, _ := delta(t, c)
		tc := d["tool_calls"].([]any)[0].(map[string]any)
		if tc["index"] != float64(0) {
			t.Errorf("fragments must keep index 0: %v", tc)
		}
		args.WriteString(tc["function"].(map[string]any)["arguments"].(string))
	}
	if args.String() != `{"city":"Paris"}` {
		t.Errorf("assembled arguments = %q", args.String())
	}
	d, _ = delta(t, chunks[5])
	if tc := d["tool_calls"].([]any)[0].(map[string]any); tc["index"] != float64(1) || tc["id"] != "toolu_B" {
		t.Errorf("second tool call must get OpenAI index 1 (not the block index 3): %v", tc)
	}
	if _, f := delta(t, chunks[7]); f != "tool_calls" {
		t.Errorf("finish_reason %v", f)
	}
}

func TestEventsToChunksErrorAndBadJSON(t *testing.T) {
	c := NewEventToChunks(1)
	_, err := c.Feed("error", []byte(`{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`))
	if se, ok := err.(*StreamError); !ok || se.Type != "overloaded_error" {
		t.Fatalf("want StreamError, got %v", err)
	}
	if _, err := c.Feed("message_start", []byte(`{nope`)); err == nil {
		t.Fatal("bad JSON must error")
	}
	if out, err := c.Feed("some_future_event", []byte(`{"type":"some_future_event"}`)); err != nil || out != nil {
		t.Fatalf("unknown events are ignored: %v %v", out, err)
	}
}

func TestMessageDeltaCanCarryInputUsage(t *testing.T) {
	_, c := feedAll(t, []rawEv{
		{"message_start", `{"type":"message_start","message":{"id":"msg_3","model":"m","usage":{"input_tokens":1,"output_tokens":1}}}`},
		{"message_delta", `{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":50,"output_tokens":9,"cache_read_input_tokens":20}}`},
	})
	if u := c.Usage(); u.PromptTokens != 70 || u.CachedTokens != 20 || u.CompletionTokens != 9 {
		t.Fatalf("newer API reports input usage in message_delta: %+v", u)
	}
}

// ---------- OpenAI chunks -> Anthropic events ----------

func collect(t *testing.T, tr *ChunksToEvents, chunks []string, usage *chat.Usage) []Event {
	t.Helper()
	var out []Event
	for _, c := range chunks {
		out = append(out, tr.Feed([]byte(c))...)
	}
	return append(out, tr.Finish(usage)...)
}

func names(evs []Event) string {
	var n []string
	for _, e := range evs {
		n = append(n, e.Name)
	}
	return strings.Join(n, ",")
}

func field(t *testing.T, e Event, path ...string) any {
	t.Helper()
	var v any
	json.Unmarshal(e.Data, &v)
	for _, p := range path {
		m, ok := v.(map[string]any)
		if !ok {
			t.Fatalf("path %v: not an object at %q in %s", path, p, e.Data)
		}
		v = m[p]
	}
	return v
}

func TestChunksToEventsText(t *testing.T) {
	evs := collect(t, NewChunksToEvents("claude-sonnet-5-5"), []string{
		`{"id":"chatcmpl-AAA","choices":[{"delta":{"role":"assistant","content":""},"finish_reason":null}]}`,
		`{"id":"chatcmpl-AAA","choices":[{"delta":{"content":"Hel"},"finish_reason":null}]}`,
		`{"id":"chatcmpl-AAA","choices":[{"delta":{"content":"lo"},"finish_reason":null}]}`,
		`{"id":"chatcmpl-AAA","choices":[{"delta":{},"finish_reason":"length"}]}`,
	}, &chat.Usage{PromptTokens: 100, CompletionTokens: 5, CachedTokens: 40})
	if got := names(evs); got != "message_start,content_block_start,content_block_delta,content_block_delta,content_block_stop,message_delta,message_stop" {
		t.Fatalf("event order: %s", got)
	}
	if field(t, evs[0], "message", "id") != "msg_AAA" || field(t, evs[0], "message", "model") != "claude-sonnet-5-5" || field(t, evs[0], "type") != "message_start" {
		t.Errorf("message_start: %s", evs[0].Data)
	}
	if field(t, evs[2], "delta", "type") != "text_delta" || field(t, evs[2], "delta", "text") != "Hel" || field(t, evs[2], "index") != float64(0) {
		t.Errorf("delta: %s", evs[2].Data)
	}
	if field(t, evs[5], "delta", "stop_reason") != "max_tokens" || field(t, evs[5], "usage", "output_tokens") != float64(5) ||
		field(t, evs[5], "usage", "input_tokens") != float64(60) || field(t, evs[5], "usage", "cache_read_input_tokens") != float64(40) {
		t.Errorf("message_delta: %s", evs[5].Data)
	}
}

func TestChunksToEventsTextThenToolCalls(t *testing.T) {
	evs := collect(t, NewChunksToEvents("m"), []string{
		`{"id":"c1","choices":[{"delta":{"role":"assistant","content":null},"finish_reason":null}]}`,
		`{"id":"c1","choices":[{"delta":{"content":"Checking"},"finish_reason":null}]}`,
		`{"id":"c1","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_weather","arguments":""}}]},"finish_reason":null}]}`,
		`{"id":"c1","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"arguments":"{\"city\":"}}]},"finish_reason":null}]}`, // provider repeats the id
		`{"id":"c1","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"Paris\"}"}}]},"finish_reason":null}]}`,
		`{"id":"c1","choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_2","type":"function","function":{"name":"get_time","arguments":"{}"}}]},"finish_reason":null}]}`,
		`{"id":"c1","choices":[{"delta":{},"finish_reason":"tool_calls"}]}`,
	}, nil)
	want := "message_start,content_block_start,content_block_delta,content_block_stop," + // text block 0
		"content_block_start,content_block_delta,content_block_delta,content_block_stop," + // tool block 1
		"content_block_start,content_block_delta,content_block_stop," + // tool block 2
		"message_delta,message_stop"
	if got := names(evs); got != want {
		t.Fatalf("event order:\n got %s\nwant %s", got, want)
	}
	if field(t, evs[4], "index") != float64(1) || field(t, evs[4], "content_block", "type") != "tool_use" || field(t, evs[4], "content_block", "id") != "call_1" || field(t, evs[4], "content_block", "name") != "get_weather" {
		t.Errorf("tool block start: %s", evs[4].Data)
	}
	var args string
	for _, e := range evs[5:7] {
		if field(t, e, "index") != float64(1) || field(t, e, "delta", "type") != "input_json_delta" {
			t.Errorf("arg fragment: %s", e.Data)
		}
		args += field(t, e, "delta", "partial_json").(string)
	}
	if args != `{"city":"Paris"}` {
		t.Errorf("args = %q", args)
	}
	if field(t, evs[8], "index") != float64(2) || field(t, evs[8], "content_block", "id") != "call_2" {
		t.Errorf("second tool block: %s", evs[8].Data)
	}
	if field(t, evs[11], "delta", "stop_reason") != "tool_use" || field(t, evs[11], "usage", "output_tokens") != float64(0) {
		t.Errorf("message_delta without usage: %s", evs[11].Data)
	}
}

func TestChunksToEventsEmptyStreamStillWellFormed(t *testing.T) {
	evs := collect(t, NewChunksToEvents("m"), nil, nil)
	if names(evs) != "message_start,message_delta,message_stop" {
		t.Fatalf("%s", names(evs))
	}
	// usage-only / empty-choices chunks never create blocks
	evs = collect(t, NewChunksToEvents("m"), []string{`{"id":"x","choices":[],"usage":{"prompt_tokens":1}}`, `not json`}, nil)
	if names(evs) != "message_start,message_delta,message_stop" {
		t.Fatalf("%s", names(evs))
	}
}

func TestChunksToEventsToolIndexWithoutIDStillOpensBlock(t *testing.T) {
	evs := collect(t, NewChunksToEvents("m"), []string{
		`{"id":"c","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"f","arguments":"{}"}}]},"finish_reason":null}]}`,
	}, nil)
	if got := names(evs); got != "message_start,content_block_start,content_block_delta,content_block_stop,message_delta,message_stop" {
		t.Fatalf("%s", got)
	}
	if id := field(t, evs[1], "content_block", "id").(string); !strings.HasPrefix(id, "toolu_") {
		t.Errorf("synthetic id %q", id)
	}
}
