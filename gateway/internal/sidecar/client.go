// Package sidecar is the gateway's client for the security sidecar (Phase 4, G6): the small classifiers that run next to the gateway
// (guard/, Python) and answer one HTTP call, POST /v1/classify.
//
// The client is built for a caller that must never be hurt by it:
//   - every call has a hard timeout (the smaller of the caller's own deadline and Config.Timeout)
//   - a circuit breaker stops calling a sidecar that keeps failing, and lets one probe through now and then to notice it has recovered
//   - a failure is reported as one of a few error kinds, and Allowed turns it into a decision with the guardrail's fail-open or
//     fail-closed setting: open lets the request through, closed refuses it
//   - latencies of recent calls are kept so the p50 and p95 the gateway adds are visible (Stats)
//
// It sends only the texts it is given (the judge view, internal/guard/slice.go) and never logs them.
package sidecar

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/breaker"
)

// Item is one text to classify. ID comes back on every result for it.
type Item struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}

// Span is a part of a text that a detector marked (personal data).
type Span struct {
	Start int     `json:"start"`
	End   int     `json:"end"`
	Label string  `json:"label"`
	Score float64 `json:"score"`
}

// Result is one detector's verdict on one item.
type Result struct {
	ID       string  `json:"id"`
	Detector string  `json:"detector"`
	Label    string  `json:"label"`
	Score    float64 `json:"score"`
	Spans    []Span  `json:"spans,omitempty"`
}

// Response is what a successful call returns.
type Response struct {
	Results       []Result          `json:"results"`
	LatencyMS     float64           `json:"latency_ms"`
	Mode          string            `json:"mode"`
	ModelVersions map[string]string `json:"model_versions"`
}

// Errors a call can end with. Use errors.Is.
var (
	ErrCircuitOpen = errors.New("sidecar: circuit open (it kept failing, so it is not asked for now)")
	ErrTimeout     = errors.New("sidecar: timed out")
	ErrUnavailable = errors.New("sidecar: unavailable")
	ErrBadResponse = errors.New("sidecar: unreadable response")
	ErrRequest     = errors.New("sidecar: the request was refused as invalid") // our own bug or a limit: not the sidecar's health
)

// RequestError is the sidecar's own 400: what it did not accept (a limit, an unknown detector).
type RequestError struct{ Code, Message string }

func (e *RequestError) Error() string {
	return "sidecar: request refused (" + e.Code + "): " + e.Message
}
func (e *RequestError) Is(t error) bool { return t == ErrRequest }

// Config of a client.
type Config struct {
	BaseURL string         // e.g. http://127.0.0.1:8095
	Timeout time.Duration  // per call; default 150 ms (a block-mode guardrail has a strict time budget)
	Breaker breaker.Config // default: 5 failures in 30 s open the circuit for 10 s
	HTTP    *http.Client   // default: a client without its own timeout (the context carries it)
	Now     func() time.Time
}

// Client talks to one sidecar. Safe for concurrent use.
type Client struct {
	base    string
	timeout time.Duration
	hc      *http.Client
	br      *breaker.Breaker

	calls, errs, timeouts, rejected atomic.Int64
	mu                              sync.Mutex
	lat                             [512]float64 // latencies in ms of the last calls that reached the sidecar
	n                               int
}

const breakerKey = "sidecar"

// New builds a client. It does not connect: the first call (or Healthy) does.
func New(cfg Config) *Client {
	if cfg.Timeout <= 0 {
		cfg.Timeout = 150 * time.Millisecond
	}
	if cfg.Breaker.Threshold <= 0 {
		cfg.Breaker = breaker.Config{Threshold: 5, Window: 30 * time.Second, OpenFor: 10 * time.Second}
	}
	if cfg.HTTP == nil {
		cfg.HTTP = &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 16, IdleConnTimeout: 60 * time.Second}}
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &Client{base: strings.TrimRight(cfg.BaseURL, "/"), timeout: cfg.Timeout, hc: cfg.HTTP, br: breaker.New(cfg.Breaker).WithClock(cfg.Now)}
}

// Classify sends the items to the named detectors (none named = all) and returns one result per item and detector, within the client's default
// timeout. An empty list of items is answered without a call.
func (c *Client) Classify(ctx context.Context, detectors []string, items []Item) (*Response, error) {
	return c.ClassifyWithin(ctx, c.timeout, detectors, items)
}

// ClassifyWithin is Classify with the time this call may take (the smaller of that and the caller's own deadline). A request that is waiting for
// the answer uses its inline budget; a background check that holds nothing up can afford seconds. Going over the time is a TIMEOUT: it counts against the
// sidecar and feeds the circuit breaker, unlike the caller's own context ending.
func (c *Client) ClassifyWithin(ctx context.Context, timeout time.Duration, detectors []string, items []Item) (*Response, error) {
	if timeout <= 0 {
		timeout = c.timeout
	}
	if len(items) == 0 {
		return &Response{}, nil
	}
	body, err := json.Marshal(struct {
		Items     []Item   `json:"items"`
		Detectors []string `json:"detectors,omitempty"`
	}{items, detectors})
	if err != nil {
		return nil, fmt.Errorf("sidecar: %w", err)
	}
	if ok, _ := c.br.Allow(breakerKey); !ok {
		c.rejected.Add(1)
		return nil, ErrCircuitOpen
	}
	c.calls.Add(1)
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	start := time.Now() // real time: this is what the caller waited, whatever clock the breaker runs on
	resp, err := c.do(cctx, ctx, body)
	c.record(float64(time.Since(start).Microseconds()) / 1000)
	switch {
	case err == nil:
		c.br.Success(breakerKey)
		return filter(resp, items, detectors), nil
	case errors.Is(err, ErrRequest):
		c.br.Success(breakerKey) // the sidecar answered; the caller sent something it refuses
		return nil, err
	case ctx.Err() != nil: // the caller gave up: not the sidecar's fault
		c.br.Neutral(breakerKey)
		return nil, ctx.Err()
	default:
		c.errs.Add(1)
		if errors.Is(err, ErrTimeout) {
			c.timeouts.Add(1)
		}
		c.br.Failure(breakerKey)
		return nil, err
	}
}

