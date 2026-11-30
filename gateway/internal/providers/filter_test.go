package providers

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/gwctx"
)

func TestFilterCategories(t *testing.T) {
	got := FilterCategories(json.RawMessage(`{"hate":{"filtered":true,"severity":"high"},"violence":{"filtered":false,"severity":"low"},"jailbreak":{"filtered":true,"detected":true}}`))
	if len(got) != 2 || got["hate"] != "high" || got["jailbreak"] != "detected" {
		t.Fatalf("only filtered categories count, severity or detected: %v", got)
	}
	for _, bad := range []string{``, `null`, `[]`, `{"hate":`} {
		if FilterCategories(json.RawMessage(bad)) != nil {
			t.Errorf("%q should give nothing", bad)
		}
	}
}

func note(t *testing.T, body string) (string, string) {
	t.Helper()
	ctx, n := gwctx.WithFilterNote(context.Background())
	NoteFilterBody(ctx, []byte(body))
	return n.Get()
}

func TestNoteFilterBody(t *testing.T) {
	cases := []struct{ name, body, where, detail string }{
		{"plain answer", `{"choices":[{"finish_reason":"stop","message":{"content":"hi"}}]}`, "", ""},
		{"annotations only (filtered:false) are not a filter hit",
			`{"prompt_filter_results":[{"content_filter_results":{"hate":{"filtered":false,"severity":"safe"}}}],"choices":[{"finish_reason":"stop","content_filter_results":{"hate":{"filtered":false,"severity":"safe"}}}]}`, "", ""},
		{"answer filtered", `{"choices":[{"finish_reason":"content_filter","content_filter_results":{"violence":{"filtered":true,"severity":"medium"}}}]}`, "output", `{"violence":"medium"}`},
		{"answer cut with no categories", `{"choices":[{"finish_reason":"content_filter"}]}`, "output", `{}`},
		{"a stream chunk", `{"choices":[{"delta":{},"finish_reason":"content_filter","content_filter_results":{"self_harm":{"filtered":true,"severity":"high"}}}]}`, "output", `{"self_harm":"high"}`},
		{"prompt filtered in a 200", `{"prompt_filter_results":[{"content_filter_results":{"jailbreak":{"filtered":true,"detected":true}}}],"choices":[]}`, "input", `{"jailbreak":"detected"}`},
		{"spaced json", `{"choices":[{"finish_reason":"stop","content_filter_results":{"hate": {"filtered": true, "severity": "low"}}}]}`, "output", `{"hate":"low"}`},
		{"not json", `filtered":true`, "", ""},
	}
	for _, c := range cases {
		if w, d := note(t, c.body); w != c.where || d != c.detail {
			t.Errorf("%s: got (%q, %q), want (%q, %q)", c.name, w, d, c.where, c.detail)
		}
	}
}

func TestNoteFilterWithoutHolderIsHarmless(t *testing.T) {
	NoteFilterBody(context.Background(), []byte(`{"choices":[{"finish_reason":"content_filter"}]}`)) // no note in ctx: nothing happens, no panic
}

func TestFilterErrorCategories(t *testing.T) {
	body := `{"error":{"message":"m","code":"content_filter","innererror":{"code":"ResponsibleAIPolicyViolation","content_filter_result":{"hate":{"filtered":true,"severity":"medium"},"jailbreak":{"filtered":false,"detected":false}}}}}`
	if got := FilterErrorCategories([]byte(body)); len(got) != 1 || got["hate"] != "medium" {
		t.Fatalf("got %v", got)
	}
	if FilterErrorCategories([]byte(`{"error":{"code":"content_filter"}}`)) != nil {
		t.Error("a refusal without categories gives none")
	}
}
