// Package shadow is the shadow test of a customer's own model (Phase 5, F14). A background worker replays a small sample of the project's COLLECTED traffic (the
// requests that the model the own model replaces answered) against the own model after the fact, and a judge compares the two answers. Nothing here touches the
// request path: it works from what the collector stored, with the project's eval key, so the calls are billed to the customer's credit like any evaluation, limited
// by a daily cap the operator sets.
package shadow

import (
	"context"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"log/slog"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/evals"
)

// Request is an own-model request that is delivered or live (the parts of own_model_requests the worker needs).
type Request struct {
	ID          string     `json:"id"`
	OrgID       string     `json:"org_id"`
	ProjectID   string     `json:"project_id"`
	Name        string     `json:"name"`    // the model is <name>-v<version>
	Version     int        `json:"version"` // 1 for a first request, 2 for a new version of it, ...
	SourceModel string     `json:"source_model"`
	JudgeModel  string     `json:"judge_model"`
	Status      string     `json:"status"`
	Rate        float64    `json:"shadow_rate"`
	DailyCap    int        `json:"shadow_daily_cap"`
	Cursor      *time.Time `json:"shadow_cursor"` // the newest collected sample already looked at
}

// ModelName is the model the shadow test calls.
func (r Request) ModelName() string {
	v := r.Version
	if v < 1 {
		v = 1 // a row read before versions existed
	}
	return fmt.Sprintf("%s-v%d", r.Name, v)
}

// Sample is one collected request of the replaced model: the conversation (masked) and the answer it gave.
type Sample struct {
	RequestID string
	CreatedAt time.Time
	Messages  json.RawMessage // the conversation up to the answer, as the collector stored it
	Answer    string
}

// Result is one replay: the own model's answer and the judge's comparison with the original answer.
type Result struct {
	OrgID, RequestID, SampleRequestID string
	Question, OriginalAnswer          string
	OwnAnswer                         *string
	Score                             *float64
	Verdict                           string
	Error, JudgeError                 string
	OwnCostUSD, JudgeCostUSD          float64
	LatencyMS                         int
}

// Store is the database side (PostgREST with the service key in production, a fake in tests).
type Store interface {
	Eligible(ctx context.Context) ([]Request, error)
	TodayCount(ctx context.Context, requestID string, dayStart time.Time) (int, error)
	Save(ctx context.Context, r Result) error // idempotent: a repeat of (request, sample) is ignored
	SetCursor(ctx context.Context, requestID string, t time.Time) error
}

// Source reads collected samples of the replaced model, oldest first, newer than `after`.
type Source interface {
	Samples(ctx context.Context, r Request, after time.Time, limit int) ([]Sample, error)
}

// Rubric is what the judge is told. It is the same correctness rubric the quality check (F13) uses.
const Rubric = "Judge whether the answer is factually correct and actually answers what the user asked. If an expected answer is given, the answer should say the same thing (wording may differ). Penalize wrong facts, made-up details and answers that miss the question."

const (
	// LookbackMax is how far back the worker goes for samples: the shadow test is about recent traffic.
	LookbackMax = 48 * time.Hour
	// LookbackStart is where a request with no cursor yet begins.
	LookbackStart = 24 * time.Hour
)

// Sampled says whether this collected request is part of the shadow sample at this rate. A stable hash of the request id, so the same request is always in or out
// and a higher rate only adds requests (it never swaps them), and no state is needed.
func Sampled(sampleRequestID string, rate float64) bool {
	if rate >= 1 {
		return true
	}
	if rate <= 0 {
		return false
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(sampleRequestID))
	return float64(h.Sum32()%100_000) < rate*100_000
}

// Worker runs the shadow tests.
type Worker struct {
	Store     Store
	Source    Source
	Gateway   evals.Gateway // the own model is called as the project's eval key, tagged shadow=<request id>
	Judge     evals.Judge
	Keys      evals.Keys
	Now       func() time.Time
	PerCycle  int // replays per own model per cycle (default 20): the cap spreads over the day instead of burning in the first minute
	MaxTokens int // the longest answer the own model gives (default 1024)
	Log       *slog.Logger
}

func (w *Worker) now() time.Time {
	if w.Now != nil {
		return w.Now().UTC()
	}
	return time.Now().UTC()
}

func (w *Worker) log() *slog.Logger {
	if w.Log != nil {
		return w.Log
	}
	return slog.Default()
}

