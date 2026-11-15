package reqlog

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"time"

	"github.com/redis/go-redis/v9"
)

// Writer persists a batch. It must be idempotent per request_id.
type Writer interface {
	Write(ctx context.Context, recs []Record) error
}

// PostgREST writes to the Supabase `requests` table with the service key.
type PostgREST struct {
	URL, ServiceKey string
	HC              *http.Client
}

func (p *PostgREST) Write(ctx context.Context, recs []Record) error {
	body, err := json.Marshal(uniformRows(recs))
	if err != nil {
		return err
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, p.URL+"/rest/v1/requests?on_conflict=request_id", bytes.NewReader(body))
	req.Header.Set("apikey", p.ServiceKey)
	req.Header.Set("Authorization", "Bearer "+p.ServiceKey)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Prefer", "resolution=ignore-duplicates,return=minimal")
	hc := p.HC
	if hc == nil {
		hc = &http.Client{Timeout: 15 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return &HTTPError{Status: resp.StatusCode, Body: string(b)}
	}
	return nil
}

// columns of the requests table the worker fills. PostgREST bulk inserts require every object to
// carry the same keys, so absent values are sent as explicit nulls (and "" becomes null).
var columns = []string{"request_id", "created_at", "org_id", "project_id", "key_id", "key_prefix", "api", "stream", "model_requested", "model",
	"provider", "credential_source", "status", "error_code", "outcome", "cache", "prompt_tokens", "completion_tokens", "cached_tokens",
	"cache_creation_tokens", "cost_usd", "saved_cost_usd", "latency_ms", "ttft_ms", "attempts", "route_trail", "tags"}

func uniformRows(recs []Record) []map[string]any {
	out := make([]map[string]any, len(recs))
	for i, r := range recs {
		raw, _ := json.Marshal(r)
		var m map[string]any
		_ = json.Unmarshal(raw, &m)
		row := make(map[string]any, len(columns))
		for _, c := range columns {
			if v, ok := m[c]; ok && v != "" {
				row[c] = v
			} else {
				row[c] = nil
			}
		}
		out[i] = row
	}
	return out
}

// HTTPError lets the worker tell "retry later" (5xx/network) from "this data is bad" (4xx).
type HTTPError struct {
	Status int
	Body   string
}

func (e *HTTPError) Error() string { return fmt.Sprintf("postgrest %d: %s", e.Status, e.Body) }

type Worker struct {
	RDB      *redis.Client
	W        Writer
	Group    string // Redis consumer group: one per sink, so several sinks can each receive every record (default "logworkers")
	Consumer string
	Batch    int64
	Block    time.Duration
	MinIdle  time.Duration // pending entries idle longer than this are re-claimed (a worker died)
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
	if w.Consumer == "" {
		w.Consumer = "worker-1"
	}
	if w.Group == "" {
		w.Group = Group
	}
}

// Run processes the stream until ctx ends.
func (w *Worker) Run(ctx context.Context) error {
	w.defaults()
	if err := w.RDB.XGroupCreateMkStream(ctx, Stream, w.Group, "0").Err(); err != nil && !isBusyGroup(err) {
		return err
	}
	backoff := time.Second
	for ctx.Err() == nil {
		n, err := w.Step(ctx)
		switch {
		case err != nil:
			slog.Warn("log worker step failed, backing off", "err", err, "retry_in", backoff)
			select {
			case <-ctx.Done():
			case <-time.After(backoff):
			}
			backoff = min(backoff*2, 30*time.Second)
		default:
			backoff = time.Second
			_ = n
		}
	}
	return ctx.Err()
}

func isBusyGroup(err error) bool {
	return err != nil && len(err.Error()) >= 9 && err.Error()[:9] == "BUSYGROUP"
}

// Step reads one batch (reclaimed pending entries first, then new ones), writes it and acks.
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
	if len(msgs) == 0 {
		return 0, nil
	}
	recs := make([]Record, 0, len(msgs))
	ids := make([]string, 0, len(msgs))
	var junk []string
	for _, m := range msgs {
		var r Record
		raw, _ := m.Values["d"].(string)
		if json.Unmarshal([]byte(raw), &r) != nil || r.RequestID == "" {
			junk = append(junk, m.ID) // unparseable: ack and drop, it can never succeed
			continue
		}
		if r.Tags == nil {
			r.Tags = map[string]string{}
		}
		recs = append(recs, r)
		ids = append(ids, m.ID)
	}
	if len(junk) > 0 {
		slog.Error("dropping unparseable request log entries", "count", len(junk))
		w.RDB.XAck(ctx, Stream, w.Group, junk...)
	}
	if len(recs) == 0 {
		return len(msgs), nil
	}
	wctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if err := w.W.Write(wctx, recs); err != nil {
		if he, ok := err.(*HTTPError); ok && he.Status >= 400 && he.Status < 500 && he.Status != 408 && he.Status != 429 && len(recs) > 1 {
			return 0, w.isolate(ctx, recs, ids, err) // a 4xx on a batch: find the poison rows one by one
		}
		return 0, err // left pending: re-claimed after MinIdle and retried
	}
	if err := w.RDB.XAck(ctx, Stream, w.Group, ids...).Err(); err != nil {
		return 0, err
	}
	return len(recs), nil
}

