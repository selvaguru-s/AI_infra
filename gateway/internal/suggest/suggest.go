// Package suggest is the weekly model-suggestion job (module 3.14b-2): for every project with traffic it runs the advisor rules over the last
// 30 days and stores what it finds in public.model_suggestions, where the Recommendations page shows it and the "suggestion" alert rule watches
// it. It never changes any routing: Apply and "Try on 10%" stay user clicks (decision D8).
package suggest

import (
	"context"
	"fmt"
	"sort"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/advisor"
)

// ProjectLine is one (use case, model) of one project, from the request log.
type ProjectLine struct {
	Org, Project string
	advisor.Line
}

// Row is one suggestion as stored (public.model_suggestions). Status is left to the database: a new row is 'new', an existing row keeps the
// status the user gave it.
type Row struct {
	OrgID          string  `json:"org_id"`
	ProjectID      string  `json:"project_id"`
	UseCase        string  `json:"use_case"`
	Model          string  `json:"model"`
	Requested      string  `json:"requested"`
	OptionModel    string  `json:"option_model"`
	Kind           string  `json:"kind"`
	SavingsUSD     float64 `json:"savings_usd"`
	SavingsPct     float64 `json:"savings_pct"`
	Quality        float64 `json:"quality"`
	CurrentQuality float64 `json:"current_quality"`
	Measured       bool    `json:"measured"`
	LastSeen       string  `json:"last_seen"`
}

// Source lists the last 30 days of every project's traffic.
type Source interface {
	Lines(ctx context.Context) ([]ProjectLine, error)
}

// Store is Supabase (service key).
type Store interface {
	Prices(ctx context.Context, org string) ([]advisor.Price, error)
	Scores(ctx context.Context, org string) ([]advisor.Score, error)
	Upsert(ctx context.Context, rows []Row) error
	// Retire deletes the suggestions of a project that this run did not find again (status new, seen or dismissed; an applied one is history).
	Retire(ctx context.Context, org, project string, notSeenSince time.Time) error
}

type Summary struct {
	Projects, Suggestions int
	Errors                []string
}

// RowsOf turns a project's cards into storable rows: only cards with a verdict "ok" (enough of the tenant's own data and an option that passes
// the rules) produce rows.
func RowsOf(org, project string, cards []advisor.Card, now time.Time) []Row {
	var rows []Row
	ts := now.UTC().Format(time.RFC3339Nano)
	for _, c := range cards {
		if c.Status != "ok" {
			continue
		}
		for _, o := range c.Options {
			rows = append(rows, Row{OrgID: org, ProjectID: project, UseCase: c.UseCase, Model: c.Model, Requested: c.Requested, OptionModel: o.Model, Kind: o.Kind,
				SavingsUSD: round(o.SavingsUSD, 6), SavingsPct: round(o.SavingsPct, 4), Quality: round(o.Quality, 4), CurrentQuality: round(c.Quality, 4), Measured: o.Measured, LastSeen: ts})
		}
	}
	return rows
}

func round(v float64, places int) float64 {
	p := 1.0
	for i := 0; i < places; i++ {
		p *= 10
	}
	if v < 0 {
		return -float64(int64(-v*p+0.5)) / p
	}
	return float64(int64(v*p+0.5)) / p
}

// Run is one weekly pass. A failing project is reported in the summary and does not stop the others.
func Run(ctx context.Context, src Source, st Store, now func() time.Time) (Summary, error) {
	start := now()
	lines, err := src.Lines(ctx)
	if err != nil {
		return Summary{}, fmt.Errorf("reading traffic: %w", err)
	}
	type key struct{ org, project string }
	groups := map[key][]advisor.Line{}
	var order []key
	for _, l := range lines {
		k := key{l.Org, l.Project}
		if _, ok := groups[k]; !ok {
			order = append(order, k)
		}
		groups[k] = append(groups[k], l.Line)
	}
	sort.Slice(order, func(i, j int) bool { return order[i].org+order[i].project < order[j].org+order[j].project })
	type orgData struct {
		prices []advisor.Price
		scores []advisor.Score
		err    error
	}
	orgs := map[string]*orgData{}
	var sum Summary
	for _, k := range order {
		od := orgs[k.org]
		if od == nil {
			od = &orgData{}
			if od.prices, od.err = st.Prices(ctx, k.org); od.err == nil {
				od.scores, od.err = st.Scores(ctx, k.org)
			}
			orgs[k.org] = od
		}
		if od.err != nil {
			sum.Errors = append(sum.Errors, fmt.Sprintf("org %s: %v", k.org, od.err))
			continue
		}
		rows := RowsOf(k.org, k.project, advisor.BuildCards(groups[k], od.prices, od.scores), start)
		if len(rows) > 0 {
			if err := st.Upsert(ctx, rows); err != nil {
				sum.Errors = append(sum.Errors, fmt.Sprintf("project %s: %v", k.project, err))
				continue
			}
		}
		if err := st.Retire(ctx, k.org, k.project, start); err != nil {
			sum.Errors = append(sum.Errors, fmt.Sprintf("project %s retire: %v", k.project, err))
			continue
		}
		sum.Projects++
		sum.Suggestions += len(rows)
	}
	return sum, nil
}
