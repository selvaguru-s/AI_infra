package guard

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"strings"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

// Security events: one row per guardrail finding of a request (Phase 4 G4). They never hold the text that matched.
//
//	gateway (request path or background)  --Put-->  in-memory queue  --XADD-->  Redis stream gw:security  --securityworker-->  ClickHouse gateway.security_events
//
// Put never blocks: a full queue or a dead Redis drops events (counted, warned), never slows a request.
const (
	Stream   = "gw:security"
	Group    = "securityworkers"
	maxLen   = 500_000
	queueLen = 2_000
)

// Event is one finding, as stored.
type Event struct {
	RequestID string    `json:"request_id"`
	CreatedAt time.Time `json:"created_at"`
	OrgID     string    `json:"org_id"`
	ProjectID string    `json:"project_id"`
	KeyID     string    `json:"key_id"`
	API       string    `json:"api"`
	Model     string    `json:"model,omitempty"`
	Guardrail string    `json:"guardrail"`
	Source    string    `json:"source"`
	Label     string    `json:"label"`
	Action    string    `json:"action"`
	Stage     string    `json:"stage"`
	Count     int       `json:"count"`
	Score     float64   `json:"score"`
	LatencyMS float64   `json:"latency_ms"`
	// EndUserID (M5): the caller's own id for the person behind the request. ChunkHash (M6): a keyed hash of the text that was found, never the text.
	EndUserID string `json:"end_user_id,omitempty"`
	ChunkHash string `json:"chunk_hash,omitempty"`
}

// EventsOf turns the verdicts of one finished request into events.
func EventsOf(rec reqlog.Record, vs []reqlog.Verdict) []Event {
	out := make([]Event, 0, len(vs))
	for _, v := range vs {
		out = append(out, Event{RequestID: rec.RequestID, CreatedAt: rec.CreatedAt, OrgID: rec.OrgID, ProjectID: rec.ProjectID, KeyID: rec.KeyID, API: rec.API, Model: rec.Model,
			Guardrail: v.Guardrail, Source: v.Source, Label: v.Label, Action: v.Action, Stage: v.Stage, Count: v.Count, Score: v.Score, LatencyMS: v.LatencyMS, EndUserID: rec.EndUser, ChunkHash: v.ChunkHash})
	}
	return out
}

// Publisher queues events and ships them to the stream in batches from a background goroutine.
type Publisher struct {
	rdb     *redis.Client
	ch      chan Event
	done    chan struct{}
	Dropped atomic.Int64
	Sent    atomic.Int64
}

func NewPublisher(rdb *redis.Client) *Publisher {
	p := &Publisher{rdb: rdb, ch: make(chan Event, queueLen), done: make(chan struct{})}
	go p.run()
	return p
}

// Put is a non-blocking send; it reports whether the event was queued.
func (p *Publisher) Put(e Event) bool {
	select {
	case p.ch <- e:
		return true
	default:
		if n := p.Dropped.Add(1); n == 1 || n%1000 == 0 {
			slog.Warn("security event queue full, dropping events", "dropped_total", n)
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
	batch := make([]Event, 0, 100)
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
		case e, ok := <-p.ch:
			if !ok {
				flush()
				return
			}
			if batch = append(batch, e); len(batch) >= 100 {
				flush()
			}
		case <-tick.C:
			flush()
		}
	}
}

func (p *Publisher) ship(batch []Event) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	pipe := p.rdb.Pipeline()
	for _, e := range batch {
		raw, err := json.Marshal(e)
		if err != nil {
			continue
		}
		pipe.XAdd(ctx, &redis.XAddArgs{Stream: Stream, MaxLen: maxLen, Approx: true, Values: map[string]any{"d": raw}})
	}
	if _, err := pipe.Exec(ctx); err != nil {
		p.Dropped.Add(int64(len(batch)))
		slog.Warn("could not write security events to Redis, dropped", "count", len(batch), "err", err)
		return
	}
	p.Sent.Add(int64(len(batch)))
}

// Store writes a batch of events; it must be idempotent for the same batch (a retry after a crash writes it again).
type Store interface {
	Write(ctx context.Context, events []Event) error
}

// ClickHouseStore writes into gateway.security_events (ReplacingMergeTree collapses duplicates).
type ClickHouseStore struct{ CH *reqlog.ClickHouse }

