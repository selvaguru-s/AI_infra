package sidecar

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/breaker"
)

// fake is a stand-in sidecar whose behaviour a test changes between calls.
type fake struct {
	mu     sync.Mutex
	status int
	delay  time.Duration
	body   string
	calls  atomic.Int64
	last   []byte
}

func (f *fake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/healthz" {
		io.WriteString(w, `{"status":"ok","mode":"mock"}`)
		return
	}
	f.calls.Add(1)
	raw, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.last = raw
	status, delay, body := f.status, f.delay, f.body
	f.mu.Unlock()
	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-r.Context().Done():
			return
		}
	}
	if status == 0 {
		status = 200
	}
	if body == "" && status == 200 {
		var req struct {
			Items     []Item   `json:"items"`
			Detectors []string `json:"detectors"`
		}
		json.Unmarshal(raw, &req)
		dets := req.Detectors
		if len(dets) == 0 {
			dets = []string{"injection", "harm"}
		}
		var rs []map[string]any
		for _, i := range req.Items {
			for _, d := range dets {
				rs = append(rs, map[string]any{"id": i.ID, "detector": d, "label": "benign", "score": 0.01})
			}
		}
		b, _ := json.Marshal(map[string]any{"results": rs, "latency_ms": 0.5, "mode": "mock", "model_versions": map[string]string{"injection": "mock-1"}})
		body = string(b)
	}
	w.WriteHeader(status)
	io.WriteString(w, body)
}

func (f *fake) set(status int, delay time.Duration, body string) {
	f.mu.Lock()
	f.status, f.delay, f.body = status, delay, body
	f.mu.Unlock()
}

func newClient(t *testing.T, f *fake, mut func(*Config)) (*Client, *httptest.Server) {
	t.Helper()
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	cfg := Config{BaseURL: srv.URL, Timeout: 200 * time.Millisecond, Breaker: breaker.Config{Threshold: 3, Window: time.Minute, OpenFor: 80 * time.Millisecond}}
	if mut != nil {
		mut(&cfg)
	}
	return New(cfg), srv
}

var one = []Item{{ID: "c0", Text: "hello"}}

func TestClassifyReturnsOneResultPerItemAndDetector(t *testing.T) {
	f := &fake{}
	c, _ := newClient(t, f, nil)
	r, err := c.Classify(context.Background(), []string{"injection", "harm"}, []Item{{ID: "a", Text: "x"}, {ID: "b", Text: "y"}})
	if err != nil || len(r.Results) != 4 || r.Mode != "mock" || r.Results[0].ID != "a" || r.Results[0].Label != "benign" {
		t.Fatalf("%v %+v", err, r)
	}
	var sent struct {
		Items     []Item   `json:"items"`
		Detectors []string `json:"detectors"`
	}
	json.Unmarshal(f.last, &sent)
	if len(sent.Items) != 2 || sent.Items[1].Text != "y" || len(sent.Detectors) != 2 {
		t.Fatalf("what was sent: %s", f.last)
	}
	if st := c.Stats(); st.Calls != 1 || st.Errors != 0 || st.Open || st.P95MS <= 0 {
		t.Fatalf("%+v", st)
	}
}

func TestNoItemsMeansNoCall(t *testing.T) {
	f := &fake{}
	c, _ := newClient(t, f, nil)
	r, err := c.Classify(context.Background(), nil, nil)
	if err != nil || len(r.Results) != 0 || f.calls.Load() != 0 || c.Stats().Calls != 0 {
		t.Fatalf("%v %+v", err, r)
	}
}

func TestATimeoutIsATimeoutAndCountsAgainstTheSidecar(t *testing.T) {
	f := &fake{delay: 500 * time.Millisecond}
	c, _ := newClient(t, f, func(cfg *Config) { cfg.Timeout = 50 * time.Millisecond })
	t0 := time.Now()
	_, err := c.Classify(context.Background(), nil, one)
	if !errors.Is(err, ErrTimeout) || time.Since(t0) > 300*time.Millisecond {
		t.Fatalf("%v after %v", err, time.Since(t0))
	}
	if st := c.Stats(); st.Errors != 1 || st.Timeouts != 1 {
		t.Fatalf("%+v", st)
	}
}

func TestTheCallersOwnShorterDeadlineWins(t *testing.T) {
	f := &fake{delay: 500 * time.Millisecond}
	c, _ := newClient(t, f, func(cfg *Config) { cfg.Timeout = 2 * time.Second })
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	t0 := time.Now()
	_, err := c.Classify(ctx, nil, one)
	if err == nil || time.Since(t0) > 300*time.Millisecond {
		t.Fatalf("%v after %v", err, time.Since(t0))
	}
	if st := c.Stats(); st.Errors != 0 {
		t.Fatalf("the caller's own deadline is not the sidecar's failure: %+v", st)
	}
	if Allowed(err, true) || !Allowed(err, false) {
		t.Fatal("an expired time budget follows the guardrail's fail setting: closed refuses, open lets the request through")
	}
}

