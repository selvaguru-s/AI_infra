package server

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/usecase"
)

type fakeUC struct {
	delay time.Duration
	calls int32
	panic bool
	last  usecase.Input
	mu    sync.Mutex
}

func (f *fakeUC) Classify(_ context.Context, in usecase.Input) usecase.Result {
	atomic.AddInt32(&f.calls, 1)
	f.mu.Lock()
	f.last = in
	f.mu.Unlock()
	if f.panic {
		panic("boom")
	}
	time.Sleep(f.delay)
	return usecase.Result{UseCase: "translation", Difficulty: 3, Language: "fr", Source: "centroid", Confidence: 0.5}
}

func waitRecs(t *testing.T, c *capSink, n int) []reqlog.Record {
	t.Helper()
	for i := 0; i < 200; i++ {
		if r := c.all(); len(r) >= n {
			return r
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("expected %d records, got %d", n, len(c.all()))
	return nil
}

const ucBody = `{"model":"gpt-x","messages":[{"role":"system","content":"You translate."},{"role":"user","content":"Traduis cette phrase en anglais"}]}`

func TestTheLabelLandsInTheSameLogRowWithoutDelayingTheResponse(t *testing.T) {
	c := &capSink{}
	uc := &fakeUC{delay: 400 * time.Millisecond}
	e := newBudgetEnv(t, bkey(nil), func(d *Deps) { d.RequestLog = []reqlog.Sink{c}; d.UseCase = uc })
	t0 := time.Now()
	rec := call(e.h, "POST", "/v1/chat/completions", ucBody, nil, "")
	took := time.Since(t0)
	if rec.Code != 200 {
		t.Fatal(rec.Code)
	}
	if took > 250*time.Millisecond {
		t.Fatalf("the response must not wait for the classifier (400 ms): %v", took)
	}
	if len(c.all()) != 0 {
		t.Fatal("the record is emitted once the label is ready, not before")
	}
	got := waitRecs(t, c, 1)[0]
	if got.UseCase != "translation" || got.Difficulty != 3 || got.Language != "fr" || got.RequestID != rec.Header().Get("x-request-id") {
		t.Fatalf("%+v", got)
	}
	if got.ClassifyBody != nil {
		t.Fatal("the body is dropped before the record is sent on")
	}
	b, _ := json.Marshal(got)
	if strings.Contains(string(b), "Traduis") {
		t.Fatal("the body must never reach the log")
	}
	uc.mu.Lock()
	in := uc.last
	uc.mu.Unlock()
	if in.User != "Traduis cette phrase en anglais" || in.OrgID != "org-1" || in.SystemHash == "" {
		t.Fatalf("the classifier gets the user text, the org and the system prompt hash: %+v", in)
	}
}

func TestOnlyCustomerSuccessesWithABodyAreLabelled(t *testing.T) {
	c := &capSink{}
	uc := &fakeUC{}
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.SystemPurpose = "playground" }), func(d *Deps) { d.RequestLog = []reqlog.Sink{c}; d.UseCase = uc })
	call(e.h, "POST", "/v1/chat/completions", ucBody, nil, "")
	r := waitRecs(t, c, 1)[0]
	if r.Source != "playground" || r.UseCase != "" || atomic.LoadInt32(&uc.calls) != 0 {
		t.Fatalf("system-key traffic is not labelled: %+v calls %d", r, uc.calls)
	}
	c2 := &capSink{}
	uc2 := &fakeUC{}
	e2 := newBudgetEnv(t, bkey(nil), func(d *Deps) { d.RequestLog = []reqlog.Sink{c2}; d.UseCase = uc2 })
	call(e2.h, "POST", "/v1/chat/completions", `{"model":"no-such-model","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	r2 := waitRecs(t, c2, 1)[0]
	if r2.Status < 400 || r2.UseCase != "" || atomic.LoadInt32(&uc2.calls) != 0 {
		t.Fatalf("failed requests are not labelled: %+v", r2)
	}
}

func TestABusyClassifierNeverDelaysOrLosesRecords(t *testing.T) {
	c := &capSink{}
	uc := &fakeUC{delay: 300 * time.Millisecond}
	s := newClassifyingSink(uc, []reqlog.Sink{c}, 1, 1, 100, nil) // one worker, room for one waiting record
	rec := func(i int) reqlog.Record {
		return reqlog.Record{RequestID: fmt.Sprintf("req_%d", i), API: "chat", Status: 200, ClassifyBody: []byte(ucBody), OrgID: "o"}
	}
	t0 := time.Now()
	for i := 0; i < 6; i++ {
		s.Emit(rec(i))
	}
	if time.Since(t0) > 100*time.Millisecond {
		t.Fatalf("Emit never blocks: %v", time.Since(t0))
	}
	got := waitRecs(t, c, 6)
	labelled, plain := 0, 0
	for _, r := range got {
		if r.UseCase != "" {
			labelled++
		} else {
			plain++
		}
	}
	if len(got) != 6 || plain < 3 || labelled < 1 || s.Skipped.Load() != int64(plain) {
		t.Fatalf("every record arrives, the overflow unlabelled: labelled %d plain %d skipped %d", labelled, plain, s.Skipped.Load())
	}
}

func TestAClassifierBugNeverLosesARecord(t *testing.T) {
	c := &capSink{}
	s := newClassifyingSink(&fakeUC{panic: true}, []reqlog.Sink{c}, 2, 8, 100, nil)
	s.Emit(reqlog.Record{RequestID: "req_1", API: "chat", Status: 200, ClassifyBody: []byte(ucBody)})
	r := waitRecs(t, c, 1)[0]
	if r.RequestID != "req_1" || r.UseCase != "" {
		t.Fatalf("%+v", r)
	}
	// and the worker survives to label the next one
	s2 := newClassifyingSink(&fakeUC{}, []reqlog.Sink{c}, 1, 8, 100, nil)
	s2.Emit(reqlog.Record{RequestID: "req_2", API: "chat", Status: 200, ClassifyBody: []byte(ucBody)})
	if waitRecs(t, c, 2)[1].UseCase != "translation" {
		t.Fatal("labels still work")
	}
}

func TestSamplingLabelsAboutTheConfiguredShareDeterministically(t *testing.T) {
	c := &capSink{}
	uc := &fakeUC{}
	s := newClassifyingSink(uc, []reqlog.Sink{c}, 4, 4096, 25, nil)
	for i := 0; i < 2000; i++ {
		s.Emit(reqlog.Record{RequestID: fmt.Sprintf("req_%06d", i), API: "chat", Status: 200, ClassifyBody: []byte(ucBody)})
	}
	waitRecs(t, c, 2000)
	n := int(atomic.LoadInt32(&uc.calls))
	if n < 400 || n > 600 {
		t.Fatalf("25%% of 2000 is about 500: %d", n)
	}
	// the same request id is always in or out
	a := s.eligible(reqlog.Record{RequestID: "req_000042", Status: 200, ClassifyBody: []byte("x")})
	for i := 0; i < 5; i++ {
		if s.eligible(reqlog.Record{RequestID: "req_000042", Status: 200, ClassifyBody: []byte("x")}) != a {
			t.Fatal("the choice is a function of the request id")
		}
	}
}

func TestNoClassifierMeansRecordsAreEmittedAsBefore(t *testing.T) {
	c := &capSink{}
	e := newBudgetEnv(t, bkey(nil), func(d *Deps) { d.RequestLog = []reqlog.Sink{c} })
	call(e.h, "POST", "/v1/chat/completions", ucBody, nil, "")
	r := c.all()
	if len(r) != 1 || r[0].UseCase != "" || r[0].Difficulty != 0 {
		t.Fatalf("%+v", r)
	}
}
