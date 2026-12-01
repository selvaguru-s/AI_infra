package secjudge

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/guard"
)

// Worker reads the queue (guard.JudgeStream) and hands each job to the Judge. A handled job is acknowledged AND DELETED from the stream, so its text does not
// stay in Redis; a job whose handling failed is acknowledged and deleted too (a second opinion is not worth a retry storm or a late answer) and counted.
// Entries nobody reads are trimmed by the queue itself after guard.JudgeTTL.
type Worker struct {
	RDB         *redis.Client
	J           *Judge
	Group       string
	Consumer    string
	Concurrency int
	Block       time.Duration
	Now         func() time.Time

	Counts [5]atomic.Int64 // judged, disabled, over_budget, unsure, failed
}

func (w *Worker) defaults() {
	if w.Group == "" {
		w.Group = guard.JudgeGroup
	}
	if w.Consumer == "" {
		w.Consumer = "judge-1"
	}
	if w.Concurrency <= 0 {
		w.Concurrency = 4
	}
	if w.Block == 0 {
		w.Block = 2 * time.Second
	}
}

func (w *Worker) count(o Outcome) {
	i := map[Outcome]int{Judged: 0, Disabled: 1, OverBudget: 2, Unsure: 3, Failed: 4}[o]
	w.Counts[i].Add(1)
}

// Run processes the queue until ctx ends.
func (w *Worker) Run(ctx context.Context) error {
	w.defaults()
	if err := w.RDB.XGroupCreateMkStream(ctx, guard.JudgeStream, w.Group, "0").Err(); err != nil && !strings.HasPrefix(err.Error(), "BUSYGROUP") {
		return err
	}
	backoff := time.Second
	for ctx.Err() == nil {
		if _, err := w.Step(ctx); err != nil {
			slog.Warn("security judge step failed, backing off", "err", err, "retry_in", backoff)
			select {
			case <-ctx.Done():
			case <-time.After(backoff):
			}
			backoff = min(backoff*2, 30*time.Second)
			continue
		}
		backoff = time.Second
	}
	return ctx.Err()
}

// Step reads one batch and handles it with up to Concurrency calls in flight. It returns how many jobs it handled.
func (w *Worker) Step(ctx context.Context) (int, error) {
	w.defaults()
	res, err := w.RDB.XReadGroup(ctx, &redis.XReadGroupArgs{Group: w.Group, Consumer: w.Consumer, Streams: []string{guard.JudgeStream, ">"}, Count: int64(w.Concurrency * 2), Block: w.Block}).Result()
	if err == redis.Nil {
		return 0, nil
	}
	if err != nil {
		if ctx.Err() != nil {
			return 0, nil
		}
		return 0, err
	}
	now := time.Now
	if w.Now != nil {
		now = w.Now
	}
	var wg sync.WaitGroup
	sem := make(chan struct{}, w.Concurrency)
	n := 0
	for _, s := range res {
		for _, m := range s.Messages {
			n++
			sem <- struct{}{}
			wg.Add(1)
			go func(m redis.XMessage) {
				defer func() { <-sem; wg.Done() }()
				w.one(ctx, m, now())
			}(m)
		}
	}
	wg.Wait()
	return n, nil
}

func (w *Worker) one(ctx context.Context, m redis.XMessage, now time.Time) {
	defer func() { // whatever happened, the text must not stay in Redis
		w.RDB.XAck(ctx, guard.JudgeStream, w.Group, m.ID)
		w.RDB.XDel(ctx, guard.JudgeStream, m.ID)
		if p := recover(); p != nil {
			slog.Error("security judge panicked", "panic", p)
			w.count(Failed)
		}
	}()
	raw, _ := m.Values["job"].(string)
	var job guard.JudgeJob
	if json.Unmarshal([]byte(raw), &job) != nil || job.RequestID == "" || job.OrgID == "" || job.ProjectID == "" || job.Text == "" {
		w.count(Failed)
		return
	}
	if age := now.Sub(streamTime(m.ID)); age > guard.JudgeTTL { // a stale job: the answer would arrive long after the finding was recorded
		w.count(Failed)
		return
	}
	o, err := w.J.Handle(ctx, job)
	if err != nil {
		slog.Warn("security second opinion failed", "request_id", job.RequestID, "err", err)
	}
	w.count(o)
}

// streamTime is the time encoded in a stream entry id ("1700000000000-0").
func streamTime(id string) time.Time {
	ms, _, _ := strings.Cut(id, "-")
	var n int64
	for _, c := range ms {
		if c < '0' || c > '9' {
			return time.Time{}
		}
		n = n*10 + int64(c-'0')
	}
	return time.UnixMilli(n)
}
