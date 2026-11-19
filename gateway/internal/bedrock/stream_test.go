package bedrock

import (
	"encoding/json"
	"testing"
)

type sev struct {
	typ, payload string
}

func feed(t *testing.T, c *StreamConverter, evs ...sev) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, e := range evs {
		cs, err := c.Feed(e.typ, []byte(e.payload))
		if err != nil {
			t.Fatalf("%s: %v", e.typ, err)
		}
		for _, ch := range cs {
			var m map[string]any
			if err := json.Unmarshal(ch.Data, &m); err != nil {
				t.Fatalf("chunk is not JSON: %s", ch.Data)
			}
			out = append(out, m)
		}
	}
	return out
}

func delta(m map[string]any) map[string]any {
	return m["choices"].([]any)[0].(map[string]any)["delta"].(map[string]any)
}
func finish(m map[string]any) any { return m["choices"].([]any)[0].(map[string]any)["finish_reason"] }

func TestStreamTextRoleFinishAndUsage(t *testing.T) {
	c := NewStreamConverter(1700000000, "rid", "model-x")
	out := feed(t, c,
		sev{"messageStart", `{"role":"assistant"}`},
		sev{"contentBlockDelta", `{"contentBlockIndex":0,"delta":{"text":"Hel"}}`},
		sev{"contentBlockDelta", `{"contentBlockIndex":0,"delta":{"text":"lo"}}`},
		sev{"contentBlockDelta", `{"contentBlockIndex":0,"delta":{"reasoningContent":{"text":"thinking"}}}`}, // no OpenAI equivalent: dropped
		sev{"contentBlockStop", `{"contentBlockIndex":0}`},
		sev{"messageStop", `{"stopReason":"max_tokens"}`},
		sev{"metadata", `{"usage":{"inputTokens":60,"outputTokens":7,"totalTokens":67,"cacheReadInputTokens":30,"cacheWriteInputTokens":10},"metrics":{"latencyMs":9}}`})
	if len(out) != 4 {
		t.Fatalf("want role, 2 text chunks, finish = 4 chunks, got %d: %v", len(out), out)
	}
	if delta(out[0])["role"] != "assistant" || delta(out[1])["content"] != "Hel" || delta(out[2])["content"] != "lo" || finish(out[3]) != "length" {
		t.Errorf("chunks: %v", out)
	}
	if out[0]["id"] != "chatcmpl-rid" || out[0]["model"] != "model-x" || out[0]["object"] != "chat.completion.chunk" {
		t.Errorf("envelope: %v", out[0])
	}
	if !c.SawFinish() {
		t.Error("messageStop must count as finished")
	}
	last := c.Finish()
	if last == nil || !last.UsageOnly || last.Usage.PromptTokens != 100 || last.Usage.CompletionTokens != 7 || last.Usage.CachedTokens != 30 || last.Usage.CacheCreationTokens != 10 {
		t.Fatalf("usage chunk: %+v", last)
	}
	var m map[string]any
	_ = json.Unmarshal(last.Data, &m)
	if len(m["choices"].([]any)) != 0 || m["usage"].(map[string]any)["prompt_tokens"] != float64(100) {
		t.Errorf("usage-only chunk shape: %s", last.Data)
	}
}

