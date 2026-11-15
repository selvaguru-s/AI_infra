package otel

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

type collector struct {
	mu   sync.Mutex
	reqs []map[string]any
	hdr  []http.Header
	path []string
	fail atomic.Int32 // answer 503 this many times first
	code int
}

func (c *collector) handler(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	if c.fail.Add(-1) >= 0 {
		w.WriteHeader(503)
		return
	}
	var m map[string]any
	json.Unmarshal(b, &m)
	c.mu.Lock()
	c.reqs = append(c.reqs, m)
	c.hdr = append(c.hdr, r.Header.Clone())
	c.path = append(c.path, r.URL.Path)
	c.mu.Unlock()
	if c.code != 0 {
		w.WriteHeader(c.code)
	}
}

func (c *collector) spans() []map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []map[string]any
	for _, r := range c.reqs {
		for _, rs := range r["resourceSpans"].([]any) {
			for _, ss := range rs.(map[string]any)["scopeSpans"].([]any) {
				for _, s := range ss.(map[string]any)["spans"].([]any) {
					out = append(out, s.(map[string]any))
				}
			}
		}
	}
	return out
}

func record() reqlog.Record {
	us := time.Date(2026, 11, 15, 10, 0, 0, 0, time.UTC).UnixMicro()
	return reqlog.Record{RequestID: "req_1", TraceID: "4bf92f3577b34da6a3ce929d0e0e4736", Spans: []reqlog.Span{
		{SpanID: "00f067aa0ba902b7", ParentID: "aaaaaaaaaaaaaaaa", Name: "POST /v1/chat/completions", StartUS: us, DurUS: 250_000, Status: "ok",
			Attrs: map[string]string{"http.response.status_code": "200", "gen_ai.usage.input_tokens": "10", "gateway.stream": "false", "org.id": "o1", "gen_ai.system": "openai"}},
		{SpanID: "1111111111111111", ParentID: "00f067aa0ba902b7", Name: "provider.attempt", StartUS: us + 1000, DurUS: 200_000, Status: "error", Attrs: map[string]string{"provider": "openai", "outcome": "server_error", "attempt": "1"}},
		{SpanID: "2222222222222222", ParentID: "00f067aa0ba902b7", Name: "guardrails.input", StartUS: us + 2000, Attrs: map[string]string{"stub": "true"}},
	}}
}

func TestPayloadIsValidOTLPJSON(t *testing.T) {
	c := &collector{}
	srv := httptest.NewServer(http.HandlerFunc(c.handler))
	defer srv.Close()
	e := New(Config{Endpoint: srv.URL, ServiceName: "gw-test", Version: "1.2.3", Headers: map[string]string{"x-api-key": "secret"}, Resource: map[string]string{"deployment.environment": "dev"}, Interval: 50 * time.Millisecond})
	e.Emit(record())
	e.Close(context.Background())
	if len(c.path) != 1 || c.path[0] != "/v1/traces" || c.hdr[0].Get("Content-Type") != "application/json" || c.hdr[0].Get("x-api-key") != "secret" {
		t.Fatalf("%v %v", c.path, c.hdr)
	}
	rs := c.reqs[0]["resourceSpans"].([]any)[0].(map[string]any)
	attrs := map[string]string{}
	for _, a := range rs["resource"].(map[string]any)["attributes"].([]any) {
		m := a.(map[string]any)
		attrs[m["key"].(string)] = m["value"].(map[string]any)["stringValue"].(string)
	}
	if attrs["service.name"] != "gw-test" || attrs["service.version"] != "1.2.3" || attrs["deployment.environment"] != "dev" {
		t.Fatalf("%v", attrs)
	}
	sp := c.spans()
	if len(sp) != 3 {
		t.Fatalf("%d", len(sp))
	}
	root := sp[0]
	if root["traceId"] != "4bf92f3577b34da6a3ce929d0e0e4736" || root["spanId"] != "00f067aa0ba902b7" || root["parentSpanId"] != "aaaaaaaaaaaaaaaa" || root["name"] != "POST /v1/chat/completions" || root["kind"] != float64(2) {
		t.Fatalf("%v", root)
	}
	// 64-bit times are strings in OTLP/JSON, in NANOseconds
	if root["startTimeUnixNano"] != "1794736800000000000" || root["endTimeUnixNano"] != "1794736800250000000" {
		t.Fatalf("times: %v %v", root["startTimeUnixNano"], root["endTimeUnixNano"])
	}
	if root["status"].(map[string]any)["code"] != float64(1) || sp[1]["status"].(map[string]any)["code"] != float64(2) || sp[1]["kind"] != float64(3) || sp[2]["kind"] != float64(1) {
		t.Fatal("status codes and kinds")
	}
	typed := map[string]map[string]any{}
	for _, a := range root["attributes"].([]any) {
		m := a.(map[string]any)
		typed[m["key"].(string)] = m["value"].(map[string]any)
	}
	if typed["http.response.status_code"]["intValue"] != "200" || typed["gateway.stream"]["boolValue"] != false || typed["gen_ai.system"]["stringValue"] != "openai" || typed["gateway.request_id"]["stringValue"] != "req_1" {
		t.Fatalf("attribute types: %v", typed)
	}
	if _, has := sp[1]["parentSpanId"]; !has || sp[1]["parentSpanId"] != "00f067aa0ba902b7" {
		t.Fatal("child spans point at the root")
	}
}