func (s ClickHouseStore) Write(ctx context.Context, events []Event) error {
	if len(events) == 0 {
		return nil
	}
	rows := make([]map[string]any, len(events))
	ids := make([]string, len(events))
	for i, e := range events {
		rows[i] = map[string]any{
			"request_id": e.RequestID, "created_at": e.CreatedAt.UTC().Format("2006-01-02 15:04:05.000"), "org_id": e.OrgID, "project_id": e.ProjectID, "key_id": e.KeyID,
			"api": e.API, "model": e.Model, "guardrail": e.Guardrail, "source": e.Source, "label": e.Label, "action": e.Action, "stage": e.Stage,
			"count": max(e.Count, 0), "score": e.Score, "latency_ms": e.LatencyMS, "end_user_id": e.EndUserID, "chunk_hash": e.ChunkHash,
		}
		ids[i] = e.RequestID + "/" + e.Guardrail + "/" + e.Label + "/" + e.Stage
	}
	sum := sha256.Sum256([]byte(strings.Join(ids, "\x00")))
	return s.CH.InsertRows(ctx, "security_events", hex.EncodeToString(sum[:16]), rows)
}

// Worker moves events from the Redis stream into the Store. Run any number of copies; the consumer group splits the work. It acknowledges an
// entry only after the store accepted it and re-claims entries a crashed worker left pending (at-least-once). A batch the store rejects
// with a 4xx (a poison row) is dropped with an error in the log, so one bad event cannot block the rest.
type Worker struct {
	RDB      *redis.Client
	S        Store
	Group    string
	Consumer string
	Batch    int64
	Block    time.Duration
	MinIdle  time.Duration
}

func (w *Worker) defaults() {
	if w.Batch == 0 {
		w.Batch = 200
	}
	if w.Block == 0 {
		w.Block = 2 * time.Second
	}
	if w.MinIdle == 0 {
		w.MinIdle = 30 * time.Second
	}
	if w.Group == "" {
		w.Group = Group
	}
	if w.Consumer == "" {
		w.Consumer = "security-1"
	}
}

// Run processes the stream until ctx ends.
func (w *Worker) Run(ctx context.Context) error {
	w.defaults()
	if err := w.RDB.XGroupCreateMkStream(ctx, Stream, w.Group, "0").Err(); err != nil && !strings.HasPrefix(err.Error(), "BUSYGROUP") {
		return err
	}
	backoff := time.Second
	for ctx.Err() == nil {
		if _, err := w.Step(ctx); err != nil {
			slog.Warn("security worker step failed, backing off", "err", err, "retry_in", backoff)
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

// Step reads one batch (re-claimed pending entries first, then new ones), writes it and acknowledges it.
func (w *Worker) Step(ctx context.Context) (int, error) {
	w.defaults()
	msgs, _, err := w.RDB.XAutoClaim(ctx, &redis.XAutoClaimArgs{Stream: Stream, Group: w.Group, Consumer: w.Consumer, MinIdle: w.MinIdle, Start: "0", Count: w.Batch}).Result()
	if err != nil && err != redis.Nil {
		return 0, err
	}
	if len(msgs) == 0 {
		res, err := w.RDB.XReadGroup(ctx, &redis.XReadGroupArgs{Group: w.Group, Consumer: w.Consumer, Streams: []string{Stream, ">"}, Count: w.Batch, Block: w.Block}).Result()
		if err == redis.Nil {
			return 0, nil
		}
		if err != nil {
			if ctx.Err() != nil {
				return 0, nil
			}
			return 0, err
		}
		for _, s := range res {
			msgs = append(msgs, s.Messages...)
		}
	}
	events := make([]Event, 0, len(msgs))
	ids := make([]string, 0, len(msgs))
	var junk []string
	for _, m := range msgs {
		var e Event
		raw, _ := m.Values["d"].(string)
		if json.Unmarshal([]byte(raw), &e) != nil || e.RequestID == "" || e.OrgID == "" || e.Guardrail == "" {
			junk = append(junk, m.ID) // can never succeed: acknowledge and drop
			continue
		}
		events = append(events, e)
		ids = append(ids, m.ID)
	}
	if len(junk) > 0 {
		slog.Error("dropping unparseable security events", "count", len(junk))
		w.RDB.XAck(ctx, Stream, w.Group, junk...)
	}
	if len(events) == 0 {
		return len(msgs), nil
	}
	wctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if err := w.S.Write(wctx, events); err != nil {
		if he, ok := err.(*reqlog.HTTPError); ok && he.Status >= 400 && he.Status < 500 && he.Status != 408 && he.Status != 429 {
			slog.Error("dropping a batch of security events the store rejects", "count", len(events), "err", err)
			w.RDB.XAck(ctx, Stream, w.Group, ids...)
			return 0, nil
		}
		return 0, err // left pending: re-claimed after MinIdle and retried
	}
	if err := w.RDB.XAck(ctx, Stream, w.Group, ids...).Err(); err != nil {
		return 0, err
	}
	return len(events), nil
}
