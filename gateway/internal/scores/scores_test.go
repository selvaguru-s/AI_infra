package scores

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/evals"
)

func ptr(v float64) *float64 { return &v }

func near(a, b float64) bool { return math.Abs(a-b) < 1e-9 }

func TestBlendIsTheSpecFormula(t *testing.T) {
	for name, tc := range map[string]struct {
		n    int
		qt   float64
		qg   *float64
		k    int
		want float64
	}{
		"50 samples are half and half":           {50, 0.9, ptr(0.7), 50, 0.8},
		"150 samples are three quarters tenant":  {150, 0.9, ptr(0.7), 50, 0.85},
		"1 sample barely moves the baseline":     {1, 1.0, ptr(0.5), 50, (1*1.0 + 50*0.5) / 51},
		"no tenant data is the baseline":         {0, 0, ptr(0.7), 50, 0.7},
		"no baseline is the tenant's own":        {10, 0.9, nil, 50, 0.9},
		"a different k":                          {10, 0.9, ptr(0.7), 10, 0.8},
		"many samples approach the tenant's own": {100000, 0.9, ptr(0.1), 50, 0.9},
	} {
		got := Blend(tc.n, tc.qt, tc.qg, tc.k)
		if name == "many samples approach the tenant's own" {
			if math.Abs(got-0.9) > 0.001 {
				t.Errorf("%s: %v", name, got)
			}
			continue
		}
		if !near(got, tc.want) {
			t.Errorf("%s: %v want %v", name, got, tc.want)
		}
	}
	if !near(Blend(0, 0, nil, 50), 0) {
		t.Error("nothing at all")
	}
}

func TestComputeCountsEverySampleTowardItsTaskAndGeneral(t *testing.T) {
	base := Baseline{{"m1", "qa"}: 0.7, {"m1", "general"}: 0.6}
	rows := Compute([]Stat{
		{Org: "o1", Model: "m1", Task: "qa", Source: "monitors", N: 30, Sum: 27}, // 0.9
		{Org: "o1", Model: "m1", Task: "qa", Source: "feedback", N: 20, Sum: 18}, // 0.9
		{Org: "o1", Model: "m1", Task: "code", Source: "evals", N: 10, Sum: 5},   // 0.5, no code baseline: falls back to general 0.6
		{Org: "o1", Model: "m1", Task: "", Source: "evals", N: 10, Sum: 9},       // untasked: general only
		{Org: "o2", Model: "m1", Task: "qa", Source: "monitors", N: 5, Sum: 5},
	}, base)
	get := func(org, model, task string) Row {
		for _, r := range rows[org] {
			if r.Model == model && r.Task == task {
				return r
			}
		}
		t.Fatalf("no row %s %s %s", org, model, task)
		return Row{}
	}
	qa := get("o1", "m1", "qa")
	if qa.Samples != 50 || !near(qa.TenantQuality, 0.9) || !near(qa.Quality, 0.8) || qa.Sources["monitors"] != 30 || qa.Sources["feedback"] != 20 {
		t.Fatalf("qa: %+v", qa) // 50 samples at 0.9 against 0.7: (50*.9+50*.7)/100 = 0.8
	}
	code := get("o1", "m1", "code")
	if code.Samples != 10 || !near(code.TenantQuality, 0.5) || !near(code.Quality, round4((10*0.5+50*0.6)/60)) {
		t.Fatalf("code uses the model's general baseline: %+v", code)
	}
	gen := get("o1", "m1", "general")
	// every sample: qa 50 (sum 45) + code 10 (sum 5) + untasked 10 (sum 9) = 70 samples, sum 59
	if gen.Samples != 70 || !near(gen.TenantQuality, round4(59.0/70)) || gen.Sources["evals"] != 20 || gen.Sources["monitors"] != 30 {
		t.Fatalf("general: %+v", gen)
	}
	if len(rows["o2"]) != 2 || get("o2", "m1", "qa").Samples != 5 {
		t.Fatalf("organizations are separate: %+v", rows["o2"])
	}
	// rows are sorted, so a run is reproducible
	for org, rs := range rows {
		if !sort.SliceIsSorted(rs, func(i, j int) bool {
			if rs[i].Model != rs[j].Model {
				return rs[i].Model < rs[j].Model
			}
			return rs[i].Task < rs[j].Task
		}) {
			t.Fatalf("%s not sorted", org)
		}
	}
}

