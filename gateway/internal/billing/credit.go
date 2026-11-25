package billing

import (
	"context"
	"fmt"
	"strconv"
	"strings"

	"github.com/redis/go-redis/v9"
)

// Credits is the request path's view of an org's prepaid balance. The SOURCE OF TRUTH is the Supabase ledger; this is a fast,
// atomic mirror in Redis (one hash per org):
//
//	sb        the ledger balance as last synced
//	pending   usage charged since the last flush (not yet in the ledger)
//	inflight  usage handed to a flush that is not confirmed yet (with inflight_id)
//	reserved  estimates of requests that are running right now
//
// available = sb - pending - inflight - reserved. A request reserves its estimate (refused if it does not fit), then settles to
// the real charge or refunds. A worker moves `pending` into the ledger in two phases (BeginFlush / FinishFlush) with an idempotency
// key, so a crash between "posted" and "confirmed" can never charge twice.
type Credits struct {
	RDB    *redis.Client
	Source BalanceSource // hydrates an org's `sb` the first time it is seen (or after Redis lost it)
}

type BalanceSource interface {
	Balance(ctx context.Context, org string) (int64, error)
}

type Reservation struct {
	OK        bool
	Available int64 // after the reservation when OK, otherwise what was available
}

func key(org string) string { return "gw:credit:" + org }

const reserveLua = `
local sb = redis.call('HGET', KEYS[1], 'sb')
if not sb then return {-1, 0} end
local avail = tonumber(sb) - tonumber(redis.call('HGET', KEYS[1], 'pending') or '0') - tonumber(redis.call('HGET', KEYS[1], 'inflight') or '0') - tonumber(redis.call('HGET', KEYS[1], 'reserved') or '0')
local est = tonumber(ARGV[1])
if avail >= est and avail > 0 then
  redis.call('HINCRBY', KEYS[1], 'reserved', est)
  return {1, avail - est}
end
return {0, avail}`

const settleLua = `
local reserved = tonumber(redis.call('HGET', KEYS[1], 'reserved') or '0') - tonumber(ARGV[1])
if reserved < 0 then reserved = 0 end
redis.call('HSET', KEYS[1], 'reserved', reserved)
if tonumber(ARGV[2]) > 0 then redis.call('HINCRBY', KEYS[1], 'pending', ARGV[2]) end
return 1`

const beginFlushLua = `
local inflight = tonumber(redis.call('HGET', KEYS[1], 'inflight') or '0')
if inflight > 0 then return {redis.call('HGET', KEYS[1], 'inflight_id'), inflight} end
local pending = tonumber(redis.call('HGET', KEYS[1], 'pending') or '0')
if pending <= 0 then return {'', 0} end
redis.call('HSET', KEYS[1], 'inflight', pending, 'inflight_id', ARGV[1], 'pending', 0)
return {ARGV[1], pending}`

const finishFlushLua = `
if redis.call('HGET', KEYS[1], 'inflight_id') == ARGV[1] then
  redis.call('HSET', KEYS[1], 'sb', ARGV[2], 'inflight', 0)
  redis.call('HDEL', KEYS[1], 'inflight_id')
  return 1
end
return 0`

func (c *Credits) run(ctx context.Context, script string, org string, args ...any) ([]any, error) {
	res, err := c.RDB.Eval(ctx, script, []string{key(org)}, args...).Result()
	if err != nil {
		return nil, err
	}
	arr, _ := res.([]any)
	return arr, nil
}

func asInt(v any) int64 {
	switch x := v.(type) {
	case int64:
		return x
	case string:
		n, _ := strconv.ParseInt(x, 10, 64)
		return n
	}
	return 0
}

// Reserve holds `est` micro-dollars for a running request.
func (c *Credits) Reserve(ctx context.Context, org string, est int64) (Reservation, error) {
	for attempt := 0; attempt < 2; attempt++ {
		arr, err := c.run(ctx, reserveLua, org, est)
		if err != nil {
			return Reservation{}, err
		}
		if len(arr) == 2 && asInt(arr[0]) >= 0 {
			return Reservation{OK: asInt(arr[0]) == 1, Available: asInt(arr[1])}, nil
		}
		// unknown org: read the ledger balance once and remember it (HSETNX: a concurrent hydration wins, no overwrite)
		if c.Source == nil {
			return Reservation{}, fmt.Errorf("credit balance unknown and no source configured")
		}
		bal, err := c.Source.Balance(ctx, org)
		if err != nil {
			return Reservation{}, fmt.Errorf("could not read the credit balance: %w", err)
		}
		if err := c.RDB.HSetNX(ctx, key(org), "sb", bal).Err(); err != nil {
			return Reservation{}, err
		}
	}
	return Reservation{}, fmt.Errorf("could not hydrate the credit balance")
}

// Settle replaces a reservation of est with the real charge.
func (c *Credits) Settle(ctx context.Context, org string, est, actual int64) error {
	_, err := c.run(ctx, settleLua, org, est, actual)
	return err
}

// Refund releases a reservation whose request cost nothing.
func (c *Credits) Refund(ctx context.Context, org string, est int64) error {
	_, err := c.run(ctx, settleLua, org, est, 0)
	return err
}

// SetBalance records a new ledger balance (after a top-up, a grant or a flush).
func (c *Credits) SetBalance(ctx context.Context, org string, sb int64) error {
	return c.RDB.HSet(ctx, key(org), "sb", sb).Err()
}

// Available returns the spendable balance; known=false when Redis has no entry for the org.
func (c *Credits) Available(ctx context.Context, org string) (avail int64, known bool, err error) {
	m, err := c.RDB.HGetAll(ctx, key(org)).Result()
	if err != nil {
		return 0, false, err
	}
	sb, ok := m["sb"]
	if !ok {
		return 0, false, nil
	}
	n := func(k string) int64 { v, _ := strconv.ParseInt(m[k], 10, 64); return v }
	s, _ := strconv.ParseInt(sb, 10, 64)
	return s - n("pending") - n("inflight") - n("reserved"), true, nil
}

// BeginFlush hands the pending usage to a flush. It returns the SAME (id, amount) until FinishFlush confirms it, which makes
// "post to the ledger with this id" safe to retry. amount == 0: nothing to flush.
func (c *Credits) BeginFlush(ctx context.Context, org, newID string) (id string, amount int64, err error) {
	arr, err := c.run(ctx, beginFlushLua, org, newID)
	if err != nil || len(arr) != 2 {
		return "", 0, err
	}
	s, _ := arr[0].(string)
	return s, asInt(arr[1]), nil
}

// FinishFlush confirms a posted flush and stores the ledger balance it produced.
func (c *Credits) FinishFlush(ctx context.Context, org, id string, newBalance int64) error {
	_, err := c.run(ctx, finishFlushLua, org, id, newBalance)
	return err
}

// Forget drops everything Redis holds about an organization (used when the org was deleted, so its usage can never be posted).
func (c *Credits) Forget(ctx context.Context, org string) error {
	return c.RDB.Del(ctx, key(org)).Err()
}

// Orgs lists the organizations this Redis knows about.
func (c *Credits) Orgs(ctx context.Context) ([]string, error) {
	var out []string
	iter := c.RDB.Scan(ctx, 0, "gw:credit:*", 200).Iterator()
	for iter.Next(ctx) {
		out = append(out, strings.TrimPrefix(iter.Val(), "gw:credit:"))
	}
	return out, iter.Err()
}
