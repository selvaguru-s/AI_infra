package keystore

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

type fakeSource struct {
	calls atomic.Int32
	mu    sync.Mutex
	info  *KeyInfo
	err   error
	delay time.Duration
}

func (f *fakeSource) Fetch(ctx context.Context, hash string) (*KeyInfo, error) {
	f.calls.Add(1)
	time.Sleep(f.delay)
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return nil, f.err
	}
	cp := *f.info
	return &cp, nil
}

func (f *fakeSource) set(info *KeyInfo, err error) {
	f.mu.Lock()
	f.info, f.err = info, err
	f.mu.Unlock()
}

type clock struct{ t atomic.Int64 }

func (c *clock) now() time.Time          { return time.Unix(0, c.t.Load()) }
func (c *clock) advance(d time.Duration) { c.t.Add(int64(d)) }

func setup(t *testing.T) (*Cache, *fakeSource, *clock, *miniredis.Miniredis) {
	t.Helper()
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	src := &fakeSource{info: &KeyInfo{ID: "k1", OrgID: "o1", ProjectID: "p1", Prefix: "gw_live_ab12"}}
	clk := &clock{}
	clk.t.Store(time.Now().UnixNano())
	c := NewCache(rdb, src, 60*time.Second, 30*time.Second, 24*time.Hour)
	c.now = clk.now
	return c, src, clk, mr
}

const h = "0000000000000000000000000000000000000000000000000000000000000001"

func TestCacheHitAvoidsSource(t *testing.T) {
	c, src, _, _ := setup(t)
	for i := 0; i < 5; i++ {
		info, err := c.Lookup(context.Background(), h)
		if err != nil || info.OrgID != "o1" {
			t.Fatalf("lookup %d: %v %+v", i, err, info)
		}
	}
	if n := src.calls.Load(); n != 1 {
		t.Fatalf("source called %d times, want 1", n)
	}
}

func TestRefreshAfterTTLPicksUpRevocation(t *testing.T) {
	c, src, clk, _ := setup(t)
	c.Lookup(context.Background(), h)
	now := clk.now()
	src.set(&KeyInfo{ID: "k1", OrgID: "o1", RevokedAt: &now}, nil)
	clk.advance(61 * time.Second)
	info, err := c.Lookup(context.Background(), h)
	if err != nil || info.RevokedAt == nil {
		t.Fatalf("expected refreshed revoked key, got %+v %v", info, err)
	}
}

func TestStaleServedWhenSourceDownAndBackoffAvoidsSlowRetries(t *testing.T) {
	c, src, clk, _ := setup(t)
	c.Lookup(context.Background(), h) // warm
	src.set(nil, errors.New("supabase down"))
	clk.advance(10 * time.Minute) // far past TTL
	for i := 0; i < 20; i++ {
		info, err := c.Lookup(context.Background(), h)
		if err != nil || info.OrgID != "o1" {
			t.Fatalf("expected stale entry, got %+v %v", info, err)
		}
	}
	if n := src.calls.Load(); n != 2 { // warm-up + exactly one failed refresh, then backoff
		t.Fatalf("source called %d times, want 2 (backoff should suppress retries)", n)
	}
	clk.advance(6 * time.Second) // backoff over -> retries once more
	c.Lookup(context.Background(), h)
	if n := src.calls.Load(); n != 3 {
		t.Fatalf("source called %d times after backoff, want 3", n)
	}
}

func TestSourceDownAndColdCacheIsUnavailable(t *testing.T) {
	c, src, _, _ := setup(t)
	src.set(nil, errors.New("supabase down"))
	if _, err := c.Lookup(context.Background(), h); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("want ErrUnavailable, got %v", err)
	}
}

func TestStaleBeyondMaxIsNotServed(t *testing.T) {
	c, src, clk, _ := setup(t)
	c.Lookup(context.Background(), h)
	src.set(nil, errors.New("down"))
	clk.advance(25 * time.Hour)
	if _, err := c.Lookup(context.Background(), h); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("want ErrUnavailable past stale max, got %v", err)
	}
}

func TestNegativeCaching(t *testing.T) {
	c, src, clk, _ := setup(t)
	src.set(nil, ErrNotFound)
	for i := 0; i < 5; i++ {
		if _, err := c.Lookup(context.Background(), h); !errors.Is(err, ErrNotFound) {
			t.Fatalf("want ErrNotFound, got %v", err)
		}
	}
	if n := src.calls.Load(); n != 1 {
		t.Fatalf("source called %d times for an unknown key, want 1", n)
	}
	clk.advance(31 * time.Second) // negative entry expired; the key now exists
	src.set(&KeyInfo{ID: "k1", OrgID: "o1"}, nil)
	if info, err := c.Lookup(context.Background(), h); err != nil || info.ID != "k1" {
		t.Fatalf("want key after negative TTL, got %+v %v", info, err)
	}
}

func TestDeletedKeyBecomesNotFoundEvenIfStaleExists(t *testing.T) {
	c, src, clk, _ := setup(t)
	c.Lookup(context.Background(), h)
	src.set(nil, ErrNotFound)
	clk.advance(2 * time.Minute)
	if _, err := c.Lookup(context.Background(), h); !errors.Is(err, ErrNotFound) {
		t.Fatalf("want ErrNotFound, got %v", err)
	}
}

