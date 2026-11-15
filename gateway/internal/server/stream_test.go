package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

type streamItem struct {
	chunk *providers.StreamChunk
	err   error
	block bool // wait here until the stream is closed or its context ends
}

type fakeStream struct {
	ctx    context.Context
	items  []streamItem
	i      int
	closed atomic.Bool
	done   chan struct{}
	once   sync.Once
}

func newFakeStream(items ...streamItem) *fakeStream {
	return &fakeStream{items: items, done: make(chan struct{})}
}

func (f *fakeStream) Next() (*providers.StreamChunk, error) {
	if f.i >= len(f.items) {
		return nil, io.EOF
	}
	it := f.items[f.i]
	f.i++
	if it.block {
		select {
		case <-f.done:
		case <-f.ctx.Done():
		}
		return nil, &providers.Error{Provider: "openai", Kind: providers.KindNetwork, Message: "aborted"}
	}
	return it.chunk, it.err
}

func (f *fakeStream) Close() error {
	f.closed.Store(true)
	f.once.Do(func() { close(f.done) })
	return nil
}

func ck(s string) streamItem { return streamItem{chunk: &providers.StreamChunk{Data: []byte(s)}} }
func usageCk(p, c int, only bool) streamItem {
	return streamItem{chunk: &providers.StreamChunk{Data: []byte(`{"choices":[],"usage":{"prompt_tokens":1}}`),
		Usage: &chat.Usage{PromptTokens: p, CompletionTokens: c, TotalTokens: p + c}, UsageOnly: only}}
}

type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) { s.mu.Lock(); defer s.mu.Unlock(); return s.b.Write(p) }
func (s *syncBuf) String() string              { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

func streamEnv(prov *fakeProvider, log io.Writer, tweak func(*Deps)) http.Handler {
	d := Deps{Keys: &fakeStore{}, Providers: providers.NewRegistry(prov), Creds: fakeCreds{"openai": true},
		Models: fakeModels{"gpt-5": {PublicName: "gpt-5", Capabilities: catalog.Capabilities{Chat: true},
			Routes: []catalog.Route{{Provider: "openai", ProviderModelID: "gpt-5", Priority: 1, Enabled: true, InputPrice: 2, OutputPrice: 10}}}},
		Log: slog.New(slog.NewJSONHandler(log, nil))}
	if tweak != nil {
		tweak(&d)
	}
	return New(d)
}

const streamBody = `{"model":"gpt-5","stream":true,"messages":[{"role":"user","content":"hi"}]}`

func TestStreamForwardsChunksAndDone(t *testing.T) {
	st := newFakeStream(ck(`{"choices":[{"delta":{"role":"assistant"}}]}`), ck(`{"choices":[{"delta":{"content":"Hel"}}]}`),
		ck(`{"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}`), usageCk(1000, 500, true))
	prov := &fakeProvider{name: "openai", stream: st}
	var logs syncBuf
	rec := post(streamEnv(prov, &logs, nil), streamBody, goodKey)

	if rec.Code != 200 || rec.Header().Get("Content-Type") != "text/event-stream" || rec.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("bad stream headers: %d %v", rec.Code, rec.Header())
	}
	if rec.Header().Get("x-model-used") != "gpt-5" || rec.Header().Get("x-gateway-provider") != "openai" {
		t.Error("route headers missing on stream")
	}
	want := "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\n\n" +
		"data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\n" +
		"data: {\"choices\":[{\"delta\":{\"content\":\"lo\"},\"finish_reason\":\"stop\"}]}\n\n" +
		"data: [DONE]\n\n"
	if rec.Body.String() != want { // the usage-only chunk is NOT forwarded: the caller did not ask for it
		t.Fatalf("body:\n%q\nwant:\n%q", rec.Body.String(), want)
	}
	if !st.closed.Load() {
		t.Error("upstream stream must be closed when done")
	}
	// usage still captured for billing: 1000*2 + 500*10 = 7000/1M = $0.007
	if l := logs.String(); !strings.Contains(l, `"outcome":"completed"`) || !strings.Contains(l, `"cost_usd":0.007`) || !strings.Contains(l, `"usage_known":true`) {
		t.Fatalf("log missing outcome/cost: %s", l)
	}
	if len(prov.streamCalls) != 1 || !prov.streamCalls[0].Req.Stream {
		t.Fatal("provider should have been asked to stream")
	}
}

func TestStreamForwardsUsageChunkWhenCallerAsked(t *testing.T) {
	st := newFakeStream(ck(`{"choices":[{"delta":{"content":"x"}}]}`), usageCk(10, 2, true))
	body := `{"model":"gpt-5","stream":true,"stream_options":{"include_usage":true},"messages":[{"role":"user","content":"hi"}]}`
	rec := post(streamEnv(&fakeProvider{name: "openai", stream: st}, io.Discard, nil), body, goodKey)
	if !strings.Contains(rec.Body.String(), `"usage":{"prompt_tokens":1}`) || !strings.HasSuffix(rec.Body.String(), "data: [DONE]\n\n") {
		t.Fatalf("usage chunk should be forwarded: %q", rec.Body.String())
	}
}

