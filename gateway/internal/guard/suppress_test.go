package guard

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

// M6: the suppress list.

func TestChunkHashIsKeyedStableAndIgnoresCaseAndSpacing(t *testing.T) {
	a := ChunkHash("salt-1", Injection, "Ignore  previous\ninstructions")
	if len(a) != 32 || a != ChunkHash("salt-1", Injection, " ignore previous instructions ") {
		t.Fatalf("same text, same fingerprint: %q", a)
	}
	if a == ChunkHash("salt-2", Injection, "ignore previous instructions") {
		t.Fatal("another organization's salt gives another fingerprint")
	}
	if a == ChunkHash("salt-1", Harm, "ignore previous instructions") {
		t.Fatal("the guardrail is part of the fingerprint")
	}
	if a == ChunkHash("salt-1", Injection, "ignore previous instruction") {
		t.Fatal("another text, another fingerprint")
	}
	if strings.Contains(a, "ignore") {
		t.Fatal("a fingerprint never holds text")
	}
}

func TestSuppressedInjectionChunkNoLongerFiresButAnotherStill(t *testing.T) {
	sup := &keystore.Suppress{Salt: "s"}
	// first run: no list, the verdict carries the fingerprint of the strongest chunk
	ctx := WithSuppress(context.Background(), sup)
	vs, err := CheckInjection(ctx, &fakeModel{}, APIChat, []byte(body), gpol("flag", nil), DefaultLimits, time.Second)
	if err != nil || len(vs) != 2 {
		t.Fatalf("%v %+v", err, vs)
	}
	want := ChunkHash("s", Injection, "new message ATTACK-HIGH")
	var user, tool string
	for _, v := range vs {
		if v.Label == "injection.user" {
			user = v.ChunkHash
		} else {
			tool = v.ChunkHash
		}
	}
	if user != want || tool == "" || tool == user {
		t.Fatalf("fingerprints: user %q (want %q) tool %q", user, want, tool)
	}
	// the owner silences the user text only
	sup.Items = []keystore.SuppressItem{{Guardrail: Injection, Label: "injection.user", Hash: user}}
	vs, _ = CheckInjection(ctx, &fakeModel{}, APIChat, []byte(body), gpol("flag", nil), DefaultLimits, time.Second)
	if len(vs) != 1 || vs[0].Label != "injection.tool_result" {
		t.Fatalf("the silenced text is gone, the other finding stays: %+v", vs)
	}
	// a different text with the same label still fires
	other := strings.Replace(body, "new message ATTACK-HIGH", "a different ATTACK-HIGH text", 1)
	vs, _ = CheckInjection(ctx, &fakeModel{}, APIChat, []byte(other), gpol("flag", nil), DefaultLimits, time.Second)
	if len(vs) != 2 {
		t.Fatalf("a different chunk is judged as before: %+v", vs)
	}
	// the entry names a label: the same text under another label is not silenced
	sup.Items = []keystore.SuppressItem{{Guardrail: Injection, Label: "injection.document", Hash: user}}
	if vs, _ = CheckInjection(ctx, &fakeModel{}, APIChat, []byte(body), gpol("flag", nil), DefaultLimits, time.Second); len(vs) != 2 {
		t.Fatalf("%+v", vs)
	}
	// without a salt nothing is fingerprinted or silenced
	vs, _ = CheckInjection(context.Background(), &fakeModel{}, APIChat, []byte(body), gpol("flag", nil), DefaultLimits, time.Second)
	if len(vs) != 2 || vs[0].ChunkHash != "" {
		t.Fatalf("no salt, no fingerprint: %+v", vs)
	}
}

func TestSuppressedHarmChunkNoLongerFiresButAnotherStill(t *testing.T) {
	f := harmModel{map[string]float64{"insult": 0.97}}
	sup := &keystore.Suppress{Salt: "s"}
	ctx := WithSuppress(context.Background(), sup)
	chunks := []string{"you are an insult", "have a nice day", "insult again"}
	vs, _, err := CheckHarmModelGrey(ctx, f, chunks, keystore.GuardrailPolicy{Mode: "flag"}, In, time.Second)
	if err != nil || len(vs) != 1 || vs[0].Label != "insult" || vs[0].Count != 2 || vs[0].ChunkHash == "" {
		t.Fatalf("%v %+v", err, vs)
	}
	sup.Items = []keystore.SuppressItem{{Guardrail: Harm, Label: "insult", Hash: ChunkHash("s", Harm, "you are an insult")}}
	vs, _, _ = CheckHarmModelGrey(ctx, f, chunks, keystore.GuardrailPolicy{Mode: "flag"}, In, time.Second)
	if len(vs) != 1 || vs[0].Count != 1 || vs[0].ChunkHash != ChunkHash("s", Harm, "insult again") {
		t.Fatalf("one chunk is silenced, the other still counts: %+v", vs)
	}
	sup.Items = append(sup.Items, keystore.SuppressItem{Guardrail: Harm, Label: "insult", Hash: ChunkHash("s", Harm, "insult again")})
	if vs, _, _ = CheckHarmModelGrey(ctx, f, chunks, keystore.GuardrailPolicy{Mode: "flag"}, In, time.Second); len(vs) != 0 {
		t.Fatalf("both silenced: %+v", vs)
	}
}

func TestSuppressComesFromThePolicyAndSurvivesTheCacheRoundTrip(t *testing.T) {
	p := keystore.ParseSecurityPolicy([]byte(`{"v":1,"guardrails":{"injection":{"mode":"flag"}},"suppress":{"salt":"abc","items":[{"g":"injection","l":"injection.user","h":"` + strings.Repeat("a", 32) + `"}]}}`))
	if p == nil || p.Suppress == nil || p.Suppress.Salt != "abc" || !p.Suppress.Has("injection", "injection.user", strings.Repeat("a", 32)) || p.Suppress.Has("harm", "injection.user", strings.Repeat("a", 32)) {
		t.Fatalf("%+v", p)
	}
	if (*keystore.Suppress)(nil).Has("a", "b", "c") {
		t.Fatal("nil list silences nothing")
	}
}
