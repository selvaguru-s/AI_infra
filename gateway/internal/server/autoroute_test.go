package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/breaker"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/routing"
	"github.com/selva/ai-gateway/gateway/internal/usecase"
)

// module 3.13b: `model: "auto"` through the real handlers, with fake scores, sessions, classifier and providers.

type memSessions struct {
	mu sync.Mutex
	m  map[string]string
}

func (s *memSessions) Get(_ context.Context, k string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.m[k]
	return v, ok
}
func (s *memSessions) Set(_ context.Context, k, v string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[k] = v
}

type fakeClassifier struct {
	res   usecase.Result
	block bool
	calls int
	mu    sync.Mutex
}

func (f *fakeClassifier) Classify(ctx context.Context, in usecase.Input) usecase.Result {
	f.mu.Lock()
	f.calls++
	f.mu.Unlock()
	if f.block {
		<-ctx.Done() // a slow embedding call: only the budget ends it
		return usecase.Result{}
	}
	r := f.res
	if in.HasImages {
		r.UseCase = "vision"
	}
	return r
}

type autoEnv struct {
	bEnv
	scores   *sync.Map // "model|task" -> quality
	sessions *memSessions
	cls      *fakeClassifier
	log      *capSink
	anth     *credProvider
}

// the candidates: big (best, priciest, own provider), cheap, see (the only vision model)
func newAutoEnv(t *testing.T, key keystore.KeyInfo, tweak func(*Deps)) autoEnv {
	t.Helper()
	ae := autoEnv{scores: &sync.Map{}, sessions: &memSessions{m: map[string]string{}}, cls: &fakeClassifier{res: usecase.Result{UseCase: "qa", Difficulty: 2, Source: "rule"}}, log: &capSink{}}
	for k, v := range map[string]float64{"big|general": 0.95, "cheap|general": 0.90, "see|general": 0.88} {
		ae.scores.Store(k, v)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var rows []string
		if strings.Contains(r.URL.RawQuery, "org_id=is.null") {
			ae.scores.Range(func(k, v any) bool {
				p := strings.SplitN(k.(string), "|", 2)
				rows = append(rows, fmt.Sprintf(`{"model":%q,"task":%q,"quality":%v}`, p[0], p[1], v))
				return true
			})
		}
		fmt.Fprint(w, "["+strings.Join(rows, ",")+"]")
	}))
	t.Cleanup(srv.Close)
	ae.anth = &credProvider{name: "anthropic", fails: map[string]error{}}
	ae.bEnv = newBudgetEnv(t, key, func(d *Deps) {
		d.RequestLog = append(d.RequestLog, ae.log)
		d.Providers = providers.NewRegistry(d.Providers.Get("openai"), ae.anth)
		d.Creds = &providers.Resolver{Platform: fakeEnvCreds{"openai": "k-o", "anthropic": "k-a"}}
		mk := func(name, prov string, in, out float64, vision bool) *catalog.Model {
			return &catalog.Model{PublicName: name, ContextLength: 200000, Capabilities: catalog.Capabilities{Chat: true, Tools: true, Vision: vision},
				Routes: []catalog.Route{{Provider: prov, ProviderModelID: name + "-id", Priority: 1, Enabled: true, InputPrice: in, OutputPrice: out}}}
		}
		d.Models = fakeModels{"big": mk("big", "anthropic", 10, 30, false), "cheap": mk("cheap", "openai", 0.5, 1.5, false), "see": mk("see", "openai", 2, 6, true)}
		d.Auto = &AutoRouter{Scores: &routing.Scores{URL: srv.URL, Key: "svc", TTL: time.Nanosecond}, Sessions: ae.sessions, Classify: ae.cls, Budget: 80 * time.Millisecond}
		if tweak != nil {
			tweak(d)
		}
	})
	return ae
}

func autoCall(e autoEnv, body string, hdr map[string]string) *httptest.ResponseRecorder {
	if body == "" {
		body = `{"model":"auto","messages":[{"role":"user","content":"What is the capital of France?"}]}`
	}
	return call(e.h, "POST", "/v1/chat/completions", body, hdr, "")
}

