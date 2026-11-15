package budget

import (
	"context"
	"math/rand"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

var bg = context.Background()

func setup(t *testing.T) (*Redis, *miniredis.Miniredis, *redis.Client) {
	t.Helper()
	mr := miniredis.RunT(t)
	c := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	return NewRedis(c), mr, c
}

var t0 = time.Date(2026, 11, 14, 15, 30, 0, 0, time.UTC)

func reserve(t *testing.T, r *Redis, at time.Time, dl, ml, cost int64) Result {
	t.Helper()
	res, err := r.Reserve(bg, "k", at, dl, ml, cost)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func TestReserveWithinAndBeyondTheLimits(t *testing.T) {
	r, _, _ := setup(t)
	res := reserve(t, r, t0, NoLimit, Micros(10), Micros(4))
	if !res.Allowed || res.Totals.Monthly != Micros(4) || res.Totals.Daily != Micros(4) {
		t.Fatalf("%+v", res)
	}
	reserve(t, r, t0, NoLimit, Micros(10), Micros(5)) // 9 reserved
	res = reserve(t, r, t0, NoLimit, Micros(10), Micros(2))
	if res.Allowed || res.Breached != Monthly || res.Totals.Monthly != Micros(9) {
		t.Fatalf("9 + 2 > 10 is refused and nothing is added: %+v", res)
	}
	if res = reserve(t, r, t0, NoLimit, Micros(10), Micros(1)); !res.Allowed || res.Totals.Monthly != Micros(10) {
		t.Fatalf("exactly reaching the limit is allowed: %+v", res)
	}
	if res = reserve(t, r, t0, NoLimit, Micros(10), 1); res.Allowed {
		t.Fatal("one micro-dollar more is not")
	}
}

func TestDailyIsCheckedFirstAndZeroMeansFrozen(t *testing.T) {
	r, _, _ := setup(t)
	res := reserve(t, r, t0, Micros(1), Micros(100), Micros(2))
	if res.Allowed || res.Breached != Daily {
		t.Fatalf("%+v", res)
	}
	if res = reserve(t, r, t0, 0, NoLimit, 1); res.Allowed || res.Breached != Daily {
		t.Fatalf("a budget of exactly 0 refuses everything: %+v", res)
	}
	if res = reserve(t, r, t0, NoLimit, NoLimit, Micros(1000000)); !res.Allowed {
		t.Fatal("no limits = no refusal")
	}
	// a request estimated at $0 is fine while the budget has room, but never once it is exhausted
	// (the real cost of a "free" estimate cannot be known, so an exhausted budget blocks everything)
	fresh := func(key string, cost int64) Result {
		res, err := r.Reserve(bg, key, t0, Micros(5), Micros(5), cost)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	if !fresh("free-ok", 0).Allowed {
		t.Fatal("a free request with budget left is fine")
	}
	fresh("spent", Micros(5))
	if fresh("spent", 0).Allowed {
		t.Fatal("an exhausted budget refuses even a $0 estimate")
	}
}

func TestAdjustSettlesRefundsAndNeverGoesNegative(t *testing.T) {
	r, _, _ := setup(t)
	reserve(t, r, t0, NoLimit, Micros(10), Micros(3))    // estimate $3
	tot, _ := r.Adjust(bg, "k", t0, Micros(1)-Micros(3)) // real cost $1: refund $2
	if tot.Monthly != Micros(1) || tot.Daily != Micros(1) {
		t.Fatalf("%+v", tot)
	}
	tot, _ = r.Adjust(bg, "k", t0, Micros(4)) // real cost exceeded the estimate
	if tot.Monthly != Micros(5) {
		t.Fatalf("%+v", tot)
	}
	tot, _ = r.Adjust(bg, "k", t0, -Micros(100))
	if tot.Monthly != 0 || tot.Daily != 0 {
		t.Fatalf("refunds cannot push spend below zero: %+v", tot)
	}
	if tot, err := r.Adjust(bg, "k", t0, 0); err != nil || tot != (Totals{}) {
		t.Fatal("zero delta is a no-op")
	}
}

func TestPeriodsResetByNameNotByJob(t *testing.T) {
	r, mr, _ := setup(t)
	reserve(t, r, t0, Micros(5), Micros(20), Micros(5)) // the whole daily budget on Nov 14
	if reserve(t, r, t0, Micros(5), Micros(20), Micros(1)).Allowed {
		t.Fatal("daily budget used up")
	}
	nov15 := time.Date(2026, 11, 15, 0, 0, 0, 0, time.UTC) // exactly midnight UTC
	res := reserve(t, r, nov15, Micros(5), Micros(20), Micros(4))
	if !res.Allowed || res.Totals.Daily != Micros(4) || res.Totals.Monthly != Micros(9) {
		t.Fatalf("00:00 UTC: a fresh daily counter, the monthly one carries on: %+v", res)
	}
	if res = reserve(t, r, time.Date(2026, 11, 14, 23, 59, 59, 0, time.UTC), Micros(5), Micros(20), Micros(1)); res.Allowed {
		t.Fatal("one second before midnight is still the old day")
	}
	dec1 := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	if res = reserve(t, r, dec1, Micros(5), Micros(20), Micros(5)); !res.Allowed || res.Totals.Monthly != Micros(5) {
		t.Fatalf("the 1st: a fresh month: %+v", res)
	}
	// timezones never matter: 23:30 in UTC-8 on Nov 14 is Nov 15 UTC
	la := time.FixedZone("PST", -8*3600)
	reserve(t, r, time.Date(2026, 11, 14, 23, 30, 0, 0, la), Micros(5), Micros(20), Micros(1))
	if ttl := mr.TTL("gw:spend:k:d:20261114"); ttl <= 0 {
		t.Fatalf("counters expire on their own: %v", ttl)
	}
	if got := dayKey("k", time.Date(2026, 11, 14, 23, 30, 0, 0, la)); got != "gw:spend:k:d:20261115" {
		t.Fatalf("periods are UTC: %s", got)
	}
}

func TestLateSettlementLandsInTheReservationsPeriod(t *testing.T) {
	r, _, _ := setup(t)
	late := time.Date(2026, 11, 14, 23, 59, 50, 0, time.UTC)
	reserve(t, r, late, Micros(10), NoLimit, Micros(3))
	// a long stream finishes after midnight but settles against the day it started in
	if tot, _ := r.Adjust(bg, "k", late, Micros(1)-Micros(3)); tot.Daily != Micros(1) {
		t.Fatalf("%+v", tot)
	}
	next := time.Date(2026, 11, 15, 0, 0, 5, 0, time.UTC)
	if res := reserve(t, r, next, Micros(10), NoLimit, Micros(10)); !res.Allowed {
		t.Fatalf("the new day was not touched by the old day's settlement: %+v", res)
	}
}

func TestPeriodBoundaries(t *testing.T) {
	if got := NextDay(t0); !got.Equal(time.Date(2026, 11, 15, 0, 0, 0, 0, time.UTC)) {
		t.Errorf("%v", got)
	}
	if got := NextMonth(time.Date(2026, 12, 31, 23, 0, 0, 0, time.UTC)); !got.Equal(time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)) {
		t.Errorf("december rolls the year: %v", got)
	}
	if got := NextDay(time.Date(2026, 2, 28, 12, 0, 0, 0, time.UTC)); !got.Equal(time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)) {
		t.Errorf("february: %v", got)
	}
	if Micros(0.0000005) != 1 || Micros(0.000001) != 1 || USD(2500000) != 2.5 {
		t.Error("conversions")
	}
}

// The acceptance test: parallel requests cannot overspend beyond the reservation margin.
func TestParallelRequestsCannotOverspendBeyondTheMargin(t *testing.T) {
	r, _, _ := setup(t)
	const limit = 10_000_000   // $10
	const estimate = 1_000_000 // each request reserves $1
	var admitted atomic.Int64
	var wg sync.WaitGroup
	for i := 0; i < 200; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if res, err := r.Reserve(bg, "k", t0, NoLimit, limit, estimate); err == nil && res.Allowed {
				admitted.Add(1)
			}
		}()
	}
	wg.Wait()
	if admitted.Load() != 10 {
		t.Fatalf("200 simultaneous $1 reservations against a $10 budget: exactly 10 may pass, got %d (check+reserve must be atomic)", admitted.Load())
	}
}

