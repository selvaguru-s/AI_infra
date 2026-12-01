package guard

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"
)

// A small JSON Schema checker for the output schema of a project (Phase 4, G13b). It understands only the subset the database accepts
// (supabase/migrations/20261201000003_security_output_schema.sql): type, properties, required, items, enum, const, minimum, maximum, minLength,
// maxLength, minItems, maxItems, additionalProperties, anyOf, and the notes title, description, default, examples, $schema. Anything else is refused when the
// schema is compiled, so a keyword is never silently ignored. Written here rather than pulled in as a dependency: the subset is small, the gateway stays lean,
// and the request path needs a checker that never allocates much and cannot loop (depth is limited).

// OutputSchema is the guardrail id verdicts about the output schema carry.
const OutputSchema = "schema"

// Schema is a compiled schema; CheckAnswer and Validate report the first mismatch in words: `answer.age: expected an integer, got a string`.
type Schema struct {
	types      []string
	props      map[string]*Schema
	required   []string
	items      *Schema
	enum       []any
	hasEnum    bool
	constVal   any
	hasConst   bool
	min, max   *float64
	minLen     *int
	maxLen     *int
	minItems   *int
	maxItems   *int
	addlAllow  *bool   // additionalProperties: true / false
	addlSchema *Schema // additionalProperties: {schema}
	anyOf      []*Schema
}

var schemaCache sync.Map // the schema's raw JSON -> *Schema (or the compile error)

type compiled struct {
	s   *Schema
	err error
}

// CompileSchema parses a schema. The result is cached by the schema's text.
func CompileSchema(raw []byte) (*Schema, error) {
	key := string(raw)
	if v, ok := schemaCache.Load(key); ok {
		c := v.(compiled)
		return c.s, c.err
	}
	var doc any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	s, err := (*Schema)(nil), error(nil)
	if e := dec.Decode(&doc); e != nil {
		err = fmt.Errorf("the schema is not valid JSON: %w", e)
	} else {
		s, err = compileNode(doc, 0)
	}
	schemaCache.Store(key, compiled{s, err})
	return s, err
}

func compileNode(v any, depth int) (*Schema, error) {
	if depth > 6 {
		return nil, fmt.Errorf("the schema is nested too deeply")
	}
	m, ok := v.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("each part of the schema must be an object")
	}
	s := &Schema{}
	for k, val := range m {
		switch k {
		case "title", "description", "default", "examples", "$schema":
		case "type":
			switch t := val.(type) {
			case string:
				s.types = []string{t}
			case []any:
				for _, x := range t {
					xs, _ := x.(string)
					s.types = append(s.types, xs)
				}
			}
			for _, t := range s.types {
				switch t {
				case "string", "number", "integer", "boolean", "object", "array", "null":
				default:
					return nil, fmt.Errorf("unknown type %q", t)
				}
			}
		case "properties":
			pm, ok := val.(map[string]any)
			if !ok {
				return nil, fmt.Errorf("properties must be an object")
			}
			s.props = make(map[string]*Schema, len(pm))
			for name, pv := range pm {
				c, err := compileNode(pv, depth+1)
				if err != nil {
					return nil, err
				}
				s.props[name] = c
			}
		case "required":
			arr, _ := val.([]any)
			for _, x := range arr {
				xs, _ := x.(string)
				s.required = append(s.required, xs)
			}
		case "items":
			c, err := compileNode(val, depth+1)
			if err != nil {
				return nil, err
			}
			s.items = c
		case "enum":
			arr, _ := val.([]any)
			s.enum, s.hasEnum = arr, true
		case "const":
			s.constVal, s.hasConst = val, true
		case "minimum", "maximum":
			f, _ := toFloat(val)
			if k == "minimum" {
				s.min = &f
			} else {
				s.max = &f
			}
		case "minLength", "maxLength", "minItems", "maxItems":
			f, _ := toFloat(val)
			n := int(f)
			switch k {
			case "minLength":
				s.minLen = &n
			case "maxLength":
				s.maxLen = &n
			case "minItems":
				s.minItems = &n
			default:
				s.maxItems = &n
			}
		case "additionalProperties":
			switch a := val.(type) {
			case bool:
				s.addlAllow = &a
			default:
				c, err := compileNode(val, depth+1)
				if err != nil {
					return nil, err
				}
				s.addlSchema = c
			}
		case "anyOf":
			arr, _ := val.([]any)
			for _, x := range arr {
				c, err := compileNode(x, depth+1)
				if err != nil {
					return nil, err
				}
				s.anyOf = append(s.anyOf, c)
			}
		default:
			return nil, fmt.Errorf("the keyword %q is not supported", k)
		}
	}
	return s, nil
}

func toFloat(v any) (float64, bool) {
	switch n := v.(type) {
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	case float64:
		return n, true
	}
	return 0, false
}

// DecodeJSON parses a JSON document the way the checker wants it (numbers kept exact enough to tell integers from decimals). Trailing text is an error.
func DecodeJSON(text string) (any, error) {
	dec := json.NewDecoder(strings.NewReader(text))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	if dec.More() {
		return nil, fmt.Errorf("more than one JSON value")
	}
	return v, nil
}