func (c *Client) do(cctx, caller context.Context, body []byte) (*Response, error) {
	req, err := http.NewRequestWithContext(cctx, http.MethodPost, c.base+"/v1/classify", bytes.NewReader(body))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrUnavailable, err)
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := c.hc.Do(req)
	if err != nil {
		if caller.Err() == nil && errors.Is(cctx.Err(), context.DeadlineExceeded) {
			return nil, ErrTimeout
		}
		return nil, fmt.Errorf("%w: %v", ErrUnavailable, err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if err != nil {
		if caller.Err() == nil && errors.Is(cctx.Err(), context.DeadlineExceeded) {
			return nil, ErrTimeout
		}
		return nil, fmt.Errorf("%w: %v", ErrUnavailable, err)
	}
	switch {
	case res.StatusCode == http.StatusOK:
		var out Response
		if json.Unmarshal(raw, &out) != nil {
			return nil, ErrBadResponse
		}
		return &out, nil
	case res.StatusCode >= 400 && res.StatusCode < 500:
		var e struct {
			Error struct{ Code, Message string } `json:"error"`
		}
		_ = json.Unmarshal(raw, &e)
		return nil, &RequestError{Code: e.Error.Code, Message: e.Error.Message}
	default:
		return nil, fmt.Errorf("%w: HTTP %d", ErrUnavailable, res.StatusCode)
	}
}

// filter keeps only results for items and detectors that were asked for, with scores inside 0..1: a confused sidecar cannot make the gateway
// act on an id it never sent.
func filter(r *Response, items []Item, detectors []string) *Response {
	ids := make(map[string]bool, len(items))
	for _, i := range items {
		ids[i.ID] = true
	}
	var dets map[string]bool
	if len(detectors) > 0 {
		dets = map[string]bool{}
		for _, d := range detectors {
			dets[d] = true
		}
	}
	out := r.Results[:0:0]
	for _, x := range r.Results {
		if !ids[x.ID] || (dets != nil && !dets[x.Detector]) {
			continue
		}
		x.Score = clamp01(x.Score)
		for i := range x.Spans {
			x.Spans[i].Score = clamp01(x.Spans[i].Score)
		}
		out = append(out, x)
	}
	r.Results = out
	return r
}

func clamp01(f float64) float64 {
	if f < 0 || f != f {
		return 0
	}
	if f > 1 {
		return 1
	}
	return f
}

// Allowed turns the outcome of a call into the decision a guardrail needs. A call that worked (err == nil) is allowed. A call that failed because
// the sidecar was slow, down, broken or shut off by the circuit breaker is allowed when the guardrail fails OPEN and refused when it fails
// CLOSED. A caller that went away is never "allowed": there is nobody to answer.
func Allowed(err error, failClosed bool) bool {
	switch {
	case err == nil:
		return true
	case errors.Is(err, context.Canceled):
		return false
	default:
		return !failClosed
	}
}

// Healthy asks GET /healthz. It does not use the circuit breaker or the statistics: it is for startup and for status pages.
func (c *Client) Healthy(ctx context.Context) (mode string, err error) {
	cctx, cancel := context.WithTimeout(ctx, max(c.timeout, time.Second))
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, c.base+"/healthz", nil)
	if err != nil {
		return "", err
	}
	res, err := c.hc.Do(req)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrUnavailable, err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("%w: HTTP %d", ErrUnavailable, res.StatusCode)
	}
	var h struct {
		Status, Mode string
	}
	if json.NewDecoder(io.LimitReader(res.Body, 1<<16)).Decode(&h) != nil || h.Status != "ok" {
		return "", ErrBadResponse
	}
	return h.Mode, nil
}

func (c *Client) record(ms float64) {
	c.mu.Lock()
	c.lat[c.n%len(c.lat)] = ms
	c.n++
	c.mu.Unlock()
}

// Stats is a snapshot for logs and status pages.
type Stats struct {
	Calls    int64 // calls that were sent (not counting the ones the circuit refused)
	Errors   int64 // of those, how many failed (timeouts included)
	Timeouts int64
	Rejected int64 // calls the open circuit refused without sending
	P50MS    float64
	P95MS    float64
	Open     bool // the circuit is open (or half open) right now
}

// Stats returns the counters and the p50 and p95 of the last 512 calls that reached the sidecar.
func (c *Client) Stats() Stats {
	c.mu.Lock()
	n := min(c.n, len(c.lat))
	s := append([]float64(nil), c.lat[:n]...)
	c.mu.Unlock()
	sort.Float64s(s)
	pct := func(q float64) float64 {
		if len(s) == 0 {
			return 0
		}
		return s[min(len(s)-1, int(q*float64(len(s))))]
	}
	return Stats{Calls: c.calls.Load(), Errors: c.errs.Load(), Timeouts: c.timeouts.Load(), Rejected: c.rejected.Load(), P50MS: pct(0.5), P95MS: pct(0.95), Open: c.br.Open(breakerKey)}
}