func TestComputeCleansInput(t *testing.T) {
	rows := Compute([]Stat{
		{Org: "o", Model: "m", Task: "made-up-label", Source: "evals", N: 4, Sum: 2},
		{Org: "o", Model: "m", Task: "qa", Source: "evals", N: 0, Sum: 0},
		{Org: "", Model: "m", Task: "qa", Source: "evals", N: 3, Sum: 3},
		{Org: "o", Model: "", Task: "qa", Source: "evals", N: 3, Sum: 3},
		{Org: "o", Model: "m", Task: "qa", Source: "evals", N: 3, Sum: math.NaN()},
	}, Baseline{})
	got := rows["o"]
	if len(got) != 2 || got[0].Task != "general" || got[1].Task != "other" || got[1].Samples != 4 {
		t.Fatalf("unknown labels become other, empty or invalid stats are dropped: %+v", got)
	}
	if !near(got[0].Quality, 0.5) {
		t.Fatalf("no baseline: the tenant's own average: %+v", got[0])
	}
}

// ---- Run

type fakeStore struct {
	base     Baseline
	existing []string
	replaced map[string][]Row
	order    []string
	failOn   string
	gone     string
}

func (f *fakeStore) Baseline(context.Context) (Baseline, error) { return f.base, nil }
func (f *fakeStore) Orgs(context.Context) ([]string, error)     { return f.existing, nil }
func (f *fakeStore) Replace(_ context.Context, org string, rows []Row) error {
	if org == f.gone {
		return ErrOrgGone
	}
	if org == f.failOn {
		return errors.New("db down")
	}
	if f.replaced == nil {
		f.replaced = map[string][]Row{}
	}
	f.replaced[org] = rows
	f.order = append(f.order, org)
	return nil
}

type fakeSource struct {
	name  string
	stats []Stat
	err   error
}

func (s fakeSource) Name() string                          { return s.name }
func (s fakeSource) Stats(context.Context) ([]Stat, error) { return s.stats, s.err }

func TestRunReplacesEachOrgAndClearsTheOnesWithoutData(t *testing.T) {
	st := &fakeStore{base: Baseline{{"m", "general"}: 0.8}, existing: []string{"gone", "o1"}}
	orgs, rows, err := Run(context.Background(), st, []Source{
		fakeSource{name: "a", stats: []Stat{{Org: "o1", Model: "m", Task: "qa", Source: "a", N: 50, Sum: 45}}},
		fakeSource{name: "b", stats: []Stat{{Org: "o2", Model: "m", Task: "", Source: "b", N: 2, Sum: 2}}},
	})
	if err != nil || orgs != 2 || rows != 3 { // o1: qa + general; o2: general
		t.Fatalf("%d %d %v", orgs, rows, err)
	}
	if got, ok := st.replaced["gone"]; !ok || len(got) != 0 {
		t.Fatal("an organization that no longer has data is cleared")
	}
	if len(st.replaced["o1"]) != 2 || len(st.replaced["o2"]) != 1 {
		t.Fatalf("%+v", st.replaced)
	}
}

func TestAFailingSourceWritesNothing(t *testing.T) {
	st := &fakeStore{existing: []string{"o1"}}
	_, _, err := Run(context.Background(), st, []Source{fakeSource{name: "ok", stats: []Stat{{Org: "o1", Model: "m", Source: "ok", N: 1, Sum: 1}}}, fakeSource{name: "bad", err: errors.New("clickhouse down")}})
	if err == nil || len(st.replaced) != 0 {
		t.Fatalf("scores from a partial picture must never be published: err %v replaced %v", err, st.replaced)
	}
	st2 := &fakeStore{failOn: "o1"}
	if _, _, err := Run(context.Background(), st2, []Source{fakeSource{stats: []Stat{{Org: "o1", Model: "m", Source: "x", N: 1, Sum: 1}}}}); err == nil {
		t.Fatal("a store error is reported")
	}
}

func TestADeletedOrOneFailingOrgDoesNotStopTheOthers(t *testing.T) {
	st := &fakeStore{gone: "deleted", failOn: "broken"}
	orgs, rows, err := Run(context.Background(), st, []Source{fakeSource{stats: []Stat{
		{Org: "deleted", Model: "m", Source: "x", N: 1, Sum: 1}, {Org: "broken", Model: "m", Source: "x", N: 1, Sum: 1}, {Org: "fine", Model: "m", Source: "x", N: 2, Sum: 2}}}})
	if len(st.replaced["fine"]) != 1 || orgs != 1 || rows != 1 {
		t.Fatalf("the healthy org still gets its scores: %d %d %v", orgs, rows, st.replaced)
	}
	if err == nil || !strings.Contains(err.Error(), "broken") || strings.Contains(err.Error(), "deleted") {
		t.Fatalf("a database failure is reported, a deleted org is not: %v", err)
	}
}