func TestACancelledCallerIsNeutralAndNeverAllowed(t *testing.T) {
	f := &fake{delay: 500 * time.Millisecond}
	c, _ := newClient(t, f, func(cfg *Config) { cfg.Breaker.Threshold = 1 })
	ctx, cancel := context.WithCancel(context.Background())
	go func() { time.Sleep(30 * time.Millisecond); cancel() }()
	_, err := c.Classify(ctx, nil, one)
	if !errors.Is(err, context.Canceled) || Allowed(err, false) || Allowed(err, true) {
		t.Fatalf("%v", err)
	}
	if c.Stats().Open || c.Stats().Errors != 0 {
		t.Fatalf("a caller that left must not open the circuit: %+v", c.Stats())
	}
	f.set(0, 0, "")
	if _, err := c.Classify(context.Background(), nil, one); err != nil {
		t.Fatalf("the probe slot was released: %v", err)
	}
}

func TestServerErrorsAndConnectionErrorsAreUnavailable(t *testing.T) {
	f := &fake{}
	c, srv := newClient(t, f, nil)
	f.set(500, 0, `{"error":{"code":"mock_error","message":"x"}}`)
	if _, err := c.Classify(context.Background(), nil, one); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("%v", err)
	}
	f.set(503, 0, "")
	if _, err := c.Classify(context.Background(), nil, one); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("%v", err)
	}
	srv.Close()
	if _, err := c.Classify(context.Background(), nil, one); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("a connection that is refused: %v", err)
	}
	if st := c.Stats(); st.Errors != 3 {
		t.Fatalf("%+v", st)
	}
}

func TestAnUnreadableAnswerIsABadResponse(t *testing.T) {
	f := &fake{status: 200, body: "<html>not json</html>"}
	c, _ := newClient(t, f, nil)
	if _, err := c.Classify(context.Background(), nil, one); !errors.Is(err, ErrBadResponse) {
		t.Fatalf("%v", err)
	}
	if c.Stats().Errors != 1 {
		t.Fatal("it counts against the sidecar")
	}
}

func TestARefusedRequestIsOurBugNotTheSidecarsHealth(t *testing.T) {
	f := &fake{status: 400, body: `{"error":{"code":"too_many_items","message":"At most 64 texts per call."}}`}
	c, _ := newClient(t, f, func(cfg *Config) { cfg.Breaker.Threshold = 2 })
	for i := 0; i < 5; i++ {
		_, err := c.Classify(context.Background(), nil, one)
		var re *RequestError
		if !errors.As(err, &re) || re.Code != "too_many_items" || !errors.Is(err, ErrRequest) || !strings.Contains(err.Error(), "64") {
			t.Fatalf("%v", err)
		}
	}
	if st := c.Stats(); st.Open || st.Errors != 0 || st.Rejected != 0 {
		t.Fatalf("a 400 never opens the circuit: %+v", st)
	}
}

func TestTheCircuitOpensRefusesWithoutCallingAndRecovers(t *testing.T) {
	f := &fake{status: 500}
	c, _ := newClient(t, f, nil) // 3 failures open it for 80 ms
	for i := 0; i < 3; i++ {
		c.Classify(context.Background(), nil, one)
	}
	if !c.Stats().Open {
		t.Fatalf("%+v", c.Stats())
	}
	before := f.calls.Load()
	_, err := c.Classify(context.Background(), nil, one)
	if !errors.Is(err, ErrCircuitOpen) || f.calls.Load() != before || c.Stats().Rejected != 1 {
		t.Fatalf("an open circuit answers at once without calling: %v calls %d->%d", err, before, f.calls.Load())
	}
	f.set(0, 0, "") // the sidecar is healthy again
	time.Sleep(120 * time.Millisecond)
	if _, err := c.Classify(context.Background(), nil, one); err != nil { // the probe
		t.Fatalf("%v", err)
	}
	if _, err := c.Classify(context.Background(), nil, one); err != nil || c.Stats().Open {
		t.Fatalf("the probe closed the circuit: %v %+v", err, c.Stats())
	}
}

func TestAFailedProbeKeepsItOpen(t *testing.T) {
	f := &fake{status: 500}
	c, _ := newClient(t, f, nil)
	for i := 0; i < 3; i++ {
		c.Classify(context.Background(), nil, one)
	}
	time.Sleep(120 * time.Millisecond)
	c.Classify(context.Background(), nil, one) // the probe fails
	if _, err := c.Classify(context.Background(), nil, one); !errors.Is(err, ErrCircuitOpen) {
		t.Fatalf("%v", err)
	}
}

