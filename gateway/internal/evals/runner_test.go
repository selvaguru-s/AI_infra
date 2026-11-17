package evals

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeStore struct {
	mu       sync.Mutex
	run      Run
	items    []Item
	existing []Existing
	saved    []Result
	state    RunState
	cancelAt int // cancel is requested once this many State calls have happened (0 = never)
	stateN   int
	progress []int
	finished struct {
		status, err string
		done        int
		totals      Totals
	}
	claimed bool
}

func (f *fakeStore) Claim(context.Context) (*Run, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.claimed {
		return nil, nil
	}
	f.claimed = true
	r := f.run
	return &r, nil
}
func (f *fakeStore) Items(context.Context, Run) ([]Item, error)         { return f.items, nil }
func (f *fakeStore) Existing(context.Context, string) ([]Existing, error) { return f.existing, nil }
func (f *fakeStore) State(context.Context, string) (RunState, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.stateN++
	st := f.state
	if st.Status == "" {
		st.Status = "running"
	}
	if f.cancelAt > 0 && f.stateN > f.cancelAt {
		st.CancelRequested = true
	}
	return st, nil
}
func (f *fakeStore) Save(_ context.Context, r Result) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.saved = append(f.saved, r)
	return nil
}
func (f *fakeStore) Progress(_ context.Context, _ string, done int, _ Totals) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.progress = append(f.progress, done)
	return nil
}
func (f *fakeStore) Finish(_ context.Context, _ string, status, errMsg string, done int, t Totals) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.finished.status, f.finished.err, f.finished.done, f.finished.totals = status, errMsg, done, t
	return nil
}

type fakeGateway struct {
	mu       sync.Mutex
	calls    []string // "item-content|model"
	fn       func(model string, messages string, n int) Reply
	inflight int32
	maxIn    int32
	hold     time.Duration
	secrets  []string
	runIDs   []string
}

func (g *fakeGateway) Chat(_ context.Context, secret, runID, model string, messages json.RawMessage, maxTokens int) Reply {
	cur := atomic.AddInt32(&g.inflight, 1)
	for {
		m := atomic.LoadInt32(&g.maxIn)
		if cur <= m || atomic.CompareAndSwapInt32(&g.maxIn, m, cur) {
			break
		}
	}
	time.Sleep(g.hold)
	atomic.AddInt32(&g.inflight, -1)
	g.mu.Lock()
	g.calls = append(g.calls, string(messages)+"|"+model)
	g.secrets = append(g.secrets, secret)
	g.runIDs = append(g.runIDs, runID)
	n := len(g.calls)
	g.mu.Unlock()
	if g.fn != nil {
		return g.fn(model, string(messages), n)
	}
	return Reply{Status: 200, Answer: "answer from " + model, PromptTokens: 10, CompletionTokens: 5, CostUSD: 0.001, LatencyMS: 12, RequestID: "req_" + model}
}

type fakeKeys struct{ err error }

func (k fakeKeys) Secret(context.Context, string, string) (string, error) { return "gw_test_secret", k.err }

func items(n int) []Item {
	out := make([]Item, n)
	for i := range out {
		out[i] = Item{ID: fmt.Sprintf("item-%d", i), InputMessages: json.RawMessage(fmt.Sprintf(`[{"role":"user","content":"q%d"}]`, i))}
	}
	return out
}

