package keystore

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestParseSecurityPolicy(t *testing.T) {
	for _, raw := range []string{``, `null`, `{}`, `[]`, `"x"`, `not json`, `{"v":1,"guardrails":{}}`, `{"guardrails":{"pii":{"mode":"off"}}}`} {
		if ParseSecurityPolicy([]byte(raw)) != nil {
			t.Errorf("%q should give no policy", raw)
		}
	}
	p := ParseSecurityPolicy([]byte(`{"v":1,"guardrails":{
		"pii":{"mode":"mask","fail":"closed","stage":"in","threshold":0.6},
		"injection":{"mode":"block","fail":"open","stage":"in"},
		"harm":{"mode":"flag","fail":"open","stage":"both"},
		"tool_abuse":{"mode":"off"}},"streaming":{"hold_back":true}}`))
	if p == nil || len(p.Guardrails) != 3 || !p.HoldBack || !p.Active() || !p.AnyInline() {
		t.Fatalf("got %+v", p)
	}
	pii, ok := p.Guardrail("pii")
	if !ok || pii.Mode != ModeMask || pii.Fail != "closed" || pii.Threshold == nil || *pii.Threshold != 0.6 || !pii.Inline() || !pii.AppliesIn() || pii.AppliesOut() {
		t.Fatalf("pii: %+v", pii)
	}
	if h, _ := p.Guardrail("harm"); h.Inline() || !h.AppliesIn() || !h.AppliesOut() || h.Threshold != nil {
		t.Fatalf("a flag guardrail runs in the background and applies on both sides: %+v", h)
	}
	if _, ok := p.Guardrail("tool_abuse"); ok {
		t.Fatal("a guardrail that is off is absent")
	}
	if _, ok := p.Guardrail("nope"); ok {
		t.Fatal("unknown guardrail")
	}
}

func TestParseSecurityPolicyIsSafeAboutOddValues(t *testing.T) {
	p := ParseSecurityPolicy([]byte(`{"guardrails":{"pii":{"mode":"shout"},"harm":{"mode":"block","fail":"maybe","stage":"sideways"}}}`))
	if g, _ := p.Guardrail("pii"); g.Mode != ModeFlag {
		t.Fatalf("an unknown mode must not switch protection off: %+v", g)
	}
	if g, _ := p.Guardrail("harm"); g.Fail != "open" || g.Stage != StageBoth {
		t.Fatalf("missing or odd fail and stage take the defaults (open, both): %+v", g)
	}
}

func TestNilPolicyIsSafe(t *testing.T) {
	var p *SecurityPolicy
	if p.Active() || p.AnyInline() {
		t.Fatal("a nil policy has nothing on")
	}
	if _, ok := p.Guardrail("pii"); ok {
		t.Fatal("a nil policy has no guardrail")
	}
	if (&SecurityPolicy{Guardrails: map[string]GuardrailPolicy{"harm": {Mode: ModeFlag}}}).AnyInline() {
		t.Fatal("flag-only is background work: nothing inline")
	}
}

func TestSupabaseSourceReadsTheEffectivePolicyInTheSameQuery(t *testing.T) {
	var gotSelect string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotSelect = r.URL.Query().Get("select")
		w.Write([]byte(`[{"id":"k1","org_id":"o1","project_id":"p1","name":"main","environment":"live","prefix":"gw_live_ab12",
		"projects":{"effective_security_policy":{"v":1,"guardrails":{"injection":{"mode":"block","fail":"closed","stage":"in"}}}},"orgs":{}}]`))
	}))
	defer srv.Close()
	info, err := NewSupabaseSource(srv.URL, "k").Fetch(context.Background(), h)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(gotSelect, "project_training_settings(collect),effective_security_policy)") {
		t.Fatalf("the key query must carry the policy column (one query, no extra call): %s", gotSelect)
	}
	if g, ok := info.Security.Guardrail("injection"); !ok || g.Mode != ModeBlock || g.Fail != "closed" {
		t.Fatalf("got %+v", info.Security)
	}
}

