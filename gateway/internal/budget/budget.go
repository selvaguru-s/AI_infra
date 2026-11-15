// Package budget tracks per-key spend and enforces daily/monthly USD budgets.
//
// Spend lives in Redis as integer micro-dollars (1 USD = 1,000,000), one counter per key per
// UTC period: gw:spend:<key>:d:YYYYMMDD and gw:spend:<key>:m:YYYYMM. Because the period is part of
// the counter's name, "resetting" at 00:00 UTC (or on the 1st) needs no job: the new period simply
// starts at zero and old counters expire on their own.
//
// A request first RESERVES its estimated cost atomically (one Lua call checks both limits against
// settled spend PLUS everything other requests have in flight, then adds the reservation), and
// afterwards the reservation is corrected to the real cost (or refunded on failure). So parallel
// requests cannot overspend by more than the estimation error of what is in flight.
package budget

import (
	"context"
	"fmt"
	"time"

	"github.com/redis/go-redis/v9"
)

type Period int

const (
	None Period = iota
	Daily
	Monthly
)

func (p Period) String() string {
	switch p {
	case Daily:
		return "daily"
	case Monthly:
		return "monthly"
	}
	return ""
}

// Micros converts USD to integer micro-dollars (rounding up so a limit is never exceeded by rounding).
func Micros(usd float64) int64 { return int64(usd*1e6 + 0.5) }
func USD(micros int64) float64 { return float64(micros) / 1e6 }

// NoLimit marks a period without a budget.
const NoLimit = -1

type Totals struct{ Daily, Monthly int64 } // micro-dollars, including in-flight reservations

type Result struct {
	Allowed  bool
	Breached Period // which budget refused it (daily is checked first)
	Totals   Totals
}

// Store is what the gateway needs; *Redis implements it.
type Store interface {
	// Reserve atomically adds cost to both counters unless that would exceed a limit (NoLimit = none).
	Reserve(ctx context.Context, keyID string, at time.Time, dailyLimit, monthlyLimit, cost int64) (Result, error)
	// Adjust corrects the counters of the period that contains `at` (negative delta = refund). Never below zero.
	Adjust(ctx context.Context, keyID string, at time.Time, delta int64) (Totals, error)
}

type Redis struct{ rdb *redis.Client }

func NewRedis(rdb *redis.Client) *Redis { return &Redis{rdb: rdb} }

func dayKey(keyID string, t time.Time) string {
	return "gw:spend:" + keyID + ":d:" + t.UTC().Format("20060102")
}
func monthKey(keyID string, t time.Time) string {
	return "gw:spend:" + keyID + ":m:" + t.UTC().Format("200601")
}

// DayStart / NextDay / NextMonth give the UTC boundaries (used for "resets at" messages).
func NextDay(t time.Time) time.Time {
	u := t.UTC()
	return time.Date(u.Year(), u.Month(), u.Day()+1, 0, 0, 0, 0, time.UTC)
}
func NextMonth(t time.Time) time.Time {
	u := t.UTC()
	return time.Date(u.Year(), u.Month()+1, 1, 0, 0, 0, 0, time.UTC)
}

// counters outlive their period by a day so late settlements (long streams) still land correctly
func ttls(t time.Time) (day, month int64) {
	return int64(NextDay(t).Sub(t.UTC()).Seconds()) + 86400, int64(NextMonth(t).Sub(t.UTC()).Seconds()) + 86400
}

// KEYS: day, month.  ARGV: dayLimit, monthLimit, cost, dayTTL, monthTTL.  -> {allowed, breached, day, month}
var reserveScript = redis.NewScript(`
local dl = tonumber(ARGV[1]); local ml = tonumber(ARGV[2]); local cost = tonumber(ARGV[3])
local d = tonumber(redis.call('GET', KEYS[1]) or '0'); local m = tonumber(redis.call('GET', KEYS[2]) or '0')
-- refuse when the cost would exceed the limit, or when the limit is already reached (a $0 estimate cannot sneak past a full budget)
if dl >= 0 and (d + cost > dl or d >= dl) then return {0, 1, d, m} end
if ml >= 0 and (m + cost > ml or m >= ml) then return {0, 2, d, m} end
if cost > 0 then
  d = redis.call('INCRBY', KEYS[1], cost); m = redis.call('INCRBY', KEYS[2], cost)
  redis.call('EXPIRE', KEYS[1], ARGV[4]); redis.call('EXPIRE', KEYS[2], ARGV[5])
end
return {1, 0, d, m}
`)