func TestStreamToolCallsAcrossBlocks(t *testing.T) {
	c := NewStreamConverter(1, "rid", "m")
	out := feed(t, c,
		sev{"messageStart", `{"role":"assistant"}`},
		sev{"contentBlockDelta", `{"contentBlockIndex":0,"delta":{"text":"Checking."}}`},
		sev{"contentBlockStop", `{"contentBlockIndex":0}`},
		// Converse block indexes (1 and 3) are NOT the OpenAI tool indexes (0 and 1)
		sev{"contentBlockStart", `{"contentBlockIndex":1,"start":{"toolUse":{"toolUseId":"tu_a","name":"get_weather"}}}`},
		sev{"contentBlockDelta", `{"contentBlockIndex":1,"delta":{"toolUse":{"input":"{\"city\":"}}}`},
		sev{"contentBlockDelta", `{"contentBlockIndex":1,"delta":{"toolUse":{"input":"\"Paris\"}"}}}`},
		sev{"contentBlockStop", `{"contentBlockIndex":1}`},
		sev{"contentBlockStart", `{"contentBlockIndex":3,"start":{"toolUse":{"toolUseId":"tu_b","name":"get_time"}}}`},
		sev{"contentBlockDelta", `{"contentBlockIndex":3,"delta":{"toolUse":{"input":"{}"}}}`},
		sev{"messageStop", `{"stopReason":"tool_use"}`})
	type tc struct {
		idx          int
		id, name, ar string
	}
	var calls []tc
	var text, fin string
	for _, ch := range out {
		if f := finish(ch); f != nil {
			fin = f.(string)
		}
		d := delta(ch)
		if s, ok := d["content"].(string); ok {
			text += s
		}
		for _, x := range asAnySlice(d["tool_calls"]) {
			m := x.(map[string]any)
			idx := int(m["index"].(float64))
			fn := m["function"].(map[string]any)
			if id, ok := m["id"].(string); ok { // the opening chunk of a call
				calls = append(calls, tc{idx: idx, id: id, name: fn["name"].(string)})
			}
			for i := range calls {
				if calls[i].idx == idx {
					calls[i].ar += fn["arguments"].(string)
				}
			}
		}
	}
	if text != "Checking." || fin != "tool_calls" || len(calls) != 2 {
		t.Fatalf("text=%q finish=%q calls=%+v", text, fin, calls)
	}
	if calls[0] != (tc{0, "tu_a", "get_weather", `{"city":"Paris"}`}) || calls[1] != (tc{1, "tu_b", "get_time", `{}`}) {
		t.Errorf("calls: %+v", calls)
	}
}

func asAnySlice(v any) []any { s, _ := v.([]any); return s }

func TestStreamEdgeCases(t *testing.T) {
	// no messageStart: the role chunk still comes first
	c := NewStreamConverter(1, "r", "m")
	out := feed(t, c, sev{"contentBlockDelta", `{"contentBlockIndex":0,"delta":{"text":"x"}}`})
	if len(out) != 2 || delta(out[0])["role"] != "assistant" {
		t.Errorf("lazy role chunk: %v", out)
	}
	// unknown events are ignored, a missing metadata means no usage chunk and no usage
	c = NewStreamConverter(1, "r", "m")
	feed(t, c, sev{"someFutureEvent", `{}`}, sev{"messageStop", `{"stopReason":"end_turn"}`})
	if c.Finish() != nil || c.Usage() != nil || !c.SawFinish() {
		t.Error("no metadata: no usage")
	}
	// tool input for a block that never started is a protocol error, not silently dropped
	c = NewStreamConverter(1, "r", "m")
	if _, err := c.Feed("contentBlockDelta", []byte(`{"contentBlockIndex":5,"delta":{"toolUse":{"input":"{}"}}}`)); err == nil {
		t.Error("tool input for an unknown block must fail")
	}
	// garbage payloads are errors
	for _, ev := range []string{"contentBlockStart", "contentBlockDelta", "messageStop", "metadata"} {
		if _, err := NewStreamConverter(1, "r", "m").Feed(ev, []byte(`not json`)); err == nil {
			t.Errorf("%s with a bad payload must fail", ev)
		}
	}
	// a stop reason of "stop" with tool calls present still reports tool_calls; guardrails map to content_filter
	c = NewStreamConverter(1, "r", "m")
	out = feed(t, c, sev{"messageStop", `{"stopReason":"guardrail_intervened"}`})
	if finish(out[len(out)-1]) != "content_filter" {
		t.Errorf("guardrail: %v", out)
	}
	for typ, want := range map[string]int{"throttlingException": 429, "serviceUnavailableException": 503, "validationException": 400, "modelTimeoutException": 408,
		"internalServerException": 502, "modelStreamErrorException": 502, "somethingNew": 502, "accessDeniedException": 403} {
		if got := ExceptionStatus(typ); got != want {
			t.Errorf("ExceptionStatus(%s) = %d, want %d", typ, got, want)
		}
	}
}
