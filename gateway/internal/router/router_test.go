package router

import (
	"encoding/json"
	"errors"
	"math"
	"math/rand"
	"strings"
	"testing"
)

func cand(model string, q, in, out, p95 float64) Candidate {
	return Candidate{Model: model, InputPrice: in, OutputPrice: out, Quality: q, QualityKnown: true, P95Ms: p95, Allowed: true, Routable: true, Healthy: true, Vision: true, Tools: true}
}

func near(a, b float64) bool { return math.Abs(a-b) < 5e-5 }

func scoreOf(t *testing.T, r Result, model string) float64 {
	t.Helper()
	for _, s := range r.Ranked {
		if s.Model == model {
			return s.Score
		}
	}
	t.Fatalf("%s was not scored: %+v", model, r.Dropped)
	return 0
}

func dropReason(r Result, model string) string {
	for _, d := range r.Dropped {
		if d.Model == model {
			return d.Reason
		}
	}
	return ""
}

// Every expected number below was computed independently (python), from the spec formula with all three terms scaled 0..1.
// Request: 1000 prompt tokens, 500 answer tokens. Prices are USD per 1M tokens.
func tableA() []Candidate {
	return []Candidate{cand("big", 0.97, 5, 15, 4000), cand("mid", 0.92, 1, 4, 1500), cand("small", 0.88, 0.2, 0.8, 2500), cand("fast", 0.90, 2, 6, 300)}
}

func TestGoalsPickDifferentModelsWithTheSpecWeights(t *testing.T) {
	want := map[string]struct {
		winner string
		scores map[string]float64
	}{
		GoalCost:     {"mid", map[string]float64{"big": -0.2, "mid": 0.0445, "small": -0.0595, "fast": -0.096}},
		GoalBalanced: {"big", map[string]float64{"big": 0.2, "mid": 0.1737, "small": -0.0595, "fast": 0.0224}},
		GoalQuality:  {"big", map[string]float64{"big": 0.7, "mid": 0.3414, "small": -0.0297, "fast": 0.1519}},
		GoalSpeed:    {"fast", map[string]float64{"big": 0.0, "mid": 0.0723, "small": -0.2378, "fast": 0.0741}},
	}
	for goal, w := range want {
		r, err := Choose(Request{Goal: goal, PromptTokens: 1000, ExpectedOutputTokens: 500}, tableA())
		if err != nil || r.Chosen != w.winner {
			t.Fatalf("%s: chose %q (%v), want %s: %+v", goal, r.Chosen, err, w.winner, r.Ranked)
		}
		for m, s := range w.scores {
			if !near(scoreOf(t, r, m), s) {
				t.Errorf("%s %s: score %.4f want %.4f", goal, m, scoreOf(t, r, m), s)
			}
		}
		if r.Goal != goal || len(r.Dropped) != 0 || !near(r.Floor, 0.873) {
			t.Errorf("%s: %+v", goal, r)
		}
		if r.Ranked[0].Model != r.Chosen {
			t.Errorf("ranked first is the chosen one")
		}
	}
}

func TestWeightsTableAndDefault(t *testing.T) {
	for goal, w := range map[string]Weights{GoalCost: {0.40, 0.50, 0.10}, GoalBalanced: {0.60, 0.30, 0.10}, GoalQuality: {0.85, 0.10, 0.05}, GoalSpeed: {0.50, 0.10, 0.40}} {
		got, name := WeightsFor(goal)
		if got != w || name != goal || math.Abs(got.Q+got.C+got.L-1) > 1e-12 {
			t.Errorf("%s: %+v", goal, got)
		}
	}
	if w, name := WeightsFor(""); name != GoalBalanced || w != (Weights{0.60, 0.30, 0.10}) {
		t.Errorf("an empty goal is balanced: %s %+v", name, w)
	}
	if _, name := WeightsFor("nonsense"); name != GoalBalanced {
		t.Error("an unknown goal is balanced")
	}
}

