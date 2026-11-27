package training

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/evals"
)

// ---- a fake gateway: answers "teacher: <last user message>", costs a fixed amount, and can fail on chosen questions

type fakeTeacher struct {
	mu       sync.Mutex
	calls    int
	secrets  map[string]bool
	runIDs   map[string]bool
	models   map[string]bool
	maxToks  map[int]bool
	cost     float64
	failOn   map[string]string // last user message -> error text
	emptyOn  map[string]bool
	fatalAt  int // the Nth call (1-based) answers 402
	lastMsgs []string
}

func (g *fakeTeacher) Chat(_ context.Context, secret, runID, model string, messages json.RawMessage, maxTokens int) evals.Reply {
	var msgs []Message
	_ = json.Unmarshal(messages, &msgs)
	last := msgs[len(msgs)-1].Content
	g.mu.Lock()
	g.calls++
	n := g.calls
	if g.secrets == nil {
		g.secrets, g.runIDs, g.models, g.maxToks = map[string]bool{}, map[string]bool{}, map[string]bool{}, map[int]bool{}
	}
	g.secrets[secret], g.runIDs[runID], g.models[model], g.maxToks[maxTokens] = true, true, true, true
	g.lastMsgs = append(g.lastMsgs, last)
	g.mu.Unlock()
	if g.fatalAt > 0 && n == g.fatalAt {
		return evals.Reply{Status: 402, Err: "402: out of credit", Fatal: true}
	}
	if e, ok := g.failOn[last]; ok {
		return evals.Reply{Status: 500, Err: e, CostUSD: 0}
	}
	if g.emptyOn[last] {
		return evals.Reply{Status: 200, Answer: "   ", CostUSD: g.cost}
	}
	return evals.Reply{Status: 200, Answer: "teacher: " + last, CostUSD: g.cost, PromptTokens: 10, CompletionTokens: 5}
}

func weakItem(i int) Item {
	return Item{Candidate: Candidate{Weak: true, Sample: Sample{RequestID: fmt.Sprintf("req_w%d", i), Answer: fmt.Sprintf("weak answer %d", i), Messages: []Message{{Role: "user", Content: fmt.Sprintf("question %d", i)}}}}}
}
func goodItem(i int) Item {
	return Item{Candidate: Candidate{Sample: Sample{RequestID: fmt.Sprintf("req_g%d", i), Answer: fmt.Sprintf("good answer %d", i), Messages: []Message{{Role: "user", Content: fmt.Sprintf("good question %d", i)}}}}}
}

func job(g *fakeTeacher) Teacher {
	return Teacher{Gateway: g, Secret: "sk-project", Model: "teacher-big", BuildID: "build-1", MarkupPct: 5, CapUSD: 100, EstimateUSD: 1, Workers: 1}
}

func TestRewriteSendsOnlyWeakAnswersAndKeepsTheOrder(t *testing.T) {
	g := &fakeTeacher{cost: 0.02}
	in := []Item{goodItem(1), weakItem(1), goodItem(2), weakItem(2), weakItem(3)}
	out, rep := job(g).Rewrite(context.Background(), in)
	if g.calls != 3 || len(out) != 5 || rep.Weak != 3 || rep.Rewritten != 3 || rep.Failed != 0 || rep.SkippedBudget != 0 || rep.StoppedBecause != "" {
		t.Fatalf("calls %d out %d %+v", g.calls, len(out), rep)
	}
	for i, want := range []string{"req_g1", "req_w1", "req_g2", "req_w2", "req_w3"} {
		if out[i].Sample.RequestID != want {
			t.Fatalf("order: %d is %s", i, out[i].Sample.RequestID)
		}
	}
	if out[0].Rewritten != "" || out[1].Rewritten != "teacher: question 1" || out[1].RewrittenBy != "teacher-big" || out[1].Sample.Answer != "weak answer 1" {
		t.Fatalf("a good answer stays; a weak one gets the teacher's answer and keeps the original: %+v %+v", out[0], out[1])
	}
	if !g.secrets["sk-project"] || !g.runIDs["build-1"] || !g.models["teacher-big"] || !g.maxToks[1024] || len(g.secrets) != 1 {
		t.Fatalf("every call used the project's key, the build id tag, the teacher and the default length: %+v %+v %+v %+v", g.secrets, g.runIDs, g.models, g.maxToks)
	}
	for _, m := range g.lastMsgs {
		if strings.Contains(m, "good") {
			t.Fatalf("a good answer's question was sent to the teacher: %s", m)
		}
	}
	if d := rep.CostUSD - 3*0.02*1.05; d > 1e-9 || d < -1e-9 {
		t.Fatalf("the cost is what the customer pays: provider cost plus the 5%% markup, got %v", rep.CostUSD)
	}
}

