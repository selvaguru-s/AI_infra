package shadow

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/evals"
)

var t0 = time.Date(2026, 11, 27, 12, 0, 0, 0, time.UTC)

// ---- fakes

type fakeStore struct {
	mu       sync.Mutex
	reqs     []Request
	saved    map[string]Result // key: request|sample (the real table is unique on it)
	order    []string
	used     map[string]int // replays already made today, by request
	cursors  map[string]time.Time
	failSave bool
}

func newStore(reqs ...Request) *fakeStore {
	return &fakeStore{reqs: reqs, saved: map[string]Result{}, used: map[string]int{}, cursors: map[string]time.Time{}}
}
func (f *fakeStore) Eligible(context.Context) ([]Request, error) {
	out := append([]Request(nil), f.reqs...)
	for i := range out {
		if c, ok := f.cursors[out[i].ID]; ok {
			cc := c
			out[i].Cursor = &cc
		}
	}
	return out, nil
}
func (f *fakeStore) TodayCount(_ context.Context, id string, _ time.Time) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := f.used[id]
	for k := range f.saved {
		if strings.HasPrefix(k, id+"|") {
			n++
		}
	}
	return n, nil
}
func (f *fakeStore) Save(_ context.Context, r Result) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failSave {
		return fmt.Errorf("database down")
	}
	k := r.RequestID + "|" + r.SampleRequestID
	if _, dup := f.saved[k]; !dup {
		f.saved[k] = r
		f.order = append(f.order, k)
	}
	return nil
}
func (f *fakeStore) SetCursor(_ context.Context, id string, t time.Time) error {
	f.cursors[id] = t
	return nil
}

type fakeSource struct {
	samples []Sample
	afters  []time.Time
}

