package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// nativeResp serves the Responses API itself (like the OpenAI adapter).
type nativeResp struct {
	fakeProvider
	calls3    []providers.ResponsesCall
	res       *providers.ResponsesResult
	err       error
	stream    *fakeStream
	streamErr error
}

func (n *nativeResp) SupportsResponses() bool { return true }
func (n *nativeResp) Responses(ctx context.Context, c providers.ResponsesCall) (*providers.ResponsesResult, error) {
	n.calls3 = append(n.calls3, c)
	return n.res, n.err
}
func (n *nativeResp) ResponsesStream(ctx context.Context, c providers.ResponsesCall) (providers.ChatStream, error) {
	n.calls3 = append(n.calls3, c)
	if n.streamErr != nil {
		return nil, n.streamErr
	}
	n.stream.ctx = ctx
	return n.stream, nil
}

func respEnv(logs io.Writer, provs ...providers.Provider) http.Handler {
	d := msgEnvDeps(provs...)
	d.Log = slog.New(slog.NewJSONHandler(logs, nil))
	return New(d)
}

const respReq = `{"model":"gpt-5-mini","input":"hello","instructions":"Be brief"}`

func TestResponsesNativePassthrough(t *testing.T) {
	const native = `{"id":"resp_native","object":"response","status":"completed","output":[],"usage":{"input_tokens":1000,"output_tokens":500}}`
	p := &nativeResp{fakeProvider: fakeProvider{name: "openai"}, res: &providers.ResponsesResult{Body: []byte(native), Usage: chat.Usage{PromptTokens: 1000, CompletionTokens: 500}, ProviderRequestID: "p1"}}
	var logs syncBuf
	rec := postTo(respEnv(&logs, p), "/v1/responses", respReq, nil)
	if rec.Code != 200 || rec.Body.String() != native || rec.Header().Get("x-gateway-provider") != "openai" || rec.Header().Get("x-model-used") != "gpt-5-mini" {
		t.Fatalf("%d %s %v", rec.Code, rec.Body, rec.Header())
	}
	if len(p.calls3) != 1 || len(p.calls) != 0 || p.calls3[0].Route.ProviderModelID != "gpt-5-mini" {
		t.Fatalf("native adapter must be used, not Chat: %+v", p.calls3)
	}
	// gpt-5-mini route prices 2/10 per 1M: 1000*2 + 500*10 = 7000 => $0.007
	if !strings.Contains(logs.String(), `"api":"responses"`) || !strings.Contains(logs.String(), `"cost_usd":0.007`) {
		t.Fatalf("log: %s", logs.String())
	}
}

func TestResponsesTranslatedForOtherProviders(t *testing.T) {
	// claude-haiku routes to the Anthropic-style fake that only implements Chat
	p := &fakeProvider{name: "anthropic", res: &providers.ChatResult{
		Body:  []byte(`{"id":"chatcmpl-9","model":"claude-haiku-5-5","choices":[{"message":{"role":"assistant","content":"Hi there","tool_calls":[{"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Paris\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}`),
		Usage: chat.Usage{PromptTokens: 10, CompletionTokens: 5}}}
	rec := postTo(respEnv(io.Discard, p), "/v1/responses", `{"model":"claude-haiku-5-5","input":[{"role":"user","content":"weather?"}],"instructions":"Be brief",
	  "tools":[{"type":"function","name":"get_weather","parameters":{"type":"object"}}],"max_output_tokens":77}`, nil)
	if rec.Code != 200 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	c := p.calls[0]
	var msgs []map[string]any
	json.Unmarshal(c.Req.Raw["messages"], &msgs)
	if len(msgs) != 2 || msgs[0]["role"] != "system" || msgs[1]["content"] != "weather?" || string(c.Req.Raw["max_tokens"]) != "77" || !c.Req.HasTools() || c.MaxOutputTokens != 64000 {
		t.Fatalf("provider got: %s", c.Req.Body("x"))
	}
	var r struct {
		Object string
		Status string
		Output []map[string]any
		Usage  map[string]any
	}
	json.Unmarshal(rec.Body.Bytes(), &r)
	if r.Object != "response" || r.Status != "completed" || len(r.Output) != 2 || r.Output[0]["type"] != "message" || r.Output[1]["type"] != "function_call" ||
		r.Output[1]["call_id"] != "call_1" || r.Usage["input_tokens"] != float64(10) {
		t.Fatalf("not a Responses object: %s", rec.Body)
	}
}

