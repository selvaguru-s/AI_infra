package selection

import (
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

// catalog: canonical names + one alias; the org/key allowlist excludes claude-opus-5-5; vision-less models can't take images
var catalog = map[string]string{
	"gpt-5": "gpt-5", "gpt-5-mini": "gpt-5-mini", "gpt-4o": "gpt-4o", "claude-haiku-5-5": "claude-haiku-5-5",
	"claude-sonnet-5-5": "claude-sonnet-5-5", "claude-opus-5-5": "claude-opus-5-5", "deepseek-chat": "deepseek-chat",
	"claude-sonnet-5.5": "claude-sonnet-5-5", // alias
}

func env(notAllowed ...string) Env {
	deny := map[string]bool{}
	for _, n := range notAllowed {
		deny[n] = true
	}
	return Env{
		Lookup:  func(n string) (string, bool) { c, ok := catalog[n]; return c, ok },
		Allowed: func(n, c string) bool { return !deny[n] && !deny[c] },
	}
}

var (
	supportBot   = keystore.Profile{ID: "a-support", Name: "support-bot", Mode: "specific", FixedModel: "claude-haiku-5-5", Locked: true, Fallbacks: []string{"gpt-5-mini", "claude-opus-5-5", "nope"}}
	codeReviewer = keystore.Profile{ID: "a-review", Name: "code-reviewer", Mode: "auto", Goal: "quality"}
	writer       = keystore.Profile{ID: "a-writer", Name: "writer", Mode: "specific", FixedModel: "gpt-5"} // not locked
)

func sel(mut func(*keystore.Selection)) keystore.Selection {
	s := keystore.Selection{Profiles: []keystore.Profile{supportBot, codeReviewer, writer}}
	if mut != nil {
		mut(&s)
	}
	return s
}

var cfg = Config{KeyID: "k1", ProjectID: "p1"}

func TestSpecWorkedExamples(t *testing.T) {
	// 1. model "gpt-4o", key of agent support-bot (Specific claude-haiku-5-5, locked) -> claude-haiku-5-5: agent is locked
	d, err := Resolve("gpt-4o", "", sel(func(s *keystore.Selection) { s.ProfileID = "a-support" }), cfg, env())
	if err != nil || d.Model != "claude-haiku-5-5" || d.Mode != ModeSpecific || d.Agent != "support-bot" || d.Reason != "agent support-bot is locked" {
		t.Fatalf("example 1: %+v %v", d, err)
	}

	// 2. model "gpt-4o" with project rule gpt-4o -> auto (goal cost): auto mode, goal cost (the model is picked in 3.13)
	rule := keystore.Rule{ID: "r-proj-0001", Scope: "project", ScopeID: "p1", Pattern: "gpt-4o", Action: "auto", Goal: "cost", Enabled: true}
	s2 := sel(func(s *keystore.Selection) { s.Rules = []keystore.Rule{rule} })
	d, err = Resolve("gpt-4o", "", s2, Config{KeyID: "k1", ProjectID: "p1", AutoAvailable: true}, env())
	if err != nil || d.Mode != ModeAuto || d.Goal != "cost" || d.RuleID != "r-proj-0001" {
		t.Fatalf("example 2: %+v %v", d, err)
	}
	if _, err := Resolve("gpt-4o", "", s2, cfg, env()); err == nil || err.Code != "auto_not_available" || err.Status != 400 {
		t.Fatalf("until the auto router exists, auto is a clear 400: %v", err)
	}

	// 3. model "default", project default gpt-5-mini -> gpt-5-mini: project default
	d, err = Resolve("default", "", sel(func(s *keystore.Selection) { s.ProjectDefault = "gpt-5-mini"; s.OrgDefault = "gpt-5" }), cfg, env())
	if err != nil || d.Model != "gpt-5-mini" || d.Mode != ModeDefault || d.Reason != "project default" {
		t.Fatalf("example 3: %+v %v", d, err)
	}

	// 4. model "auto" -> auto mode (balanced); vision filtering happens in the router (3.13)
	d, err = Resolve("auto", "", sel(nil), Config{AutoAvailable: true}, env())
	if err != nil || d.Mode != ModeAuto || d.Goal != "balanced" {
		t.Fatalf("example 4: %+v %v", d, err)
	}

	// 5. model "@code-reviewer" (Auto, goal quality) -> auto with goal quality
	d, err = Resolve("@code-reviewer", "", sel(nil), Config{AutoAvailable: true}, env())
	if err != nil || d.Mode != ModeAuto || d.Goal != "quality" || d.Agent != "code-reviewer" {
		t.Fatalf("example 5: %+v %v", d, err)
	}

	// 6. model "claude-opus-5-5", org allowlist excludes it -> 403 model not allowed (never swapped)
	_, err = Resolve("claude-opus-5-5", "", sel(nil), cfg, env("claude-opus-5-5"))
	if err == nil || err.Status != 403 || err.Code != "model_not_allowed" {
		t.Fatalf("example 6: %v", err)
	}
}

func TestRulesScopeOrderPriorityAndWildcards(t *testing.T) {
	rules := []keystore.Rule{ // already priority-sorted, as keystore delivers them
		{ID: "org-claude", Scope: "org", Pattern: "claude-*", Action: "model", Target: "claude-sonnet-5-5", Enabled: true, Priority: 1},
		{ID: "proj-claude", Scope: "project", ScopeID: "p1", Pattern: "claude-h*", Action: "model", Target: "gpt-5-mini", Enabled: true, Priority: 5},
		{ID: "proj-any", Scope: "project", ScopeID: "p1", Pattern: "*", Action: "default", Enabled: true, Priority: 50},
		{ID: "other-proj", Scope: "project", ScopeID: "p2", Pattern: "*", Action: "model", Target: "gpt-5", Enabled: true, Priority: 0},
		{ID: "key-5", Scope: "key", ScopeID: "k1", Pattern: "gpt-5", Action: "model", Target: "deepseek-chat", Enabled: true, Priority: 100},
		{ID: "agent-w", Scope: "agent", ScopeID: "a-writer", Pattern: "gpt-*", Action: "model", Target: "claude-haiku-5-5", Enabled: true, Priority: 100},
		{ID: "off", Scope: "key", ScopeID: "k1", Pattern: "*", Action: "default", Enabled: false, Priority: 0},
	}
	s := sel(func(s *keystore.Selection) { s.Rules = rules; s.ProjectDefault = "gpt-5-mini" })
	for _, c := range []struct{ req, hdr, model, rule string }{
		{"gpt-5", "", "deepseek-chat", "key-5"},                 // key scope beats everything
		{"gpt-5-mini", "writer", "claude-haiku-5-5", "agent-w"}, // agent beats project
		{"claude-haiku-5-5", "", "gpt-5-mini", "proj-claude"},   // project beats org, despite the org rule's lower priority number
		{"claude-sonnet-5-5", "", "gpt-5-mini", "proj-any"},     // project "*" -> default -> project default
		{"GPT-5", "", "deepseek-chat", "key-5"},                 // patterns match case-insensitively
	} {
		d, err := Resolve(c.req, c.hdr, s, cfg, env())
		if err != nil || d.Model != c.model || d.RuleID != c.rule {
			t.Errorf("%s (agent %q): got %s via %s (%v), want %s via %s", c.req, c.hdr, d.Model, d.RuleID, err, c.model, c.rule)
		}
	}
	// org rule when no project rules exist
	d, err := Resolve("claude-haiku-5-5", "", sel(func(s *keystore.Selection) { s.Rules = rules[:1] }), cfg, env())
	if err != nil || d.Model != "claude-sonnet-5-5" || d.RuleID != "org-claude" {
		t.Fatalf("org wildcard: %+v %v", d, err)
	}
	// a rule's target that is not allowed is a clear 403 naming the rule
	_, e := Resolve("claude-haiku-5-5", "", sel(func(s *keystore.Selection) { s.Rules = rules[:1] }), cfg, env("claude-sonnet-5-5"))
	if e == nil || e.Status != 403 || !strings.Contains(e.Message, "rule org-clau") {
		t.Fatalf("rule target not allowed: %v", e)
	}
}

func TestLockBeatsRulesAndUnlockedAgentsOnlyGiveTheDefault(t *testing.T) {
	r := []keystore.Rule{{ID: "org-any", Scope: "org", Pattern: "*", Action: "model", Target: "gpt-5", Enabled: true}}
	d, err := Resolve("gpt-4o", "", sel(func(s *keystore.Selection) { s.ProfileID = "a-support"; s.Rules = r }), cfg, env())
	if err != nil || d.Model != "claude-haiku-5-5" || d.RuleID != "" {
		t.Fatalf("lock wins over a matching rule: %+v %v", d, err)
	}
	// unlocked agent: the code's explicit model wins...
	d, err = Resolve("deepseek-chat", "writer", sel(nil), cfg, env())
	if err != nil || d.Model != "deepseek-chat" || d.Agent != "writer" {
		t.Fatalf("unlocked agent, explicit model: %+v %v", d, err)
	}
	// ...and "default" means the agent's model first
	d, err = Resolve("default", "writer", sel(func(s *keystore.Selection) { s.ProjectDefault = "gpt-5-mini" }), cfg, env())
	if err != nil || d.Model != "gpt-5" || d.Reason != "agent writer" {
		t.Fatalf("unlocked agent, default: %+v %v", d, err)
	}
}

func TestAgentIdentification(t *testing.T) {
	s := sel(func(s *keystore.Selection) { s.ProfileID = "a-writer" })
	d, _ := Resolve("default", "support-bot", s, cfg, env())
	if d.Agent != "writer" || !strings.Contains(d.Steps[1].Result, "ignored") {
		t.Fatalf("the key's agent beats the header: %+v", d)
	}
	if _, e := Resolve("gpt-5", "nobody", sel(nil), cfg, env()); e == nil || e.Code != "agent_not_found" {
		t.Fatal("unknown X-Agent is an error, not ignored")
	}
	if _, e := Resolve("@nobody", "", sel(nil), cfg, env()); e == nil || e.Code != "agent_not_found" {
		t.Fatal("unknown @name is an error")
	}
	if _, e := Resolve("@support-bot", "", s, cfg, env()); e == nil || e.Code != "agent_conflict" {
		t.Fatal("@name naming a different agent than the key's: conflict")
	}
	d, err := Resolve("@writer", "", s, cfg, env())
	if err != nil || d.Model != "gpt-5" {
		t.Fatalf("@name of the key's own agent is fine: %+v %v", d, err)
	}
	d, err = Resolve("@support-bot", "", sel(func(s *keystore.Selection) {
		s.Rules = []keystore.Rule{{ID: "any", Scope: "org", Pattern: "*", Action: "model", Target: "gpt-5", Enabled: true}}
	}), cfg, env())
	if err != nil || d.Model != "claude-haiku-5-5" || d.RuleID != "" {
		t.Fatalf("@name skips rules: %+v %v", d, err)
	}
}

func TestUnknownModelsAndTheDefaultChain(t *testing.T) {
	if _, e := Resolve("gpt-9000", "", sel(nil), cfg, env()); e == nil || e.Status != 404 || e.Code != "model_not_found" {
		t.Fatal("unknown model: 404")
	}
	d, err := Resolve("gpt-9000", "", sel(func(s *keystore.Selection) { s.UnknownToDefault = true; s.OrgDefault = "gpt-5" }), cfg, env())
	if err != nil || d.Model != "gpt-5" || d.Mode != ModeDefault || !strings.Contains(d.Reason, "organization default") {
		t.Fatalf("unknown -> default when the project allows it: %+v %v", d, err)
	}
	// the chain skips what is missing, not allowed or cannot serve the request
	e := env("gpt-5-mini")
	e.Fits = func(c string) bool { return c != "deepseek-chat" }
	d, err = Resolve("default", "", sel(func(s *keystore.Selection) {
		s.ProjectDefault = "gpt-5-mini" // not allowed
		s.OrgDefault = "deepseek-chat"  // cannot serve (e.g. no vision)
	}), Config{PlatformDefault: "claude-haiku-5-5"}, e)
	if err != nil || d.Model != "claude-haiku-5-5" || d.Reason != "platform default" || len(d.Steps) < 4 {
		t.Fatalf("default chain: %+v %v", d, err)
	}
	if _, err := Resolve("default", "", sel(nil), cfg, env()); err == nil || err.Code != "no_default_model" {
		t.Fatal("no usable default: clear 400")
	}
	// an explicit model that is not allowed never falls through, even with unknown_to_default on
	if _, err := Resolve("claude-opus-5-5", "", sel(func(s *keystore.Selection) { s.UnknownToDefault = true; s.OrgDefault = "gpt-5" }), cfg, env("claude-opus-5-5")); err == nil || err.Status != 403 {
		t.Fatal("not allowed stays 403")
	}
}

func TestAliasesAndFallbacks(t *testing.T) {
	d, err := Resolve("claude-sonnet-5.5", "", sel(nil), cfg, env())
	if err != nil || d.Model != "claude-sonnet-5-5" || d.Requested != "claude-sonnet-5.5" {
		t.Fatalf("aliases resolve to the canonical name: %+v %v", d, err)
	}
	d, _ = Resolve("x", "", sel(func(s *keystore.Selection) { s.ProfileID = "a-support" }), cfg, env("claude-opus-5-5"))
	if strings.Join(d.Fallbacks, ",") != "gpt-5-mini" {
		t.Fatalf("fallbacks keep only usable models (not allowed / unknown dropped): %v", d.Fallbacks)
	}
}

func TestGlob(t *testing.T) {
	for _, c := range []struct {
		p, n string
		ok   bool
	}{
		{"*", "anything", true}, {"gpt-4o", "gpt-4o", true}, {"gpt-4o", "gpt-4o-mini", false}, {"gpt-*", "gpt-4o", true},
		{"*-mini", "gpt-5-mini", true}, {"*-mini", "gpt-5", false}, {"claude-*-5-5", "claude-haiku-5-5", true},
		{"claude-*-5-5", "claude-haiku-4-5", false}, {"acme/*", "acme/secret-ft", true}, {"a*b*c", "abc", true}, {"a*b*c", "acb", false},
		{"**", "x", true}, {"a*a", "a", false},
	} {
		if Glob(c.p, c.n) != c.ok {
			t.Errorf("Glob(%q, %q) != %v", c.p, c.n, c.ok)
		}
	}
}

func BenchmarkResolve(b *testing.B) {
	var rules []keystore.Rule
	for i := 0; i < 50; i++ {
		rules = append(rules, keystore.Rule{ID: "r", Scope: "org", Pattern: "nomatch-*", Action: "default", Enabled: true})
	}
	rules = append(rules, keystore.Rule{ID: "hit", Scope: "org", Pattern: "gpt-*", Action: "model", Target: "gpt-5-mini", Enabled: true})
	s := sel(func(s *keystore.Selection) { s.Rules = rules; s.ProfileID = "a-writer" })
	e := env()
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		if _, err := Resolve("gpt-4o", "", s, cfg, e); err != nil {
			b.Fatal(err)
		}
	}
}

