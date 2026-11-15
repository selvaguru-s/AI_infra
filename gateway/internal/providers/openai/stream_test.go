package openai

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/providers"
)

func sseServer(t *testing.T, body string, onReq func(map[string]json.RawMessage)) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if onReq != nil {
			b, _ := io.ReadAll(r.Body)
			var m map[string]json.RawMessage
			json.Unmarshal(b, &m)
			onReq(m)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Write([]byte(body))
	}))
}

func openStream(t *testing.T, url, req string) providers.ChatStream {
	t.Helper()
	st, err := New().ChatStream(context.Background(), call(t, url, "gpt-5-mini", req))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	return st
}

const sreq = `{"model":"m","stream":true,"messages":[{"role":"user","content":"x"}]}`

func drain(st providers.ChatStream) (chunks []*providers.StreamChunk, err error) {
	for {
		c, e := st.Next()
		if e == io.EOF {
			return chunks, nil
		}
		if e != nil {
			return chunks, e
		}
		chunks = append(chunks, c)
	}
}

func TestStreamParsesChunksUsageAndDone(t *testing.T) {
	var sent map[string]json.RawMessage
	srv := sseServer(t,
		"data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}],\"usage\":null}\n\n"+
			": keep-alive comment\n\n"+
			"event: ignored\ndata: {\"choices\":[{\"delta\":{\"content\":\"Hi\"},\"finish_reason\":null}],\"usage\":null}\n\n"+
			"data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":null}\n\n"+
			"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":3,\"total_tokens\":13,\"prompt_tokens_details\":{\"cached_tokens\":4}}}\n\n"+
			"data: [DONE]\n\n", func(m map[string]json.RawMessage) { sent = m })
	defer srv.Close()
	chunks, err := drain(openStream(t, srv.URL, `{"model":"m","stream":true,"stream_options":{"include_obfuscation":false},"messages":[{"role":"user","content":"x"}]}`))
	if err != nil || len(chunks) != 4 {
		t.Fatalf("want 4 chunks and a clean end, got %d %v", len(chunks), err)
	}
	if string(chunks[1].Data) != `{"choices":[{"delta":{"content":"Hi"},"finish_reason":null}],"usage":null}` || chunks[1].Usage != nil {
		t.Fatalf("content chunk must pass through byte for byte: %s", chunks[1].Data)
	}
	last := chunks[3]
	if last.Usage == nil || !last.UsageOnly || last.Usage.PromptTokens != 10 || last.Usage.CompletionTokens != 3 || last.Usage.CachedTokens != 4 {
		t.Fatalf("usage chunk not detected: %+v %+v", last, last.Usage)
	}
	// upstream was told to include usage, and the caller's other stream_options survived
	var so map[string]json.RawMessage
	json.Unmarshal(sent["stream_options"], &so)
	if string(so["include_usage"]) != "true" || string(so["include_obfuscation"]) != "false" || string(sent["model"]) != `"gpt-5-mini"` {
		t.Fatalf("upstream request wrong: %v", sent)
	}
}

func TestStreamHandlesCRLFAndMultiLineData(t *testing.T) {
	srv := sseServer(t, "data: {\"a\":1}\r\n\r\ndata: line1\ndata: line2\n\ndata: [DONE]\r\n\r\n", nil)
	defer srv.Close()
	chunks, err := drain(openStream(t, srv.URL, sreq))
	if err != nil || len(chunks) != 2 || string(chunks[0].Data) != `{"a":1}` || string(chunks[1].Data) != "line1\nline2" {
		t.Fatalf("got %v %v", chunks, err)
	}
}

func TestStreamErrorEventMidStream(t *testing.T) {
	srv := sseServer(t, "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\ndata: {\"error\":{\"message\":\"The server had an error\",\"type\":\"server_error\"}}\n\n", nil)
	defer srv.Close()
	chunks, err := drain(openStream(t, srv.URL, sreq))
	var pe *providers.Error
	if len(chunks) != 1 || !errors.As(err, &pe) || pe.Kind != providers.KindServer || !pe.Retryable() || pe.Message != "The server had an error" {
		t.Fatalf("want 1 chunk then a server error, got %d %v", len(chunks), err)
	}
}

func TestStreamTruncatedWithoutDone(t *testing.T) {
	srv := sseServer(t, "data: {\"choices\":[{\"delta\":{\"content\":\"a\"},\"finish_reason\":null}]}\n\n", nil) // closes, no finish, no [DONE]
	defer srv.Close()
	chunks, err := drain(openStream(t, srv.URL, sreq))
	var pe *providers.Error
	if len(chunks) != 1 || !errors.As(err, &pe) || pe.Kind != providers.KindNetwork {
		t.Fatalf("truncated stream must be an error, got %d %v", len(chunks), err)
	}
	// ...but a provider that finishes properly and merely omits [DONE] is fine
	srv2 := sseServer(t, "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n", nil)
	defer srv2.Close()
	if chunks, err := drain(openStream(t, srv2.URL, sreq)); err != nil || len(chunks) != 1 {
		t.Fatalf("complete stream without [DONE] should end cleanly, got %d %v", len(chunks), err)
	}
}

func TestStreamOpenErrorsUseSameClassification(t *testing.T) {
	for status, kind := range map[int]providers.ErrKind{400: providers.KindBadRequest, 401: providers.KindAuth, 429: providers.KindRateLimit, 503: providers.KindServer} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(status)
			w.Write([]byte(`{"error":{"message":"nope"}}`))
		}))
		_, err := New().ChatStream(context.Background(), call(t, srv.URL, "gpt-5", sreq))
		srv.Close()
		if pe, ok := err.(*providers.Error); !ok || pe.Kind != kind || pe.Message != "nope" {
			t.Errorf("status %d: got %v", status, err)
		}
	}
}

func TestStreamContextCancelAbortsUpstream(t *testing.T) {
	upstreamGone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n"))
		w.(http.Flusher).Flush()
		<-r.Context().Done() // the gateway hanging up is what ends this handler
		close(upstreamGone)
	}))
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	st, err := New().ChatStream(ctx, call(t, srv.URL, "gpt-5", sreq))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.Next(); err != nil {
		t.Fatal(err)
	}
	cancel()
	if _, err := st.Next(); err == nil {
		t.Fatal("Next after cancel must fail")
	}
	select {
	case <-upstreamGone:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream connection was not closed after the context was cancelled")
	}
}

func TestStreamCloseAbortsUpstream(t *testing.T) {
	upstreamGone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n"))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(upstreamGone)
	}))
	defer srv.Close()
	st, err := New().ChatStream(context.Background(), call(t, srv.URL, "gpt-5", sreq))
	if err != nil {
		t.Fatal(err)
	}
	st.Next()
	st.Close()
	select {
	case <-upstreamGone:
	case <-time.After(2 * time.Second):
		t.Fatal("Close did not abort the upstream request")
	}
}

func TestStreamMaxTokensTranslationApplies(t *testing.T) {
	var sent map[string]json.RawMessage
	srv := sseServer(t, "data: [DONE]\n\n", func(m map[string]json.RawMessage) { sent = m })
	defer srv.Close()
	st, _ := New().ChatStream(context.Background(), call(t, srv.URL, "gpt-5", `{"model":"m","stream":true,"max_tokens":9,"messages":[{"role":"user","content":"x"}]}`))
	drain(st)
	if _, has := sent["max_tokens"]; has || string(sent["max_completion_tokens"]) != "9" || !strings.Contains(string(sent["stream_options"]), "include_usage") {
		t.Fatalf("stream request edits wrong: %v", sent)
	}
}
