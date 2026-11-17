package monitor

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/evals"
)

// Runner processes due monitors.
type Runner struct {
	Store  Store
	Scores Scores
	Judge  Judge
	Log    *slog.Logger
	Now    func() time.Time

	Lookback    time.Duration // log rows can arrive a little late: each cycle re-reads this much before the cursor (default 2 min)
	Delay       time.Duration // ...and ignores the newest few seconds, which may still be arriving (default 5 s)
	Batch       int           // most requests judged per cycle per monitor (default 200)
	Concurrency int           // judge calls in flight at once (default 4)
}

func (r *Runner) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}

func orDur(d, def time.Duration) time.Duration {
	if d > 0 {
		return d
	}
	return def
}

func orInt(n, def int) int {
	if n > 0 {
		return n
	}
	return def
}

func clipText(s string, n int) string {
	s = strings.ToValidUTF8(s, "")
	if len(s) > n {
		s = strings.ToValidUTF8(s[:n], "")
	}
	return s
}

// dayStart is the start of the UTC day containing t.
func dayStart(t time.Time) time.Time {
	u := t.UTC()
	return time.Date(u.Year(), u.Month(), u.Day(), 0, 0, 0, 0, time.UTC)
}

// Process runs one cycle of one monitor and writes the outcome back. A returned error means the databases could not be reached; the
// monitor keeps its cursor and its lease runs out, so it is tried again.
func (r *Runner) Process(ctx context.Context, m Monitor) error {
	log := r.Log
	if log == nil {
		log = slog.Default()
	}
	log = log.With("monitor", m.ID, "org", m.OrgID)
	now := r.now()
	to := now.Add(-orDur(r.Delay, 5*time.Second))
	from := m.ScanCursor.Add(-orDur(r.Lookback, 2*time.Minute))
	if !m.CreatedAt.IsZero() && from.Before(m.CreatedAt) {
		from = m.CreatedAt // the look-back never reaches before the monitor existed: no back-fill
	}
	if !to.After(m.ScanCursor) { // nothing new yet
		return r.Store.Finish(ctx, m.ID, Outcome{Cursor: m.ScanCursor, Status: "ok", Note: ""})
	}

	stored, err := r.Store.BodiesStored(ctx, m.OrgID)
	if err != nil {
		return err
	}
	if !stored {
		return r.Store.Finish(ctx, m.ID, Outcome{Cursor: to, Status: "no_bodies", Note: "Prompts and answers are not stored, so nothing can be judged. Turn on “Store prompt and response bodies” in Settings."})
	}
	spent, err := r.Scores.SpentToday(ctx, m, dayStart(now))
	if err != nil {
		return err
	}
	if spent >= m.DailyBudgetUSD {
		return r.Store.Finish(ctx, m.ID, Outcome{Cursor: to, Status: "paused_budget", Note: fmt.Sprintf("The daily budget of $%.4f is used up. Judging resumes tomorrow (UTC).", m.DailyBudgetUSD)})
	}

	batch := orInt(r.Batch, 200)
	cands, err := r.Scores.Candidates(ctx, m, from, to, batch)
	if err != nil {
		return err
	}
	cursor := to
	if len(cands) >= batch { // a full batch: carry on from where it ended instead of skipping the rest of the window
		cursor = cands[len(cands)-1].CreatedAt
		if !cursor.After(m.ScanCursor) {
			cursor = to
		}
	}

	var mu sync.Mutex
	scores := make([]Score, 0, len(cands))
	paused := false
	run := evals.Run{ID: m.ID, OrgID: m.OrgID, ProjectID: m.ProjectID, JudgeModel: m.JudgeModel, RubricText: m.RubricText, CompareOriginal: false}
	sem := make(chan struct{}, orInt(r.Concurrency, 4))
	var wg sync.WaitGroup
	for _, c := range cands {
		row := Score{MonitorID: m.ID, OrgID: m.OrgID, ProjectID: m.ProjectID, RequestID: c.RequestID, CreatedAt: c.CreatedAt.UTC().Format("2006-01-02 15:04:05.000"),
			Model: c.Model, Agent: c.Agent, UseCase: c.UseCase, JudgeModel: m.JudgeModel}
		msgs, answer, ok := Extract(c.API, c.RequestBody, c.ResponseBody)
		if !ok {
			row.Error = "not plain-text chat: not judged"
			mu.Lock()
			scores = append(scores, row)
			mu.Unlock()
			continue
		}
		mu.Lock()
		over := spent >= m.DailyBudgetUSD
		if over {
			paused = true
		}
		mu.Unlock()
		if over {
			break // the rest of this batch stays unjudged: sampling resumes with tomorrow's budget
		}
		sem <- struct{}{}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			out := r.Judge.Judge(ctx, evals.JudgeInput{Run: run, Item: evals.Item{ID: c.RequestID, InputMessages: msgs}, Model: c.Model, Answer: answer})
			row.JudgeCostUSD = out.CostUSD
			if out.Err != "" {
				row.Error = clipText(out.Err, 500)
			} else {
				row.Score = out.Score
				row.Reason = clipText(out.Reason, 1000)
			}
			mu.Lock()
			spent += out.CostUSD
			scores = append(scores, row)
			mu.Unlock()
		}()
	}
	wg.Wait()
	if len(scores) > 0 {
		if err := r.Scores.Save(ctx, scores); err != nil {
			return err
		}
	}
	judged := 0
	for _, s := range scores {
		if s.Score != nil {
			judged++
		}
	}
	oc := Outcome{Cursor: cursor, Status: "ok", Note: fmt.Sprintf("Last cycle: %d of %d sampled requests scored.", judged, len(cands))}
	if paused || spent >= m.DailyBudgetUSD {
		oc.Status, oc.Note = "paused_budget", fmt.Sprintf("The daily budget of $%.4f is used up. Judging resumes tomorrow (UTC).", m.DailyBudgetUSD)
	}
	log.Info("monitor cycle", "sampled", len(cands), "scored", judged, "spent_today", spent, "status", oc.Status)
	return r.Store.Finish(ctx, m.ID, oc)
}

// Drain claims and processes due monitors until none is due, running each monitor at most ONCE per call (a monitor that finishes
// quickly can be due again at once; claiming it a second time is undone). Used by `monitorworker once`, the poll loop and tests.
func (r *Runner) Drain(ctx context.Context) (int, error) {
	n := 0
	seen := map[string]bool{}
	for ctx.Err() == nil {
		m, err := r.Store.Claim(ctx)
		if err != nil {
			return n, err
		}
		if m == nil {
			return n, nil
		}
		if seen[m.ID] {
			return n, r.Store.Release(ctx, m.ID)
		}
		seen[m.ID] = true
		if err := r.Process(ctx, *m); err != nil {
			return n, err
		}
		n++
	}
	return n, ctx.Err()
}
