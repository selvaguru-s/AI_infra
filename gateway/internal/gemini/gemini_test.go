package gemini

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

func asAny(v any) any {
	b, _ := json.Marshal(v)
	var out any
	json.Unmarshal(b, &out)
	return out
}

func eq(t *testing.T, name string, got any, want string) {
	t.Helper()
	g, w := asAny(got), norm(t, want)
	if !reflect.DeepEqual(g, w) {
		gb, _ := json.MarshalIndent(g, "", " ")
		wb, _ := json.MarshalIndent(w, "", " ")
		t.Errorf("%s mismatch\n got: %s\nwant: %s", name, gb, wb)
	}
}

func from(t *testing.T, body string) map[string]any {
	t.Helper()
	req, err := chat.ParseChatRequest([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	out, err := FromChatRequest(req)
	if err != nil {
		t.Fatalf("FromChatRequest: %v", err)
	}
	return out
}

func TestRequestBasic(t *testing.T) {
	out := from(t, `{"model":"x","temperature":0.4,"top_p":0.9,"max_tokens":55,"stop":["A","B"],
	  "messages":[{"role":"system","content":"S1"},{"role":"developer","content":[{"type":"text","text":"S2"}]},
	  {"role":"user","content":"hi"},{"role":"assistant","content":"yo"},{"role":"user","content":[{"type":"text","text":"again"}]},{"role":"user","content":"and more"}]}`)
	eq(t, "request", out, `{"systemInstruction":{"parts":[{"text":"S1\n\nS2"}]},
	  "contents":[{"role":"user","parts":[{"text":"hi"}]},{"role":"model","parts":[{"text":"yo"}]},{"role":"user","parts":[{"text":"again"},{"text":"and more"}]}],
	  "generationConfig":{"temperature":0.4,"topP":0.9,"maxOutputTokens":55,"stopSequences":["A","B"]}}`)
	// max_completion_tokens wins, single stop string
	out = from(t, `{"model":"x","max_tokens":1,"max_completion_tokens":9,"stop":"END","messages":[{"role":"user","content":"x"}]}`)
	eq(t, "gen", out["generationConfig"], `{"maxOutputTokens":9,"stopSequences":["END"]}`)
}

func TestRequestImages(t *testing.T) {
	out := from(t, `{"model":"x","messages":[{"role":"user","content":[{"type":"text","text":"see"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}}]}]}`)
	eq(t, "contents", out["contents"], `[{"role":"user","parts":[{"text":"see"},{"inlineData":{"mimeType":"image/png","data":"AAAA"}}]}]`)
	req, _ := chat.ParseChatRequest([]byte(`{"model":"x","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"https://x/y.png"}}]}]}`))
	if _, err := FromChatRequest(req); err == nil || !strings.Contains(err.Error(), "base64") {
		t.Fatalf("http image URLs must be rejected with an explanation, got %v", err)
	}
}

func TestRequestToolRoundTripUsesNamesNotIDs(t *testing.T) {
	out := from(t, `{"model":"x","tools":[{"type":"function","function":{"name":"get_weather","description":"w","parameters":{"$schema":"x","type":"object","additionalProperties":false,
	    "properties":{"city":{"type":"string","default":"Paris"},"opts":{"type":"object","additionalProperties":true,"properties":{"u":{"type":"string"}}}},"required":["city"]}}}],
	  "tool_choice":"required",
	  "messages":[{"role":"user","content":"weather?"},
	    {"role":"assistant","content":null,"tool_calls":[{"id":"call_A","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Paris\"}"}},{"id":"call_B","type":"function","function":{"name":"get_time","arguments":""}}]},
	    {"role":"tool","tool_call_id":"call_A","content":"{\"temp\":18}"},
	    {"role":"tool","tool_call_id":"call_B","content":"noon"},
	    {"role":"user","content":"thanks"}]}`)
	eq(t, "contents", out["contents"], `[
	  {"role":"user","parts":[{"text":"weather?"}]},
	  {"role":"model","parts":[{"functionCall":{"name":"get_weather","args":{"city":"Paris"}}},{"functionCall":{"name":"get_time","args":{}}}]},
	  {"role":"user","parts":[{"functionResponse":{"name":"get_weather","response":{"temp":18}}},{"functionResponse":{"name":"get_time","response":{"result":"noon"}}},{"text":"thanks"}]}]`)
	eq(t, "tools", out["tools"], `[{"functionDeclarations":[{"name":"get_weather","description":"w","parameters":{"type":"object",
	  "properties":{"city":{"type":"string"},"opts":{"type":"object","properties":{"u":{"type":"string"}}}},"required":["city"]}}]}]`)
	eq(t, "toolConfig", out["toolConfig"], `{"functionCallingConfig":{"mode":"ANY"}}`)
}

func TestRequestToolChoiceVariants(t *testing.T) {
	tools := `"tools":[{"type":"function","function":{"name":"f","parameters":{"type":"object","properties":{}}}}],"messages":[{"role":"user","content":"x"}]`
	for choice, want := range map[string]string{
		`"auto"`:     `{"functionCallingConfig":{"mode":"AUTO"}}`,
		`"none"`:     `{"functionCallingConfig":{"mode":"NONE"}}`,
		`"required"`: `{"functionCallingConfig":{"mode":"ANY"}}`,
		`{"type":"function","function":{"name":"f"}}`: `{"functionCallingConfig":{"mode":"ANY","allowedFunctionNames":["f"]}}`,
	} {
		out := from(t, `{"model":"x","tool_choice":`+choice+`,`+tools+`}`)
		eq(t, choice, out["toolConfig"], want)
	}
	out := from(t, `{"model":"x",`+tools+`}`)
	eq(t, "empty params omitted (Gemini rejects empty object schemas)", out["tools"], `[{"functionDeclarations":[{"name":"f"}]}]`)
}

func TestRequestResponseFormat(t *testing.T) {
	out := from(t, `{"model":"x","response_format":{"type":"json_object"},"messages":[{"role":"user","content":"x"}]}`)
	eq(t, "json_object", out["generationConfig"], `{"responseMimeType":"application/json"}`)
	out = from(t, `{"model":"x","response_format":{"type":"json_schema","json_schema":{"name":"n","strict":true,"schema":{"type":"object","additionalProperties":false,"properties":{"k":{"type":"string"}}}}},"messages":[{"role":"user","content":"x"}]}`)
	eq(t, "json_schema", out["generationConfig"], `{"responseMimeType":"application/json","responseSchema":{"type":"object","properties":{"k":{"type":"string"}}}}`)
}

func TestRequestRejections(t *testing.T) {
	for name, body := range map[string]string{
		"n>1":             `{"model":"x","n":2,"messages":[{"role":"user","content":"x"}]}`,
		"audio":           `{"model":"x","messages":[{"role":"user","content":[{"type":"input_audio","input_audio":{"data":"A","format":"wav"}}]}]}`,
		"bad role":        `{"model":"x","messages":[{"role":"wizard","content":"x"}]}`,
		"unknown tool id": `{"model":"x","messages":[{"role":"tool","tool_call_id":"nope","content":"x"}]}`,
		"non-base64 url":  `{"model":"x","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/png,raw"}}]}]}`,
	} {
		req, _ := chat.ParseChatRequest([]byte(body))
		if _, err := FromChatRequest(req); err == nil {
			t.Errorf("%s: expected error", name)
		} else if _, ok := err.(*chat.RequestError); !ok {
			t.Errorf("%s: want RequestError, got %T", name, err)
		}
	}
	// a tool message may carry its own name instead of a known id
	req, _ := chat.ParseChatRequest([]byte(`{"model":"x","messages":[{"role":"tool","tool_call_id":"z","name":"f","content":"ok"}]}`))
	if _, err := FromChatRequest(req); err != nil {
		t.Errorf("tool message with name should be accepted: %v", err)
	}
}

var now = time.Unix(1_700_000_000, 0)

func TestResponseText(t *testing.T) {
	out, usage, model, err := ToChatResponse([]byte(`{"candidates":[{"content":{"role":"model","parts":[{"text":"thinking...","thought":true},{"text":"Hello "},{"text":"world"}]},"finishReason":"STOP"}],
	  "usageMetadata":{"promptTokenCount":100,"cachedContentTokenCount":60,"candidatesTokenCount":10,"thoughtsTokenCount":25,"totalTokenCount":135},
	  "modelVersion":"gemini-2.5-pro-002","responseId":"abc123"}`), now)
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "response", norm(t, string(out)), `{"id":"chatcmpl-abc123","object":"chat.completion","created":1700000000,"model":"gemini-2.5-pro-002",
	  "choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":"Hello world"}}],
	  "usage":{"prompt_tokens":100,"completion_tokens":35,"total_tokens":135,"prompt_tokens_details":{"cached_tokens":60}}}`)
	if usage.CompletionTokens != 35 || usage.CachedTokens != 60 || model != "gemini-2.5-pro-002" {
		t.Fatalf("thinking tokens are billed as output: %+v", usage)
	}
}

func TestResponseToolCallsAndFinishReasons(t *testing.T) {
	out, _, _, err := ToChatResponse([]byte(`{"candidates":[{"content":{"parts":[{"text":"Checking"},{"functionCall":{"name":"get_weather","args":{"city":"Paris"}}},{"functionCall":{"name":"noargs"}}]},"finishReason":"STOP"}],
	  "usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":3}}`), now)
	if err != nil {
		t.Fatal(err)
	}
	var r struct {
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Content   string
				ToolCalls []struct {
					ID, Type string
					Function struct{ Name, Arguments string }
				} `json:"tool_calls"`
			}
		}
	}
	json.Unmarshal(out, &r)
	c := r.Choices[0]
	if c.FinishReason != "tool_calls" || c.Message.Content != "Checking" || len(c.Message.ToolCalls) != 2 ||
		c.Message.ToolCalls[0].Function.Name != "get_weather" || c.Message.ToolCalls[0].Function.Arguments != `{"city":"Paris"}` ||
		c.Message.ToolCalls[1].Function.Arguments != "{}" || !strings.HasPrefix(c.Message.ToolCalls[0].ID, "call_") || c.Message.ToolCalls[0].ID == c.Message.ToolCalls[1].ID {
		t.Fatalf("%s", out)
	}
	for reason, want := range map[string]string{"STOP": "stop", "MAX_TOKENS": "length", "SAFETY": "content_filter", "RECITATION": "content_filter", "OTHER": "stop"} {
		o, _, _, _ := ToChatResponse([]byte(`{"candidates":[{"content":{"parts":[{"text":"x"}]},"finishReason":"`+reason+`"}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":1}}`), now)
		if !strings.Contains(string(o), `"finish_reason":"`+want+`"`) {
			t.Errorf("%s -> %s: %s", reason, want, o)
		}
	}
	// safety stop with no parts: empty content, content_filter
	o, _, _, err := ToChatResponse([]byte(`{"candidates":[{"finishReason":"SAFETY"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":0}}`), now)
	if err != nil || !strings.Contains(string(o), `"content":null`) || !strings.Contains(string(o), "content_filter") {
		t.Errorf("%v %s", err, o)
	}
}

