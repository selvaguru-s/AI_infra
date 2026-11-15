package responses

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

func norm(t *testing.T, s string) any {
	t.Helper()
	var v any
	if err := json.Unmarshal([]byte(s), &v); err != nil {
		t.Fatalf("bad JSON %q: %v", s, err)
	}
	return v
}

func asAny(v any) any { b, _ := json.Marshal(v); var o any; json.Unmarshal(b, &o); return o }

func eq(t *testing.T, name string, got any, want string) {
	t.Helper()
	if g, w := asAny(got), norm(t, want); !reflect.DeepEqual(g, w) {
		gb, _ := json.MarshalIndent(g, "", " ")
		wb, _ := json.MarshalIndent(w, "", " ")
		t.Errorf("%s mismatch\n got: %s\nwant: %s", name, gb, wb)
	}
}

func parse(t *testing.T, body string) *Request {
	t.Helper()
	r, err := Parse([]byte(body))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	return r
}

func canon(t *testing.T, body string) map[string]json.RawMessage {
	t.Helper()
	c, err := ToChatRequest(parse(t, body))
	if err != nil {
		t.Fatalf("ToChatRequest: %v", err)
	}
	return c.Raw
}

func TestParseRejectsWhatItCannotServeSafely(t *testing.T) {
	ok := `"model":"m","input":"hi"`
	for name, body := range map[string]string{
		"not json": `x`, "no model": `{"input":"hi"}`, "no input": `{"model":"m"}`, "empty input": `{"model":"m","input":""}`, "empty list": `{"model":"m","input":[]}`,
		"previous_response_id": `{` + ok + `,"previous_response_id":"resp_123"}`,
		"conversation":         `{` + ok + `,"conversation":"conv_1"}`,
		"stored prompt":        `{` + ok + `,"prompt":{"id":"pmpt_1"}}`,
		"background":           `{` + ok + `,"background":true}`,
		"store true":           `{` + ok + `,"store":true}`,
		"hosted tool":          `{` + ok + `,"tools":[{"type":"web_search_preview"}]}`,
		"bad stream":           `{` + ok + `,"stream":"yes"}`,
	} {
		if _, err := Parse([]byte(body)); err == nil {
			t.Errorf("%s: expected an error", name)
		} else if _, isRE := err.(*chat.RequestError); !isRE {
			t.Errorf("%s: want RequestError, got %T", name, err)
		}
	}
	// these are fine: explicit nulls, store:false, function tools
	parse(t, `{`+ok+`,"previous_response_id":null,"conversation":null,"store":false,"background":false,"tools":[{"type":"function","name":"f","parameters":{"type":"object"}}]}`)
	// stored state can never be referenced: this is the tenant-isolation rule
	_, err := Parse([]byte(`{` + ok + `,"previous_response_id":"resp_OTHER_TENANTS"}`))
	if err == nil || !strings.Contains(err.Error(), "stateless") {
		t.Errorf("error should explain statelessness: %v", err)
	}
}

func TestNativeBodyForcesStoreOff(t *testing.T) {
	r := parse(t, `{"model":"public","input":"hi","reasoning":{"effort":"low"},"include":["x"]}`)
	var out map[string]json.RawMessage
	json.Unmarshal(r.NativeBody("gpt-5"), &out)
	if string(out["model"]) != `"gpt-5"` || string(out["store"]) != "false" || out["reasoning"] == nil || out["include"] == nil {
		t.Fatalf("%s", r.NativeBody("gpt-5"))
	}
}

func TestToChatSimpleAndInstructions(t *testing.T) {
	c := canon(t, `{"model":"m","input":"hello","instructions":"Be brief","max_output_tokens":50,"temperature":0.3,"top_p":0.9,"user":"u1","stream":true,"reasoning":{"effort":"high"}}`)
	eq(t, "messages", c["messages"], `[{"role":"system","content":"Be brief"},{"role":"user","content":"hello"}]`)
	eq(t, "scalars", map[string]any{"mt": c["max_tokens"], "t": c["temperature"], "p": c["top_p"], "u": c["user"], "s": c["stream"]}, `{"mt":50,"t":0.3,"p":0.9,"u":"u1","s":true}`)
	if _, has := c["reasoning"]; has {
		t.Error("reasoning has no canonical equivalent and is dropped")
	}
}