// module 3.13b: how the goal of an auto request is chosen (header, rule, agent) and what the explanation says
func TestAutoGoalPrecedence(t *testing.T) {
	rule := keystore.Rule{ID: "r-auto-1234", Scope: "org", Pattern: "gpt-4o", Action: "auto", Goal: "cost", Enabled: true}
	reviewer := codeReviewer
	reviewer.Limits = []byte(`{"max_output_price": 15}`)
	lockedFast := keystore.Profile{ID: "a-fast", Name: "fast-bot", Mode: "auto", Goal: "speed", Locked: true}
	for _, tc := range []struct {
		name      string
		requested string
		header    string
		agentHdr  string
		mut       func(*keystore.Selection)
		wantGoal  string
		wantStep  string // a fragment of an explanation step
	}{
		{"plain auto is balanced", "auto", "", "", nil, "balanced", ""},
		{"the header sets the goal", "auto", "speed", "", nil, "speed", "x-gateway-goal header"},
		{"the header beats a rule's goal", "gpt-4o", "quality", "", func(s *keystore.Selection) { s.Rules = []keystore.Rule{rule} }, "quality", "x-gateway-goal header"},
		{"a rule's goal without a header", "gpt-4o", "", "", func(s *keystore.Selection) { s.Rules = []keystore.Rule{rule} }, "cost", ""},
		{"an unlocked auto agent supplies its goal to an auto request", "auto", "", "code-reviewer", nil, "quality", ""},
		{"a locked agent's goal wins over the header", "auto", "cost", "", func(s *keystore.Selection) { s.Profiles = []keystore.Profile{lockedFast}; s.ProfileID = "a-fast" }, "speed", "ignored: agent fast-bot decides the goal"},
		{"an agent asked for by name keeps its goal", "@code-reviewer", "cost", "", nil, "quality", "ignored: agent code-reviewer decides the goal"},
		{"an invalid header is ignored and said so", "auto", "fastest", "", nil, "balanced", "ignored: use cost, balanced, quality or speed"},
		{"the header is case sensitive here: the gateway lower-cases it before asking", "auto", "SPEED", "", nil, "balanced", "ignored"},
	} {
		s := sel(tc.mut)
		d, err := Resolve(tc.requested, tc.agentHdr, s, Config{AutoAvailable: true, GoalHeader: tc.header}, env())
		if err != nil || d.Mode != ModeAuto || d.Goal != tc.wantGoal || d.Model != "" {
			t.Errorf("%s: %+v %v", tc.name, d, err)
			continue
		}
		steps := ""
		for _, st := range d.Steps {
			steps += st.Step + ": " + st.Result + "\n"
		}
		if tc.wantStep != "" && !strings.Contains(steps, tc.wantStep) {
			t.Errorf("%s: steps do not say %q:\n%s", tc.name, tc.wantStep, steps)
		}
		if !strings.Contains(steps, "auto: the model is chosen for each request") {
			t.Errorf("%s: the explanation should say the model is chosen per request:\n%s", tc.name, steps)
		}
	}
	// the agent's limits travel with the decision; a request without an agent has none
	s := sel(func(s *keystore.Selection) { s.Profiles = []keystore.Profile{reviewer} })
	d, _ := Resolve("@code-reviewer", "", s, Config{AutoAvailable: true}, env())
	if string(d.Limits) != `{"max_output_price": 15}` {
		t.Fatalf("limits: %s", d.Limits)
	}
	if d, _ := Resolve("auto", "", sel(nil), Config{AutoAvailable: true}, env()); len(d.Limits) != 0 {
		t.Fatalf("no agent, no limits: %s", d.Limits)
	}
	// not configured on this gateway: a clear error, and the goal is still explained
	if d, err := Resolve("auto", "", sel(nil), Config{GoalHeader: "cost"}, env()); err == nil || err.Code != "auto_not_available" || d.Goal != "cost" {
		t.Fatalf("%+v %v", d, err)
	}
	if !ValidGoal("cost") || !ValidGoal("balanced") || !ValidGoal("quality") || !ValidGoal("speed") || ValidGoal("") || ValidGoal("Cost") {
		t.Fatal("ValidGoal")
	}
}

