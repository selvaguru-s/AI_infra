package anthropic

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

func asAny(t *testing.T, v any) any {
	t.Helper()
	b, _ := json.Marshal(v)
	return norm(t, string(b))
}

func eq(t *testing.T, name string, got any, want string) {
	t.Helper()
	g, w := asAny(t, got), norm(t, want)
	if !reflect.DeepEqual(g, w) {
		gb, _ := json.MarshalIndent(g, "", " ")
		wb, _ := json.MarshalIndent(w, "", " ")
		t.Errorf("%s mismatch\n got: %s\nwant: %s", name, gb, wb)
	}
}

func parseA(t *testing.T, body string) *MessagesRequest {
	t.Helper()
	r, err := ParseMessagesRequest([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func toCanon(t *testing.T, body string) map[string]json.RawMessage {
	t.Helper()
	c, err := ToChatRequest(parseA(t, body))
	if err != nil {
		t.Fatalf("ToChatRequest: %v", err)
	}
	return c.Raw
}

// ---------- parsing ----------

func TestParseMessagesRequestValidation(t *testing.T) {
	for name, body := range map[string]string{
		"not json":       `x`,
		"no model":       `{"max_tokens":5,"messages":[{"role":"user","content":"x"}]}`,
		"no messages":    `{"model":"m","max_tokens":5}`,
		"empty messages": `{"model":"m","max_tokens":5,"messages":[]}`,
		"no max_tokens":  `{"model":"m","messages":[{"role":"user","content":"x"}]}`,
		"zero max":       `{"model":"m","max_tokens":0,"messages":[{"role":"user","content":"x"}]}`,
		"bad stream":     `{"model":"m","max_tokens":5,"stream":"y","messages":[{"role":"user","content":"x"}]}`,
	} {
		if _, err := ParseMessagesRequest([]byte(body)); err == nil {
			t.Errorf("%s: expected error", name)
		}
	}
	r := parseA(t, `{"model":"m","max_tokens":5,"cache_control_future":1,"messages":[{"role":"user","content":"x"}]}`)
	var out map[string]json.RawMessage
	json.Unmarshal(r.Body("claude-x"), &out)
	if string(out["model"]) != `"claude-x"` || string(out["cache_control_future"]) != "1" {
		t.Fatal("Body must replace the model and keep every other field")
	}
}

func TestAnthropicUsageIsNormalized(t *testing.T) {
	u, err := ParseUsage([]byte(`{"usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":100,"cache_creation_input_tokens":20}}`))
	if err != nil || u.PromptTokens != 130 || u.CachedTokens != 100 || u.CacheCreationTokens != 20 || u.CompletionTokens != 5 || u.TotalTokens != 135 {
		t.Fatalf("%+v %v", u, err)
	}
	if _, err := ParseUsage([]byte(`{}`)); err == nil {
		t.Fatal("missing usage must be an error")
	}
}

// ---------- Anthropic request -> canonical ----------

func TestToCanonicalBasic(t *testing.T) {
	c := toCanon(t, `{"model":"gpt-5-mini","max_tokens":100,"temperature":0.4,"top_p":0.9,"top_k":40,"stop_sequences":["END"],
	  "metadata":{"user_id":"u-1"},"system":[{"type":"text","text":"Be brief.","cache_control":{"type":"ephemeral"}},{"type":"text","text":"Be kind."}],
	  "messages":[{"role":"user","content":"hi"},{"role":"assistant","content":[{"type":"text","text":"hello"}]},
	              {"role":"user","content":[{"type":"text","text":"again"}]}]}`)
	eq(t, "messages", c["messages"], `[{"role":"system","content":"Be brief.\nBe kind."},{"role":"user","content":"hi"},
	  {"role":"assistant","content":"hello"},{"role":"user","content":"again"}]`)
	eq(t, "scalars", map[string]any{"max_tokens": c["max_tokens"], "temperature": c["temperature"], "top_p": c["top_p"], "stop": c["stop"], "user": c["user"]},
		`{"max_tokens":100,"temperature":0.4,"top_p":0.9,"stop":["END"],"user":"u-1"}`)
	if _, has := c["top_k"]; has {
		t.Error("top_k has no OpenAI equivalent and must be dropped")
	}
}

func TestToCanonicalImages(t *testing.T) {
	c := toCanon(t, `{"model":"m","max_tokens":5,"messages":[{"role":"user","content":[
	  {"type":"text","text":"what is this?"},
	  {"type":"image","source":{"type":"base64","media_type":"image/png","data":"AAAA"}},
	  {"type":"image","source":{"type":"url","url":"https://x/y.png"}}]}]}`)
	eq(t, "messages", c["messages"], `[{"role":"user","content":[{"type":"text","text":"what is this?"},
	  {"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}},{"type":"image_url","image_url":{"url":"https://x/y.png"}}]}]`)
	req, _ := ToChatRequest(parseA(t, `{"model":"m","max_tokens":5,"messages":[{"role":"user","content":[{"type":"image","source":{"type":"url","url":"https://x"}}]}]}`))
	if !req.HasImages() {
		t.Error("canonical request must report images so capability checks work")
	}
}

func TestToCanonicalToolRoundTripOrdering(t *testing.T) {
	c := toCanon(t, `{"model":"m","max_tokens":50,
	  "tools":[{"name":"get_weather","description":"Weather","input_schema":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}],
	  "tool_choice":{"type":"any","disable_parallel_tool_use":true},
	  "messages":[
	    {"role":"user","content":"weather in Paris?"},
	    {"role":"assistant","content":[{"type":"text","text":"Checking."},{"type":"tool_use","id":"toolu_1","name":"get_weather","input":{"city":"Paris"}}]},
	    {"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"18C sunny"},{"type":"text","text":"and then?"}]}]}`)
	eq(t, "messages", c["messages"], `[
	  {"role":"user","content":"weather in Paris?"},
	  {"role":"assistant","content":"Checking.","tool_calls":[{"id":"toolu_1","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Paris\"}"}}]},
	  {"role":"tool","tool_call_id":"toolu_1","content":"18C sunny"},
	  {"role":"user","content":"and then?"}]`)
	eq(t, "tools", c["tools"], `[{"type":"function","function":{"name":"get_weather","description":"Weather","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}]`)
	eq(t, "tool_choice", map[string]any{"tc": c["tool_choice"], "par": c["parallel_tool_calls"]}, `{"tc":"required","par":false}`)
}

func TestToCanonicalToolResultVariants(t *testing.T) {
	c := toCanon(t, `{"model":"m","max_tokens":5,"messages":[
	  {"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"f","input":{}},{"type":"tool_use","id":"t2","name":"g","input":{"a":1}}]},
	  {"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":[{"type":"text","text":"line1"},{"type":"text","text":"line2"}]},
	                            {"type":"tool_result","tool_use_id":"t2","content":"boom","is_error":true}]}]}`)
	eq(t, "messages", c["messages"], `[
	  {"role":"assistant","content":null,"tool_calls":[{"id":"t1","type":"function","function":{"name":"f","arguments":"{}"}},{"id":"t2","type":"function","function":{"name":"g","arguments":"{\"a\":1}"}}]},
	  {"role":"tool","tool_call_id":"t1","content":"line1\nline2"},
	  {"role":"tool","tool_call_id":"t2","content":"Error: boom"}]`)
}

func TestToCanonicalToolChoiceMapping(t *testing.T) {
	tool := `"tools":[{"name":"f","input_schema":{"type":"object"}}],`
	for in, want := range map[string]string{
		`{"type":"auto"}`:            `"auto"`,
		`{"type":"none"}`:            `"none"`,
		`{"type":"tool","name":"f"}`: `{"type":"function","function":{"name":"f"}}`,
	} {
		c := toCanon(t, `{"model":"m","max_tokens":5,`+tool+`"tool_choice":`+in+`,"messages":[{"role":"user","content":"x"}]}`)
		eq(t, in, c["tool_choice"], want)
	}
	// missing input_schema still yields a valid parameters object
	c := toCanon(t, `{"model":"m","max_tokens":5,"tools":[{"name":"f"}],"messages":[{"role":"user","content":"x"}]}`)
	eq(t, "default schema", c["tools"], `[{"type":"function","function":{"name":"f","parameters":{"type":"object","properties":{}}}}]`)
}

func TestToCanonicalRejectsWhatItCannotRepresent(t *testing.T) {
	for name, body := range map[string]string{
		"document block":    `{"model":"m","max_tokens":5,"messages":[{"role":"user","content":[{"type":"document","source":{"type":"base64","media_type":"application/pdf","data":"A"}}]}]}`,
		"server tool":       `{"model":"m","max_tokens":5,"tools":[{"type":"web_search_20250305","name":"web_search"}],"messages":[{"role":"user","content":"x"}]}`,
		"bad role":          `{"model":"m","max_tokens":5,"messages":[{"role":"system","content":"x"}]}`,
		"bad image source":  `{"model":"m","max_tokens":5,"messages":[{"role":"user","content":[{"type":"image","source":{"type":"file","file_id":"f"}}]}]}`,
		"bad tool_choice":   `{"model":"m","max_tokens":5,"tool_choice":{"type":"weird"},"messages":[{"role":"user","content":"x"}]}`,
		"assistant unknown": `{"model":"m","max_tokens":5,"messages":[{"role":"assistant","content":[{"type":"server_tool_use","id":"1","name":"x","input":{}}]}]}`,
	} {
		_, err := ToChatRequest(parseA(t, body))
		if _, ok := err.(*chat.RequestError); !ok {
			t.Errorf("%s: want a 400-class RequestError, got %v", name, err)
		}
	}
	// dropping thinking blocks and cache_control is intentional, not an error
	if _, err := ToChatRequest(parseA(t, `{"model":"m","max_tokens":5,"thinking":{"type":"enabled","budget_tokens":1024},"messages":[
	  {"role":"user","content":[{"type":"text","text":"x","cache_control":{"type":"ephemeral"}}]},
	  {"role":"assistant","content":[{"type":"thinking","thinking":"hm","signature":"s"},{"type":"text","text":"ok"}]}]}`)); err != nil {
		t.Errorf("thinking/cache_control must be dropped silently: %v", err)
	}
}

// ---------- canonical -> Anthropic request ----------

func fromCanon(t *testing.T, body string, defMax int) map[string]any {
	t.Helper()
	req, err := chat.ParseChatRequest([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	out, err := FromChatRequest(req, defMax)
	if err != nil {
		t.Fatalf("FromChatRequest: %v", err)
	}
	return out
}

func TestFromCanonicalBasic(t *testing.T) {
	out := fromCanon(t, `{"model":"x","temperature":1.7,"top_p":0.5,"stop":"END","user":"u9","max_tokens":77,
	  "messages":[{"role":"system","content":"S1"},{"role":"developer","content":[{"type":"text","text":"S2"}]},
	              {"role":"user","content":"hi"},{"role":"assistant","content":"yo"},{"role":"user","content":[{"type":"text","text":"bye"}]}]}`, 8192)
	eq(t, "request", out, `{"max_tokens":77,"temperature":1,"top_p":0.5,"stop_sequences":["END"],"metadata":{"user_id":"u9"},"system":"S1\n\nS2",
	  "messages":[{"role":"user","content":[{"type":"text","text":"hi"}]},{"role":"assistant","content":[{"type":"text","text":"yo"}]},{"role":"user","content":[{"type":"text","text":"bye"}]}]}`)
}

func TestFromCanonicalMaxTokensRules(t *testing.T) {
	base := `"messages":[{"role":"user","content":"x"}]`
	if got := fromCanon(t, `{"model":"x",`+base+`}`, 8192)["max_tokens"]; got != 8192 {
		t.Errorf("default should come from the catalog, got %v", got)
	}
	if got := fromCanon(t, `{"model":"x",`+base+`}`, 0)["max_tokens"]; got != 4096 {
		t.Errorf("last-resort default 4096, got %v", got)
	}
	if got := fromCanon(t, `{"model":"x","max_tokens":10,"max_completion_tokens":20,`+base+`}`, 8192)["max_tokens"]; got != 20 {
		t.Errorf("max_completion_tokens wins, got %v", got)
	}
	arr := fromCanon(t, `{"model":"x","stop":["a","b"],`+base+`}`, 1)["stop_sequences"]
	eq(t, "stop array", arr, `["a","b"]`)
}

func TestFromCanonicalMergesSameRoleAndToolResults(t *testing.T) {
	out := fromCanon(t, `{"model":"x","messages":[
	  {"role":"user","content":"weather?"},
	  {"role":"assistant","content":"Checking","tool_calls":[{"id":"c1","type":"function","function":{"name":"f","arguments":"{\"city\":\"Paris\"}"}},{"id":"c2","type":"function","function":{"name":"g","arguments":""}}]},
	  {"role":"tool","tool_call_id":"c1","content":"sunny"},
	  {"role":"tool","tool_call_id":"c2","content":[{"type":"text","text":"ok"}]},
	  {"role":"user","content":"thanks"}]}`, 100)
	eq(t, "messages", out["messages"], `[
	  {"role":"user","content":[{"type":"text","text":"weather?"}]},
	  {"role":"assistant","content":[{"type":"text","text":"Checking"},{"type":"tool_use","id":"c1","name":"f","input":{"city":"Paris"}},{"type":"tool_use","id":"c2","name":"g","input":{}}]},
	  {"role":"user","content":[{"type":"tool_result","tool_use_id":"c1","content":"sunny"},{"type":"tool_result","tool_use_id":"c2","content":"ok"},{"type":"text","text":"thanks"}]}]`)
}

func TestFromCanonicalImages(t *testing.T) {
	out := fromCanon(t, `{"model":"x","messages":[{"role":"user","content":[{"type":"text","text":"see"},
	  {"type":"image_url","image_url":{"url":"data:image/jpeg;base64,/9j/AA=="}},{"type":"image_url","image_url":{"url":"https://x/y.png","detail":"high"}}]}]}`, 100)
	eq(t, "messages", out["messages"], `[{"role":"user","content":[{"type":"text","text":"see"},
	  {"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"/9j/AA=="}},{"type":"image","source":{"type":"url","url":"https://x/y.png"}}]}]`)
}

func TestFromCanonicalTools(t *testing.T) {
	tools := `"tools":[{"type":"function","function":{"name":"f","description":"d","parameters":{"type":"object","properties":{"a":{"type":"integer"}}}}}],"messages":[{"role":"user","content":"x"}]`
	for name, c := range map[string]struct{ extra, want string }{
		"default auto":  {``, `{"tools":[{"name":"f","description":"d","input_schema":{"type":"object","properties":{"a":{"type":"integer"}}}}]}`},
		"required":      {`"tool_choice":"required",`, `{"tool_choice":{"type":"any"}}`},
		"forced":        {`"tool_choice":{"type":"function","function":{"name":"f"}},`, `{"tool_choice":{"type":"tool","name":"f"}}`},
		"explicit auto": {`"tool_choice":"auto",`, `{"tool_choice":{"type":"auto"}}`},
		"no parallel":   {`"parallel_tool_calls":false,`, `{"tool_choice":{"type":"auto","disable_parallel_tool_use":true}}`},
	} {
		out := fromCanon(t, `{"model":"x",`+c.extra+tools+`}`, 10)
		var w map[string]any
		json.Unmarshal([]byte(c.want), &w)
		for k, v := range w {
			if !reflect.DeepEqual(asAny(t, out[k]), asAny(t, v)) {
				t.Errorf("%s: %s = %v, want %v", name, k, asAny(t, out[k]), v)
			}
		}
	}
	// tool_choice none drops the tools entirely
	out := fromCanon(t, `{"model":"x","tool_choice":"none",`+tools+`}`, 10)
	if _, has := out["tools"]; has {
		t.Error(`tool_choice "none" must not send tools`)
	}
}

func TestFromCanonicalResponseFormatBecomesInstruction(t *testing.T) {
	out := fromCanon(t, `{"model":"x","response_format":{"type":"json_object"},"messages":[{"role":"system","content":"S"},{"role":"user","content":"x"}]}`, 10)
	if s := out["system"].(string); !strings.HasPrefix(s, "S\n\n") || !strings.Contains(s, "valid JSON object") {
		t.Errorf("system = %q", s)
	}
	out = fromCanon(t, `{"model":"x","response_format":{"type":"json_schema","json_schema":{"name":"n","schema":{"type":"object","properties":{"k":{"type":"string"}}}}},"messages":[{"role":"user","content":"x"}]}`, 10)
	if s := out["system"].(string); !strings.Contains(s, `"properties":{"k":{"type":"string"}}`) {
		t.Errorf("schema missing from system: %q", s)
	}
}

func TestFromCanonicalRejections(t *testing.T) {
	for name, body := range map[string]string{
		"n>1":        `{"model":"x","n":2,"messages":[{"role":"user","content":"x"}]}`,
		"audio part": `{"model":"x","messages":[{"role":"user","content":[{"type":"input_audio","input_audio":{"data":"A","format":"wav"}}]}]}`,
		"bad role":   `{"model":"x","messages":[{"role":"wizard","content":"x"}]}`,
		"http data":  `{"model":"x","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/png,notbase64"}}]}]}`,
	} {
		req, _ := chat.ParseChatRequest([]byte(body))
		if _, err := FromChatRequest(req, 10); err == nil {
			t.Errorf("%s: expected an error", name)
		} else if _, ok := err.(*chat.RequestError); !ok {
			t.Errorf("%s: want RequestError, got %T", name, err)
		}
	}
}

// ---------- responses ----------

var now = time.Unix(1_700_000_000, 0)

func TestAnthropicResponseToChat(t *testing.T) {
	out, usage, model, err := ToChatResponse([]byte(`{"id":"msg_01ABC","type":"message","role":"assistant","model":"claude-haiku-5-5-20260101",
	  "content":[{"type":"thinking","thinking":"hm","signature":"s"},{"type":"text","text":"Hello "},{"type":"text","text":"world"},
	             {"type":"tool_use","id":"toolu_9","name":"get_weather","input":{"city":"Paris"}}],
	  "stop_reason":"tool_use","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":90}}`), now)
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "chat response", norm(t, string(out)), `{"id":"chatcmpl-01ABC","object":"chat.completion","created":1700000000,"model":"claude-haiku-5-5-20260101",
	  "choices":[{"index":0,"finish_reason":"tool_calls","message":{"role":"assistant","content":"Hello world",
	    "tool_calls":[{"id":"toolu_9","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Paris\"}"}}]}}],
	  "usage":{"prompt_tokens":100,"completion_tokens":5,"total_tokens":105,"prompt_tokens_details":{"cached_tokens":90}}}`)
	if usage.PromptTokens != 100 || usage.CachedTokens != 90 || model != "claude-haiku-5-5-20260101" {
		t.Fatalf("%+v %s", usage, model)
	}
	// the translated body is itself valid canonical output (usage parses back)
	if u, err := chat.ParseUsage(out); err != nil || u.CachedTokens != 90 {
		t.Fatalf("round trip usage: %+v %v", u, err)
	}
}

func TestStopReasonMapping(t *testing.T) {
	for stop, want := range map[string]string{"end_turn": "stop", "stop_sequence": "stop", "max_tokens": "length", "tool_use": "tool_calls", "refusal": "content_filter", "weird": "stop"} {
		out, _, _, err := ToChatResponse([]byte(`{"id":"msg_1","model":"m","content":[{"type":"text","text":"x"}],"stop_reason":"`+stop+`","usage":{"input_tokens":1,"output_tokens":1}}`), now)
		if err != nil {
			t.Fatal(err)
		}
		var r struct {
			Choices []struct {
				FinishReason string `json:"finish_reason"`
			}
		}
		json.Unmarshal(out, &r)
		if r.Choices[0].FinishReason != want {
			t.Errorf("stop_reason %s -> %s, want %s", stop, r.Choices[0].FinishReason, want)
		}
	}
	// text-less tool-only reply has null content, as OpenAI does
	out, _, _, _ := ToChatResponse([]byte(`{"id":"msg_1","model":"m","content":[{"type":"tool_use","id":"t","name":"f","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1}}`), now)
	if !strings.Contains(string(out), `"content":null`) {
		t.Errorf("tool-only reply should have content:null: %s", out)
	}
}

func TestChatResponseToAnthropic(t *testing.T) {
	out, err := FromChatResponse([]byte(`{"id":"chatcmpl-XYZ","object":"chat.completion","model":"gpt-5-mini-2026","choices":[{"index":0,"finish_reason":"tool_calls",
	  "message":{"role":"assistant","content":"Sure","tool_calls":[{"id":"call_1","type":"function","function":{"name":"f","arguments":"{\"a\":1}"}},{"id":"call_2","type":"function","function":{"name":"g","arguments":"not json"}}]}}],
	  "usage":{"prompt_tokens":100,"completion_tokens":7,"total_tokens":107,"prompt_tokens_details":{"cached_tokens":40}}}`), "claude-sonnet-5-5")
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "anthropic message", norm(t, string(out)), `{"id":"msg_XYZ","type":"message","role":"assistant","model":"claude-sonnet-5-5",
	  "content":[{"type":"text","text":"Sure"},{"type":"tool_use","id":"call_1","name":"f","input":{"a":1}},{"type":"tool_use","id":"call_2","name":"g","input":{}}],
	  "stop_reason":"tool_use","stop_sequence":null,
	  "usage":{"input_tokens":60,"output_tokens":7,"cache_read_input_tokens":40,"cache_creation_input_tokens":0}}`)
	for fin, want := range map[string]string{"stop": "end_turn", "length": "max_tokens", "content_filter": "refusal", "tool_calls": "tool_use"} {
		o, _ := FromChatResponse([]byte(`{"id":"c","choices":[{"message":{"content":"x"},"finish_reason":"`+fin+`"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}`), "m")
		if !strings.Contains(string(o), `"stop_reason":"`+want+`"`) {
			t.Errorf("finish_reason %s should map to %s: %s", fin, want, o)
		}
	}
	if _, err := FromChatResponse([]byte(`{"choices":[]}`), "m"); err == nil {
		t.Error("a response without usage must fail (cannot bill)")
	}
	// refusal-only message still produces visible text
	o, _ := FromChatResponse([]byte(`{"id":"c","choices":[{"message":{"content":null,"refusal":"I can't help with that"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}`), "m")
	if !strings.Contains(string(o), "I can't help with that") {
		t.Errorf("refusal text lost: %s", o)
	}
}
