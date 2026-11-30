package server

import (
	"strings"
	"sync"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

type capSink struct {
	mu   sync.Mutex
	recs []reqlog.Record
}

func (c *capSink) Emit(r reqlog.Record) { c.mu.Lock(); c.recs = append(c.recs, r); c.mu.Unlock() }
func (c *capSink) all() []reqlog.Record {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]reqlog.Record(nil), c.recs...)
}

type panicSink struct{}

func (panicSink) Emit(reqlog.Record) { panic("sink exploded") }

func logEnv(t *testing.T, info keystore.KeyInfo, sink reqlog.Sink) bEnv {
	return newBudgetEnv(t, info, func(d *Deps) { d.RequestLog = []reqlog.Sink{sink} })
}

func TestRequestLogRecordsASuccessfulCall(t *testing.T) {
	c := &capSink{}
	e := logEnv(t, bkey(func(k *keystore.KeyInfo) { k.DefaultTags = map[string]any{"team": "x", "env": "dev"} }), c)
	rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","max_tokens":50,"messages":[{"role":"user","content":"hi"}]}`,
		map[string]string{"x-gateway-tags": "env=prod, customer=acme, bad key=1, ok=2"}, "")
	if rec.Code != 200 {
		t.Fatal(rec.Code)
	}
	got := c.all()
	if len(got) != 1 {
		t.Fatalf("one record per request: %d", len(got))
	}
	r := got[0]
	if r.RequestID != rec.Header().Get("x-request-id") || r.RequestID == "" || r.OrgID != "org-1" || r.ProjectID != "p" || r.KeyID != "key-1" || r.KeyPrefix != "gw_live_0123" {
		t.Fatalf("identity: %+v", r)
	}
	if r.API != "chat" || r.Status != 200 || r.Model != "gpt-x" || r.ModelRequested != "gpt-x" || r.Provider != "openai" || r.CredentialSource != "platform" {
		t.Fatalf("what served it: %+v", r)
	}
	if r.PromptTokens != 10 || r.CompletionTokens != 5 || r.CostUSD < 0.00006 || r.CostUSD > 0.00008 || r.Attempts != 1 || r.RouteTrail != "openai=ok" || r.Stream {
		t.Fatalf("usage/cost/attempts: %+v", r)
	}
	if r.Tags["team"] != "x" || r.Tags["env"] != "prod" || r.Tags["customer"] != "acme" || r.Tags["ok"] != "2" || len(r.Tags) != 4 {
		t.Fatalf("default tags merged with the header (header wins, invalid keys ignored): %v", r.Tags)
	}
	if r.CreatedAt.IsZero() || r.CreatedAt.Nanosecond()%1_000_000 != 0 {
		t.Fatalf("created_at has millisecond precision so Postgres and ClickHouse agree on the dedup key: %v", r.CreatedAt)
	}
	if r.Source != "app" || r.PromptHash == "" || r.SystemHash != "" || r.MaxTokensRequested != 50 {
		t.Fatalf("intelligence fields (3.1a): %+v", r)
	}
}

func TestRequestLogSourceComesFromTheSystemPurposeNotFromTags(t *testing.T) {
	c := &capSink{}
	e := logEnv(t, bkey(func(k *keystore.KeyInfo) { k.SystemPurpose = "eval"; k.DefaultTags = map[string]any{"source": "eval"} }), c)
	call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"system","content":"s"},{"role":"user","content":"hi"}]}`, nil, "")
	// a customer key cannot claim to be a system key by tagging itself
	f := &capSink{}
	e2 := logEnv(t, bkey(func(k *keystore.KeyInfo) { k.DefaultTags = map[string]any{"source": "eval"} }), f)
	call(e2.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`, map[string]string{"x-gateway-tags": "source=monitor"}, "")
	if got := c.all(); len(got) != 1 || got[0].Source != "eval" || got[0].SystemHash == "" {
		t.Fatalf("system key: %+v", got)
	}
	if got := f.all(); len(got) != 1 || got[0].Source != "app" {
		t.Fatalf("tags must not set the source: %+v", got)
	}
}

