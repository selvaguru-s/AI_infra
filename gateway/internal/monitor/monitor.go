// Package monitor runs live quality monitors (module 3.10a). A monitor samples a small, repeatable share of a project's REAL traffic,
// has a judge model score each sampled answer against the monitor's rubric, and records the scores in ClickHouse
// (gateway.quality_scores) so quality can be followed over time (3.10b).
//
// How a cycle works (Runner.Process, one monitor):
//   - it looks at the window since the monitor's scan cursor (with a small look-back for log rows that arrive late), up to a few
//     seconds ago; nothing from before the monitor was created is ever judged (no back-fill);
//   - the sample is chosen by a hash of (request id, the monitor's seed) below the sample rate: stateless, repeatable, and the share
//     judged is the sample rate;
//   - requests already scored by this monitor are skipped, so the look-back and restarts never judge anything twice;
//   - judging stops for the UTC day when the monitor's daily budget is spent (the row of a failed judge call still counts its cost);
//   - prompts and answers are read from stored bodies, so the organization must keep "Store prompt and response bodies" on.
package monitor

import (
	"context"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/evals"
)

// Monitor is a row of public.quality_monitors (the parts the worker needs).
type Monitor struct {
	ID             string    `json:"id"`
	OrgID          string    `json:"org_id"`
	ProjectID      string    `json:"project_id"`
	Name           string    `json:"name"`
	SampleRate     float64   `json:"sample_rate"`
	Model          *string   `json:"model"`
	Agent          *string   `json:"agent"`
	Tag            *string   `json:"tag"`
	RubricKind     string    `json:"rubric_kind"`
	RubricText     string    `json:"rubric_text"`
	JudgeModel     string    `json:"judge_model"`
	DailyBudgetUSD float64   `json:"daily_budget_usd"`
	Seed           int64     `json:"seed"`
	ScanCursor     time.Time `json:"scan_cursor"`
	CreatedAt      time.Time `json:"created_at"` // nothing from before this is ever judged
}

// Candidate is a logged request chosen for judging, with its stored bodies.
type Candidate struct {
	RequestID    string
	CreatedAt    time.Time
	Model        string
	Agent        string
	UseCase      string
	API          string
	RequestBody  string
	ResponseBody string
}

// Score is one row of gateway.quality_scores.
type Score struct {
	MonitorID    string   `json:"monitor_id"`
	OrgID        string   `json:"org_id"`
	ProjectID    string   `json:"project_id"`
	RequestID    string   `json:"request_id"`
	CreatedAt    string   `json:"created_at"`
	Model        string   `json:"model"`
	Agent        string   `json:"agent"`
	UseCase      string   `json:"use_case"`
	Score        *float64 `json:"score"`
	Reason       string   `json:"reason"`
	JudgeModel   string   `json:"judge_model"`
	JudgeCostUSD float64  `json:"judge_cost_usd"`
	Error        string   `json:"error"`
}

// Outcome is what a cycle writes back to the monitor row.
type Outcome struct {
	Cursor time.Time
	Status string // ok | paused_budget | no_bodies | error
	Note   string
}

// Store is the Postgres side (PostgREST with the service key in production).
type Store interface {
	Claim(ctx context.Context) (*Monitor, error) // nil, nil = nothing is due
	BodiesStored(ctx context.Context, orgID string) (bool, error)
	Finish(ctx context.Context, monitorID string, o Outcome) error
	Release(ctx context.Context, monitorID string) error // gives a claimed monitor back untouched (the lease only)
}

// Scores is the ClickHouse side.
type Scores interface {
	Candidates(ctx context.Context, m Monitor, from, to time.Time, limit int) ([]Candidate, error)
	SpentToday(ctx context.Context, m Monitor, dayStart time.Time) (float64, error)
	Save(ctx context.Context, rows []Score) error
}

// SampleThreshold is the hash cut-off for a sample rate: a request is sampled when hash(request id, seed) % 1,000,000 < threshold.
func SampleThreshold(rate float64) uint64 {
	if rate >= 1 {
		return 1_000_000
	}
	if rate <= 0 {
		return 0
	}
	return uint64(rate*1_000_000 + 0.5)
}

// Judge is what scores an answer (the evaluation judge from module 3.9c is reused).
type Judge = evals.Judge
