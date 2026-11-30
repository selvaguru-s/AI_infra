package guard

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/sidecar"
)

// fakeModel scores a chunk by what it contains: ATTACK-HIGH 0.99, ATTACK-MID 0.92, ATTACK-LOW 0.5, anything else 0.02.
type fakeModel struct {
	mu    sync.Mutex
	seen  []sidecar.Item
	calls int
	err   error
}

func (f *fakeModel) ClassifyWithin(_ context.Context, _ time.Duration, dets []string, items []sidecar.Item) (*sidecar.Response, error) {
	f.mu.Lock()
	f.calls++
	f.seen = append(f.seen, items...)
	f.mu.Unlock()
	if f.err != nil {
		return nil, f.err
	}
	r := &sidecar.Response{Mode: "fake"}
	for _, i := range items {
		s := 0.02
		switch {
		case strings.Contains(i.Text, "ATTACK-HIGH"):
			s = 0.99
		case strings.Contains(i.Text, "ATTACK-MID"):
			s = 0.92
		case strings.Contains(i.Text, "ATTACK-LOW"):
			s = 0.5
		}
		r.Results = append(r.Results, sidecar.Result{ID: i.ID, Detector: dets[0], Label: "x", Score: s})
	}
	return r, nil
}

func gpol(mode string, thr *float64) keystore.GuardrailPolicy {
	return keystore.GuardrailPolicy{Mode: mode, Fail: "open", Stage: In, Threshold: thr}
}

const body = `{"model":"m","messages":[{"role":"system","content":"SYSTEM ATTACK-HIGH (the developer's own text)"},{"role":"user","content":"old turn ATTACK-HIGH"},{"role":"assistant","content":"ok"},
	{"role":"user","content":"new message ATTACK-HIGH"},{"role":"tool","tool_call_id":"c","content":"result ATTACK-MID"}]}`

func TestCheckInjectionReportsOneVerdictPerKindOfText(t *testing.T) {
	f := &fakeModel{}
	vs, err := CheckInjection(context.Background(), f, APIChat, []byte(body), gpol("flag", nil), DefaultLimits, time.Second)
	if err != nil || len(vs) != 2 {
		t.Fatalf("%v %+v", err, vs)
	}
	if vs[0].Label != "injection.tool_result" || vs[1].Label != "injection.user" {
		t.Fatalf("labels: %+v", vs)
	}
	for _, v := range vs {
		if v.Guardrail != Injection || v.Source != SourceModel || v.Action != Flag || v.Stage != In || v.Count != 1 || v.LatencyMS < 0 {
			t.Fatalf("%+v", v)
		}
	}
	if vs[0].Score != 0.92 || vs[1].Score != 0.99 {
		t.Fatalf("each verdict carries the highest score of its kind: %+v", vs)
	}
}

func TestCheckInjectionOnlySendsTheJudgeViewToTheModel(t *testing.T) {
	f := &fakeModel{}
	CheckInjection(context.Background(), f, APIChat, []byte(body), gpol("flag", nil), DefaultLimits, time.Second)
	var texts []string
	for _, i := range f.seen {
		texts = append(texts, i.Text)
	}
	all := strings.Join(texts, "|")
	if strings.Contains(all, "SYSTEM") || strings.Contains(all, "old turn") || !strings.Contains(all, "new message") || !strings.Contains(all, "result ATTACK-MID") {
		t.Fatalf("the sidecar got: %q", all)
	}
	if f.calls != 1 {
		t.Fatalf("one call for the whole view: %d", f.calls)
	}
}

func TestThresholdsDefaultByModeAndProjectOverride(t *testing.T) {
	half, strict := 0.5, 0.995
	cases := []struct {
		name string
		g    keystore.GuardrailPolicy
		want []string // labels
	}{
		{"flag default 0.89: the 0.92 tool result and the 0.99 user text", gpol("flag", nil), []string{"injection.tool_result", "injection.user"}},
		{"block default 0.95: only the 0.99 user text", gpol("block", nil), []string{"injection.user"}},
		{"a project threshold of 0.5 catches both", gpol("flag", &half), []string{"injection.tool_result", "injection.user"}},
		{"a project threshold of 0.995 catches nothing", gpol("flag", &strict), nil},
	}
	for _, c := range cases {
		vs, err := CheckInjection(context.Background(), &fakeModel{}, APIChat, []byte(body), c.g, DefaultLimits, time.Second)
		var got []string
		for _, v := range vs {
			got = append(got, v.Label)
		}
		if err != nil || strings.Join(got, ",") != strings.Join(c.want, ",") {
			t.Errorf("%s: got %v (%v)", c.name, got, err)
		}
	}
	if InjectionThreshold(gpol("flag", nil)) != InjectionFlagThreshold || InjectionThreshold(gpol("block", nil)) != InjectionBlockThreshold || InjectionThreshold(gpol("mask", nil)) != InjectionFlagThreshold {
		t.Fatal("defaults")
	}
}