func TestToChatInputItems(t *testing.T) {
	c := canon(t, `{"model":"m","input":[
	  {"role":"developer","content":"dev rules"},
	  {"role":"user","content":[{"type":"input_text","text":"what is this?"},{"type":"input_image","image_url":"data:image/png;base64,AAAA","detail":"auto"}]},
	  {"type":"message","role":"assistant","content":[{"type":"output_text","text":"Checking"}]},
	  {"type":"function_call","call_id":"call_1","name":"get_weather","arguments":"{\"city\":\"Paris\"}"},
	  {"type":"function_call","call_id":"call_2","name":"get_time","arguments":""},
	  {"type":"function_call_output","call_id":"call_1","output":"18C"},
	  {"type":"function_call_output","call_id":"call_2","output":"noon"},
	  {"type":"reasoning","id":"rs_1","summary":[]},
	  {"role":"user","content":"thanks"}]}`)
	eq(t, "messages", c["messages"], `[
	  {"role":"developer","content":"dev rules"},
	  {"role":"user","content":[{"type":"text","text":"what is this?"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}}]},
	  {"role":"assistant","content":"Checking","tool_calls":[{"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Paris\"}"}},{"id":"call_2","type":"function","function":{"name":"get_time","arguments":"{}"}}]},
	  {"role":"tool","tool_call_id":"call_1","content":"18C"},
	  {"role":"tool","tool_call_id":"call_2","content":"noon"},
	  {"role":"user","content":"thanks"}]`)
	// a function_call with no preceding assistant text starts its own assistant message
	c = canon(t, `{"model":"m","input":[{"role":"user","content":"q"},{"type":"function_call","call_id":"c","name":"f","arguments":"{}"}]}`)
	eq(t, "messages", c["messages"], `[{"role":"user","content":"q"},{"role":"assistant","content":null,"tool_calls":[{"id":"c","type":"function","function":{"name":"f","arguments":"{}"}}]}]`)
}

func TestToChatToolsChoiceAndFormat(t *testing.T) {
	c := canon(t, `{"model":"m","input":"x","tools":[{"type":"function","name":"f","description":"d","parameters":{"type":"object","properties":{"a":{"type":"string"}}},"strict":true},{"type":"function","name":"g"}],
	  "tool_choice":{"type":"function","name":"f"},"parallel_tool_calls":false,
	  "text":{"format":{"type":"json_schema","name":"out","schema":{"type":"object"},"strict":true}}}`)
	eq(t, "tools", c["tools"], `[{"type":"function","function":{"name":"f","description":"d","parameters":{"type":"object","properties":{"a":{"type":"string"}}}}},
	  {"type":"function","function":{"name":"g","parameters":{"type":"object","properties":{}}}}]`)
	eq(t, "tool_choice", c["tool_choice"], `{"type":"function","function":{"name":"f"}}`)
	eq(t, "parallel", c["parallel_tool_calls"], `false`)
	eq(t, "format", c["response_format"], `{"type":"json_schema","json_schema":{"name":"out","schema":{"type":"object"},"strict":true}}`)
	for _, tc := range []string{"auto", "none", "required"} {
		eq(t, tc, canon(t, `{"model":"m","input":"x","tool_choice":"`+tc+`"}`)["tool_choice"], `"`+tc+`"`)
	}
	eq(t, "json_object", canon(t, `{"model":"m","input":"x","text":{"format":{"type":"json_object"}}}`)["response_format"], `{"type":"json_object"}`)
	if _, has := canon(t, `{"model":"m","input":"x","text":{"format":{"type":"text"}}}`)["response_format"]; has {
		t.Error("plain text format adds nothing")
	}
}

