// Package otel exports the gateway's request spans in OpenTelemetry's OTLP/HTTP JSON format (POST <endpoint>/v1/traces), so
// traces can go to Jaeger, Grafana Tempo, an OpenTelemetry Collector, Datadog's OTLP intake and similar. It is a reqlog.Sink:
// Emit never blocks (a full queue drops spans), delivery is batched on a background goroutine with one retry.
package otel

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

type Config struct {
	Endpoint    string            // full URL of the traces endpoint, or a base URL (then /v1/traces is appended)
	Headers     map[string]string // e.g. vendor API keys
	ServiceName string
	Version     string
	Resource    map[string]string // extra resource attributes (deployment.environment, ...)
	BatchSize   int               // spans per request (default 256)
	Interval    time.Duration     // flush interval (default 2 s)
	QueueSize   int               // buffered spans before dropping (default 20000)
	HC          *http.Client
}

type item struct {
	traceID string
	reqID   string
	sp      reqlog.Span
}

type Exporter struct {
	cfg     Config
	url     string
	ch      chan item
	done    chan struct{}
	Dropped atomic.Int64
	Sent    atomic.Int64
}

// New starts the exporter. It returns nil when no endpoint is configured.
func New(cfg Config) *Exporter {
	if strings.TrimSpace(cfg.Endpoint) == "" {
		return nil
	}
	if cfg.ServiceName == "" {
		cfg.ServiceName = "ai-gateway"
	}
	if cfg.BatchSize <= 0 {
		cfg.BatchSize = 256
	}
	if cfg.Interval <= 0 {
		cfg.Interval = 2 * time.Second
	}
	if cfg.QueueSize <= 0 {
		cfg.QueueSize = 20000
	}
	u := strings.TrimRight(cfg.Endpoint, "/")
	if !strings.HasSuffix(u, "/v1/traces") {
		u += "/v1/traces"
	}
	e := &Exporter{cfg: cfg, url: u, ch: make(chan item, cfg.QueueSize), done: make(chan struct{})}
	go e.run()
	return e
}

// Emit queues the spans of one finished request (nothing if it was not sampled).
func (e *Exporter) Emit(r reqlog.Record) {
	if e == nil || len(r.Spans) == 0 {
		return
	}
	for _, sp := range r.Spans {
		select {
		case e.ch <- item{traceID: r.TraceID, reqID: r.RequestID, sp: sp}:
		default:
			if n := e.Dropped.Add(1); n == 1 || n%1000 == 0 {
				slog.Warn("trace export queue full, dropping spans", "dropped_total", n)
			}
		}
	}
}

// Close flushes what is queued (bounded by ctx) and stops the exporter.
func (e *Exporter) Close(ctx context.Context) {
	if e == nil {
		return
	}
	close(e.ch)
	select {
	case <-e.done:
	case <-ctx.Done():
	}
}

func (e *Exporter) run() {
	defer close(e.done)
	batch := make([]item, 0, e.cfg.BatchSize)
	t := time.NewTicker(e.cfg.Interval)
	defer t.Stop()
	flush := func() {
		if len(batch) > 0 {
			e.send(batch)
			batch = batch[:0]
		}
	}
	for {
		select {
		case it, ok := <-e.ch:
			if !ok {
				flush()
				return
			}
			if batch = append(batch, it); len(batch) >= e.cfg.BatchSize {
				flush()
			}
		case <-t.C:
			flush()
		}
	}
}

// ---------------------------------------------------------------- OTLP JSON encoding

type kvT struct {
	Key   string         `json:"key"`
	Value map[string]any `json:"value"`
}

func strAttr(k, v string) kvT { return kvT{k, map[string]any{"stringValue": v}} }

// intKeys / boolKeys get their natural OTLP types; everything else is a string.
var intKeys = map[string]bool{"http.response.status_code": true, "gen_ai.usage.input_tokens": true, "gen_ai.usage.output_tokens": true, "count": true, "attempt": true, "chunks": true, "ttft_ms": true, "estimated_tokens": true}
var boolKeys = map[string]bool{"gateway.stream": true, "stub": true}

