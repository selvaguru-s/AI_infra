package anthropic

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

	ant "github.com/selva/ai-gateway/gateway/internal/anthropic"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

func ev(name, data string) string { return "event: " + name + "\ndata: " + data + "\n\n" }

const (
	evStart = `{"type":"message_start","message":{"id":"msg_s1","type":"message","role":"assistant","model":"claude-haiku-5-5","content":[],"usage":{"input_tokens":10,"output_tokens":1,"cache_read_input_tokens":30}}}`
	evBlock = `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`
	evHel   = `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}`
	evLo    = `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}`
	evStop0 = `{"type":"content_block_stop","index":0}`
	evMD    = `{"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":6}}`
	evMS    = `{"type":"message_stop"}`
)

func goodStream() string {
	return ev("message_start", evStart) + ev("ping", `{"type":"ping"}`) + ev("content_block_start", evBlock) +
		ev("content_block_delta", evHel) + ev("content_block_delta", evLo) + ev("content_block_stop", evStop0) +
		ev("message_delta", evMD) + ev("message_stop", evMS)
}

func sseUpstream(t *testing.T, body string, onReq func(map[string]json.RawMessage, http.Header)) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if onReq != nil {
			b, _ := io.ReadAll(r.Body)
			var m map[string]json.RawMessage
			json.Unmarshal(b, &m)
			onReq(m, r.Header)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("request-id", "req_stream")
		w.Write([]byte(body))
	}))
}

func drain(st providers.ChatStream) (out []*providers.StreamChunk, err error) {
	for {
		c, e := st.Next()
		if e == io.EOF {
			return out, nil
		}
		if e != nil {
			return out, e
		}
		out = append(out, c)
	}
}

func TestChatStreamConvertsEventsToOpenAIChunks(t *testing.T) {
	var sent map[string]json.RawMessage
	var hdr http.Header
	srv := sseUpstream(t, goodStream(), func(m map[string]json.RawMessage, h http.Header) { sent, hdr = m, h })
	defer srv.Close()
	st, err := New().ChatStream(context.Background(), chatCall(t, srv.URL, `{"model":"x","stream":true,"messages":[{"role":"user","content":"hi"}]}`, 64000))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	chunks, err := drain(st)
	if err != nil {
		t.Fatal(err)
	}
	if string(sent["stream"]) != "true" || string(sent["model"]) != `"claude-haiku-5-5"` || string(sent["max_tokens"]) != "8192" || hdr.Get("Accept") != "text/event-stream" {
		t.Fatalf("upstream request: %v %v", sent, hdr)
	}
	if len(chunks) != 5 { // role, Hel, lo, finish, usage
		t.Fatalf("want 5 chunks, got %d", len(chunks))
	}
	if !strings.Contains(string(chunks[1].Data), `"content":"Hel"`) || !strings.Contains(string(chunks[3].Data), `"finish_reason":"stop"`) {
		t.Errorf("chunks: %s | %s", chunks[1].Data, chunks[3].Data)
	}
	u := chunks[4]
	if !u.UsageOnly || u.Usage == nil || u.Usage.PromptTokens != 40 || u.Usage.CachedTokens != 30 || u.Usage.CompletionTokens != 6 {
		t.Fatalf("usage chunk: %+v", u.Usage)
	}
}