func TestToChatRejections(t *testing.T) {
	for name, body := range map[string]string{
		"file input":     `{"model":"m","input":[{"role":"user","content":[{"type":"input_file","file_id":"f"}]}]}`,
		"image file_id":  `{"model":"m","input":[{"role":"user","content":[{"type":"input_image","file_id":"f"}]}]}`,
		"item reference": `{"model":"m","input":[{"type":"item_reference","id":"msg_1"}]}`,
		"bad role":       `{"model":"m","input":[{"role":"wizard","content":"x"}]}`,
		"only reasoning": `{"model":"m","input":[{"type":"reasoning","id":"r"}]}`,
	} {
		if _, err := ToChatRequest(parse(t, body)); err == nil {
			t.Errorf("%s: expected an error", name)
		} else if _, ok := err.(*chat.RequestError); !ok {
			t.Errorf("%s: %T", name, err)
		}
	}
}

var now = time.Unix(1_700_000_000, 0)

func TestFromChatResponseTextAndTools(t *testing.T) {
	req := parse(t, `{"model":"gpt-5-mini","input":"hi","instructions":"Be brief","temperature":0.5,"tools":[{"type":"function","name":"get_weather","parameters":{"type":"object"}}]}`)
	out, err := FromChatResponse([]byte(`{"id":"chatcmpl-ABC","model":"gpt-5-mini-2026","choices":[{"message":{"role":"assistant","content":"Hello","tool_calls":[{"id":"call_9","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Paris\"}"}}]},"finish_reason":"tool_calls"}],
	  "usage":{"prompt_tokens":100,"completion_tokens":7,"total_tokens":107,"prompt_tokens_details":{"cached_tokens":40}}}`), req, now)
	if err != nil {
		t.Fatal(err)
	}
	var r map[string]any
	json.Unmarshal(out, &r)
	// fields the official SDK requires
	for _, k := range []string{"id", "object", "created_at", "model", "output", "parallel_tool_calls", "tool_choice", "tools", "status", "metadata", "error", "incomplete_details", "instructions", "temperature", "text", "usage"} {
		if _, ok := r[k]; !ok {
			t.Errorf("missing %q", k)
		}
	}
	if r["id"] != "resp_ABC" || r["object"] != "response" || r["status"] != "completed" || r["model"] != "gpt-5-mini-2026" || r["instructions"] != "Be brief" || r["temperature"] != 0.5 || r["store"] != false {
		t.Errorf("response fields: %s", out)
	}
	eq(t, "output", r["output"], `[
	  {"id":"msg_ABC","type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":"Hello","annotations":[]}]},
	  {"id":"fc_call_9","type":"function_call","status":"completed","call_id":"call_9","name":"get_weather","arguments":"{\"city\":\"Paris\"}"}]`)
	eq(t, "usage", r["usage"], `{"input_tokens":100,"output_tokens":7,"total_tokens":107,"input_tokens_details":{"cached_tokens":40},"output_tokens_details":{"reasoning_tokens":0}}`)
	if len(r["tools"].([]any)) != 1 {
		t.Error("tools are echoed")
	}
}

func TestFromChatResponseStatuses(t *testing.T) {
	req := parse(t, `{"model":"m","input":"x"}`)
	for finish, want := range map[string]string{"stop": "completed", "tool_calls": "completed", "length": "incomplete", "content_filter": "incomplete"} {
		out, _ := FromChatResponse([]byte(`{"id":"c","choices":[{"message":{"content":"x"},"finish_reason":"`+finish+`"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}`), req, now)
		var r struct {
			Status     string
			Incomplete *struct{ Reason string } `json:"incomplete_details"`
		}
		json.Unmarshal(out, &r)
		if r.Status != want || (want == "incomplete") != (r.Incomplete != nil) {
			t.Errorf("%s: %s %v", finish, r.Status, r.Incomplete)
		}
	}
	out, _ := FromChatResponse([]byte(`{"id":"c","choices":[{"message":{"content":"x"},"finish_reason":"length"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}`), req, now)
	if !strings.Contains(string(out), `"reason":"max_output_tokens"`) {
		t.Errorf("%s", out)
	}
	// empty reply: no output items but still a valid response
	out, _ = FromChatResponse([]byte(`{"id":"c","choices":[{"message":{"content":null},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":0}}`), req, now)
	if !strings.Contains(string(out), `"output":[]`) {
		t.Errorf("%s", out)
	}
	if _, err := FromChatResponse([]byte(`{"choices":[]}`), req, now); err == nil {
		t.Error("no usage => error (cannot bill)")
	}
}