func TestResponseBlockedPromptAndMissingUsage(t *testing.T) {
	_, _, _, err := ToChatResponse([]byte(`{"promptFeedback":{"blockReason":"SAFETY"},"usageMetadata":{"promptTokenCount":3}}`), now)
	if be, ok := err.(*BlockedError); !ok || be.Reason != "SAFETY" {
		t.Fatalf("want BlockedError, got %v", err)
	}
	if _, _, _, err := ToChatResponse([]byte(`{"candidates":[{"content":{"parts":[{"text":"x"}]}}]}`), now); err == nil {
		t.Fatal("no usageMetadata means we cannot bill: must error")
	}
}

func feed(t *testing.T, c *ChunkConverter, events ...string) (chunks []Chunk) {
	t.Helper()
	for _, e := range events {
		out, err := c.Feed([]byte(e))
		if err != nil {
			t.Fatal(err)
		}
		chunks = append(chunks, out...)
	}
	return
}

func deltaOf(t *testing.T, ch Chunk) (map[string]any, any) {
	var m struct {
		Choices []struct {
			Delta        map[string]any `json:"delta"`
			FinishReason any            `json:"finish_reason"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(ch.Data, &m); err != nil || len(m.Choices) != 1 {
		t.Fatalf("bad chunk %s", ch.Data)
	}
	return m.Choices[0].Delta, m.Choices[0].FinishReason
}

func TestStreamText(t *testing.T) {
	c := NewChunkConverter(1700000000)
	chunks := feed(t, c,
		`{"candidates":[{"content":{"parts":[{"text":"Hel"}]}}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":1},"modelVersion":"gemini-2.5-flash","responseId":"r1"}`,
		`{"candidates":[{"content":{"parts":[{"text":"lo"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"cachedContentTokenCount":4,"candidatesTokenCount":3,"thoughtsTokenCount":2}}`)
	if len(chunks) != 4 { // role, Hel, lo, finish
		t.Fatalf("got %d chunks", len(chunks))
	}
	if d, _ := deltaOf(t, chunks[0]); d["role"] != "assistant" {
		t.Error("role first")
	}
	if d, _ := deltaOf(t, chunks[2]); d["content"] != "lo" {
		t.Error("content")
	}
	if _, f := deltaOf(t, chunks[3]); f != "stop" || !c.SawFinish() {
		t.Errorf("finish %v", f)
	}
	last := c.Finish()
	if last == nil || !last.UsageOnly || last.Usage.PromptTokens != 10 || last.Usage.CachedTokens != 4 || last.Usage.CompletionTokens != 5 {
		t.Fatalf("usage chunk: %+v", last)
	}
	var first struct{ ID, Model string }
	json.Unmarshal(chunks[1].Data, &first)
	if first.ID != "chatcmpl-r1" || first.Model != "gemini-2.5-flash" {
		t.Errorf("id/model: %+v", first)
	}
}

func TestStreamToolCallsAndBlocked(t *testing.T) {
	c := NewChunkConverter(1)
	chunks := feed(t, c,
		`{"candidates":[{"content":{"parts":[{"functionCall":{"name":"get_weather","args":{"city":"Paris"}}},{"functionCall":{"name":"get_time","args":{}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":4}}`)
	if len(chunks) != 4 { // role, call 0, call 1, finish
		t.Fatalf("got %d", len(chunks))
	}
	d, _ := deltaOf(t, chunks[1])
	tc := d["tool_calls"].([]any)[0].(map[string]any)
	if tc["index"] != float64(0) || tc["function"].(map[string]any)["name"] != "get_weather" || tc["function"].(map[string]any)["arguments"] != `{"city":"Paris"}` {
		t.Errorf("%v", tc)
	}
	if d, _ := deltaOf(t, chunks[2]); d["tool_calls"].([]any)[0].(map[string]any)["index"] != float64(1) {
		t.Error("second call must have index 1")
	}
	if _, f := deltaOf(t, chunks[3]); f != "tool_calls" {
		t.Errorf("finish_reason %v", f)
	}
	c2 := NewChunkConverter(1)
	if _, err := c2.Feed([]byte(`{"promptFeedback":{"blockReason":"PROHIBITED_CONTENT"}}`)); err == nil {
		t.Fatal("blocked prompt must error")
	}
	if NewChunkConverter(1).Finish() != nil {
		t.Fatal("no usage => no usage chunk")
	}
}
