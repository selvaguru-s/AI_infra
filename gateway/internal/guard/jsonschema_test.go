package guard

import (
	"strings"
	"testing"
)

func TestSchemaValidation(t *testing.T) {
	const person = `{"type":"object","properties":{"name":{"type":"string","minLength":1,"maxLength":10},"age":{"type":["integer","null"],"minimum":0,"maximum":150},
		"tags":{"type":"array","items":{"type":"string","enum":["a","b"]},"minItems":1,"maxItems":2},"kind":{"const":"person"}},"required":["name"],"additionalProperties":false}`
	cases := []struct{ name, schema, answer, want string }{
		{"valid", person, `{"name":"Ana","age":30,"tags":["a"],"kind":"person"}`, ""},
		{"valid minimal and null age", person, `{"name":"Ana","age":null}`, ""},
		{"not json", person, `Sure! Here you go: {"name":"Ana"}`, "the answer is not valid JSON"},
		{"empty", person, `   `, "the answer is empty"},
		{"two values", person, `{"name":"Ana"} {"name":"Bo"}`, "the answer is not valid JSON"},
		{"fenced json is accepted", person, "```json\n{\"name\":\"Ana\"}\n```", ""},
		{"fence without a language", person, "```\n{\"name\":\"Ana\"}\n```", ""},
		{"a fence with prose around it is not", person, "Here:\n```json\n{\"name\":\"Ana\"}\n```\nBye", "the answer is not valid JSON"},
		{"wrong top type", person, `[1]`, "answer: expected an object, got an array"},
		{"missing required", person, `{"age":3}`, `answer: the property "name" is missing`},
		{"wrong property type", person, `{"name":5}`, "answer.name: expected a string, got an integer"},
		{"a decimal is not an integer", person, `{"name":"A","age":3.5}`, "answer.age: expected an integer or a null, got a number"},
		{"3.0 counts as an integer", person, `{"name":"A","age":3.0}`, ""},
		{"minimum", person, `{"name":"A","age":-1}`, "answer.age: below the minimum 0"},
		{"maximum", person, `{"name":"A","age":151}`, "answer.age: above the maximum 150"},
		{"too long", person, `{"name":"Ana Maria Gomez"}`, "answer.name: longer than 10 characters"},
		{"too short", person, `{"name":""}`, "answer.name: shorter than 1 characters"},
		{"characters, not bytes", person, `{"name":"éééééééééé"}`, ""},
		{"extra property", person, `{"name":"A","extra":1}`, `answer: the property "extra" is not allowed`},
		{"array item enum", person, `{"name":"A","tags":["a","z"]}`, "answer.tags[1]: not one of the allowed values"},
		{"too many items", person, `{"name":"A","tags":["a","a","b"]}`, "answer.tags: more than 2 items"},
		{"too few items", person, `{"name":"A","tags":[]}`, "answer.tags: fewer than 1 items"},
		{"const", person, `{"name":"A","kind":"robot"}`, "answer.kind: not the required value"},
		{"anyOf ok", `{"anyOf":[{"type":"string"},{"type":"number","minimum":1}]}`, `2`, ""},
		{"anyOf none", `{"anyOf":[{"type":"string"},{"type":"number","minimum":1}]}`, `0`, "answer: matches none of the allowed shapes"},
		{"additionalProperties schema", `{"type":"object","additionalProperties":{"type":"number"}}`, `{"a":1,"b":"x"}`, "answer.b: expected a number, got a string"},
		{"nested path", `{"type":"object","properties":{"a":{"type":"object","properties":{"b":{"type":"array","items":{"type":"object","required":["c"]}}}}}}`, `{"a":{"b":[{"c":1},{}]}}`, `answer.a.b[1]: the property "c" is missing`},
		{"enum of numbers", `{"enum":[1,2,3]}`, `2.0`, ""},
		{"first problem in a stable order", `{"type":"object","properties":{"a":{"type":"string"},"b":{"type":"string"}}}`, `{"b":1,"a":2}`, "answer.a: expected a string, got an integer"},
	}
	for _, c := range cases {
		s, err := CompileSchema([]byte(c.schema))
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if got := s.CheckAnswer(c.answer); got != c.want {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
}

func TestSchemaCompileRefusesWhatItDoesNotUnderstand(t *testing.T) {
	for _, bad := range []string{`{"type":"nope"}`, `{"type":"object","pattern":"^a"}`, `{"format":"email"}`, `{"$ref":"#/x"}`, `{"oneOf":[]}`, `[]`, `"x"`, `{"properties":{"a":5}}`,
		`{"items":"x"}`, `not json`, `{"a":{"a":{"a":{"a":{"a":{"a":{"a":{}}}}}}}}`} {
		if _, err := CompileSchema([]byte(bad)); err == nil {
			t.Errorf("%s should be refused", bad)
		}
	}
	for _, good := range []string{`{"type":"object"}`, `{"title":"t","description":"d","default":1,"examples":[1],"$schema":"x","type":"string"}`} {
		if _, err := CompileSchema([]byte(good)); err != nil {
			t.Errorf("%s: %v", good, err)
		}
	}
	a, _ := CompileSchema([]byte(`{"type":"object"}`))
	b, _ := CompileSchema([]byte(`{"type":"object"}`))
	if a != b {
		t.Error("a schema is compiled once and cached by its text")
	}
}

func TestSchemaMessageNeverContainsTheAnswersOwnValues(t *testing.T) {
	s, _ := CompileSchema([]byte(`{"type":"object","properties":{"ssn":{"type":"integer"}}}`))
	msg := s.CheckAnswer(`{"ssn":"123-45-6789 secret-value"}`)
	if msg == "" || strings.Contains(msg, "123") || strings.Contains(msg, "secret-value") {
		t.Fatalf("%q", msg)
	}
}