func (s *fakeSource) Samples(_ context.Context, _ Request, after time.Time, limit int) ([]Sample, error) {
	s.afters = append(s.afters, after)
	var out []Sample
	for _, x := range s.samples {
		if x.CreatedAt.After(after) {
			out = append(out, x)
		}
	}
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

type fakeGateway struct {
	mu              sync.Mutex
	calls           []string // model names
	secrets, runIDs map[string]bool
	errOn           map[string]string // question -> error text
	fatalOn         string
	cost            float64
	maxTokens       int
}

func (g *fakeGateway) Chat(_ context.Context, secret, runID, model string, messages json.RawMessage, maxTokens int) evals.Reply {
	var msgs []struct{ Role, Content string }
	_ = json.Unmarshal(messages, &msgs)
	q := msgs[len(msgs)-1].Content
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.secrets == nil {
		g.secrets, g.runIDs = map[string]bool{}, map[string]bool{}
	}
	g.calls = append(g.calls, model)
	g.secrets[secret], g.runIDs[runID] = true, true
	g.maxTokens = maxTokens
	if q == g.fatalOn && q != "" {
		return evals.Reply{Status: 402, Err: "402: out of credit", Fatal: true}
	}
	if e, ok := g.errOn[q]; ok {
		return evals.Reply{Status: 503, Err: e, LatencyMS: 5}
	}
	return evals.Reply{Status: 200, Answer: "own: " + q, CostUSD: g.cost, LatencyMS: 40}
}

type fakeJudge struct {
	calls   int
	errOn   string
	verdict string
	got     []evals.JudgeInput
}

func (j *fakeJudge) Judge(_ context.Context, in evals.JudgeInput) evals.JudgeOutput {
	j.calls++
	j.got = append(j.got, in)
	if j.errOn != "" && strings.HasSuffix(in.Answer, j.errOn) {
		return evals.JudgeOutput{CostUSD: 0.002, Err: "the judge's reply was unusable"}
	}
	s := 0.8
	return evals.JudgeOutput{Score: &s, Verdict: j.verdict, CostUSD: 0.002}
}

type fakeKeys struct{}

func (fakeKeys) Secret(_ context.Context, org, proj string) (string, error) { return "sk-" + proj, nil }

func samples(n int, start time.Time) []Sample {
	out := make([]Sample, n)
	for i := range out {
		q := fmt.Sprintf("question %d", i)
		msgs, _ := json.Marshal([]map[string]string{{"role": "system", "content": "Be terse."}, {"role": "user", "content": q}})
		out[i] = Sample{RequestID: fmt.Sprintf("req_%024x", i), CreatedAt: start.Add(time.Duration(i) * time.Minute), Messages: msgs, Answer: fmt.Sprintf("original %d", i)}
	}
	return out
}

func request(id string, rate float64, cap int) Request {
	return Request{ID: id, OrgID: "org-1", ProjectID: "proj-1", Name: "support-bot", SourceModel: "gpt-5-mini", JudgeModel: "gpt-5-mini", Status: "live", Rate: rate, DailyCap: cap}
}

func worker(st *fakeStore, src *fakeSource, g *fakeGateway, j *fakeJudge) *Worker {
	return &Worker{Store: st, Source: src, Gateway: g, Judge: j, Keys: fakeKeys{}, Now: func() time.Time { return t0 }, PerCycle: 1000}
}

// ---- sampling

func TestSamplingIsStableAndCloseToTheRate(t *testing.T) {
	for _, id := range []string{"req_a", "req_b", "req_c"} {
		if Sampled(id, 0.3) != Sampled(id, 0.3) {
			t.Fatal("the same request is always in or out")
		}
	}
	if !Sampled("x", 1) || !Sampled("x", 5) || Sampled("x", 0) || Sampled("x", -1) {
		t.Fatal("rate 1 takes everything, rate 0 nothing")
	}
	in, n := 0, 40_000
	for i := 0; i < n; i++ {
		if Sampled(fmt.Sprintf("req_%024x", i), 0.02) {
			in++
		}
	}
	if share := float64(in) / float64(n); share < 0.017 || share > 0.023 {
		t.Fatalf("2%% of requests: got %.4f", share)
	}
}

func TestAHigherRateOnlyAddsRequests(t *testing.T) {
	for i := 0; i < 5000; i++ {
		id := fmt.Sprintf("req_%024x", i)
		if Sampled(id, 0.05) && !Sampled(id, 0.20) {
			t.Fatalf("%s was in at 5%% but out at 20%%", id)
		}
	}
}

// ---- a cycle

func TestACycleReplaysTheSampleAndSavesWhatTheJudgeSaid(t *testing.T) {
	st := newStore(request("r1", 1, 100))
	src := &fakeSource{samples: samples(5, t0.Add(-3*time.Hour))}
	g, j := &fakeGateway{cost: 0.001}, &fakeJudge{verdict: "win"}
	n, err := worker(st, src, g, j).Cycle(context.Background())
	if err != nil || n != 5 || len(st.saved) != 5 || len(g.calls) != 5 || j.calls != 5 {
		t.Fatalf("n=%d err=%v saved=%d calls=%d judge=%d", n, err, len(st.saved), len(g.calls), j.calls)
	}
	for _, m := range g.calls {
		if m != "support-bot-v1" {
			t.Fatalf("the own model is called by its name: %s", m)
		}
	}
	if !g.secrets["sk-proj-1"] || len(g.secrets) != 1 || !g.runIDs["r1"] || g.maxTokens != 1024 {
		t.Fatalf("the project's key, the request id as the tag, the default length: %v %v %d", g.secrets, g.runIDs, g.maxTokens)
	}
	r := st.saved["r1|"+fmt.Sprintf("req_%024x", 2)]
	if r.Verdict != "win" || r.Score == nil || *r.Score != 0.8 || r.OwnAnswer == nil || *r.OwnAnswer != "own: question 2" || r.Question != "question 2" || r.OriginalAnswer != "original 2" {
		t.Fatalf("%+v", r)
	}
	if r.OwnCostUSD != 0.001 || r.JudgeCostUSD != 0.002 || r.LatencyMS != 40 {
		t.Fatalf("the costs of both calls are recorded: %+v", r)
	}
	in := j.got[2]
	if !in.Run.CompareOriginal || in.Run.JudgeModel != "gpt-5-mini" || in.Run.OrgID != "org-1" || in.Run.ProjectID != "proj-1" || in.Item.OriginalAnswer == nil || *in.Item.OriginalAnswer != "original 2" || in.Answer != "own: question 2" {
		t.Fatalf("the judge compares the answer with the original: %+v", in)
	}
	if got := st.cursors["r1"]; !got.Equal(src.samples[4].CreatedAt) {
		t.Fatalf("the cursor is the newest sample looked at: %v", got)
	}
}

func TestOnlyTheSampledShareIsReplayedAndTheCursorStillPassesTheOthers(t *testing.T) {
	st := newStore(request("r1", 0.2, 1000))
	src := &fakeSource{samples: samples(500, t0.Add(-23*time.Hour))}
	g, j := &fakeGateway{}, &fakeJudge{verdict: "tie"}
	n, _ := worker(st, src, g, j).Cycle(context.Background())
	want := 0
	for _, s := range src.samples {
		if Sampled(s.RequestID, 0.2) {
			want++
		}
	}
	if n != want || want < 60 || want > 140 || len(g.calls) != want {
		t.Fatalf("replayed %d, expected the %d sampled ones (of 500)", n, want)
	}
	if !st.cursors["r1"].Equal(src.samples[499].CreatedAt) {
		t.Fatalf("every sample was looked at, so the cursor is at the newest: %v", st.cursors["r1"])
	}
}

func TestTheDailyCapStopsTheReplaysAndKeepsTheRestForLater(t *testing.T) {
	st := newStore(request("r1", 1, 10))
	st.used["r1"] = 7 // already replayed today
	src := &fakeSource{samples: samples(20, t0.Add(-5*time.Hour))}
	g, j := &fakeGateway{}, &fakeJudge{verdict: "tie"}
	w := worker(st, src, g, j)
	n, _ := w.Cycle(context.Background())
	if n != 3 || len(g.calls) != 3 {
		t.Fatalf("only the 3 that fit under today's cap of 10: %d", n)
	}
	if got := st.cursors["r1"]; !got.Equal(src.samples[2].CreatedAt) {
		t.Fatalf("the cursor stops at the last one replayed, so the rest wait: %v", got)
	}
	if n, _ = w.Cycle(context.Background()); n != 0 || len(g.calls) != 3 {
		t.Fatalf("the cap is used up: nothing more today (%d)", n)
	}
	st.used["r1"] = 0
	st.saved = map[string]Result{} // a new day
	if n, _ = w.Cycle(context.Background()); n != 10 || st.cursors["r1"].Before(src.samples[11].CreatedAt) {
		t.Fatalf("tomorrow it carries on where it stopped: %d %v", n, st.cursors["r1"])
	}
}

func TestPerCycleSpreadsTheCapOverTheDay(t *testing.T) {
	st := newStore(request("r1", 1, 100))
	src := &fakeSource{samples: samples(50, t0.Add(-5*time.Hour))}
	w := worker(st, src, &fakeGateway{}, &fakeJudge{verdict: "tie"})
	w.PerCycle = 8
	if n, _ := w.Cycle(context.Background()); n != 8 {
		t.Fatalf("%d", n)
	}
	if n, _ := w.Cycle(context.Background()); n != 8 || len(st.saved) != 16 {
		t.Fatalf("the next cycle continues from the cursor: %d, %d saved", n, len(st.saved))
	}
}

func TestAnOwnModelThatIsDownIsAnErrorRowNotALoss(t *testing.T) {
	st := newStore(request("r1", 1, 100))
	src := &fakeSource{samples: samples(4, t0.Add(-2*time.Hour))}
	g, j := &fakeGateway{errOn: map[string]string{"question 1": "503: the server is down"}}, &fakeJudge{verdict: "win"}
	worker(st, src, g, j).Cycle(context.Background())
	bad := st.saved["r1|"+fmt.Sprintf("req_%024x", 1)]
	if bad.Error != "503: the server is down" || bad.Verdict != "" || bad.OwnAnswer != nil || bad.Score != nil || j.calls != 3 {
		t.Fatalf("no judging of an answer that does not exist: %+v judge calls %d", bad, j.calls)
	}
}

func TestAJudgeThatFailsKeepsTheAnswerAndTheCost(t *testing.T) {
	st := newStore(request("r1", 1, 100))
	src := &fakeSource{samples: samples(3, t0.Add(-2*time.Hour))}
	g, j := &fakeGateway{cost: 0.001}, &fakeJudge{verdict: "win", errOn: "question 2"}
	worker(st, src, g, j).Cycle(context.Background())
	r := st.saved["r1|"+fmt.Sprintf("req_%024x", 2)]
	if r.JudgeError == "" || r.Verdict != "" || r.OwnAnswer == nil || *r.OwnAnswer != "own: question 2" || r.JudgeCostUSD != 0.002 || r.OwnCostUSD != 0.001 {
		t.Fatalf("%+v", r)
	}
}

func TestNoCreditStopsTheJobAtOnceAndSavesNothingForThatSample(t *testing.T) {
	st := newStore(request("r1", 1, 100))
	src := &fakeSource{samples: samples(6, t0.Add(-2*time.Hour))}
	g, j := &fakeGateway{fatalOn: "question 3"}, &fakeJudge{verdict: "tie"}
	n, _ := worker(st, src, g, j).Cycle(context.Background())
	if n != 3 || len(st.saved) != 3 || len(g.calls) != 4 {
		t.Fatalf("3 replayed, the 4th refused, nothing after: n=%d saved=%d calls=%d", n, len(st.saved), len(g.calls))
	}
	if got := st.cursors["r1"]; !got.Equal(src.samples[2].CreatedAt) {
		t.Fatalf("the refused sample is tried again next time: %v", got)
	}
}

func TestRunningAgainDoesNotRepeatOrDuplicate(t *testing.T) {
	st := newStore(request("r1", 1, 100))
	src := &fakeSource{samples: samples(5, t0.Add(-2*time.Hour))}
	g, j := &fakeGateway{}, &fakeJudge{verdict: "tie"}
	w := worker(st, src, g, j)
	w.Cycle(context.Background())
	if n, _ := w.Cycle(context.Background()); n != 0 || len(g.calls) != 5 {
		t.Fatalf("nothing new since the cursor: %d, %d calls", n, len(g.calls))
	}
	// a crash before the cursor was saved: the same samples come back, and the unique key keeps one row each
	delete(st.cursors, "r1")
	st.used = map[string]int{}
	w.Cycle(context.Background())
	if len(st.saved) != 5 {
		t.Fatalf("one row per sample: %d", len(st.saved))
	}
}

func TestTheLookbackIsBounded(t *testing.T) {
	old := t0.Add(-10 * 24 * time.Hour)
	r := request("r1", 1, 100)
	r.Cursor = &old
	st := newStore(r)
	src := &fakeSource{}
	worker(st, src, &fakeGateway{}, &fakeJudge{}).Cycle(context.Background())
	if want := t0.Add(-LookbackMax); !src.afters[0].Equal(want) {
		t.Fatalf("a stale cursor is raised to 48 hours back: %v", src.afters[0])
	}
	st2, src2 := newStore(request("r2", 1, 100)), &fakeSource{}
	worker(st2, src2, &fakeGateway{}, &fakeJudge{}).Cycle(context.Background())
	if want := t0.Add(-LookbackStart); !src2.afters[0].Equal(want) {
		t.Fatalf("a new own model starts 24 hours back: %v", src2.afters[0])
	}
}

func TestTheJudgeDefaultsToTheReplacedModel(t *testing.T) {
	r := request("r1", 1, 100)
	r.JudgeModel = ""
	st := newStore(r)
	j := &fakeJudge{verdict: "tie"}
	worker(st, &fakeSource{samples: samples(1, t0.Add(-time.Hour))}, &fakeGateway{}, j).Cycle(context.Background())
	if j.got[0].Run.JudgeModel != "gpt-5-mini" {
		t.Fatalf("%s", j.got[0].Run.JudgeModel)
	}
}

func TestADatabaseFailureStopsThatOwnModelNotTheCycle(t *testing.T) {
	st := newStore(request("r1", 1, 100), request("r2", 1, 100))
	st.failSave = true
	n, err := worker(st, &fakeSource{samples: samples(3, t0.Add(-time.Hour))}, &fakeGateway{}, &fakeJudge{verdict: "tie"}).Cycle(context.Background())
	if err != nil || n != 0 {
		t.Fatalf("%d %v", n, err)
	}
	if len(st.cursors) != 0 {
		t.Fatal("a sample that could not be saved must not be skipped by the cursor")
	}
}

// ---- the PostgREST store: the queries and the idempotent write

func TestPostgRESTStoreAsksForDeliveredAndLiveOnlyAndWritesIdempotently(t *testing.T) {
	var gets, posts, patches []string
	var postBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("apikey") != "svc" {
			t.Error("the service key")
		}
		b := make([]byte, 4096)
		n, _ := r.Body.Read(b)
		switch r.Method {
		case http.MethodGet:
			gets = append(gets, r.URL.Path+"?"+r.URL.RawQuery)
			if strings.Contains(r.URL.Path, "own_model_requests") {
				w.Write([]byte(`[{"id":"r1","org_id":"o","project_id":"p","name":"bot","version":3,"source_model":"gpt-5-mini","judge_model":"gpt-5-mini","status":"live","shadow_rate":0.02,"shadow_daily_cap":100,"shadow_cursor":null}]`))
			} else {
				w.Write([]byte(`[{},{},{}]`))
			}
		case http.MethodPost:
			posts = append(posts, r.URL.RawQuery+" "+r.Header.Get("Prefer"))
			postBody = string(b[:n])
		case http.MethodPatch:
			patches = append(patches, r.URL.RawQuery+" "+string(b[:n]))
		}
	}))
	defer srv.Close()
	p := &PostgREST{URL: srv.URL, ServiceKey: "svc"}
	reqs, err := p.Eligible(context.Background())
	if err != nil || len(reqs) != 1 || reqs[0].Name != "bot" || reqs[0].Version != 3 || reqs[0].DailyCap != 100 || reqs[0].Cursor != nil || reqs[0].ModelName() != "bot-v3" {
		t.Fatalf("%+v %v", reqs, err)
	}
	if !strings.Contains(gets[0], "status=in.(delivered,live)") || !strings.Contains(gets[0], "shadow_enabled=eq.true") {
		t.Fatalf("only delivered or live models with the shadow test on: %s", gets[0])
	}
	if n, _ := p.TodayCount(context.Background(), "r1", t0); n != 3 || !strings.Contains(gets[1], "request_id=eq.r1") || !strings.Contains(gets[1], "created_at=gte.2026-11-27T12") {
		t.Fatalf("%d %s", n, gets[1])
	}
	own, score := "own", 0.7
	if err := p.Save(context.Background(), Result{OrgID: "o", RequestID: "r1", SampleRequestID: "s1", Question: "q", OriginalAnswer: "a", OwnAnswer: &own, Score: &score, Verdict: "tie"}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(posts[0], "on_conflict=request_id,sample_request_id") || !strings.Contains(posts[0], "resolution=ignore-duplicates") || !strings.Contains(postBody, `"verdict":"tie"`) || strings.Contains(postBody, `"error"`) {
		t.Fatalf("an idempotent insert, with only the fields that exist: %s %s", posts[0], postBody)
	}
	if err := p.SetCursor(context.Background(), "r1", t0); err != nil || !strings.Contains(patches[0], "id=eq.r1") || !strings.Contains(patches[0], "shadow_cursor") {
		t.Fatalf("%v %v", err, patches)
	}
}

// A new version of an own model (F16) is a model of its own: the shadow test calls <name>-v<version>, and a row without a version is version 1.
func TestModelNameFollowsTheVersion(t *testing.T) {
	for _, c := range []struct {
		version int
		want    string
	}{{0, "bot-v1"}, {1, "bot-v1"}, {2, "bot-v2"}, {12, "bot-v12"}} {
		if got := (Request{Name: "bot", Version: c.version}).ModelName(); got != c.want {
			t.Errorf("version %d: got %s want %s", c.version, got, c.want)
		}
	}
}
