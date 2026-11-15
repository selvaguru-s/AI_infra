// Package trace is the gateway's request tracing (module 2.6): a trace per request with timed spans (auth, limits, cache,
// budget, routing, every provider attempt, guardrail stubs). Ids follow W3C Trace Context so traces join the callers' own.
// All methods are safe on a nil *Trace / *Active (they do nothing), so instrumented code needs no "is tracing on" checks.
package trace

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

type Trace struct {
	ID       string // 32 hex chars
	RootID   string // span id of the request's root span (16 hex)
	ParentID string // the caller's span id when a traceparent was sent ("" otherwise)
	Session  string // X-Gateway-Session-Id
	TenantID string // the caller's own trace id when it was not a valid 32-hex id (kept as an attribute)
	Began    time.Time
	Now      func() time.Time
	mu       sync.Mutex
	spans    []reqlog.Span
	maxSpans int
}

var (
	traceparentRE = regexp.MustCompile(`^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$`)
	hex32         = regexp.MustCompile(`^[0-9a-f]{32}$`)
	tenantIDRE    = regexp.MustCompile(`^[A-Za-z0-9_.:\-]{1,64}$`)
	zero32        = strings.Repeat("0", 32)
	zero16        = strings.Repeat("0", 16)
)

func randHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// Normalize maps any caller-supplied trace id to a valid 32-hex id: a valid one is kept (lower-cased), anything else is
// hashed. The same mapping is used when filtering logs by the caller's id.
func Normalize(v string) (id string, ok bool) {
	v = strings.TrimSpace(v)
	if l := strings.ToLower(v); hex32.MatchString(l) && l != zero32 {
		return l, true
	}
	if !tenantIDRE.MatchString(v) {
		return "", false
	}
	sum := sha256.Sum256([]byte(v))
	return hex.EncodeToString(sum[:16]), true
}

func cleanSession(v string) string {
	v = strings.TrimSpace(v)
	if v == "" || len(v) > 128 {
		return ""
	}
	for _, c := range v {
		if c < 0x21 || c > 0x7e { // printable ASCII, no spaces or control characters (it ends up in logs and headers)
			return ""
		}
	}
	return v
}

// FromRequest starts the trace of an incoming request. Precedence: W3C traceparent, then X-Gateway-Trace-Id, then a new id.
func FromRequest(h http.Header, now func() time.Time) *Trace {
	if now == nil {
		now = time.Now
	}
	t := &Trace{RootID: randHex(8), Now: now, Began: now(), maxSpans: 64, Session: cleanSession(h.Get("X-Gateway-Session-Id"))}
	if m := traceparentRE.FindStringSubmatch(strings.ToLower(strings.TrimSpace(h.Get("traceparent")))); m != nil && m[1] != zero32 && m[2] != zero16 {
		t.ID, t.ParentID = m[1], m[2]
	}
	if own := strings.TrimSpace(h.Get("X-Gateway-Trace-Id")); own != "" {
		if id, ok := Normalize(own); ok {
			if t.ID == "" {
				t.ID = id
			}
			if id != own {
				t.TenantID = own
			}
		}
	}
	if t.ID == "" {
		t.ID = randHex(16)
	}
	return t
}

// Traceparent is the value for the response header: the caller can continue the trace from our root span.
func (t *Trace) Traceparent() string {
	if t == nil {
		return ""
	}
	return "00-" + t.ID + "-" + t.RootID + "-01"
}

// Active is a span in progress.
type Active struct {
	t      *Trace
	ID     string
	parent string
	name   string
	start  time.Time
	attrs  map[string]string
}

func kv(m map[string]string, kvs []string) map[string]string {
	for i := 0; i+1 < len(kvs); i += 2 {
		if m == nil {
			m = map[string]string{}
		}
		m[kvs[i]] = kvs[i+1]
	}
	return m
}

// Start begins a span under `parent` ("" = under the root span).
func (t *Trace) Start(name, parent string, attrs ...string) *Active {
	if t == nil {
		return nil
	}
	if parent == "" {
		parent = t.RootID
	}
	return &Active{t: t, ID: randHex(8), parent: parent, name: name, start: t.Now(), attrs: kv(nil, attrs)}
}

// End finishes the span. status: "ok", "error" or "" (unset).
func (a *Active) End(status string, attrs ...string) {
	if a == nil {
		return
	}
	end := a.t.Now()
	a.t.add(reqlog.Span{SpanID: a.ID, ParentID: a.parent, Name: a.name, StartUS: a.start.UnixMicro(), DurUS: max(end.Sub(a.start).Microseconds(), 0), Status: status, Attrs: kv(a.attrs, attrs)})
}

// Event records an instant span (a step that has no duration worth timing, e.g. a guardrail stub).
func (t *Trace) Event(name, status string, attrs ...string) {
	if t == nil {
		return
	}
	now := t.Now()
	t.add(reqlog.Span{SpanID: randHex(8), ParentID: t.RootID, Name: name, StartUS: now.UnixMicro(), Status: status, Attrs: kv(nil, attrs)})
}

func (t *Trace) add(s reqlog.Span) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.spans) < t.maxSpans { // a runaway loop must not make a request carry unbounded data
		t.spans = append(t.spans, s)
	}
}

// Spans returns the recorded spans (a copy), oldest start first is not guaranteed: order is completion order.
func (t *Trace) Spans() []reqlog.Span {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return append([]reqlog.Span(nil), t.spans...)
}

// Sampled decides, deterministically from the trace id, whether a trace is kept: the same trace is kept or dropped
// everywhere. ratio >= 1 keeps everything, <= 0 nothing.
func Sampled(traceID string, ratio float64) bool {
	if ratio >= 1 {
		return true
	}
	if ratio <= 0 || len(traceID) < 16 {
		return false
	}
	var v uint64
	for _, c := range traceID[:16] {
		v = v<<4 | uint64(strings.IndexRune("0123456789abcdef", c)&0xf)
	}
	return float64(v>>11)/float64(uint64(1)<<53) < ratio
}

type ctxKey struct{}

func With(ctx context.Context, t *Trace) context.Context { return context.WithValue(ctx, ctxKey{}, t) }

// From returns the trace of the request context (nil when there is none: every method is then a no-op).
func From(ctx context.Context) *Trace {
	t, _ := ctx.Value(ctxKey{}).(*Trace)
	return t
}