func TestOverspendIsBoundedByTheEstimationErrorOfWhatIsInFlight(t *testing.T) {
	// Waves of parallel requests. Each reserves an estimate; the REAL cost differs (sometimes higher).
	// Settled spend may exceed the limit only by the under-estimation of requests that were in flight together.
	r, _, _ := setup(t)
	const limit = int64(10_000_000)
	const estimate = int64(1_000_000)
	const maxRealCost = int64(1_500_000) // worst case: 50% above the estimate
	rng := rand.New(rand.NewSource(1))
	var mu sync.Mutex
	var settled int64
	for wave := 0; wave < 40; wave++ {
		var wg sync.WaitGroup
		for i := 0; i < 8; i++ {
			real := estimate/2 + rng.Int63n(maxRealCost-estimate/2)
			wg.Add(1)
			go func(real int64) {
				defer wg.Done()
				res, err := r.Reserve(bg, "k", t0, NoLimit, limit, estimate)
				if err != nil || !res.Allowed {
					return
				}
				r.Adjust(bg, "k", t0, real-estimate)
				mu.Lock()
				settled += real
				mu.Unlock()
			}(real)
		}
		wg.Wait()
	}
	// at most (limit/estimate) = 10 requests can be in flight at once, each at most 0.5 * estimate over
	margin := (limit / estimate) * (maxRealCost - estimate)
	if settled > limit+margin {
		t.Fatalf("settled spend %d exceeds the limit by more than the reservation margin %d", settled, margin)
	}
	if settled < limit/2 {
		t.Fatalf("the budget was barely used (%d): the test is not exercising anything", settled)
	}
	tot, _ := r.Adjust(bg, "k", t0, 0)
	_ = tot
	if res := reserve(t, r, t0, NoLimit, limit, estimate); res.Allowed && settled >= limit {
		t.Fatal("once real spend reached the limit, new requests are refused")
	}
}