func TestRequestLogRecordsErrorsAndSkipsUnauthenticatedAndNonGenerative(t *testing.T) {
	c := &capSink{}
	e := logEnv(t, bkey(nil), c)
	e.oa.fails["k-o"] = &providers.Error{Provider: "openai", Kind: providers.KindServer, Status: 500, Message: "down"}
	call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	call(e.h, "POST", "/v1/chat/completions", `{"model":"nope","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	call(e.h, "GET", "/v1/models", "", nil, "")
	call(e.h, "GET", "/healthz", "", nil, "")
	got := c.all()
	if len(got) != 2 {
		t.Fatalf("only the two generative calls are logged: %d", len(got))
	}
	if got[0].Status < 500 || got[0].ErrorCode == "" || got[0].Attempts != 1 || got[0].CostUSD != 0 {
		t.Fatalf("provider failure: %+v", got[0])
	}
	if got[1].Status != 404 || got[1].ErrorCode != "model_not_found" || got[1].Model != "" {
		t.Fatalf("unknown model: %+v", got[1])
	}
}

func TestRequestLogRecordsRefusalsAndCacheHits(t *testing.T) {
	c := &capSink{}
	e := logEnv(t, cacheKeyInfo(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(1) }), c)
	cchat(e, "hello", "")
	waitStored(t, e)
	cchat(e, "hello", "")
	got := c.all()
	if len(got) != 2 || got[0].Cache != "miss" || got[1].Cache != "hit" {
		t.Fatalf("%+v", got)
	}
	h := got[1]
	if h.CostUSD != 0 || h.SavedCostUSD < 0.00006 || h.PromptTokens != 0 || h.Status != 200 || h.Provider != "openai" || h.Attempts != 0 {
		t.Fatalf("a hit costs nothing and shows what it saved: %+v", h)
	}
	e2 := logEnv(t, bkey(func(k *keystore.KeyInfo) { k.MonthlyBudgetUSD = fbytes(0) }), c)
	bchat(e2, "10")
	last := c.all()[2]
	if last.Status != 402 || last.ErrorCode != "budget_exceeded" {
		t.Fatalf("refused requests are logged too: %+v", last)
	}
}

func TestRequestLogRecordsStreamsWithTTFTAndOutcome(t *testing.T) {
	c := &capSink{}
	st := newFakeStream(ck(`{"choices":[{"delta":{"content":"a"},"finish_reason":null}]}`), usageCk(10, 5, true))
	e := newBudgetEnv(t, bkey(nil), func(d *Deps) {
		d.RequestLog = []reqlog.Sink{c}
		d.Providers = providers.NewRegistry(&fakeProvider{name: "openai", stream: st})
	})
	call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","stream":true,"max_tokens":50,"messages":[{"role":"user","content":"hi"}]}`, nil, "")
	got := c.all()
	if len(got) != 1 {
		t.Fatal(len(got))
	}
	r := got[0]
	if !r.Stream || r.Outcome != "completed" || r.TTFTMS == nil || r.PromptTokens != 10 || r.CompletionTokens != 5 || r.Status != 200 || r.Provider != "openai" {
		t.Fatalf("%+v", r)
	}
}

func TestALoggingFailureNeverBreaksTheResponse(t *testing.T) {
	e := logEnv(t, bkey(nil), panicSink{})
	rec := bchat(e, "10")
	if rec.Code != 200 || rec.Body.Len() == 0 {
		t.Fatalf("the caller still gets the answer: %d %s", rec.Code, rec.Body)
	}
}

func TestRequestTagsLimits(t *testing.T) {
	k := &keystore.KeyInfo{}
	hdr := ""
	for i := 0; i < 15; i++ {
		hdr += "t" + string(rune('a'+i)) + "=v,"
	}
	if n := len(requestTags(k, hdr)); n != 10 {
		t.Fatalf("at most 10 tags: %d", n)
	}
	long := ""
	for i := 0; i < 101; i++ {
		long += "x"
	}
	if tags := requestTags(k, "a="+long+",b=ok,=x,c"); len(tags) != 1 || tags["b"] != "ok" {
		t.Fatalf("overlong values, empty keys and malformed entries are ignored: %v", tags)
	}
}

