package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/training"
)

type capPub struct {
	mu sync.Mutex
	ss []training.Sample
}

func (p *capPub) Put(s training.Sample) bool {
	p.mu.Lock()
	p.ss = append(p.ss, s)
	p.mu.Unlock()
	return true
}
func (p *capPub) all() []training.Sample {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]training.Sample(nil), p.ss...)
}

func waitSamples(p *capPub, n int) []training.Sample {
	end := time.Now().Add(3 * time.Second)
	for time.Now().Before(end) && len(p.all()) < n {
		time.Sleep(10 * time.Millisecond)
	}
	return p.all()
}

func trainEnv(t *testing.T, collect bool) (bEnv, *capSink, *capPub) {
	c, p := &capSink{}, &capPub{}
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.CollectTraining = collect }), func(d *Deps) { d.RequestLog = []reqlog.Sink{c}; d.Training = p })
	return e, c, p
}

const trainBody = `{"model":"gpt-x","max_tokens":50,"messages":[{"role":"user","content":"mail me at kim@example.com"}]}`

func TestTrainingSampleIsBuiltMaskedAndTheLogRecordKeepsNoBodies(t *testing.T) {
	e, c, p := trainEnv(t, true)
	if rec := call(e.h, "POST", "/v1/chat/completions", trainBody, nil, ""); rec.Code != 200 {
		t.Fatal(rec.Code, rec.Body.String())
	}
	got := waitSamples(p, 1)
	if len(got) != 1 {
		t.Fatalf("want one sample, got %d", len(got))
	}
	s := got[0]
	if s.API != "chat" || s.OrgID != "org-1" || s.ProjectID != "p" || s.Model != "gpt-x" || len(s.Messages) != 1 || s.Messages[0].Content != "mail me at [EMAIL]" || s.Answer == "" {
		t.Fatalf("%+v", s)
	}
	if strings.Contains(s.Messages[0].Content+s.Answer, "kim@example.com") {
		t.Fatal("raw email in the sample")
	}
	recs := c.all()
	if len(recs) != 1 || recs[0].TrainReq != nil || recs[0].TrainResp != nil || recs[0].RequestBody != "" || recs[0].ResponseBody != "" {
		t.Fatalf("the log record must carry no training or body bytes: %+v", recs)
	}
}

func TestTrainingOffCollectsNothingAndLogsNormally(t *testing.T) {
	e, c, p := trainEnv(t, false)
	call(e.h, "POST", "/v1/chat/completions", trainBody, nil, "")
	time.Sleep(150 * time.Millisecond)
	if len(p.all()) != 0 || len(c.all()) != 1 {
		t.Fatalf("samples %d, log records %d", len(p.all()), len(c.all()))
	}
}

func TestTrainingSkipsToolsAndOversizedBodies(t *testing.T) {
	e, c, p := trainEnv(t, true)
	call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","max_tokens":50,"messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function","function":{"name":"f","parameters":{"type":"object"}}}]}`, nil, "")
	big := `{"model":"gpt-x","max_tokens":50,"messages":[{"role":"user","content":"` + strings.Repeat("a", maxTrainBody) + `"}]}`
	call(e.h, "POST", "/v1/chat/completions", big, nil, "")
	time.Sleep(200 * time.Millisecond)
	if len(p.all()) != 0 {
		t.Fatalf("a tools request and an oversized request are not collected: %d samples", len(p.all()))
	}
	if len(c.all()) != 2 {
		t.Fatalf("both are still logged: %d", len(c.all()))
	}
}

