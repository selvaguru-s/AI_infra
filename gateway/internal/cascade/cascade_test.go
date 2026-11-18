package cascade

import (
	"encoding/json"
	"strings"
	"testing"
)

func body(content string, extra string) []byte {
	c, _ := json.Marshal(content)
	return []byte(`{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":` + string(c) + extra + `}}]}`)
}

func TestParse(t *testing.T) {
	for _, raw := range []string{``, `null`, `{}`, `{"model":""}`, `{"model":"  "}`, `[1]`, `not json`} {
		if _, ok := Parse(json.RawMessage(raw)); ok {
			t.Errorf("Parse(%q) should be no cascade", raw)
		}
	}
	c, ok := Parse(json.RawMessage(`{"model":" gpt-5-nano "}`))
	if !ok || c.Model != "gpt-5-nano" || len(c.Checks) != 3 {
		t.Errorf("default checks: %+v %v", c, ok)
	}
	c, _ = Parse(json.RawMessage(`{"model":"m","checks":["refusal","bogus"]}`))
	if len(c.Checks) != 1 || c.Checks[0] != CheckRefusal || c.Has(CheckEmpty) {
		t.Errorf("only known checks are kept: %+v", c)
	}
	c, _ = Parse(json.RawMessage(`{"model":"m","checks":["bogus"]}`))
	if len(c.Checks) != 3 {
		t.Errorf("no valid check means all: %+v", c)
	}
}

func TestChecks(t *testing.T) {
	all, _ := Parse(json.RawMessage(`{"model":"m"}`))
	jsonReq := Request{JSON: true}
	schemaReq := RequestOf(json.RawMessage(`{"type":"json_schema","json_schema":{"name":"x","schema":{"type":"object","required":["city","temp"],"properties":{"city":{"type":"string"},"temp":{"type":"integer"},"tags":{"type":"array","items":{"type":"string"}}}}}}`))
	long := strings.Repeat("I'm sorry, but I can't. ", 30) // refusal phrase, but too long to be one
	cases := []struct {
		name  string
		cfg   Config
		req   Request
		body  []byte
		pass  bool
		check string
	}{
		{"plain answer", all, Request{}, body("Paris is the capital.", ""), true, ""},
		{"empty", all, Request{}, body("", ""), false, CheckEmpty},
		{"blank", all, Request{}, body("  \n ", ""), false, CheckEmpty},
		{"null content", all, Request{}, []byte(`{"choices":[{"message":{"role":"assistant","content":null}}]}`), false, CheckEmpty},
		{"tool call is not empty", all, Request{}, []byte(`{"choices":[{"message":{"content":null,"tool_calls":[{"id":"c1"}]}}]}`), true, ""},
		{"refusal field", all, Request{}, body("", `,"refusal":"I can't do that"`), false, CheckRefusal},
		{"refusal phrase", all, Request{}, body("I'm sorry, but I can't help with that.", ""), false, CheckRefusal},
		{"refusal phrase 2", all, Request{}, body("I cannot assist with this request.", ""), false, CheckRefusal},
		{"as an ai", all, Request{}, body("As an AI language model, I cannot browse.", ""), false, CheckRefusal},
		{"mention only", all, Request{}, body("Most people say I can't tell, but the answer is 4.", ""), true, ""},
		{"long answer starting like a refusal", all, Request{}, body(long, ""), true, ""},
		{"content filter", all, Request{}, []byte(`{"choices":[{"finish_reason":"content_filter","message":{"content":"x"}}]}`), false, CheckRefusal},
		{"unreadable", all, Request{}, []byte(`nope`), false, CheckEmpty},
		{"no choices", all, Request{}, []byte(`{"choices":[]}`), false, CheckEmpty},
		{"parts content", all, Request{}, []byte(`{"choices":[{"message":{"content":[{"type":"text","text":"hello"}]}}]}`), true, ""},
		{"json ok", all, jsonReq, body(`{"a":1}`, ""), true, ""},
		{"json invalid", all, jsonReq, body(`{"a":`, ""), false, CheckJSON},
		{"json trailing text", all, jsonReq, body(`{"a":1} thanks`, ""), false, CheckJSON},
		{"json array for json_object", all, jsonReq, body(`[1]`, ""), false, CheckJSON},
		{"not asked for json", all, Request{}, body(`not json`, ""), true, ""},
		{"schema ok", all, schemaReq, body(`{"city":"Paris","temp":21,"tags":["a"]}`, ""), true, ""},
		{"schema missing key", all, schemaReq, body(`{"city":"Paris"}`, ""), false, CheckJSON},
		{"schema wrong type", all, schemaReq, body(`{"city":"Paris","temp":"warm"}`, ""), false, CheckJSON},
		{"schema non integer", all, schemaReq, body(`{"city":"Paris","temp":21.5}`, ""), false, CheckJSON},
		{"schema bad item", all, schemaReq, body(`{"city":"Paris","temp":1,"tags":[1]}`, ""), false, CheckJSON},
		{"schema top-level type", all, schemaReq, body(`[1]`, ""), false, CheckJSON},
		{"empty check off", Config{Model: "m", Checks: []string{CheckRefusal}}, Request{}, body("", ""), true, ""},
		{"refusal check off", Config{Model: "m", Checks: []string{CheckEmpty}}, Request{}, body("I cannot help with that.", ""), true, ""},
		{"json check off", Config{Model: "m", Checks: []string{CheckEmpty}}, jsonReq, body(`oops`, ""), true, ""},
	}
	for _, c := range cases {
		got := Check(c.cfg, c.req, c.body)
		if got.Pass != c.pass || got.Check != c.check {
			t.Errorf("%s: got %+v, want pass=%v check=%q", c.name, got, c.pass, c.check)
		}
		if !got.Pass && got.Reason == "" {
			t.Errorf("%s: a failure needs a reason", c.name)
		}
	}
}

func TestRequestOf(t *testing.T) {
	if r := RequestOf(nil); r.JSON {
		t.Error("no response_format")
	}
	if r := RequestOf(json.RawMessage(`{"type":"text"}`)); r.JSON {
		t.Error("text")
	}
	if r := RequestOf(json.RawMessage(`{"type":"json_object"}`)); !r.JSON || r.Schema != nil {
		t.Errorf("json_object: %+v", r)
	}
	if r := RequestOf(json.RawMessage(`garbage`)); r.JSON {
		t.Error("garbage")
	}
}

func TestRecordJSON(t *testing.T) {
	r := Record{Cheap: "a", Strong: "b", Escalated: true, Steps: []Step{{Model: "a", Role: "cheap", Outcome: "rejected", Check: CheckEmpty}}}
	var back Record
	if err := json.Unmarshal([]byte(r.JSON()), &back); err != nil || !back.Escalated || len(back.Steps) != 1 || back.Steps[0].Check != CheckEmpty {
		t.Errorf("round trip: %v %+v", err, back)
	}
}