func TestResponsesClientErrors(t *testing.T) {
	h := respEnv(io.Discard, &nativeResp{fakeProvider: fakeProvider{name: "openai"}, res: &providers.ResponsesResult{}})
	cases := map[string]struct {
		body   string
		status int
		code   string
		msg    string
	}{
		"bad json":             {`{`, 400, "invalid_request", ""},
		"no input":             {`{"model":"gpt-5-mini"}`, 400, "invalid_request", "input"},
		"previous_response_id": {`{"model":"gpt-5-mini","input":"x","previous_response_id":"resp_other_tenant"}`, 400, "invalid_request", "stateless"},
		"conversation":         {`{"model":"gpt-5-mini","input":"x","conversation":"conv_1"}`, 400, "invalid_request", "not supported"},
		"store true":           {`{"model":"gpt-5-mini","input":"x","store":true}`, 400, "invalid_request", "never stored"},
		"hosted tool":          {`{"model":"gpt-5-mini","input":"x","tools":[{"type":"web_search_preview"}]}`, 400, "invalid_request", "only function tools"},
		"unknown model":        {`{"model":"nope","input":"x"}`, 404, "model_not_found", ""},
		"embedding model":      {`{"model":"text-embedding-3-small","input":"x"}`, 400, "model_not_supported", ""},
	}
	for name, c := range cases {
		rec := postTo(h, "/v1/responses", c.body, nil)
		e := errBody(t, rec)
		if rec.Code != c.status || e["code"] != c.code || (c.msg != "" && !strings.Contains(e["message"].(string), c.msg)) {
			t.Errorf("%s: %d %v", name, rec.Code, e)
		}
	}
	// translated path: untranslatable content and capability checks fail BEFORE any upstream call
	p, pa := &fakeProvider{name: "openai"}, &fakeProvider{name: "anthropic"}
	h2 := respEnv(io.Discard, p, pa)
	for name, body := range map[string]string{
		"file input":          `{"model":"claude-haiku-5-5","input":[{"role":"user","content":[{"type":"input_file","file_id":"f"}]}]}`,
		"vision on text-only": `{"model":"deepseek-chat","input":[{"role":"user","content":[{"type":"input_image","image_url":"http://x/y.png"}]}]}`,
	} {
		rec := postTo(h2, "/v1/responses", body, nil)
		if rec.Code != 400 {
			t.Errorf("%s: %d %s", name, rec.Code, rec.Body)
		}
	}
	if len(p.calls)+len(pa.calls) != 0 {
		t.Error("no provider call for a request that cannot be served")
	}
}

func TestResponsesProviderErrorsAndNoRoute(t *testing.T) {
	p := &nativeResp{fakeProvider: fakeProvider{name: "openai"}, err: &providers.Error{Provider: "openai", Kind: providers.KindRateLimit, Status: 429, Message: "slow"}}
	if rec := postTo(respEnv(io.Discard, p), "/v1/responses", respReq, nil); rec.Code != 429 {
		t.Errorf("429: %d", rec.Code)
	}
	if rec := postTo(respEnv(io.Discard), "/v1/responses", respReq, nil); rec.Code != 503 {
		t.Errorf("no provider registered: %d", rec.Code)
	}
}

func evNames(body string) []string {
	var n []string
	for _, b := range strings.Split(strings.TrimSpace(body), "\n\n") {
		for _, l := range strings.Split(b, "\n") {
			if v, ok := strings.CutPrefix(l, "event: "); ok {
				n = append(n, v)
			}
		}
	}
	return n
}

func TestResponsesStreamNative(t *testing.T) {
	st := newFakeStream(nev("response.created", `{"type":"response.created","sequence_number":0}`),
		nev("response.output_text.delta", `{"type":"response.output_text.delta","sequence_number":1,"delta":"Hi"}`),
		streamItem{chunk: &providers.StreamChunk{Event: "response.completed", Data: []byte(`{"type":"response.completed","sequence_number":2}`),
			Usage: &chat.Usage{PromptTokens: 1000, CompletionTokens: 500}}})
	p := &nativeResp{fakeProvider: fakeProvider{name: "openai"}, stream: st}
	var logs syncBuf
	rec := postTo(respEnv(&logs, p), "/v1/responses", `{"model":"gpt-5-mini","input":"hi","stream":true}`, nil)
	want := "event: response.created\ndata: {\"type\":\"response.created\",\"sequence_number\":0}\n\n" +
		"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"sequence_number\":1,\"delta\":\"Hi\"}\n\n" +
		"event: response.completed\ndata: {\"type\":\"response.completed\",\"sequence_number\":2}\n\n"
	if rec.Code != 200 || rec.Header().Get("Content-Type") != "text/event-stream" || rec.Body.String() != want {
		t.Fatalf("native events must pass through byte for byte, no [DONE]:\n%q", rec.Body.String())
	}
	if !strings.Contains(logs.String(), `"api":"responses"`) || !strings.Contains(logs.String(), `"cost_usd":0.007`) {
		t.Fatalf("log: %s", logs.String())
	}
}