func routingOf(t *testing.T, c *capSink) map[string]any {
	t.Helper()
	all := c.all()
	if len(all) == 0 || all[len(all)-1].Routing == "" {
		t.Fatalf("no routing decision on the log record: %+v", all)
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(all[len(all)-1].Routing), &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestAutoPicksPerGoalAndExplainsItself(t *testing.T) {
	e := newAutoEnv(t, selKey(nil), nil)
	for _, c := range [][2]string{{"cost", "cheap"}, {"quality", "big"}, {"balanced", "big"}} { // balanced last: its decision is the one inspected below
		goal, model := c[0], c[1]
		rec := autoCall(e, "", map[string]string{"x-gateway-goal": goal})
		h := rec.Header()
		if rec.Code != 200 || h.Get("x-model-used") != model || h.Get("x-model-requested") != "auto" || h.Get("x-selection-mode") != "auto" ||
			h.Get("x-selection-reason") != "auto (goal "+goal+", task qa)" {
			t.Fatalf("goal %s: %d %v %s", goal, rec.Code, h, rec.Body.String())
		}
	}
	// the decision is on the request row: task, goal, floor, every candidate's score, nothing dropped here
	r := routingOf(t, e.log)
	ranked := r["ranked"].([]any)
	if r["task"] != "qa" || r["goal"] != "balanced" || r["chosen"] != "big" || len(ranked) != 3 || ranked[0].(map[string]any)["model"] != "big" || r["floor"].(float64) < 0.85 {
		t.Fatalf("%v", r)
	}
	if got := e.log.all()[0]; got.UseCase != "qa" || got.Difficulty != 2 {
		t.Fatalf("the task label is stored on the row: %+v", got)
	}
}

func TestAutoImagesGoToAVisionModel(t *testing.T) {
	e := newAutoEnv(t, selKey(nil), nil)
	body := `{"model":"auto","messages":[{"role":"user","content":[{"type":"text","text":"what is this"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}}]}]}`
	rec := autoCall(e, body, map[string]string{"x-gateway-goal": "quality"})
	if rec.Code != 200 || rec.Header().Get("x-model-used") != "see" {
		t.Fatalf("%d %v %s", rec.Code, rec.Header(), rec.Body.String())
	}
	r := routingOf(t, e.log)
	if r["task"] != "vision" || !strings.Contains(fmt.Sprint(r["dropped"]), "no vision support") {
		t.Fatalf("%v", r)
	}
}

func TestAutoStickySessionsHoldAcrossAScoreChange(t *testing.T) {
	e := newAutoEnv(t, selKey(nil), nil)
	hdr := map[string]string{"X-Gateway-Session-Id": "conv-42"}
	if rec := autoCall(e, "", hdr); rec.Header().Get("x-model-used") != "big" {
		t.Fatalf("first: %v", rec.Header())
	}
	e.scores.Store("cheap|general", 0.99) // cheap is now clearly the better pick...
	e.scores.Store("big|general", 0.90)
	rec := autoCall(e, "", hdr)
	if rec.Header().Get("x-model-used") != "big" || rec.Header().Get("x-selection-reason") != "auto (goal balanced, task qa), same session" {
		t.Fatalf("the session stays on its model: %v", rec.Header())
	}
	if r := routingOf(t, e.log); r["sticky"] != true || r["session"] != "header" {
		t.Fatalf("%v", r)
	}
	if rec := autoCall(e, "", map[string]string{"X-Gateway-Session-Id": "conv-43"}); rec.Header().Get("x-model-used") != "cheap" {
		t.Fatalf("...while a new session takes the better model: %v", rec.Header())
	}
	// no session id: the conversation's start (system prompt + first user message) identifies it
	a := `{"model":"auto","messages":[{"role":"system","content":"You are Acme."},{"role":"user","content":"first question"}]}`
	followup := `{"model":"auto","messages":[{"role":"system","content":"You are Acme."},{"role":"user","content":"first question"},{"role":"assistant","content":"answer"},{"role":"user","content":"and then?"}]}`
	e.scores.Store("cheap|general", 0.90)
	e.scores.Store("big|general", 0.95)
	first := autoCall(e, a, nil).Header().Get("x-model-used")
	e.scores.Store("cheap|general", 0.99)
	e.scores.Store("big|general", 0.90)
	if got := autoCall(e, followup, nil).Header().Get("x-model-used"); got != first {
		t.Fatalf("a follow-up in the same conversation stays on %s, got %s", first, got)
	}
	if r := routingOf(t, e.log); r["session"] != "conversation" {
		t.Fatalf("%v", r)
	}
	// a session on a model that is no longer a valid choice is re-routed
	skey := routing.SessionKey("org-1", "p", "", "balanced", "conv-gone")
	e.sessions.Set(context.Background(), skey, "deleted-model")
	if rec := autoCall(e, "", map[string]string{"X-Gateway-Session-Id": "conv-gone"}); rec.Code != 200 || rec.Header().Get("x-model-used") == "deleted-model" {
		t.Fatalf("%d %v", rec.Code, rec.Header())
	}
}

func TestAutoFailureMovesToTheNextCandidateAndTheSessionFollows(t *testing.T) {
	e := newAutoEnv(t, selKey(nil), nil)
	e.anth.fails["k-a"] = &providers.Error{Provider: "anthropic", Kind: providers.KindServer, Status: 500, Message: "down"}
	hdr := map[string]string{"x-gateway-goal": "quality", "X-Gateway-Session-Id": "s-fail"}
	rec := autoCall(e, "", hdr)
	h := rec.Header()
	if rec.Code != 200 || h.Get("x-model-used") != "cheap" || h.Get("x-gateway-route-trail") != "anthropic=server_error,openai=ok" {
		t.Fatalf("failover to the ranked #2: %d %v %s", rec.Code, h, rec.Body.String())
	}
	if r := routingOf(t, e.log); r["chosen"] != "big" {
		t.Fatalf("the decision records the router's pick: %v", r)
	}
	skey := routing.SessionKey("org-1", "p", "", "quality", "s-fail")
	if got, _ := e.sessions.Get(context.Background(), skey); got != "cheap" {
		t.Fatalf("the session moved to the model that answered: %q", got)
	}
}

func TestAutoSkipsAModelWhoseCircuitIsOpen(t *testing.T) {
	br := breaker.New(breaker.DefaultConfig())
	e := newAutoEnv(t, selKey(nil), func(d *Deps) { d.Breaker = br })
	if rec := autoCall(e, "", map[string]string{"x-gateway-goal": "quality"}); rec.Header().Get("x-model-used") != "big" {
		t.Fatalf("healthy: %v", rec.Header())
	}
	for i := 0; i < 50; i++ {
		br.Failure("anthropic/big-id") // the breaker key of big's only route
	}
	if !br.Open("anthropic/big-id") {
		t.Fatal("the circuit should be open")
	}
	rec := autoCall(e, "", map[string]string{"x-gateway-goal": "quality"})
	if rec.Code != 200 || rec.Header().Get("x-model-used") == "big" {
		t.Fatalf("an open circuit takes the model out of the choice: %d %v", rec.Code, rec.Header())
	}
	if r := routingOf(t, e.log); !strings.Contains(fmt.Sprint(r["dropped"]), "circuit breaker open") {
		t.Fatalf("%v", r)
	}
	if e.anth.used != nil && len(e.anth.used) > 1 {
		t.Fatalf("no request was sent to the broken provider after it opened: %v", e.anth.used)
	}
}

func TestAutoLimitsAndHeaderPrecedence(t *testing.T) {
	agent := keystore.Profile{ID: "a-1", Name: "reviewer", Mode: "auto", Goal: "quality", Limits: json.RawMessage(`{"max_output_price": 5}`)}
	e := newAutoEnv(t, selKey(func(s *keystore.Selection) { s.Profiles = []keystore.Profile{agent}; s.ProfileID = "a-1" }), nil)
	// the agent is not locked: the request decides the goal (the header), the agent's limits still apply: big ($30 out) is over the cap
	rec := autoCall(e, "", map[string]string{"x-gateway-goal": "quality"})
	if rec.Code != 200 || rec.Header().Get("x-model-used") == "big" || rec.Header().Get("x-agent") != "reviewer" {
		t.Fatalf("price cap: %d %v", rec.Code, rec.Header())
	}
	if r := routingOf(t, e.log); !strings.Contains(fmt.Sprint(r["dropped"]), "above the cap of $5") {
		t.Fatalf("%v", r)
	}
	// a locked agent's goal cannot be changed by the header
	locked := keystore.Profile{ID: "a-2", Name: "frugal", Mode: "auto", Goal: "cost", Locked: true}
	e2 := newAutoEnv(t, selKey(func(s *keystore.Selection) { s.Profiles = []keystore.Profile{locked}; s.ProfileID = "a-2" }), nil)
	rec = autoCall(e2, `{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`, map[string]string{"x-gateway-goal": "quality"})
	if rec.Code != 200 || rec.Header().Get("x-model-used") != "cheap" || !strings.Contains(rec.Header().Get("x-selection-reason"), "goal cost") {
		t.Fatalf("locked agent: %d %v", rec.Code, rec.Header())
	}
	// an invalid goal header is ignored (and said so in the explanation), the default balanced applies
	e3 := newAutoEnv(t, selKey(nil), nil)
	if rec := autoCall(e3, "", map[string]string{"x-gateway-goal": "fastest"}); rec.Code != 200 || !strings.Contains(rec.Header().Get("x-selection-reason"), "goal balanced") {
		t.Fatalf("%d %v", rec.Code, rec.Header())
	}
}

func TestAutoNoModelCanServe(t *testing.T) {
	e := newAutoEnv(t, bkey(func(k *keystore.KeyInfo) { k.AllowedModels = []string{"nothing-here"} }), nil)
	rec := autoCall(e, "", nil)
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "auto_no_model") || !strings.Contains(rec.Body.String(), "not allowed by policy") {
		t.Fatalf("%d %s", rec.Code, rec.Body.String())
	}
	// every model unscored: nothing can be compared
	e2 := newAutoEnv(t, selKey(nil), nil)
	e2.scores.Range(func(k, _ any) bool { e2.scores.Delete(k); return true })
	if rec := autoCall(e2, "", nil); rec.Code != 400 || !strings.Contains(rec.Body.String(), "no quality score yet") {
		t.Fatalf("%d %s", rec.Code, rec.Body.String())
	}
}

func TestAutoNeverDelaysTheRequestBeyondTheClassifierBudget(t *testing.T) {
	e := newAutoEnv(t, selKey(nil), nil)
	e.cls.block = true
	t0 := time.Now()
	rec := autoCall(e, "", nil)
	if rec.Code != 200 || time.Since(t0) > time.Second {
		t.Fatalf("%d after %v", rec.Code, time.Since(t0))
	}
	if r := routingOf(t, e.log); r["task"] != "general" {
		t.Fatalf("a classifier that runs out of time means task general: %v", r)
	}
}

func TestAutoWorksOnMessagesAndResponsesAndIsRefusedWhereItMakesNoSense(t *testing.T) {
	e := newAutoEnv(t, selKey(nil), nil)
	for path, body := range map[string]string{
		"/v1/messages":  `{"model":"auto","max_tokens":50,"messages":[{"role":"user","content":"hello"}]}`,
		"/v1/responses": `{"model":"auto","input":"hello"}`,
	} {
		rec := call(e.h, "POST", path, body, map[string]string{"x-gateway-goal": "cost"}, "")
		if rec.Code != 200 || rec.Header().Get("x-selection-mode") != "auto" || rec.Header().Get("x-model-used") != "cheap" {
			t.Fatalf("%s: %d %v %s", path, rec.Code, rec.Header(), rec.Body.String())
		}
	}
	rec := call(e.h, "POST", "/v1/embeddings", `{"model":"auto","input":"hello"}`, nil, "")
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "auto_not_supported") {
		t.Fatalf("embeddings: %d %s", rec.Code, rec.Body.String())
	}
}