func setup(nItems int, cands ...string) (*fakeStore, *fakeGateway, *Runner) {
	st := &fakeStore{run: Run{ID: "run-1", OrgID: "org-1", ProjectID: "proj-1", Candidates: cands, Status: "running"}, items: items(nItems)}
	gw := &fakeGateway{}
	return st, gw, &Runner{Store: st, Gateway: gw, Keys: fakeKeys{}, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
}

func TestEveryItemGoesToEveryCandidateThroughTheEvalKey(t *testing.T) {
	st, gw, r := setup(3, "gpt-5-mini", "claude-haiku-5-5")
	if err := r.Process(context.Background(), st.run); err != nil {
		t.Fatal(err)
	}
	if len(st.saved) != 6 || len(gw.calls) != 6 {
		t.Fatalf("results %d calls %d", len(st.saved), len(gw.calls))
	}
	for _, s := range gw.secrets {
		if s != "gw_test_secret" {
			t.Fatal("calls must use the eval key")
		}
	}
	if gw.runIDs[0] != "run-1" {
		t.Fatal("calls are tagged with the run id")
	}
	if st.finished.status != "done" || st.finished.done != 6 {
		t.Fatalf("finish: %+v", st.finished)
	}
	if st.finished.totals.CostUSD < 0.0059 || st.finished.totals.CostUSD > 0.0061 || st.finished.totals.PromptTokens != 60 || st.finished.totals.CompletionTokens != 30 {
		t.Fatalf("totals %+v", st.finished.totals)
	}
	if len(st.progress) != 3 || st.progress[2] != 6 {
		t.Fatalf("progress is reported after every item: %v", st.progress)
	}
	s := st.saved[0]
	if s.OrgID != "org-1" || s.RunID != "run-1" || s.Answer == nil || *s.Answer == "" || s.RequestID == nil || s.CostUSD != 0.001 {
		t.Fatalf("result row: %+v", s)
	}
}

func TestCandidatesAnswerInParallel(t *testing.T) {
	st, gw, r := setup(2, "a", "b", "c")
	gw.hold = 40 * time.Millisecond
	if err := r.Process(context.Background(), st.run); err != nil {
		t.Fatal(err)
	}
	if gw.maxIn != 3 {
		t.Fatalf("the 3 candidates of an item must run together: max in flight %d", gw.maxIn)
	}
}

func TestResumeDoesNotRepeatWorkAndCountsWhatIsStored(t *testing.T) {
	st, gw, r := setup(3, "m1", "m2")
	st.existing = []Existing{{ItemID: "item-0", Model: "m1", CostUSD: 0.002, PromptTokens: 10, CompletionTokens: 4}, {ItemID: "item-0", Model: "m2", CostUSD: 0.003, Error: strp("boom")}}
	if err := r.Process(context.Background(), st.run); err != nil {
		t.Fatal(err)
	}
	if len(gw.calls) != 4 {
		t.Fatalf("item-0 was done already: %d calls", len(gw.calls))
	}
	for _, c := range gw.calls {
		if strings.Contains(c, "q0") {
			t.Fatal("redid a finished item")
		}
	}
	if st.finished.done != 6 || st.finished.totals.Errors != 1 || st.finished.totals.CostUSD < 0.00899 || st.finished.totals.CostUSD > 0.00901 {
		t.Fatalf("totals must include the earlier pass: %+v", st.finished)
	}
}

func TestCancelStopsBetweenItemsAndKeepsResults(t *testing.T) {
	st, gw, r := setup(5, "m1", "m2")
	st.cancelAt = 2 // the user cancels while item 2 is next
	if err := r.Process(context.Background(), st.run); err != nil {
		t.Fatal(err)
	}
	if st.finished.status != "cancelled" || len(st.saved) != 4 || len(gw.calls) != 4 || st.finished.done != 4 {
		t.Fatalf("status %s saved %d calls %d done %d", st.finished.status, len(st.saved), len(gw.calls), st.finished.done)
	}
}

func TestCostCapStopsTheRunAndKeepsResults(t *testing.T) {
	st, gw, r := setup(10, "m1", "m2")
	cap := 0.0035 // each item costs 0.002
	st.run.MaxCostUSD = &cap
	if err := r.Process(context.Background(), st.run); err != nil {
		t.Fatal(err)
	}
	if st.finished.status != "failed" || !strings.Contains(st.finished.err, "cost cap") {
		t.Fatalf("finish: %+v", st.finished)
	}
	if len(st.saved) != 4 || len(gw.calls) != 4 { // items 0 and 1 (0.004 >= cap), then stop
		t.Fatalf("saved %d calls %d", len(st.saved), len(gw.calls))
	}
}

func TestAFailedCandidateIsRecordedAndTheRunGoesOn(t *testing.T) {
	st, gw, r := setup(2, "good", "bad")
	gw.fn = func(model, _ string, _ int) Reply {
		if model == "bad" {
			return Reply{Status: 400, Err: "400: unsupported feature"}
		}
		return Reply{Status: 200, Answer: "ok", CostUSD: 0.001}
	}
	if err := r.Process(context.Background(), st.run); err != nil {
		t.Fatal(err)
	}
	var bad int
	for _, s := range st.saved {
		if s.Model == "bad" {
			bad++
			if s.Error == nil || s.Answer != nil || s.Score != nil {
				t.Fatalf("a failed call has an error and no answer: %+v", s)
			}
		}
	}
	if bad != 2 || st.finished.status != "done" || st.finished.totals.Errors != 2 {
		t.Fatalf("bad %d finish %+v", bad, st.finished)
	}
}

func TestAFatalGatewayErrorStopsTheRun(t *testing.T) {
	st, gw, r := setup(5, "m1")
	gw.fn = func(string, string, int) Reply { return Reply{Status: 402, Err: "402: insufficient credit", Fatal: true} }
	if err := r.Process(context.Background(), st.run); err != nil {
		t.Fatal(err)
	}
	if st.finished.status != "failed" || !strings.Contains(st.finished.err, "insufficient credit") || len(gw.calls) != 1 || len(st.saved) != 0 {
		t.Fatalf("finish %+v calls %d saved %d", st.finished, len(gw.calls), len(st.saved))
	}
}

func TestKeyProblemFailsTheRunWithAReason(t *testing.T) {
	st, _, r := setup(1, "m")
	r.Keys = fakeKeys{err: fmt.Errorf("supabase down")}
	if err := r.Process(context.Background(), st.run); err != nil {
		t.Fatal(err)
	}
	if st.finished.status != "failed" || !strings.Contains(st.finished.err, "evaluation key") {
		t.Fatalf("%+v", st.finished)
	}
}

type fakeJudge struct{ calls int32 }

func (j *fakeJudge) Judge(_ context.Context, in JudgeInput) JudgeOutput {
	atomic.AddInt32(&j.calls, 1)
	if in.Model == "flaky" {
		return JudgeOutput{CostUSD: 0.0002, Err: "judge reply was not JSON"}
	}
	s := 0.8
	return JudgeOutput{Score: &s, Reason: "fine", Verdict: "tie", CostUSD: 0.0001}
}

func TestJudgeFillsScoresAndItsCostAndErrorsAreRecorded(t *testing.T) {
	st, _, r := setup(2, "good", "flaky")
	j := &fakeJudge{}
	r.Judge = j
	if err := r.Process(context.Background(), st.run); err != nil {
		t.Fatal(err)
	}
	if j.calls != 4 {
		t.Fatalf("judge calls %d", j.calls)
	}
	for _, s := range st.saved {
		if s.Model == "good" && (s.Score == nil || *s.Score != 0.8 || s.Verdict == nil || *s.Verdict != "tie" || s.JudgeCostUSD != 0.0001) {
			t.Fatalf("good: %+v", s)
		}
		if s.Model == "flaky" && (s.Score != nil || s.JudgeError == nil || s.Answer == nil) {
			t.Fatalf("flaky keeps its answer and records the judge error: %+v", s)
		}
	}
	if st.finished.totals.JudgeErrors != 2 || st.finished.totals.JudgeCostUSD < 0.0005 {
		t.Fatalf("%+v", st.finished.totals)
	}
}

func TestFailedCandidatesAreNotJudged(t *testing.T) {
	st, gw, r := setup(1, "m")
	gw.fn = func(string, string, int) Reply { return Reply{Status: 500, Err: "500: boom"} }
	j := &fakeJudge{}
	r.Judge = j
	_ = r.Process(context.Background(), st.run)
	if j.calls != 0 {
		t.Fatal("no answer, nothing to judge")
	}
}

func TestStopsWhenTheRunIsNoLongerRunning(t *testing.T) {
	st, gw, r := setup(3, "m")
	st.state = RunState{Status: "cancelled"} // another process finished it
	if err := r.Process(context.Background(), st.run); err != nil {
		t.Fatal(err)
	}
	if len(gw.calls) != 0 || st.finished.status != "" {
		t.Fatal("must leave a run that is not running alone")
	}
}

func TestDrainClaimsUntilNothingIsLeft(t *testing.T) {
	st, _, r := setup(1, "m")
	n, err := r.Drain(context.Background())
	if err != nil || n != 1 || st.finished.status != "done" {
		t.Fatalf("n=%d err=%v %+v", n, err, st.finished)
	}
}

// ---- the real clients against fake HTTP servers

func TestHTTPGatewayParsesAnswersCostAndErrors(t *testing.T) {
	var calls int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := atomic.AddInt32(&calls, 1)
		if r.Header.Get("Authorization") != "Bearer sek" || r.Header.Get("Cache-Control") != "no-store" || r.Header.Get("x-gateway-tags") != "eval_run=run-9" {
			t.Errorf("headers: %v", r.Header)
		}
		b, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(b, &body)
		if body["model"] == nil || body["max_tokens"].(float64) != 77 {
			t.Errorf("body %s", b)
		}
		switch string(body["model"].(string)) {
		case "tools":
			w.Header().Set("x-request-id", "req_t")
			w.Write([]byte(`{"choices":[{"message":{"content":null,"tool_calls":[{"function":{"name":"lookup","arguments":"{\"id\":1}"}}]}}],"usage":{"prompt_tokens":7,"completion_tokens":3}}`))
		case "flaky":
			if n < 3 {
				w.WriteHeader(503)
				w.Write([]byte(`{"error":{"message":"busy"}}`))
				return
			}
			w.Write([]byte(`{"choices":[{"message":{"content":"finally"}}],"usage":{}}`))
		case "nocredit":
			w.WriteHeader(402)
			w.Write([]byte(`{"error":{"message":"No credit left"}}`))
		case "bad":
			w.WriteHeader(400)
			w.Write([]byte(`{"error":{"message":"unsupported"}}`))
		default:
			w.Header().Set("x-request-id", "req_abc")
			w.Header().Set("x-gateway-cost-usd", "0.00012345")
			w.Write([]byte(`{"choices":[{"message":{"content":"hello"}}],"usage":{"prompt_tokens":11,"completion_tokens":2}}`))
		}
	}))
	defer srv.Close()
	g := &HTTPGateway{BaseURL: srv.URL, Backoff: time.Millisecond}
	msgs := json.RawMessage(`[{"role":"user","content":"hi"}]`)
	r := g.Chat(context.Background(), "sek", "run-9", "plain", msgs, 77)
	if r.Err != "" || r.Answer != "hello" || r.PromptTokens != 11 || r.CompletionTokens != 2 || r.CostUSD != 0.00012345 || r.RequestID != "req_abc" || r.LatencyMS < 0 {
		t.Fatalf("%+v", r)
	}
	if r := g.Chat(context.Background(), "sek", "run-9", "tools", msgs, 77); r.Answer != `[tool call] lookup({"id":1})` {
		t.Fatalf("tool calls are described, not executed: %+v", r)
	}
	atomic.StoreInt32(&calls, 0)
	if r := g.Chat(context.Background(), "sek", "run-9", "flaky", msgs, 77); r.Err != "" || r.Answer != "finally" || calls != 3 {
		t.Fatalf("transient failures are retried: %+v calls %d", r, calls)
	}
	if r := g.Chat(context.Background(), "sek", "run-9", "nocredit", msgs, 77); !r.Fatal || !strings.Contains(r.Err, "No credit left") {
		t.Fatalf("402 is fatal: %+v", r)
	}
	atomic.StoreInt32(&calls, 0)
	if r := g.Chat(context.Background(), "sek", "run-9", "bad", msgs, 77); r.Fatal || r.Err == "" || calls != 1 {
		t.Fatalf("400 is the item's problem and is not retried: %+v calls %d", r, calls)
	}
}