func TestNoPolicyMeansNilPolicy(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`[{"id":"k1","org_id":"o1","project_id":"p1","name":"main","environment":"live","prefix":"gw_live_ab12","projects":{"effective_security_policy":null},"orgs":{}}]`))
	}))
	defer srv.Close()
	info, err := NewSupabaseSource(srv.URL, "k").Fetch(context.Background(), h)
	if err != nil || info.Security != nil {
		t.Fatalf("%v %+v", err, info.Security)
	}
}

// The gateway may be deployed before the migration: then PostgREST answers 400 for the unknown column. Keys must still work.
func TestLookupStillWorksBeforeTheMigrationIsApplied(t *testing.T) {
	var selects []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sel := r.URL.Query().Get("select")
		selects = append(selects, sel)
		if strings.Contains(sel, "effective_security_policy") {
			w.WriteHeader(400)
			w.Write([]byte(`{"code":"PGRST200","message":"Could not find a relationship ... column projects.effective_security_policy does not exist"}`))
			return
		}
		w.Write([]byte(`[{"id":"k1","org_id":"o1","project_id":"p1","name":"main","environment":"live","prefix":"gw_live_ab12","projects":{},"orgs":{}}]`))
	}))
	defer srv.Close()
	src := NewSupabaseSource(srv.URL, "k")
	for i := 0; i < 2; i++ {
		info, err := src.Fetch(context.Background(), h)
		if err != nil || info.ID != "k1" || info.Security != nil {
			t.Fatalf("lookup %d: %v %+v", i, err, info)
		}
	}
	if len(selects) != 4 || strings.Contains(selects[1], "effective_security_policy") {
		t.Fatalf("each cold lookup tries the column, then retries without it: %v", selects)
	}
}

func TestOtherBadRequestsAreStillErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(400)
		w.Write([]byte(`{"message":"something else"}`))
	}))
	defer srv.Close()
	if _, err := NewSupabaseSource(srv.URL, "k").Fetch(context.Background(), h); err == nil {
		t.Fatal("a 400 that is not about the policy column is a real error")
	}
}

// The key cache keeps KeyInfo as JSON in Redis: the policy must survive a hit (a field tagged "-" would be lost).
func TestPolicySurvivesTheRedisCache(t *testing.T) {
	c, src, _, _ := setup(t)
	thr := 0.7
	src.set(&KeyInfo{ID: "k1", OrgID: "o1", ProjectID: "p1", Prefix: "gw_live_ab12", Security: &SecurityPolicy{HoldBack: true,
		Guardrails: map[string]GuardrailPolicy{"pii": {Mode: ModeMask, Threshold: &thr, Fail: "closed", Stage: StageIn}}}}, nil)
	if _, err := c.Lookup(context.Background(), h); err != nil { // miss: fetched from the source, stored in Redis
		t.Fatal(err)
	}
	got, err := c.Lookup(context.Background(), h) // hit: decoded from Redis
	if err != nil {
		t.Fatal(err)
	}
	if src.calls.Load() != 1 {
		t.Fatalf("the second lookup must be a cache hit, source calls: %d", src.calls.Load())
	}
	g, ok := got.Security.Guardrail("pii")
	if !ok || g.Mode != ModeMask || g.Fail != "closed" || g.Stage != StageIn || g.Threshold == nil || *g.Threshold != 0.7 || !got.Security.HoldBack {
		t.Fatalf("the policy was lost or changed on a cache hit: %+v", got.Security)
	}
	// and a key with no policy stays a key with no policy
	src.set(&KeyInfo{ID: "k2", OrgID: "o1", ProjectID: "p1", Prefix: "gw_live_ab12"}, nil)
	h2 := strings.Repeat("0", 63) + "2"
	c.Lookup(context.Background(), h2)
	got2, _ := c.Lookup(context.Background(), h2)
	if got2.Security != nil {
		t.Fatalf("%+v", got2.Security)
	}
	b, _ := json.Marshal(got2)
	if strings.Contains(string(b), "security") {
		t.Fatalf("no policy adds nothing to the cached JSON: %s", b)
	}
}

