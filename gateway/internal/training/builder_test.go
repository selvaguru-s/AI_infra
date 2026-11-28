package training

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

func TestParseParamsDefaultsAndRefusals(t *testing.T) {
	p, err := ParseParams([]byte(`{}`))
	if err != nil || p.Range != "30d" || !p.DropThumbDown || !p.Dedupe || !p.NearDedupe || !p.Balance || !p.HeldOut || p.MaxItems != 5000 || p.Similarity != 0.9 {
		t.Fatalf("%+v %v", p, err)
	}
	if _, err := ParseParams(nil); err != nil {
		t.Fatalf("empty params use the defaults: %v", err)
	}
	p, err = ParseParams([]byte(`{"range":"custom","from":"2026-11-01","to":"2026-11-05","model":"gpt-5-mini","min_score":0.8,"only_thumbs_up":true,"max_items":100,"held_out":false}`))
	if err != nil || p.MinScore == nil || *p.MinScore != 0.8 || p.DropThumbDown || !p.OnlyThumbUp || p.HeldOut || p.MaxItems != 100 {
		t.Fatalf("%+v %v", p, err)
	}
	from, to := p.Window(time.Date(2026, 11, 26, 0, 0, 0, 0, time.UTC))
	if from.Format("2006-01-02") != "2026-11-01" || to.Format("2006-01-02") != "2026-11-06" {
		t.Fatalf("custom window %v %v", from, to)
	}
	for _, bad := range []string{`{"range":"year"}`, `{"range":"custom","from":"yesterday"}`, `{"model":"x' OR 1=1 --"}`, `{"api":"embeddings"}`, `{"min_score":2}`,
		`{"similarity":0.1}`, `{"max_items":0}`, `{"max_items":20001}`, `{"unknown":1}`, `{"max_items":"many"}`, `not json`} {
		if _, err := ParseParams([]byte(bad)); err == nil {
			t.Errorf("%s must be refused", bad)
		}
	}
}

// ---- a fake Supabase (PostgREST) and a fake ClickHouse

type fakeSupa struct {
	mu          sync.Mutex
	items       []map[string]any
	datasets    map[string]map[string]any
	deleted     []string
	buildPatch  map[string]any
	failItemsAt int // fail the Nth items POST (1-based); 0 = never
	itemPosts   int
	prevVersion int // an existing version of the dataset name
	conflicts   int // answer 409 to this many dataset inserts
	ratings     string
	orgBilling  string // the org's markup row (F6); "" = no override
	startedSeen bool   // the worker recorded that rewriting started
}

func (f *fakeSupa) handler(t *testing.T) http.Handler {
	f.datasets = map[string]map[string]any{}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		b, _ := io.ReadAll(r.Body)
		if r.Header.Get("apikey") != "svc" {
			t.Error("the service key is required")
		}
		path := strings.TrimPrefix(r.URL.Path, "/rest/v1/")
		switch {
		case path == "feedback":
			w.Write([]byte(f.ratings))
		case path == "org_billing":
			if f.orgBilling == "" {
				w.Write([]byte(`[]`))
			} else {
				w.Write([]byte(f.orgBilling))
			}
		case path == "billing_settings":
			w.Write([]byte(`[{"default_markup_pct": 5}]`))
		case path == "datasets" && r.Method == "GET":
			if f.prevVersion > 0 {
				w.Write([]byte(`[{"id":"prev-id","version":` + itoa(f.prevVersion) + `}]`))
			} else {
				w.Write([]byte(`[]`))
			}
		case path == "datasets" && r.Method == "POST":
			if f.conflicts > 0 {
				f.conflicts--
				f.prevVersion++
				w.WriteHeader(409)
				return
			}
			var in map[string]any
			json.Unmarshal(b, &in)
			f.datasets["ds-1"] = in
			w.Write([]byte(`[{"id":"ds-1"}]`))
		case path == "datasets" && r.Method == "PATCH":
			var in map[string]any
			json.Unmarshal(b, &in)
			if ds := f.datasets["ds-1"]; ds != nil {
				ds["report"] = in["report"]
			}
		case path == "datasets" && r.Method == "DELETE":
			f.deleted = append(f.deleted, r.URL.Query().Get("id"))
			delete(f.datasets, "ds-1")
			f.items = nil
		case path == "dataset_items":
			f.itemPosts++
			if f.failItemsAt > 0 && f.itemPosts == f.failItemsAt {
				w.WriteHeader(500)
				w.Write([]byte("boom"))
				return
			}
			var in []map[string]any
			json.Unmarshal(b, &in)
			f.items = append(f.items, in...)
		case path == "dataset_builds" && r.Method == "PATCH":
			if strings.Contains(string(b), "relabel_started_at") {
				f.startedSeen = true
			}
			json.Unmarshal(b, &f.buildPatch)
		default:
			t.Errorf("unexpected call %s %s", r.Method, r.URL)
			w.WriteHeader(404)
		}
	})
}