func TestPostgRESTStore(t *testing.T) {
	var saves, pages int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("apikey") != "svc" {
			t.Error("service key missing")
		}
		p := r.URL.Path
		switch {
		case strings.HasSuffix(p, "/rpc/eval_claim_run"):
			b, _ := io.ReadAll(r.Body)
			if !strings.Contains(string(b), `"p_stale_seconds":5`) || !strings.Contains(string(b), `"p_per_org":2`) {
				t.Errorf("claim args %s", b)
			}
			w.Write([]byte(`[{"id":"run-1","org_id":"o","project_id":"p","dataset_id":"d","candidates":["a","b"],"max_cost_usd":1.5,"status":"running"}]`))
		case strings.HasSuffix(p, "/dataset_items"):
			atomic.AddInt32(&pages, 1)
			if !strings.Contains(r.URL.RawQuery, "included=eq.true") || !strings.Contains(r.URL.RawQuery, "dataset_id=eq.d") {
				t.Errorf("items query %s", r.URL.RawQuery)
			}
			w.Write([]byte(`[{"id":"i1","input_messages":[{"role":"user","content":"q"}],"original_answer":null,"expected_answer":"x"}]`))
		case strings.HasSuffix(p, "/eval_results") && r.Method == "POST":
			atomic.AddInt32(&saves, 1)
			if !strings.Contains(r.URL.RawQuery, "on_conflict=run_id,item_id,model") || !strings.Contains(r.Header.Get("Prefer"), "ignore-duplicates") {
				t.Errorf("save must be idempotent: %s %s", r.URL.RawQuery, r.Header.Get("Prefer"))
			}
			w.WriteHeader(201)
		case strings.HasSuffix(p, "/eval_results"):
			w.Write([]byte(`[{"item_id":"i1","model":"a","cost_usd":0.5,"judge_cost_usd":0.1,"prompt_tokens":3,"completion_tokens":4,"error":null,"judge_error":"bad"}]`))
		case strings.HasSuffix(p, "/eval_runs") && r.Method == "GET":
			w.Write([]byte(`[{"status":"running","cancel_requested":true}]`))
		case strings.HasSuffix(p, "/eval_runs") && r.Method == "PATCH":
			b, _ := io.ReadAll(r.Body)
			if strings.Contains(string(b), `"status":"done"`) && !strings.Contains(r.URL.RawQuery, "status=eq.running") {
				t.Errorf("finish only a run that is still running: %s", r.URL.RawQuery)
			}
			w.WriteHeader(204)
		default:
			t.Errorf("unexpected %s %s", r.Method, p)
		}
	}))
	defer srv.Close()
	s := &PostgREST{URL: srv.URL, ServiceKey: "svc", Worker: "w1", StaleSeconds: 5}
	ctx := context.Background()
	run, err := s.Claim(ctx)
	if err != nil || run == nil || run.ID != "run-1" || len(run.Candidates) != 2 || run.MaxCostUSD == nil || *run.MaxCostUSD != 1.5 {
		t.Fatalf("%+v %v", run, err)
	}
	it, err := s.Items(ctx, *run)
	if err != nil || len(it) != 1 || it[0].ExpectedAnswer == nil || it[0].OriginalAnswer != nil {
		t.Fatalf("%+v %v", it, err)
	}
	ex, _ := s.Existing(ctx, "run-1")
	if len(ex) != 1 || ex[0].CostUSD != 0.5 || ex[0].JudgeError == nil || ex[0].Error != nil {
		t.Fatalf("%+v", ex)
	}
	if st, _ := s.State(ctx, "run-1"); !st.CancelRequested {
		t.Fatal("state")
	}
	if err := s.Save(ctx, Result{RunID: "run-1", ItemID: "i1", Model: "a"}); err != nil || saves != 1 {
		t.Fatal(err, saves)
	}
	if err := s.Progress(ctx, "run-1", 3, Totals{}); err != nil {
		t.Fatal(err)
	}
	if err := s.Finish(ctx, "run-1", "done", "", 3, Totals{}); err != nil {
		t.Fatal(err)
	}
}