func TestConcurrentMissesShareOneFetch(t *testing.T) {
	c, src, _, _ := setup(t)
	src.delay = 100 * time.Millisecond
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); c.Lookup(context.Background(), h) }()
	}
	wg.Wait()
	if n := src.calls.Load(); n != 1 {
		t.Fatalf("source called %d times for 50 concurrent lookups, want 1", n)
	}
}

func TestRedisDownFallsBackToSource(t *testing.T) {
	c, src, _, mr := setup(t)
	mr.Close()
	info, err := c.Lookup(context.Background(), h)
	if err != nil || info.OrgID != "o1" {
		t.Fatalf("want source fallback, got %+v %v", info, err)
	}
	if src.calls.Load() != 1 {
		t.Fatal("source should have been called")
	}
}

func TestSecretNeverStoredInRedis(t *testing.T) {
	c, _, _, mr := setup(t)
	c.Lookup(context.Background(), h)
	for _, k := range mr.Keys() {
		if k != "gw:key:"+h {
			t.Fatalf("unexpected redis key %q", k)
		}
	}
}

func TestValidate(t *testing.T) {
	now := time.Now()
	past, future := now.Add(-time.Hour), now.Add(time.Hour)
	cases := []struct {
		k   KeyInfo
		err error
	}{
		{KeyInfo{}, nil},
		{KeyInfo{ExpiresAt: &future}, nil},
		{KeyInfo{ExpiresAt: &past}, ErrExpired},
		{KeyInfo{RevokedAt: &past}, ErrRevoked},
		{KeyInfo{RevokedAt: &past, ExpiresAt: &past}, ErrRevoked},
	}
	for i, c := range cases {
		if err := c.k.Validate(now); !errors.Is(err, c.err) && err != c.err {
			t.Errorf("case %d: got %v want %v", i, err, c.err)
		}
	}
}

// The key cache keeps KeyInfo as JSON in Redis, so every field the request path needs must survive that round trip. CollectTraining
// was once tagged json:"-": the first request after a refresh saw it, every cache hit after that lost it (found by collect_e2e).
func TestCacheKeepsCollectTraining(t *testing.T) {
	c, src, _, _ := setup(t)
	src.set(&KeyInfo{ID: "k1", OrgID: "o1", CollectTraining: true}, nil)
	for i := 0; i < 3; i++ {
		info, err := c.Lookup(context.Background(), h)
		if err != nil || !info.CollectTraining {
			t.Fatalf("lookup %d (source calls %d): CollectTraining lost: %v %+v", i, src.calls.Load(), err, info)
		}
	}
	if n := src.calls.Load(); n != 1 {
		t.Fatalf("source called %d times, want 1 (the later lookups must be cache hits)", n)
	}
}

func TestCacheExpireForcesRefreshOnNextLookup(t *testing.T) {
	c, src, _, mr := setup(t)
	ctx := context.Background()
	if _, err := c.Lookup(ctx, h); err != nil {
		t.Fatal(err)
	}
	ttlBefore := mr.TTL(cacheKey(h))
	src.set(&KeyInfo{ID: "k1", OrgID: "o1", ProjectID: "p1", Prefix: "gw_live_ab12", IPAllowlist: []string{"127.0.0.1"}}, nil)
	if info, _ := c.Lookup(ctx, h); len(info.IPAllowlist) != 0 || src.calls.Load() != 1 {
		t.Fatalf("before Expire the fresh entry must be served from the cache (calls=%d)", src.calls.Load())
	}
	if err := c.Expire(ctx, h); err != nil {
		t.Fatal(err)
	}
	if mr.TTL(cacheKey(h)) != ttlBefore {
		t.Fatalf("Expire must keep the Redis TTL: %v -> %v", ttlBefore, mr.TTL(cacheKey(h)))
	}
	info, err := c.Lookup(ctx, h)
	if err != nil || src.calls.Load() != 2 || len(info.IPAllowlist) != 1 {
		t.Fatalf("after Expire the next lookup must re-read the source: calls=%d info=%+v err=%v", src.calls.Load(), info, err)
	}
}

func TestCacheExpireKeepsStaleFallback(t *testing.T) {
	c, src, _, _ := setup(t)
	ctx := context.Background()
	if _, err := c.Lookup(ctx, h); err != nil {
		t.Fatal(err)
	}
	_ = c.Expire(ctx, h)
	src.set(nil, errors.New("supabase down"))
	if info, err := c.Lookup(ctx, h); err != nil || info == nil || info.ID != "k1" {
		t.Fatalf("an expired entry must still be served stale while the source is down: %+v %v", info, err)
	}
}

func TestCacheExpireUnknownAndMissing(t *testing.T) {
	c, src, _, _ := setup(t)
	ctx := context.Background()
	if err := c.Expire(ctx, h); err != nil {
		t.Fatalf("expiring a key that is not cached is a no-op: %v", err)
	}
	src.set(nil, ErrNotFound)
	if _, err := c.Lookup(ctx, h); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	src.set(&KeyInfo{ID: "k1"}, nil)
	_ = c.Expire(ctx, h) // a "not found" entry (e.g. a brand-new key looked up too early) is re-checked too
	if info, err := c.Lookup(ctx, h); err != nil || info.ID != "k1" {
		t.Fatalf("an expired negative entry must be re-checked: %+v %v", info, err)
	}
}
