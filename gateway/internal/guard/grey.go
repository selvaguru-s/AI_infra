package guard

import (
	"context"
	"encoding/json"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"
)

// The grey-zone second opinion (Phase 4, G18). A model guardrail in "Watch only" mode records a finding when the score reaches the project's threshold. A
// finding that scored BELOW the default refusal threshold is a grey case: sure enough to record, not sure enough to be trusted on its own. When the
// organization switched the second opinion on, the chunk of text that scored so is handed to a worker that asks an LLM (through the gateway, as the
// organization's own system key, within a daily budget) whether it looks like a real finding. The worker only ADDS a second-opinion row to the review
// queue; nothing is refused or changed.
//
//	gateway sink (background)  --JudgeQueue.Put-->  Redis stream gw:secjudge (capped, entries older than 15 minutes are trimmed)  --securityjudgeworker-->  gw:security
//
// The text is in Redis only until the worker has read it (the entry is deleted after it is handled) and never longer than JudgeTTL.

// GreyCase is one borderline chunk with its text. Not serialized into logs or events.
type GreyCase struct {
	Guardrail string
	Label     string
	Stage     string
	Score     float64
	Text      string
}

// JudgeJob is what travels through the queue: who and what, and the chunk to read (at most MaxJudgeChars characters).
type JudgeJob struct {
	RequestID string  `json:"request_id"`
	OrgID     string  `json:"org_id"`
	ProjectID string  `json:"project_id"`
	KeyID     string  `json:"key_id"`
	API       string  `json:"api"`
	Model     string  `json:"model,omitempty"`
	Guardrail string  `json:"guardrail"`
	Label     string  `json:"label"`
	Stage     string  `json:"stage"`
	Score     float64 `json:"score"`
	Text      string  `json:"text"`
}

const (
	JudgeStream   = "gw:secjudge"
	JudgeGroup    = "securityjudges"
	JudgeTTL      = 15 * time.Minute // an entry nobody read in this time is dropped (the second opinion is not worth a late, stale answer)
	judgeMaxLen   = 2000
	MaxJudgeChars = 2000
)

// JudgeQueue puts grey cases on the stream. Put never blocks a request: it runs in the security sink's background workers.
type JudgeQueue struct {
	RDB *redis.Client
	Now func() time.Time
}

// Put queues one job. It reports whether it was queued; an error is returned so the caller can count it, never so a request fails.
func (q *JudgeQueue) Put(ctx context.Context, j JudgeJob) error {
	if len([]rune(j.Text)) > MaxJudgeChars {
		j.Text = string([]rune(j.Text)[:MaxJudgeChars])
	}
	b, err := json.Marshal(j)
	if err != nil {
		return err
	}
	now := time.Now
	if q.Now != nil {
		now = q.Now
	}
	return q.RDB.XAdd(ctx, &redis.XAddArgs{Stream: JudgeStream, MaxLen: judgeMaxLen, Approx: true, MinID: minID(now().Add(-JudgeTTL)), Values: map[string]any{"job": string(b)}}).Err()
}

// minID is the stream id of a moment: entries older than it are trimmed.
func minID(t time.Time) string { return strconv.FormatInt(t.UnixMilli(), 10) + "-0" }
