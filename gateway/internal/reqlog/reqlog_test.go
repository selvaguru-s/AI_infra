package reqlog

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

type memWriter struct {
	mu    sync.Mutex
	rows  map[string]Record
	calls int
	fail  error
	bad   map[string]bool // request ids Postgres "rejects" with a 4xx
}

func (m *memWriter) Write(_ context.Context, recs []Record) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls++
	if m.fail != nil {
		return m.fail
	}
	for _, r := range recs {
		if m.bad[r.RequestID] {
			return &HTTPError{Status: 400, Body: "bad row"}
		}
	}
	if m.rows == nil {
		m.rows = map[string]Record{}
	}
	for _, r := range recs {
		m.rows[r.RequestID] = r // idempotent by request_id
	}
	return nil
}
func (m *memWriter) count() int { m.mu.Lock(); defer m.mu.Unlock(); return len(m.rows) }

func setup(t *testing.T) (*redis.Client, *miniredis.Miniredis) {
	mr := miniredis.RunT(t)
	return redis.NewClient(&redis.Options{Addr: mr.Addr()}), mr
}

func rec(id string) Record {
	return Record{RequestID: id, CreatedAt: time.Now(), OrgID: "o", ProjectID: "p", KeyID: "k", KeyPrefix: "gw_live_x", API: "chat", Status: 200}
}

func add(t *testing.T, rdb *redis.Client, r Record) {
	raw, _ := json.Marshal(r)
	if err := rdb.XAdd(context.Background(), &redis.XAddArgs{Stream: Stream, Values: map[string]any{"d": raw}}).Err(); err != nil {
		t.Fatal(err)
	}
}

func newWorker(rdb *redis.Client, w Writer) *Worker {
	wk := &Worker{RDB: rdb, W: w, Block: 10 * time.Millisecond, MinIdle: 20 * time.Millisecond}
	wk.RDB.XGroupCreateMkStream(context.Background(), Stream, Group, "0")
	return wk
}

func pending(t *testing.T, rdb *redis.Client) int64 {
	p, err := rdb.XPending(context.Background(), Stream, Group).Result()
	if err != nil {
		t.Fatal(err)
	}
	return p.Count
}