// Spec example: @code-reviewer = auto, goal quality, max $15 per 1M output tokens -> the highest-quality coding model under the cap.
func TestCodeReviewerPriceCap(t *testing.T) {
	cands := []Candidate{cand("opus", 0.97, 15, 75, 3000), cand("sonnet", 0.93, 3, 15, 2200), cand("mini", 0.89, 1, 4, 1200), cand("nano", 0.84, 0.2, 0.8, 700)}
	req := Request{Goal: GoalQuality, PromptTokens: 1000, ExpectedOutputTokens: 600, Limits: Limits{MaxOutputPrice: 15}}
	r, err := Choose(req, cands)
	if err != nil || r.Chosen != "sonnet" {
		t.Fatalf("chose %q: %+v", r.Chosen, r)
	}
	if !strings.Contains(dropReason(r, "opus"), "above the cap of $15") {
		t.Fatalf("opus is over the cap: %q", dropReason(r, "opus"))
	}
	if !near(r.Floor, 0.837) { // 90% of the best model that is UNDER the cap (sonnet 0.93), not of opus
		t.Fatalf("floor %.4f", r.Floor)
	}
	for m, s := range map[string]float64{"sonnet": 0.7, "mini": 0.4315, "nano": 0.0} {
		if !near(scoreOf(t, r, m), s) {
			t.Errorf("%s: %.4f want %.4f", m, scoreOf(t, r, m), s)
		}
	}
	// the same candidates with the cost goal pick the cheaper model, and without the cap the quality goal picks opus
	req.Goal = GoalCost
	if r, _ := Choose(req, cands); r.Chosen != "mini" || !near(scoreOf(t, r, "mini"), 0.0687) {
		t.Errorf("cost goal under the cap: %q", r.Chosen)
	}
	req.Goal, req.Limits = GoalQuality, Limits{}
	if r, _ := Choose(req, cands); r.Chosen != "opus" {
		t.Errorf("no cap: %q", r.Chosen)
	}
}

func TestQualityFloorIsHigherForHardRequests(t *testing.T) {
	cands := []Candidate{cand("big", 0.96, 5, 15, 4000), cand("mid", 0.92, 1, 4, 1500), cand("small", 0.88, 0.2, 0.8, 2500)}
	easy, _ := Choose(Request{Goal: GoalBalanced, Difficulty: 3, PromptTokens: 1000, ExpectedOutputTokens: 500}, cands)
	if easy.Chosen != "mid" || !near(easy.Floor, 0.864) || len(easy.Ranked) != 3 || !near(scoreOf(t, easy, "mid"), 0.2395) {
		t.Fatalf("easy: %+v", easy)
	}
	hard, _ := Choose(Request{Goal: GoalBalanced, Difficulty: 4, PromptTokens: 1000, ExpectedOutputTokens: 500}, cands)
	if hard.Chosen != "big" || !near(hard.Floor, 0.912) || len(hard.Ranked) != 2 || !near(scoreOf(t, hard, "big"), 0.2) || !near(scoreOf(t, hard, "mid"), 0) {
		t.Fatalf("hard: %+v", hard)
	}
	if !strings.Contains(dropReason(hard, "small"), "below the floor of 0.91") {
		t.Fatalf("%q", dropReason(hard, "small"))
	}
	if d5, _ := Choose(Request{Goal: GoalBalanced, Difficulty: 5, PromptTokens: 1000, ExpectedOutputTokens: 500}, cands); !near(d5.Floor, 0.912) {
		t.Fatal("difficulty 5 uses the hard floor too")
	}
	if d0, _ := Choose(Request{Goal: GoalBalanced, PromptTokens: 1000, ExpectedOutputTokens: 500}, cands); !near(d0.Floor, 0.864) {
		t.Fatal("unknown difficulty is not hard")
	}
}

