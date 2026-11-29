package keystore

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"
	"golang.org/x/sync/singleflight"
)

type entry struct {
	Info      *KeyInfo  `json:"info,omitempty"`
	Missing   bool      `json:"missing,omitempty"`
	FetchedAt time.Time `json:"fetched_at"`
}

// Cache is a Redis read-through cache in front of a Source.
//   - fresh entries (younger than TTL) are served from Redis without touching Supabase
//   - older entries trigger one refresh (singleflight); if Supabase is down the stale entry is
//     served for up to StaleMax, so a Supabase outage never blocks inference
//   - unknown keys are cached briefly (NegTTL) so junk keys cannot hammer Supabase
//   - if Redis itself is down we go straight to the Source
type Cache struct {
	rdb      *redis.Client
	src      Source
	ttl      time.Duration
	negTTL   time.Duration
	staleMax time.Duration
	timeout  time.Duration
	now      func() time.Time
	sf       singleflight.Group
	// after a failed fetch, serve stale entries without retrying the source until this time
	// (unix nanos), so an outage does not add the fetch timeout to every request
	failUntil atomic.Int64
}

const sourceBackoff = 5 * time.Second

func NewCache(rdb *redis.Client, src Source, ttl, negTTL, staleMax time.Duration) *Cache {
	return &Cache{rdb: rdb, src: src, ttl: ttl, negTTL: negTTL, staleMax: staleMax,
		timeout: 3 * time.Second, now: time.Now}
}

func cacheKey(hash string) string { return "gw:key:" + hash }

func (c *Cache) Lookup(ctx context.Context, hash string) (*KeyInfo, error) {
	ent := c.load(ctx, hash)
	if ent != nil {
		age := c.now().Sub(ent.FetchedAt)
		if ent.Missing && age < c.negTTL {
			return nil, ErrNotFound
		}
		if !ent.Missing && age < c.ttl {
			return ent.Info, nil
		}
	}
	if ent != nil && !ent.Missing && ent.Info != nil && c.now().UnixNano() < c.failUntil.Load() &&
		c.now().Sub(ent.FetchedAt) < c.staleMax {
		return ent.Info, nil
	}
	v, err, _ := c.sf.Do(hash, func() (any, error) { return c.refresh(hash, ent) })
	if err != nil {
		return nil, err
	}
	return v.(*KeyInfo), nil
}

func (c *Cache) load(ctx context.Context, hash string) *entry {
	raw, err := c.rdb.Get(ctx, cacheKey(hash)).Bytes()
	if err != nil {
		if !errors.Is(err, redis.Nil) {
			slog.Warn("key cache read failed, using source", "err", err)
		}
		return nil
	}
	var e entry
	if json.Unmarshal(raw, &e) != nil {
		return nil
	}
	return &e
}

func (c *Cache) store(ctx context.Context, hash string, e entry, ttl time.Duration) {
	raw, _ := json.Marshal(e)
	if err := c.rdb.Set(ctx, cacheKey(hash), raw, ttl).Err(); err != nil {
		slog.Warn("key cache write failed", "err", err)
	}
}

// refresh deliberately ignores the caller's context: one caller's cancelled request must not
// fail the shared fetch that other waiters are using.
func (c *Cache) refresh(hash string, old *entry) (*KeyInfo, error) {
	ctx, cancel := context.WithTimeout(context.Background(), c.timeout)
	defer cancel()
	info, err := c.src.Fetch(ctx, hash)
	switch {
	case err == nil:
		c.store(ctx, hash, entry{Info: info, FetchedAt: c.now()}, c.staleMax)
		return info, nil
	case errors.Is(err, ErrNotFound):
		c.store(ctx, hash, entry{Missing: true, FetchedAt: c.now()}, c.negTTL)
		return nil, ErrNotFound
	default:
		c.failUntil.Store(c.now().Add(sourceBackoff).UnixNano())
		if old != nil && !old.Missing && old.Info != nil && c.now().Sub(old.FetchedAt) < c.staleMax {
			slog.Warn("key source unavailable, serving stale entry", "err", err, "key_prefix", old.Info.Prefix)
			return old.Info, nil
		}
		return nil, fmt.Errorf("%w: %v", ErrUnavailable, err)
	}
}

// Expire marks a cached key as out of date so the NEXT lookup re-reads it from the source (Phase 4 P2: a key that was
// edited, rotated or revoked in the dashboard takes effect on the next request instead of after the TTL). The entry is
// kept, not deleted, so the usual stale fallback still applies if the source happens to be down at that moment.
// A key that is not cached is nothing to do.
func (c *Cache) Expire(ctx context.Context, hash string) error {
	ent := c.load(ctx, hash)
	if ent == nil {
		return nil
	}
	if old := c.now().Add(-c.ttl - time.Second); ent.FetchedAt.After(old) {
		ent.FetchedAt = old
	}
	if ent.Missing {
		if old := c.now().Add(-c.negTTL - time.Second); ent.FetchedAt.After(old) {
			ent.FetchedAt = old
		}
	}
	raw, _ := json.Marshal(ent)
	return c.rdb.Set(ctx, cacheKey(hash), raw, redis.KeepTTL).Err()
}
