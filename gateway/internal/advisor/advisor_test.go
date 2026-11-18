package advisor

import (
	"math"
	"reflect"
	"testing"
)

// The same worked examples as dashboard/src/lib/advisor-math.test.ts: if a rule changes in one place, a test fails in the other.

func line(mut func(*Line)) Line {
	l := Line{UseCase: "classification", Model: "big", Requested: "big", Requests: 1000, PromptTokens: 1_000_000, CompletionTokens: 100_000, CostUSD: 10}
	if mut != nil {
		mut(&l)
	}
	return l
}
func price(model string, in, out float64) Price {
	return Price{Model: model, Input: in, Output: out, Vision: true, Tools: true}
}
func score(model string, q float64) Score {
	return Score{Model: model, Task: "classification", Quality: q}
}
func own(model string, q float64, samples int) Score {
	return Score{Model: model, Task: "classification", Quality: q, Samples: samples, Tenant: true}
}
func near(a, b float64) bool { return math.Abs(a-b) < 1e-9 }
func models(o []Option) []string {
	var out []string
	for _, x := range o {
		out = append(out, x.Model)
	}
	return out
}

var prices = []Price{price("big", 5, 15), price("small", 1, 3), price("mid", 3, 9), price("pricey", 10, 30)}

func TestSpecExampleTicketTaggingSavesAboutEightyPercent(t *testing.T) {
	c := BuildCards([]Line{line(nil)}, prices, []Score{own("big", 0.94, 60), score("small", 0.93), score("mid", 0.5), score("pricey", 0.95)})[0]
	if c.Status != "ok" || !reflect.DeepEqual(models(c.Options), []string{"small"}) || c.Options[0].Kind != "cheaper" ||
		!near(c.Options[0].SavingsPct, 1-1.3/6.5) || !near(c.Options[0].SavingsUSD, 8) || c.Options[0].Measured {
		t.Fatalf("%+v", c)
	}
}

func TestRuleBoundaries(t *testing.T) {
	cheaper := func(q float64, p Price) int {
		return len(BuildCards([]Line{line(nil)}, []Price{price("big", 5, 15), p}, []Score{own("big", 0.9, 60), score(p.Model, q)})[0].Options)
	}
	for _, c := range []struct {
		q    float64
		p    Price
		want int
	}{{0.88, price("x", 1, 3), 1}, {0.8799, price("x", 1, 3), 0}, {0.9, price("x", 3.5, 10.5), 1}, {0.9, price("x", 3.6, 10.8), 0}} {
		if got := cheaper(c.q, c.p); got != c.want {
			t.Errorf("cheaper q=%v p=%v: %d, want %d", c.q, c.p, got, c.want)
		}
	}
	better := func(q float64, p Price) []Option {
		return BuildCards([]Line{line(nil)}, []Price{price("big", 5, 15), p}, []Score{own("big", 0.8, 60), score(p.Model, q)})[0].Options
	}
	if o := better(0.85, price("x", 5.5, 16.5)); len(o) != 1 || o[0].Kind != "better" || !near(o[0].SavingsUSD, -1) {
		t.Errorf("better at +10%% cost: %+v", o)
	}
	if len(better(0.849, price("x", 5, 15))) != 0 || len(better(0.95, price("x", 10, 30))) != 0 {
		t.Error("below +0.05 or at double the cost: no option")
	}
	if o := BuildCards([]Line{line(nil)}, prices, []Score{own("big", 0.8, 60), score("small", 0.95)})[0].Options; len(o) != 1 || o[0].Kind != "cheaper" {
		t.Errorf("cheaper and better is offered as cheaper: %+v", o)
	}
}

func TestOrderingAndAtMostThreeOptions(t *testing.T) {
	ps := []Price{price("big", 5, 15), price("a", 1, 3), price("b", 2, 6), price("c", 0.5, 1.5), price("d", 5, 15.1), price("e", 5, 15)}
	c := BuildCards([]Line{line(nil)}, ps, []Score{own("big", 0.8, 60), score("a", 0.8), score("b", 0.8), score("c", 0.79), score("d", 0.9), score("e", 0.86)})[0]
	if !reflect.DeepEqual(models(c.Options), []string{"c", "a", "b"}) {
		t.Errorf("%v", models(c.Options))
	}
	c2 := BuildCards([]Line{line(nil)}, []Price{price("big", 5, 15), price("d", 5, 15.1), price("e", 5, 15)}, []Score{own("big", 0.8, 60), score("d", 0.9), score("e", 0.86)})[0]
	if !reflect.DeepEqual(models(c2.Options), []string{"d", "e"}) {
		t.Errorf("%v", models(c2.Options))
	}
}

