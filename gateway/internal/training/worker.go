package training

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

// Store writes a batch of samples. It must be idempotent for the same batch (a retry after a crash writes it again).
type Store interface {
	Write(ctx context.Context, samples []Sample) error
}

// ClickHouseStore writes into gateway.training_samples (one row per request; ReplacingMergeTree collapses duplicates).
type ClickHouseStore struct{ CH *reqlog.ClickHouse }

func (s ClickHouseStore) Write(ctx context.Context, samples []Sample) error {
	if len(samples) == 0 {
		return nil
	}
	rows := make([]map[string]any, len(samples))
	ids := make([]string, len(samples))
	for i, x := range samples {
		msgs, _ := json.Marshal(x.Messages)
		counts := x.MaskCounts
		if counts == nil {
			counts = map[string]int{}
		}
		rows[i] = map[string]any{
			"request_id": x.RequestID, "created_at": x.CreatedAt.UTC().Format("2006-01-02 15:04:05.000"), "org_id": x.OrgID, "project_id": x.ProjectID,
			"api": x.API, "stream": x.Stream, "model": x.Model, "provider": x.Provider, "use_case": x.UseCase, "prompt_hash": x.PromptHash,
			"system_hash": x.SystemHash, "prompt_tokens": max(x.PromptTokens, 0), "completion_tokens": max(x.CompletionTokens, 0),
			"messages": string(msgs), "answer": x.Answer, "mask_counts": counts,
		}
		ids[i] = x.RequestID
	}
	sum := sha256.Sum256([]byte(strings.Join(ids, "\x00")))
	return s.CH.InsertRows(ctx, "training_samples", hex.EncodeToString(sum[:16]), rows)
}

// Worker moves masked samples from the Redis stream into the Store. Run any number of copies; the consumer group splits the work.
// It acknowledges an entry only after the store accepted it and re-claims entries a crashed worker left pending (at-least-once).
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
		w.Batch = 100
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
		w.Consumer = "collector-1"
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
			slog.Warn("collector step failed, backing off", "err", err, "retry_in", backoff)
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
	samples := make([]Sample, 0, len(msgs))
	ids := make([]string, 0, len(msgs))
	var junk []string
	for _, m := range msgs {
		var s Sample
		raw, _ := m.Values["d"].(string)
		if json.Unmarshal([]byte(raw), &s) != nil || s.RequestID == "" || s.OrgID == "" {
			junk = append(junk, m.ID) // can never succeed: acknowledge and drop
			continue
		}
		samples = append(samples, s)
		ids = append(ids, m.ID)
	}
	if len(junk) > 0 {
		slog.Error("dropping unparseable training samples", "count", len(junk))
		w.RDB.XAck(ctx, Stream, w.Group, junk...)
	}
	if len(samples) == 0 {
		return len(msgs), nil
	}
	wctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if err := w.S.Write(wctx, samples); err != nil {
		if he, ok := err.(*reqlog.HTTPError); ok && he.Status >= 400 && he.Status < 500 && he.Status != 408 && he.Status != 429 {
			return 0, w.isolate(ctx, samples, ids, err) // a 4xx on a batch: find the poison rows one by one
		}
		return 0, err // left pending: re-claimed after MinIdle and retried
	}
	if err := w.RDB.XAck(ctx, Stream, w.Group, ids...).Err(); err != nil {
		return 0, err
	}
	return len(samples), nil
}

// isolate retries a rejected batch row by row so one bad sample cannot block the others forever. Rejections are believed to be poison
// rows only if OTHER rows of the same batch went through; if everything is rejected the problem is systemic (schema, config) and the
// data is kept for retry.
func (w *Worker) isolate(ctx context.Context, samples []Sample, ids []string, batchErr error) error {
	slog.Warn("batch rejected, retrying row by row", "err", batchErr)
	var firstErr error
	var rejected []int
	written := 0
	for i := range samples {
		err := w.S.Write(ctx, samples[i:i+1])
		if he, ok := err.(*reqlog.HTTPError); ok && he.Status >= 400 && he.Status < 500 && he.Status != 408 && he.Status != 429 {
			rejected = append(rejected, i)
			continue
		}
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		written++
		w.RDB.XAck(ctx, Stream, w.Group, ids[i])
	}
	if len(rejected) > 0 && written == 0 {
		slog.Error("every training sample of the batch is rejected, keeping them for retry (likely a schema or config problem)", "err", batchErr)
		return batchErr
	}
	for _, i := range rejected {
		slog.Error("dropping a training sample the store rejects", "request_id", samples[i].RequestID)
		w.RDB.XAck(ctx, Stream, w.Group, ids[i])
	}
	return firstErr
}