func TestFilters(t *testing.T) {
	ok := cand("ok", 0.9, 1, 4, 1000)
	mutate := func(model string, f func(*Candidate)) Candidate { c := cand(model, 0.9, 1, 4, 1000); f(&c); return c }
	cands := []Candidate{
		ok,
		mutate("blocked", func(c *Candidate) { c.Allowed = false }),
		mutate("down", func(c *Candidate) { c.Healthy = false }),
		mutate("noroute", func(c *Candidate) { c.Routable = false }),
		mutate("blind", func(c *Candidate) { c.Vision = false }),
		mutate("notools", func(c *Candidate) { c.Tools = false }),
		mutate("tiny-context", func(c *Candidate) { c.ContextTokens = 1000 }),
		mutate("slow", func(c *Candidate) { c.P95Ms = 9000 }),
		mutate("unscored", func(c *Candidate) { c.QualityKnown = false }),
		mutate("pricey-in", func(c *Candidate) { c.InputPrice = 50 }),
		mutate("unknown-latency", func(c *Candidate) { c.P95Ms = 0 }),
		mutate("unknown-context", func(c *Candidate) { c.ContextTokens = 0 }),
	}
	req := Request{Goal: GoalBalanced, PromptTokens: 900, ExpectedOutputTokens: 200, NeedsVision: true, NeedsTools: true,
		Limits: Limits{MaxInputPrice: 10, MaxLatencyMs: 5000, AllowedModels: []string{"ok", "blocked", "down", "noroute", "blind", "notools", "tiny-context", "slow", "unscored", "pricey-in", "unknown-latency", "unknown-context", "nope"}}}
	r, err := Choose(req, cands)
	if err != nil {
		t.Fatal(err)
	}
	for model, want := range map[string]string{"blocked": "policy", "down": "breaker", "noroute": "no usable provider route", "blind": "vision", "notools": "tool", "tiny-context": "context window (1000", "slow": "latency 9000 ms is above the cap of 5000",
		"unscored": "no quality score", "pricey-in": "input price $50"} {
		if !strings.Contains(strings.ToLower(dropReason(r, model)), strings.ToLower(want)) {
			t.Errorf("%s: dropped for %q, want it to mention %q", model, dropReason(r, model), want)
		}
	}
	// a model whose latency or context size is unknown is not penalised by the filters
	got := map[string]bool{}
	for _, s := range r.Ranked {
		got[s.Model] = true
	}
	if !got["ok"] || !got["unknown-latency"] || !got["unknown-context"] || len(got) != 3 {
		t.Fatalf("scored: %v dropped: %+v", got, r.Dropped)
	}
	// the allowed-models list excludes every other (otherwise fine) model
	r2, _ := Choose(Request{Goal: GoalBalanced, Limits: Limits{AllowedModels: []string{"ok"}}}, []Candidate{ok, cand("other", 0.99, 1, 1, 10)})
	if r2.Chosen != "ok" || dropReason(r2, "other") != "not in the agent's allowed models" {
		t.Fatalf("%+v", r2)
	}
}

func TestNoCandidateExplainsWhy(t *testing.T) {
	c := cand("a", 0.9, 1, 1, 100)
	c.Healthy = false
	d := cand("b", 0.9, 1, 1, 100)
	d.Allowed = false
	r, err := Choose(Request{}, []Candidate{c, d})
	if !errors.Is(err, ErrNoCandidate) || r.Chosen != "" || len(r.Dropped) != 2 || r.Reason == "" {
		t.Fatalf("%v %+v", err, r)
	}
	if _, err := Choose(Request{}, nil); !errors.Is(err, ErrNoCandidate) {
		t.Fatal("no candidates at all")
	}
}

func TestUnknownLatencyCountsAsTheMedianOfTheKnownOnes(t *testing.T) {
	r, _ := Choose(Request{Goal: GoalSpeed, PromptTokens: 100, ExpectedOutputTokens: 100},
		[]Candidate{cand("a", 0.9, 1, 1, 1000), cand("b", 0.9, 1, 1, 3000), cand("c", 0.9, 1, 1, 0)})
	for _, s := range r.Ranked {
		want := map[string]float64{"a": 0, "b": 1, "c": 0.5}[s.Model]
		if !near(s.LatScaled, want) {
			t.Errorf("%s: scaled latency %.3f want %.3f", s.Model, s.LatScaled, want)
		}
	}
	// with no latency data at all the latency term is zero for everyone
	r2, _ := Choose(Request{Goal: GoalSpeed, PromptTokens: 100, ExpectedOutputTokens: 100}, []Candidate{cand("a", 0.9, 1, 1, 0), cand("b", 0.8, 2, 2, 0)})
	for _, s := range r2.Ranked {
		if s.LatScaled != 0 {
			t.Errorf("%+v", s)
		}
	}
}

func TestCostIsEstimatedFromThisRequest(t *testing.T) {
	c := cand("m", 0.9, 5, 15, 100)
	if got := EstimateCost(c, 2000, 500); !near(got, 0.0175) { // 2000*5/1e6 + 500*15/1e6
		t.Fatalf("%v", got)
	}
	// a long prompt favours the model with the cheaper input price; a long answer, the cheaper output price
	a, b := cand("cheap-in", 0.9, 1, 20, 100), cand("cheap-out", 0.9, 10, 2, 100)
	long, _ := Choose(Request{Goal: GoalCost, PromptTokens: 100000, ExpectedOutputTokens: 100}, []Candidate{a, b})
	chatty, _ := Choose(Request{Goal: GoalCost, PromptTokens: 100, ExpectedOutputTokens: 100000}, []Candidate{a, b})
	if long.Chosen != "cheap-in" || chatty.Chosen != "cheap-out" {
		t.Fatalf("%s %s", long.Chosen, chatty.Chosen)
	}
}

