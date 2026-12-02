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
	BaseURL  string         // one sidecar, e.g. http://127.0.0.1:8095
	BaseURLs []string       // several sidecars (M8): calls are spread over them and move to the next one when one fails; BaseURL is added when it is not in the list
	Timeout  time.Duration  // per call; default 150 ms (a block-mode guardrail has a strict time budget)
	Breaker  breaker.Config // default: 5 failures in 30 s open the circuit for 10 s (one breaker PER sidecar)
	HTTP     *http.Client   // default: a client without its own timeout (the context carries it)
	Now      func() time.Time
}

// endpoint is one sidecar instance with its own circuit breaker and counters.
type endpoint struct {
	base                            string
	br                              *breaker.Breaker
	calls, errs, timeouts, rejected atomic.Int64
	mu                              sync.Mutex
	lat                             [512]float64 // latencies in ms of the last calls that reached this sidecar
	n                               int
}

// Client talks to one sidecar, or to several (M8): each call starts at the next sidecar in turn (so the load is shared) and, when that one is down, too slow
// or shut off by its circuit breaker, goes on to the next within the call's own time. Safe for concurrent use.
type Client struct {
	eps     []*endpoint
	rr      atomic.Uint64
	timeout time.Duration
	hc      *http.Client
}

const breakerKey = "sidecar"

// firstShare is the part of the call's remaining time the first sidecar may use when there is another one to try: a sidecar that is too slow must leave
// time for the next. A sidecar that is simply down answers "connection refused" at once and leaves all of it.
const firstShare = 0.6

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
	c := &Client{timeout: cfg.Timeout, hc: cfg.HTTP}
	seen := map[string]bool{}
	for _, u := range append([]string{cfg.BaseURL}, cfg.BaseURLs...) {
		u = strings.TrimRight(strings.TrimSpace(u), "/")
		if u == "" || seen[u] {
			continue
		}
		seen[u] = true
		c.eps = append(c.eps, &endpoint{base: u, br: breaker.New(cfg.Breaker).WithClock(cfg.Now)})
	}
	if len(c.eps) == 0 { // keep the type usable: every call fails as unavailable
		c.eps = []*endpoint{{base: "", br: breaker.New(cfg.Breaker).WithClock(cfg.Now)}}
	}
	return c
}

// Instances is how many sidecars this client spreads its calls over.
func (c *Client) Instances() int { return len(c.eps) }

// Classify sends the items to the named detectors (none named = all) and returns one result per item and detector, within the client's default
// timeout. An empty list of items is answered without a call.
func (c *Client) Classify(ctx context.Context, detectors []string, items []Item) (*Response, error) {
	return c.ClassifyWithin(ctx, c.timeout, detectors, items)
}

// ClassifyWithin is Classify with the time this call may take (the smaller of that and the caller's own deadline). A request that is waiting for
// the answer uses its inline budget; a background check that holds nothing up can afford seconds. Going over the time is a TIMEOUT: it counts against the
// sidecar and feeds ITS circuit breaker, unlike the caller's own context ending. With several sidecars a failure of one (unavailable, timed out, unreadable
// answer, circuit open) moves the call to the next one while time is left; a sidecar's own refusal of the request (ErrRequest) is the caller's problem
// and is returned at once, as is the caller going away.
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
	deadline := time.Now().Add(timeout) // real time: this is what the caller waits, whatever clock the breakers run on
	start := int(c.rr.Add(1)-1) % len(c.eps)
	var lastErr error
	for i := 0; i < len(c.eps); i++ {
		ep := c.eps[(start+i)%len(c.eps)]
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			if lastErr == nil {
				lastErr = ErrTimeout
			}
			break
		}
		if ok, _ := ep.br.Allow(breakerKey); !ok {
			ep.rejected.Add(1)
			if lastErr == nil {
				lastErr = ErrCircuitOpen
			}
			continue
		}
		per := remaining
		if i < len(c.eps)-1 {
			per = time.Duration(float64(remaining) * firstShare)
		}
		ep.calls.Add(1)
		cctx, cancel := context.WithTimeout(ctx, per)
		t0 := time.Now()
		resp, err := c.do(cctx, ctx, ep, body)
		cancel()
		ep.record(float64(time.Since(t0).Microseconds()) / 1000)
		switch {
		case err == nil:
			ep.br.Success(breakerKey)
			return filter(resp, items, detectors), nil
		case errors.Is(err, ErrRequest):
			ep.br.Success(breakerKey) // the sidecar answered; the caller sent something it refuses
			return nil, err
		case ctx.Err() != nil: // the caller gave up: not the sidecar's fault
			ep.br.Neutral(breakerKey)
			return nil, ctx.Err()
		default:
			ep.errs.Add(1)
			if errors.Is(err, ErrTimeout) {
				ep.timeouts.Add(1)
			}
			ep.br.Failure(breakerKey)
			lastErr = err // try the next sidecar, if there is one and time is left
		}
	}
	return nil, lastErr
}