func TestBaselineFallsBackToGeneralThenNone(t *testing.T) {
	b := Baseline{{"m", "qa"}: 0.7, {"m", "general"}: 0.6}
	if v := b.For("m", "qa"); v == nil || *v != 0.7 {
		t.Fatal("exact")
	}
	if v := b.For("m", "code"); v == nil || *v != 0.6 {
		t.Fatal("general")
	}
	if b.For("other", "qa") != nil {
		t.Fatal("none")
	}
}

// ---- the sources, against fake servers

func chServer(t *testing.T, h func(sql string, q map[string][]string) string) *ClickHouse {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		fmt.Fprint(w, h(string(b), r.URL.Query()))
	}))
	t.Cleanup(srv.Close)
	return &ClickHouse{URL: srv.URL}
}

func TestMonitorsSource(t *testing.T) {
	now := func() time.Time { return time.Date(2026, 11, 17, 12, 0, 0, 0, time.UTC) }
	ch := chServer(t, func(sql string, q map[string][]string) string {
		if !strings.Contains(sql, "gateway.quality_scores") || !strings.Contains(sql, "score IS NOT NULL") || strings.Contains(sql, "2026") {
			t.Errorf("query %s", sql)
		}
		if q["param_from"][0] != "2026-08-19 12:00:00.000" { // 90 days back
			t.Errorf("window %v", q["param_from"])
		}
		return `{"org":"o1","model":"gpt-5-mini","task":"qa","n":40,"total":34}` + "\n" + `{"org":"o1","model":"gpt-5-mini","task":"","n":5,"total":4}` + "\n"
	})
	got, err := (&Monitors{CH: ch, Now: now}).Stats(context.Background())
	if err != nil || len(got) != 2 || got[0] != (Stat{Org: "o1", Model: "gpt-5-mini", Task: "qa", Source: "monitors", N: 40, Sum: 34}) || got[1].Task != "" {
		t.Fatalf("%+v %v", got, err)
	}
	bad := chServer(t, func(string, map[string][]string) string { return "garbage" })
	if _, err := (&Monitors{CH: bad}).Stats(context.Background()); err == nil {
		t.Fatal("unreadable answers are an error")
	}
}

func pgServer(t *testing.T, h func(path, query string, body []byte) string) *evals.PostgREST {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		if r.Header.Get("apikey") != "svc" {
			t.Error("service key")
		}
		fmt.Fprint(w, h(r.URL.Path, r.URL.RawQuery, b))
	}))
	t.Cleanup(srv.Close)
	return &evals.PostgREST{URL: srv.URL, ServiceKey: "svc"}
}