func TestAllowedFollowsFailOpenAndFailClosed(t *testing.T) {
	cases := []struct {
		name string
		err  error
		open bool // allowed when failing open
		cls  bool // allowed when failing closed
	}{
		{"it worked", nil, true, true},
		{"timeout", ErrTimeout, true, false},
		{"unavailable", ErrUnavailable, true, false},
		{"circuit open", ErrCircuitOpen, true, false},
		{"bad response", ErrBadResponse, true, false},
		{"our own request was refused", &RequestError{Code: "x"}, true, false},
		{"the caller left", context.Canceled, false, false},
	}
	for _, c := range cases {
		if got := Allowed(c.err, false); got != c.open {
			t.Errorf("%s: fail open -> %v", c.name, got)
		}
		if got := Allowed(c.err, true); got != c.cls {
			t.Errorf("%s: fail closed -> %v", c.name, got)
		}
	}
}

func TestResultsForThingsWeNeverSentAreDropped(t *testing.T) {
	f := &fake{status: 200, body: `{"results":[{"id":"c0","detector":"injection","label":"injection","score":7},{"id":"zzz","detector":"injection","label":"injection","score":0.9},
		{"id":"c0","detector":"secret_detector","label":"x","score":0.5},{"id":"c0","detector":"harm","label":"toxic","score":-3,"spans":[{"start":0,"end":1,"label":"NAME","score":2}]}],"mode":"mock"}`}
	c, _ := newClient(t, f, nil)
	r, err := c.Classify(context.Background(), []string{"injection", "harm"}, one)
	if err != nil || len(r.Results) != 2 {
		t.Fatalf("%v %+v", err, r)
	}
	if r.Results[0].Score != 1 || r.Results[1].Score != 0 || r.Results[1].Spans[0].Score != 1 {
		t.Fatalf("scores are kept inside 0..1: %+v", r.Results)
	}
}

func TestStatsPercentilesAndHealthy(t *testing.T) {
	c := New(Config{BaseURL: "http://x"})
	for i := 1; i <= 100; i++ {
		c.eps[0].record(float64(i))
	}
	if st := c.Stats(); st.P50MS != 51 || st.P95MS != 96 {
		t.Fatalf("%+v", st)
	}
	for i := 0; i < 1000; i++ {
		c.eps[0].record(5) // only the last 512 count
	}
	if st := c.Stats(); st.P95MS != 5 {
		t.Fatalf("%+v", st)
	}
	f := &fake{}
	c2, _ := newClient(t, f, nil)
	if mode, err := c2.Healthy(context.Background()); err != nil || mode != "mock" {
		t.Fatalf("%v %q", err, mode)
	}
	if _, err := New(Config{BaseURL: "http://127.0.0.1:1"}).Healthy(context.Background()); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("%v", err)
	}
}

func TestDefaultsAndConcurrency(t *testing.T) {
	c := New(Config{BaseURL: "http://x/"})
	if c.timeout != 150*time.Millisecond || c.eps[0].base != "http://x" {
		t.Fatalf("%v %q", c.timeout, c.eps[0].base)
	}
	f := &fake{}
	c2, _ := newClient(t, f, nil)
	var wg sync.WaitGroup
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := c2.Classify(context.Background(), nil, one); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if c2.Stats().Calls != 40 {
		t.Fatalf("%+v", c2.Stats())
	}
}

func TestClassifyWithinTakesItsOwnTimeAndStillCountsAgainstTheSidecar(t *testing.T) {
	f := &fake{delay: 150 * time.Millisecond}
	c, _ := newClient(t, f, func(cfg *Config) { cfg.Timeout = 30 * time.Millisecond }) // the default would cut this call short
	if _, err := c.ClassifyWithin(context.Background(), time.Second, nil, one); err != nil {
		t.Fatalf("a call that is given a second takes it: %v", err)
	}
	_, err := c.ClassifyWithin(context.Background(), 40*time.Millisecond, nil, one)
	if !errors.Is(err, ErrTimeout) {
		t.Fatalf("%v", err)
	}
	if st := c.Stats(); st.Timeouts != 1 || st.Errors != 1 {
		t.Fatalf("going over the call's own time is the sidecar's failure: %+v", st)
	}
	if _, err := c.Classify(context.Background(), nil, one); !errors.Is(err, ErrTimeout) {
		t.Fatalf("Classify still uses the client's default: %v", err)
	}
	if _, err := c.ClassifyWithin(context.Background(), 0, nil, one); !errors.Is(err, ErrTimeout) {
		t.Fatalf("a zero time means the default: %v", err)
	}
}