func TestSingleCandidateAndTies(t *testing.T) {
	r, err := Choose(Request{}, []Candidate{cand("only", 0.5, 1, 1, 0)})
	if err != nil || r.Chosen != "only" || len(r.Ranked) != 1 || r.Ranked[0].Score != 0 {
		t.Fatalf("%v %+v", err, r)
	}
	// identical scores: the higher quality first would need different scores; with everything equal the name decides, so the order of the input never matters
	same := []Candidate{cand("b", 0.9, 1, 1, 100), cand("a", 0.9, 1, 1, 100), cand("c", 0.9, 1, 1, 100)}
	if r, _ := Choose(Request{}, same); r.Chosen != "a" {
		t.Fatalf("ties are broken by name: %s", r.Chosen)
	}
}

func TestTheInputOrderNeverChangesTheDecision(t *testing.T) {
	base, _ := Choose(Request{Goal: GoalBalanced, PromptTokens: 1000, ExpectedOutputTokens: 500}, tableA())
	rng := rand.New(rand.NewSource(7))
	for i := 0; i < 50; i++ {
		c := tableA()
		rng.Shuffle(len(c), func(a, b int) { c[a], c[b] = c[b], c[a] })
		r, _ := Choose(Request{Goal: GoalBalanced, PromptTokens: 1000, ExpectedOutputTokens: 500}, c)
		if r.Chosen != base.Chosen || len(r.Ranked) != len(base.Ranked) {
			t.Fatal("order changed the answer")
		}
		for j := range r.Ranked {
			if r.Ranked[j].Model != base.Ranked[j].Model || r.Ranked[j].Score != base.Ranked[j].Score {
				t.Fatal("order changed the ranking")
			}
		}
	}
}

func TestChooseDoesNotModifyItsInput(t *testing.T) {
	c := tableA()
	before := append([]Candidate(nil), c...)
	Choose(Request{Goal: GoalCost, Limits: Limits{AllowedModels: []string{"big", "mid"}}}, c)
	for i := range c {
		if c[i] != before[i] {
			t.Fatal("input changed")
		}
	}
}

func TestParseLimits(t *testing.T) {
	l := ParseLimits(json.RawMessage(`{"max_input_price": 3, "max_output_price": 15, "max_latency_ms": 2000, "allowed_models": ["a","b"]}`))
	if l.MaxInputPrice != 3 || l.MaxOutputPrice != 15 || l.MaxLatencyMs != 2000 || len(l.AllowedModels) != 2 {
		t.Fatalf("%+v", l)
	}
	for _, raw := range []string{``, `{}`, `null`, `not json`, `{"max_output_price": -5, "max_latency_ms": "fast"}`, `{"max_output_price": -5}`} {
		if l := ParseLimits(json.RawMessage(raw)); l.MaxOutputPrice != 0 || l.MaxLatencyMs != 0 || len(l.AllowedModels) != 0 {
			t.Errorf("%q: %+v", raw, l)
		}
	}
}

func TestExpectedOutput(t *testing.T) {
	for _, tc := range []struct {
		task      string
		prompt    int
		maxTokens int
		want      int
	}{
		{"classification", 500, 0, 20}, {"code", 500, 0, 600}, {"code", 500, 100, 100}, {"code", 500, 5000, 600}, {"translation", 700, 0, 700}, {"rewriting", 300, 200, 200},
		{"something-new", 100, 0, 300}, {"", 100, 0, 300}, {"translation", 0, 0, 300},
	} {
		if got := ExpectedOutput(tc.task, tc.prompt, tc.maxTokens); got != tc.want {
			t.Errorf("%+v: %d", tc, got)
		}
	}
}

func TestParseLimitsExplorePct(t *testing.T) {
	for in, want := range map[string]float64{`{}`: 0, `{"explore_pct":2}`: 2, `{"explore_pct":-3}`: 0, `{"explore_pct":500}`: MaxExplorePct, `{"explore_pct":"x"}`: 0} {
		if got := ParseLimits(json.RawMessage(in)).ExplorePct; got != want {
			t.Errorf("%s: %v, want %v", in, got, want)
		}
	}
}