func TestEndpointNormalisationAndNilSafety(t *testing.T) {
	if New(Config{}) != nil {
		t.Fatal("no endpoint, no exporter")
	}
	var e *Exporter
	e.Emit(record()) // must not panic
	e.Close(context.Background())
	for in, want := range map[string]string{"http://c:4318": "http://c:4318/v1/traces", "http://c:4318/": "http://c:4318/v1/traces", "https://tempo/otlp/v1/traces": "https://tempo/otlp/v1/traces"} {
		x := New(Config{Endpoint: in})
		if x.url != want {
			t.Errorf("%s -> %s", in, x.url)
		}
		x.Close(context.Background())
	}
}

func TestBatchingRetryAndDropping(t *testing.T) {
	c := &collector{}
	c.fail.Store(1) // first attempt answers 503
	srv := httptest.NewServer(http.HandlerFunc(c.handler))
	defer srv.Close()
	e := New(Config{Endpoint: srv.URL, BatchSize: 2, Interval: time.Hour})
	e.Emit(record()) // 3 spans: one batch of 2 (flushed at once) + a final batch of 1 at Close
	e.Close(context.Background())
	if len(c.spans()) != 3 || e.Sent.Load() != 3 || e.Dropped.Load() != 0 {
		t.Fatalf("a 503 is retried once: spans=%d sent=%d dropped=%d", len(c.spans()), e.Sent.Load(), e.Dropped.Load())
	}
	// a rejecting collector (401) is not hammered and the spans are dropped, never blocking the caller
	bad := &collector{code: 401}
	srv2 := httptest.NewServer(http.HandlerFunc(bad.handler))
	defer srv2.Close()
	e2 := New(Config{Endpoint: srv2.URL, Interval: time.Hour})
	e2.Emit(record())
	e2.Close(context.Background())
	if len(bad.reqs) != 1 || e2.Dropped.Load() != 3 {
		t.Fatalf("4xx: one request, dropped %d", e2.Dropped.Load())
	}
	// an unreachable collector
	e3 := New(Config{Endpoint: "http://127.0.0.1:1", Interval: time.Hour})
	start := time.Now()
	for i := 0; i < 50; i++ {
		e3.Emit(record())
	}
	if time.Since(start) > time.Second {
		t.Fatal("Emit must never block on a dead collector")
	}
	e3.Close(context.Background())
	if e3.Dropped.Load() == 0 {
		t.Fatal("dropped spans are counted")
	}
}

func TestFullQueueDropsInsteadOfBlocking(t *testing.T) {
	e := New(Config{Endpoint: "http://127.0.0.1:1", QueueSize: 5, Interval: time.Hour, BatchSize: 1000})
	start := time.Now()
	for i := 0; i < 1000; i++ {
		e.Emit(record())
	}
	if time.Since(start) > time.Second || e.Dropped.Load() == 0 {
		t.Fatalf("%v dropped=%d", time.Since(start), e.Dropped.Load())
	}
	e.Close(context.Background())
}

func TestUnsampledRecordsExportNothing(t *testing.T) {
	c := &collector{}
	srv := httptest.NewServer(http.HandlerFunc(c.handler))
	defer srv.Close()
	e := New(Config{Endpoint: srv.URL, Interval: 20 * time.Millisecond})
	r := record()
	r.Spans = nil
	e.Emit(r)
	e.Close(context.Background())
	if len(c.reqs) != 0 {
		t.Fatal("a request without spans sends nothing")
	}
}

func TestParseHeaders(t *testing.T) {
	h := ParseHeaders("Authorization=Bearer abc, x-tenant = t1 ,bad,=nokey")
	if len(h) != 2 || h["Authorization"] != "Bearer abc" || h["x-tenant"] != "t1" {
		t.Fatalf("%v", h)
	}
}