func TestSinkShipsRecordsToTheStreamAndWorkerPersistsThemAll(t *testing.T) {
	rdb, _ := setup(t)
	s := NewRedisSink(rdb)
	for i := 0; i < 250; i++ {
		s.Emit(rec("req_" + string(rune('a'+i%26)) + time.Duration(i).String()))
	}
	s.Close(context.Background())
	if n, _ := rdb.XLen(context.Background(), Stream).Result(); n != 250 {
		t.Fatalf("all 250 reach the stream: %d", n)
	}
	w := &memWriter{}
	wk := newWorker(rdb, w)
	for i := 0; i < 10 && w.count() < 250; i++ {
		if _, err := wk.Step(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if w.count() != 250 || pending(t, rdb) != 0 {
		t.Fatalf("250 rows, nothing pending: rows=%d pending=%d", w.count(), pending(t, rdb))
	}
}

func TestEmitNeverBlocksAndDropsWhenRedisIsDown(t *testing.T) {
	rdb, mr := setup(t)
	mr.Close()
	s := NewRedisSink(rdb)
	start := time.Now()
	for i := 0; i < queueLen*2; i++ { // twice the queue: must neither block nor panic
		s.Emit(rec("x"))
	}
	if time.Since(start) > time.Second {
		t.Fatalf("Emit blocked: %v", time.Since(start))
	}
	s.Close(context.Background())
	if s.Dropped.Load() == 0 {
		t.Fatal("drops are counted")
	}
}

func TestWorkerRetriesAfterPostgresOutageWithoutLosingRecords(t *testing.T) {
	rdb, _ := setup(t)
	for i := 0; i < 5; i++ {
		add(t, rdb, rec("r"+string(rune('0'+i))))
	}
	w := &memWriter{fail: errors.New("postgres down")}
	wk := newWorker(rdb, w)
	if _, err := wk.Step(context.Background()); err == nil {
		t.Fatal("outage is reported")
	}
	if w.count() != 0 || pending(t, rdb) != 5 {
		t.Fatalf("nothing acked while Postgres is down: pending=%d", pending(t, rdb))
	}
	w.fail = nil
	time.Sleep(40 * time.Millisecond) // pending entries become re-claimable
	if _, err := wk.Step(context.Background()); err != nil {
		t.Fatal(err)
	}
	if w.count() != 5 || pending(t, rdb) != 0 {
		t.Fatalf("after recovery all 5 are written and acked: rows=%d pending=%d", w.count(), pending(t, rdb))
	}
}

func TestAnotherWorkerReclaimsWhatACrashedWorkerLeft(t *testing.T) {
	rdb, _ := setup(t)
	add(t, rdb, rec("crashed-1"))
	add(t, rdb, rec("crashed-2"))
	ctx := context.Background()
	rdb.XGroupCreateMkStream(ctx, Stream, Group, "0")
	// worker A reads and "dies" before writing/acking
	rdb.XReadGroup(ctx, &redis.XReadGroupArgs{Group: Group, Consumer: "A", Streams: []string{Stream, ">"}, Count: 10})
	time.Sleep(40 * time.Millisecond)
	w := &memWriter{}
	b := newWorker(rdb, w)
	b.Consumer = "B"
	if _, err := b.Step(ctx); err != nil {
		t.Fatal(err)
	}
	if w.count() != 2 || pending(t, rdb) != 0 {
		t.Fatalf("B finishes A's work: rows=%d pending=%d", w.count(), pending(t, rdb))
	}
}

func TestDuplicatesAreIdempotentAndJunkDoesNotBlockTheQueue(t *testing.T) {
	rdb, _ := setup(t)
	add(t, rdb, rec("dup"))
	add(t, rdb, rec("dup"))
	rdb.XAdd(context.Background(), &redis.XAddArgs{Stream: Stream, Values: map[string]any{"d": "not json"}})
	rdb.XAdd(context.Background(), &redis.XAddArgs{Stream: Stream, Values: map[string]any{"other": "field"}})
	add(t, rdb, rec("fine"))
	w := &memWriter{}
	wk := newWorker(rdb, w)
	if _, err := wk.Step(context.Background()); err != nil {
		t.Fatal(err)
	}
	if w.count() != 2 || pending(t, rdb) != 0 {
		t.Fatalf("dup collapses, junk is dropped, the rest lands: rows=%d pending=%d", w.count(), pending(t, rdb))
	}
}

func TestOnePoisonRowDoesNotBlockTheRestOfABatch(t *testing.T) {
	rdb, _ := setup(t)
	add(t, rdb, rec("ok1"))
	add(t, rdb, rec("poison"))
	add(t, rdb, rec("ok2"))
	w := &memWriter{bad: map[string]bool{"poison": true}}
	wk := newWorker(rdb, w)
	if _, err := wk.Step(context.Background()); err != nil {
		t.Fatalf("a rejected row is dropped, not retried forever: %v", err)
	}
	if w.count() != 2 || w.rows["ok1"].RequestID == "" || w.rows["ok2"].RequestID == "" || pending(t, rdb) != 0 {
		t.Fatalf("rows=%d pending=%d", w.count(), pending(t, rdb))
	}
}

func TestSystemicRejectionKeepsTheDataInsteadOfDroppingIt(t *testing.T) {
	rdb, _ := setup(t)
	add(t, rdb, rec("a"))
	add(t, rdb, rec("b"))
	w := &memWriter{bad: map[string]bool{"a": true, "b": true}} // e.g. a missing column: every row is rejected
	wk := newWorker(rdb, w)
	if _, err := wk.Step(context.Background()); err == nil {
		t.Fatal("reported")
	}
	if pending(t, rdb) != 2 {
		t.Fatalf("nothing is dropped when everything is rejected: pending=%d", pending(t, rdb))
	}
}

func TestPostgRESTRowsAreUniform(t *testing.T) {
	ttft := int64(5)
	rows := uniformRows([]Record{rec("a"), {RequestID: "b", Cache: "hit", TTFTMS: &ttft, Tags: map[string]string{"x": "y"}}})
	if len(rows[0]) != len(columns) || len(rows[1]) != len(columns) {
		t.Fatal("PostgREST requires identical keys in a bulk insert")
	}
	if rows[0]["cache"] != nil || rows[0]["model"] != nil || rows[0]["ttft_ms"] != nil || rows[1]["cache"] != "hit" || rows[1]["ttft_ms"] != float64(5) {
		t.Fatalf("empty -> null: %v %v", rows[0], rows[1])
	}
}

type memSource struct{ recs []Record }

func (m *memSource) Read(_ context.Context, afterCreated, afterID string, limit int) ([]Record, error) {
	var out []Record
	for _, r := range m.recs {
		if afterID != "" && !(r.CreatedAt.UTC().Format(time.RFC3339Nano) > afterCreated || (r.CreatedAt.UTC().Format(time.RFC3339Nano) == afterCreated && r.RequestID > afterID)) {
			continue
		}
		if out = append(out, r); len(out) == limit {
			break
		}
	}
	return out, nil
}

func TestBackfillCopiesEverythingInOrderAndIsRepeatable(t *testing.T) {
	base := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	src := &memSource{}
	for i := 0; i < 25; i++ {
		r := rec("r" + string(rune('a'+i)))
		r.CreatedAt = base.Add(time.Duration(i/5) * time.Second) // 5 rows share a timestamp: the keyset must not skip or repeat them
		src.recs = append(src.recs, r)
	}
	dst := &memWriter{}
	n, err := Backfill(context.Background(), src, dst, 7)
	if err != nil || n != 25 || dst.count() != 25 {
		t.Fatalf("%d %d %v", n, dst.count(), err)
	}
	n, err = Backfill(context.Background(), src, dst, 7) // second run: idempotent writer, same result
	if err != nil || n != 25 || dst.count() != 25 {
		t.Fatalf("%d %d %v", n, dst.count(), err)
	}
	dst.fail = errors.New("clickhouse down")
	if _, err := Backfill(context.Background(), src, dst, 7); err == nil {
		t.Fatal("a failing destination stops the backfill with an error")
	}
}

func TestTwoSinksWithTheirOwnGroupsEachReceiveEveryRecord(t *testing.T) {
	rdb, _ := setup(t)
	for i := 0; i < 5; i++ {
		add(t, rdb, rec("r"+string(rune('0'+i))))
	}
	pg, ch := &memWriter{}, &memWriter{}
	a := &Worker{RDB: rdb, W: pg, Group: "logworkers", Block: 10 * time.Millisecond}
	b := &Worker{RDB: rdb, W: ch, Group: "clickhouse", Block: 10 * time.Millisecond}
	for _, w := range []*Worker{a, b} {
		rdb.XGroupCreateMkStream(context.Background(), Stream, w.Group, "0")
		if _, err := w.Step(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if pg.count() != 5 || ch.count() != 5 {
		t.Fatalf("both sinks get all 5: pg=%d ch=%d", pg.count(), ch.count())
	}
}