func TestRewriteStopsBeforeTheCapCanBePassed(t *testing.T) {
	g := &fakeTeacher{cost: 0.02}
	j := job(g)
	j.CapUSD = 0.05 // a call is billed 0.021: two fit (0.042), a third could reach 0.063
	in := []Item{weakItem(1), weakItem(2), weakItem(3), weakItem(4), weakItem(5)}
	out, rep := j.Rewrite(context.Background(), in)
	if g.calls != 2 || rep.Rewritten != 2 || rep.SkippedBudget != 3 || rep.StoppedBecause != "budget" || len(out) != 2 {
		t.Fatalf("calls %d out %d %+v", g.calls, len(out), rep)
	}
	if rep.CostUSD > j.CapUSD {
		t.Fatalf("spent %v, over the cap %v", rep.CostUSD, j.CapUSD)
	}
	for _, it := range out {
		if it.Rewritten == "" {
			t.Fatal("an item that was not rewritten must not be kept")
		}
	}
}

func TestTheCapIsComparedWithWhatTheCustomerPaysNotTheProvidersCost(t *testing.T) {
	g := &fakeTeacher{cost: 0.02}
	j := job(g)
	j.MarkupPct, j.CapUSD = 100, 0.05 // billed 0.04 per call: one fits, a second could reach 0.08
	_, rep := j.Rewrite(context.Background(), []Item{weakItem(1), weakItem(2), weakItem(3)})
	if g.calls != 1 || rep.Rewritten != 1 || rep.SkippedBudget != 2 || rep.StoppedBecause != "budget" {
		t.Fatalf("calls %d %+v", g.calls, rep)
	}
}

func TestEvenWithSeveralCallsAtOnceTheCapHolds(t *testing.T) {
	g := &fakeTeacher{cost: 0.01}
	j := job(g)
	j.Workers, j.CapUSD = 4, 0.1 // billed 0.0105 per call: at most 9 fit
	var in []Item
	for i := 0; i < 60; i++ {
		in = append(in, weakItem(i))
	}
	out, rep := j.Rewrite(context.Background(), in)
	if rep.CostUSD > j.CapUSD+1e-9 {
		t.Fatalf("spent %v over the cap %v with %d calls", rep.CostUSD, j.CapUSD, g.calls)
	}
	if rep.Rewritten != len(out) || rep.Rewritten+rep.SkippedBudget != 60 || rep.StoppedBecause != "budget" || rep.Rewritten < 5 {
		t.Fatalf("%+v out %d", rep, len(out))
	}
}

func TestATeacherThatFailsOrAnswersNothingLeavesTheExampleOut(t *testing.T) {
	g := &fakeTeacher{cost: 0.02, failOn: map[string]string{"question 2": "500: boom"}, emptyOn: map[string]bool{"question 3": true}}
	out, rep := job(g).Rewrite(context.Background(), []Item{weakItem(1), weakItem(2), weakItem(3), weakItem(4)})
	if rep.Rewritten != 2 || rep.Failed != 2 || rep.SkippedBudget != 0 || rep.StoppedBecause != "" || len(out) != 2 {
		t.Fatalf("%+v out %d", rep, len(out))
	}
	if out[0].Sample.RequestID != "req_w1" || out[1].Sample.RequestID != "req_w4" {
		t.Fatalf("the others are kept in order: %s %s", out[0].Sample.RequestID, out[1].Sample.RequestID)
	}
}

