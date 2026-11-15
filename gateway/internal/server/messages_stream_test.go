package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

func nev(name, data string) streamItem {
	return streamItem{chunk: &providers.StreamChunk{Event: name, Data: []byte(data)}}
}
func nevUsage(name, data string, p, c int) streamItem {
	return streamItem{chunk: &providers.StreamChunk{Event: name, Data: []byte(data),
		Usage: &chat.Usage{PromptTokens: p, CompletionTokens: c, TotalTokens: p + c}}}
}

const streamMsg = `{"model":"claude-haiku-5-5","max_tokens":50,"stream":true,"messages":[{"role":"user","content":"hi"}]}`
const streamMsgGPT = `{"model":"gpt-5-mini","max_tokens":50,"stream":true,"messages":[{"role":"user","content":"hi"}]}`

func parseSSE(t *testing.T, body string) (names []string, data []string) {
	t.Helper()
	for _, block := range strings.Split(strings.TrimSpace(body), "\n\n") {
		var n, d string
		for _, line := range strings.Split(block, "\n") {
			if v, ok := strings.CutPrefix(line, "event: "); ok {
				n = v
			}
			if v, ok := strings.CutPrefix(line, "data: "); ok {
				d = v
			}
		}
		names, data = append(names, n), append(data, d)
	}
	return
}

func TestMessagesStreamNativePassthrough(t *testing.T) {
	st := newFakeStream(
		nevUsage("message_start", `{"type":"message_start","message":{"id":"msg_1"}}`, 1000, 1),
		nev("ping", `{"type":"ping"}`),
		nev("content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}`),
		nevUsage("message_delta", `{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":500}}`, 1000, 500),
		nev("message_stop", `{"type":"message_stop"}`))
	p := &nativeProvider{fakeProvider: fakeProvider{name: "anthropic"}, msgStream: st}
	var logs syncBuf
	h := msgEnvLog(&logs, p)
	rec := postMsg(h, streamMsg, map[string]string{"anthropic-beta": "x-beta"})
	if rec.Code != 200 || rec.Header().Get("Content-Type") != "text/event-stream" || rec.Header().Get("x-gateway-provider") != "anthropic" {
		t.Fatalf("%d %v", rec.Code, rec.Header())
	}
	want := "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\"}}\n\n" +
		"event: ping\ndata: {\"type\":\"ping\"}\n\n" +
		"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hi\"}}\n\n" +
		"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":500}}\n\n" +
		"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
	if rec.Body.String() != want {
		t.Fatalf("native events must pass through byte for byte, with names and no [DONE]:\n%q\nwant\n%q", rec.Body.String(), want)
	}
	if strings.Contains(rec.Body.String(), "[DONE]") {
		t.Error("Anthropic streams have no [DONE]")
	}
	if p.msgCalls[0].Headers.Get("anthropic-beta") != "x-beta" || len(p.calls) != 0 {
		t.Error("native stream must use MessagesStream with forwarded beta header")
	}
	// 1000*1 + 500*5 = 3500 per 1M => 0.0035 (haiku route prices 1/5)
	if l := logs.String(); !strings.Contains(l, `"api":"anthropic"`) || !strings.Contains(l, `"cost_usd":0.0035`) || !strings.Contains(l, `"outcome":"completed"`) {
		t.Fatalf("log: %s", l)
	}
}

func msgEnvLog(logs io.Writer, provs ...providers.Provider) http.Handler {
	d := msgEnvDeps(provs...)
	d.Log = slogJSON(logs)
	return New(d)
}

