package server

import (
	"log/slog"
	"net/http"
	"sync/atomic"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/mask"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/training"
)

// Training-data collection (Phase 5, F3). When a project has switched collection on (key.CollectTraining, read from the cached key),
// the request path does exactly two cheap things: it copies the request and the answer bytes onto the log record (capped), and for a
// stream it appends the bytes it already writes to the client. Everything else (parsing, masking, publishing) happens in
// trainingSink's background goroutines after the response is complete, and only MASKED samples leave the process.

// maxTrainBody caps each captured body. A bigger request or answer is not collected (a cut-off conversation would be a bad sample).
const maxTrainBody = 64 << 10

// TrainingPublisher receives masked samples; *training.Publisher satisfies it. Put must never block.
type TrainingPublisher interface {
	Put(training.Sample) bool
}

// trainAPI: the request formats that can become samples.
func trainAPI(r *http.Request) bool {
	switch logAPIs[r.URL.Path] {
	case "chat", "messages", "responses":
		return true
	}
	return false
}

// recTrainReq keeps a copy of the request body for collection, ONLY if the project switched it on.
func recTrainReq(r *http.Request, key *keystore.KeyInfo, body []byte) {
	if !key.CollectTraining || len(body) == 0 || len(body) > maxTrainBody || !trainAPI(r) {
		return
	}
	if rec := recOf(r); rec != nil {
		rec.TrainReq = append([]byte(nil), body...)
	}
}

// recTrainResp keeps a copy of a non-streamed answer for collection.
func recTrainResp(r *http.Request, key *keystore.KeyInfo, body []byte) {
	if !key.CollectTraining || len(body) == 0 || len(body) > maxTrainBody || !trainAPI(r) {
		return
	}
	if rec := recOf(r); rec != nil {
		rec.TrainResp = append([]byte(nil), body...)
	}
}

// trainBuf collects the bytes of a stream as the client received them, up to maxTrainBody (then it gives up: over = true).
type trainBuf struct {
	buf  []byte
	over bool
}

func (t *trainBuf) add(p []byte) {
	if t.over {
		return
	}
	if len(t.buf)+len(p) > maxTrainBody {
		t.over, t.buf = true, nil
		return
	}
	t.buf = append(t.buf, p...)
}

// trainingSink sits in front of the real log sinks. It ALWAYS forwards the record at once (logging is never delayed by training), with
// the captured bodies removed, and hands a copy of eligible requests to a small pool of background workers that build the masked
// sample. If the workers are busy the sample is dropped, never the log record and never a request.
type trainingSink struct {
	next    []reqlog.Sink
	pub     TrainingPublisher
	m       mask.Masker
	q       chan reqlog.Record
	log     *slog.Logger
	Dropped atomic.Int64 // eligible requests dropped because the queue was full
	Built   atomic.Int64 // samples handed to the publisher
	Skipped atomic.Int64 // eligible requests that did not make a clean sample (tools, truncated, ...)
}

func newTrainingSink(pub TrainingPublisher, m mask.Masker, next []reqlog.Sink, workers, queue int, log *slog.Logger) *trainingSink {
	if workers <= 0 {
		workers = 2
	}
	if queue <= 0 {
		queue = 256
	}
	if m == nil {
		m = mask.Basic{}
	}
	s := &trainingSink{next: next, pub: pub, m: m, q: make(chan reqlog.Record, queue), log: log}
	for i := 0; i < workers; i++ {
		go s.work()
	}
	return s
}

func (s *trainingSink) Emit(rec reqlog.Record) {
	eligible := training.Eligible(rec)
	var job reqlog.Record
	if eligible {
		job = rec // the queued copy keeps the bodies
	}
	rec.TrainReq, rec.TrainResp = nil, nil
	for _, n := range s.next {
		n.Emit(rec)
	}
	if !eligible {
		return
	}
	select {
	case s.q <- job:
	default:
		if n := s.Dropped.Add(1); n == 1 || n%1000 == 0 {
			s.log.Warn("training sample queue full, dropping samples", "dropped_total", n)
		}
	}
}

func (s *trainingSink) work() {
	for rec := range s.q {
		s.one(rec)
	}
}

func (s *trainingSink) one(rec reqlog.Record) {
	defer func() {
		if p := recover(); p != nil { // a bug here must never take the gateway down
			s.log.Error("training sample builder panicked", "panic", p)
		}
	}()
	sample, skip := training.FromRecord(s.m, rec)
	if skip != "" {
		s.Skipped.Add(1)
		return
	}
	if s.pub.Put(sample) {
		s.Built.Add(1)
	}
}
