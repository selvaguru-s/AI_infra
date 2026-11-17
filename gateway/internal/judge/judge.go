// Package judge scores candidate answers for evaluation runs (module 3.9c, decision D7). The judge is an ordinary chat model, reached
// through the gateway as the project's `eval` key, so its calls are billed, limited and logged like any traffic (tagged eval_run).
//
// It asks for ONE strict JSON object: {"score": 0..1, "reason": "...", "verdict": "win|tie|loss"}. The verdict (candidate vs the
// logged answer) is requested only when the run compares with the original and the item has one. A reply that is not usable JSON is
// retried ONCE with a sterner reminder; if that fails too the item records a judge error and keeps its answer. Both calls are paid.
package judge

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"

	"github.com/selva/ai-gateway/gateway/internal/evals"
)

// Judge implements evals.Judge.
type Judge struct {
	Gateway   evals.Gateway // use a gateway client with temperature 0 for repeatable scores
	Keys      evals.Keys
	MaxTokens int // reply cap (default 400)

	mu      sync.Mutex
	secrets map[string]string // project id -> eval key secret (the key never changes during a worker's life)
}

func (j *Judge) secret(ctx context.Context, orgID, projectID string) (string, error) {
	j.mu.Lock()
	s, ok := j.secrets[projectID]
	j.mu.Unlock()
	if ok {
		return s, nil
	}
	s, err := j.Keys.Secret(ctx, orgID, projectID)
	if err != nil {
		return "", err
	}
	j.mu.Lock()
	if j.secrets == nil {
		j.secrets = map[string]string{}
	}
	j.secrets[projectID] = s
	j.mu.Unlock()
	return s, nil
}

func (j *Judge) maxTokens() int {
	if j.MaxTokens > 0 {
		return j.MaxTokens
	}
	return 400
}

// Judge scores one candidate answer.
func (j *Judge) Judge(ctx context.Context, in evals.JudgeInput) evals.JudgeOutput {
	secret, err := j.secret(ctx, in.Run.OrgID, in.Run.ProjectID)
	if err != nil {
		return evals.JudgeOutput{Err: "could not prepare the judge key: " + err.Error()}
	}
	wantVerdict := in.Run.CompareOriginal && in.Item.OriginalAnswer != nil && *in.Item.OriginalAnswer != ""
	system, user := Prompt(in, wantVerdict)
	var cost float64
	var lastProblem string
	for attempt := 0; attempt < 2; attempt++ {
		u := user
		if attempt == 1 {
			u += RetryReminder(wantVerdict)
		}
		msgs, _ := json.Marshal([]map[string]string{{"role": "system", "content": system}, {"role": "user", "content": u}})
		rep := j.Gateway.Chat(ctx, secret, in.Run.ID, in.Run.JudgeModel, msgs, j.maxTokens())
		cost += rep.CostUSD
		if rep.Err != "" {
			return evals.JudgeOutput{CostUSD: cost, Err: "the judge call failed: " + rep.Err}
		}
		v, err := Parse(rep.Answer, wantVerdict)
		if err == nil {
			score := v.Score
			return evals.JudgeOutput{Score: &score, Reason: v.Reason, Verdict: v.Verdict, CostUSD: cost}
		}
		lastProblem = err.Error()
	}
	return evals.JudgeOutput{CostUSD: cost, Err: fmt.Sprintf("the judge's reply was not usable twice: %s", lastProblem)}
}