func TestRedisFailureIsReported(t *testing.T) {
	r, mr, _ := setup(t)
	mr.Close()
	if _, err := r.Reserve(bg, "k", t0, NoLimit, Micros(1), 1); err == nil {
		t.Fatal("callers decide fail-open/closed; the store reports the error")
	}
	if _, err := r.Adjust(bg, "k", t0, 5); err == nil {
		t.Fatal("adjust reports too")
	}
}

func TestThresholdEventsFireOncePerPeriod(t *testing.T) {
	_, mr, c := setup(t)
	ev := NewRedisEvents(c)
	e := Event{Type: "budget.threshold", KeyID: "k1", KeyPrefix: "gw_live_ab12", OrgID: "o", ProjectID: "p", Period: Monthly, PeriodID: "202611", Threshold: 80, SpentUSD: 8.5, LimitUSD: 10}
	for i := 0; i < 5; i++ {
		if err := ev.Emit(bg, e); err != nil {
			t.Fatal(err)
		}
	}
	e100 := e
	e100.Threshold, e100.SpentUSD = 100, 10.01
	ev.Emit(bg, e100)
	eDaily := e
	eDaily.Period, eDaily.PeriodID = Daily, "20261114"
	ev.Emit(bg, eDaily)
	nextMonth := e
	nextMonth.PeriodID = "202612"
	ev.Emit(bg, nextMonth)
	msgs, err := c.XRange(bg, eventStream, "-", "+").Result()
	if err != nil || len(msgs) != 4 {
		t.Fatalf("one event per (key, period, threshold): 80%% monthly, 100%% monthly, 80%% daily, 80%% next month = 4, got %d %v", len(msgs), err)
	}
	v := msgs[0].Values
	if v["type"] != "budget.threshold" || v["key_id"] != "k1" || v["period"] != "monthly" || v["threshold"] != "80" || v["spent_usd"] != "8.500000" || v["limit_usd"] != "10.000000" || v["org_id"] != "o" {
		t.Fatalf("%v", v)
	}
	_ = mr
	if PeriodID(Daily, t0) != "20261114" || PeriodID(Monthly, t0) != "202611" {
		t.Error("period ids")
	}
}