// module 3.14a: the agent's cascade setting travels with the decision, whatever mode the request resolves to
func TestDecisionCarriesTheAgentsCascade(t *testing.T) {
	cas := keystore.Profile{ID: "a-cas", Name: "cas", Mode: "specific", FixedModel: "gpt-5", Cascade: []byte(`{"model":"gpt-5-mini"}`)}
	s := keystore.Selection{Profiles: []keystore.Profile{cas, writer}}
	for _, requested := range []string{"gpt-5", "default", "auto"} {
		d, err := Resolve(requested, "cas", s, Config{AutoAvailable: true}, env())
		if err != nil || string(d.Cascade) != `{"model":"gpt-5-mini"}` {
			t.Errorf("%s: cascade %q err %v", requested, d.Cascade, err)
		}
	}
	d, _ := Resolve("gpt-5", "writer", s, Config{}, env())
	if len(d.Cascade) != 0 {
		t.Errorf("an agent without a cascade carries none: %q", d.Cascade)
	}
	d, _ = Resolve("gpt-5", "", s, Config{}, env())
	if len(d.Cascade) != 0 {
		t.Errorf("no agent, no cascade: %q", d.Cascade)
	}
}

// module 3.14b: a rule with a split applies only to requests whose roll is below the split; the explanation names the skipped split
func TestSplitRuleThresholdAndFallThrough(t *testing.T) {
	canary := keystore.Rule{ID: "c0ffee00-1", Scope: "org", Pattern: "gpt-5", Action: "model", Target: "gpt-5-mini", Enabled: true, SplitPct: 10, Priority: 1}
	plain := keystore.Rule{ID: "d00d0000-2", Scope: "org", Pattern: "gpt-*", Action: "model", Target: "gpt-4o", Enabled: true, Priority: 2}
	s := keystore.Selection{Rules: []keystore.Rule{canary, plain}}
	for roll, want := range map[int]string{0: "gpt-5-mini", 9: "gpt-5-mini", 10: "gpt-4o", 55: "gpt-4o", 99: "gpt-4o"} {
		d, err := Resolve("gpt-5", "", s, Config{Roll: roll}, env())
		if err != nil || d.Model != want {
			t.Errorf("roll %d: %s %v, want %s", roll, d.Model, err, want)
		}
		if (roll < 10) != (d.SplitPct == 10) {
			t.Errorf("roll %d: SplitPct %d", roll, d.SplitPct)
		}
		skipped := false
		for _, st := range d.Steps {
			skipped = skipped || strings.Contains(st.Result, "not in it")
		}
		if skipped != (roll >= 10) {
			t.Errorf("roll %d: the skipped split is explained: %v", roll, d.Steps)
		}
	}
	// a split of 100 (or an old rule without the field) is a normal rule at any roll
	for _, pct := range []int{0, 100} {
		r := canary
		r.SplitPct = pct
		d, _ := Resolve("gpt-5", "", keystore.Selection{Rules: []keystore.Rule{r}}, Config{Roll: 99}, env())
		if d.Model != "gpt-5-mini" || d.SplitPct != 0 {
			t.Errorf("split %d: %+v", pct, d)
		}
	}
	// a split alone, skipped: the requested model stands
	d, _ := Resolve("gpt-5", "", keystore.Selection{Rules: []keystore.Rule{canary}}, Config{Roll: 50}, env())
	if d.Model != "gpt-5" || d.RuleID != "" {
		t.Errorf("%+v", d)
	}
}
