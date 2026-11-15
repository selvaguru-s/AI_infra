package chat

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestParseChatRequest(t *testing.T) {
	r, err := ParseChatRequest([]byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"temperature":0.2,"future_field":{"a":1}}`))
	if err != nil || r.Model != "gpt-5" || r.Stream {
		t.Fatalf("got %+v %v", r, err)
	}
	if !r.Has("temperature") || r.Has("nope") {
		t.Fatal("Has wrong")
	}
	// unknown fields survive a model rewrite untouched
	var out map[string]json.RawMessage
	json.Unmarshal(r.Body("provider-model"), &out)
	if string(out["model"]) != `"provider-model"` || string(out["future_field"]) != `{"a":1}` || string(out["temperature"]) != `0.2` {
		t.Fatalf("body rewrite lost data: %s", r.Body("provider-model"))
	}
}

func TestParseRejectsBadInput(t *testing.T) {
	for name, body := range map[string]string{
		"not json":        `hello`,
		"array":           `[1]`,
		"null":            `null`,
		"no model":        `{"messages":[{"role":"user","content":"x"}]}`,
		"empty model":     `{"model":"","messages":[{"role":"user","content":"x"}]}`,
		"numeric model":   `{"model":5,"messages":[{"role":"user","content":"x"}]}`,
		"no messages":     `{"model":"m"}`,
		"empty messages":  `{"model":"m","messages":[]}`,
		"messages string": `{"model":"m","messages":"hi"}`,
		"stream string":   `{"model":"m","messages":[{"role":"user","content":"x"}],"stream":"yes"}`,
	} {
		if _, err := ParseChatRequest([]byte(body)); err == nil {
			t.Errorf("%s: expected error", name)
		} else if _, ok := err.(*RequestError); !ok {
			t.Errorf("%s: want *RequestError, got %T", name, err)
		}
	}
}

func TestBodyWithEdits(t *testing.T) {
	r, _ := ParseChatRequest([]byte(`{"model":"m","messages":[{"role":"user","content":"x"}],"max_tokens":50}`))
	var out map[string]json.RawMessage
	json.Unmarshal(r.BodyWith("p", map[string]json.RawMessage{"max_completion_tokens": r.Raw["max_tokens"], "max_tokens": nil}), &out)
	if _, has := out["max_tokens"]; has || string(out["max_completion_tokens"]) != "50" {
		t.Fatalf("edit failed: %v", out)
	}
	if string(r.Raw["max_tokens"]) != "50" {
		t.Fatal("original request must not be mutated")
	}
}

func TestHasToolsAndImages(t *testing.T) {
	mk := func(extra, content string) *ChatRequest {
		r, err := ParseChatRequest([]byte(`{"model":"m",` + extra + `"messages":[{"role":"user","content":` + content + `}]}`))
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	if mk("", `"hi"`).HasTools() || mk(`"tools":[],`, `"hi"`).HasTools() || mk(`"tools":null,`, `"hi"`).HasTools() {
		t.Error("no tools expected")
	}
	if !mk(`"tools":[{"type":"function"}],`, `"hi"`).HasTools() || !mk(`"functions":[{"name":"f"}],`, `"hi"`).HasTools() {
		t.Error("tools expected")
	}
	if mk("", `"describe an image_url"`).HasImages() || mk("", `[{"type":"text","text":"x"}]`).HasImages() {
		t.Error("no images expected")
	}
	if !mk("", `[{"type":"text","text":"x"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AA"}}]`).HasImages() {
		t.Error("image expected")
	}
}

func TestParseUsage(t *testing.T) {
	u, err := ParseUsage([]byte(`{"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120,"prompt_tokens_details":{"cached_tokens":64}}}`))
	if err != nil || u.PromptTokens != 100 || u.CompletionTokens != 20 || u.TotalTokens != 120 || u.CachedTokens != 64 {
		t.Fatalf("%+v %v", u, err)
	}
	u, _ = ParseUsage([]byte(`{"usage":{"prompt_tokens":5,"completion_tokens":6}}`))
	if u.TotalTokens != 11 {
		t.Fatalf("total should be derived, got %d", u.TotalTokens)
	}
	if _, err := ParseUsage([]byte(`{"choices":[]}`)); err == nil || !strings.Contains(err.Error(), "usage") {
		t.Fatal("missing usage must be an error (we bill from provider-reported usage)")
	}
	if _, err := ParseUsage([]byte(`nope`)); err == nil {
		t.Fatal("bad json must error")
	}
}

func TestWantsStreamUsage(t *testing.T) {
	for body, want := range map[string]bool{
		`{"model":"m","messages":[{"role":"user","content":"x"}]}`:                                          false,
		`{"model":"m","messages":[{"role":"user","content":"x"}],"stream_options":{"include_usage":true}}`:  true,
		`{"model":"m","messages":[{"role":"user","content":"x"}],"stream_options":{"include_usage":false}}`: false,
		`{"model":"m","messages":[{"role":"user","content":"x"}],"stream_options":null}`:                    false,
		`{"model":"m","messages":[{"role":"user","content":"x"}],"stream_options":"junk"}`:                  false,
	} {
		r, _ := ParseChatRequest([]byte(body))
		if r.WantsStreamUsage() != want {
			t.Errorf("%s: want %v", body, want)
		}
	}
}

func TestBodyError(t *testing.T) {
	for body, want := range map[string]struct {
		code int
		msg  string
		ok   bool
	}{
		`{"error":{"code":502,"message":"boom"}}`:                     {502, "boom", true},
		`{"error":{"code":"rate_limit","message":"slow"}}`:            {0, "slow", true},
		`{"id":"x","error":{"message":"m"},"choices":[{"delta":{}}]}`: {0, "m", true},
		`{"error":null,"choices":[]}`:                                 {0, "", false},
		`{"choices":[{"message":{"content":"the error word"}}]}`:      {0, "", false},
		`not json`: {0, "", false},
	} {
		code, msg, ok := BodyError([]byte(body))
		if code != want.code || msg != want.msg || ok != want.ok {
			t.Errorf("%s: got %d %q %v", body, code, msg, ok)
		}
	}
}
