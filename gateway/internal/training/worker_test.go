package training

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

type fakeStore struct {
	mu    sync.Mutex
	got   []string
	fail  error  // returned for every call while set
	badID string // a 400 for any batch that contains this request id
	calls int
}

func (f *fakeStore) Write(_ context.Context, ss []Sample) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if f.fail != nil {
		return f.fail
	}
	for _, s := range ss {
		if s.RequestID == f.badID {
			return &reqlog.HTTPError{Status: 400, Body: "bad row"}
		}
	}
	for _, s := range ss {
		f.got = append(f.got, s.RequestID)
	}
	return nil
}

func put(t *testing.T, rdb *redis.Client, id string) {
	t.Helper()
	raw, _ := json.Marshal(Sample{RequestID: id, OrgID: "o", ProjectID: "p", Answer: "a", Messages: []Message{{Role: "user", Content: "q"}}})
	if err := rdb.XAdd(context.Background(), &redis.XAddArgs{Stream: Stream, Values: map[string]any{"d": raw}}).Err(); err != nil {
		t.Fatal(err)
	}
}

func newWorker(t *testing.T, st Store) (*Worker, *redis.Client) {
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	w := &Worker{RDB: rdb, S: st, Block: 10 * time.Millisecond, MinIdle: time.Millisecond}
	if err := rdb.XGroupCreateMkStream(context.Background(), Stream, Group, "0").Err(); err != nil {
		t.Fatal(err)
	}
	return w, rdb
}

func pending(t *testing.T, rdb *redis.Client) int64 {
	p, err := rdb.XPending(context.Background(), Stream, Group).Result()
	if err != nil {
		t.Fatal(err)
	}
	return p.Count
}

func TestWorkerWritesAndAcks(t *testing.T) {
	st := &fakeStore{}
	w, rdb := newWorker(t, st)
	put(t, rdb, "a")
	put(t, rdb, "b")
	if n, err := w.Step(context.Background()); err != nil || n != 2 {
		t.Fatalf("%d %v", n, err)
	}
	if len(st.got) != 2 || pending(t, rdb) != 0 {
		t.Fatalf("written %v pending %d", st.got, pending(t, rdb))
	}
}

func TestWorkerKeepsEntriesWhenTheStoreIsDownAndRetries(t *testing.T) {
	st := &fakeStore{fail: errors.New("clickhouse down")}
	w, rdb := newWorker(t, st)
	put(t, rdb, "a")
	if _, err := w.Step(context.Background()); err == nil {
		t.Fatal("want the store error")
	}
	if pending(t, rdb) != 1 {
		t.Fatalf("the entry must stay pending, got %d", pending(t, rdb))
	}
	st.fail = nil
	time.Sleep(5 * time.Millisecond)
	if n, err := w.Step(context.Background()); err != nil || n != 1 {
		t.Fatalf("retry: %d %v", n, err)
	}
	if len(st.got) != 1 || pending(t, rdb) != 0 {
		t.Fatalf("written %v pending %d", st.got, pending(t, rdb))
	}
}

func TestWorkerIsolatesOnePoisonSampleAndDropsJunk(t *testing.T) {
	st := &fakeStore{badID: "bad"}
	w, rdb := newWorker(t, st)
	put(t, rdb, "a")
	put(t, rdb, "bad")
	put(t, rdb, "c")
	if err := rdb.XAdd(context.Background(), &redis.XAddArgs{Stream: Stream, Values: map[string]any{"d": "not json"}}).Err(); err != nil {
		t.Fatal(err)
	}
	_, _ = w.Step(context.Background())
	if len(st.got) != 2 || st.got[0] != "a" || st.got[1] != "c" {
		t.Fatalf("the good samples must be written: %v", st.got)
	}
	if pending(t, rdb) != 0 {
		t.Fatalf("poison and junk are acknowledged and dropped, pending %d", pending(t, rdb))
	}
}

func TestWorkerKeepsEverythingWhenEveryRowIsRejected(t *testing.T) {
	st := &fakeStore{fail: &reqlog.HTTPError{Status: 400, Body: "schema"}}
	w, rdb := newWorker(t, st)
	put(t, rdb, "a")
	put(t, rdb, "b")
	if _, err := w.Step(context.Background()); err == nil {
		t.Fatal("systemic rejection must be an error")
	}
	if pending(t, rdb) != 2 {
		t.Fatalf("nothing may be dropped when everything is rejected, pending %d", pending(t, rdb))
	}
}

func TestPublisherShipsToTheStream(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	p := NewPublisher(rdb)
	for i := 0; i < 3; i++ {
		if !p.Put(Sample{RequestID: string(rune('a' + i)), OrgID: "o"}) {
			t.Fatal("queue full")
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	p.Close(ctx)
	n, err := rdb.XLen(context.Background(), Stream).Result()
	if err != nil || n != 3 || p.Sent.Load() != 3 {
		t.Fatalf("stream length %d err %v sent %d", n, err, p.Sent.Load())
	}
}

func TestPublisherDropsWhenFullWithoutBlocking(t *testing.T) {
	rdb := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1"}) // nothing listens
	p := &Publisher{rdb: rdb, ch: make(chan Sample, 1), done: make(chan struct{})}
	if !p.Put(Sample{}) || p.Put(Sample{}) || p.Dropped.Load() != 1 {
		t.Fatalf("second put must be dropped, dropped=%d", p.Dropped.Load())
	}
}