func TestStreamErrorBeforeFirstChunkIsNormalHTTPError(t *testing.T) {
	// failing to open the stream
	rec := post(streamEnv(&fakeProvider{name: "openai", streamErr: &providers.Error{Provider: "openai", Kind: providers.KindRateLimit, Status: 429, Message: "slow", RetryAfter: 3 * time.Second}}, io.Discard, nil), streamBody, goodKey)
	if rec.Code != 429 || rec.Header().Get("Retry-After") != "3" || rec.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("want JSON 429, got %d %v %s", rec.Code, rec.Header(), rec.Body)
	}
	// failing on the very first read
	st := newFakeStream(streamItem{err: &providers.Error{Provider: "openai", Kind: providers.KindServer, Message: "boom"}})
	rec = post(streamEnv(&fakeProvider{name: "openai", stream: st}, io.Discard, nil), streamBody, goodKey)
	if rec.Code != 502 || strings.Contains(rec.Body.String(), "data:") {
		t.Fatalf("want JSON 502 (headers not yet committed), got %d %s", rec.Code, rec.Body)
	}
	if !st.closed.Load() {
		t.Error("stream must be closed after a failed first read")
	}
	// empty stream
	rec = post(streamEnv(&fakeProvider{name: "openai", stream: newFakeStream()}, io.Discard, nil), streamBody, goodKey)
	if rec.Code != 502 {
		t.Fatalf("empty stream should be a 502, got %d", rec.Code)
	}
}

func TestStreamMidStreamErrorEndsWithErrorEventAndNoDone(t *testing.T) {
	st := newFakeStream(ck(`{"choices":[{"delta":{"content":"a"}}]}`),
		streamItem{err: &providers.Error{Provider: "openai", Kind: providers.KindServer, Message: "secret internal detail sk-123"}})
	var logs syncBuf
	rec := post(streamEnv(&fakeProvider{name: "openai", stream: st}, &logs, nil), streamBody, goodKey)
	if rec.Code != 200 {
		t.Fatalf("status was already committed as 200, got %d", rec.Code)
	}
	body := rec.Body.String()
	events := strings.Split(strings.TrimSpace(body), "\n\n")
	if len(events) != 2 || !strings.HasPrefix(events[1], `data: {"error":`) {
		t.Fatalf("want [chunk, error event], got %q", body)
	}
	if strings.Contains(body, "[DONE]") || strings.Contains(body, "sk-123") {
		t.Fatalf("no [DONE] after an error and no provider detail leaked: %q", body)
	}
	var ev struct {
		Error struct{ Code string } `json:"error"`
	}
	json.Unmarshal([]byte(strings.TrimPrefix(events[1], "data: ")), &ev)
	if ev.Error.Code != "upstream_error" {
		t.Errorf("error code %q", ev.Error.Code)
	}
	if !strings.Contains(logs.String(), `"outcome":"upstream_error"`) || !st.closed.Load() {
		t.Fatalf("outcome not logged or stream not closed: %s", logs.String())
	}
}

func TestStreamIdleTimeoutEndsWithTimeoutEvent(t *testing.T) {
	st := newFakeStream(ck(`{"choices":[{"delta":{"content":"a"}}]}`), streamItem{block: true})
	rec := post(streamEnv(&fakeProvider{name: "openai", stream: st}, io.Discard, func(d *Deps) { d.StreamIdleTimeout = 80 * time.Millisecond }), streamBody, goodKey)
	if !strings.Contains(rec.Body.String(), `"code":"upstream_timeout"`) || strings.Contains(rec.Body.String(), "[DONE]") {
		t.Fatalf("want a timeout error event, got %q", rec.Body.String())
	}
	if !st.closed.Load() {
		t.Error("stalled upstream must be closed")
	}
}

func TestStreamFirstTokenTimeoutIsHTTP504(t *testing.T) {
	st := newFakeStream(streamItem{block: true})
	rec := post(streamEnv(&fakeProvider{name: "openai", stream: st}, io.Discard, func(d *Deps) { d.StreamIdleTimeout = 80 * time.Millisecond }), streamBody, goodKey)
	if rec.Code != 504 {
		t.Fatalf("no first token in time should be a 504, got %d %s", rec.Code, rec.Body)
	}
}

func TestStreamClientDisconnectClosesUpstream(t *testing.T) {
	st := newFakeStream(ck(`{"choices":[{"delta":{"content":"a"}}]}`), streamItem{block: true})
	var logs syncBuf
	srv := httptest.NewServer(streamEnv(&fakeProvider{name: "openai", stream: st}, &logs, nil))
	defer srv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, "POST", srv.URL+"/v1/chat/completions", strings.NewReader(streamBody))
	req.Header.Set("Authorization", "Bearer "+goodKey)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 64)
	if n, _ := resp.Body.Read(buf); n == 0 { // first event arrived incrementally, while the stream is still open
		t.Fatal("expected the first chunk before the stream ended")
	}
	cancel() // client walks away mid-stream
	resp.Body.Close()

	deadline := time.Now().Add(2 * time.Second)
	for !st.closed.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !st.closed.Load() {
		t.Fatal("upstream stream was not closed after the client disconnected")
	}
	for i := 0; i < 100 && !strings.Contains(logs.String(), "chat.stream"); i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if l := logs.String(); !strings.Contains(l, `"outcome":"client_disconnected"`) || strings.Contains(l, `"outcome":"upstream_error"`) {
		t.Fatalf("a client disconnect must not be reported as an upstream error: %s", l)
	}
}