func TestResponsesStreamTranslated(t *testing.T) {
	st := newFakeStream(
		ck(`{"id":"chatcmpl-X","choices":[{"delta":{"role":"assistant","content":""},"finish_reason":null}]}`),
		ck(`{"id":"chatcmpl-X","choices":[{"delta":{"content":"Hello"},"finish_reason":null}]}`),
		ck(`{"id":"chatcmpl-X","choices":[{"delta":{},"finish_reason":"stop"}]}`),
		usageCk(100, 7, true))
	p := &fakeProvider{name: "anthropic", stream: st}
	rec := postTo(respEnv(io.Discard, p), "/v1/responses", `{"model":"claude-haiku-5-5","input":"hi","stream":true}`, nil)
	got := strings.Join(evNames(rec.Body.String()), ",")
	if rec.Code != 200 || got != "response.created,response.in_progress,response.output_item.added,response.content_part.added,response.output_text.delta,response.output_text.done,response.content_part.done,response.output_item.done,response.completed" {
		t.Fatalf("%d events: %s", rec.Code, got)
	}
	if strings.Contains(rec.Body.String(), "[DONE]") {
		t.Error("Responses streams have no [DONE]")
	}
	if !strings.Contains(rec.Body.String(), `"input_tokens":100`) || !strings.Contains(rec.Body.String(), `"output_tokens":7`) {
		t.Errorf("final usage missing: %s", rec.Body)
	}
	if !p.streamCalls[0].Req.Stream || !st.closed.Load() {
		t.Error("provider asked to stream and closed afterwards")
	}
}

func TestResponsesStreamErrors(t *testing.T) {
	// before the first event: a normal JSON error
	p := &nativeResp{fakeProvider: fakeProvider{name: "openai"}, streamErr: &providers.Error{Provider: "openai", Kind: providers.KindRateLimit, Status: 429, Message: "slow"}}
	rec := postTo(respEnv(io.Discard, p), "/v1/responses", `{"model":"gpt-5-mini","input":"hi","stream":true}`, nil)
	if rec.Code != 429 || rec.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	// after bytes went out: error + response.failed events, nothing leaked
	for name, prov := range map[string]providers.Provider{
		"native": &nativeResp{fakeProvider: fakeProvider{name: "openai"}, stream: newFakeStream(nev("response.created", `{"type":"response.created","sequence_number":0}`),
			streamItem{err: &providers.Error{Provider: "openai", Kind: providers.KindServer, Message: "secret detail sk-abc"}})},
	} {
		var logs syncBuf
		rec := postTo(respEnv(&logs, prov), "/v1/responses", `{"model":"gpt-5-mini","input":"hi","stream":true}`, nil)
		names := evNames(rec.Body.String())
		if rec.Code != 200 || len(names) < 3 || names[len(names)-2] != "error" || names[len(names)-1] != "response.failed" || strings.Contains(rec.Body.String(), "secret") {
			t.Errorf("%s: %v %s", name, names, rec.Body)
		}
		if !strings.Contains(rec.Body.String(), `"sequence_number":1`) || !strings.Contains(logs.String(), `"outcome":"upstream_error"`) {
			t.Errorf("%s: sequence must continue the upstream's; log: %s", name, logs.String())
		}
	}
	tp := &fakeProvider{name: "anthropic", stream: newFakeStream(ck(`{"id":"c","choices":[{"delta":{"content":"a"},"finish_reason":null}]}`),
		streamItem{err: &providers.Error{Provider: "anthropic", Kind: providers.KindServer, Message: "secret"}})}
	rec = postTo(respEnv(io.Discard, tp), "/v1/responses", `{"model":"claude-haiku-5-5","input":"hi","stream":true}`, nil)
	names := evNames(rec.Body.String())
	if names[len(names)-1] != "response.failed" || names[len(names)-2] != "error" || strings.Contains(rec.Body.String(), "secret") || strings.Contains(rec.Body.String(), "response.completed") {
		t.Errorf("translated: %v", names)
	}
}

var _ = catalog.Route{}

// A native Responses route must not receive an image or a tool for a model that cannot take them: refused before any provider call.
func TestResponsesNativeRefusesWhatTheModelCannotDo(t *testing.T) {
	for name, body := range map[string]string{
		"image": `{"model":"deepseek-chat","input":[{"role":"user","content":[{"type":"input_text","text":"what?"},{"type":"input_image","image_url":"data:image/png;base64,AAAA"}]}]}`,
		"tools": `{"model":"deepseek-chat","input":"hi","tools":[{"type":"function","name":"f","parameters":{"type":"object"}}]}`,
	} {
		p := &nativeResp{fakeProvider: fakeProvider{name: "openai"}, res: &providers.ResponsesResult{Body: []byte(`{}`)}}
		rec := postTo(respEnv(io.Discard, p), "/v1/responses", body, nil)
		if rec.Code != 400 || !strings.Contains(rec.Body.String(), "unsupported_feature") || len(p.calls3) != 0 {
			t.Errorf("%s: want 400 unsupported_feature and no provider call, got %d %s (calls %d)", name, rec.Code, rec.Body, len(p.calls3))
		}
	}
	// a model that CAN do it still goes native, and a Responses-only feature the chat form cannot express is left to the provider
	p := &nativeResp{fakeProvider: fakeProvider{name: "openai"}, res: &providers.ResponsesResult{Body: []byte(`{"id":"r"}`)}}
	rec := postTo(respEnv(io.Discard, p), "/v1/responses", `{"model":"gpt-5-mini","input":"hi","reasoning":{"effort":"low"}}`, nil)
	if rec.Code != 200 || len(p.calls3) != 1 {
		t.Errorf("capable model: %d %s", rec.Code, rec.Body)
	}
}