func TestAutoOffByDefault(t *testing.T) {
	e := newBudgetEnv(t, selKey(nil), nil) // Deps.Auto is nil
	rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"auto","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "auto_not_available") {
		t.Fatalf("%d %s", rec.Code, rec.Body.String())
	}
}

func TestFirstUserKey(t *testing.T) {
	chatA := firstUserKey("chat", []byte(`{"messages":[{"role":"system","content":"s"},{"role":"user","content":"hi"},{"role":"assistant","content":"x"},{"role":"user","content":"later"}]}`), "h1")
	chatB := firstUserKey("chat", []byte(`{"messages":[{"role":"user","content":"hi"}]}`), "h1")
	if chatA == "" || chatA != chatB {
		t.Fatal("the first user message identifies the conversation, later turns do not")
	}
	if chatA == firstUserKey("chat", []byte(`{"messages":[{"role":"user","content":"hi"}]}`), "h2") {
		t.Fatal("a different system prompt is a different conversation")
	}
	if firstUserKey("responses", []byte(`{"input":"hello"}`), "") == "" || firstUserKey("responses", []byte(`{"input":[{"role":"user","content":"a"},{"role":"user","content":"b"}]}`), "") == "" {
		t.Fatal("responses input")
	}
	if firstUserKey("chat", []byte(`not json`), "") != "" || firstUserKey("chat", []byte(`{"messages":[]}`), "") != "" {
		t.Fatal("nothing to fingerprint")
	}
}
