// Package router is the auto router's scoring engine (module 3.13a): given what a request needs and what each candidate model offers,
// it picks the best model. It is pure: no I/O, no clock, no randomness, so the same inputs always give the same answer and every
// decision can be explained and replayed. Gathering the inputs (catalog, breaker state, scores, latency) is the caller's job (3.13b).
//
// Steps, in order (spec "Auto router logic"):
//  1. Filter: drop candidates that are not allowed by policy, have no usable route, whose breaker is open, that lack a needed capability, whose context window
//     is too small, that are outside the agent's allowed list, above its price caps, or slower than its latency cap.
//  2. Quality floor: drop candidates whose Q is below FloorFraction x the best remaining Q (a higher fraction for difficulty 4-5).
//  3. Score what is left:  score = wq*Q - wc*C - wl*L  with the goal's weights. Q is the model's quality on the task, C the estimated
//     cost of THIS request and L the model's recent p95 latency, ALL THREE scaled 0..1 across the remaining candidates (min-max).
//     Decision 2026-11-18: the spec scales only C and L, but then the 90% floor keeps every Q gap under 0.1 while the priciest, slowest
//     model takes the full 0..1 penalty, so the quality goal could not pick it (the spec's own @code-reviewer example would fail).
//     Scaling Q the same way makes the goal weights mean what the table says.
//  4. Pick the highest score; ties go to higher quality, then lower cost, then name.
package router

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
)

// Goals.
const (
	GoalCost     = "cost"
	GoalBalanced = "balanced"
	GoalQuality  = "quality"
	GoalSpeed    = "speed"
)

// Weights are the spec's goal table: wq (quality), wc (cost), wl (latency).
type Weights struct{ Q, C, L float64 }

var goalWeights = map[string]Weights{
	GoalCost:     {0.40, 0.50, 0.10},
	GoalBalanced: {0.60, 0.30, 0.10},
	GoalQuality:  {0.85, 0.10, 0.05},
	GoalSpeed:    {0.50, 0.10, 0.40},
}

// WeightsFor returns the weights of a goal; an empty or unknown goal is balanced (the default).
func WeightsFor(goal string) (Weights, string) {
	if w, ok := goalWeights[goal]; ok {
		return w, goal
	}
	return goalWeights[GoalBalanced], GoalBalanced
}

// The quality floor as a fraction of the best remaining candidate's Q: 90%, higher for hard requests (difficulty 4-5).
const (
	FloorFraction     = 0.90
	FloorFractionHard = 0.95
)

// Candidate is one model the router may pick, with everything the caller knows about it right now.
type Candidate struct {
	Model         string
	InputPrice    float64 // USD per 1M tokens, what this tenant pays
	OutputPrice   float64
	ContextTokens int  // 0 = unknown (not checked)
	Vision, Tools bool // capabilities
	Allowed       bool // the policy check of module 3.3 (key allowlist, org policy, data region)
	Routable      bool // a usable provider route and credential exists for this tenant (an unconfigured BYOK provider is not routable)
	Healthy       bool // the circuit breaker is closed
	Quality       float64
	QualityKnown  bool    // false = no score for this model, so it cannot be compared
	Samples       int     // the tenant's own samples behind Quality (for the explanation only)
	P95Ms         float64 // recent p95 latency; 0 = unknown
}

// Limits are the agent's auto-mode limits (keystore Profile.Limits).
type Limits struct {
	MaxInputPrice  float64  `json:"max_input_price"`  // USD per 1M tokens; 0 = no cap
	MaxOutputPrice float64  `json:"max_output_price"` // USD per 1M tokens; 0 = no cap
	MaxLatencyMs   float64  `json:"max_latency_ms"`   // 0 = no cap
	AllowedModels  []string `json:"allowed_models"`   // empty = any
	ExplorePct     float64  `json:"explore_pct"`      // module 3.14b: share of requests (0-10 %) sent to the runner-up to learn how good it is; 0 = off (opt-in)
}

// MaxExplorePct caps exploration: it is a learning tool, never a way to move a large share of traffic.
const MaxExplorePct = 10

