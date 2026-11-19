package bedrock

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

func convert(t *testing.T, body string) map[string]any {
	t.Helper()
	req, err := chat.ParseChatRequest([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	out, err := FromChatRequest(req)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(out) // round trip so assertions see plain JSON types
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	return m
}

func convertErr(t *testing.T, body string) error {
	t.Helper()
	req, _ := chat.ParseChatRequest([]byte(body))
	_, err := FromChatRequest(req)
	return err
}

func msgs(m map[string]any) []map[string]any {
	var out []map[string]any
	for _, x := range m["messages"].([]any) {
		out = append(out, x.(map[string]any))
	}
	return out
}

func TestSystemIsTopLevelAndMessagesAlternate(t *testing.T) {
	m := convert(t, `{"model":"x","messages":[
		{"role":"system","content":"Be brief"},{"role":"developer","content":"Use English"},
		{"role":"user","content":"hi"},{"role":"user","content":[{"type":"text","text":"again"}]},
		{"role":"assistant","content":"hello"},{"role":"assistant","content":"more"},
		{"role":"user","content":"bye"}]}`)
	sys := m["system"].([]any)
	if len(sys) != 2 || sys[0].(map[string]any)["text"] != "Be brief" || sys[1].(map[string]any)["text"] != "Use English" {
		t.Errorf("system: %v", sys)
	}
	ms := msgs(m)
	if len(ms) != 3 {
		t.Fatalf("consecutive same-role messages must merge into 3 turns, got %d: %v", len(ms), ms)
	}
	for i, role := range []string{"user", "assistant", "user"} {
		if ms[i]["role"] != role {
			t.Errorf("turn %d role = %v, want %s", i, ms[i]["role"], role)
		}
	}
	if len(ms[0]["content"].([]any)) != 2 || len(ms[1]["content"].([]any)) != 2 {
		t.Errorf("merged turns keep every block: %v", ms)
	}
}

func TestToolsToolChoiceAndInferenceConfig(t *testing.T) {
	base := `{"model":"x","max_tokens":50,"temperature":0.2,"top_p":0.9,"stop":["END"],"tools":[{"type":"function","function":{"name":"get_weather","description":"w","parameters":{"type":"object","properties":{"city":{"type":"string"}}}}}],"messages":[{"role":"user","content":"weather?"}]%s}`
	m := convert(t, strings.Replace(base, "%s", "", 1))
	inf := m["inferenceConfig"].(map[string]any)
	if inf["maxTokens"] != float64(50) || inf["temperature"] != 0.2 || inf["topP"] != 0.9 || inf["stopSequences"].([]any)[0] != "END" {
		t.Errorf("inferenceConfig: %v", inf)
	}
	tc := m["toolConfig"].(map[string]any)
	spec := tc["tools"].([]any)[0].(map[string]any)["toolSpec"].(map[string]any)
	if spec["name"] != "get_weather" || spec["inputSchema"].(map[string]any)["json"].(map[string]any)["type"] != "object" {
		t.Errorf("toolSpec: %v", spec)
	}
	if _, ok := tc["toolChoice"].(map[string]any)["auto"]; !ok {
		t.Errorf("default tool choice is auto: %v", tc["toolChoice"])
	}
	for choice, want := range map[string]string{`"required"`: "any", `{"type":"function","function":{"name":"get_weather"}}`: "tool", `"auto"`: "auto"} {
		got := convert(t, strings.Replace(base, "%s", `,"tool_choice":`+choice, 1))["toolConfig"].(map[string]any)["toolChoice"].(map[string]any)
		if _, ok := got[want]; !ok {
			t.Errorf("tool_choice %s -> %v, want key %q", choice, got, want)
		}
	}
	if got := convert(t, strings.Replace(base, "%s", `,"tool_choice":"none"`, 1)); got["toolConfig"] != nil {
		t.Errorf(`tool_choice "none" has no Converse equivalent: the tools must be left out, got %v`, got["toolConfig"])
	}
}

func TestToolCallsAndResults(t *testing.T) {
	m := convert(t, `{"model":"x","tools":[{"type":"function","function":{"name":"get_weather","parameters":{"type":"object","properties":{}}}}],"messages":[
		{"role":"user","content":"weather in Paris and Rome?"},
		{"role":"assistant","content":null,"tool_calls":[
			{"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Paris\"}"}},
			{"id":"call_2","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Rome\"}"}}]},
		{"role":"tool","tool_call_id":"call_1","content":"18C sunny"},
		{"role":"tool","tool_call_id":"call_2","content":"{\"temp\":21}"},
		{"role":"user","content":"thanks, summarize"}]}`)
	ms := msgs(m)
	if len(ms) != 3 {
		t.Fatalf("want user, assistant, user (results and the follow-up share one user turn), got %d: %v", len(ms), ms)
	}
	uses := ms[1]["content"].([]any)
	if len(uses) != 2 || uses[0].(map[string]any)["toolUse"].(map[string]any)["toolUseId"] != "call_1" ||
		uses[0].(map[string]any)["toolUse"].(map[string]any)["input"].(map[string]any)["city"] != "Paris" {
		t.Errorf("toolUse blocks: %v", uses)
	}
	res := ms[2]["content"].([]any)
	if len(res) != 3 {
		t.Fatalf("two toolResult blocks then the text: %v", res)
	}
	r1 := res[0].(map[string]any)["toolResult"].(map[string]any)
	r2 := res[1].(map[string]any)["toolResult"].(map[string]any)
	if r1["toolUseId"] != "call_1" || r1["content"].([]any)[0].(map[string]any)["text"] != "18C sunny" {
		t.Errorf("text result: %v", r1)
	}
	if r2["toolUseId"] != "call_2" || r2["content"].([]any)[0].(map[string]any)["json"].(map[string]any)["temp"] != float64(21) {
		t.Errorf("json result: %v", r2)
	}
	if res[2].(map[string]any)["text"] != "thanks, summarize" {
		t.Errorf("toolResult blocks must come before the user's own text: %v", res)
	}
	// history with tool blocks needs toolConfig even when the caller says tool_choice none
	n := convert(t, `{"model":"x","tool_choice":"none","tools":[{"type":"function","function":{"name":"get_weather"}}],"messages":[
		{"role":"user","content":"q"},{"role":"assistant","tool_calls":[{"id":"c","type":"function","function":{"name":"get_weather","arguments":"{}"}}]},
		{"role":"tool","tool_call_id":"c","content":"ok"}]}`)
	if n["toolConfig"] == nil {
		t.Error("toolConfig must stay when the history uses tools")
	}
}

func TestImagesAndRejections(t *testing.T) {
	m := convert(t, `{"model":"x","messages":[{"role":"user","content":[{"type":"text","text":"what?"},{"type":"image_url","image_url":{"url":"data:image/jpeg;base64,AAAA"}}]}]}`)
	img := msgs(m)[0]["content"].([]any)[1].(map[string]any)["image"].(map[string]any)
	if img["format"] != "jpeg" || img["source"].(map[string]any)["bytes"] != "AAAA" {
		t.Errorf("image block: %v", img)
	}
	for name, body := range map[string]string{
		"remote image url": `{"model":"x","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"https://x/y.png"}}]}]}`,
		"n > 1":            `{"model":"x","n":2,"messages":[{"role":"user","content":"hi"}]}`,
		"unknown role":     `{"model":"x","messages":[{"role":"wizard","content":"hi"}]}`,
		"tool no id":       `{"model":"x","messages":[{"role":"user","content":"a"},{"role":"tool","content":"r"}]}`,
		"only system":      `{"model":"x","messages":[{"role":"system","content":"s"}]}`,
		"tool history without tools": `{"model":"x","messages":[{"role":"user","content":"q"},{"role":"assistant","tool_calls":[{"id":"c","type":"function","function":{"name":"f","arguments":"{}"}}]},{"role":"tool","tool_call_id":"c","content":"r"}]}`,
	} {
		err := convertErr(t, body)
		var re *chat.RequestError
		if !errors.As(err, &re) {
			t.Errorf("%s: want a request error (HTTP 400), got %v", name, err)
		}
	}
}

func TestResponseTextToolsAndFinish(t *testing.T) {
	now := time.Unix(1700000000, 0)
	out, u, err := ToChatResponse([]byte(`{"output":{"message":{"role":"assistant","content":[{"text":"Hel"},{"text":"lo"}]}},"stopReason":"end_turn",
		"usage":{"inputTokens":60,"outputTokens":7,"totalTokens":67,"cacheReadInputTokens":30,"cacheWriteInputTokens":10}}`), now, "rid-1", "us.anthropic.claude-x-v1:0")
	if err != nil {
		t.Fatal(err)
	}
	// inputTokens EXCLUDES cache reads/writes: canonical prompt = 60 + 30 + 10
	if u.PromptTokens != 100 || u.CompletionTokens != 7 || u.TotalTokens != 107 || u.CachedTokens != 30 || u.CacheCreationTokens != 10 {
		t.Errorf("usage: %+v", u)
	}
	var c struct {
		ID      string `json:"id"`
		Model   string `json:"model"`
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	_ = json.Unmarshal(out, &c)
	if c.Choices[0].Message.Content != "Hello" || c.Choices[0].FinishReason != "stop" || c.ID != "chatcmpl-rid-1" || c.Model != "us.anthropic.claude-x-v1:0" {
		t.Errorf("body: %s", out)
	}
	if pu, err := chat.ParseUsage(out); err != nil || pu.PromptTokens != 100 || pu.CachedTokens != 30 {
		t.Errorf("returned body must carry the same usage: %+v %v", pu, err)
	}

	out, _, err = ToChatResponse([]byte(`{"output":{"message":{"role":"assistant","content":[{"toolUse":{"toolUseId":"tu_1","name":"get_weather","input":{"city":"Paris"}}}]}},"stopReason":"tool_use","usage":{"inputTokens":10,"outputTokens":5}}`), now, "", "m")
	if err != nil {
		t.Fatal(err)
	}
	var tc struct {
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Content   *string `json:"content"`
				ToolCalls []struct {
					ID       string                           `json:"id"`
					Function struct{ Name, Arguments string } `json:"function"`
				} `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
	}
	_ = json.Unmarshal(out, &tc)
	ch := tc.Choices[0]
	if ch.FinishReason != "tool_calls" || ch.Message.Content != nil || len(ch.Message.ToolCalls) != 1 || ch.Message.ToolCalls[0].ID != "tu_1" ||
		ch.Message.ToolCalls[0].Function.Name != "get_weather" || !strings.Contains(ch.Message.ToolCalls[0].Function.Arguments, "Paris") {
		t.Errorf("tool call body: %s", out)
	}

	for reason, want := range map[string]string{"end_turn": "stop", "stop_sequence": "stop", "max_tokens": "length", "tool_use": "tool_calls",
		"guardrail_intervened": "content_filter", "content_filtered": "content_filter", "brand_new_reason": "stop", "": "stop"} {
		if got := Finish(reason); got != want {
			t.Errorf("Finish(%q) = %q, want %q", reason, got, want)
		}
	}
	if _, _, err := ToChatResponse([]byte(`{"output":{"message":{"content":[{"text":"x"}]}},"stopReason":"end_turn"}`), now, "", "m"); !errors.Is(err, ErrNoUsage) {
		t.Errorf("a response without usage cannot be billed: %v", err)
	}
}