func (c *Client) do(cctx, caller context.Context, ep *endpoint, body []byte) (*Response, error) {
	req, err := http.NewRequestWithContext(cctx, http.MethodPost, ep.base+"/v1/classify", bytes.NewReader(body))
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

// Health is what one sidecar answered to GET /healthz.
type Health struct {
	URL  string
	Mode string
	Err  error
}

// Healthy asks every sidecar GET /healthz and reports the mode of the first that answers. It fails only when none does. It does not use the circuit
// breakers or the statistics: it is for startup and for status pages.
func (c *Client) Healthy(ctx context.Context) (mode string, err error) {
	var last error
	for _, h := range c.HealthAll(ctx) {
		if h.Err == nil {
			return h.Mode, nil
		}
		last = h.Err
	}
	return "", last
}

// HealthAll asks every sidecar GET /healthz, one answer per sidecar in the order they were configured.
func (c *Client) HealthAll(ctx context.Context) []Health {
	out := make([]Health, len(c.eps))
	var wg sync.WaitGroup
	for i, ep := range c.eps {
		wg.Add(1)
		go func() {
			defer wg.Done()
			m, err := c.health(ctx, ep)
			out[i] = Health{URL: ep.base, Mode: m, Err: err}
		}()
	}
	wg.Wait()
	return out
}

func (c *Client) health(ctx context.Context, ep *endpoint) (mode string, err error) {
	cctx, cancel := context.WithTimeout(ctx, max(c.timeout, time.Second))
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, ep.base+"/healthz", nil)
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

func (e *endpoint) record(ms float64) {
	e.mu.Lock()
	e.lat[e.n%len(e.lat)] = ms
	e.n++
	e.mu.Unlock()
}

// Stats is a snapshot for logs and status pages.
type Stats struct {
	Calls    int64 // calls that were sent to a sidecar (not counting the ones an open circuit refused)
	Errors   int64 // of those, how many failed (timeouts included)
	Timeouts int64
	Rejected int64 // calls an open circuit refused without sending
	P50MS    float64
	P95MS    float64
	Open     bool // EVERY sidecar's circuit is open (or half open) right now: nothing can be asked
}

func (e *endpoint) stats() Stats {
	e.mu.Lock()
	n := min(e.n, len(e.lat))
	s := append([]float64(nil), e.lat[:n]...)
	e.mu.Unlock()
	return Stats{Calls: e.calls.Load(), Errors: e.errs.Load(), Timeouts: e.timeouts.Load(), Rejected: e.rejected.Load(), P50MS: pctOf(s, 0.5), P95MS: pctOf(s, 0.95), Open: e.br.Open(breakerKey)}
}

func pctOf(s []float64, q float64) float64 {
	if len(s) == 0 {
		return 0
	}
	sort.Float64s(s)
	return s[min(len(s)-1, int(q*float64(len(s))))]
}

// Stats returns the counters (summed over the sidecars) and the p50 and p95 of the last calls that reached any sidecar.
func (c *Client) Stats() Stats {
	var tot Stats
	var all []float64
	tot.Open = true
	for _, e := range c.eps {
		st := e.stats()
		tot.Calls += st.Calls
		tot.Errors += st.Errors
		tot.Timeouts += st.Timeouts
		tot.Rejected += st.Rejected
		tot.Open = tot.Open && st.Open
		e.mu.Lock()
		all = append(all, e.lat[:min(e.n, len(e.lat))]...)
		e.mu.Unlock()
	}
	tot.P50MS, tot.P95MS = pctOf(all, 0.5), pctOf(all, 0.95)
	return tot
}

// EndpointStats is Stats for each sidecar, with its address, in the order they were configured.
func (c *Client) EndpointStats() []EndpointStat {
	out := make([]EndpointStat, len(c.eps))
	for i, e := range c.eps {
		out[i] = EndpointStat{URL: e.base, Stats: e.stats()}
	}
	return out
}

// EndpointStat is the Stats of one sidecar.
type EndpointStat struct {
	URL string
	Stats
}