func TestNoCreditStopsTheJobAtOnce(t *testing.T) {
	g := &fakeTeacher{cost: 0.02, fatalAt: 2}
	out, rep := job(g).Rewrite(context.Background(), []Item{weakItem(1), weakItem(2), weakItem(3), weakItem(4)})
	if g.calls != 2 || rep.Rewritten != 1 || rep.StoppedBecause != "credit" || rep.SkippedBudget != 2 || rep.Failed != 1 || len(out) != 1 {
		t.Fatalf("calls %d out %d %+v", g.calls, len(out), rep)
	}
}

func TestNothingWeakMeansNoCalls(t *testing.T) {
	g := &fakeTeacher{cost: 0.02}
	in := []Item{goodItem(1), goodItem(2)}
	out, rep := job(g).Rewrite(context.Background(), in)
	if g.calls != 0 || len(out) != 2 || rep.Weak != 0 || rep.CostUSD != 0 {
		t.Fatalf("calls %d %+v", g.calls, rep)
	}
}

func TestACancelledBuildMakesNoMoreCalls(t *testing.T) {
	g := &fakeTeacher{cost: 0.02}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	j := job(g)
	j.Workers = 2
	_, rep := j.Rewrite(ctx, []Item{weakItem(1), weakItem(2), weakItem(3)})
	if g.calls > 1 || rep.Rewritten > 1 {
		t.Fatalf("at most the first call: %d %+v", g.calls, rep)
	}
}

// ---- which answers are weak

func rlCand(id string, rating string, score *float64, answer string) Candidate {
	return Candidate{Rating: rating, Score: score, Sample: Sample{RequestID: id, Answer: answer, Messages: []Message{{Role: "user", Content: "question " + id}}}}
}
func rlFloat(f float64) *float64 { return &f }

func TestSelectKeepsWeakAnswersMarkedWhenRewritingIsOn(t *testing.T) {
	in := []Candidate{rlCand("req_a", "down", nil, "bad one"), rlCand("req_b", "", rlFloat(0.3), "low score"), rlCand("req_c", "", rlFloat(0.9), "good"), rlCand("req_d", "up", nil, "liked"), rlCand("req_e", "", nil, "unscored")}
	o := Opts{MaxItems: 100, DropThumbsDown: true, MinScore: rlFloat(0.6), Relabel: true}
	items, rep := Select(in, o)
	weak := map[string]bool{}
	for _, it := range items {
		if it.Weak {
			weak[it.Sample.RequestID] = true
		}
	}
	if len(items) != 5 || len(weak) != 2 || !weak["req_a"] || !weak["req_b"] {
		t.Fatalf("a thumbs-down and a low score are weak, nothing else: %v of %d", weak, len(items))
	}
	if rep.Removed[RemThumbsDown] != 0 || rep.Removed[RemLowScore] != 0 {
		t.Fatalf("they are not removed yet: %v", rep.Removed)
	}
	// without rewriting the same input drops them, exactly as before
	items2, rep2 := Build(in, Opts{MaxItems: 100, DropThumbsDown: true, MinScore: rlFloat(0.6)})
	if len(items2) != 3 || rep2.Removed[RemThumbsDown] != 1 || rep2.Removed[RemLowScore] != 1 {
		t.Fatalf("%d %v", len(items2), rep2.Removed)
	}
	for _, it := range items2 {
		if it.Weak {
			t.Fatal("nothing is weak when rewriting is off")
		}
	}
}

