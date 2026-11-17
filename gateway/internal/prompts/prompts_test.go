package prompts

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

func ver(content ...string) *Version {
	v := &Version{PromptID: "p1", Version: 2, DefaultModel: "gpt-5-mini", Params: json.RawMessage(`{"temperature":0.2,"max_tokens":300}`)}
	for i, c := range content {
		role := "user"
		if i == 0 && len(content) > 1 {
			role = "system"
		}
		v.Messages = append(v.Messages, Message{Role: role, Content: c})
	}
	return v
}

func TestFillAndMissing(t *testing.T) {
	out, miss := Fill("Hi {{ name }}, {{name}}! {{other}}", map[string]string{"name": "Ana"})
	if out != "Hi Ana, Ana! {{other}}" || len(miss) != 1 || miss[0] != "other" {
		t.Fatal(out, miss)
	}
	// a value that looks like a placeholder is not expanded again
	out, _ = Fill("{{a}}", map[string]string{"a": "{{b}}", "b": "X"})
	if out != "{{b}}" {
		t.Fatal(out)
	}
}

func decode(t *testing.T, b []byte) map[string]any {
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestApplyRendersAndDefaults(t *testing.T) {
	v := ver("You help {{customer}}.", "{{question}}")
	out, err := Apply([]byte(`{"prompt":{"id":"x"},"messages":[{"role":"user","content":"and one more"}]}`), v, map[string]any{"customer": "Acme", "question": 42.0})
	if err != nil {
		t.Fatal(err)
	}
	m := decode(t, out)
	if _, has := m["prompt"]; has {
		t.Fatal("prompt field must be removed")
	}
	msgs := m["messages"].([]any)
	if len(msgs) != 3 || msgs[0].(map[string]any)["content"] != "You help Acme." || msgs[1].(map[string]any)["content"] != "42" || msgs[2].(map[string]any)["content"] != "and one more" {
		t.Fatalf("messages %v", msgs)
	}
	if m["model"] != "gpt-5-mini" || m["temperature"] != 0.2 || m["max_tokens"] != 300.0 {
		t.Fatalf("defaults not applied: %v", m)
	}
}

func TestApplyRequestOverridesDefaults(t *testing.T) {
	v := ver("hello")
	out, err := Apply([]byte(`{"model":"claude-haiku-5-5","temperature":0.9,"max_completion_tokens":50}`), v, nil)
	if err != nil {
		t.Fatal(err)
	}
	m := decode(t, out)
	if m["model"] != "claude-haiku-5-5" || m["temperature"] != 0.9 || m["max_completion_tokens"] != 50.0 {
		t.Fatal(m)
	}
	if _, has := m["max_tokens"]; has {
		t.Fatal("max_completion_tokens set by the caller means no default max_tokens")
	}
}

func TestApplyErrors(t *testing.T) {
	var re *RequestError
	if _, err := Apply([]byte(`{}`), ver("{{a}} {{b}}"), map[string]any{"a": "1"}); !errors.As(err, &re) || !strings.Contains(re.Msg, "b") || strings.Contains(re.Msg, "a,") {
		t.Fatal("missing variable must be a request error naming b:", err)
	}
	if _, err := Apply([]byte(`{}`), ver("x"), map[string]any{"a": []any{1}}); !errors.As(err, &re) {
		t.Fatal("non-scalar variable must be refused")
	}
	v := ver("x")
	v.DefaultModel = ""
	if _, err := Apply([]byte(`{}`), v, nil); !errors.As(err, &re) || !strings.Contains(re.Msg, "model") {
		t.Fatal("no model anywhere")
	}
}

func TestReference(t *testing.T) {
	ref, vars, ok, err := Reference([]byte(`{"prompt":{"id":"a","version":3,"variables":{"x":"1"}}}`), "")
	if err != nil || !ok || ref.Version != 3 || vars["x"] != "1" {
		t.Fatal(ref, vars, ok, err)
	}
	ref, _, ok, _ = Reference([]byte(`{"prompt":{"id":"a"}}`), "")
	if !ok || ref.Label != "production" {
		t.Fatal("default label", ref)
	}
	ref, _, ok, _ = Reference([]byte(`{"messages":[]}`), "support@staging")
	if !ok || ref.Slug != "support" || ref.Label != "staging" {
		t.Fatal("header label", ref)
	}
	_, vars, _, _ = Reference([]byte(`{"prompt_variables":{"a":"1"}}`), "support")
	if vars["a"] != "1" {
		t.Fatal("header form takes prompt_variables", vars)
	}
	if _, _, _, err = Reference([]byte(`{"prompt_variables":[1]}`), "support"); err == nil {
		t.Fatal("prompt_variables must be an object")
	}
	ref, _, _, _ = Reference([]byte(`{}`), "support@7")
	if ref.Version != 7 {
		t.Fatal("header version", ref)
	}
	if _, _, ok, _ = Reference([]byte(`{"messages":[]}`), ""); ok {
		t.Fatal("no reference")
	}
	if _, _, _, err = Reference([]byte(`{"prompt":{"id":"a","label":"x","version":1}}`), ""); err == nil {
		t.Fatal("label and version together must fail")
	}
	if _, _, _, err = Reference([]byte(`{"prompt":"a"}`), ""); err == nil {
		t.Fatal("prompt must be an object")
	}
	// the body wins over the header
	ref, _, _, _ = Reference([]byte(`{"prompt":{"id":"body"}}`), "header")
	if ref.Slug != "body" {
		t.Fatal(ref)
	}
}

// fake PostgREST: counts calls, serves one prompt whose production label points at version `cur`.
func fakeSupabase(t *testing.T, cur *int, calls *int) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		*calls++
		if r.Header.Get("apikey") != "svc" {
			t.Error("service key missing")
		}
		p := r.URL.Path
		switch {
		case strings.HasSuffix(p, "/prompts"):
			if strings.Contains(r.URL.RawQuery, "slug=eq.support") && strings.Contains(r.URL.RawQuery, "org_id=eq.org1") && strings.Contains(r.URL.RawQuery, "project_id=eq.proj1") {
				w.Write([]byte(`[{"id":"p1"}]`))
				return
			}
			w.Write([]byte(`[]`))
		case strings.HasSuffix(p, "/prompt_labels"):
			w.Write([]byte(`[{"prompt_versions":{"version":` + string(rune('0'+*cur)) + `,"messages":[{"role":"user","content":"v` + string(rune('0'+*cur)) + `"}],"default_model":"gpt-5-mini","params":{}}}]`))
		case strings.HasSuffix(p, "/prompt_versions"):
			w.Write([]byte(`[{"version":1,"messages":[{"role":"user","content":"v1"}],"default_model":null,"params":{}}]`))
		}
	}))
}

