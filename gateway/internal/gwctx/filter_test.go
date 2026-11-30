package gwctx

import (
	"context"
	"testing"
)

func TestFilterNote(t *testing.T) {
	ctx, n := WithFilterNote(context.Background())
	if w, d := n.Get(); w != "" || d != "" {
		t.Fatalf("a fresh note is empty: %q %q", w, d)
	}
	NoteFilter(ctx, "input", map[string]string{"jailbreak": "detected"})
	NoteFilter(ctx, "output", map[string]string{"violence": "medium", "hate": "low"})
	NoteFilter(ctx, "input", nil) // a later prompt note does not demote the answer note
	w, d := n.Get()
	if w != "output" || d != `{"hate":"low","jailbreak":"detected","violence":"medium"}` {
		t.Fatalf("got %q %q", w, d)
	}
	NoteFilter(context.Background(), "input", map[string]string{"a": "b"}) // no holder: harmless
	if w, _ := (*FilterNote)(nil).Get(); w != "" {
		t.Error("a nil note is empty")
	}
}
