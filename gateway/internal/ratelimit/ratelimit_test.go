package ratelimit

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

func setup(t *testing.T) (*Redis, *miniredis.Miniredis, *time.Time) {
	t.Helper()
	mr := miniredis.RunT(t)
	now := time.Unix(1_700_000_000, 0)
	mr.SetTime(now)
	r := NewRedis(redis.NewClient(&redis.Options{Addr: mr.Addr()}))
	return r, mr, &now
}

func advance(mr *miniredis.Miniredis, now *time.Time, d time.Duration) {
	*now = now.Add(d)
	mr.SetTime(*now)
}

var bg = context.Background()

func take(t *testing.T, r *Redis, key string, limit, cost int64) Result {
	t.Helper()
	res, err := r.Take(bg, key, limit, cost)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func TestBurstUpToTheLimitThenBlocked(t *testing.T) {
	r, _, _ := setup(t)
	for i := 1; i <= 5; i++ {
		res := take(t, r, "k", 5, 1)
		if !res.Allowed || res.Remaining != int64(5-i) || res.Limit != 5 {
			t.Fatalf("request %d: %+v", i, res)
		}
	}
	res := take(t, r, "k", 5, 1)
	if res.Allowed || res.Remaining != 0 {
		t.Fatalf("the 6th request in the same instant is refused: %+v", res)
	}
	if res.RetryAfter < 11*time.Second || res.RetryAfter > 13*time.Second { // 5/min => one unit per 12s
		t.Fatalf("RetryAfter should be ~12s, got %v", res.RetryAfter)
	}
}

func TestRefillsContinuously(t *testing.T) {
	r, mr, now := setup(t)
	for i := 0; i < 60; i++ {
		take(t, r, "k", 60, 1) // drain: 60 per minute = 1 per second
	}
	if take(t, r, "k", 60, 1).Allowed {
		t.Fatal("drained")
	}
	advance(mr, now, 3*time.Second)
	for i := 0; i < 3; i++ {
		if res := take(t, r, "k", 60, 1); !res.Allowed {
			t.Fatalf("after 3s three units are back (request %d): %+v", i, res)
		}
	}
	if take(t, r, "k", 60, 1).Allowed {
		t.Fatal("but not a fourth")
	}
	advance(mr, now, 10*time.Minute) // long idle: capped at the limit, no unbounded banking
	ok := 0
	for i := 0; i < 100; i++ {
		if take(t, r, "k", 60, 1).Allowed {
			ok++
		}
	}
	if ok != 60 {
		t.Fatalf("a long idle period never banks more than one full bucket: %d", ok)
	}
}

func TestLargeCostsAndTheRetryAfterForThem(t *testing.T) {
	r, _, _ := setup(t)
	if res := take(t, r, "t", 6000, 4000); !res.Allowed || res.Remaining != 2000 {
		t.Fatalf("%+v", res)
	}
	res := take(t, r, "t", 6000, 3000) // needs 1000 more; refill is 100/s
	if res.Allowed || res.RetryAfter < 9*time.Second || res.RetryAfter > 11*time.Second {
		t.Fatalf("wait for exactly the missing 1000 tokens (~10s): %+v", res)
	}
	// a single request bigger than the whole per-minute limit is clamped: admitted once the bucket is full
	r2, _, _ := setup(t)
	if res := take(t, r2, "big", 1000, 50000); !res.Allowed || res.Remaining != 0 {
		t.Fatalf("an oversized request must not be refused forever: %+v", res)
	}
	if res := take(t, r2, "big", 1000, 50000); res.Allowed {
		t.Fatal("it consumed the whole bucket")
	}
}

func TestAdjustRefundsAndDebits(t *testing.T) {
	r, mr, now := setup(t)
	take(t, r, "t", 10000, 4000)                            // reserved 4000, remaining 6000
	if err := r.Adjust(bg, "t", 10000, -3000); err != nil { // real usage was only 1000: refund 3000
		t.Fatal(err)
	}
	if res := take(t, r, "t", 10000, 0); res.Remaining != 9000 {
		t.Fatalf("refund: %+v", res)
	}
	if err := r.Adjust(bg, "t", 10000, 5000); err != nil { // real usage exceeded the estimate
		t.Fatal(err)
	}
	if res := take(t, r, "t", 10000, 0); res.Remaining != 4000 {
		t.Fatalf("debit: %+v", res)
	}
	r.Adjust(bg, "t", 10000, 500000) // a huge overshoot goes into debt, but only down to -limit
	res := take(t, r, "t", 10000, 1)
	if res.Allowed || res.RetryAfter > 70*time.Second {
		t.Fatalf("debt is floored: waiting longer than a minute-ish would lock a key for hours: %+v", res)
	}
	advance(mr, now, 90*time.Second)
	if !take(t, r, "t", 10000, 1).Allowed {
		t.Fatal("recovers after the floor has refilled")
	}
	r.Adjust(bg, "t", 10000, -999999) // refunds never exceed the limit
	if res := take(t, r, "t", 10000, 0); res.Remaining != 10000 {
		t.Fatalf("%+v", res)
	}
	if err := r.Adjust(bg, "t", 0, 5); err != nil || r.Adjust(bg, "t", 10, 0) != nil {
		t.Fatal("no-ops")
	}
}

func TestBucketsAreIndependent(t *testing.T) {
	r, _, _ := setup(t)
	take(t, r, "a:rpm", 1, 1)
	if take(t, r, "a:rpm", 1, 1).Allowed {
		t.Fatal("a is drained")
	}
	if !take(t, r, "b:rpm", 1, 1).Allowed || !take(t, r, "a:tpm", 1, 1).Allowed {
		t.Fatal("other keys and other limit types are independent")
	}
	if res := take(t, r, "zero", 0, 1); !res.Allowed {
		t.Fatal("limit 0 means unlimited here (the caller only calls Take when a limit is set)")
	}
}

func TestConcurrentTakesNeverExceedTheLimit(t *testing.T) {
	r, _, _ := setup(t)
	var allowed atomic.Int64
	var wg sync.WaitGroup
	for i := 0; i < 200; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if res, err := r.Take(bg, "race", 50, 1); err == nil && res.Allowed {
				allowed.Add(1)
			}
		}()
	}
	wg.Wait()
	if allowed.Load() != 50 {
		t.Fatalf("exactly 50 of 200 simultaneous requests may pass, got %d (the check-and-take must be atomic)", allowed.Load())
	}
}

func TestRedisFailureIsReported(t *testing.T) {
	r, mr, _ := setup(t)
	mr.Close()
	if _, err := r.Take(bg, "k", 5, 1); err == nil {
		t.Fatal("callers decide the policy (fail open); the limiter must report the error")
	}
}

func TestBucketExpiresWhenIdle(t *testing.T) {
	r, mr, _ := setup(t)
	take(t, r, "idle", 60, 1)
	if ttl := mr.TTL("gw:rl:idle"); ttl <= 0 || ttl > 5*time.Minute {
		t.Fatalf("idle buckets must expire on their own, ttl=%v", ttl)
	}
}

func TestRetryAfterSeconds(t *testing.T) {
	for d, want := range map[time.Duration]int{0: 1, time.Millisecond: 1, time.Second: 1, 1100 * time.Millisecond: 2, 12 * time.Second: 12} {
		if got := RetryAfterSeconds(d); got != want {
			t.Errorf("%v: %d want %d", d, got, want)
		}
	}
}
