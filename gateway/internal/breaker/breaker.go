// Package breaker is a per-route circuit breaker: after Threshold failures within Window the route
// is skipped for OpenFor; then exactly ONE probe request is let through. A successful probe closes
// the circuit, a failed one re-opens it for another OpenFor.
package breaker

import (
	"sync"
	"time"
)

type Config struct {
	Threshold int           // failures within Window that open the circuit (spec: 5)
	Window    time.Duration // (spec: 30s)
	OpenFor   time.Duration // how long an open circuit skips the route (spec: 60s)
}

func DefaultConfig() Config {
	return Config{Threshold: 5, Window: 30 * time.Second, OpenFor: 60 * time.Second}
}

type state struct {
	failures  []time.Time
	openUntil time.Time // zero = closed
	probing   bool      // a half-open probe is in flight
}

type Breaker struct {
	mu     sync.Mutex
	cfg    Config
	routes map[string]*state
	now    func() time.Time
}

func New(cfg Config) *Breaker {
	d := DefaultConfig()
	if cfg.Threshold <= 0 {
		cfg.Threshold = d.Threshold
	}
	if cfg.Window <= 0 {
		cfg.Window = d.Window
	}
	if cfg.OpenFor <= 0 {
		cfg.OpenFor = d.OpenFor
	}
	return &Breaker{cfg: cfg, routes: map[string]*state{}, now: time.Now}
}

// WithClock replaces the time source (tests).
func (b *Breaker) WithClock(now func() time.Time) *Breaker { b.now = now; return b }

func (b *Breaker) get(key string) *state {
	s := b.routes[key]
	if s == nil {
		s = &state{}
		b.routes[key] = s
	}
	return s
}

// Allow says whether a request may use the route. Every true answer MUST be followed by exactly one
// of Success, Failure or Neutral for the same key (otherwise a half-open probe would never end).
// retryAfter is how long until the circuit may admit a probe (0 when allowed).
func (b *Breaker) Allow(key string) (ok bool, retryAfter time.Duration) {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.get(key)
	if s.openUntil.IsZero() {
		return true, 0
	}
	now := b.now()
	if now.Before(s.openUntil) {
		return false, s.openUntil.Sub(now)
	}
	if s.probing { // the half-open slot is taken: others keep skipping until the probe reports
		return false, time.Second
	}
	s.probing = true
	return true, 0
}

// Success: the route answered properly (including a legitimate 4xx caused by the caller).
func (b *Breaker) Success(key string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.get(key)
	s.failures, s.openUntil, s.probing = nil, time.Time{}, false
}

// Failure: the route failed in a way that counts (429, 5xx, timeout, connection error, our key rejected).
func (b *Breaker) Failure(key string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.get(key)
	now := b.now()
	if s.probing { // the probe failed: back to open
		s.probing = false
		s.openUntil = now.Add(b.cfg.OpenFor)
		return
	}
	cutoff := now.Add(-b.cfg.Window)
	kept := s.failures[:0]
	for _, t := range s.failures {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	s.failures = append(kept, now)
	if len(s.failures) >= b.cfg.Threshold {
		s.openUntil = now.Add(b.cfg.OpenFor)
		s.failures = nil
	}
}

// Neutral releases a probe slot without judging the route (e.g. the client disconnected).
func (b *Breaker) Neutral(key string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.get(key).probing = false
}

// State describes one route for status pages and logs.
type State struct {
	Key        string
	Open       bool
	HalfOpen   bool // open period over, waiting for or running a probe
	OpenUntil  time.Time
	RecentFail int
}

// Open reports whether the circuit of key is open right now WITHOUT changing anything (Allow would use up a half-open probe).
// A half-open circuit counts as open here: it is not a healthy place to send optional traffic.
func (b *Breaker) Open(key string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	s, ok := b.routes[key]
	return ok && !s.openUntil.IsZero()
}

func (b *Breaker) Snapshot() []State {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := b.now()
	out := make([]State, 0, len(b.routes))
	for k, s := range b.routes {
		st := State{Key: k, RecentFail: len(s.failures), OpenUntil: s.openUntil}
		if !s.openUntil.IsZero() {
			st.Open = now.Before(s.openUntil)
			st.HalfOpen = !st.Open
		}
		out = append(out, st)
	}
	return out
}
