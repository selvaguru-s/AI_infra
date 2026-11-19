// Package contract is the shared test suite every provider adapter must pass. Each adapter test
// supplies an Upstream: a fake of that provider's REAL wire format that follows a Script. The same
// scenarios then check that all adapters behave identically from the gateway's point of view:
// canonical OpenAI-shaped output, normalized usage, classified errors, clean streaming, cancellation.
package contract

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// Script tells a fake upstream what to do. Usage is in CANONICAL meaning (Prompt includes Cached).
type Script struct {
	Text                       string
	Pieces                     []string // streamed text pieces (default: Text split on spaces)
	ToolName, ToolArgs         string   // ToolArgs is a JSON object
	Prompt, Completion, Cached int
	OmitUsage                  bool

	Status     int // >0: answer with this error. 401 means "OUR api key is bad" (fakes use the provider's real shape)
	ErrMessage string
	RetryAfter string
	Delay      time.Duration // sleep before answering (timeout tests)

	StreamErrAfter int  // stream: send an error after N pieces (0 = off; use 1 for after the first)
	Truncate       bool // stream: stop abruptly after the pieces, with no finish/terminator
	Hang           bool // stream: send one piece, then wait for the client to disconnect
}

// Observed is what the fake upstream saw, in provider-neutral terms.
type Observed struct {
	mu           sync.Mutex
	Calls        int
	Model        string
	AuthOK       bool
	System       string
	ToolResult   string
	Images       int
	Stream       bool
	Disconnected chan struct{} // closed when the client hangs up on a Hang stream
}

func (o *Observed) record(f func()) { o.mu.Lock(); defer o.mu.Unlock(); f() }

// Upstream builds the fake provider endpoint. apiKey is the credential the adapter must send.
type Upstream interface {
	Handler(sc *Script, obs *Observed, apiKey string) http.Handler
}

type Case struct {
	Name     string
	New      func() providers.Provider
	Upstream Upstream
	APIKey   string
	// NoStreaming skips the stream scenarios for an adapter that cannot stream yet (it must report SupportsStreaming() == false).
	NoStreaming bool
}

const modelID = "model-x"

func (c Case) setup(t *testing.T, sc *Script) (providers.Provider, providers.Credential, *Observed, *httptest.Server) {
	t.Helper()
	obs := &Observed{Disconnected: make(chan struct{})}
	srv := httptest.NewServer(c.Upstream.Handler(sc, obs, c.APIKey))
	t.Cleanup(srv.Close)
	return c.New(), providers.Credential{APIKey: c.APIKey, BaseURL: srv.URL}, obs, srv
}