func itoa(n int) string { b, _ := json.Marshal(n); return string(b) }

func chRowsServer(t *testing.T, rows []string, gotSQL *string) *httptest.Server {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		*gotSQL = string(b)
		if r.URL.Query().Get("readonly") != "2" || r.URL.Query().Get("param_org") == "" {
			t.Error("a read-only query with typed parameters")
		}
		w.Write([]byte(strings.Join(rows, "\n")))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func chRow(i int, q, a, uc string, score any) string {
	msgs, _ := json.Marshal([]Message{{Role: "system", Content: "Be terse."}, {Role: "user", Content: q}})
	row, _ := json.Marshal(map[string]any{"request_id": "req_" + strings.Repeat("0", 22) + string(rune('a'+i/16)) + string(rune('a'+i%16)), "created_at": "2026-11-25 10:00:00.000", "api": "chat", "stream": false,
		"model": "gpt-5-mini", "provider": "azure-openai", "use_case": uc, "prompt_hash": "", "system_hash": "", "prompt_tokens": 10, "completion_tokens": 5,
		"messages": string(msgs), "answer": a, "mask_counts": map[string]int{"email": 1}, "score": score})
	return string(row)
}

const buildOrg, buildProj = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee"

func newBuilder(t *testing.T, f *fakeSupa, rows []string, sql *string) *Builder {
	supa := httptest.NewServer(f.handler(t))
	t.Cleanup(supa.Close)
	ch := chRowsServer(t, rows, sql)
	return &Builder{CH: &reqlog.ClickHouse{URL: ch.URL}, SupabaseURL: supa.URL, ServiceKey: "svc", Now: func() time.Time { return time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC) }}
}

func TestRunWritesTheNextVersionItemsAndReport(t *testing.T) {
	f := &fakeSupa{prevVersion: 2, ratings: `[{"request_id":"req_` + strings.Repeat("0", 22) + `aa","rating":-1}]`}
	var sql string
	rows := []string{chRow(0, "first unique question about invoices", "first answer", "billing", 0.9), chRow(1, "second unique question about shipping", "second answer", "", nil),
		chRow(2, "third unique question about refunds", "third answer", "billing", 0.4)}
	b := newBuilder(t, f, rows, &sql)
	b.Run(context.Background(), BuildRow{ID: "b1", OrgID: buildOrg, ProjectID: buildProj, Name: "support", Params: json.RawMessage(`{"max_items":100}`)})
	if f.buildPatch["status"] != "done" || f.buildPatch["dataset_id"] != "ds-1" {
		t.Fatalf("build patch %v", f.buildPatch)
	}
	ds := f.datasets["ds-1"]
	if ds["version"] != float64(3) || ds["parent_id"] != "prev-id" || ds["purpose"] != "training" || ds["org_id"] != buildOrg {
		t.Fatalf("dataset %v", ds)
	}
	if len(f.items) != 2 { // the first row has a thumbs-down
		t.Fatalf("items %d: %v", len(f.items), f.items)
	}
	it := f.items[0]
	if it["expected_answer"] != it["original_answer"] || it["org_id"] != buildOrg || it["dataset_id"] != "ds-1" || it["included"] != true {
		t.Fatalf("item %v", it)
	}
	rep, _ := ds["report"].(map[string]any)
	if rep == nil || rep["read"] != float64(3) || rep["kept"] != float64(2) || rep["removed"].(map[string]any)["thumbs_down"] != float64(1) {
		t.Fatalf("report %v", rep)
	}
	if !strings.Contains(sql, "{org:UUID}") || strings.Contains(sql, buildOrg) || !strings.Contains(sql, "FINAL") {
		t.Fatalf("the query must use typed parameters, not the ids themselves: %s", sql)
	}
}