func TestEvalsSourceKeepsTheLatestResultPerItemAndTakesTheTaskFromTheSampledRequest(t *testing.T) {
	pg := pgServer(t, func(path, q string, _ []byte) string {
		if !strings.HasSuffix(path, "/eval_results") || !strings.Contains(q, "score=not.is.null") || !strings.Contains(q, "order=created_at.desc") {
			t.Errorf("%s?%s", path, q)
		}
		return `[
 {"org_id":"o1","model":"m1","score":0.9,"item_id":"i1","dataset_items":{"source_request_id":"req_a"}},
 {"org_id":"o1","model":"m1","score":0.2,"item_id":"i1","dataset_items":{"source_request_id":"req_a"}},
 {"org_id":"o1","model":"m1","score":0.7,"item_id":"i2","dataset_items":{"source_request_id":"req_b"}},
 {"org_id":"o1","model":"m1","score":0.5,"item_id":"i3","dataset_items":{"source_request_id":null}},
 {"org_id":"o1","model":"m2","score":0.6,"item_id":"i1","dataset_items":{"source_request_id":"req_a"}}]`
	})
	ch := chServer(t, func(sql string, q map[string][]string) string {
		if !strings.Contains(sql, "gateway.requests") || q["param_org"][0] != "o1" || strings.Contains(sql, "req_a") {
			t.Errorf("lookup must use typed parameters for the org and the ids: %s %v", sql, q)
		}
		if !strings.Contains(q["param_ids"][0], "'req_a'") {
			t.Errorf("ids %v", q["param_ids"])
		}
		return `{"request_id":"req_a","model":"m1","use_case":"qa"}` + "\n" + `{"request_id":"req_b","model":"m1","use_case":"code"}` + "\n"
	})
	got, err := (&Evals{PG: pg, CH: ch}).Stats(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	by := map[string]Stat{}
	for _, s := range got {
		by[s.Model+"|"+s.Task] = s
	}
	// the NEWER i1 result (0.9) counts, not the older 0.2; i3 has no sampled request: general; m2's i1 is its own sample
	if s := by["m1|qa"]; s.N != 1 || !near(s.Sum, 0.9) || s.Source != "evals" {
		t.Fatalf("%+v", by)
	}
	if s := by["m1|code"]; s.N != 1 || !near(s.Sum, 0.7) {
		t.Fatalf("%+v", by)
	}
	if s := by["m1|"]; s.N != 1 || !near(s.Sum, 0.5) {
		t.Fatalf("an uploaded item has no task: %+v", by)
	}
	if s := by["m2|qa"]; s.N != 1 || !near(s.Sum, 0.6) {
		t.Fatalf("%+v", by)
	}
}

func TestFeedbackSourceTakesTheModelAndTaskFromTheRequestLog(t *testing.T) {
	pg := pgServer(t, func(path, q string, _ []byte) string {
		return `[{"org_id":"o1","request_id":"req_1","score":1},{"org_id":"o1","request_id":"req_2","score":0},{"org_id":"o1","request_id":"req_3","score":1},{"org_id":"o1","request_id":"req_gone","score":1}]`
	})
	ch := chServer(t, func(string, map[string][]string) string {
		return `{"request_id":"req_1","model":"m1","use_case":"qa"}` + "\n" + `{"request_id":"req_2","model":"m1","use_case":"qa"}` + "\n" + `{"request_id":"req_3","model":"m2","use_case":""}` + "\n"
	})
	got, err := (&Feedback{PG: pg, CH: ch}).Stats(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	by := map[string]Stat{}
	for _, s := range got {
		by[s.Model+"|"+s.Task] = s
	}
	if s := by["m1|qa"]; s.N != 2 || !near(s.Sum, 1) || s.Source != "feedback" {
		t.Fatalf("a thumbs up and a thumbs down: %+v", by)
	}
	if s := by["m2|"]; s.N != 1 {
		t.Fatalf("%+v", by)
	}
	if len(by) != 2 {
		t.Fatalf("a request the log no longer has is skipped: %+v", by)
	}
}

func TestRequestsLookupBatchesAndEscapes(t *testing.T) {
	var calls int
	ch := chServer(t, func(sql string, q map[string][]string) string {
		calls++
		if !strings.Contains(q["param_ids"][0], `\'`) {
			t.Errorf("a quote in an id is escaped: %v", q["param_ids"])
		}
		return ""
	})
	ids := make([]string, 1200)
	for i := range ids {
		ids[i] = fmt.Sprintf("it's_%d", i)
	}
	if _, err := ch.RequestsLookup(context.Background(), "o1", ids); err != nil || calls != 3 {
		t.Fatalf("500 per call: %d %v", calls, err)
	}
}

func TestPGStore(t *testing.T) {
	var replaced map[string]any
	pg := pgServer(t, func(path, q string, body []byte) string {
		switch {
		case strings.HasSuffix(path, "/model_task_scores") && strings.Contains(q, "org_id=is.null"):
			return `[{"model":"m1","task":"qa","quality":0.7},{"model":"m1","task":"general","quality":0.6}]`
		case strings.HasSuffix(path, "/model_task_scores") && strings.Contains(q, "org_id=not.is.null"):
			return `[{"org_id":"o1"},{"org_id":"o1"},{"org_id":"o2"}]`
		case strings.HasSuffix(path, "/rpc/scores_replace_org"):
			_ = json.Unmarshal(body, &replaced)
			return `3`
		}
		t.Errorf("unexpected %s?%s", path, q)
		return ""
	})
	st := &PGStore{PG: pg}
	b, err := st.Baseline(context.Background())
	if err != nil || len(b) != 2 || b[[2]string{"m1", "qa"}] != 0.7 {
		t.Fatalf("%v %v", b, err)
	}
	orgs, _ := st.Orgs(context.Background())
	if len(orgs) != 2 {
		t.Fatalf("distinct organizations: %v", orgs)
	}
	if err := st.Replace(context.Background(), "o1", []Row{{Model: "m1", Task: "qa", Quality: 0.8, TenantQuality: 0.9, Samples: 50, Sources: map[string]int{"evals": 50}}}); err != nil {
		t.Fatal(err)
	}
	rows := replaced["p_rows"].([]any)
	if replaced["p_org"] != "o1" || len(rows) != 1 || rows[0].(map[string]any)["samples"].(float64) != 50 {
		t.Fatalf("%v", replaced)
	}
	if err := st.Replace(context.Background(), "o2", nil); err != nil || len(replaced["p_rows"].([]any)) != 0 {
		t.Fatalf("clearing sends an empty list, not null: %v", replaced)
	}
}
