package server

import (
	"context"
	"hash/fnv"
	"log/slog"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/usecase"
)

// UseCaseClassifier labels a finished request (module 3.11b); *usecase.Classifier satisfies it. nil = requests are not labelled.
type UseCaseClassifier interface {
	Classify(ctx context.Context, in usecase.Input) usecase.Result
}

const (
	maxClassifyBody = 1 << 20 // a larger request (long context, big images) is not labelled: parsing it is not worth it
	classifyTimeout = 600 * time.Millisecond
)

// classifyingSink sits in front of the real log sinks. A finished request is handed to a small pool of background workers, which label
// it (the label needs an embedding call) and THEN forward the record, so the request never waits for the classifier and the label
// still lands in the same log row. Requests that are not worth labelling pass straight through, and if the workers are busy the record
// is forwarded unlabelled instead of waiting: logging is never delayed or lost because of the classifier.
type classifyingSink struct {
	c       UseCaseClassifier
	next    []reqlog.Sink
	q       chan reqlog.Record
	pct     uint32 // share of eligible requests that are labelled, 1-100
	log     *slog.Logger
	Skipped atomic.Int64 // forwarded unlabelled because the queue was full
	Done    atomic.Int64 // labelled
}

func newClassifyingSink(c UseCaseClassifier, next []reqlog.Sink, workers, queue int, pct int, log *slog.Logger) *classifyingSink {
	if workers <= 0 {
		workers = 4
	}
	if queue <= 0 {
		queue = 512
	}
	if pct <= 0 || pct > 100 {
		pct = 100
	}
	s := &classifyingSink{c: c, next: next, q: make(chan reqlog.Record, queue), pct: uint32(pct), log: log}
	for i := 0; i < workers; i++ {
		go s.work()
	}
	return s
}

func (s *classifyingSink) forward(rec reqlog.Record) {
	rec.ClassifyBody = nil
	for _, n := range s.next {
		n.Emit(rec)
	}
}

// eligible: customer traffic that succeeded and still has its body. System-key traffic (playground, evaluations, monitors) is not
// customer demand, and failed requests would not tell us what the app is for.
func (s *classifyingSink) eligible(rec reqlog.Record) bool {
	if len(rec.ClassifyBody) == 0 || rec.UseCase != "" || rec.Status >= 400 || (rec.Source != "" && rec.Source != "app") {
		return false
	}
	if s.pct < 100 {
		h := fnv.New32a()
		_, _ = h.Write([]byte(rec.RequestID))
		return h.Sum32()%100 < s.pct
	}
	return true
}

func (s *classifyingSink) Emit(rec reqlog.Record) {
	if !s.eligible(rec) {
		s.forward(rec)
		return
	}
	select {
	case s.q <- rec:
	default:
		s.Skipped.Add(1)
		s.forward(rec)
	}
}

func (s *classifyingSink) work() {
	for rec := range s.q {
		s.one(rec)
	}
}

func (s *classifyingSink) one(rec reqlog.Record) {
	defer func() {
		if p := recover(); p != nil { // a bug in the classifier must never lose a log record
			if s.log != nil {
				s.log.Error("use-case classifier panicked", "panic", p)
			}
			s.forward(rec)
		}
	}()
	in := usecase.FromAPI(rec.API, rec.ClassifyBody)
	in.OrgID, in.SystemHash = rec.OrgID, rec.SystemHash
	ctx, cancel := context.WithTimeout(context.Background(), classifyTimeout)
	res := s.c.Classify(ctx, in)
	cancel()
	rec.UseCase, rec.Difficulty, rec.Language = res.UseCase, res.Difficulty, res.Language
	s.Done.Add(1)
	s.forward(rec)
}

// recClassifyBody keeps the request body on the log record until the classifier has run (it is dropped before the record is sent on).
func recClassifyBody(r *http.Request, body []byte) {
	if rec := recOf(r); rec != nil && len(body) > 0 && len(body) <= maxClassifyBody {
		rec.ClassifyBody = body
	}
}