// KEYS: day, month.  ARGV: delta, dayTTL, monthTTL.  -> {day, month}
var adjustScript = redis.NewScript(`
local delta = tonumber(ARGV[1])
local d = redis.call('INCRBY', KEYS[1], delta); local m = redis.call('INCRBY', KEYS[2], delta)
if d < 0 then redis.call('SET', KEYS[1], 0); d = 0 end
if m < 0 then redis.call('SET', KEYS[2], 0); m = 0 end
redis.call('EXPIRE', KEYS[1], ARGV[2]); redis.call('EXPIRE', KEYS[2], ARGV[3])
return {d, m}
`)

func (r *Redis) Reserve(ctx context.Context, keyID string, at time.Time, dailyLimit, monthlyLimit, cost int64) (Result, error) {
	if cost < 0 {
		cost = 0
	}
	dt, mt := ttls(at)
	out, err := reserveScript.Run(ctx, r.rdb, []string{dayKey(keyID, at), monthKey(keyID, at)}, dailyLimit, monthlyLimit, cost, dt, mt).Int64Slice()
	if err != nil {
		return Result{}, err
	}
	if len(out) != 4 {
		return Result{}, fmt.Errorf("unexpected budget reply %v", out)
	}
	return Result{Allowed: out[0] == 1, Breached: Period(out[1]), Totals: Totals{Daily: out[2], Monthly: out[3]}}, nil
}

func (r *Redis) Adjust(ctx context.Context, keyID string, at time.Time, delta int64) (Totals, error) {
	if delta == 0 {
		return Totals{}, nil
	}
	dt, mt := ttls(at)
	out, err := adjustScript.Run(ctx, r.rdb, []string{dayKey(keyID, at), monthKey(keyID, at)}, delta, dt, mt).Int64Slice()
	if err != nil {
		return Totals{}, err
	}
	if len(out) != 2 {
		return Totals{}, fmt.Errorf("unexpected budget reply %v", out)
	}
	return Totals{Daily: out[0], Monthly: out[1]}, nil
}

// ---------------------------------------------------------------- threshold events

// Event is published when spend crosses 80% or 100% of a budget (consumed by the alerts engine, 2.5).
type Event struct {
	Type      string // "budget.threshold"
	Scope     string // "key" (default) or "tag"
	Tag       string // for scope tag: "customer=acme"
	KeyID     string
	KeyPrefix string
	OrgID     string
	ProjectID string
	Period    Period
	PeriodID  string // 20261114 or 202611
	Threshold int    // 80 or 100
	SpentUSD  float64
	LimitUSD  float64
}

// Events publishes threshold events exactly once per key, period and threshold.
type Events interface {
	Emit(ctx context.Context, e Event) error
}

const eventStream = "gw:events"

type RedisEvents struct{ rdb *redis.Client }

func NewRedisEvents(rdb *redis.Client) *RedisEvents { return &RedisEvents{rdb: rdb} }

func (r *RedisEvents) Emit(ctx context.Context, e Event) error {
	dedupe := fmt.Sprintf("gw:evt:%s:%s:%s:%d", e.KeyID, e.Period, e.PeriodID, e.Threshold)
	first, err := r.rdb.SetNX(ctx, dedupe, 1, 40*24*time.Hour).Result()
	if err != nil || !first {
		return err
	}
	return r.rdb.XAdd(ctx, &redis.XAddArgs{Stream: eventStream, MaxLen: 10000, Approx: true, Values: map[string]any{
		"type": e.Type, "scope": scopeOrKey(e.Scope), "tag": e.Tag, "key_id": e.KeyID, "key_prefix": e.KeyPrefix, "org_id": e.OrgID, "project_id": e.ProjectID,
		"period": e.Period.String(), "period_id": e.PeriodID, "threshold": e.Threshold,
		"spent_usd": fmt.Sprintf("%.6f", e.SpentUSD), "limit_usd": fmt.Sprintf("%.6f", e.LimitUSD),
	}}).Err()
}

func scopeOrKey(s string) string {
	if s == "" {
		return "key"
	}
	return s
}

// PeriodID names the current period for event dedupe.
func PeriodID(p Period, t time.Time) string {
	if p == Daily {
		return t.UTC().Format("20060102")
	}
	return t.UTC().Format("200601")
}