// A busy sample queue must never delay or lose the normal log record, and never block the request.
func TestTrainingSinkQueueFullStillForwardsTheLogRecord(t *testing.T) {
	c := &capSink{}
	s := &trainingSink{next: []reqlog.Sink{c}, pub: &capPub{}, q: make(chan reqlog.Record, 1), log: slogJSON(&syncBuf{})}
	rec := reqlog.Record{RequestID: "r", OrgID: "o", API: "chat", Status: 200, Outcome: "completed", TrainReq: []byte(`{}`), TrainResp: []byte(`{}`)}
	done := make(chan struct{})
	go func() {
		for i := 0; i < 5; i++ { // no worker drains the queue: 1 queued, 4 dropped
			s.Emit(rec)
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Emit blocked on a full queue")
	}
	if len(c.all()) != 5 || s.Dropped.Load() != 4 {
		t.Fatalf("forwarded %d (want 5), dropped %d (want 4)", len(c.all()), s.Dropped.Load())
	}
	for _, r := range c.all() {
		if r.TrainReq != nil || r.TrainResp != nil {
			t.Fatal("forwarded record still has training bytes")
		}
	}
}

func TestTrainBufCapsAndGivesUp(t *testing.T) {
	b := &trainBuf{}
	b.add([]byte("abc"))
	b.add([]byte("def"))
	if string(b.buf) != "abcdef" || b.over {
		t.Fatalf("%q %v", b.buf, b.over)
	}
	b.add(make([]byte, maxTrainBody))
	if !b.over || b.buf != nil {
		t.Fatalf("over the cap: want give up, got over=%v len=%d", b.over, len(b.buf))
	}
	b.add([]byte("x"))
	if b.buf != nil {
		t.Fatal("stays given up")
	}
}

func TestSSEWriterCapturesWhatTheClientReceived(t *testing.T) {
	rec := httptest.NewRecorder()
	s := &sseWriter{w: rec, rc: http.NewResponseController(rec), cap: &trainBuf{}}
	_ = s.event("", []byte(`{"a":1}`))
	_ = s.event("done", []byte("[DONE]"))
	if string(s.cap.buf) != rec.Body.String() || !strings.Contains(string(s.cap.buf), "event: done\ndata: [DONE]") {
		t.Fatalf("captured %q, client got %q", s.cap.buf, rec.Body.String())
	}
}

func TestStreamedAnswerBecomesASample(t *testing.T) {
	st := newFakeStream(ck(`{"choices":[{"delta":{"role":"assistant"}}]}`), ck(`{"choices":[{"delta":{"content":"call kim@example.com"}}]}`),
		ck(`{"choices":[{"delta":{},"finish_reason":"stop"}]}`), usageCk(10, 4, true))
	c, p := &capSink{}, &capPub{}
	h := streamEnv(&fakeProvider{name: "openai", stream: st}, io.Discard, func(d *Deps) {
		d.Keys = oneKey{bkey(func(k *keystore.KeyInfo) { k.CollectTraining = true })}
		d.RequestLog = []reqlog.Sink{c}
		d.Training = p
	})
	if rec := post(h, streamBody, goodKey); rec.Code != 200 {
		t.Fatal(rec.Code, rec.Body.String())
	}
	got := waitSamples(p, 1)
	if len(got) != 1 {
		t.Fatalf("a completed stream must give one sample, got %d (log records: %+v)", len(got), c.all())
	}
	if got[0].Answer != "call [EMAIL]" || !got[0].Stream || got[0].API != "chat" {
		t.Fatalf("%+v", got[0])
	}
}

// ---- F4: POST /admin/v1/training/delete

type fakeTrainStore struct {
	mu    sync.Mutex
	calls [][3]string
	err   error
}

func (f *fakeTrainStore) DeleteSamples(_ context.Context, org, project, req string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, [3]string{org, project, req})
	return f.err
}

const trainProj = "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee"

func trainAdminEnv(t *testing.T, allowed string, store *fakeTrainStore) bEnv {
	srv, _ := adminSupaFor(t, "can_manage_training", allowed)
	return newBudgetEnv(t, bkey(nil), func(d *Deps) {
		d.Admin = &AdminConfig{SupabaseURL: srv.URL, PublishableKey: "pub", ServiceKey: "svc"}
		d.TrainingStore = store
	})
}