func TestPostgRESTClaimWithNothingToDo(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(`[]`)) }))
	defer srv.Close()
	run, err := (&PostgREST{URL: srv.URL, ServiceKey: "svc"}).Claim(context.Background())
	if run != nil || err != nil {
		t.Fatal(run, err)
	}
}

func TestPostgRESTRetriesTransientFailuresButNotClientErrors(t *testing.T) {
	var n int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c := atomic.AddInt32(&n, 1)
		switch {
		case strings.Contains(r.URL.RawQuery, "bad=1"):
			w.WriteHeader(400)
			w.Write([]byte(`{"message":"nope"}`))
		case c < 3:
			w.WriteHeader(503)
		default:
			w.Write([]byte(`[{"status":"running","cancel_requested":false}]`))
		}
	}))
	defer srv.Close()
	s := &PostgREST{URL: srv.URL, ServiceKey: "svc"}
	st, err := s.State(context.Background(), "run-1")
	if err != nil || st.Status != "running" || n != 3 {
		t.Fatalf("two 503s then success: %+v %v calls %d", st, err, n)
	}
	atomic.StoreInt32(&n, 0)
	if err := s.do(context.Background(), http.MethodGet, "eval_runs?bad=1", nil, "", nil); err == nil || n != 1 {
		t.Fatalf("a 400 is not retried: %v calls %d", err, n)
	}
}
