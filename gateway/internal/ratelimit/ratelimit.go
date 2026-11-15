// Package ratelimit implements per-key request and token limits as token buckets in Redis.
//
// Each check is ONE Lua script call, so it is atomic across any number of gateway instances, and
// the clock is Redis's own TIME (no skew between instances). A bucket holds up to `limit` units
// and refills continuously at limit/60 per second, so a key can burst up to its per-minute limit
// but never exceed it on average, and a 429 can say exactly how long to wait.
package ratelimit

import (
	"context"
	"fmt"
	"math"
	"time"

	"github.com/redis/go-redis/v9"
)

// Result is the outcome of taking units from a bucket.
type Result struct {
	Allowed    bool
	RetryAfter time.Duration // when !Allowed: how long until enough units have refilled
	Remaining  int64         // units left after the call (never negative)
	Limit      int64
}

// Limiter is what the gateway needs; *Redis implements it.
type Limiter interface {
	// Take removes cost units from the bucket for key (limit units per minute). cost is clamped to the
	// bucket size so one oversized request can still be admitted when the bucket is full.
	Take(ctx context.Context, key string, limitPerMinute, cost int64) (Result, error)
	// Adjust corrects an earlier Take once the real amount is known: a positive delta consumes more
	// (the bucket may go into debt, floored at -limit), a negative delta refunds (capped at the limit).
	Adjust(ctx context.Context, key string, limitPerMinute, delta int64) error
}

// Redis is the production Limiter.
type Redis struct {
	rdb    *redis.Client
	prefix string
}

func NewRedis(rdb *redis.Client) *Redis { return &Redis{rdb: rdb, prefix: "gw:rl:"} }

// KEYS[1] bucket; ARGV: capacity, refill per ms, cost.  Returns {allowed, retry_ms, remaining}.
var takeScript = redis.NewScript(`
local cap = tonumber(ARGV[1]); local rate = tonumber(ARGV[2]); local cost = tonumber(ARGV[3])
local t = redis.call('TIME'); local now = t[1] * 1000 + math.floor(t[2] / 1000)
local d = redis.call('HMGET', KEYS[1], 'tok', 'ts')
local tok = tonumber(d[1]); local ts = tonumber(d[2])
if tok == nil then tok = cap; ts = now end
tok = math.min(cap, tok + math.max(0, now - ts) * rate)
local allowed = 0; local retry = 0
if cost > cap then cost = cap end
if tok >= cost then tok = tok - cost; allowed = 1 else retry = math.ceil((cost - tok) / rate) end
redis.call('HSET', KEYS[1], 'tok', tostring(tok), 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(2 * cap / rate) + 1000)
return {allowed, retry, math.floor(math.max(tok, 0))}
`)

// KEYS[1] bucket; ARGV: capacity, refill per ms, delta (positive = consume more).
var adjustScript = redis.NewScript(`
local cap = tonumber(ARGV[1]); local rate = tonumber(ARGV[2]); local delta = tonumber(ARGV[3])
local t = redis.call('TIME'); local now = t[1] * 1000 + math.floor(t[2] / 1000)
local d = redis.call('HMGET', KEYS[1], 'tok', 'ts')
local tok = tonumber(d[1]); local ts = tonumber(d[2])
if tok == nil then tok = cap; ts = now end
tok = math.min(cap, tok + math.max(0, now - ts) * rate)
tok = math.max(-cap, math.min(cap, tok - delta))
redis.call('HSET', KEYS[1], 'tok', tostring(tok), 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(2 * cap / rate) + 1000)
return 1
`)

func (r *Redis) args(limit int64) (cap int64, perMs float64) { return limit, float64(limit) / 60000.0 }

func (r *Redis) Take(ctx context.Context, key string, limitPerMinute, cost int64) (Result, error) {
	if limitPerMinute <= 0 {
		return Result{Allowed: true, Limit: limitPerMinute}, nil
	}
	if cost < 0 {
		cost = 0
	}
	capacity, rate := r.args(limitPerMinute)
	out, err := takeScript.Run(ctx, r.rdb, []string{r.prefix + key}, capacity, fmt.Sprintf("%.10f", rate), cost).Int64Slice()
	if err != nil {
		return Result{}, err
	}
	if len(out) != 3 {
		return Result{}, fmt.Errorf("unexpected limiter reply %v", out)
	}
	res := Result{Allowed: out[0] == 1, Remaining: out[2], Limit: limitPerMinute}
	if !res.Allowed {
		res.RetryAfter = time.Duration(out[1]) * time.Millisecond
	}
	return res, nil
}

func (r *Redis) Adjust(ctx context.Context, key string, limitPerMinute, delta int64) error {
	if limitPerMinute <= 0 || delta == 0 {
		return nil
	}
	capacity, rate := r.args(limitPerMinute)
	return adjustScript.Run(ctx, r.rdb, []string{r.prefix + key}, capacity, fmt.Sprintf("%.10f", rate), delta).Err()
}

// RetryAfterSeconds renders a wait for the Retry-After header (whole seconds, at least 1).
func RetryAfterSeconds(d time.Duration) int { return max(1, int(math.Ceil(d.Seconds()))) }