// adminSupaFor plays Supabase for one role-check RPC.
func adminSupaFor(t *testing.T, fn, answer string) (*httptest.Server, *[]string) {
	var calls []string
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		b, _ := io.ReadAll(r.Body)
		calls = append(calls, r.URL.Path+" "+string(b))
		if r.URL.Path != "/rest/v1/rpc/"+fn {
			w.WriteHeader(404)
			return
		}
		if strings.HasPrefix(r.Header.Get("Authorization"), "Bearer expired") {
			w.WriteHeader(401)
			return
		}
		w.Write([]byte(answer))
	}))
	t.Cleanup(srv.Close)
	return srv, &calls
}

func trainDelete(e bEnv, body, bearer string) *httptest.ResponseRecorder {
	h := map[string]string{}
	if bearer != "" {
		h["Authorization"] = "Bearer " + bearer
	}
	return call(e.h, "POST", "/admin/v1/training/delete", body, h, "")
}

func TestTrainingDeleteOneAndAll(t *testing.T) {
	st := &fakeTrainStore{}
	e := trainAdminEnv(t, "true", st)
	one := `{"org_id":"` + orgUUID + `","project_id":"` + trainProj + `","request_id":"req_0123456789abcdef01234567"}`
	if rec := trainDelete(e, one, fakeJWT(fbUser)); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"scope":"sample"`) {
		t.Fatal(rec.Code, rec.Body.String())
	}
	all := `{"org_id":"` + orgUUID + `","project_id":"` + trainProj + `"}`
	if rec := trainDelete(e, all, fakeJWT(fbUser)); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"scope":"project"`) {
		t.Fatal(rec.Code, rec.Body.String())
	}
	if len(st.calls) != 2 || st.calls[0] != [3]string{orgUUID, trainProj, "req_0123456789abcdef01234567"} || st.calls[1] != [3]string{orgUUID, trainProj, ""} {
		t.Fatalf("calls: %v", st.calls)
	}
}

func TestTrainingDeleteRefusals(t *testing.T) {
	good := `{"org_id":"` + orgUUID + `","project_id":"` + trainProj + `"}`
	for name, c := range map[string]struct {
		allowed, body, bearer string
		want                  int
	}{
		"no token":           {"true", good, "", 401},
		"expired token":      {"true", good, "expired", 401},
		"not owner or admin": {"false", good, fakeJWT(fbUser), 403},
		"bad org id":         {"true", `{"org_id":"x","project_id":"` + trainProj + `"}`, fakeJWT(fbUser), 400},
		"bad project id":     {"true", `{"org_id":"` + orgUUID + `","project_id":"'; DROP"}`, fakeJWT(fbUser), 400},
		"bad request id":     {"true", `{"org_id":"` + orgUUID + `","project_id":"` + trainProj + `","request_id":"1' OR '1'='1"}`, fakeJWT(fbUser), 400},
		"unknown field":      {"true", `{"org_id":"` + orgUUID + `","project_id":"` + trainProj + `","all":true}`, fakeJWT(fbUser), 400},
	} {
		st := &fakeTrainStore{}
		e := trainAdminEnv(t, c.allowed, st)
		if rec := trainDelete(e, c.body, c.bearer); rec.Code != c.want {
			t.Errorf("%s: status %d, want %d (%s)", name, rec.Code, c.want, rec.Body.String())
		}
		if len(st.calls) != 0 {
			t.Errorf("%s: nothing may be deleted, got %v", name, st.calls)
		}
	}
}

func TestTrainingDeleteStoreDownAnd503WithoutStore(t *testing.T) {
	good := `{"org_id":"` + orgUUID + `","project_id":"` + trainProj + `"}`
	e := trainAdminEnv(t, "true", &fakeTrainStore{err: errors.New("clickhouse down")})
	if rec := trainDelete(e, good, fakeJWT(fbUser)); rec.Code != 503 {
		t.Fatalf("store error: %d", rec.Code)
	}
	srv, _ := adminSupaFor(t, "can_manage_training", "true")
	e2 := newBudgetEnv(t, bkey(nil), func(d *Deps) { d.Admin = &AdminConfig{SupabaseURL: srv.URL, PublishableKey: "pub", ServiceKey: "svc"} })
	if rec := trainDelete(e2, good, fakeJWT(fbUser)); rec.Code != 503 {
		t.Fatalf("no store configured: %d", rec.Code)
	}
}
