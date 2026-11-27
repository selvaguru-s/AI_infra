package catalog

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"
)

const redisKey = "gw:catalog:v1"

type stored struct {
	Models   []Model   `json:"models"`
	LoadedAt time.Time `json:"loaded_at"`
}

// Manager owns the live snapshot. Reads are lock-free (atomic pointer) and never block on I/O.
type Manager struct {
	rdb      *redis.Client
	src      Source
	interval time.Duration
	staleMax time.Duration
	cur      atomic.Pointer[Snapshot]
	now      func() time.Time
}

func NewManager(rdb *redis.Client, src Source, interval time.Duration) *Manager {
	return &Manager{rdb: rdb, src: src, interval: interval, staleMax: 24 * time.Hour, now: time.Now}
}

// Current returns the latest snapshot (nil until the first successful load).
func (m *Manager) Current() *Snapshot { return m.cur.Load() }

// List is a convenience over Current().ModelsFor.
func (m *Manager) List(orgID string) []*Model { return m.Current().ModelsFor(orgID) }

// Resolve is a convenience over Current().
func (m *Manager) Resolve(orgID, name string) (*Model, bool) { return m.Current().Resolve(orgID, name) }

// ResolvePreview is Resolve plus the org's unreleased own models (its eval key only).
func (m *Manager) ResolvePreview(orgID, name string) (*Model, bool) {
	return m.Current().ResolvePreview(orgID, name)
}

// Load does the initial load: Supabase first (freshest); if it is down, the Redis mirror.
func (m *Manager) Load(ctx context.Context) error {
	err := m.refresh(ctx)
	if err == nil {
		return nil
	}
	if snap := m.fromRedis(ctx); snap != nil {
		slog.Warn("catalog: Supabase unavailable at startup, using Redis copy", "err", err, "loaded_at", snap.LoadedAt)
		m.cur.Store(snap)
		return nil
	}
	return fmt.Errorf("catalog unavailable (no Supabase, no Redis copy): %w", err)
}

// Run refreshes in the background until ctx ends. Failures keep the previous snapshot.
func (m *Manager) Run(ctx context.Context) {
	t := time.NewTicker(m.interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			rctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			if err := m.refresh(rctx); err != nil {
				slog.Warn("catalog refresh failed; keeping previous snapshot", "err", err)
			}
			cancel()
		}
	}
}

func (m *Manager) refresh(ctx context.Context) error {
	rows, err := m.src.FetchAll(ctx)
	if err != nil {
		return err
	}
	if len(rows) == 0 && m.Current() != nil && m.Current().Count > 0 {
		return errors.New("source returned an empty catalog; refusing to replace a populated one")
	}
	now := m.now()
	m.cur.Store(Build(rows, now))
	raw, _ := json.Marshal(stored{Models: rows, LoadedAt: now})
	if err := m.rdb.Set(ctx, redisKey, raw, m.staleMax).Err(); err != nil {
		slog.Warn("catalog: redis write failed", "err", err)
	}
	return nil
}

func (m *Manager) fromRedis(ctx context.Context) *Snapshot {
	raw, err := m.rdb.Get(ctx, redisKey).Bytes()
	if err != nil {
		return nil
	}
	var st stored
	if json.Unmarshal(raw, &st) != nil || len(st.Models) == 0 {
		return nil
	}
	return Build(st.Models, st.LoadedAt)
}
