package routing

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"time"
)

// Latency keeps each model's recent p95 response time, refreshed from the request log in the background (the router never queries
// ClickHouse while a request waits). A model with too few recent requests has no figure and the router treats its latency as unknown.
type Latency struct {
	CHURL, User, Password string
	Window                time.Duration // default 1 hour
	MinRequests           int           // default 20
	HC                    *http.Client
	Log                   *slog.Logger
	p95                   atomic.Pointer[map[string]float64]
}

// P95 returns the model's p95 latency in milliseconds, or 0 when unknown.
func (l *Latency) P95(model string) float64 {
	if l == nil {
		return 0
	}
	m := l.p95.Load()
	if m == nil {
		return 0
	}
	return (*m)[model]
}

// Set replaces the figures (tests).
func (l *Latency) Set(m map[string]float64) { l.p95.Store(&m) }

// Refresh reads the p95 of every model with enough recent successful, non-cached requests.
func (l *Latency) Refresh(ctx context.Context) error {
	win := l.Window
	if win <= 0 {
		win = time.Hour
	}
	minReq := l.MinRequests
	if minReq <= 0 {
		minReq = 20
	}
	sql := fmt.Sprintf("SELECT model, quantile(0.95)(latency_ms) AS p95 FROM gateway.requests WHERE created_at >= now() - INTERVAL %d SECOND "+
		"AND status < 400 AND cache NOT IN ('hit', 'semantic') AND model != '' GROUP BY model HAVING count() >= %d FORMAT JSONEachRow", int(win.Seconds()), minReq)
	q := url.Values{"readonly": {"2"}, "max_execution_time": {"20"}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(l.CHURL, "/")+"/?"+q.Encode(), strings.NewReader(sql))
	if err != nil {
		return err
	}
	if l.User != "" {
		req.Header.Set("X-ClickHouse-User", l.User)
		req.Header.Set("X-ClickHouse-Key", l.Password)
	}
	hc := l.HC
	if hc == nil {
		hc = &http.Client{Timeout: 30 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("latency: clickhouse %d", resp.StatusCode)
	}
	out := map[string]float64{}
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var r struct {
			Model string  `json:"model"`
			P95   float64 `json:"p95"`
		}
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			return err
		}
		if r.P95 > 0 {
			out[r.Model] = r.P95
		}
	}
	l.p95.Store(&out)
	return nil
}

// Run refreshes now and then every interval until ctx ends. A failed refresh keeps the previous figures.
func (l *Latency) Run(ctx context.Context, every time.Duration) {
	if every <= 0 {
		every = 5 * time.Minute
	}
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		if err := l.Refresh(ctx); err != nil && ctx.Err() == nil && l.Log != nil {
			l.Log.Warn("auto router: latency refresh failed, keeping the previous figures", "err", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