func TestOnlyThumbsUpAndRequireScoreStillRemove(t *testing.T) {
	in := []Candidate{rlCand("req_a", "down", nil, "bad"), rlCand("req_b", "", nil, "unscored"), rlCand("req_c", "up", nil, "liked")}
	items, rep := Select(in, Opts{MaxItems: 100, OnlyThumbsUp: true, Relabel: true})
	if len(items) != 1 || rep.Removed[RemNotThumbsUp] != 2 {
		t.Fatalf("%d %v", len(items), rep.Removed)
	}
	items, rep = Select(in, Opts{MaxItems: 100, RequireScore: true, Relabel: true})
	if len(items) != 0 || rep.Removed[RemNoScore] != 3 {
		t.Fatalf("%d %v", len(items), rep.Removed)
	}
}

func TestADuplicateWeakAnswerIsNotPaidForTwice(t *testing.T) {
	a := rlCand("req_a", "down", nil, "same bad answer")
	b := rlCand("req_b", "down", nil, "same bad answer")
	b.Sample.Messages = a.Sample.Messages
	items, rep := Select([]Candidate{a, b}, Opts{MaxItems: 100, DropThumbsDown: true, Dedupe: true, Relabel: true})
	if len(items) != 1 || rep.Removed[RemDuplicate] != 1 {
		t.Fatalf("%d %v", len(items), rep.Removed)
	}
}

// ---- the request that asks for it

func TestParseRelabel(t *testing.T) {
	p, err := ParseParams([]byte(`{"relabel": {"model": "gpt-5", "max_cost_usd": 5, "estimate_usd": 1.25}}`))
	if err != nil || p.Relabel == nil || p.Relabel.Model != "gpt-5" || p.Relabel.MaxCostUSD != 5 || p.Relabel.EstimateUSD != 1.25 || !p.Opts().Relabel {
		t.Fatalf("%+v %v", p, err)
	}
	if p, _ := ParseParams([]byte(`{}`)); p.Relabel != nil || p.Opts().Relabel {
		t.Fatal("no rewriting unless asked")
	}
	for _, bad := range []string{`{"relabel": {"model": "gpt-5"}}`, `{"relabel": {"model": "gpt-5", "max_cost_usd": 5}}`, `{"relabel": {"max_cost_usd": 5, "estimate_usd": 1}}`,
		`{"relabel": {"model": "gpt-5", "max_cost_usd": 0, "estimate_usd": 1}}`, `{"relabel": {"model": "gpt-5", "max_cost_usd": -1, "estimate_usd": 1}}`,
		`{"relabel": {"model": "gpt-5", "max_cost_usd": 1001, "estimate_usd": 1}}`, `{"relabel": {"model": "gpt-5", "max_cost_usd": 5, "estimate_usd": -1}}`,
		`{"relabel": {"model": "x' OR 1=1", "max_cost_usd": 5, "estimate_usd": 1}}`, `{"relabel": {"model": "gpt-5", "max_cost_usd": 5, "estimate_usd": 1, "extra": 1}}`,
		`{"relabel": {"model": "", "max_cost_usd": 5, "estimate_usd": 1}}`} {
		if _, err := ParseParams([]byte(bad)); err == nil {
			t.Errorf("%s must be refused", bad)
		}
	}
}

// ---- a whole build through the worker

type fakeKeys struct {
	secret string
	err    error
	asked  []string
}

func (k *fakeKeys) Secret(_ context.Context, orgID, projectID string) (string, error) {
	k.asked = append(k.asked, orgID+"/"+projectID)
	return k.secret, k.err
}

const rlRatings = `[{"request_id":"req_` + "0000000000000000000000" + `ac","rating":-1}]` // sample 2 has a thumbs-down

func rlRows() []string {
	return []string{chRow(0, "question about invoices", "good answer", "billing", 0.9), chRow(1, "question about shipping", "weak score answer", "billing", 0.2), chRow(2, "question about refunds", "disliked answer", "", nil)}
}

func rlBuilder(t *testing.T, f *fakeSupa, g *fakeTeacher, keys *fakeKeys) *Builder {
	b := newBuilder(t, f, rlRows(), new(string))
	if g != nil {
		b.Gateway = g
	}
	if keys != nil {
		b.Keys = keys
	}
	b.RelabelWorkers = 1
	return b
}