// Cycle looks at every eligible own model once and returns how many replays it made.
func (w *Worker) Cycle(ctx context.Context) (int, error) {
	reqs, err := w.Store.Eligible(ctx)
	if err != nil {
		return 0, err
	}
	total := 0
	for _, r := range reqs {
		if ctx.Err() != nil {
			break
		}
		n, err := w.one(ctx, r)
		total += n
		if err != nil {
			w.log().Warn("shadow test cycle failed for one own model", "request_id", r.ID, "err", err)
		}
	}
	return total, nil
}

func (w *Worker) one(ctx context.Context, r Request) (int, error) {
	now := w.now()
	dayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	used, err := w.Store.TodayCount(ctx, r.ID, dayStart)
	if err != nil {
		return 0, err
	}
	budget := r.DailyCap - used
	if per := w.perCycle(); budget > per {
		budget = per
	}
	if budget <= 0 {
		return 0, nil // today's cap is used up: the samples wait (they stay in range for 48 hours)
	}
	after := now.Add(-LookbackStart)
	if r.Cursor != nil {
		after = *r.Cursor
	}
	if floor := now.Add(-LookbackMax); after.Before(floor) {
		after = floor
	}
	samples, err := w.Source.Samples(ctx, r, after, 2000)
	if err != nil {
		return 0, err
	}
	secret, err := w.Keys.Secret(ctx, r.OrgID, r.ProjectID)
	if err != nil {
		return 0, err
	}
	done, last := 0, time.Time{}
	for _, s := range samples {
		if done >= budget {
			break // the rest waits for the next cycle (or tomorrow); the cursor stays at the last sample looked at
		}
		if Sampled(s.RequestID, r.Rate) {
			res, fatal := w.replay(ctx, r, s, secret)
			if fatal {
				w.log().Warn("shadow test stopped: the gateway refused the project's key or the credit ran out", "request_id", r.ID)
				break
			}
			if err := w.Store.Save(ctx, res); err != nil {
				return done, err
			}
			done++
		}
		last = s.CreatedAt
	}
	if !last.IsZero() && (r.Cursor == nil || last.After(*r.Cursor)) {
		if err := w.Store.SetCursor(ctx, r.ID, last); err != nil {
			return done, err
		}
	}
	return done, nil
}

func (w *Worker) perCycle() int {
	if w.PerCycle > 0 {
		return w.PerCycle
	}
	return 20
}

// replay sends one collected conversation to the own model and has the judge compare the answer with the original. fatal = the gateway refused the key or the credit
// ran out: nothing is saved for this sample and the job stops (every further call would fail the same way).
func (w *Worker) replay(ctx context.Context, r Request, s Sample, secret string) (Result, bool) {
	res := Result{OrgID: r.OrgID, RequestID: r.ID, SampleRequestID: s.RequestID, Question: clip(lastUser(s.Messages), 2000), OriginalAnswer: clip(s.Answer, 20000)}
	maxTok := w.MaxTokens
	if maxTok <= 0 {
		maxTok = 1024
	}
	reply := w.Gateway.Chat(ctx, secret, r.ID, r.ModelName(), s.Messages, maxTok)
	res.OwnCostUSD, res.LatencyMS = reply.CostUSD, reply.LatencyMS
	if reply.Fatal {
		return res, true
	}
	if reply.Err != "" {
		res.Error = clip(reply.Err, 1000)
		return res, false
	}
	ans := clip(reply.Answer, 20000)
	res.OwnAnswer = &ans
	judgeModel := r.JudgeModel
	if judgeModel == "" {
		judgeModel = r.SourceModel
	}
	orig := s.Answer
	out := w.Judge.Judge(ctx, evals.JudgeInput{
		Run:    evals.Run{ID: r.ID, OrgID: r.OrgID, ProjectID: r.ProjectID, JudgeModel: judgeModel, RubricKind: "correctness", RubricText: Rubric, CompareOriginal: true},
		Item:   evals.Item{ID: s.RequestID, InputMessages: s.Messages, OriginalAnswer: &orig},
		Model:  r.ModelName(),
		Answer: reply.Answer,
	})
	res.JudgeCostUSD = out.CostUSD
	if out.Err != "" {
		res.JudgeError = clip(out.Err, 1000)
		return res, false
	}
	res.Score, res.Verdict = out.Score, out.Verdict
	return res, false
}

// lastUser is the last user message of a stored conversation (what to show as the question).
func lastUser(raw json.RawMessage) string {
	var msgs []struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(raw, &msgs) != nil {
		return ""
	}
	for i := len(msgs) - 1; i >= 0; i-- {
		if msgs[i].Role != "user" {
			continue
		}
		var s string
		if json.Unmarshal(msgs[i].Content, &s) == nil {
			return strings.TrimSpace(s)
		}
		return strings.TrimSpace(string(msgs[i].Content))
	}
	return ""
}

func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}
