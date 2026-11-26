package training

import (
	"context"
	"encoding/json"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	// Stream is the Redis stream of masked samples (its own stream: the request log stream never carries training text).
	Stream = "gw:training"
	// Group is the consumer group of the collector workers.
	Group    = "collectors"
	maxLen   = 200_000 // approximate cap: a stalled collector cannot grow Redis forever
	queueLen = 1_000
)

// Publisher queues masked samples and ships them to the stream in batches from a background goroutine. Put never blocks: a full
// queue or a dead Redis drops samples (counted, warned), never slows a request.
type Publisher struct {
	rdb     *redis.Client
	ch      chan Sample
	done    chan struct{}
	Dropped atomic.Int64
	Sent    atomic.Int64
}

func NewPublisher(rdb *redis.Client) *Publisher {
	p := &Publisher{rdb: rdb, ch: make(chan Sample, queueLen), done: make(chan struct{})}
	go p.run()
	return p
}

// Put is a non-blocking send; it reports whether the sample was queued.
func (p *Publisher) Put(s Sample) bool {
	select {
	case p.ch <- s:
		return true
	default:
		if n := p.Dropped.Add(1); n == 1 || n%1000 == 0 {
			slog.Warn("training sample queue full, dropping samples", "dropped_total", n)
		}
		return false
	}
}

// Close stops accepting work and flushes what is queued (bounded by ctx).
func (p *Publisher) Close(ctx context.Context) {
	close(p.ch)
	select {
	case <-p.done:
	case <-ctx.Done():
	}
}

func (p *Publisher) run() {
	defer close(p.done)
	batch := make([]Sample, 0, 50)
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	flush := func() {
		if len(batch) > 0 {
			p.ship(batch)
			batch = batch[:0]
		}
	}
	for {
		select {
		case s, ok := <-p.ch:
			if !ok {
				flush()
				return
			}
			if batch = append(batch, s); len(batch) >= 50 {
				flush()
			}
		case <-tick.C:
			flush()
		}
	}
}

func (p *Publisher) ship(batch []Sample) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	pipe := p.rdb.Pipeline()
	for _, s := range batch {
		raw, err := json.Marshal(s)
		if err != nil {
			continue
		}
		pipe.XAdd(ctx, &redis.XAddArgs{Stream: Stream, MaxLen: maxLen, Approx: true, Values: map[string]any{"d": raw}})
	}
	if _, err := pipe.Exec(ctx); err != nil {
		p.Dropped.Add(int64(len(batch)))
		slog.Warn("could not write training samples to Redis, dropped", "count", len(batch), "err", err)
		return
	}
	p.Sent.Add(int64(len(batch)))
}
