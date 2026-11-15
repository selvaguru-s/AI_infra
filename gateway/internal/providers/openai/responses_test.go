package openai

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/responses"
)

func rCall(t *testing.T, url string) providers.ResponsesCall {
	t.Helper()
	req, err := responses.Parse([]byte(`{"model":"public","input":"hi","reasoning":{"effort":"low"},"stream":false}`))
	if err != nil {
		t.Fatal(err)
	}
	return providers.ResponsesCall{Req: req, Route: catalog.Route{ProviderModelID: "gpt-5-mini"}, Cred: providers.Credential{APIKey: "k", BaseURL: url}, RequestID: "r"}
}

const respOK = `{"id":"resp_1","object":"response","status":"completed","model":"gpt-5-mini","output":[],"usage":{"input_tokens":12,"output_tokens":4,"total_tokens":16,"input_tokens_details":{"cached_tokens":8}}}`

func TestNativeResponsesRequestAndUsage(t *testing.T) {
	var path, query, auth string
	var body map[string]json.RawMessage
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path, query, auth = r.URL.Path, r.URL.RawQuery, r.Header.Get("Authorization")+r.Header.Get("api-key")
		b, _ := io.ReadAll(r.Body)
		json.Unmarshal(b, &body)
		w.Header().Set("x-request-id", "up1")
		w.Write([]byte(respOK))
	}))
	defer srv.Close()
	for _, c := range []struct {
		a          *Adapter
		path, auth string
	}{{New(), "/v1/responses", "Bearer k"}, {NewAzure(""), "/openai/v1/responses", "k"}} {
		res, err := c.a.Responses(context.Background(), rCall(t, srv.URL))
		if err != nil {
			t.Fatalf("%s: %v", c.a.Name(), err)
		}
		if path != c.path || query != "" || auth != c.auth {
			t.Errorf("%s: %s %s %s", c.a.Name(), path, query, auth)
		}
		if string(body["model"]) != `"gpt-5-mini"` || string(body["store"]) != "false" || string(body["reasoning"]) != `{"effort":"low"}` {
			t.Errorf("model replaced, store forced off, native fields kept: %v", body)
		}
		if string(res.Body) != respOK || res.Usage.PromptTokens != 12 || res.Usage.CompletionTokens != 4 || res.Usage.CachedTokens != 8 || res.ProviderRequestID != "up1" {
			t.Errorf("%+v", res)
		}
	}
}

func TestResponsesSupportMatrix(t *testing.T) {
	if !New().SupportsResponses() || !NewAzure("").SupportsResponses() {
		t.Error("OpenAI and Azure v1 serve /responses")
	}
	if NewAzure("2024-10-21").SupportsResponses() || NewDeepSeek().SupportsResponses() {
		t.Error("classic Azure and DeepSeek do not: they are reached by translation")
	}
	if _, err := NewDeepSeek().Responses(context.Background(), rCall(t, "http://x")); err == nil {
		t.Error("unsupported provider must refuse")
	}
}

func TestNativeResponsesErrors(t *testing.T) {
	for _, c := range []struct {
		status int
		body   string
		kind   providers.ErrKind
	}{
		{400, `{"error":{"message":"bad input"}}`, providers.KindBadRequest},
		{401, `{"error":{"message":"bad key"}}`, providers.KindAuth},
		{429, `{"error":{"message":"slow"}}`, providers.KindRateLimit},
		{500, `{"error":{"message":"oops"}}`, providers.KindServer},
		{200, `{"error":{"code":502,"message":"upstream failed"}}`, providers.KindServer},
		{200, `{"id":"r","status":"failed","error":{"code":"server_error","message":"model crashed"},"output":[]}`, providers.KindServer},
		{200, `{"id":"r","status":"completed","output":[]}`, providers.KindServer}, // no usage: cannot be billed
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(c.status); w.Write([]byte(c.body)) }))
		_, err := New().Responses(context.Background(), rCall(t, srv.URL))
		srv.Close()
		if pe, ok := err.(*providers.Error); !ok || pe.Kind != c.kind {
			t.Errorf("%d %s: %v", c.status, c.body, err)
		}
	}
}