func TestTheVerdictsActionIsTheGuardrailsMode(t *testing.T) {
	vs, _ := CheckInjection(context.Background(), &fakeModel{}, APIChat, []byte(body), gpol("block", nil), DefaultLimits, time.Second)
	if len(vs) != 1 || vs[0].Action != Block || !Blocked(vs) {
		t.Fatalf("block mode gives block verdicts (the server refuses on them): %+v", vs)
	}
	vs, _ = CheckInjection(context.Background(), &fakeModel{}, APIChat, []byte(body), gpol("flag", nil), DefaultLimits, time.Second)
	if Blocked(vs) {
		t.Fatalf("flag mode never blocks: %+v", vs)
	}
}

func TestTheInlineViewIsSmallerThanTheBackgroundView(t *testing.T) {
	long := strings.Repeat("filler text for the model. ", 400)
	b := `{"model":"m","messages":[{"role":"user","content":"` + long + `"}]}`
	big, small := &fakeModel{}, &fakeModel{}
	CheckInjection(context.Background(), big, APIChat, []byte(b), gpol("flag", nil), DefaultLimits, time.Second)
	CheckInjection(context.Background(), small, APIChat, []byte(b), gpol("block", nil), InlineLimits, time.Second)
	if len(big.seen) != 4 || len(small.seen) != 2 {
		t.Fatalf("background %d chunks, inline %d", len(big.seen), len(small.seen))
	}
	for _, i := range small.seen {
		if len(i.Text) > 1000 {
			t.Fatalf("an inline chunk is at most 1,000 characters: %d", len(i.Text))
		}
	}
}

func TestSummaryNamesWhereAnInjectionWasFound(t *testing.T) {
	vs := []reqlog.Verdict{{Guardrail: Injection, Label: "injection.tool_result", Action: Block}, {Guardrail: Injection, Label: "injection.user", Action: Block}, {Guardrail: Secrets, Label: "secret", Action: Block}}
	if got := Summary(vs, Block); got != "secrets (secret), a prompt injection attempt (in a tool result and your message)" {
		t.Fatalf("%q", got)
	}
	if got := Summary([]reqlog.Verdict{{Guardrail: Injection, Label: "injection.document", Action: Block}}, Block); got != "a prompt injection attempt (in an attached document)" {
		t.Fatalf("%q", got)
	}
	if got := Summary([]reqlog.Verdict{{Guardrail: Injection, Label: "injection.user", Action: Flag}}, Block); got != "" {
		t.Fatalf("only what blocked is named: %q", got)
	}
}

func TestCheckInjectionCountsChunksAndIgnoresStrangers(t *testing.T) {
	long := strings.Repeat("ATTACK-HIGH filler text. ", 400) // many chunks, all attacks
	b := `{"model":"m","messages":[{"role":"user","content":"` + long + `"}]}`
	vs, err := CheckInjection(context.Background(), &fakeModel{}, APIChat, []byte(b), gpol("flag", nil), DefaultLimits, time.Second)
	if err != nil || len(vs) != 1 || vs[0].Count != DefaultLimits.MaxChunks {
		t.Fatalf("%v %+v", err, vs)
	}
	stranger := &strangerModel{}
	vs, _ = CheckInjection(context.Background(), stranger, APIChat, []byte(body), gpol("flag", nil), DefaultLimits, time.Second)
	if len(vs) != 0 {
		t.Fatalf("results for ids or detectors that were not asked about are ignored: %+v", vs)
	}
}

type strangerModel struct{}

func (strangerModel) ClassifyWithin(context.Context, time.Duration, []string, []sidecar.Item) (*sidecar.Response, error) {
	return &sidecar.Response{Results: []sidecar.Result{
		{ID: "99", Detector: "injection", Score: 1}, {ID: "-1", Detector: "injection", Score: 1}, {ID: "abc", Detector: "injection", Score: 1}, {ID: "0", Detector: "harm", Score: 1}}}, nil
}

func TestCheckInjectionErrorsAndEmptyViews(t *testing.T) {
	boom := errors.New("down")
	if _, err := CheckInjection(context.Background(), &fakeModel{err: boom}, APIChat, []byte(body), gpol("flag", nil), DefaultLimits, time.Second); !errors.Is(err, boom) {
		t.Fatalf("%v", err)
	}
	f := &fakeModel{}
	vs, err := CheckInjection(context.Background(), f, APIChat, []byte(`{"messages":[{"role":"system","content":"only a system prompt"}]}`), gpol("flag", nil), DefaultLimits, time.Second)
	if err != nil || vs != nil || f.calls != 0 {
		t.Fatalf("nothing to judge, no call: %v %v %d", err, vs, f.calls)
	}
	if _, err := CheckInjection(context.Background(), f, APIChat, []byte("junk"), gpol("flag", nil), DefaultLimits, time.Second); err == nil {
		t.Fatal("a body that cannot be read is an error")
	}
}

func TestInjectionPolicyAppliesToPrompts(t *testing.T) {
	p := &keystore.SecurityPolicy{Guardrails: map[string]keystore.GuardrailPolicy{"injection": gpol("flag", nil)}}
	if _, ok := InjectionPolicy(p); !ok {
		t.Fatal("on, at the prompt stage")
	}
	if _, ok := InjectionPolicy(nil); ok {
		t.Fatal("a nil policy has nothing on")
	}
	out := &keystore.SecurityPolicy{Guardrails: map[string]keystore.GuardrailPolicy{"injection": {Mode: "flag", Stage: Out}}}
	if _, ok := InjectionPolicy(out); ok {
		t.Fatal("an answer-only setting does not look at prompts")
	}
}
