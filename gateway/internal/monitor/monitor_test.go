package monitor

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

	"github.com/selva/ai-gateway/gateway/internal/evals"
)

var t0 = time.Date(2026, 11, 17, 12, 0, 0, 0, time.UTC)

func ptr[T any](v T) *T { return &v }

// ---- fakes

type fakeStore struct {
	mu      sync.Mutex
	m       *Monitor
	bodies  bool
	finish  *Outcome
	finishN int
	released int
	again    bool // Claim keeps returning the same monitor (always due)
}

func (f *fakeStore) Claim(context.Context) (*Monitor, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	m := f.m
	if !f.again {
		f.m = nil
	}
	return m, nil
}
func (f *fakeStore) Release(context.Context, string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.released++
	return nil
}
func (f *fakeStore) BodiesStored(context.Context, string) (bool, error) { return f.bodies, nil }
func (f *fakeStore) Finish(_ context.Context, _ string, o Outcome) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.finish, f.finishN = &o, f.finishN+1
	return nil
}

type fakeScores struct {
	mu        sync.Mutex
	cands     []Candidate
	spent     float64
	saved     []Score
	gotFrom   time.Time
	gotTo     time.Time
	gotLimit  int
	gotDay    time.Time
	candCalls int
}

func (f *fakeScores) Candidates(_ context.Context, _ Monitor, from, to time.Time, limit int) ([]Candidate, error) {
	f.candCalls++
	f.gotFrom, f.gotTo, f.gotLimit = from, to, limit
	return f.cands, nil
}
func (f *fakeScores) SpentToday(_ context.Context, _ Monitor, day time.Time) (float64, error) {
	f.gotDay = day
	return f.spent, nil
}
func (f *fakeScores) Save(_ context.Context, rows []Score) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.saved = append(f.saved, rows...)
	return nil
}

type fakeJudge struct {
	calls  int32
	cost   float64
	err    func(in evals.JudgeInput) string
	inputs []evals.JudgeInput
	mu     sync.Mutex
}

func (j *fakeJudge) Judge(_ context.Context, in evals.JudgeInput) evals.JudgeOutput {
	atomic.AddInt32(&j.calls, 1)
	j.mu.Lock()
	j.inputs = append(j.inputs, in)
	j.mu.Unlock()
	if j.err != nil {
		if e := j.err(in); e != "" {
			return evals.JudgeOutput{CostUSD: j.cost, Err: e}
		}
	}
	return evals.JudgeOutput{Score: ptr(0.8), Reason: "fine", CostUSD: j.cost}
}

func chatCand(i int, at time.Time) Candidate {
	return Candidate{RequestID: fmt.Sprintf("req_%d", i), CreatedAt: at, Model: "gpt-5-mini", Agent: "support-bot", API: "chat",
		RequestBody:  fmt.Sprintf(`{"model":"gpt-5-mini","messages":[{"role":"user","content":"question %d"}]}`, i),
		ResponseBody: `{"choices":[{"message":{"role":"assistant","content":"an answer"}}]}`}
}

func newMonitor() Monitor {
	return Monitor{ID: "mon-1", OrgID: "org-1", ProjectID: "proj-1", Name: "m", SampleRate: 0.1, RubricText: "Judge whether the answer is correct.", JudgeModel: "gpt-5-mini", DailyBudgetUSD: 1, Seed: 7, ScanCursor: t0.Add(-time.Minute)}
}