func sseEv(name, data string) string { return "event: " + name + "\ndata: " + data + "\n\n" }

func TestNativeResponsesStream(t *testing.T) {
	body := sseEv("response.created", `{"type":"response.created","sequence_number":0,"response":{"id":"resp_1"}}`) +
		sseEv("response.output_text.delta", `{"type":"response.output_text.delta","sequence_number":1,"delta":"Hi"}`) +
		sseEv("response.completed", `{"type":"response.completed","sequence_number":2,"response":{"id":"resp_1","usage":{"input_tokens":10,"output_tokens":2,"input_tokens_details":{"cached_tokens":3}}}}`)
	var sent map[string]json.RawMessage
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		json.Unmarshal(b, &sent)
		w.Header().Set("Content-Type", "text/event-stream")
		w.Write([]byte(body))
	}))
	defer srv.Close()
	st, err := New().ResponsesStream(context.Background(), rCall(t, srv.URL))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	chunks, err := drain(st)
	if err != nil || len(chunks) != 3 {
		t.Fatalf("%d %v", len(chunks), err)
	}
	if chunks[0].Event != "response.created" || chunks[1].Event != "response.output_text.delta" || !strings.Contains(string(chunks[1].Data), `"delta":"Hi"`) || chunks[0].Usage != nil {
		t.Errorf("events pass through with names: %+v", chunks[:2])
	}
	if u := chunks[2].Usage; chunks[2].Event != "response.completed" || u == nil || u.PromptTokens != 10 || u.CompletionTokens != 2 || u.CachedTokens != 3 {
		t.Errorf("usage on the terminal event: %+v", chunks[2])
	}
	if string(sent["store"]) != "false" || string(sent["model"]) != `"gpt-5-mini"` {
		t.Errorf("%v", sent)
	}

	// response.incomplete is terminal too; response.failed and error events are provider errors
	srv2 := sseServer(t, sseEv("response.incomplete", `{"type":"response.incomplete","response":{"usage":{"input_tokens":1,"output_tokens":1}}}`), nil)
	defer srv2.Close()
	st2, _ := New().ResponsesStream(context.Background(), rCall(t, srv2.URL))
	if chunks, err := drain(st2); err != nil || len(chunks) != 1 || chunks[0].Usage == nil {
		t.Errorf("incomplete: %d %v", len(chunks), err)
	}
	for name, ev := range map[string]string{
		"failed": sseEv("response.failed", `{"type":"response.failed","response":{"error":{"code":"server_error","message":"boom"}}}`),
		"error":  sseEv("error", `{"type":"error","code":"x","message":"boom"}`),
	} {
		s := sseServer(t, sseEv("response.created", `{"type":"response.created"}`)+ev, nil)
		st, _ := New().ResponsesStream(context.Background(), rCall(t, s.URL))
		chunks, err := drain(st)
		s.Close()
		if pe, ok := err.(*providers.Error); len(chunks) != 1 || !ok || pe.Kind != providers.KindServer || pe.Message != "boom" {
			t.Errorf("%s: %d %v", name, len(chunks), err)
		}
	}
	// truncated: no terminal event
	s := sseServer(t, sseEv("response.created", `{"type":"response.created"}`), nil)
	defer s.Close()
	st3, _ := New().ResponsesStream(context.Background(), rCall(t, s.URL))
	if _, err := drain(st3); err == nil || err.(*providers.Error).Kind != providers.KindNetwork {
		t.Errorf("truncated stream must fail: %v", err)
	}
}

func TestNativeResponsesStreamAbortsUpstream(t *testing.T) {
	gone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(sseEv("response.created", `{"type":"response.created"}`)))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(gone)
	}))
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	st, err := New().ResponsesStream(ctx, rCall(t, srv.URL))
	if err != nil {
		t.Fatal(err)
	}
	st.Next()
	cancel()
	select {
	case <-gone:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream connection not closed")
	}
}