func TestParseUsageNativeShapes(t *testing.T) {
	u, ok := ParseUsage([]byte(`{"usage":{"input_tokens":100,"output_tokens":20,"total_tokens":120,"input_tokens_details":{"cached_tokens":64}}}`))
	if !ok || u.PromptTokens != 100 || u.CompletionTokens != 20 || u.CachedTokens != 64 || u.TotalTokens != 120 {
		t.Fatalf("%+v %v", u, ok)
	}
	u, ok = ParseUsage([]byte(`{"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":6}}}`))
	if !ok || u.TotalTokens != 11 {
		t.Fatalf("event shape: %+v %v", u, ok)
	}
	if _, ok := ParseUsage([]byte(`{"type":"response.created","response":{}}`)); ok {
		t.Error("no usage yet")
	}
}

// ---------- stream translation ----------

func names(evs []Event) string {
	var n []string
	for _, e := range evs {
		n = append(n, e.Name)
	}
	return strings.Join(n, ",")
}

func data(t *testing.T, e Event) map[string]any {
	var m map[string]any
	if err := json.Unmarshal(e.Data, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func run(t *testing.T, chunks []string, usage *chat.Usage) []Event {
	t.Helper()
	tr := NewChunksToEvents(parse(t, `{"model":"gpt-5-mini","input":"hi"}`), "gpt-5-mini", now)
	var out []Event
	for _, c := range chunks {
		out = append(out, tr.Feed([]byte(c))...)
	}
	return append(out, tr.Finish(usage)...)
}

func TestStreamText(t *testing.T) {
	evs := run(t, []string{
		`{"id":"chatcmpl-X","model":"gpt-5-mini-2026","choices":[{"delta":{"role":"assistant","content":""},"finish_reason":null}]}`,
		`{"id":"chatcmpl-X","choices":[{"delta":{"content":"Hel"},"finish_reason":null}]}`,
		`{"id":"chatcmpl-X","choices":[{"delta":{"content":"lo"},"finish_reason":null}]}`,
		`{"id":"chatcmpl-X","choices":[{"delta":{},"finish_reason":"stop"}]}`,
	}, &chat.Usage{PromptTokens: 10, CompletionTokens: 3, TotalTokens: 13, CachedTokens: 2})
	want := "response.created,response.in_progress,response.output_item.added,response.content_part.added,response.output_text.delta,response.output_text.delta," +
		"response.output_text.done,response.content_part.done,response.output_item.done,response.completed"
	if names(evs) != want {
		t.Fatalf("events:\n%s\nwant\n%s", names(evs), want)
	}
	for i, e := range evs { // every event is typed and strictly sequenced
		d := data(t, e)
		if d["type"] != e.Name || d["sequence_number"] != float64(i) {
			t.Errorf("event %d: %s", i, e.Data)
		}
	}
	if d := data(t, evs[4]); d["delta"] != "Hel" || d["output_index"] != float64(0) || d["content_index"] != float64(0) || d["item_id"] == "" {
		t.Errorf("delta: %v", d)
	}
	if d := data(t, evs[6]); d["text"] != "Hello" {
		t.Errorf("output_text.done carries the full text: %v", d)
	}
	final := data(t, evs[9])["response"].(map[string]any)
	out := final["output"].([]any)[0].(map[string]any)
	if final["status"] != "completed" || final["id"] != "resp_X" || out["type"] != "message" || out["content"].([]any)[0].(map[string]any)["text"] != "Hello" {
		t.Errorf("final response: %s", evs[9].Data)
	}
	if u := final["usage"].(map[string]any); u["input_tokens"] != float64(10) || u["output_tokens"] != float64(3) {
		t.Errorf("usage: %v", u)
	}
	created := data(t, evs[0])["response"].(map[string]any)
	if created["status"] != "in_progress" || len(created["output"].([]any)) != 0 {
		t.Errorf("response.created: %v", created)
	}
}

func TestStreamTextThenToolCalls(t *testing.T) {
	evs := run(t, []string{
		`{"id":"c1","choices":[{"delta":{"content":"Checking"},"finish_reason":null}]}`,
		`{"id":"c1","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_A","type":"function","function":{"name":"get_weather","arguments":""}}]},"finish_reason":null}]}`,
		`{"id":"c1","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_A","function":{"arguments":"{\"city\":"}}]},"finish_reason":null}]}`,
		`{"id":"c1","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"Paris\"}"}}]},"finish_reason":null}]}`,
		`{"id":"c1","choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_B","function":{"name":"get_time","arguments":"{}"}}]},"finish_reason":null}]}`,
		`{"id":"c1","choices":[{"delta":{},"finish_reason":"tool_calls"}]}`,
	}, nil)
	want := "response.created,response.in_progress," +
		"response.output_item.added,response.content_part.added,response.output_text.delta,response.output_text.done,response.content_part.done,response.output_item.done," + // text item 0
		"response.output_item.added,response.function_call_arguments.delta,response.function_call_arguments.delta,response.function_call_arguments.done,response.output_item.done," + // call A: item 1
		"response.output_item.added,response.function_call_arguments.delta,response.function_call_arguments.done,response.output_item.done," + // call B: item 2
		"response.completed"
	if names(evs) != want {
		t.Fatalf("events:\n%s\nwant\n%s", names(evs), want)
	}
	if d := data(t, evs[8]); d["output_index"] != float64(1) || d["item"].(map[string]any)["call_id"] != "call_A" || d["item"].(map[string]any)["name"] != "get_weather" {
		t.Errorf("call A added: %s", evs[8].Data)
	}
	if d := data(t, evs[11]); d["arguments"] != `{"city":"Paris"}` {
		t.Errorf("arguments.done carries the assembled JSON: %s", evs[11].Data)
	}
	final := data(t, evs[len(evs)-1])["response"].(map[string]any)["output"].([]any)
	if len(final) != 3 || final[1].(map[string]any)["arguments"] != `{"city":"Paris"}` || final[2].(map[string]any)["output_index"] != nil {
		t.Errorf("final output: %v", final)
	}
}

func TestStreamIncompleteAndEmptyAndFailure(t *testing.T) {
	evs := run(t, []string{`{"id":"c","choices":[{"delta":{"content":"cut"},"finish_reason":null}]}`, `{"id":"c","choices":[{"delta":{},"finish_reason":"length"}]}`}, nil)
	last := evs[len(evs)-1]
	if last.Name != "response.incomplete" || data(t, last)["response"].(map[string]any)["incomplete_details"].(map[string]any)["reason"] != "max_output_tokens" {
		t.Errorf("length => response.incomplete: %s", last.Data)
	}
	if got := names(run(t, nil, nil)); got != "response.created,response.in_progress,response.completed" {
		t.Errorf("empty stream: %s", got)
	}
	tr := NewChunksToEvents(parse(t, `{"model":"m","input":"x"}`), "m", now)
	tr.Feed([]byte(`{"id":"c","choices":[{"delta":{"content":"a"},"finish_reason":null}]}`))
	f := tr.Failure("upstream_error", "boom")
	if names(f) != "error,response.failed" {
		t.Fatalf("%s", names(f))
	}
	resp := data(t, f[1])["response"].(map[string]any)
	if resp["status"] != "failed" || resp["error"].(map[string]any)["code"] != "upstream_error" {
		t.Errorf("response.failed: %s", f[1].Data)
	}
	// failing before anything was sent still yields a well-formed start
	if got := names(NewChunksToEvents(parse(t, `{"model":"m","input":"x"}`), "m", now).Failure("c", "m")); got != "response.created,response.in_progress,error,response.failed" {
		t.Errorf("%s", got)
	}
}