const rlParams = `{"max_items":100,"min_score":0.6,"relabel":{"model":"teacher-big","max_cost_usd":5,"estimate_usd":0.1}}`

func rlRun(b *Builder, params string, report string) {
	row := BuildRow{ID: "b1", OrgID: buildOrg, ProjectID: buildProj, Name: "support", Params: json.RawMessage(params)}
	if report != "" {
		row.Report = json.RawMessage(report)
	}
	b.Run(context.Background(), row)
}

func TestARewriteBuildWritesTheTeachersAnswerAndKeepsTheOriginal(t *testing.T) {
	f := &fakeSupa{ratings: rlRatings, orgBilling: `[{"markup_pct": 10}]`}
	g, keys := &fakeTeacher{cost: 0.02}, &fakeKeys{secret: "sk-project"}
	rlRun(rlBuilder(t, f, g, keys), rlParams, "")
	if f.buildPatch["status"] != "done" {
		t.Fatalf("%v", f.buildPatch)
	}
	if len(f.items) != 3 || g.calls != 2 || !f.startedSeen || len(keys.asked) != 1 || keys.asked[0] != buildOrg+"/"+buildProj {
		t.Fatalf("items %d calls %d started %v keys %v", len(f.items), g.calls, f.startedSeen, keys.asked)
	}
	byQ := map[string]map[string]any{}
	for _, it := range f.items {
		q := it["input_messages"].([]any)[1].(map[string]any)["content"].(string)
		byQ[q] = it
	}
	good, weak, liked := byQ["question about invoices"], byQ["question about shipping"], byQ["question about refunds"]
	if good["expected_answer"] != "good answer" || good["relabelled_by"] != nil || good["original_answer"] != "good answer" {
		t.Fatalf("a good answer is untouched: %v", good)
	}
	if weak["original_answer"] != "weak score answer" || weak["expected_answer"] != "teacher: question about shipping" || weak["relabelled_by"] != "teacher-big" {
		t.Fatalf("a low score is rewritten, the original is kept: %v", weak)
	}
	if liked["original_answer"] != "disliked answer" || liked["expected_answer"] != "teacher: question about refunds" || liked["relabelled_by"] != "teacher-big" {
		t.Fatalf("a thumbs-down is rewritten: %v", liked)
	}
	rep := f.datasets["ds-1"]["report"].(map[string]any)
	rl := rep["relabel"].(map[string]any)
	if rl["model"] != "teacher-big" || rl["rewritten"] != float64(2) || rl["weak"] != float64(2) || rl["cap_usd"] != float64(5) || rl["estimate_usd"] != float64(0.1) || rep["kept"] != float64(3) {
		t.Fatalf("report %v", rep)
	}
	if got := rl["cost_usd"].(float64); got < 0.0439 || got > 0.0441 { // 2 calls x 0.02 x 1.10 (the org's own markup)
		t.Fatalf("the cost uses the org's markup: %v", got)
	}
	warns, _ := json.Marshal(rep["warnings"])
	if !strings.Contains(string(warns), "2 weak answers were rewritten with teacher-big") {
		t.Fatalf("the report says what happened: %s", warns)
	}
}

func TestTheDefaultMarkupIsUsedWhenTheOrgHasNone(t *testing.T) {
	f := &fakeSupa{ratings: rlRatings}
	g := &fakeTeacher{cost: 0.02}
	rlRun(rlBuilder(t, f, g, &fakeKeys{secret: "k"}), rlParams, "")
	rl := f.datasets["ds-1"]["report"].(map[string]any)["relabel"].(map[string]any)
	if got := rl["cost_usd"].(float64); got < 0.0419 || got > 0.0421 { // 2 x 0.02 x 1.05
		t.Fatalf("%v", got)
	}
}