// ParseLimits reads the profile's limits JSON; empty or invalid input means no limits. Negative numbers are ignored.
func ParseLimits(raw json.RawMessage) Limits {
	var l Limits
	if len(raw) == 0 || json.Unmarshal(raw, &l) != nil {
		return Limits{}
	}
	if !(l.MaxInputPrice > 0) {
		l.MaxInputPrice = 0
	}
	if !(l.MaxOutputPrice > 0) {
		l.MaxOutputPrice = 0
	}
	if !(l.MaxLatencyMs > 0) {
		l.MaxLatencyMs = 0
	}
	if !(l.ExplorePct > 0) {
		l.ExplorePct = 0
	}
	l.ExplorePct = min(l.ExplorePct, MaxExplorePct)
	return l
}

// Request is what the router needs to know about the request.
type Request struct {
	Goal                 string
	Difficulty           int // 1-5; 0 = unknown (treated as not hard)
	PromptTokens         int
	ExpectedOutputTokens int
	NeedsVision          bool
	NeedsTools           bool
	Limits               Limits
}

// Typical answer length per task, used when the request does not say (tokens).
var typicalOutput = map[string]int{"classification": 20, "extraction": 150, "qa": 200, "summarization": 300, "code": 600, "creative": 600, "reasoning": 500, "tool_use": 150, "vision": 250, "other": 300}

// ExpectedOutput estimates the answer length: the task's typical length (or as long as the prompt for translation and rewriting),
// never more than the caller's max_tokens when it set one.
func ExpectedOutput(task string, promptTokens, maxTokens int) int {
	n, ok := typicalOutput[task]
	if task == "translation" || task == "rewriting" {
		n, ok = promptTokens, true
	}
	if !ok || n <= 0 {
		n = 300
	}
	if maxTokens > 0 && maxTokens < n {
		n = maxTokens
	}
	return n
}

// Drop says why a candidate was not considered.
type Drop struct{ Model, Reason string }

// Scored is a candidate that reached scoring.
type Scored struct {
	Candidate
	CostUSD    float64 // estimated cost of this request
	QualScaled float64 // 0..1 across the scored candidates
	CostScaled float64 // 0..1 across the scored candidates
	LatScaled  float64 // 0..1 (unknown latency counts as the median of the known ones)
	Score      float64
}

// Result is the decision with everything needed to explain it.
type Result struct {
	Chosen  string
	Goal    string
	Weights Weights
	Floor   float64  // the quality floor that was applied
	Ranked  []Scored // best first
	Dropped []Drop
	Reason  string
}

// ErrNoCandidate means every model was filtered out; the Result still lists why.
var ErrNoCandidate = errors.New("no model satisfies the request, the policy and the limits")

// EstimateCost is the cost of this request on a candidate in USD.
func EstimateCost(c Candidate, promptTokens, outputTokens int) float64 {
	return (float64(promptTokens)*c.InputPrice + float64(outputTokens)*c.OutputPrice) / 1e6
}

func allowedByList(list []string, model string) bool {
	if len(list) == 0 {
		return true
	}
	for _, m := range list {
		if m == model {
			return true
		}
	}
	return false
}

