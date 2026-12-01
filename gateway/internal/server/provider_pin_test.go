package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// postWith is post() with extra request headers.
func postWith(h http.Handler, body string, hdr map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+goodKey)
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func errCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var e struct {
		Error struct{ Code, Message string } `json:"error"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &e)
	return e.Error.Code
}

// pinEnv: model-f is offered by a (first), b, c; z is a provider the gateway can call but does NOT offer model-f.
func pinEnv(t *testing.T, a, b, c *seqProvider) (fenv, *seqProvider) {
	z := good("z")
	e := foEnv(t, func(d *Deps) {
		d.Providers = providers.NewRegistry(a, b, c, z)
		d.Creds = fakeCreds{"a": true, "b": true, "c": true, "z": true}
		// a real model whose NAME contains a slash and starts with a provider id: never read as a pin
		d.Models.(fakeModels)["a/real"] = &catalog.Model{PublicName: "a/real", Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{{Provider: "c", ProviderModelID: "m-real", Priority: 1, Enabled: true}}}
	}, a, b, c)
	return e, z
}

func TestPinByHeaderOrPrefixServesOnlyThatProvider(t *testing.T) {
	for name, tc := range map[string]struct {
		body string
		hdr  map[string]string
	}{
		"header":              {foReq, map[string]string{"X-Gateway-Provider": "b"}},
		"header, upper case":  {foReq, map[string]string{"X-Gateway-Provider": " B "}},
		"prefix":              {`{"model":"b/model-f","messages":[{"role":"user","content":"hi"}]}`, nil},
		"prefix, upper case":  {`{"model":"B/model-f","messages":[{"role":"user","content":"hi"}]}`, nil},
		"both and they agree": {`{"model":"b/model-f","messages":[{"role":"user","content":"hi"}]}`, map[string]string{"X-Gateway-Provider": "b"}},
	} {
		a, b, c := good("a"), good("b"), good("c")
		e, _ := pinEnv(t, a, b, c)
		rec := postWith(e.h, tc.body, tc.hdr)
		if rec.Code != 200 || a.calls.Load() != 0 || b.calls.Load() != 1 || c.calls.Load() != 0 {
			t.Errorf("%s: %d a=%d b=%d c=%d %s", name, rec.Code, a.calls.Load(), b.calls.Load(), c.calls.Load(), rec.Body)
		}
		if rec.Header().Get("x-gateway-provider") != "b" || rec.Header().Get("x-gateway-provider-requested") != "b" || trailOf(rec) != "b=ok" {
			t.Errorf("%s: headers %v", name, rec.Header())
		}
	}
	// without a pin the admin order wins: a first
	a, b, c := good("a"), good("b"), good("c")
	e, _ := pinEnv(t, a, b, c)
	rec := e.post(foReq)
	if rec.Header().Get("x-gateway-provider") != "a" || rec.Header().Get("x-gateway-provider-requested") != "" {
		t.Errorf("an ordinary request keeps the admin order: %v", rec.Header())
	}
}

func TestFailoverStaysInsideThePinnedProvider(t *testing.T) {
	a, b, c := good("a"), bad("b", providers.KindServer, 500), good("c")
	e, _ := pinEnv(t, a, b, c)
	rec := postWith(e.h, foReq, map[string]string{"X-Gateway-Provider": "b"})
	if rec.Code < 500 || a.calls.Load() != 0 || c.calls.Load() != 0 || b.calls.Load() != 1 {
		t.Fatalf("a failing pinned provider is an error, never a silent move to another provider: %d a=%d b=%d c=%d", rec.Code, a.calls.Load(), b.calls.Load(), c.calls.Load())
	}
	// ... while an unpinned request does fail over
	a2, b2, c2 := good("a"), bad("b", providers.KindServer, 500), good("c")
	e2, _ := pinEnv(t, bad("a", providers.KindServer, 500), b2, c2)
	_ = a2
	rec = e2.post(foReq)
	if rec.Code != 200 || c2.calls.Load() != 1 {
		t.Errorf("without a pin failover works as before: %d", rec.Code)
	}
}

func TestPinErrorsAreClearAndCheap(t *testing.T) {
	for name, tc := range map[string]struct {
		body string
		hdr  map[string]string
		code string
		want int
		in   string
	}{
		"a provider that does not offer the model":  {`{"model":"z/model-f","messages":[{"role":"user","content":"hi"}]}`, nil, "provider_not_offered", 400, "a, b, c"},
		"the same through the header":               {foReq, map[string]string{"X-Gateway-Provider": "z"}, "provider_not_offered", 400, "model-f"},
		"an unknown provider in the header":         {foReq, map[string]string{"X-Gateway-Provider": "nope"}, "unknown_provider", 400, "must name a provider"},
		"a header that is not an id":                {foReq, map[string]string{"X-Gateway-Provider": "a b/../x"}, "unknown_provider", 400, ""},
		"prefix and header disagree":                {`{"model":"b/model-f","messages":[{"role":"user","content":"hi"}]}`, map[string]string{"X-Gateway-Provider": "c"}, "conflicting_provider", 400, "'b'"},
		"a typo in the prefix is a plain not found": {`{"model":"bb/model-f","messages":[{"role":"user","content":"hi"}]}`, nil, "model_not_found", 404, ""},
		"an unknown model behind a good prefix":     {`{"model":"b/no-such-model","messages":[{"role":"user","content":"hi"}]}`, nil, "model_not_found", 404, ""},
	} {
		a, b, c := good("a"), good("b"), good("c")
		e, z := pinEnv(t, a, b, c)
		rec := postWith(e.h, tc.body, tc.hdr)
		if rec.Code != tc.want || errCode(t, rec) != tc.code || !strings.Contains(rec.Body.String(), tc.in) {
			t.Errorf("%s: %d %s %s", name, rec.Code, errCode(t, rec), rec.Body)
		}
		if a.calls.Load()+b.calls.Load()+c.calls.Load()+z.calls.Load() != 0 {
			t.Errorf("%s: a refused request must not reach any provider", name)
		}
	}
}

func TestARealModelNameWithASlashIsNeverReadAsAPin(t *testing.T) {
	a, b, c := good("a"), good("b"), good("c")
	e, _ := pinEnv(t, a, b, c)
	rec := e.post(`{"model":"a/real","messages":[{"role":"user","content":"hi"}]}`)
	if rec.Code != 200 || c.calls.Load() != 1 || a.calls.Load() != 0 || rec.Header().Get("x-gateway-provider-requested") != "" {
		t.Fatalf("a/real is a model (served by c), not provider a + model real: %d a=%d c=%d %v", rec.Code, a.calls.Load(), c.calls.Load(), rec.Header())
	}
}

func TestPinWorksOnTheAnthropicFormatToo(t *testing.T) {
	full := &providers.ChatResult{Body: []byte(`{"id":"x","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}`), Usage: chat.Usage{PromptTokens: 3, CompletionTokens: 2, TotalTokens: 5}}
	a, b, c := good("a"), good("b"), &seqProvider{name: "c", chatFn: always(full, nil)}
	e, _ := pinEnv(t, a, b, c)
	rec := postMsg(e.h, `{"model":"model-f","max_tokens":5,"messages":[{"role":"user","content":"hi"}]}`, map[string]string{"X-Gateway-Provider": "c"})
	if rec.Code != 200 || c.calls.Load() != 1 || a.calls.Load() != 0 || b.calls.Load() != 0 {
		t.Errorf("/v1/messages honours the pin: %d a=%d b=%d c=%d %s", rec.Code, a.calls.Load(), b.calls.Load(), c.calls.Load(), rec.Body)
	}
	rec = postMsg(e.h, `{"model":"z/model-f","max_tokens":5,"messages":[{"role":"user","content":"hi"}]}`, nil)
	if rec.Code != 400 {
		t.Errorf("an unoffered provider is a 400 on /v1/messages too: %d %s", rec.Code, rec.Body)
	}
}

func TestSplitProviderAndCheckPinUnits(t *testing.T) {
	a, b := good("a"), good("b")
	e, _ := pinEnv(t, a, b, good("c"))
	_ = e
	d := Deps{Providers: providers.NewRegistry(a, b), Models: fakeModels{"m": {PublicName: "m", Routes: []catalog.Route{{Provider: "a", Enabled: true, Priority: 1}, {Provider: "b", Enabled: true, Priority: 2}}}}}
	req := httptest.NewRequest("POST", "/", nil)
	if pin, model, err := d.splitProvider(req, "o", "a/m"); pin != "a" || model != "m" || err != nil {
		t.Errorf("prefix: %q %q %v", pin, model, err)
	}
	if pin, model, err := d.splitProvider(req, "o", "m"); pin != "" || model != "m" || err != nil {
		t.Errorf("plain: %q %q %v", pin, model, err)
	}
	if pin, model, _ := d.splitProvider(req, "o", "x/y/z"); pin != "" || model != "x/y/z" {
		t.Errorf("an unknown prefix is not a pin: %q %q", pin, model)
	}
	if pin, model, err := d.splitProvider(req, "o", "b/with/slash"); pin != "b" || model != "with/slash" || err != nil {
		t.Errorf("only the first slash splits: %q %q %v", pin, model, err)
	}
	if err := checkPin(d.Models.(fakeModels)["m"], "b"); err != nil {
		t.Errorf("b offers m: %v", err)
	}
	if err := checkPin(d.Models.(fakeModels)["m"], "z"); err == nil || err.Code != "provider_not_offered" || !strings.Contains(err.Message, "a, b") {
		t.Errorf("z does not: %v", err)
	}
	if err := errPinWithAuto(); err.Status != 400 || err.Code != "provider_not_supported_with_auto" {
		t.Errorf("auto: %v", err)
	}
	// a switched-off route is not offered
	m := &catalog.Model{PublicName: "n", Routes: nil}
	if err := checkPin(m, "a"); err == nil || !strings.Contains(err.Message, "none right now") {
		t.Errorf("a model with no routes: %v", err)
	}
}