func TestCapabilitiesAndTheCurrentModelAreNeverSuggested(t *testing.T) {
	ps := []Price{price("big", 5, 15), {Model: "blind", Input: 1, Output: 3, Vision: false, Tools: true}, {Model: "notools", Input: 1, Output: 3, Vision: true, Tools: false}, price("ok", 1, 3)}
	sc := func(task string) []Score {
		var out []Score
		for _, s := range []Score{own("big", 0.9, 60), score("blind", 0.9), score("notools", 0.9), score("ok", 0.9)} {
			s.Task = task
			out = append(out, s)
		}
		return out
	}
	if got := models(BuildCards([]Line{line(func(l *Line) { l.UseCase = "vision" })}, ps, sc("vision"))[0].Options); !reflect.DeepEqual(got, []string{"notools", "ok"}) {
		t.Errorf("vision: %v", got)
	}
	if got := models(BuildCards([]Line{line(func(l *Line) { l.UseCase = "tool_use" })}, ps, sc("tool_use"))[0].Options); !reflect.DeepEqual(got, []string{"blind", "ok"}) {
		t.Errorf("tool_use: %v", got)
	}
}

func TestOnlyActsOnEnoughData(t *testing.T) {
	c := BuildCards([]Line{line(nil)}, prices, []Score{own("big", 0.94, 29), score("small", 0.93)})[0]
	if c.Status != "insufficient" || len(c.Options) != 0 || c.Samples != 29 {
		t.Errorf("29 samples: %+v", c)
	}
	if BuildCards([]Line{line(nil)}, prices, []Score{own("big", 0.94, 30), score("small", 0.93)})[0].Status != "ok" {
		t.Error("30 samples is enough")
	}
	if c := BuildCards([]Line{line(nil)}, prices, []Score{score("big", 0.94), score("small", 0.93)})[0]; c.Status != "insufficient" || c.Samples != 0 {
		t.Errorf("baseline only: %+v", c)
	}
	if c := BuildCards([]Line{line(nil)}, prices, []Score{own("big", 0.94, 60), own("small", 0.93, 30)})[0]; !c.Options[0].Measured {
		t.Error("30 own samples = measured")
	}
	if c := BuildCards([]Line{line(nil)}, prices, []Score{own("big", 0.94, 60), own("small", 0.93, 5)})[0]; c.Options[0].Measured {
		t.Error("5 own samples = an estimate")
	}
	if BuildCards([]Line{line(nil)}, prices, []Score{score("small", 0.9)})[0].Status != "unscored" {
		t.Error("no score for the current model")
	}
}

func TestDetails(t *testing.T) {
	if len(BuildCards([]Line{line(func(l *Line) { l.Requests = 19 })}, prices, []Score{own("big", 0.9, 60)})) != 0 {
		t.Error("19 requests is too few")
	}
	g := func(model string, q float64, tenant bool) Score {
		s := Score{Model: model, Task: "general", Quality: q, Tenant: tenant}
		if tenant {
			s.Samples = 60
		}
		return s
	}
	for _, uc := range []string{"", "code"} { // no label = general; no row for the task falls back to general
		c := BuildCards([]Line{line(func(l *Line) { l.UseCase = uc })}, prices, []Score{g("big", 0.9, true), g("small", 0.9, false)})[0]
		if len(c.Options) == 0 || c.Options[0].Model != "small" {
			t.Errorf("use case %q: %+v", uc, c)
		}
	}
	if BuildCards([]Line{line(nil)}, []Price{price("small", 1, 3)}, []Score{own("big", 0.9, 60), score("small", 0.9)})[0].Status != "no-options" {
		t.Error("the current model has no price")
	}
	if BuildCards([]Line{line(func(l *Line) { l.CostUSD = 0 })}, prices, []Score{own("big", 0.9, 60), score("small", 0.9)})[0].Status != "no-options" {
		t.Error("nothing was spent")
	}
}

func TestSortingAndTotals(t *testing.T) {
	task := func(s Score, task string) Score { s.Task = task; return s }
	cards := BuildCards([]Line{line(func(l *Line) { l.UseCase, l.Model, l.Requested = "code", "mid", "mid" }), line(func(l *Line) { l.UseCase = "qa" }), line(nil)}, prices,
		[]Score{task(own("big", 0.9, 60), "classification"), task(score("small", 0.9), "classification"), task(own("mid", 0.9, 60), "code"), task(score("small", 0.9), "code")})
	var got [][2]string
	for _, c := range cards {
		got = append(got, [2]string{c.UseCase, c.Status})
	}
	if !reflect.DeepEqual(got, [][2]string{{"classification", "ok"}, {"code", "ok"}, {"qa", "unscored"}}) {
		t.Fatalf("%v", got)
	}
	want := cards[0].Options[0].SavingsUSD + cards[1].Options[0].SavingsUSD
	if !near(TotalSavings(cards), want) {
		t.Errorf("total %v want %v", TotalSavings(cards), want)
	}
	if ProjectCost(line(nil), price("x", 5, 15)) != 6.5 {
		t.Error("project cost")
	}
}