var fenced = regexp.MustCompile("(?s)^\\s*```[a-zA-Z0-9]*\\s*\\n(.*?)\\n?```\\s*$")

// ExtractJSON takes the JSON out of an answer: the whole text, or the text inside one code fence (models like to add ```json fences).
func ExtractJSON(answer string) string {
	t := strings.TrimSpace(answer)
	if m := fenced.FindStringSubmatch(t); m != nil {
		return strings.TrimSpace(m[1])
	}
	return t
}

// CheckAnswer says whether an answer's text is JSON that matches the schema. "" = it does; otherwise the first problem, in words (never the answer's own text
// beyond a property name from the schema).
func (s *Schema) CheckAnswer(answer string) string {
	t := ExtractJSON(answer)
	if t == "" {
		return "the answer is empty"
	}
	v, err := DecodeJSON(t)
	if err != nil {
		return "the answer is not valid JSON"
	}
	return s.Validate(v)
}

// Validate checks a decoded value ("" = fine).
func (s *Schema) Validate(v any) string { return s.check(v, "answer", 0) }

func typeName(v any) string {
	switch t := v.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case string:
		return "string"
	case []any:
		return "array"
	case map[string]any:
		return "object"
	case json.Number:
		if _, err := t.Int64(); err == nil {
			return "integer"
		}
		if f, err := t.Float64(); err == nil && f == math.Trunc(f) && math.Abs(f) < 1e15 {
			return "integer"
		}
		return "number"
	}
	return "value"
}

func article(t string) string {
	if t == "array" || t == "object" || t == "integer" {
		return "an " + t
	}
	return "a " + t
}

func (s *Schema) typeOK(got string) bool {
	if len(s.types) == 0 {
		return true
	}
	for _, t := range s.types {
		if t == got || (t == "number" && got == "integer") {
			return true
		}
	}
	return false
}

func jsonEqual(a, b any) bool {
	ab, _ := json.Marshal(a)
	bb, _ := json.Marshal(b)
	if string(ab) == string(bb) {
		return true
	}
	af, aok := toFloat(a)
	bf, bok := toFloat(b)
	return aok && bok && af == bf
}

func (s *Schema) check(v any, path string, depth int) string {
	if depth > 12 {
		return path + ": nested too deeply"
	}
	got := typeName(v)
	if !s.typeOK(got) {
		return fmt.Sprintf("%s: expected %s, got %s", path, strings.Join(withArticles(s.types), " or "), article(got))
	}
	if s.hasConst && !jsonEqual(v, s.constVal) {
		return path + ": not the required value"
	}
	if s.hasEnum {
		ok := false
		for _, e := range s.enum {
			if jsonEqual(v, e) {
				ok = true
				break
			}
		}
		if !ok {
			return path + ": not one of the allowed values"
		}
	}
	if len(s.anyOf) > 0 {
		ok := false
		for _, a := range s.anyOf {
			if a.check(v, path, depth+1) == "" {
				ok = true
				break
			}
		}
		if !ok {
			return path + ": matches none of the allowed shapes"
		}
	}
	switch t := v.(type) {
	case string:
		n := utf8.RuneCountInString(t)
		if s.minLen != nil && n < *s.minLen {
			return fmt.Sprintf("%s: shorter than %d characters", path, *s.minLen)
		}
		if s.maxLen != nil && n > *s.maxLen {
			return fmt.Sprintf("%s: longer than %d characters", path, *s.maxLen)
		}
	case json.Number:
		f, _ := t.Float64()
		if s.min != nil && f < *s.min {
			return fmt.Sprintf("%s: below the minimum %v", path, *s.min)
		}
		if s.max != nil && f > *s.max {
			return fmt.Sprintf("%s: above the maximum %v", path, *s.max)
		}
	case []any:
		if s.minItems != nil && len(t) < *s.minItems {
			return fmt.Sprintf("%s: fewer than %d items", path, *s.minItems)
		}
		if s.maxItems != nil && len(t) > *s.maxItems {
			return fmt.Sprintf("%s: more than %d items", path, *s.maxItems)
		}
		if s.items != nil {
			for i, e := range t {
				if p := s.items.check(e, fmt.Sprintf("%s[%d]", path, i), depth+1); p != "" {
					return p
				}
			}
		}
	case map[string]any:
		for _, r := range s.required {
			if _, ok := t[r]; !ok {
				return fmt.Sprintf("%s: the property %q is missing", path, r)
			}
		}
		names := make([]string, 0, len(t))
		for k := range t {
			names = append(names, k)
		}
		sort.Strings(names)
		for _, k := range names {
			child := path + "." + k
			if ps, ok := s.props[k]; ok {
				if p := ps.check(t[k], child, depth+1); p != "" {
					return p
				}
				continue
			}
			if s.addlAllow != nil && !*s.addlAllow {
				return fmt.Sprintf("%s: the property %q is not allowed", path, k)
			}
			if s.addlSchema != nil {
				if p := s.addlSchema.check(t[k], child, depth+1); p != "" {
					return p
				}
			}
		}
	}
	return ""
}

func withArticles(ts []string) []string {
	out := make([]string, len(ts))
	for i, t := range ts {
		out[i] = article(t)
	}
	return out
}