// isolate retries a rejected batch row by row so one bad record cannot block the rest forever.
func (w *Worker) isolate(ctx context.Context, recs []Record, ids []string, batchErr error) error {
	slog.Warn("batch rejected, retrying row by row", "err", batchErr)
	var firstErr error
	var rejected []int
	written := 0
	for i := range recs {
		err := w.W.Write(ctx, recs[i:i+1])
		if he, ok := err.(*HTTPError); ok && he.Status >= 400 && he.Status < 500 {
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
	// Rejections are only believed to be poison rows if OTHER rows of the same batch went through. If
	// everything is rejected the problem is systemic (schema/config): keep the data and keep retrying.
	if len(rejected) > 0 && written == 0 {
		slog.Error("every record of the batch is rejected, keeping them for retry (likely a schema/config problem)", "err", batchErr)
		return batchErr
	}
	for _, i := range rejected {
		slog.Error("dropping a request log record Postgres rejects", "request_id", recs[i].RequestID)
		w.RDB.XAck(ctx, Stream, w.Group, ids[i])
	}
	return firstErr
}

// Read pages through the Postgres `requests` table (oldest first, keyset pagination) for the backfill.
func (p *PostgREST) Read(ctx context.Context, afterCreated, afterID string, limit int) ([]Record, error) {
	q := fmt.Sprintf("%s/rest/v1/requests?select=*&order=created_at.asc,request_id.asc&limit=%d", p.URL, limit)
	if afterID != "" {
		// (created_at, request_id) > (afterCreated, afterID)
		q += fmt.Sprintf("&or=(created_at.gt.%s,and(created_at.eq.%s,request_id.gt.%s))", afterCreated, afterCreated, afterID)
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, q, nil)
	req.Header.Set("apikey", p.ServiceKey)
	req.Header.Set("Authorization", "Bearer "+p.ServiceKey)
	hc := p.HC
	if hc == nil {
		hc = &http.Client{Timeout: 30 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, &HTTPError{Status: resp.StatusCode, Body: string(b)}
	}
	var recs []Record
	if err := json.NewDecoder(resp.Body).Decode(&recs); err != nil {
		return nil, err
	}
	return recs, nil
}

// Source is anything the backfill can page through.
type Source interface {
	Read(ctx context.Context, afterCreated, afterID string, limit int) ([]Record, error)
}

// Backfill copies every row of src into dst in batches and returns how many it copied. Re-running it is safe: the
// ClickHouse writer is idempotent (dedup token + ReplacingMergeTree).
func Backfill(ctx context.Context, src Source, dst Writer, batch int) (int, error) {
	total, afterCreated, afterID := 0, "", ""
	for {
		recs, err := src.Read(ctx, afterCreated, afterID, batch)
		if err != nil {
			return total, err
		}
		if len(recs) == 0 {
			return total, nil
		}
		if err := dst.Write(ctx, recs); err != nil {
			return total, err
		}
		total += len(recs)
		last := recs[len(recs)-1]
		afterCreated, afterID = last.CreatedAt.UTC().Format(time.RFC3339Nano), last.RequestID
		if len(recs) < batch {
			return total, nil
		}
	}
}