func TestRunRetriesTheVersionNumberOnConflict(t *testing.T) {
	f := &fakeSupa{conflicts: 1, ratings: `[]`}
	var sql string
	b := newBuilder(t, f, []string{chRow(0, "a question here for the test", "an answer", "", nil)}, &sql)
	b.Run(context.Background(), BuildRow{ID: "b1", OrgID: buildOrg, ProjectID: buildProj, Name: "x", Params: json.RawMessage(`{}`)})
	if f.buildPatch["status"] != "done" || f.datasets["ds-1"]["version"] != float64(2) {
		t.Fatalf("%v %v", f.buildPatch, f.datasets)
	}
}

func TestAFailedBuildLeavesNoDatasetBehind(t *testing.T) {
	f := &fakeSupa{failItemsAt: 2, ratings: `[]`}
	var sql string
	var rows []string
	for i := 0; i < 600; i++ { // two batches of 500: the second fails
		rows = append(rows, chRow(i, "unique question number "+itoa(i)+" about topic "+itoa(i*7), "answer "+itoa(i)+" "+itoa(i*3), "", nil))
	}
	b := newBuilder(t, f, rows, &sql)
	b.Run(context.Background(), BuildRow{ID: "b1", OrgID: buildOrg, ProjectID: buildProj, Name: "x", Params: json.RawMessage(`{"max_items":1000,"near_dedupe":false}`)})
	if f.buildPatch["status"] != "failed" || f.buildPatch["error"] == nil || len(f.deleted) != 1 || len(f.datasets) != 0 {
		t.Fatalf("patch %v deleted %v datasets %v", f.buildPatch, f.deleted, f.datasets)
	}
	if strings.Contains(f.buildPatch["error"].(string), "svc") {
		t.Fatal("the error must not leak keys")
	}
}

func TestBadParamsFailTheBuildBeforeAnyQuery(t *testing.T) {
	f := &fakeSupa{ratings: `[]`}
	var sql string
	b := newBuilder(t, f, nil, &sql)
	b.Run(context.Background(), BuildRow{ID: "b1", OrgID: buildOrg, ProjectID: buildProj, Name: "x", Params: json.RawMessage(`{"model":"x' OR 1=1 --"}`)})
	if f.buildPatch["status"] != "failed" || sql != "" || len(f.datasets) != 0 {
		t.Fatalf("%v sql=%q", f.buildPatch, sql)
	}
}

func TestClaimReturnsNilWhenThereIsNothing(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/rest/v1/rpc/dataset_build_claim" {
			t.Errorf("path %s", r.URL.Path)
		}
		w.Write([]byte(`[]`))
	}))
	defer srv.Close()
	b := &Builder{SupabaseURL: srv.URL, ServiceKey: "svc"}
	if row, err := b.Claim(context.Background(), "w"); row != nil || err != nil {
		t.Fatalf("%v %v", row, err)
	}
}

func TestAnEmptyBuildFailsInPlainWordsAndCreatesNoDataset(t *testing.T) {
	f := &fakeSupa{ratings: `[]`}
	var sql string
	b := newBuilder(t, f, nil, &sql) // ClickHouse has no samples for these settings
	b.Run(context.Background(), BuildRow{ID: "b1", OrgID: buildOrg, ProjectID: buildProj, Name: "x", Params: json.RawMessage(`{}`)})
	msg, _ := f.buildPatch["error"].(string)
	if f.buildPatch["status"] != "failed" || !strings.Contains(msg, "Nothing to build") || !strings.Contains(msg, "No dataset was created") || len(f.datasets) != 0 || f.itemPosts != 0 {
		t.Fatalf("patch %v datasets %v item posts %d", f.buildPatch, f.datasets, f.itemPosts)
	}
}