func attrs(m map[string]string, extra ...kvT) []kvT {
	out := make([]kvT, 0, len(m)+len(extra))
	for k, v := range m {
		switch {
		case intKeys[k]:
			if n, err := strconv.ParseInt(v, 10, 64); err == nil {
				out = append(out, kvT{k, map[string]any{"intValue": strconv.FormatInt(n, 10)}})
				continue
			}
		case boolKeys[k]:
			if b, err := strconv.ParseBool(v); err == nil {
				out = append(out, kvT{k, map[string]any{"boolValue": b}})
				continue
			}
		}
		out = append(out, strAttr(k, v))
	}
	return append(out, extra...)
}

func kind(name string, root bool) int {
	switch {
	case root:
		return 2 // SERVER
	case name == "provider.attempt" || name == "provider.stream":
		return 3 // CLIENT
	}
	return 1 // INTERNAL
}

func statusCode(s string) int {
	switch s {
	case "ok":
		return 1
	case "error":
		return 2
	}
	return 0
}

// Payload builds the OTLP request body for a batch (exported for tests).
func (e *Exporter) Payload(batch []item) []byte {
	res := []kvT{strAttr("service.name", e.cfg.ServiceName)}
	if e.cfg.Version != "" {
		res = append(res, strAttr("service.version", e.cfg.Version))
	}
	for k, v := range e.cfg.Resource {
		res = append(res, strAttr(k, v))
	}
	spans := make([]map[string]any, 0, len(batch))
	for _, it := range batch {
		sp := it.sp
		root := strings.HasPrefix(sp.Name, "POST ") || strings.HasPrefix(sp.Name, "GET ")
		start := sp.StartUS * 1000
		s := map[string]any{
			"traceId": it.traceID, "spanId": sp.SpanID, "name": sp.Name, "kind": kind(sp.Name, root),
			"startTimeUnixNano": strconv.FormatInt(start, 10), "endTimeUnixNano": strconv.FormatInt(start+sp.DurUS*1000, 10),
			"status": map[string]any{"code": statusCode(sp.Status)},
		}
		if sp.ParentID != "" {
			s["parentSpanId"] = sp.ParentID
		}
		var extra []kvT
		if root {
			extra = append(extra, strAttr("gateway.request_id", it.reqID))
		}
		s["attributes"] = attrs(sp.Attrs, extra...)
		spans = append(spans, s)
	}
	body, _ := json.Marshal(map[string]any{"resourceSpans": []any{map[string]any{
		"resource":   map[string]any{"attributes": res},
		"scopeSpans": []any{map[string]any{"scope": map[string]any{"name": "ai-gateway", "version": e.cfg.Version}, "spans": spans}},
	}}})
	return body
}

func (e *Exporter) send(batch []item) {
	body := e.Payload(batch)
	hc := e.cfg.HC
	if hc == nil {
		hc = &http.Client{Timeout: 10 * time.Second}
	}
	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		if attempt > 0 {
			time.Sleep(500 * time.Millisecond)
		}
		req, err := http.NewRequest(http.MethodPost, e.url, bytes.NewReader(body))
		if err != nil {
			lastErr = err
			break
		}
		req.Header.Set("Content-Type", "application/json")
		for k, v := range e.cfg.Headers {
			req.Header.Set(k, v)
		}
		resp, err := hc.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 256))
		resp.Body.Close()
		switch {
		case resp.StatusCode/100 == 2:
			e.Sent.Add(int64(len(batch)))
			return
		case resp.StatusCode == 429 || resp.StatusCode >= 500:
			lastErr = &statusErr{resp.StatusCode, string(b)}
			continue
		default: // 4xx: the collector rejected the data or our credentials; retrying cannot help
			lastErr = &statusErr{resp.StatusCode, string(b)}
			attempt = 99
		}
	}
	e.Dropped.Add(int64(len(batch)))
	slog.Warn("could not export traces, dropped", "spans", len(batch), "endpoint", e.url, "err", lastErr)
}

type statusErr struct {
	code int
	body string
}

func (s *statusErr) Error() string {
	return "collector answered " + strconv.Itoa(s.code) + " " + strings.TrimSpace(s.body)
}

// ParseHeaders reads OTEL_EXPORTER_OTLP_HEADERS: "key1=value1,key2=value2".
func ParseHeaders(s string) map[string]string {
	out := map[string]string{}
	for _, p := range strings.Split(s, ",") {
		if k, v, ok := strings.Cut(strings.TrimSpace(p), "="); ok && strings.TrimSpace(k) != "" {
			out[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	return out
}