func TestMessagesStreamTranslatedFromOpenAIProvider(t *testing.T) {
	st := newFakeStream(
		ck(`{"id":"chatcmpl-X","choices":[{"delta":{"role":"assistant","content":""},"finish_reason":null}]}`),
		ck(`{"id":"chatcmpl-X","choices":[{"delta":{"content":"Checking"},"finish_reason":null}]}`),
		ck(`{"id":"chatcmpl-X","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_weather","arguments":""}}]},"finish_reason":null}]}`),
		ck(`{"id":"chatcmpl-X","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"city\":\"Paris\"}"}}]},"finish_reason":null}]}`),
		ck(`{"id":"chatcmpl-X","choices":[{"delta":{},"finish_reason":"tool_calls"}]}`),
		usageCk(100, 7, true))
	p := &fakeProvider{name: "openai", stream: st}
	var logs syncBuf
	rec := postMsg(msgEnvLog(&logs, p), `{"model":"gpt-5-mini","max_tokens":50,"stream":true,"system":"Be brief",
	  "tools":[{"name":"get_weather","input_schema":{"type":"object"}}],"messages":[{"role":"user","content":"weather?"}]}`, nil)
	if rec.Code != 200 || rec.Header().Get("Content-Type") != "text/event-stream" {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	names, data := parseSSE(t, rec.Body.String())
	wantNames := "message_start,content_block_start,content_block_delta,content_block_stop,content_block_start,content_block_delta,content_block_stop,message_delta,message_stop"
	if strings.Join(names, ",") != wantNames {
		t.Fatalf("events: %v", names)
	}
	var md struct {
		Delta struct {
			StopReason string `json:"stop_reason"`
		}
		Usage struct {
			Output int `json:"output_tokens"`
			Input  int `json:"input_tokens"`
		}
	}
	json.Unmarshal([]byte(data[7]), &md)
	if md.Delta.StopReason != "tool_use" || md.Usage.Output != 7 || md.Usage.Input != 100 {
		t.Errorf("message_delta must carry the provider's final usage: %s", data[7])
	}
	// the provider was asked in canonical OpenAI form, streaming
	c := p.streamCalls[0]
	if !c.Req.Stream || !c.Req.HasTools() || c.Route.ProviderModelID != "gpt-5-mini" {
		t.Errorf("provider call: %+v", c.Route)
	}
	if l := logs.String(); !strings.Contains(l, `"api":"anthropic"`) || !strings.Contains(l, `"usage_known":true`) || !strings.Contains(l, `"outcome":"completed"`) {
		t.Fatalf("log: %s", l)
	}
	if !st.closed.Load() {
		t.Error("upstream not closed")
	}
}

func TestMessagesStreamErrorsBeforeFirstChunkAreAnthropicJSON(t *testing.T) {
	cases := []struct {
		name   string
		prov   providers.Provider
		body   string
		status int
		typ    string
	}{
		{"native open 429", &nativeProvider{fakeProvider: fakeProvider{name: "anthropic"}, msgStrErr: &providers.Error{Provider: "anthropic", Kind: providers.KindRateLimit, Status: 429, Message: "slow", RetryAfter: 2 * time.Second}}, streamMsg, 429, "rate_limit_error"},
		{"native first read fails", &nativeProvider{fakeProvider: fakeProvider{name: "anthropic"}, msgStream: newFakeStream(streamItem{err: &providers.Error{Provider: "anthropic", Kind: providers.KindServer, Message: "x"}})}, streamMsg, 502, "api_error"},
		{"translated open 400", &fakeProvider{name: "openai", streamErr: &providers.Error{Provider: "openai", Kind: providers.KindBadRequest, Status: 400, Message: "bad"}}, streamMsgGPT, 400, "invalid_request_error"},
		{"translated first read timeout", &fakeProvider{name: "openai", stream: newFakeStream(streamItem{err: &providers.Error{Provider: "openai", Kind: providers.KindTimeout, Message: "t"}})}, streamMsgGPT, 504, "api_error"},
	}
	for _, c := range cases {
		rec := postMsg(msgEnv(c.prov), c.body, nil)
		typ, _ := antErrBody(t, rec)
		if rec.Code != c.status || typ != c.typ || rec.Header().Get("Content-Type") != "application/json" || strings.Contains(rec.Body.String(), "event:") {
			t.Errorf("%s: got %d %s", c.name, rec.Code, rec.Body)
		}
	}
}

func TestMessagesStreamMidStreamErrorBecomesErrorEvent(t *testing.T) {
	for name, tc := range map[string]struct {
		prov providers.Provider
		body string
		st   *fakeStream
	}{
		"native":     {&nativeProvider{fakeProvider: fakeProvider{name: "anthropic"}}, streamMsg, nil},
		"translated": {&fakeProvider{name: "openai"}, streamMsgGPT, nil},
	} {
		perr := &providers.Error{Provider: "x", Kind: providers.KindServer, Code: "overloaded_error", Message: "secret provider detail sk-abc"}
		switch p := tc.prov.(type) {
		case *nativeProvider:
			p.msgStream = newFakeStream(nev("message_start", `{"type":"message_start","message":{"id":"msg_1"}}`), streamItem{err: perr})
		case *fakeProvider:
			p.stream = newFakeStream(ck(`{"id":"c","choices":[{"delta":{"content":"a"},"finish_reason":null}]}`), streamItem{err: perr})
		}
		var logs syncBuf
		rec := postMsg(msgEnvLog(&logs, tc.prov), tc.body, nil)
		names, data := parseSSE(t, rec.Body.String())
		last := len(names) - 1
		if rec.Code != 200 || names[last] != "error" || strings.Contains(rec.Body.String(), "secret") || strings.Contains(rec.Body.String(), "message_stop") {
			t.Errorf("%s: want a final error event and no message_stop, got %v", name, names)
			continue
		}
		var e struct {
			Type  string
			Error struct{ Type string }
		}
		json.Unmarshal([]byte(data[last]), &e)
		if e.Type != "error" || e.Error.Type != "overloaded_error" {
			t.Errorf("%s: error event %s", name, data[last])
		}
		if !strings.Contains(logs.String(), `"outcome":"upstream_error"`) {
			t.Errorf("%s: outcome not logged: %s", name, logs.String())
		}
	}
}

func TestMessagesStreamClientDisconnectClosesUpstream(t *testing.T) {
	st := newFakeStream(nev("message_start", `{"type":"message_start","message":{"id":"msg_1"}}`), streamItem{block: true})
	p := &nativeProvider{fakeProvider: fakeProvider{name: "anthropic"}, msgStream: st}
	var logs syncBuf
	srv := httptest.NewServer(msgEnvLog(&logs, p))
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, "POST", srv.URL+"/v1/messages", strings.NewReader(streamMsg))
	req.Header.Set("x-api-key", goodKey)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 32)
	if n, _ := resp.Body.Read(buf); n == 0 {
		t.Fatal("first event should arrive while the stream is still open")
	}
	cancel()
	resp.Body.Close()
	deadline := time.Now().Add(2 * time.Second)
	for !st.closed.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !st.closed.Load() {
		t.Fatal("upstream stream not closed after client disconnect")
	}
	for i := 0; i < 100 && !strings.Contains(logs.String(), "chat.stream"); i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if !strings.Contains(logs.String(), `"outcome":"client_disconnected"`) {
		t.Fatalf("log: %s", logs.String())
	}
}

func TestOpenAIStreamToClaudeBackedModelUsesChatStream(t *testing.T) {
	st := newFakeStream(ck(`{"choices":[{"delta":{"content":"hi"}}]}`), usageCk(10, 2, true))
	p := &nativeProvider{fakeProvider: fakeProvider{name: "anthropic", stream: st}}
	rec := post(msgEnv(p), `{"model":"claude-haiku-5-5","stream":true,"messages":[{"role":"user","content":"x"}]}`, goodKey)
	if rec.Code != 200 || !strings.HasSuffix(rec.Body.String(), "data: [DONE]\n\n") || len(p.streamCalls) != 1 || p.streamCalls[0].MaxOutputTokens != 64000 {
		t.Fatalf("OpenAI-format stream to a Claude route: %d %s", rec.Code, rec.Body)
	}
}