func TestParseSecurityPolicyWithAnOutputSchema(t *testing.T) {
	p := ParseSecurityPolicy([]byte(`{"v":1,"guardrails":{},"schema":{"type":"object","required":["a"]}}`))
	if p == nil || !p.Active() || string(p.Schema) != `{"type":"object","required":["a"]}` {
		t.Fatalf("a schema alone is a policy: %+v", p)
	}
	b, _ := json.Marshal(p)
	var back SecurityPolicy
	if json.Unmarshal(b, &back) != nil || string(back.Schema) != `{"type":"object","required":["a"]}` {
		t.Fatalf("the key cache keeps it through JSON: %s", b)
	}
	for _, none := range []string{`{"v":1,"guardrails":{},"schema":null}`, `{"v":1,"guardrails":{},"schema":[]}`, `{"v":1,"guardrails":{},"schema":"x"}`} {
		if ParseSecurityPolicy([]byte(none)) != nil {
			t.Errorf("%s is no policy", none)
		}
	}
}

func TestParseSecurityPolicyWithARoutingPolicy(t *testing.T) {
	p := ParseSecurityPolicy([]byte(`{"v":1,"guardrails":{},"routing":{"no_training":true,"regions":["EU"," us "]}}`))
	if p == nil || !p.Active() || p.Routing == nil || !p.Routing.NoTraining || !p.Routing.RestrictRegions || len(p.Routing.Regions) != 2 || p.Routing.Regions[1] != "us" {
		t.Fatalf("routing alone is a policy; regions are lower-cased and trimmed: %+v", p)
	}
	b, _ := json.Marshal(p)
	var back SecurityPolicy
	if json.Unmarshal(b, &back) != nil || back.Routing == nil || !back.Routing.NoTraining || len(back.Routing.Regions) != 2 {
		t.Fatalf("the key cache keeps it through JSON: %s", b)
	}
	empty := ParseSecurityPolicy([]byte(`{"v":1,"guardrails":{},"routing":{"regions":[]}}`))
	b, _ = json.Marshal(empty)
	var again SecurityPolicy
	_ = json.Unmarshal(b, &again)
	if empty == nil || !empty.Routing.RestrictRegions || again.Routing == nil || !again.Routing.RestrictRegions || len(again.Routing.Regions) != 0 {
		t.Fatalf("an EMPTY list means no region is allowed, and survives the cache: %s", b)
	}
	if again.RouteForbidden("azure-openai", "eu", false) == "" {
		t.Fatal("nothing is allowed")
	}
	for _, none := range []string{`{"v":1,"guardrails":{},"routing":{}}`, `{"v":1,"guardrails":{},"routing":{"no_training":false}}`, `{"v":1,"guardrails":{},"routing":null}`} {
		if ParseSecurityPolicy([]byte(none)) != nil {
			t.Errorf("%s is no policy", none)
		}
	}
	var nilp *SecurityPolicy
	if nilp.RouteForbidden("x", "eu", true) != "" || (&SecurityPolicy{}).RouteForbidden("x", "eu", true) != "" {
		t.Fatal("no policy forbids nothing")
	}
}

func TestParseSecurityPolicyWithTheSecondOpinionFlag(t *testing.T) {
	p := ParseSecurityPolicy([]byte(`{"v":1,"guardrails":{"injection":{"mode":"flag"}},"judge":true}`))
	if p == nil || !p.Judge {
		t.Fatalf("%+v", p)
	}
	b, _ := json.Marshal(p)
	var back SecurityPolicy
	if json.Unmarshal(b, &back) != nil || !back.Judge {
		t.Fatalf("the key cache keeps it through JSON: %s", b)
	}
	if q := ParseSecurityPolicy([]byte(`{"v":1,"guardrails":{"injection":{"mode":"flag"}}}`)); q == nil || q.Judge {
		t.Fatal("off unless the policy says so")
	}
	if ParseSecurityPolicy([]byte(`{"v":1,"guardrails":{},"judge":true}`)) != nil {
		t.Fatal("the flag alone is no policy")
	}
}