func TestChatStreamOpenErrorsAndMidStreamErrors(t *testing.T) {
	// open error
	srv := upstream(t, 529, `{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`, nil, nil)
	_, err := New().ChatStream(context.Background(), chatCall(t, srv.URL, `{"model":"x","stream":true,"messages":[{"role":"user","content":"hi"}]}`, 0))
	srv.Close()
	if pe, ok := err.(*providers.Error); !ok || pe.Kind != providers.KindServer || !pe.Retryable() || pe.Code != "overloaded_error" {
		t.Fatalf("open error: %v", err)
	}
	// untranslatable request is a 400-class error before any HTTP call
	if _, err := New().ChatStream(context.Background(), chatCall(t, "http://127.0.0.1:1", `{"model":"x","n":2,"stream":true,"messages":[{"role":"user","content":"hi"}]}`, 0)); err == nil {
		t.Fatal("n>1 must be rejected")
	}
	// in-stream error event
	body := ev("message_start", evStart) + ev("error", `{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`)
	srv = sseUpstream(t, body, nil)
	defer srv.Close()
	st, _ := New().ChatStream(context.Background(), chatCall(t, srv.URL, `{"model":"x","stream":true,"messages":[{"role":"user","content":"hi"}]}`, 0))
	chunks, err := drain(st)
	if pe, ok := err.(*providers.Error); len(chunks) != 1 || !ok || pe.Kind != providers.KindServer || pe.Code != "overloaded_error" {
		t.Fatalf("want 1 chunk then a classified error: %d %v", len(chunks), err)
	}
	// rate limit event keeps its class
	srv2 := sseUpstream(t, ev("error", `{"type":"error","error":{"type":"rate_limit_error","message":"slow"}}`), nil)
	defer srv2.Close()
	st, _ = New().ChatStream(context.Background(), chatCall(t, srv2.URL, `{"model":"x","stream":true,"messages":[{"role":"user","content":"hi"}]}`, 0))
	if _, err := drain(st); err == nil || err.(*providers.Error).Kind != providers.KindRateLimit {
		t.Fatalf("rate_limit_error event: %v", err)
	}
}

func TestChatStreamTruncated(t *testing.T) {
	srv := sseUpstream(t, ev("message_start", evStart)+ev("content_block_start", evBlock)+ev("content_block_delta", evHel), nil) // no message_stop
	defer srv.Close()
	st, _ := New().ChatStream(context.Background(), chatCall(t, srv.URL, `{"model":"x","stream":true,"messages":[{"role":"user","content":"hi"}]}`, 0))
	chunks, err := drain(st)
	if pe, ok := err.(*providers.Error); len(chunks) != 2 || !ok || pe.Kind != providers.KindNetwork {
		t.Fatalf("truncated stream must be an error: %d %v", len(chunks), err)
	}
}

func TestMessagesStreamIsByteExactPassthroughWithUsage(t *testing.T) {
	var sent map[string]json.RawMessage
	var hdr http.Header
	srv := sseUpstream(t, goodStream(), func(m map[string]json.RawMessage, h http.Header) { sent, hdr = m, h })
	defer srv.Close()
	req, _ := ant.ParseMessagesRequest([]byte(`{"model":"claude-sonnet-5.5","max_tokens":50,"stream":true,"thinking":{"type":"enabled","budget_tokens":1024},
	  "system":[{"type":"text","text":"x","cache_control":{"type":"ephemeral"}}],"messages":[{"role":"user","content":"hi"}]}`))
	h := http.Header{}
	h.Set("anthropic-beta", "prompt-caching-2024-07-31")
	st, err := New().MessagesStream(context.Background(), providers.MessagesCall{Req: req, Route: catalog.Route{ProviderModelID: "claude-sonnet-5-5"},
		Cred: providers.Credential{APIKey: "k", BaseURL: srv.URL}, Headers: h})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	chunks, err := drain(st)
	if err != nil {
		t.Fatal(err)
	}
	if string(sent["model"]) != `"claude-sonnet-5-5"` || !strings.Contains(string(sent["system"]), "cache_control") || !strings.Contains(string(sent["thinking"]), "budget") || hdr.Get("anthropic-beta") == "" {
		t.Fatalf("native request lost fields: %v %v", sent, hdr)
	}
	wantNames := []string{"message_start", "ping", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "message_delta", "message_stop"}
	wantData := []string{evStart, `{"type":"ping"}`, evBlock, evHel, evLo, evStop0, evMD, evMS}
	if len(chunks) != len(wantNames) {
		t.Fatalf("got %d events", len(chunks))
	}
	for i, c := range chunks {
		if c.Event != wantNames[i] || string(c.Data) != wantData[i] {
			t.Errorf("event %d: %q %q", i, c.Event, c.Data)
		}
	}
	// usage snapshots: after message_start (input known, output 1), after message_delta (final)
	if u := chunks[0].Usage; u == nil || u.PromptTokens != 40 || u.CompletionTokens != 1 || u.CachedTokens != 30 {
		t.Errorf("start usage: %+v", u)
	}
	if u := chunks[6].Usage; u == nil || u.PromptTokens != 40 || u.CompletionTokens != 6 {
		t.Errorf("final usage: %+v", u)
	}
	if chunks[3].Usage != nil {
		t.Error("deltas carry no usage")
	}
}