func TestBodiesAreLoggedOnlyWhenTheOrgSwitchedStorageOn(t *testing.T) {
	for _, on := range []bool{false, true} {
		c := &capSink{}
		e := logEnv(t, bkey(func(k *keystore.KeyInfo) { k.StoreBodies = on }), c)
		rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","max_tokens":50,"messages":[{"role":"user","content":"my secret prompt"}]}`, nil, "")
		if rec.Code != 200 {
			t.Fatal(rec.Code)
		}
		r := c.all()[0]
		if !on && (r.RequestBody != "" || r.ResponseBody != "") {
			t.Fatalf("metadata only by default: %+v", r)
		}
		if on && (!strings.Contains(r.RequestBody, "my secret prompt") || r.ResponseBody != rec.Body.String() || r.BodiesTruncated) {
			t.Fatalf("with storage on both bodies are kept: %+v", r)
		}
	}
}

func TestClipKeepsUTF8AndFlagsTruncation(t *testing.T) {
	s := strings.Repeat("é", 10) // 2 bytes each
	got, cut := clip(s, 5)
	if !cut || got != "éé" || len(got) != 4 {
		t.Fatalf("%q %v", got, cut)
	}
	if got, cut := clip("short", 100); cut || got != "short" {
		t.Fatal("no change when it fits")
	}
	c := &capSink{}
	e := logEnv(t, bkey(func(k *keystore.KeyInfo) { k.StoreBodies = true }), c)
	big := strings.Repeat("x", 40<<10)
	call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","max_tokens":5,"messages":[{"role":"user","content":"`+big+`"}]}`, nil, "")
	r := c.all()[0]
	if len(r.RequestBody) != maxBodyLog || !r.BodiesTruncated {
		t.Fatalf("a huge prompt is capped at %d bytes and flagged: %d %v", maxBodyLog, len(r.RequestBody), r.BodiesTruncated)
	}
}

func TestContentFilterRefusalIsClearAndLogged(t *testing.T) {
	c := &capSink{}
	e := logEnv(t, bkey(nil), c)
	e.oa.fails["k-o"] = &providers.Error{Provider: "openai", Kind: providers.KindBadRequest, Status: 400, Code: "content_filter",
		Message: "The response was filtered due to the prompt triggering Azure OpenAI's content management policy.",
		Filter:  map[string]string{"violence": "medium", "hate": "high"}}
	rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	body := rec.Body.String()
	if rec.Code != 400 || rec.Header().Get("x-gateway-filter") != "input" ||
		!strings.Contains(body, `"code":"content_filter"`) || !strings.Contains(body, "hate (high), violence (medium)") ||
		strings.Contains(body, "Azure") { // the message is the gateway's, in plain words, and names no provider
		t.Fatalf("got %d %v %s", rec.Code, rec.Header(), body)
	}
	got := c.all()
	if len(got) != 1 || got[0].Filtered != "input" || got[0].FilterDetail != `{"hate":"high","violence":"medium"}` || got[0].ErrorCode != "content_filter" || got[0].Status != 400 {
		t.Fatalf("the log says what happened: %+v", got)
	}
	// without categories the message is still clear
	e2 := logEnv(t, bkey(nil), &capSink{})
	e2.oa.fails["k-o"] = &providers.Error{Provider: "openai", Kind: providers.KindBadRequest, Status: 400, Code: "content_filter", Message: "x"}
	if r2 := call(e2.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`, nil, ""); r2.Code != 400 || !strings.Contains(r2.Body.String(), "blocked by the AI provider's content filter. Rephrase") {
		t.Fatalf("got %d %s", r2.Code, r2.Body)
	}
}

func TestOrdinaryRequestsLeaveTheFilterColumnsEmpty(t *testing.T) {
	c := &capSink{}
	e := logEnv(t, bkey(nil), c)
	call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	if got := c.all(); len(got) != 1 || got[0].Filtered != "" || got[0].FilterDetail != "" {
		t.Fatalf("%+v", got)
	}
}
