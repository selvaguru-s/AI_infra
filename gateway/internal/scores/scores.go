// Package scores computes how good each model is at each kind of task for each organization (module 3.12a). It reads the tenant's own
// judged results from three places and blends them with our baseline using the spec's formula
//
//	Q = (n * Q_tenant + k * Q_global) / (n + k),  k = 50
//
// so a new tenant starts from the baseline and an established tenant's own data takes over (50 samples = half and half).
//
// Sources, all scored 0..1 and weighted one per sample:
//   - monitors: the judge scores of live traffic (ClickHouse gateway.quality_scores; the task is the request's use case);
//   - evaluations: judge scores of eval results (the latest result per item and model; the task is the use case of the request the
//     item was sampled from, or `general` for uploaded items);
//   - feedback: thumbs up/down and numeric scores on requests (the model and task come from the request log).
//
// Every sample counts toward its own task AND toward `general` (all tasks), so there is always a model-wide number too. The tenant's
// rows are replaced as a whole on each run, so the table always equals what the latest run computed.
package scores

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sort"
)

// K is the weight of the baseline in the blend (the spec's k).
const K = 50

// General is the task that collects every sample of a model, whatever the task.
const General = "general"

// Tasks are the labels a score can be for (the classifier's labels plus General); anything else is stored as "other".
var Tasks = map[string]bool{"general": true, "tool_use": true, "vision": true, "extraction": true, "classification": true, "code": true, "creative": true,
	"qa": true, "reasoning": true, "rewriting": true, "summarization": true, "translation": true, "other": true}

// Blend is the spec's formula. With no tenant data it is the baseline, with no baseline it is the tenant's own average.
func Blend(n int, qTenant float64, qGlobal *float64, k int) float64 {
	if n <= 0 {
		if qGlobal != nil {
			return *qGlobal
		}
		return qTenant
	}
	if qGlobal == nil {
		return qTenant
	}
	return (float64(n)*qTenant + float64(k)**qGlobal) / float64(n+k)
}

// Stat is an aggregate of scored samples from one source: n samples whose scores add up to Sum.
type Stat struct {
	Org, Model, Task, Source string
	N                        int
	Sum                      float64
}

// Row is what is stored for one (model, task) of one organization.
type Row struct {
	Model         string         `json:"model"`
	Task          string         `json:"task"`
	Quality       float64        `json:"quality"`
	TenantQuality float64        `json:"tenant_quality"`
	Samples       int            `json:"samples"`
	Sources       map[string]int `json:"sources"`
}

// Baseline looks up our global score: the model's score for the task, else its `general` score, else none.
type Baseline map[[2]string]float64

func (b Baseline) For(model, task string) *float64 {
	if v, ok := b[[2]string{model, task}]; ok {
		return &v
	}
	if v, ok := b[[2]string{model, General}]; ok {
		return &v
	}
	return nil
}

func round4(v float64) float64 { return math.Round(v*10000) / 10000 }

// Compute turns the sources' stats into each organization's rows. Every stat counts toward its task and toward General.
func Compute(stats []Stat, base Baseline) map[string][]Row {
	type key struct{ org, model, task string }
	type acc struct {
		n       int
		sum     float64
		sources map[string]int
	}
	by := map[key]*acc{}
	add := func(s Stat, task string) {
		k := key{s.Org, s.Model, task}
		a := by[k]
		if a == nil {
			a = &acc{sources: map[string]int{}}
			by[k] = a
		}
		a.n += s.N
		a.sum += s.Sum
		a.sources[s.Source] += s.N
	}
	for _, s := range stats {
		if s.N <= 0 || s.Org == "" || s.Model == "" || math.IsNaN(s.Sum) {
			continue
		}
		task := s.Task
		if task == "" {
			task = General
		} else if !Tasks[task] {
			task = "other"
		}
		add(s, task)
		if task != General {
			add(s, General)
		}
	}
	out := map[string][]Row{}
	for k, a := range by {
		tq := a.sum / float64(a.n)
		out[k.org] = append(out[k.org], Row{Model: k.model, Task: k.task, Quality: round4(Blend(a.n, tq, base.For(k.model, k.task), K)), TenantQuality: round4(tq), Samples: a.n, Sources: a.sources})
	}
	for _, rows := range out {
		sort.Slice(rows, func(i, j int) bool {
			if rows[i].Model != rows[j].Model {
				return rows[i].Model < rows[j].Model
			}
			return rows[i].Task < rows[j].Task
		})
	}
	return out
}

// Source yields stats from one place. A failing source fails the run: publishing scores computed from a partial picture would
// silently shift every blend.
type Source interface {
	Name() string
	Stats(ctx context.Context) ([]Stat, error)
}

// ErrOrgGone is what Replace returns for an organization that no longer exists (the request log outlives deleted organizations).
var ErrOrgGone = errors.New("organization no longer exists")

// Store is the Postgres side.
type Store interface {
	Baseline(ctx context.Context) (Baseline, error)
	Orgs(ctx context.Context) ([]string, error)                // organizations that currently have score rows
	Replace(ctx context.Context, org string, rows []Row) error // one call per organization
}

// Run computes every organization's rows and replaces them. Organizations that had rows but no longer have data are cleared.
func Run(ctx context.Context, st Store, sources []Source) (orgs int, rows int, err error) {
	base, err := st.Baseline(ctx)
	if err != nil {
		return 0, 0, err
	}
	var all []Stat
	for _, s := range sources {
		got, err := s.Stats(ctx)
		if err != nil {
			return 0, 0, err
		}
		all = append(all, got...)
	}
	computed := Compute(all, base)
	existing, err := st.Orgs(ctx)
	if err != nil {
		return 0, 0, err
	}
	// One organization failing (a database error) must not keep the others from getting their scores: every organization is attempted
	// and the run reports the failures at the end. A deleted organization is skipped silently.
	var failed []error
	replace := func(org string, rs []Row) bool {
		err := st.Replace(ctx, org, rs)
		if errors.Is(err, ErrOrgGone) {
			return false
		}
		if err != nil {
			failed = append(failed, fmt.Errorf("organization %s: %w", org, err))
			return false
		}
		return true
	}
	for _, o := range existing {
		if _, ok := computed[o]; !ok {
			replace(o, nil)
		}
	}
	for org, rs := range computed {
		if replace(org, rs) {
			orgs++
			rows += len(rs)
		}
	}
	if len(failed) > 0 {
		return orgs, rows, errors.Join(failed...)
	}
	return orgs, rows, nil
}