func TestStoreResolveCachesAndLabelMoves(t *testing.T) {
	cur, calls := 1, 0
	srv := fakeSupabase(t, &cur, &calls)
	defer srv.Close()
	mr := miniredis.RunT(t)
	s := &Store{URL: srv.URL, ServiceKey: "svc", RDB: redis.NewClient(&redis.Options{Addr: mr.Addr()}), LabelTTL: time.Second}
	ctx := context.Background()
	ref := Ref{Slug: "support", Label: "production"}
	v, err := s.Resolve(ctx, "org1", "proj1", ref)
	if err != nil || v.Version != 1 || v.PromptID != "p1" || v.Messages[0].Content != "v1" {
		t.Fatal(v, err)
	}
	n := calls
	if _, err := s.Resolve(ctx, "org1", "proj1", ref); err != nil || calls != n {
		t.Fatal("second resolve must come from Redis", calls, n)
	}
	cur = 2 // promote
	mr.FastForward(2 * time.Second)
	if v, err = s.Resolve(ctx, "org1", "proj1", ref); err != nil || v.Version != 2 {
		t.Fatal("after the label TTL the new version shows up", v, err)
	}
	// another project / unknown prompt
	if _, err = s.Resolve(ctx, "org1", "other", ref); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if _, err = s.Resolve(ctx, "org1", "proj1", Ref{Slug: "Bad Slug", Label: "production"}); !errors.Is(err, ErrNotFound) {
		t.Fatal("invalid slug must not reach the database")
	}
	if v, err = s.Resolve(ctx, "org1", "proj1", Ref{Slug: "support", Version: 1}); err != nil || v.Version != 1 {
		t.Fatal(v, err)
	}
}

func TestStoreUnavailable(t *testing.T) {
	s := &Store{URL: "http://127.0.0.1:1", ServiceKey: "svc"}
	if _, err := s.Resolve(context.Background(), "o", "p", Ref{Slug: "a", Label: "production"}); !errors.Is(err, ErrUnavailable) {
		t.Fatal(err)
	}
}