// Choose picks the best candidate for the request.
func Choose(req Request, cands []Candidate) (Result, error) {
	w, goal := WeightsFor(req.Goal)
	res := Result{Goal: goal, Weights: w}
	drop := func(c Candidate, format string, a ...any) {
		res.Dropped = append(res.Dropped, Drop{c.Model, fmt.Sprintf(format, a...)})
	}

	// 1. hard filters
	var pass []Candidate
	for _, c := range cands {
		switch {
		case !c.Allowed:
			drop(c, "not allowed by policy")
		case !c.Routable:
			drop(c, "no usable provider route or credential")
		case !c.Healthy:
			drop(c, "circuit breaker open")
		case req.NeedsVision && !c.Vision:
			drop(c, "no vision support")
		case req.NeedsTools && !c.Tools:
			drop(c, "no tool support")
		case c.ContextTokens > 0 && req.PromptTokens+req.ExpectedOutputTokens > c.ContextTokens:
			drop(c, "request does not fit its context window (%d tokens)", c.ContextTokens)
		case !allowedByList(req.Limits.AllowedModels, c.Model):
			drop(c, "not in the agent's allowed models")
		case req.Limits.MaxOutputPrice > 0 && c.OutputPrice > req.Limits.MaxOutputPrice:
			drop(c, "output price $%g per 1M is above the cap of $%g", c.OutputPrice, req.Limits.MaxOutputPrice)
		case req.Limits.MaxInputPrice > 0 && c.InputPrice > req.Limits.MaxInputPrice:
			drop(c, "input price $%g per 1M is above the cap of $%g", c.InputPrice, req.Limits.MaxInputPrice)
		case req.Limits.MaxLatencyMs > 0 && c.P95Ms > 0 && c.P95Ms > req.Limits.MaxLatencyMs:
			drop(c, "p95 latency %.0f ms is above the cap of %.0f ms", c.P95Ms, req.Limits.MaxLatencyMs)
		case !c.QualityKnown || math.IsNaN(c.Quality):
			drop(c, "no quality score yet")
		default:
			pass = append(pass, c)
		}
	}
	if len(pass) == 0 {
		res.Reason = ErrNoCandidate.Error()
		return res, ErrNoCandidate
	}

	// 2. quality floor, relative to the best of what is left
	best := 0.0
	for _, c := range pass {
		best = math.Max(best, c.Quality)
	}
	frac := FloorFraction
	if req.Difficulty >= 4 {
		frac = FloorFractionHard
	}
	res.Floor = frac * best
	var keep []Candidate
	for _, c := range pass {
		if c.Quality+1e-12 < res.Floor {
			drop(c, "quality %.2f is below the floor of %.2f", c.Quality, res.Floor)
			continue
		}
		keep = append(keep, c)
	}

	// 3. score
	costs := make([]float64, len(keep))
	lats := make([]float64, len(keep))
	var known []float64
	for i, c := range keep {
		costs[i] = EstimateCost(c, req.PromptTokens, req.ExpectedOutputTokens)
		lats[i] = c.P95Ms
		if c.P95Ms > 0 {
			known = append(known, c.P95Ms)
		}
	}
	if len(known) > 0 {
		sort.Float64s(known)
		median := known[len(known)/2]
		if len(known)%2 == 0 {
			median = (known[len(known)/2-1] + known[len(known)/2]) / 2
		}
		for i := range lats {
			if lats[i] <= 0 {
				lats[i] = median
			}
		}
	}
	quals := make([]float64, len(keep))
	for i, c := range keep {
		quals[i] = c.Quality
	}
	qs, cs, ls := minmax(quals), minmax(costs), minmax(lats)
	for i, c := range keep {
		s := Scored{Candidate: c, CostUSD: costs[i], QualScaled: qs[i], CostScaled: cs[i], LatScaled: ls[i]}
		if len(known) == 0 {
			s.LatScaled = 0
		}
		s.Score = w.Q*s.QualScaled - w.C*s.CostScaled - w.L*s.LatScaled
		res.Ranked = append(res.Ranked, s)
	}
	sort.SliceStable(res.Ranked, func(i, j int) bool {
		a, b := res.Ranked[i], res.Ranked[j]
		if math.Abs(a.Score-b.Score) > 1e-12 {
			return a.Score > b.Score
		}
		if a.Quality != b.Quality {
			return a.Quality > b.Quality
		}
		if a.CostUSD != b.CostUSD {
			return a.CostUSD < b.CostUSD
		}
		return a.Model < b.Model
	})
	top := res.Ranked[0]
	res.Chosen = top.Model
	res.Reason = explain(res, top, len(cands))
	return res, nil
}

// minmax scales values to 0..1 across the set; when they are all equal every value is 0 (nothing separates them).
func minmax(v []float64) []float64 {
	out := make([]float64, len(v))
	if len(v) == 0 {
		return out
	}
	lo, hi := v[0], v[0]
	for _, x := range v {
		lo, hi = math.Min(lo, x), math.Max(hi, x)
	}
	if hi-lo < 1e-15 {
		return out
	}
	for i, x := range v {
		out[i] = (x - lo) / (hi - lo)
	}
	return out
}

func explain(r Result, top Scored, total int) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s: best score %.3f for goal %s among %d of %d models", top.Model, top.Score, r.Goal, len(r.Ranked), total)
	if len(r.Ranked) > 1 {
		fmt.Fprintf(&b, " (next: %s, %.3f)", r.Ranked[1].Model, r.Ranked[1].Score)
	}
	fmt.Fprintf(&b, "; quality floor %.2f", r.Floor)
	return b.String()
}