func TestACapThatIsTooSmallLeavesTheRestOutAndSaysSo(t *testing.T) {
	f := &fakeSupa{ratings: rlRatings}
	g := &fakeTeacher{cost: 0.02}
	rlRun(rlBuilder(t, f, g, &fakeKeys{secret: "k"}), `{"max_items":100,"min_score":0.6,"relabel":{"model":"teacher-big","max_cost_usd":0.03,"estimate_usd":0.1}}`, "")
	if f.buildPatch["status"] != "done" || g.calls != 1 || len(f.items) != 2 { // the good one + one rewritten
		t.Fatalf("calls %d items %d %v", g.calls, len(f.items), f.buildPatch)
	}
	rep := f.datasets["ds-1"]["report"].(map[string]any)
	rl := rep["relabel"].(map[string]any)
	if rl["stopped_because"] != "budget" || rl["skipped_budget"] != float64(1) || rl["rewritten"] != float64(1) || rep["removed"].(map[string]any)["relabel_budget"] != float64(1) {
		t.Fatalf("%v", rep)
	}
	warns, _ := json.Marshal(rep["warnings"])
	if !strings.Contains(string(warns), "budget cap was reached") {
		t.Fatalf("%s", warns)
	}
	if rep["read"] != float64(3) || rep["kept"] != float64(2) {
		t.Fatalf("read = kept + removed must still hold: %v", rep)
	}
}

func TestWithoutAGatewayARewriteBuildFailsInPlainWordsAndLeavesNothing(t *testing.T) {
	f := &fakeSupa{ratings: rlRatings}
	rlRun(rlBuilder(t, f, nil, nil), rlParams, "")
	if f.buildPatch["status"] != "failed" || !strings.Contains(f.buildPatch["error"].(string), "not set up") || len(f.datasets) != 0 || len(f.items) != 0 {
		t.Fatalf("%v", f.buildPatch)
	}
}

func TestABuildThatWasRewritingWhenItsWorkerDiedIsNotRunAgain(t *testing.T) {
	f := &fakeSupa{ratings: rlRatings}
	g := &fakeTeacher{cost: 0.02}
	rlRun(rlBuilder(t, f, g, &fakeKeys{secret: "k"}), rlParams, `{"relabel_started_at":"2026-11-26T11:00:00Z"}`)
	if f.buildPatch["status"] != "failed" || !strings.Contains(f.buildPatch["error"].(string), "stopped while it was rewriting") || g.calls != 0 || len(f.datasets) != 0 {
		t.Fatalf("a takeover must not spend the customer's credit a second time: calls %d %v", g.calls, f.buildPatch)
	}
}

func TestRewritingOnWithNothingWeakCostsNothingAndSaysSo(t *testing.T) {
	f := &fakeSupa{} // no thumbs, and no minimum score: nothing is weak
	g := &fakeTeacher{cost: 0.02}
	rlRun(rlBuilder(t, f, g, &fakeKeys{secret: "k"}), `{"max_items":100,"drop_thumbs_down":false,"relabel":{"model":"teacher-big","max_cost_usd":5,"estimate_usd":0}}`, "")
	rep := f.datasets["ds-1"]["report"].(map[string]any)
	warns, _ := json.Marshal(rep["warnings"])
	if f.buildPatch["status"] != "done" || g.calls != 0 || f.startedSeen || !strings.Contains(string(warns), "no answer was weak") || rep["relabel"] == nil {
		t.Fatalf("calls %d started %v %s", g.calls, f.startedSeen, warns)
	}
}

func TestAPlainBuildNeverTouchesTheGateway(t *testing.T) {
	f := &fakeSupa{ratings: rlRatings}
	g := &fakeTeacher{cost: 0.02}
	rlRun(rlBuilder(t, f, g, &fakeKeys{secret: "k"}), `{"max_items":100,"min_score":0.6}`, "")
	rep := f.datasets["ds-1"]["report"].(map[string]any)
	if g.calls != 0 || len(f.items) != 1 || rep["relabel"] != nil || rep["removed"].(map[string]any)["thumbs_down"] != float64(1) {
		t.Fatalf("calls %d items %d %v", g.calls, len(f.items), rep)
	}
}
