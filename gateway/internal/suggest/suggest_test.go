package suggest

import (
	"context"
	"errors"
	"reflect"
	"sort"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/advisor"
)

type fakeSrc struct {
	lines []ProjectLine
	err   error
}

func (f fakeSrc) Lines(context.Context) ([]ProjectLine, error) { return f.lines, f.err }

type fakeStore struct {
	prices   map[string][]advisor.Price
	scores   map[string][]advisor.Score
	failOrg  string
	failUps  string // project whose upsert fails
	upserts  []Row
	retired  [][2]string
	retireAt []time.Time
	priceHit map[string]int
}

func (f *fakeStore) Prices(_ context.Context, org string) ([]advisor.Price, error) {
	if f.priceHit == nil {
		f.priceHit = map[string]int{}
	}
	f.priceHit[org]++
	if org == f.failOrg {
		return nil, errors.New("catalog down")
	}
	return f.prices[org], nil
}
func (f *fakeStore) Scores(_ context.Context, org string) ([]advisor.Score, error) {
	return f.scores[org], nil
}
func (f *fakeStore) Upsert(_ context.Context, rows []Row) error {
	if len(rows) > 0 && rows[0].ProjectID == f.failUps {
		return errors.New("db down")
	}
	f.upserts = append(f.upserts, rows...)
	return nil
}
func (f *fakeStore) Retire(_ context.Context, org, project string, at time.Time) error {
	f.retired = append(f.retired, [2]string{org, project})
	f.retireAt = append(f.retireAt, at)
	return nil
}

func line(org, project, uc, model string, cost float64) ProjectLine {
	return ProjectLine{Org: org, Project: project, Line: advisor.Line{UseCase: uc, Model: model, Requested: model, Requests: 1000, PromptTokens: 1_000_000, CompletionTokens: 100_000, CostUSD: cost}}
}

var ps = []advisor.Price{{Model: "big", Input: 5, Output: 15, Vision: true, Tools: true}, {Model: "small", Input: 1, Output: 3, Vision: true, Tools: true}}

func scores(tenantSamples int) []advisor.Score {
	return []advisor.Score{{Model: "big", Task: "classification", Quality: 0.94, Samples: tenantSamples, Tenant: true}, {Model: "small", Task: "classification", Quality: 0.93}}
}

func TestRunStoresTheAdvisorsSuggestionsPerProject(t *testing.T) {
	now := time.Date(2026, 11, 18, 3, 0, 0, 0, time.UTC)
	src := fakeSrc{lines: []ProjectLine{line("o1", "p1", "classification", "big", 10), line("o1", "p2", "classification", "big", 10), line("o2", "p3", "classification", "big", 10)}}
	st := &fakeStore{prices: map[string][]advisor.Price{"o1": ps, "o2": ps}, scores: map[string][]advisor.Score{"o1": scores(60), "o2": scores(10)}} // o2 has too little data
	sum, err := Run(context.Background(), src, st, func() time.Time { return now })
	if err != nil || sum.Projects != 3 || sum.Suggestions != 2 || len(sum.Errors) != 0 {
		t.Fatalf("%+v %v", sum, err)
	}
	if st.priceHit["o1"] != 1 {
		t.Fatalf("prices and scores are read once per organization, not per project: %v", st.priceHit)
	}
	sort.Slice(st.upserts, func(i, j int) bool { return st.upserts[i].ProjectID < st.upserts[j].ProjectID })
	want := Row{OrgID: "o1", ProjectID: "p1", UseCase: "classification", Model: "big", Requested: "big", OptionModel: "small", Kind: "cheaper", SavingsUSD: 8, SavingsPct: 0.8, Quality: 0.93, CurrentQuality: 0.94, Measured: false, LastSeen: "2026-11-18T03:00:00Z"}
	if len(st.upserts) != 2 || !reflect.DeepEqual(st.upserts[0], want) || st.upserts[1].ProjectID != "p2" {
		t.Fatalf("%+v", st.upserts)
	}
	if len(st.retired) != 3 {
		t.Fatalf("every project is cleaned of what it no longer finds, including the one with nothing now: %v", st.retired)
	}
	for _, at := range st.retireAt {
		if !at.Equal(now) {
			t.Fatalf("stale means last seen before this run started: %v", at)
		}
	}
}

func TestRunKeepsGoingWhenOneOrganizationOrProjectFails(t *testing.T) {
	src := fakeSrc{lines: []ProjectLine{line("o1", "p1", "classification", "big", 10), line("o2", "p2", "classification", "big", 10), line("o3", "p3", "classification", "big", 10)}}
	st := &fakeStore{prices: map[string][]advisor.Price{"o1": ps, "o2": ps, "o3": ps}, scores: map[string][]advisor.Score{"o1": scores(60), "o2": scores(60), "o3": scores(60)}, failOrg: "o1", failUps: "p2"}
	sum, err := Run(context.Background(), src, st, time.Now)
	if err != nil || sum.Projects != 1 || sum.Suggestions != 1 || len(sum.Errors) != 2 {
		t.Fatalf("%+v %v", sum, err)
	}
	if len(st.upserts) != 1 || st.upserts[0].ProjectID != "p3" {
		t.Fatalf("%+v", st.upserts)
	}
	for _, r := range st.retired {
		if r[1] != "p3" {
			t.Fatalf("a project whose pass failed keeps its old suggestions: %v", st.retired)
		}
	}
	if _, err := Run(context.Background(), fakeSrc{err: errors.New("clickhouse down")}, st, time.Now); err == nil {
		t.Fatal("no traffic data: the run fails as a whole")
	}
}

func TestRowsOfOnlyTakesCardsWithAVerdict(t *testing.T) {
	cards := []advisor.Card{
		{UseCase: "a", Model: "m", Status: "insufficient"},
		{UseCase: "b", Model: "m", Status: "unscored"},
		{UseCase: "c", Model: "m", Status: "no-options"},
		{UseCase: "d", Model: "m", Requested: "m", Status: "ok", Quality: 0.9, Options: []advisor.Option{{Kind: "better", Model: "x", Quality: 0.96, SavingsUSD: -1.23456789, SavingsPct: -0.123456}}},
	}
	rows := RowsOf("o", "p", cards, time.Unix(0, 0))
	if len(rows) != 1 || rows[0].UseCase != "d" || rows[0].SavingsUSD != -1.234568 || rows[0].SavingsPct != -0.1235 {
		t.Fatalf("%+v", rows)
	}
}
