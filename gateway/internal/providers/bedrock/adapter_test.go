package bedrock

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	fmtbr "github.com/selva/ai-gateway/gateway/internal/bedrock"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

func callFor(t *testing.T, model string, cred providers.Credential) providers.ChatCall {
	t.Helper()
	req, err := chat.ParseChatRequest([]byte(`{"model":"public","messages":[{"role":"user","content":"hi"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	return providers.ChatCall{Req: req, Route: catalog.Route{Provider: "bedrock", ProviderModelID: model}, Cred: cred}
}

// The model id of an inference profile contains ':' and an ARN contains '/': both must be percent-encoded on the wire.
func TestModelIDIsPercentEncodedOnTheWire(t *testing.T) {
	for model, wantURI := range map[string]string{
		"us.anthropic.claude-3-5-sonnet-20241022-v2:0":                           "/model/us.anthropic.claude-3-5-sonnet-20241022-v2%3A0/converse",
		"arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.nova": "/model/arn%3Aaws%3Abedrock%3Aus-east-1%3A123456789012%3Ainference-profile%2Fus.amazon.nova/converse",
	} {
		var gotURI, gotDecoded string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotURI, gotDecoded = r.RequestURI, r.URL.Path
			w.Write([]byte(`{"output":{"message":{"role":"assistant","content":[{"text":"ok"}]}},"stopReason":"end_turn","usage":{"inputTokens":1,"outputTokens":1}}`))
		}))
		_, err := New().Chat(context.Background(), callFor(t, model, providers.Credential{APIKey: "k", BaseURL: srv.URL}))
		srv.Close()
		if err != nil {
			t.Fatal(err)
		}
		if gotURI != wantURI {
			t.Errorf("model %q: wire path %q, want %q", model, gotURI, wantURI)
		}
		if gotDecoded != "/model/"+model+"/converse" {
			t.Errorf("model %q: the server must decode it back to the model id, got %q", model, gotDecoded)
		}
	}
}

func TestEndpointIsBuiltFromAValidRegionOnly(t *testing.T) {
	if got, perr := baseURL(providers.Credential{Region: "us-east-1"}); perr != nil || got != "https://bedrock-runtime.us-east-1.amazonaws.com" {
		t.Errorf("us-east-1 -> %q %v", got, perr)
	}
	if got, perr := baseURL(providers.Credential{Region: "eu-central-1", BaseURL: "http://127.0.0.1:9001/"}); perr != nil || got != "http://127.0.0.1:9001" {
		t.Errorf("an explicit base URL (mock) wins and loses its trailing slash: %q %v", got, perr)
	}
	for _, bad := range []string{"", "evil.com/x#", "us-east-1.evil.com", "US-EAST-1", "us east 1", "us-east-1/../x", "x"} {
		if _, perr := baseURL(providers.Credential{Region: bad}); perr == nil || perr.Kind != providers.KindAuth {
			t.Errorf("region %q must be refused as an auth/config error, got %v", bad, perr)
		}
	}
	// a missing region is reported on the call too, before any network use
	_, err := New().Chat(context.Background(), callFor(t, "m", providers.Credential{APIKey: "k"}))
	if pe, ok := err.(*providers.Error); !ok || pe.Kind != providers.KindAuth {
		t.Errorf("no region: want KindAuth, got %v", err)
	}
}

func TestStreamingIsAdvertised(t *testing.T) {
	if !New().SupportsStreaming() {
		t.Fatal("the adapter streams since 1.21b")
	}
}

func TestStatusErrorKeepsTheAWSErrorTypeAndMessage(t *testing.T) {
	h := http.Header{}
	h.Set("x-amzn-ErrorType", "ThrottlingException:http://internal.amazon.com/coral/com.amazon.bedrock/")
	h.Set("Retry-After", "3")
	pe := statusError(429, h, []byte(`{"message":"Too many requests"}`))
	if pe.Kind != providers.KindRateLimit || pe.Code != "ThrottlingException" || !strings.Contains(pe.Message, "Too many") || pe.RetryAfter.Seconds() != 3 {
		t.Errorf("%+v", pe)
	}
	if pe := statusError(424, http.Header{}, []byte(`{"Message":"model failed"}`)); pe.Kind != providers.KindServer || !pe.Retryable() || pe.Status != 424 {
		t.Errorf("ModelErrorException (424) is the provider's failure and should fail over: %+v", pe)
	}
}

// ---- streaming (module 1.21b)

func streamServer(t *testing.T, write func(w http.ResponseWriter), seen *http.Request) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if seen != nil {
			*seen = *r
		}
		w.Header().Set("Content-Type", "application/vnd.amazon.eventstream")
		write(w)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func streamCall(t *testing.T, base, model string) providers.ChatCall {
	t.Helper()
	req, err := chat.ParseChatRequest([]byte(`{"model":"public","stream":true,"messages":[{"role":"user","content":"hi"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	return providers.ChatCall{Req: req, Route: catalog.Route{Provider: "bedrock", ProviderModelID: model}, Cred: providers.Credential{APIKey: "k", BaseURL: base}, RequestID: "req_x"}
}

func drain(st providers.ChatStream) (n int, err error) {
	for {
		_, e := st.Next()
		if e != nil {
			if e == io.EOF {
				return n, nil
			}
			return n, e
		}
		n++
	}
}

func TestStreamRequestPathAcceptAndFirstFrames(t *testing.T) {
	var seen http.Request
	srv := streamServer(t, func(w http.ResponseWriter) {
		w.Write(fmtbr.EventFrame("messageStart", []byte(`{"role":"assistant"}`)))
		w.Write(fmtbr.EventFrame("contentBlockDelta", []byte(`{"contentBlockIndex":0,"delta":{"text":"ok"}}`)))
		w.Write(fmtbr.EventFrame("messageStop", []byte(`{"stopReason":"end_turn"}`)))
		w.Write(fmtbr.EventFrame("metadata", []byte(`{"usage":{"inputTokens":3,"outputTokens":2,"totalTokens":5}}`)))
	}, &seen)
	st, err := New().ChatStream(context.Background(), streamCall(t, srv.URL, "us.anthropic.claude-x-v1:0"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	n, err := drain(st)
	if err != nil || n != 4 { // role, text, finish, usage-only
		t.Fatalf("chunks=%d err=%v", n, err)
	}
	if seen.RequestURI != "/model/us.anthropic.claude-x-v1%3A0/converse-stream" || seen.Header.Get("Accept") != "application/vnd.amazon.eventstream" || seen.Header.Get("Authorization") != "Bearer k" {
		t.Errorf("upstream saw %s accept=%q auth=%q", seen.RequestURI, seen.Header.Get("Accept"), seen.Header.Get("Authorization"))
	}
}

func TestStreamCorruptFrameFailsAfterTheGoodOnes(t *testing.T) {
	srv := streamServer(t, func(w http.ResponseWriter) {
		w.Write(fmtbr.EventFrame("messageStart", []byte(`{"role":"assistant"}`)))
		bad := fmtbr.EventFrame("contentBlockDelta", []byte(`{"contentBlockIndex":0,"delta":{"text":"zzz"}}`))
		bad[len(bad)-6] ^= 0xff // damage the payload: the message CRC no longer matches
		w.Write(bad)
		w.Write(fmtbr.EventFrame("messageStop", []byte(`{"stopReason":"end_turn"}`))) // must never be reached
	}, nil)
	st, err := New().ChatStream(context.Background(), streamCall(t, srv.URL, "m"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	n, err := drain(st)
	pe, ok := err.(*providers.Error)
	if !ok || pe.Kind != providers.KindServer || !pe.Retryable() || n != 1 || !strings.Contains(pe.Message, "corrupt") {
		t.Fatalf("want 1 good chunk then a retryable corrupt-stream error, got n=%d err=%v", n, err)
	}
	if _, again := st.Next(); again == nil || again == io.EOF {
		t.Error("after a failure the stream must keep failing, never end cleanly")
	}
}

func TestStreamEndsWithoutMessageStopIsAnError(t *testing.T) {
	for name, write := range map[string]func(w http.ResponseWriter){
		"closed between frames": func(w http.ResponseWriter) {
			w.Write(fmtbr.EventFrame("messageStart", []byte(`{"role":"assistant"}`)))
			w.Write(fmtbr.EventFrame("contentBlockDelta", []byte(`{"contentBlockIndex":0,"delta":{"text":"a"}}`)))
		},
		"cut inside a frame": func(w http.ResponseWriter) {
			w.Write(fmtbr.EventFrame("messageStart", []byte(`{"role":"assistant"}`)))
			f := fmtbr.EventFrame("contentBlockDelta", []byte(`{"contentBlockIndex":0,"delta":{"text":"a"}}`))
			w.Write(f[:len(f)-7])
		},
	} {
		srv := streamServer(t, write, nil)
		st, err := New().ChatStream(context.Background(), streamCall(t, srv.URL, "m"))
		if err != nil {
			t.Fatal(err)
		}
		_, err = drain(st)
		st.Close()
		if pe, ok := err.(*providers.Error); !ok || pe.Kind != providers.KindNetwork || !pe.Retryable() {
			t.Errorf("%s: want a retryable network error, got %v", name, err)
		}
	}
}

func TestStreamExceptionAndErrorFramesMapToFailoverKinds(t *testing.T) {
	for name, tc := range map[string]struct {
		frame     []byte
		kind      providers.ErrKind
		retryable bool
	}{
		"throttling":      {fmtbr.ExceptionFrame("throttlingException", []byte(`{"message":"slow"}`)), providers.KindRateLimit, true},
		"model stream":    {fmtbr.ExceptionFrame("modelStreamErrorException", []byte(`{"message":"model broke"}`)), providers.KindServer, true},
		"validation":      {fmtbr.ExceptionFrame("validationException", []byte(`{"message":"bad input"}`)), providers.KindBadRequest, false},
		"error frame":     {fmtbr.EncodeMessage([][2]string{{":message-type", "error"}, {":error-code", "InternalFailure"}, {":error-message", "oops"}}, nil), providers.KindServer, true},
	} {
		srv := streamServer(t, func(w http.ResponseWriter) {
			w.Write(fmtbr.EventFrame("messageStart", []byte(`{"role":"assistant"}`)))
			w.Write(tc.frame)
		}, nil)
		st, err := New().ChatStream(context.Background(), streamCall(t, srv.URL, "m"))
		if err != nil {
			t.Fatal(err)
		}
		_, err = drain(st)
		st.Close()
		if pe, ok := err.(*providers.Error); !ok || pe.Kind != tc.kind || pe.Retryable() != tc.retryable {
			t.Errorf("%s: want kind %d retryable %v, got %v", name, tc.kind, tc.retryable, err)
		}
	}
}

// The response names the model the caller asked for, never the Bedrock id or inference-profile ARN (which can carry an AWS account id).
func TestResponseEchoesThePublicModelNotTheBedrockID(t *testing.T) {
	arn := "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.nova-lite-v1:0"
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/converse-stream") {
			w.Write(fmtbr.EventFrame("messageStart", []byte(`{"role":"assistant"}`)))
			w.Write(fmtbr.EventFrame("contentBlockDelta", []byte(`{"contentBlockIndex":0,"delta":{"text":"x"}}`)))
			w.Write(fmtbr.EventFrame("messageStop", []byte(`{"stopReason":"end_turn"}`)))
			w.Write(fmtbr.EventFrame("metadata", []byte(`{"usage":{"inputTokens":1,"outputTokens":1}}`)))
			return
		}
		w.Write([]byte(`{"output":{"message":{"role":"assistant","content":[{"text":"x"}]}},"stopReason":"end_turn","usage":{"inputTokens":1,"outputTokens":1}}`))
	}))
	defer plain.Close()
	call := callFor(t, arn, providers.Credential{APIKey: "k", BaseURL: plain.URL})
	call.Req, _ = chat.ParseChatRequest([]byte(`{"model":"amazon-nova-lite","messages":[{"role":"user","content":"hi"}]}`))
	res, err := New().Chat(context.Background(), call)
	if err != nil {
		t.Fatal(err)
	}
	var out struct{ Model string }
	_ = json.Unmarshal(res.Body, &out)
	if out.Model != "amazon-nova-lite" || strings.Contains(string(res.Body), "123456789012") {
		t.Errorf("plain response: %s", res.Body)
	}
	st, err := New().ChatStream(context.Background(), call)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ch, err := st.Next()
	if err != nil || !strings.Contains(string(ch.Data), `"model":"amazon-nova-lite"`) || strings.Contains(string(ch.Data), "123456789012") {
		t.Errorf("stream chunk: %v %s", err, ch.Data)
	}
}