func setup(m Monitor) (*fakeStore, *fakeScores, *fakeJudge, *Runner) {
	st := &fakeStore{m: &m, bodies: true}
	sc := &fakeScores{}
	j := &fakeJudge{cost: 0.001}
	return st, sc, j, &Runner{Store: st, Scores: sc, Judge: j, Now: func() time.Time { return t0 }, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
}

// ---- runner

func TestScoresSampledRequestsAndAdvancesTheCursor(t *testing.T) {
	m := newMonitor()
	st, sc, j, r := setup(m)
	sc.cands = []Candidate{chatCand(1, t0.Add(-30*time.Second)), chatCand(2, t0.Add(-20*time.Second))}
	if n, err := r.Drain(context.Background()); err != nil || n != 1 {
		t.Fatal(n, err)
	}
	if len(sc.saved) != 2 || j.calls != 2 {
		t.Fatalf("saved %d judged %d", len(sc.saved), j.calls)
	}
	s := sc.saved[0]
	if s.MonitorID != "mon-1" || s.OrgID != "org-1" || s.ProjectID != "proj-1" || s.Model != "gpt-5-mini" || s.Agent != "support-bot" || s.Score == nil || *s.Score != 0.8 || s.JudgeCostUSD != 0.001 || s.JudgeModel != "gpt-5-mini" || s.Error != "" {
		t.Fatalf("%+v", s)
	}
	if !strings.HasPrefix(s.CreatedAt, "2026-11-17 11:59:") {
		t.Fatalf("created_at is the request's time: %s", s.CreatedAt)
	}
	if st.finish.Status != "ok" || !st.finish.Cursor.Equal(t0.Add(-5*time.Second)) || !strings.Contains(st.finish.Note, "2 of 2") {
		t.Fatalf("outcome %+v", st.finish)
	}
	// the window: from the cursor minus the look-back, up to 5 seconds ago
	if !sc.gotFrom.Equal(m.ScanCursor.Add(-2*time.Minute)) || !sc.gotTo.Equal(t0.Add(-5*time.Second)) || sc.gotLimit != 200 || !sc.gotDay.Equal(time.Date(2026, 11, 17, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("window from %v to %v limit %d day %v", sc.gotFrom, sc.gotTo, sc.gotLimit, sc.gotDay)
	}
	// the judge got the monitor's rubric and model, the request's conversation, and the answer; no original answer to compare with
	in := j.inputs[0]
	if in.Run.RubricText != m.RubricText || in.Run.JudgeModel != "gpt-5-mini" || in.Run.ID != "mon-1" || in.Run.CompareOriginal || in.Answer != "an answer" || !strings.Contains(string(in.Item.InputMessages), "question") || in.Item.OriginalAnswer != nil {
		t.Fatalf("%+v", in)
	}
}

func TestTheLookBackNeverReachesBeforeTheMonitorWasCreated(t *testing.T) {
	m := newMonitor()
	m.CreatedAt = t0.Add(-90 * time.Second) // created 90 s ago; the cursor starts there
	m.ScanCursor = m.CreatedAt
	_, sc, _, r := setup(m)
	_ = r.Process(context.Background(), m)
	if !sc.gotFrom.Equal(m.CreatedAt) {
		t.Fatalf("window must start at the creation time, not %v (2 minutes before the cursor)", sc.gotFrom)
	}
	m2 := newMonitor()
	m2.CreatedAt = t0.Add(-time.Hour) // an old monitor keeps its normal look-back
	_, sc2, _, r2 := setup(m2)
	_ = r2.Process(context.Background(), m2)
	if !sc2.gotFrom.Equal(m2.ScanCursor.Add(-2 * time.Minute)) {
		t.Fatalf("%v", sc2.gotFrom)
	}
}

func TestNothingNewYetLeavesTheCursor(t *testing.T) {
	m := newMonitor()
	m.ScanCursor = t0.Add(-2 * time.Second) // newer than "5 seconds ago"
	st, sc, _, r := setup(m)
	_ = r.Process(context.Background(), m)
	if sc.candCalls != 0 || !st.finish.Cursor.Equal(m.ScanCursor) || st.finish.Status != "ok" {
		t.Fatalf("%+v calls %d", st.finish, sc.candCalls)
	}
}

func TestNoStoredBodiesIsAStatusNotAnError(t *testing.T) {
	m := newMonitor()
	st, sc, j, r := setup(m)
	st.bodies = false
	if err := r.Process(context.Background(), m); err != nil {
		t.Fatal(err)
	}
	if st.finish.Status != "no_bodies" || !strings.Contains(st.finish.Note, "Store prompt and response bodies") || sc.candCalls != 0 || j.calls != 0 || !st.finish.Cursor.After(m.ScanCursor) {
		t.Fatalf("%+v", st.finish)
	}
}

func TestBudgetAlreadySpentPausesBeforeJudgingAnything(t *testing.T) {
	m := newMonitor()
	st, sc, j, r := setup(m)
	sc.spent = 1.0 // == the daily budget
	sc.cands = []Candidate{chatCand(1, t0.Add(-30*time.Second))}
	_ = r.Process(context.Background(), m)
	if st.finish.Status != "paused_budget" || !strings.Contains(st.finish.Note, "$1.0000") || j.calls != 0 || sc.candCalls != 0 || len(sc.saved) != 0 {
		t.Fatalf("%+v calls %d", st.finish, j.calls)
	}
}

func TestBudgetRunsOutMidBatchAndJudgingStops(t *testing.T) {
	m := newMonitor()
	m.DailyBudgetUSD = 0.0035
	st, sc, j, r := setup(m)
	r.Concurrency = 1 // one call at a time: the stop point is exact
	j.cost = 0.001
	for i := 0; i < 10; i++ {
		sc.cands = append(sc.cands, chatCand(i, t0.Add(-time.Duration(60-i)*time.Second)))
	}
	_ = r.Process(context.Background(), m)
	if j.calls != 4 || len(sc.saved) != 4 { // 0.001 x 4 = 0.004 >= 0.0035
		t.Fatalf("judged %d saved %d", j.calls, len(sc.saved))
	}
	if st.finish.Status != "paused_budget" {
		t.Fatalf("%+v", st.finish)
	}
}

func TestFailedJudgeCallsStillCostAndAreRecorded(t *testing.T) {
	m := newMonitor()
	_, sc, j, r := setup(m)
	j.err = func(in evals.JudgeInput) string {
		if strings.Contains(string(in.Item.InputMessages), "question 2") {
			return "the judge's reply was not usable twice: no JSON object in the reply"
		}
		return ""
	}
	sc.cands = []Candidate{chatCand(1, t0.Add(-30*time.Second)), chatCand(2, t0.Add(-20*time.Second))}
	_ = r.Process(context.Background(), m)
	var bad Score
	for _, s := range sc.saved {
		if s.RequestID == "req_2" {
			bad = s
		}
	}
	if bad.Score != nil || !strings.Contains(bad.Error, "not usable") || bad.JudgeCostUSD != 0.001 {
		t.Fatalf("a failed judgement is recorded with its cost and without a score: %+v", bad)
	}
}

func TestRequestsThatAreNotPlainChatAreRecordedAsNotJudgedWithoutCost(t *testing.T) {
	m := newMonitor()
	_, sc, j, r := setup(m)
	img := chatCand(1, t0.Add(-30*time.Second))
	img.RequestBody = `{"messages":[{"role":"user","content":[{"type":"image_url"}]}]}`
	img.RequestBody = `{"messages":[{"role":"alien","content":"x"}]}`
	sc.cands = []Candidate{img, chatCand(2, t0.Add(-20*time.Second))}
	_ = r.Process(context.Background(), m)
	if j.calls != 1 || len(sc.saved) != 2 {
		t.Fatalf("judged %d saved %d", j.calls, len(sc.saved))
	}
	for _, s := range sc.saved {
		if s.RequestID == "req_1" && (s.Score != nil || !strings.Contains(s.Error, "not judged") || s.JudgeCostUSD != 0) {
			t.Fatalf("recorded so it is not looked at again: %+v", s)
		}
	}
}

func TestAFullBatchContinuesFromWhereItEnded(t *testing.T) {
	m := newMonitor()
	_, sc, _, r := setup(m)
	st := r.Store.(*fakeStore)
	r.Batch = 3
	sc.cands = []Candidate{chatCand(1, t0.Add(-50*time.Second)), chatCand(2, t0.Add(-40*time.Second)), chatCand(3, t0.Add(-30*time.Second))}
	_ = r.Process(context.Background(), m)
	if !st.finish.Cursor.Equal(t0.Add(-30 * time.Second)) {
		t.Fatalf("the rest of the window is picked up next cycle: cursor %v", st.finish.Cursor)
	}
}

func TestJudgeCallsRunConcurrentlyUpToTheLimit(t *testing.T) {
	m := newMonitor()
	_, sc, _, r := setup(m)
	var in, max int32
	r.Judge = judgeFunc(func(evals.JudgeInput) evals.JudgeOutput {
		c := atomic.AddInt32(&in, 1)
		for {
			m := atomic.LoadInt32(&max)
			if c <= m || atomic.CompareAndSwapInt32(&max, m, c) {
				break
			}
		}
		time.Sleep(30 * time.Millisecond)
		atomic.AddInt32(&in, -1)
		return evals.JudgeOutput{Score: ptr(0.5)}
	})
	r.Concurrency = 3
	for i := 0; i < 9; i++ {
		sc.cands = append(sc.cands, chatCand(i, t0.Add(-time.Duration(60-i)*time.Second)))
	}
	_ = r.Process(context.Background(), m)
	if max != 3 || len(sc.saved) != 9 {
		t.Fatalf("max in flight %d, saved %d", max, len(sc.saved))
	}
}

type judgeFunc func(evals.JudgeInput) evals.JudgeOutput

func (f judgeFunc) Judge(_ context.Context, in evals.JudgeInput) evals.JudgeOutput { return f(in) }

func TestDrainRunsEveryDueMonitorOnce(t *testing.T) {
	m := newMonitor()
	_, _, _, r := setup(m)
	if n, err := r.Drain(context.Background()); err != nil || n != 1 {
		t.Fatal(n, err)
	}
	if n, _ := r.Drain(context.Background()); n != 0 {
		t.Fatal("nothing left")
	}
}

func TestADrainRunsEachMonitorOnceEvenIfItIsAlwaysDue(t *testing.T) {
	m := newMonitor()
	st, _, _, r := setup(m)
	st.again = true
	n, err := r.Drain(context.Background())
	if err != nil || n != 1 || st.finishN != 1 || st.released != 1 {
		t.Fatalf("ran %d finished %d released %d err %v", n, st.finishN, st.released, err)
	}
}

func TestSampleThreshold(t *testing.T) {
	for rate, want := range map[float64]uint64{0.01: 10000, 0.5: 500000, 1: 1000000, 2: 1000000, 0: 0, -1: 0, 0.000001: 1} {
		if got := SampleThreshold(rate); got != want {
			t.Errorf("%v -> %d want %d", rate, got, want)
		}
	}
}

// ---- extraction

func TestExtract(t *testing.T) {
	msgs, ans, ok := Extract("chat", `{"messages":[{"role":"system","content":"S"},{"role":"user","content":"Q"}]}`, `{"choices":[{"message":{"content":"A"}}]}`)
	if !ok || ans != "A" || !strings.Contains(string(msgs), `"Q"`) {
		t.Fatal(string(msgs), ans, ok)
	}
	msgs, ans, ok = Extract("messages", `{"system":[{"type":"text","text":"Be brief"}],"messages":[{"role":"user","content":[{"type":"text","text":"Hi"},{"type":"text","text":"there"}]}]}`, `{"content":[{"type":"text","text":"Hello"}]}`)
	var out []map[string]string
	_ = json.Unmarshal(msgs, &out)
	if !ok || ans != "Hello" || len(out) != 2 || out[0]["role"] != "system" || out[1]["content"] != "Hi\nthere" {
		t.Fatal(string(msgs), ans, ok)
	}
	for name, c := range map[string][3]string{
		"not json":       {"chat", "nope", `{}`},
		"empty messages": {"chat", `{"messages":[]}`, `{"choices":[{"message":{"content":"A"}}]}`},
		"alien role":     {"chat", `{"messages":[{"role":"alien","content":"x"}]}`, `{"choices":[{"message":{"content":"A"}}]}`},
		"no choices":     {"chat", `{"messages":[{"role":"user","content":"x"}]}`, `{"choices":[]}`},
		"null answer":    {"chat", `{"messages":[{"role":"user","content":"x"}]}`, `{"choices":[{"message":{"content":null,"tool_calls":[{}]}}]}`},
		"empty answer":   {"chat", `{"messages":[{"role":"user","content":"x"}]}`, `{"choices":[{"message":{"content":"  "}}]}`},
		"image block":    {"messages", `{"messages":[{"role":"user","content":[{"type":"image"}]}]}`, `{"content":[{"type":"text","text":"x"}]}`},
		"other api":      {"embeddings", `{}`, `{}`},
		"too long":       {"chat", `{"messages":[{"role":"user","content":"` + strings.Repeat("x", 120000) + `"}]}`, `{"choices":[{"message":{"content":"A"}}]}`},
	} {
		if _, _, ok := Extract(c[0], c[1], c[2]); ok {
			t.Errorf("%s must not be judged", name)
		}
	}
}

// ---- clients

func TestCandidatesSQLUsesTypedParametersAndTheFilters(t *testing.T) {
	m := newMonitor()
	m.Model, m.Agent, m.Tag = ptr("gpt-5-mini"), ptr("support-bot"), ptr("team=support")
	sql, p := CandidatesSQL(m)
	for _, want := range []string{"r.org_id = {org:UUID}", "r.project_id = {project:UUID}", "cityHash64(r.request_id, {seed:UInt64}) % 1000000 < {thr:UInt64}", "NOT IN (SELECT request_id FROM gateway.quality_scores", "r.status < 400", "r.source IN ('', 'app')", "b.truncated = 0", "r.cache NOT IN ('hit', 'semantic')", "r.model = {model:String}", "r.agent = {agent:String}", "r.tags[{tagk:String}] = {tagv:String}"} {
		if !strings.Contains(sql, want) {
			t.Errorf("sql lacks %q", want)
		}
	}
	if strings.Contains(sql, "support-bot") || strings.Contains(sql, "gpt-5-mini") || strings.Contains(sql, "org-1") {
		t.Fatal("values must be parameters, never part of the text")
	}
	if p["thr"] != "100000" || p["seed"] != "7" || p["org"] != "org-1" || p["tagk"] != "team" || p["tagv"] != "support" || p["model"] != "gpt-5-mini" {
		t.Fatalf("%v", p)
	}
	m.Model, m.Agent, m.Tag = nil, nil, nil
	sql, _ = CandidatesSQL(m)
	if strings.Contains(sql, "r.model =") || strings.Contains(sql, "r.agent =") || strings.Contains(sql, "tagk") {
		t.Fatal("no filter, no condition")
	}
}

func TestClickHouseClient(t *testing.T) {
	var saved string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		b, _ := io.ReadAll(r.Body)
		switch {
		case strings.HasPrefix(string(b), "SELECT r.request_id"):
			if q.Get("param_org") != "org-1" || q.Get("param_from") != "2026-11-17 11:57:00.000" || q.Get("param_to") != "2026-11-17 11:59:55.000" || q.Get("param_limit") != "200" {
				t.Errorf("params %v", q)
			}
			fmt.Fprintln(w, `{"request_id":"req_1","created_at":"2026-11-17 11:59:30.123","model":"gpt-5-mini","agent":"","use_case":"","api":"chat","request_body":"{}","response_body":"{}"}`)
			fmt.Fprintln(w, `{"request_id":"req_2","created_at":"2026-11-17 11:59:31","model":"m","agent":"a","use_case":"u","api":"messages","request_body":"{}","response_body":"{}"}`)
		case strings.Contains(string(b), "sum(c)"):
			if q.Get("param_day") != "2026-11-17 00:00:00.000" || q.Get("param_mon") != "mon-1" {
				t.Errorf("spent params %v", q)
			}
			fmt.Fprintln(w, "0.0123")
		case strings.HasPrefix(q.Get("query"), "INSERT INTO gateway.quality_scores"):
			saved = string(b)
		default:
			t.Errorf("unexpected %s %s", q.Get("query"), b)
		}
	}))
	defer srv.Close()
	c := &ClickHouse{URL: srv.URL}
	m := newMonitor()
	cands, err := c.Candidates(context.Background(), m, t0.Add(-3*time.Minute), t0.Add(-5*time.Second), 200)
	if err != nil || len(cands) != 2 || cands[0].CreatedAt.Format(chTime) != "2026-11-17 11:59:30.123" || cands[1].CreatedAt.Second() != 31 || cands[1].API != "messages" {
		t.Fatalf("%+v %v", cands, err)
	}
	if f, err := c.SpentToday(context.Background(), m, time.Date(2026, 11, 17, 0, 0, 0, 0, time.UTC)); err != nil || f != 0.0123 {
		t.Fatal(f, err)
	}
	if err := c.Save(context.Background(), []Score{{MonitorID: "mon-1", RequestID: "req_1", CreatedAt: "2026-11-17 11:59:30.123", Score: ptr(0.7), JudgeCostUSD: 0.001}, {MonitorID: "mon-1", RequestID: "req_2", Error: "x"}}); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(saved), "\n")
	if len(lines) != 2 || !strings.Contains(lines[0], `"score":0.7`) || !strings.Contains(lines[1], `"score":null`) {
		t.Fatalf("%q", saved)
	}
}

