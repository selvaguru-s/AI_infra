package routing

import (
	"context"
	"fmt"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func scoreServer(t *testing.T, calls *atomic.Int32, fail *atomic.Bool) *Scores {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("apikey") != "svc" || r.Header.Get("Authorization") != "Bearer svc" {
			t.Error("service key")
		}
		if fail != nil && fail.Load() {
			http.Error(w, "down", 500)
			return
		}
		q := r.URL.RawQuery
		switch {
		case strings.Contains(q, "org_id=is.null"):
			fmt.Fprint(w, `[{"model":"m1","task":"qa","quality":0.7},{"model":"m1","task":"general","quality":0.6},{"model":"m2","task":"general","quality":0.8}]`)
		case strings.Contains(q, "org_id=eq.org1"):
			fmt.Fprint(w, `[{"model":"m1","task":"qa","quality":0.9,"samples":60},{"model":"m2","task":"qa","quality":0.95,"samples":29},{"model":"m1","task":"code","quality":0.99,"samples":500}]`)
		default:
			fmt.Fprint(w, `[]`)
		}
	}))
	t.Cleanup(srv.Close)
	return &Scores{URL: srv.URL, Key: "svc", TTL: time.Minute}
}

func TestLookupUsesTenantDataOnlyWithEnoughSamples(t *testing.T) {
	var calls atomic.Int32
	s := scoreServer(t, &calls, nil)
	set := s.For(context.Background(), "org1")
	if q, ok := set.Lookup("m1", "qa"); !ok || q.Value != 0.9 || q.Samples != 60 || q.Source != "tenant" {
		t.Fatalf("60 samples: the tenant's blend: %+v", q)
	}
	if q, ok := set.Lookup("m2", "qa"); !ok || q.Source != "baseline" || q.Value != 0.8 { // 29 samples: not enough (D8); no qa baseline: general
		t.Fatalf("29 samples fall back to the baseline's general score: %+v", q)
	}
	if q, ok := set.Lookup("m1", "code"); !ok || q.Value != 0.99 { // 500 samples of its own on a task with no baseline row
		t.Fatalf("%+v", q)
	}
	if q, ok := set.Lookup("m1", "translation"); !ok || q.Value != 0.6 || q.Source != "baseline" {
		t.Fatalf("no row for the task: the model's general baseline: %+v", q)
	}
	if _, ok := set.Lookup("unknown", "qa"); ok {
		t.Fatal("no score at all")
	}
	if _, ok := (*ScoreSet)(nil).Lookup("m1", "qa"); ok {
		t.Fatal("nil set")
	}
	// another organization has none of org1's rows, only the baseline
	if q, _ := s.For(context.Background(), "org2").Lookup("m1", "qa"); q.Source != "baseline" || q.Value != 0.7 {
		t.Fatalf("%+v", q)
	}
}

func TestScoresAreCachedAndStaleOnError(t *testing.T) {
	var calls atomic.Int32
	var fail atomic.Bool
	s := scoreServer(t, &calls, &fail)
	now := time.Now()
	s.Now = func() time.Time { return now }
	s.For(context.Background(), "org1")
	n := calls.Load() // baseline + org
	s.For(context.Background(), "org1")
	s.For(context.Background(), "org1")
	if calls.Load() != n {
		t.Fatalf("cached: %d calls, want %d", calls.Load(), n)
	}
	now = now.Add(2 * time.Minute)
	fail.Store(true)
	set := s.For(context.Background(), "org1")
	if q, ok := set.Lookup("m1", "qa"); !ok || q.Value != 0.9 {
		t.Fatalf("a failing refresh keeps the previous rows: %+v %v", q, ok)
	}
	fail.Store(false)
	if calls.Load() <= n {
		t.Fatal("expired entries are refreshed")
	}
}

func TestScoresNeverWaitLongOnASlowOrDeadSource(t *testing.T) {
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { time.Sleep(2 * time.Second) }))
	defer slow.Close()
	s := &Scores{URL: slow.URL, Key: "k", Timeout: 100 * time.Millisecond}
	t0 := time.Now()
	set := s.For(context.Background(), "org1")
	if d := time.Since(t0); d > time.Second {
		t.Fatalf("waited %v", d)
	}
	if _, ok := set.Lookup("m1", "qa"); ok {
		t.Fatal("no data: nothing is scored")
	}
	dead := &Scores{URL: "http://127.0.0.1:1", Key: "k"}
	if _, ok := dead.For(context.Background(), "o").Lookup("m", "t"); ok {
		t.Fatal("dead source")
	}
}