func (c Case) call(t *testing.T, cred providers.Credential, body string) providers.ChatCall {
	t.Helper()
	req, err := chat.ParseChatRequest([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	return providers.ChatCall{Req: req, Route: catalog.Route{Provider: c.Name, ProviderModelID: modelID},
		Cred: cred, RequestID: "req_contract", MaxOutputTokens: 4096}
}

const (
	simpleReq   = `{"model":"public","messages":[{"role":"system","content":"Be brief"},{"role":"user","content":"hi"}]}`
	streamReq   = `{"model":"public","stream":true,"messages":[{"role":"user","content":"hi"}]}`
	toolsReq    = `{"model":"public","tools":[{"type":"function","function":{"name":"get_weather","description":"w","parameters":{"type":"object","properties":{"city":{"type":"string"}}}}}],"messages":[{"role":"user","content":"weather?"}]}`
	streamTools = `{"model":"public","stream":true,"tools":[{"type":"function","function":{"name":"get_weather","description":"w","parameters":{"type":"object","properties":{"city":{"type":"string"}}}}}],"messages":[{"role":"user","content":"weather?"}]}`
	toolResReq  = `{"model":"public","tools":[{"type":"function","function":{"name":"get_weather","parameters":{"type":"object","properties":{"city":{"type":"string"}}}}}],"messages":[
	  {"role":"user","content":"weather?"},
	  {"role":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Paris\"}"}}]},
	  {"role":"tool","tool_call_id":"call_1","content":"18C sunny"}]}`
	imageReq = `{"model":"public","messages":[{"role":"user","content":[{"type":"text","text":"what?"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}}]}]}`
)

type completion struct {
	Choices []struct {
		FinishReason string `json:"finish_reason"`
		Message      struct {
			Role      string  `json:"role"`
			Content   *string `json:"content"`
			ToolCalls []struct {
				ID       string                           `json:"id"`
				Type     string                           `json:"type"`
				Function struct{ Name, Arguments string } `json:"function"`
			} `json:"tool_calls"`
		} `json:"message"`
	} `json:"choices"`
}

func sameJSON(a, b string) bool {
	var x, y any
	return json.Unmarshal([]byte(a), &x) == nil && json.Unmarshal([]byte(b), &y) == nil && jsonEq(x, y)
}

func jsonEq(x, y any) bool {
	bx, _ := json.Marshal(x)
	by, _ := json.Marshal(y)
	return string(bx) == string(by)
}

// Run executes the whole suite for one adapter.
func Run(t *testing.T, c Case) {
	t.Helper()
	t.Run("chat/text+usage+request mapping", func(t *testing.T) {
		sc := &Script{Text: "Hello world", Prompt: 100, Completion: 7, Cached: 40}
		p, cred, obs, _ := c.setup(t, sc)
		res, err := p.Chat(context.Background(), c.call(t, cred, simpleReq))
		if err != nil {
			t.Fatal(err)
		}
		var out completion
		if err := json.Unmarshal(res.Body, &out); err != nil || len(out.Choices) != 1 {
			t.Fatalf("body is not a chat.completion: %s", res.Body)
		}
		ch := out.Choices[0]
		if ch.Message.Role != "assistant" || ch.Message.Content == nil || *ch.Message.Content != "Hello world" || ch.FinishReason != "stop" {
			t.Errorf("message/finish: %s", res.Body)
		}
		want := chat.Usage{PromptTokens: 100, CompletionTokens: 7, TotalTokens: 107, CachedTokens: 40}
		if res.Usage != want {
			t.Errorf("usage = %+v, want %+v (canonical: prompt includes cached)", res.Usage, want)
		}
		if u, err := chat.ParseUsage(res.Body); err != nil || u.PromptTokens != 100 || u.CompletionTokens != 7 || u.CachedTokens != 40 {
			t.Errorf("returned body must carry the same usage: %+v %v", u, err)
		}
		if obs.Model != modelID || !obs.AuthOK || obs.System != "Be brief" || obs.Calls != 1 || obs.Stream {
			t.Errorf("upstream saw: model=%q auth=%v system=%q calls=%d stream=%v", obs.Model, obs.AuthOK, obs.System, obs.Calls, obs.Stream)
		}
	})

	t.Run("chat/tool call", func(t *testing.T) {
		sc := &Script{ToolName: "get_weather", ToolArgs: `{"city":"Paris"}`, Prompt: 10, Completion: 5}
		p, cred, _, _ := c.setup(t, sc)
		res, err := p.Chat(context.Background(), c.call(t, cred, toolsReq))
		if err != nil {
			t.Fatal(err)
		}
		var out completion
		json.Unmarshal(res.Body, &out)
		ch := out.Choices[0]
		if ch.FinishReason != "tool_calls" || len(ch.Message.ToolCalls) != 1 {
			t.Fatalf("want one tool call and finish_reason tool_calls: %s", res.Body)
		}
		tc := ch.Message.ToolCalls[0]
		if tc.Function.Name != "get_weather" || !sameJSON(tc.Function.Arguments, `{"city":"Paris"}`) || tc.ID == "" || tc.Type != "function" {
			t.Errorf("tool call: %+v", tc)
		}
	})

	t.Run("chat/tool result and image reach the provider", func(t *testing.T) {
		sc := &Script{Text: "ok", Prompt: 5, Completion: 1}
		p, cred, obs, _ := c.setup(t, sc)
		if _, err := p.Chat(context.Background(), c.call(t, cred, toolResReq)); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(obs.ToolResult, "18C sunny") {
			t.Errorf("tool result lost: %q", obs.ToolResult)
		}
		if _, err := p.Chat(context.Background(), c.call(t, cred, imageReq)); err != nil {
			t.Fatal(err)
		}
		if obs.Images != 1 {
			t.Errorf("image lost: %d", obs.Images)
		}
	})

	errCases := []struct {
		name       string
		status     int
		kind       providers.ErrKind
		retryable  bool
		retryAfter time.Duration
	}{
		{"400 bad request", 400, providers.KindBadRequest, false, 0},
		{"401 our key rejected", 401, providers.KindAuth, false, 0},
		{"402 our account out of credit (route unusable, not the caller's fault)", 402, providers.KindServer, true, 0},
		{"403 forbidden", 403, providers.KindAuth, false, 0},
		{"404 model not found", 404, providers.KindServer, true, 0},
		{"429 rate limited", 429, providers.KindRateLimit, true, 7 * time.Second},
		{"500 server error", 500, providers.KindServer, true, 0},
		{"503 unavailable", 503, providers.KindServer, true, 0},
	}
	check := func(t *testing.T, err error, tc struct {
		name       string
		status     int
		kind       providers.ErrKind
		retryable  bool
		retryAfter time.Duration
	}) {
		t.Helper()
		pe, ok := err.(*providers.Error)
		if !ok {
			t.Fatalf("want *providers.Error, got %T %v", err, err)
		}
		if pe.Kind != tc.kind || pe.Retryable() != tc.retryable || pe.Provider != c.Name {
			t.Errorf("kind=%d retryable=%v provider=%q, want kind=%d retryable=%v provider=%q", pe.Kind, pe.Retryable(), pe.Provider, tc.kind, tc.retryable, c.Name)
		}
		if !strings.Contains(pe.Message, "upstream says: boom") {
			t.Errorf("provider's message must be preserved: %q", pe.Message)
		}
		if tc.retryAfter > 0 && pe.RetryAfter != tc.retryAfter {
			t.Errorf("RetryAfter = %v, want %v", pe.RetryAfter, tc.retryAfter)
		}
		if strings.Contains(err.Error(), c.APIKey) {
			t.Errorf("error text leaks the API key")
		}
	}
	for _, tc := range errCases {
		tc := tc
		t.Run("chat/error/"+tc.name, func(t *testing.T) {
			sc := &Script{Status: tc.status, ErrMessage: "upstream says: boom"}
			if tc.status == 429 {
				sc.RetryAfter = "7"
			}
			p, cred, _, _ := c.setup(t, sc)
			_, err := p.Chat(context.Background(), c.call(t, cred, simpleReq))
			check(t, err, tc)
		})
		if c.NoStreaming {
			continue
		}
		t.Run("stream/open error/"+tc.name, func(t *testing.T) {
			sc := &Script{Status: tc.status, ErrMessage: "upstream says: boom"}
			if tc.status == 429 {
				sc.RetryAfter = "7"
			}
			p, cred, _, _ := c.setup(t, sc)
			_, err := p.ChatStream(context.Background(), c.call(t, cred, streamReq))
			check(t, err, tc)
		})
	}

	t.Run("chat/network error and timeout", func(t *testing.T) {
		p, cred, _, srv := c.setup(t, &Script{Text: "x", Prompt: 1, Completion: 1})
		srv.Close()
		if _, err := p.Chat(context.Background(), c.call(t, cred, simpleReq)); err == nil || err.(*providers.Error).Kind != providers.KindNetwork || !err.(*providers.Error).Retryable() {
			t.Errorf("connection refused: %v", err)
		}
		p, cred, _, _ = c.setup(t, &Script{Text: "x", Prompt: 1, Completion: 1, Delay: 400 * time.Millisecond})
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancel()
		if _, err := p.Chat(ctx, c.call(t, cred, simpleReq)); err == nil || err.(*providers.Error).Kind != providers.KindTimeout || !err.(*providers.Error).Retryable() {
			t.Errorf("deadline: %v", err)
		}
	})

	t.Run("chat/200 without usage cannot be billed", func(t *testing.T) {
		p, cred, _, _ := c.setup(t, &Script{Text: "x", OmitUsage: true})
		_, err := p.Chat(context.Background(), c.call(t, cred, simpleReq))
		if pe, ok := err.(*providers.Error); !ok || pe.Kind != providers.KindServer {
			t.Errorf("want KindServer, got %v", err)
		}
	})

	if _, ok := c.New().(providers.KeyValidator); ok {
		t.Run("validate/working key", func(t *testing.T) {
			p, cred, obs, _ := c.setup(t, &Script{})
			if err := p.(providers.KeyValidator).ValidateKey(context.Background(), cred); err != nil || !obs.AuthOK || obs.Calls != 1 {
				t.Fatalf("err=%v authOK=%v calls=%d", err, obs.AuthOK, obs.Calls)
			}
		})
		t.Run("validate/rejected key is an auth error", func(t *testing.T) {
			p, cred, _, _ := c.setup(t, &Script{})
			cred.APIKey = "wrong-key-value"
			err := p.(providers.KeyValidator).ValidateKey(context.Background(), cred)
			if pe, ok := err.(*providers.Error); !ok || pe.Kind != providers.KindAuth || strings.Contains(err.Error(), "wrong-key-value") {
				t.Fatalf("want KindAuth without echoing the key, got %v", err)
			}
		})
		for _, st := range []struct {
			status int
			kind   providers.ErrKind
		}{{429, providers.KindRateLimit}, {500, providers.KindServer}, {503, providers.KindServer}} {
			st := st
			t.Run("validate/provider trouble is not a bad key", func(t *testing.T) {
				p, cred, _, _ := c.setup(t, &Script{Status: st.status, ErrMessage: "upstream says: boom"})
				err := p.(providers.KeyValidator).ValidateKey(context.Background(), cred)
				if pe, ok := err.(*providers.Error); !ok || pe.Kind != st.kind {
					t.Fatalf("status %d: want kind %d, got %v", st.status, st.kind, err)
				}
			})
		}
		t.Run("validate/unreachable provider", func(t *testing.T) {
			p, cred, _, srv := c.setup(t, &Script{})
			srv.Close()
			if err := p.(providers.KeyValidator).ValidateKey(context.Background(), cred); err == nil || err.(*providers.Error).Kind != providers.KindNetwork {
				t.Fatalf("want a network error, got %v", err)
			}
		})
	}

	if c.NoStreaming {
		if sc, ok := c.New().(providers.StreamCapable); !ok || sc.SupportsStreaming() {
			t.Error("an adapter run with NoStreaming must implement StreamCapable and report false, so the gateway skips it for stream:true")
		}
		return
	}
	drain := func(st providers.ChatStream) (chunks []*providers.StreamChunk, err error) {
		for {
			ch, e := st.Next()
			if e == io.EOF {
				return chunks, nil
			}
			if e != nil {
				return chunks, e
			}
			chunks = append(chunks, ch)
		}
	}
	type delta struct {
		Choices []struct {
			Delta struct {
				Role      string  `json:"role"`
				Content   *string `json:"content"`
				ToolCalls []struct {
					Index    int                              `json:"index"`
					ID       string                           `json:"id"`
					Function struct{ Name, Arguments string } `json:"function"`
				} `json:"tool_calls"`
			} `json:"delta"`
			FinishReason *string `json:"finish_reason"`
		} `json:"choices"`
	}

	t.Run("stream/text+usage", func(t *testing.T) {
		sc := &Script{Pieces: []string{"Hel", "lo", " world"}, Prompt: 100, Completion: 7, Cached: 40}
		p, cred, obs, _ := c.setup(t, sc)
		st, err := p.ChatStream(context.Background(), c.call(t, cred, streamReq))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()
		chunks, err := drain(st)
		if err != nil {
			t.Fatal(err)
		}
		var text, finish string
		var sawRole bool
		for i, ch := range chunks {
			var d delta
			if json.Unmarshal(ch.Data, &d) != nil {
				t.Fatalf("chunk %d is not JSON: %s", i, ch.Data)
			}
			if len(d.Choices) == 0 {
				if i != len(chunks)-1 {
					t.Errorf("the usage-only chunk must be last, found at %d/%d", i, len(chunks))
				}
				continue
			}
			c0 := d.Choices[0]
			if i == 0 && c0.Delta.Role == "assistant" {
				sawRole = true
			}
			if c0.Delta.Content != nil {
				text += *c0.Delta.Content
			}
			if c0.FinishReason != nil {
				finish = *c0.FinishReason
			}
		}
		if !sawRole || text != "Hello world" || finish != "stop" {
			t.Errorf("role=%v text=%q finish=%q", sawRole, text, finish)
		}
		last := chunks[len(chunks)-1]
		want := chat.Usage{PromptTokens: 100, CompletionTokens: 7, TotalTokens: 107, CachedTokens: 40}
		if !last.UsageOnly || last.Usage == nil || *last.Usage != want {
			t.Errorf("final usage chunk: only=%v usage=%+v want %+v", last.UsageOnly, last.Usage, want)
		}
		if obs.Model != modelID || !obs.AuthOK || !obs.Stream {
			t.Errorf("upstream saw: model=%q auth=%v stream=%v", obs.Model, obs.AuthOK, obs.Stream)
		}
	})

	t.Run("stream/tool call", func(t *testing.T) {
		sc := &Script{ToolName: "get_weather", ToolArgs: `{"city":"Paris"}`, Prompt: 10, Completion: 5}
		p, cred, _, _ := c.setup(t, sc)
		st, err := p.ChatStream(context.Background(), c.call(t, cred, streamTools))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()
		chunks, err := drain(st)
		if err != nil {
			t.Fatal(err)
		}
		var name, id, args, finish string
		for _, ch := range chunks {
			var d delta
			json.Unmarshal(ch.Data, &d)
			if len(d.Choices) == 0 {
				continue
			}
			for _, tc := range d.Choices[0].Delta.ToolCalls {
				if tc.Index != 0 {
					t.Errorf("single call must use index 0, got %d", tc.Index)
				}
				if tc.Function.Name != "" {
					name = tc.Function.Name
				}
				if tc.ID != "" {
					id = tc.ID
				}
				args += tc.Function.Arguments
			}
			if d.Choices[0].FinishReason != nil {
				finish = *d.Choices[0].FinishReason
			}
		}
		if name != "get_weather" || id == "" || !sameJSON(args, `{"city":"Paris"}`) || finish != "tool_calls" {
			t.Errorf("name=%q id=%q args=%q finish=%q", name, id, args, finish)
		}
	})

	t.Run("stream/mid-stream error is surfaced", func(t *testing.T) {
		sc := &Script{Pieces: []string{"a", "b", "c", "d"}, StreamErrAfter: 1, Prompt: 1, Completion: 1}
		p, cred, _, _ := c.setup(t, sc)
		st, err := p.ChatStream(context.Background(), c.call(t, cred, streamReq))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()
		chunks, err := drain(st)
		if pe, ok := err.(*providers.Error); !ok || !pe.Retryable() || len(chunks) == 0 {
			t.Errorf("want chunks then a retryable *providers.Error, got %d chunks and %v", len(chunks), err)
		}
	})

	t.Run("stream/truncation is an error, never a clean end", func(t *testing.T) {
		sc := &Script{Pieces: []string{"a", "b"}, Truncate: true, Prompt: 1, Completion: 1}
		p, cred, _, _ := c.setup(t, sc)
		st, err := p.ChatStream(context.Background(), c.call(t, cred, streamReq))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()
		if _, err := drain(st); err == nil {
			t.Error("a stream that ends without finishing must fail")
		}
	})

	for _, how := range []string{"Close", "context cancel"} {
		how := how
		t.Run("stream/"+how+" aborts the upstream request", func(t *testing.T) {
			sc := &Script{Pieces: []string{"a", "b", "c"}, Hang: true, Prompt: 1, Completion: 1}
			p, cred, obs, _ := c.setup(t, sc)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			st, err := p.ChatStream(ctx, c.call(t, cred, streamReq))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := st.Next(); err != nil {
				t.Fatal(err)
			}
			if how == "Close" {
				st.Close()
			} else {
				cancel()
				defer st.Close()
			}
			select {
			case <-obs.Disconnected:
			case <-time.After(2 * time.Second):
				t.Error("upstream connection was not closed")
			}
		})
	}
}