func TestSpentTodayOfAnEmptyTableIsZero(t *testing.T) {
	for _, body := range []string{"", "nan\n", "\n"} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, body) }))
		f, err := (&ClickHouse{URL: srv.URL}).SpentToday(context.Background(), newMonitor(), t0)
		srv.Close()
		if err != nil || f != 0 {
			t.Fatalf("%q -> %v %v", body, f, err)
		}
	}
}

func TestPostgRESTStore(t *testing.T) {
	var finishQuery string
	var finishBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("apikey") != "svc" {
			t.Error("service key")
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/rpc/monitor_claim"):
			b, _ := io.ReadAll(r.Body)
			if !strings.Contains(string(b), `"p_every_seconds":30`) || !strings.Contains(string(b), `"p_lease_seconds":300`) {
				t.Errorf("claim args %s", b)
			}
			w.Write([]byte(`[{"id":"mon-1","org_id":"o","project_id":"p","name":"m","sample_rate":0.01,"model":null,"agent":"bot","tag":null,"rubric_kind":"correctness","rubric_text":"Judge it well.","judge_model":"gpt-5-mini","daily_budget_usd":1.5,"seed":12345,"scan_cursor":"2026-11-17T11:00:00.123456+00:00","created_at":"2026-11-17T10:00:00+00:00"}]`))
		case strings.HasSuffix(r.URL.Path, "/orgs"):
			w.Write([]byte(`[{"store_bodies":true}]`))
		case strings.HasSuffix(r.URL.Path, "/quality_monitors") && r.Method == "PATCH":
			finishQuery = r.URL.RawQuery
			_ = json.NewDecoder(r.Body).Decode(&finishBody)
			w.WriteHeader(204)
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL)
		}
	}))
	defer srv.Close()
	s := &PostgREST{PostgREST: &evals.PostgREST{URL: srv.URL, ServiceKey: "svc", Worker: "w"}}
	m, err := s.Claim(context.Background())
	if err != nil || m == nil || m.ID != "mon-1" || m.SampleRate != 0.01 || m.Agent == nil || *m.Agent != "bot" || m.Model != nil || m.DailyBudgetUSD != 1.5 || m.Seed != 12345 || m.ScanCursor.Year() != 2026 || m.ScanCursor.Nanosecond() != 123456000 {
		t.Fatalf("%+v %v", m, err)
	}
	if ok, err := s.BodiesStored(context.Background(), "o"); err != nil || !ok {
		t.Fatal(ok, err)
	}
	cur := time.Date(2026, 11, 17, 12, 0, 0, 0, time.UTC)
	if err := s.Finish(context.Background(), "mon-1", Outcome{Cursor: cur, Status: "paused_budget", Note: "n"}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(finishQuery, "id=eq.mon-1") || !strings.Contains(finishQuery, "scan_cursor=lte.") {
		t.Fatalf("the cursor must never move backwards: %s", finishQuery)
	}
	// releasing touches only the lease
	finishBody = nil
	if err := s.Release(context.Background(), "mon-1"); err != nil {
		t.Fatal(err)
	}
	if len(finishBody) != 1 || finishBody["lease_until"] != nil || strings.Contains(finishQuery, "scan_cursor") {
		t.Fatalf("release must change nothing but the lease: %v %s", finishBody, finishQuery)
	}
	finishBody = map[string]any{}
	if err := s.Finish(context.Background(), "mon-1", Outcome{Cursor: cur, Status: "paused_budget", Note: "n"}); err != nil {
		t.Fatal(err)
	}
	if finishBody["status"] != "paused_budget" || finishBody["status_note"] != "n" || finishBody["lease_until"] != nil || finishBody["last_run_at"] == nil || finishBody["scan_cursor"] != "2026-11-17T12:00:00Z" {
		t.Fatalf("%v", finishBody)
	}
}