func TestMessagesStreamErrors(t *testing.T) {
	req, _ := ant.ParseMessagesRequest([]byte(`{"model":"m","max_tokens":5,"stream":true,"messages":[{"role":"user","content":"x"}]}`))
	call := func(url string) providers.MessagesCall {
		return providers.MessagesCall{Req: req, Cred: providers.Credential{APIKey: "k", BaseURL: url}}
	}
	srv := upstream(t, 401, `{"type":"error","error":{"type":"authentication_error","message":"bad key"}}`, nil, nil)
	_, err := New().MessagesStream(context.Background(), call(srv.URL))
	srv.Close()
	if pe, ok := err.(*providers.Error); !ok || pe.Kind != providers.KindAuth {
		t.Fatalf("open error: %v", err)
	}
	srv = sseUpstream(t, ev("message_start", evStart)+ev("error", `{"type":"error","error":{"type":"api_error","message":"boom"}}`), nil)
	defer srv.Close()
	st, _ := New().MessagesStream(context.Background(), call(srv.URL))
	chunks, err := drain(st)
	if pe, ok := err.(*providers.Error); len(chunks) != 1 || !ok || pe.Kind != providers.KindServer {
		t.Fatalf("in-stream error: %d %v", len(chunks), err)
	}
	srv2 := sseUpstream(t, ev("message_start", evStart), nil) // truncated
	defer srv2.Close()
	st, _ = New().MessagesStream(context.Background(), call(srv2.URL))
	if _, err := drain(st); err == nil || err.(*providers.Error).Kind != providers.KindNetwork {
		t.Fatalf("truncated: %v", err)
	}
}

func TestStreamsAbortUpstreamOnCloseAndCancel(t *testing.T) {
	for name, open := range map[string]func(ctx context.Context, url string) (providers.ChatStream, error){
		"chat": func(ctx context.Context, url string) (providers.ChatStream, error) {
			return New().ChatStream(ctx, chatCall(t, url, `{"model":"x","stream":true,"messages":[{"role":"user","content":"hi"}]}`, 0))
		},
		"native": func(ctx context.Context, url string) (providers.ChatStream, error) {
			req, _ := ant.ParseMessagesRequest([]byte(`{"model":"m","max_tokens":5,"stream":true,"messages":[{"role":"user","content":"x"}]}`))
			return New().MessagesStream(ctx, providers.MessagesCall{Req: req, Cred: providers.Credential{APIKey: "k", BaseURL: url}})
		},
	} {
		for _, how := range []string{"close", "cancel"} {
			gone := make(chan struct{})
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Write([]byte(ev("message_start", evStart)))
				w.(http.Flusher).Flush()
				<-r.Context().Done()
				close(gone)
			}))
			ctx, cancel := context.WithCancel(context.Background())
			st, err := open(ctx, srv.URL)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := st.Next(); err != nil {
				t.Fatal(err)
			}
			if how == "close" {
				st.Close()
			} else {
				cancel()
			}
			select {
			case <-gone:
			case <-time.After(2 * time.Second):
				t.Errorf("%s/%s: upstream connection not closed", name, how)
			}
			cancel()
			srv.Close()
		}
	}
	_ = errors.New
}
