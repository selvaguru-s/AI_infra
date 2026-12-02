package sidecar

import (
	"context"
	"errors"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/breaker"
)

// M8: several sidecars. Calls are shared, a failing one is skipped, each has its own circuit breaker, the call's time is shared between attempts.

func pool(t *testing.T, fakes ...*fake) (*Client, []*httptest.Server) {
	t.Helper()
	var urls []string
	var srvs []*httptest.Server
	for _, f := range fakes {
		s := httptest.NewServer(f)
		t.Cleanup(s.Close)
		urls = append(urls, s.URL)
		srvs = append(srvs, s)
	}
	return New(Config{BaseURLs: urls, Timeout: 400 * time.Millisecond, Breaker: breaker.Config{Threshold: 3, Window: time.Minute, OpenFor: time.Hour}}), srvs
}

var oneItem = []Item{{ID: "0", Text: "hello"}}

func TestPoolSharesTheLoadBetweenSidecars(t *testing.T) {
	a, b := &fake{}, &fake{}
	c, _ := pool(t, a, b)
	for i := 0; i < 20; i++ {
		if _, err := c.Classify(context.Background(), []string{"injection"}, oneItem); err != nil {
			t.Fatal(err)
		}
	}
	if a.calls.Load() != 10 || b.calls.Load() != 10 {
		t.Fatalf("20 calls should be shared evenly: %d and %d", a.calls.Load(), b.calls.Load())
	}
	if c.Instances() != 2 || len(c.EndpointStats()) != 2 || c.Stats().Calls != 20 {
		t.Fatalf("%d %+v", c.Instances(), c.Stats())
	}
}

func TestPoolMovesToTheNextSidecarWhenOneIsDown(t *testing.T) {
	a, b := &fake{status: 503}, &fake{}
	c, _ := pool(t, a, b)
	for i := 0; i < 10; i++ {
		if _, err := c.Classify(context.Background(), []string{"injection"}, oneItem); err != nil {
			t.Fatalf("call %d: a call must succeed while one sidecar is healthy: %v", i, err)
		}
	}
	// the failing one is tried until its breaker (3 failures) opens, then not at all
	if a.calls.Load() != 3 {
		t.Fatalf("the broken sidecar should have been asked 3 times and then left alone: %d", a.calls.Load())
	}
	if b.calls.Load() != 10 {
		t.Fatalf("the healthy one answered every call: %d", b.calls.Load())
	}
	st := c.EndpointStats()
	if !st[0].Open || st[1].Open || st[0].Errors != 3 || st[1].Errors != 0 {
		t.Fatalf("each sidecar has its own breaker and counters: %+v", st)
	}
	if c.Stats().Open {
		t.Fatal("the pool as a whole is not open while one sidecar works")
	}
}

func TestPoolFailsOnlyWhenEverySidecarFails(t *testing.T) {
	a, b := &fake{status: 500}, &fake{status: 500}
	c, _ := pool(t, a, b)
	_, err := c.Classify(context.Background(), nil, oneItem)
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("both down: %v", err)
	}
	if a.calls.Load() != 1 || b.calls.Load() != 1 {
		t.Fatalf("one attempt each: %d %d", a.calls.Load(), b.calls.Load())
	}
	for i := 0; i < 5; i++ {
		c.Classify(context.Background(), nil, oneItem)
	}
	if !c.Stats().Open {
		t.Fatalf("every circuit is open: %+v", c.Stats())
	}
	if _, err := c.Classify(context.Background(), nil, oneItem); !errors.Is(err, ErrCircuitOpen) {
		t.Fatalf("with every circuit open the call is refused at once: %v", err)
	}
}

func TestPoolASlowSidecarLeavesTimeForTheNext(t *testing.T) {
	slow, ok := &fake{delay: 5 * time.Second}, &fake{}
	c, _ := pool(t, slow, ok)
	// first call lands on the slow one (round robin starts at 0): it may use only a share of the 400 ms, the second gets the rest
	t0 := time.Now()
	if _, err := c.ClassifyWithin(context.Background(), 400*time.Millisecond, nil, oneItem); err != nil {
		t.Fatalf("the healthy sidecar should answer after the slow one timed out: %v", err)
	}
	if d := time.Since(t0); d > 450*time.Millisecond {
		t.Fatalf("the whole call stays inside its 400 ms: %v", d)
	}
	st := c.EndpointStats()
	if st[0].Timeouts != 1 || st[1].Calls != 1 {
		t.Fatalf("%+v", st)
	}
}

func TestPoolDoesNotRetryWhatTheSidecarRefusedOrWhenTheCallerLeft(t *testing.T) {
	a, b := &fake{status: 400, body: `{"error":{"code":"too_many_items","message":"x"}}`}, &fake{}
	c, _ := pool(t, a, b)
	if _, err := c.Classify(context.Background(), nil, oneItem); !errors.Is(err, ErrRequest) {
		t.Fatalf("%v", err)
	}
	if b.calls.Load() != 0 {
		t.Fatal("our own invalid request is not sent to the next sidecar")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	c2, _ := pool(t, &fake{}, &fake{})
	if _, err := c2.Classify(ctx, nil, oneItem); !errors.Is(err, context.Canceled) {
		t.Fatalf("%v", err)
	}
	if s := c2.Stats(); s.Calls != 0 || s.Errors != 0 {
		t.Fatalf("a caller that left counts against nobody: %+v", s)
	}
}

func TestPoolHealthIsPerSidecar(t *testing.T) {
	a, b := &fake{}, &fake{}
	c, srvs := pool(t, a, b)
	srvs[1].Close()
	h := c.HealthAll(context.Background())
	if len(h) != 2 || h[0].Err != nil || h[0].Mode != "mock" || h[1].Err == nil {
		t.Fatalf("%+v", h)
	}
	if mode, err := c.Healthy(context.Background()); err != nil || mode != "mock" {
		t.Fatalf("healthy while one answers: %q %v", mode, err)
	}
	srvs[0].Close()
	if _, err := c.Healthy(context.Background()); err == nil {
		t.Fatal("not healthy when none answers")
	}
}

func TestPoolRunsManyCallsAtOnce(t *testing.T) {
	a, b := &fake{}, &fake{delay: 5 * time.Millisecond}
	c, _ := pool(t, a, b)
	var wg sync.WaitGroup
	var bad int64
	var mu sync.Mutex
	for i := 0; i < 200; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := c.Classify(context.Background(), nil, oneItem); err != nil {
				mu.Lock()
				bad++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if bad != 0 || c.Stats().Calls != 200 {
		t.Fatalf("%d failed, %+v", bad, c.Stats())
	}
}

func TestSingleURLBehavesAsBefore(t *testing.T) {
	f := &fake{}
	s := httptest.NewServer(f)
	defer s.Close()
	c := New(Config{BaseURL: s.URL + "/", BaseURLs: []string{s.URL}}) // the same address twice is one sidecar
	if c.Instances() != 1 {
		t.Fatalf("%d", c.Instances())
	}
	if New(Config{}).Instances() != 1 {
		t.Fatal("no address still gives a usable client")
	}
	if _, err := New(Config{}).Classify(context.Background(), nil, oneItem); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("%v", err)
	}
}
