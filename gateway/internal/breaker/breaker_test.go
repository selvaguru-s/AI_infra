package breaker

import (
	"sync"
	"testing"
	"time"
)

func newB() (*Breaker, *time.Time) {
	b := New(DefaultConfig())
	now := time.Unix(1_700_000_000, 0)
	b.now = func() time.Time { return now }
	return b, &now
}

func fail(b *Breaker, key string, n int) {
	for i := 0; i < n; i++ {
		b.Allow(key)
		b.Failure(key)
	}
}

func TestOpensAfterFiveFailuresInThirtySeconds(t *testing.T) {
	b, now := newB()
	fail(b, "r", 4)
	if ok, _ := b.Allow("r"); !ok {
		t.Fatal("4 failures must not open the circuit")
	}
	b.Failure("r")
	ok, retry := b.Allow("r")
	if ok || retry != 60*time.Second {
		t.Fatalf("5th failure opens it for 60s: ok=%v retry=%v", ok, retry)
	}
	*now = now.Add(59 * time.Second)
	if ok, _ := b.Allow("r"); ok {
		t.Fatal("still open at 59s")
	}
}

func TestFailuresOutsideTheWindowDoNotCount(t *testing.T) {
	b, now := newB()
	fail(b, "r", 4)
	*now = now.Add(31 * time.Second) // the 4 old failures aged out
	fail(b, "r", 4)
	if ok, _ := b.Allow("r"); !ok {
		t.Fatal("old failures must not accumulate with new ones")
	}
	b.Failure("r") // 5 within the window now
	if ok, _ := b.Allow("r"); ok {
		t.Fatal("5 within 30s opens")
	}
}

func TestHalfOpenAllowsExactlyOneProbe(t *testing.T) {
	b, now := newB()
	fail(b, "r", 5)
	*now = now.Add(61 * time.Second)
	ok1, _ := b.Allow("r")
	ok2, _ := b.Allow("r")
	if !ok1 || ok2 {
		t.Fatalf("one probe only: first=%v second=%v", ok1, ok2)
	}
	b.Success("r") // probe succeeded: closed again
	for i := 0; i < 3; i++ {
		if ok, _ := b.Allow("r"); !ok {
			t.Fatal("closed after a successful probe")
		}
		b.Success("r")
	}
	// and the failure counter starts from zero
	fail(b, "r", 4)
	if ok, _ := b.Allow("r"); !ok {
		t.Fatal("counter must restart after closing")
	}
}

func TestFailedProbeReopensForAnotherPeriod(t *testing.T) {
	b, now := newB()
	fail(b, "r", 5)
	*now = now.Add(61 * time.Second)
	b.Allow("r")
	b.Failure("r") // probe failed
	ok, retry := b.Allow("r")
	if ok || retry != 60*time.Second {
		t.Fatalf("reopened for a full OpenFor: ok=%v retry=%v", ok, retry)
	}
	*now = now.Add(61 * time.Second)
	if ok, _ := b.Allow("r"); !ok {
		t.Fatal("next probe after another 60s")
	}
}

func TestNeutralReleasesTheProbeSlot(t *testing.T) {
	b, now := newB()
	fail(b, "r", 5)
	*now = now.Add(61 * time.Second)
	b.Allow("r")
	b.Neutral("r") // e.g. the client hung up mid-probe: no verdict
	if ok, _ := b.Allow("r"); !ok {
		t.Fatal("the probe slot must be reusable, or the route would stay dead forever")
	}
}

func TestRoutesAreIndependentAndSuccessResets(t *testing.T) {
	b, _ := newB()
	fail(b, "a", 5)
	if ok, _ := b.Allow("b"); !ok {
		t.Fatal("other routes are unaffected")
	}
	b.Success("b")
	fail(b, "c", 3)
	b.Success("c")
	fail(b, "c", 3)
	if ok, _ := b.Allow("c"); !ok {
		t.Fatal("a success clears earlier failures")
	}
}

func TestSnapshotAndCustomConfig(t *testing.T) {
	b := New(Config{Threshold: 2, Window: time.Second, OpenFor: time.Second})
	now := time.Unix(1_700_000_000, 0)
	b.now = func() time.Time { return now }
	fail(b, "x", 2)
	fail(b, "y", 1)
	var open, recent int
	for _, s := range b.Snapshot() {
		if s.Open {
			open++
		}
		recent += s.RecentFail
	}
	if open != 1 || recent != 1 {
		t.Fatalf("open=%d recent=%d", open, recent)
	}
	now = now.Add(2 * time.Second)
	for _, s := range b.Snapshot() {
		if s.Key == "x" && (s.Open || !s.HalfOpen) {
			t.Fatalf("x should be half-open: %+v", s)
		}
	}
	if d := New(Config{}); d.cfg != DefaultConfig() {
		t.Fatalf("zero config falls back to the spec defaults: %+v", d.cfg)
	}
}

func TestConcurrentUse(t *testing.T) {
	b := New(DefaultConfig())
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for j := 0; j < 100; j++ {
				if ok, _ := b.Allow("r"); ok {
					if (i+j)%3 == 0 {
						b.Failure("r")
					} else {
						b.Success("r")
					}
				}
				b.Snapshot()
			}
		}(i)
	}
	wg.Wait()
}
