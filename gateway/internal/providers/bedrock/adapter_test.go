package bedrock

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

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

func TestStreamingIsRefusedUntilItExists(t *testing.T) {
	a := New()
	if a.SupportsStreaming() {
		t.Fatal("1.21a has no streaming: the gateway must skip this route for stream:true")
	}
	if _, err := a.ChatStream(context.Background(), callFor(t, "m", providers.Credential{APIKey: "k", Region: "us-east-1"})); err == nil {
		t.Error("ChatStream must fail, not pretend")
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