func TestLatencyRefreshAndUnknownModels(t *testing.T) {
	var sql string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b := make([]byte, 4096)
		n, _ := r.Body.Read(b)
		sql = string(b[:n])
		if r.Header.Get("X-ClickHouse-User") != "u" {
			t.Error("user")
		}
		fmt.Fprint(w, `{"model":"fast","p95":240.5}`+"\n"+`{"model":"slow","p95":3100}`+"\n"+`{"model":"zero","p95":0}`+"\n")
	}))
	defer srv.Close()
	l := &Latency{CHURL: srv.URL, User: "u", Password: "p", Window: 30 * time.Minute, MinRequests: 5}
	if l.P95("fast") != 0 {
		t.Fatal("unknown before the first refresh")
	}
	if err := l.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	if l.P95("fast") != 240.5 || l.P95("slow") != 3100 || l.P95("zero") != 0 || l.P95("nope") != 0 {
		t.Fatalf("%v %v", l.P95("fast"), l.P95("slow"))
	}
	if !strings.Contains(sql, "INTERVAL 1800 SECOND") || !strings.Contains(sql, "count() >= 5") || !strings.Contains(sql, "status < 400") || !strings.Contains(sql, "'semantic'") {
		t.Fatalf("query: %s", sql)
	}
	if (*Latency)(nil).P95("x") != 0 {
		t.Fatal("nil")
	}
	bad := &Latency{CHURL: "http://127.0.0.1:1"}
	bad.Set(map[string]float64{"keep": 1})
	if bad.Refresh(context.Background()) == nil || bad.P95("keep") != 1 {
		t.Fatal("a failed refresh keeps the previous figures")
	}
}

func TestSessionKeysAreScoped(t *testing.T) {
	base := SessionKey("o1", "p1", "agent", "cost", "sess-1")
	for name, other := range map[string]string{
		"org": SessionKey("o2", "p1", "agent", "cost", "sess-1"), "project": SessionKey("o1", "p2", "agent", "cost", "sess-1"),
		"agent": SessionKey("o1", "p1", "other", "cost", "sess-1"), "goal": SessionKey("o1", "p1", "agent", "quality", "sess-1"), "session": SessionKey("o1", "p1", "agent", "cost", "sess-2"),
	} {
		if other == base {
			t.Errorf("a different %s must give a different key", name)
		}
	}
	if SessionKey("o1", "p1", "agent", "cost", "sess-1") != base || !strings.HasPrefix(base, "gw:auto:sess:") {
		t.Fatal("stable")
	}
	// fields cannot be shifted into each other
	if SessionKey("a", "bc", "", "", "") == SessionKey("ab", "c", "", "", "") {
		t.Fatal("separator")
	}
}

func TestRedisSessionsRenewAndSurviveARedisOutage(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	s := &RedisSessions{RDB: rdb}
	ctx := context.Background()
	if _, ok := s.Get(ctx, "k"); ok {
		t.Fatal("empty")
	}
	s.Set(ctx, "k", "gpt-5-mini")
	if ttl := mr.TTL("k"); ttl != SessionTTL {
		t.Fatalf("30 minutes: %v", ttl)
	}
	mr.FastForward(20 * time.Minute)
	if v, ok := s.Get(ctx, "k"); !ok || v != "gpt-5-mini" {
		t.Fatalf("%q %v", v, ok)
	}
	mr.FastForward(20 * time.Minute) // 40 minutes after Set, but 20 after the renewing read
	if _, ok := s.Get(ctx, "k"); !ok {
		t.Fatal("a request renews the session")
	}
	mr.FastForward(31 * time.Minute)
	if _, ok := s.Get(ctx, "k"); ok {
		t.Fatal("expires after 30 quiet minutes")
	}
	mr.Close() // Redis goes away: no panic, no error, just no stickiness
	if _, ok := s.Get(ctx, "k"); ok {
		t.Fatal("outage")
	}
	s.Set(ctx, "k", "x")
}
