package server

import (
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
