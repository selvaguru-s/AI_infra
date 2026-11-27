// Package evals runs evaluation runs (module 3.9b): every included item of a dataset goes to each candidate model through the NORMAL
// gateway path (the project's `eval` system key: billed, limited and logged like any traffic, tagged eval_run=<id>), and the answers
// are stored for judging (3.9c). The package is crash-safe: results are unique per (run, item, model), so a worker that died can be
// replaced and carries on without redoing or duplicating anything.
package evals

import (
	"context"
	"encoding/json"
)

// Run is a row of public.eval_runs (the parts the worker needs).
type Run struct {
	ID              string   `json:"id"`
	OrgID           string   `json:"org_id"`
	ProjectID       string   `json:"project_id"`
	DatasetID       string   `json:"dataset_id"`
	Candidates      []string `json:"candidates"`
	JudgeModel      string   `json:"judge_model"`
	RubricKind      string   `json:"rubric_kind"`
	RubricText      string   `json:"rubric_text"`
	CompareOriginal bool     `json:"compare_original"`
	HeldOutOnly     bool     `json:"held_out_only"` // score only the items held back for testing (an own model's quality check: the rest is what it was trained on)
	MaxCostUSD      *float64 `json:"max_cost_usd"`
	ProgressTotal   int      `json:"progress_total"`
	ProgressDone    int      `json:"progress_done"`
	CancelRequested bool     `json:"cancel_requested"`
	Status          string   `json:"status"`
}

// Item is an included dataset item.
type Item struct {
	ID             string          `json:"id"`
	InputMessages  json.RawMessage `json:"input_messages"`
	OriginalAnswer *string         `json:"original_answer"`
	ExpectedAnswer *string         `json:"expected_answer"`
}

// Result is one candidate's answer to one item (a row of public.eval_results).
type Result struct {
	OrgID            string   `json:"org_id"`
	RunID            string   `json:"run_id"`
	ItemID           string   `json:"item_id"`
	Model            string   `json:"model"`
	Answer           *string  `json:"answer"`
	Score            *float64 `json:"score"`
	Reason           *string  `json:"reason"`
	Verdict          *string  `json:"verdict"`
	Error            *string  `json:"error"`
	JudgeError       *string  `json:"judge_error"`
	CostUSD          float64  `json:"cost_usd"`
	JudgeCostUSD     float64  `json:"judge_cost_usd"`
	PromptTokens     int      `json:"prompt_tokens"`
	CompletionTokens int      `json:"completion_tokens"`
	LatencyMS        int      `json:"latency_ms"`
	RequestID        *string  `json:"request_id"`
}

// Existing is what an earlier (crashed or cancelled) pass already stored, used to resume without repeating work.
type Existing struct {
	ItemID           string  `json:"item_id"`
	Model            string  `json:"model"`
	CostUSD          float64 `json:"cost_usd"`
	JudgeCostUSD     float64 `json:"judge_cost_usd"`
	PromptTokens     int     `json:"prompt_tokens"`
	CompletionTokens int     `json:"completion_tokens"`
	Error            *string `json:"error"`
	JudgeError       *string `json:"judge_error"`
}

// Totals is the run summary kept in eval_runs.totals.
type Totals struct {
	CostUSD          float64 `json:"cost_usd"`
	JudgeCostUSD     float64 `json:"judge_cost_usd"`
	PromptTokens     int     `json:"prompt_tokens"`
	CompletionTokens int     `json:"completion_tokens"`
	Errors           int     `json:"errors"`
	JudgeErrors      int     `json:"judge_errors"`
}

type RunState struct {
	Status          string `json:"status"`
	CancelRequested bool   `json:"cancel_requested"`
}

// Store is the database side (PostgREST with the service key in production, a fake in tests).
type Store interface {
	Claim(ctx context.Context) (*Run, error) // nil, nil = nothing to do
	Items(ctx context.Context, run Run) ([]Item, error)
	Existing(ctx context.Context, runID string) ([]Existing, error)
	State(ctx context.Context, runID string) (RunState, error)
	Save(ctx context.Context, r Result) error // idempotent: a repeat of (run, item, model) is ignored
	Progress(ctx context.Context, runID string, done int, t Totals) error // also the heartbeat
	Finish(ctx context.Context, runID, status, errMsg string, done int, t Totals) error
}

// Reply is one call to the gateway.
type Reply struct {
	Status           int
	Answer           string
	PromptTokens     int
	CompletionTokens int
	CostUSD          float64
	LatencyMS        int
	RequestID        string
	Err              string // set when the call failed (after retries)
	Fatal            bool   // the whole run cannot continue (bad key, no credit): stop instead of failing every item
}

// Gateway sends one chat request as the project's eval key.
type Gateway interface {
	Chat(ctx context.Context, secret, runID, model string, messages json.RawMessage, maxTokens int) Reply
}

// Keys returns the project's eval key secret (created if missing).
type Keys interface {
	Secret(ctx context.Context, orgID, projectID string) (string, error)
}

// JudgeInput is what the judge (3.9c) sees for one candidate answer.
type JudgeInput struct {
	Run    Run
	Item   Item
	Model  string
	Answer string
}

// JudgeOutput is the judge's verdict. Err is set when the reply was unusable even after a retry.
type JudgeOutput struct {
	Score   *float64
	Reason  string
	Verdict string // win | tie | loss against the original answer ("" when not compared)
	CostUSD float64
	Err     string
}

// Judge scores answers. nil in the runner = answers are stored unjudged.
type Judge interface {
	Judge(ctx context.Context, in JudgeInput) JudgeOutput
}
