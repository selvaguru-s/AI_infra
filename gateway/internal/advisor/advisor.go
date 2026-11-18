// Package advisor is the Go twin of dashboard/src/lib/advisor-math.ts (module 3.12b): the rules that find, for each (use case, model) a project
// really uses, other models that are cheaper at about the same quality or clearly better at a similar cost. The weekly suggestion worker
// (module 3.14b-2) runs it; the dashboard page runs the TypeScript version. Both are tested against the SAME worked examples, so they cannot drift
// apart without a test failing. Pure: no I/O.
//
//	cheaper: quality within 0.02 of the current model AND at least 30% cheaper
//	better:  quality at least 0.05 higher AND at a similar cost (at most 10% more)
//
// Decision D8: it only acts on the tenant's own data: the CURRENT model needs at least 30 scored samples for the use case.
package advisor

import (
	"math"
	"sort"
)

const (
	QualityTolerance = 0.02
	MinSaving        = 0.3
	QualityGain      = 0.05
	SimilarCost      = 1.1
	MinSamples       = 30
	MinRequests      = 20
	MaxOptions       = 3
	eps              = 1e-9
)

// Line is what the request log says one (use case, model) cost over the last 30 days.
type Line struct {
	UseCase, Model, Requested                string
	Requests, PromptTokens, CompletionTokens float64
	CostUSD                                  float64
}

// Price is a model's price to this tenant (USD per 1M tokens, markup included) and what it can do.
type Price struct {
	Model         string
	Input, Output float64
	Vision, Tools bool
}

// Score is one row of model_scores_for: the blend, the tenant's own sample count and where it came from.
type Score struct {
	Model, Task string
	Quality     float64
	Samples     int
	Tenant      bool // true = the tenant's own blend; false = our baseline
}

type Option struct {
	Kind         string // cheaper | better
	Model        string
	Quality      float64
	QualityDelta float64
	ProjectedUSD float64
	SavingsUSD   float64 // per month; negative when a better model costs a little more
	SavingsPct   float64 // 0..1 of the current cost
	Measured     bool    // the tenant has >= 30 scored samples of this model on this use case
}

type Card struct {
	UseCase, Model, Requested string
	Requests                  float64
	CostUSD                   float64
	Quality                   float64
	HasQuality                bool
	Samples                   int
	Status                    string // ok | insufficient | unscored | no-options
	Options                   []Option
}

// TaskOf: no label means "general".
func TaskOf(useCase string) string {
	if useCase == "" {
		return "general"
	}
	return useCase
}

// ProjectCost is the cost of the same tokens at a model's list price.
func ProjectCost(l Line, p Price) float64 {
	return (l.PromptTokens*p.Input + l.CompletionTokens*p.Output) / 1e6
}

func scoreOf(scores map[string]Score, model, task string) (Score, bool) {
	if s, ok := scores[model+"|"+task]; ok {
		return s, true
	}
	s, ok := scores[model+"|general"]
	return s, ok
}

// BuildCards applies the rules to a project's lines, prices and scores. Cards with a saving come first, then those that need an eval.
func BuildCards(lines []Line, prices []Price, scoreRows []Score) []Card {
	scores := map[string]Score{}
	for _, s := range scoreRows {
		scores[s.Model+"|"+s.Task] = s
	}
	priceOf := map[string]Price{}
	for _, p := range prices {
		priceOf[p.Model] = p
	}
	var cards []Card
	for _, l := range lines {
		if l.Requests < MinRequests {
			continue
		}
		task := TaskOf(l.UseCase)
		req := l.Requested
		if req == "" {
			req = l.Model
		}
		base := Card{UseCase: l.UseCase, Model: l.Model, Requested: req, Requests: l.Requests, CostUSD: l.CostUSD, Status: "unscored"}
		cur, ok := scoreOf(scores, l.Model, task)
		if !ok {
			cards = append(cards, base)
			continue
		}
		base.Quality, base.HasQuality = cur.Quality, true
		if cur.Tenant {
			base.Samples = cur.Samples
		}
		if !cur.Tenant || cur.Samples < MinSamples {
			base.Status = "insufficient"
			cards = append(cards, base)
			continue
		}
		curPrice, havePrice := priceOf[l.Model]
		curProjected := 0.0
		if havePrice {
			curProjected = ProjectCost(l, curPrice)
		}
		if !(curProjected > 0) || !(l.CostUSD > 0) {
			base.Status = "no-options"
			cards = append(cards, base)
			continue
		}
		var options []Option
		for _, p := range prices {
			if p.Model == l.Model || (l.UseCase == "vision" && !p.Vision) || (l.UseCase == "tool_use" && !p.Tools) {
				continue
			}
			s, ok := scoreOf(scores, p.Model, task)
			if !ok {
				continue
			}
			projected := ProjectCost(l, p)
			ratio := projected / curProjected
			delta := s.Quality - cur.Quality
			o := Option{Model: p.Model, Quality: s.Quality, QualityDelta: delta, ProjectedUSD: projected, SavingsPct: 1 - ratio, SavingsUSD: l.CostUSD * (1 - ratio), Measured: s.Tenant && s.Samples >= MinSamples}
			switch {
			case delta >= -QualityTolerance-eps && ratio <= 1-MinSaving+eps:
				o.Kind = "cheaper"
				options = append(options, o)
			case delta >= QualityGain-eps && ratio <= SimilarCost+eps:
				o.Kind = "better"
				options = append(options, o)
			}
		}
		// cheaper options first (most saved first), then better ones (largest gain first)
		sort.SliceStable(options, func(i, j int) bool {
			a, b := options[i], options[j]
			if a.Kind != b.Kind {
				return a.Kind == "cheaper"
			}
			if a.Kind == "cheaper" && a.SavingsUSD != b.SavingsUSD {
				return a.SavingsUSD > b.SavingsUSD
			}
			if a.Kind == "better" && a.QualityDelta != b.QualityDelta {
				return a.QualityDelta > b.QualityDelta
			}
			return a.Model < b.Model
		})
		if len(options) > MaxOptions {
			options = options[:MaxOptions]
		}
		base.Options, base.Status = options, "no-options"
		if len(options) > 0 {
			base.Status = "ok"
		}
		cards = append(cards, base)
	}
	rank := func(c Card) int {
		switch c.Status {
		case "ok":
			return 0
		case "insufficient":
			return 1
		}
		return 2
	}
	top := func(c Card) float64 {
		if len(c.Options) > 0 {
			return c.Options[0].SavingsUSD
		}
		return 0
	}
	sort.SliceStable(cards, func(i, j int) bool {
		a, b := cards[i], cards[j]
		if rank(a) != rank(b) {
			return rank(a) < rank(b)
		}
		if top(a) != top(b) {
			return top(a) > top(b)
		}
		return a.CostUSD > b.CostUSD
	})
	return cards
}

// TotalSavings counts only the best cheaper option of each card.
func TotalSavings(cards []Card) float64 {
	t := 0.0
	for _, c := range cards {
		for _, o := range c.Options {
			if o.Kind == "cheaper" {
				t += math.Max(0, o.SavingsUSD)
				break
			}
		}
	}
	return t
}
