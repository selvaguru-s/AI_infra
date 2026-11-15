package billing

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

type fixedSource struct {
	bal   int64
	err   error
	calls atomic.Int32
}

func (f *fixedSource) Balance(context.Context, string) (int64, error) {
	f.calls.Add(1)
	return f.bal, f.err
}

func newCredits(t *testing.T, bal int64) (*Credits, *fixedSource) {
	mr := miniredis.RunT(t)
	src := &fixedSource{bal: bal}
	return &Credits{RDB: redis.NewClient(&redis.Options{Addr: mr.Addr()}), Source: src}, src
}

var bg = context.Background()

func TestReserveHydratesOnceThenWorksFromRedis(t *testing.T) {
	c, src := newCredits(t, 10_000_000)
	r, err := c.Reserve(bg, "org", 3_000_000)
	if err != nil || !r.OK || r.Available != 7_000_000 {
		t.Fatalf("%+v %v", r, err)
	}
	c.Reserve(bg, "org", 1)
	if src.calls.Load() != 1 {
		t.Fatalf("the ledger is read once, not per request: %d", src.calls.Load())
	}
	if av, known, _ := c.Available(bg, "org"); !known || av != 7_000_000-1 {
		t.Fatalf("%d %v", av, known)
	}
}

func TestRefusesWhatDoesNotFitAndAnEmptyBalance(t *testing.T) {
	c, _ := newCredits(t, 1_000_000)
	if r, _ := c.Reserve(bg, "o", 1_000_001); r.OK || r.Available != 1_000_000 {
		t.Fatalf("%+v", r)
	}
	if r, _ := c.Reserve(bg, "o", 1_000_000); !r.OK || r.Available != 0 {
		t.Fatalf("exactly the balance fits: %+v", r)
	}
	if r, _ := c.Reserve(bg, "o", 0); r.OK {
		t.Fatal("nothing is left: even a free estimate is refused (a zero balance cannot start requests)")
	}
	z, _ := newCredits(t, 0)
	if r, _ := z.Reserve(bg, "zero", 5); r.OK {
		t.Fatal("zero balance")
	}
	neg, _ := newCredits(t, -50)
	if r, _ := neg.Reserve(bg, "neg", 1); r.OK {
		t.Fatal("a negative balance (usage posted after the fact) blocks new requests")
	}
}

func TestSettleChargesTheRealAmountAndRefundReleases(t *testing.T) {
	c, _ := newCredits(t, 10_000_000)
	c.Reserve(bg, "o", 4_000_000)
	if err := c.Settle(bg, "o", 4_000_000, 1_500_000); err != nil {
		t.Fatal(err)
	}
	if av, _, _ := c.Available(bg, "o"); av != 8_500_000 {
		t.Fatalf("reserved 4, charged 1.5: %d", av)
	}
	c.Reserve(bg, "o", 2_000_000)
	c.Refund(bg, "o", 2_000_000)
	if av, _, _ := c.Available(bg, "o"); av != 8_500_000 {
		t.Fatalf("a failed request costs nothing: %d", av)
	}
	c.Settle(bg, "o", 0, 0) // settling more than was reserved never makes `reserved` negative
	c.Settle(bg, "o", 9_000_000, 0)
	if av, _, _ := c.Available(bg, "o"); av != 8_500_000 {
		t.Fatalf("%d", av)
	}
}

func TestParallelReservationsCannotOverspend(t *testing.T) {
	c, _ := newCredits(t, 10_000_000)
	var ok atomic.Int64
	var wg sync.WaitGroup
	for i := 0; i < 200; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if r, err := c.Reserve(bg, "o", 1_000_000); err == nil && r.OK {
				ok.Add(1)
			}
		}()
	}
	wg.Wait()
	if ok.Load() != 10 {
		t.Fatalf("200 simultaneous $1 reservations against $10 admit exactly 10: %d", ok.Load())
	}
}

func TestFlushIsTwoPhaseAndSafeToRetry(t *testing.T) {
	c, _ := newCredits(t, 10_000_000)
	c.Reserve(bg, "o", 1_000_000)
	c.Settle(bg, "o", 1_000_000, 600_000)
	id, amt, err := c.BeginFlush(bg, "o", "flush-1")
	if err != nil || id != "flush-1" || amt != 600_000 {
		t.Fatalf("%q %d %v", id, amt, err)
	}
	// more usage arrives while the flush is in flight: it goes to `pending`, the in-flight amount stays untouched
	c.Reserve(bg, "o", 500_000)
	c.Settle(bg, "o", 500_000, 400_000)
	id2, amt2, _ := c.BeginFlush(bg, "o", "flush-2")
	if id2 != "flush-1" || amt2 != 600_000 {
		t.Fatalf("a retry returns the SAME id and amount until it is confirmed (so the ledger posting is idempotent): %q %d", id2, amt2)
	}
	if av, _, _ := c.Available(bg, "o"); av != 10_000_000-600_000-400_000 {
		t.Fatalf("available counts inflight + pending: %d", av)
	}
	// the ledger now says 10M - 0.6M = 9.4M
	if err := c.FinishFlush(bg, "o", "flush-1", 9_400_000); err != nil {
		t.Fatal(err)
	}
	if av, _, _ := c.Available(bg, "o"); av != 9_400_000-400_000 {
		t.Fatalf("after confirming, only the 0.4M still pending is held back: %d", av)
	}
	id3, amt3, _ := c.BeginFlush(bg, "o", "flush-3")
	if id3 != "flush-3" || amt3 != 400_000 {
		t.Fatalf("the next flush takes what accumulated: %q %d", id3, amt3)
	}
	if err := c.FinishFlush(bg, "o", "wrong-id", 1); err != nil {
		t.Fatal(err)
	}
	if id4, amt4, _ := c.BeginFlush(bg, "o", "x"); id4 != "flush-3" || amt4 != 400_000 {
		t.Fatalf("confirming with a wrong id changes nothing: %q %d", id4, amt4)
	}
	if id, amt, _ := func() (string, int64, error) { c2, _ := newCredits(t, 5); return c2.BeginFlush(bg, "idle", "z") }(); id != "" || amt != 0 {
		t.Fatalf("nothing pending: nothing to flush: %q %d", id, amt)
	}
}

func TestSetBalanceKeepsPendingAndReservations(t *testing.T) {
	c, _ := newCredits(t, 10_000_000)
	c.Reserve(bg, "o", 1_000_000)
	c.Settle(bg, "o", 1_000_000, 700_000)
	c.Reserve(bg, "o", 500_000)       // running
	c.SetBalance(bg, "o", 30_000_000) // a $20 top-up arrived
	if av, _, _ := c.Available(bg, "o"); av != 30_000_000-700_000-500_000 {
		t.Fatalf("a top-up must not forget usage or running requests: %d", av)
	}
}

func TestHydrationFailureIsAnErrorNotAFreePass(t *testing.T) {
	c, src := newCredits(t, 0)
	src.err = errors.New("supabase down")
	if _, err := c.Reserve(bg, "o", 1); err == nil {
		t.Fatal("the caller decides the policy (fail open or closed), never silently approves")
	}
	c2, _ := newCredits(t, 0)
	c2.Source = nil
	if _, err := c2.Reserve(bg, "o", 1); err == nil {
		t.Fatal("no source configured")
	}
	if orgs, _ := c.Orgs(bg); len(orgs) != 0 {
		t.Fatal("a failed hydration leaves no entry behind")
	}
}
