package evals

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
)

// Runner processes claimed runs.
type Runner struct {
	Store   Store
	Gateway Gateway
	Keys    Keys
	Judge   Judge // nil = no judging (answers only)
	Log     *slog.Logger
	// MaxTokens bounds each candidate answer (default 1024).
	MaxTokens int
}

func (r *Runner) maxTokens() int {
	if r.MaxTokens > 0 {
		return r.MaxTokens
	}
	return 1024
}

func key(item, model string) string { return item + "|" + model }

// Process runs one claimed run to its end: done, cancelled (the user asked), or failed (cost cap, fatal gateway error). Results
// stored so far are always kept. A returned error means the worker could not even talk to the database; the run is left as it is
// and will be picked up again when its heartbeat goes stale.
func (r *Runner) Process(ctx context.Context, run Run) error {
	log := r.Log
	if log == nil {
		log = slog.Default()
	}
	log = log.With("run", run.ID, "org", run.OrgID)
	secret, err := r.Keys.Secret(ctx, run.OrgID, run.ProjectID)
	if err != nil {
		return r.Store.Finish(ctx, run.ID, "failed", "Could not prepare the evaluation key: "+err.Error(), run.ProgressDone, Totals{})
	}
	items, err := r.Store.Items(ctx, run)
	if err != nil {
		return err
	}
	existing, err := r.Store.Existing(ctx, run.ID)
	if err != nil {
		return err
	}
	done := map[string]bool{}
	var t Totals
	for _, e := range existing { // resume: what is already stored counts, and is never redone
		done[key(e.ItemID, e.Model)] = true
		t.CostUSD += e.CostUSD
		t.JudgeCostUSD += e.JudgeCostUSD
		t.PromptTokens += e.PromptTokens
		t.CompletionTokens += e.CompletionTokens
		if e.Error != nil {
			t.Errors++
		}
		if e.JudgeError != nil {
			t.JudgeErrors++
		}
	}
	nDone := len(done)
	log.Info("eval run started", "items", len(items), "candidates", len(run.Candidates), "already_done", nDone)

	for _, it := range items {
		st, err := r.Store.State(ctx, run.ID)
		if err != nil {
			return err
		}
		if st.Status != "running" {
			log.Warn("run is no longer running; stopping", "status", st.Status)
			return nil // someone else finished it (e.g. a stale-claim race)
		}
		if st.CancelRequested {
			return r.Store.Finish(ctx, run.ID, "cancelled", "", nDone, t)
		}
		if run.MaxCostUSD != nil && t.CostUSD+t.JudgeCostUSD >= *run.MaxCostUSD {
			return r.Store.Finish(ctx, run.ID, "failed", fmt.Sprintf("Stopped: the cost cap of $%.4f was reached. Results so far are kept.", *run.MaxCostUSD), nDone, t)
		}
		var todo []string
		for _, m := range run.Candidates {
			if !done[key(it.ID, m)] {
				todo = append(todo, m)
			}
		}
		if len(todo) > 0 {
			results := r.answer(ctx, run, it, todo, secret)
			var fatal string
			for _, rr := range results {
				if rr.reply.Fatal {
					fatal = rr.reply.Err
					continue
				}
				res := r.build(ctx, run, it, rr)
				if err := r.Store.Save(ctx, res); err != nil {
					return err
				}
				done[key(it.ID, rr.model)] = true
				nDone++
				t.CostUSD += res.CostUSD
				t.JudgeCostUSD += res.JudgeCostUSD
				t.PromptTokens += res.PromptTokens
				t.CompletionTokens += res.CompletionTokens
				if res.Error != nil {
					t.Errors++
				}
				if res.JudgeError != nil {
					t.JudgeErrors++
				}
			}
			if fatal != "" {
				return r.Store.Finish(ctx, run.ID, "failed", "Stopped: "+fatal, nDone, t)
			}
		}
		if err := r.Store.Progress(ctx, run.ID, nDone, t); err != nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
	return r.Store.Finish(ctx, run.ID, "done", "", nDone, t)
}

type modelReply struct {
	model string
	reply Reply
}

// answer asks every candidate that still owes an answer for this item, in parallel.
func (r *Runner) answer(ctx context.Context, run Run, it Item, models []string, secret string) []modelReply {
	out := make([]modelReply, len(models))
	var wg sync.WaitGroup
	for i, m := range models {
		wg.Add(1)
		go func() {
			defer wg.Done()
			out[i] = modelReply{model: m, reply: r.Gateway.Chat(ctx, secret, run.ID, m, it.InputMessages, r.maxTokens())}
		}()
	}
	wg.Wait()
	return out
}

func strp(s string) *string { return &s }

// build turns a reply (and the judge's verdict, when there is a judge) into the row to store.
func (r *Runner) build(ctx context.Context, run Run, it Item, rr modelReply) Result {
	res := Result{OrgID: run.OrgID, RunID: run.ID, ItemID: it.ID, Model: rr.model, CostUSD: rr.reply.CostUSD, PromptTokens: rr.reply.PromptTokens,
		CompletionTokens: rr.reply.CompletionTokens, LatencyMS: rr.reply.LatencyMS}
	if rr.reply.RequestID != "" {
		res.RequestID = strp(rr.reply.RequestID)
	}
	if rr.reply.Err != "" {
		res.Error = strp(clip(rr.reply.Err, 2000))
		return res
	}
	res.Answer = strp(clip(rr.reply.Answer, 100000))
	if r.Judge != nil {
		j := r.Judge.Judge(ctx, JudgeInput{Run: run, Item: it, Model: rr.model, Answer: rr.reply.Answer})
		res.JudgeCostUSD = j.CostUSD
		if j.Err != "" {
			res.JudgeError = strp(clip(j.Err, 2000))
		} else {
			res.Score = j.Score
			if j.Reason != "" {
				res.Reason = strp(clip(j.Reason, 4000))
			}
			if j.Verdict != "" {
				res.Verdict = strp(j.Verdict)
			}
		}
	}
	return res
}

func clip(s string, n int) string {
	s = strings.ToValidUTF8(s, "")
	if len(s) > n {
		s = s[:n]
		s = strings.ToValidUTF8(s, "")
	}
	return s
}

// ErrNothing is returned by Drain when the queue is empty.
var ErrNothing = errors.New("no claimable run")

// Drain claims and processes runs until none is claimable (used by `evalworker once` and tests). It returns how many it processed.
func (r *Runner) Drain(ctx context.Context) (int, error) {
	n := 0
	for ctx.Err() == nil {
		run, err := r.Store.Claim(ctx)
		if err != nil {
			return n, err
		}
		if run == nil {
			return n, nil
		}
		if err := r.Process(ctx, *run); err != nil {
			return n, err
		}
		n++
	}
	return n, ctx.Err()
}
