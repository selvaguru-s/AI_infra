package shadow

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

// PostgREST is the Store over Supabase with the service key.
type PostgREST struct {
	URL, ServiceKey string
	HC              *http.Client
}

func (p *PostgREST) do(ctx context.Context, method, path string, body any, prefer string, out any) error {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(p.URL, "/")+"/rest/v1/"+path, rd)
	if err != nil {
		return err
	}
	req.Header.Set("apikey", p.ServiceKey)
	req.Header.Set("Authorization", "Bearer "+p.ServiceKey)
	req.Header.Set("Content-Type", "application/json")
	if prefer != "" {
		req.Header.Set("Prefer", prefer)
	}
	hc := p.HC
	if hc == nil {
		hc = &http.Client{Timeout: 30 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("supabase %s %s: %d %.200s", method, strings.SplitN(path, "?", 2)[0], resp.StatusCode, raw)
	}
	if out != nil && len(raw) > 0 {
		return json.Unmarshal(raw, out)
	}
	return nil
}

// Eligible: own models that are delivered or live, with the shadow test switched on.
func (p *PostgREST) Eligible(ctx context.Context) ([]Request, error) {
	var rows []Request
	q := "own_model_requests?status=in.(delivered,live)&shadow_enabled=eq.true&select=id,org_id,project_id,name,version,source_model,judge_model,status,shadow_rate,shadow_daily_cap,shadow_cursor&order=created_at&limit=500"
	return rows, p.do(ctx, http.MethodGet, q, nil, "", &rows)
}

func (p *PostgREST) TodayCount(ctx context.Context, requestID string, dayStart time.Time) (int, error) {
	var rows []struct{}
	q := "own_model_shadow_results?request_id=eq." + url.QueryEscape(requestID) + "&created_at=gte." + url.QueryEscape(dayStart.UTC().Format(time.RFC3339)) + "&select=id&limit=5001"
	err := p.do(ctx, http.MethodGet, q, nil, "", &rows)
	return len(rows), err
}

func (p *PostgREST) Save(ctx context.Context, r Result) error {
	row := map[string]any{
		"org_id": r.OrgID, "request_id": r.RequestID, "sample_request_id": r.SampleRequestID, "question": r.Question, "original_answer": r.OriginalAnswer, "own_answer": r.OwnAnswer,
		"score": r.Score, "own_cost_usd": r.OwnCostUSD, "judge_cost_usd": r.JudgeCostUSD, "latency_ms": r.LatencyMS,
	}
	for k, v := range map[string]string{"verdict": r.Verdict, "error": r.Error, "judge_error": r.JudgeError} {
		if v != "" {
			row[k] = v
		}
	}
	return p.do(ctx, http.MethodPost, "own_model_shadow_results?on_conflict=request_id,sample_request_id", row, "resolution=ignore-duplicates,return=minimal", nil)
}

func (p *PostgREST) SetCursor(ctx context.Context, requestID string, t time.Time) error {
	return p.do(ctx, http.MethodPatch, "own_model_requests?id=eq."+url.QueryEscape(requestID), map[string]any{"shadow_cursor": t.UTC().Format(time.RFC3339Nano)}, "return=minimal", nil)
}

// ClickHouseSource reads gateway.training_samples (read-only, typed parameters; org and project come from the database row, never from a caller).
type ClickHouseSource struct{ CH *reqlog.ClickHouse }

func (c *ClickHouseSource) Samples(ctx context.Context, r Request, after time.Time, limit int) ([]Sample, error) {
	body, err := c.CH.Query(ctx, fmt.Sprintf(`SELECT request_id, toString(created_at) AS created_at, messages, answer FROM gateway.training_samples FINAL
WHERE org_id = {org:UUID} AND project_id = {project:UUID} AND model = {model:String} AND created_at > parseDateTime64BestEffort({after:String}, 3, 'UTC')
ORDER BY created_at ASC, request_id ASC LIMIT %d`, limit), map[string]string{"org": r.OrgID, "project": r.ProjectID, "model": r.SourceModel, "after": after.UTC().Format(time.RFC3339Nano)})
	if err != nil {
		return nil, err
	}
	var out []Sample
	for _, line := range bytes.Split(body, []byte("\n")) {
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var row struct {
			RequestID string `json:"request_id"`
			CreatedAt string `json:"created_at"`
			Messages  string `json:"messages"`
			Answer    string `json:"answer"`
		}
		if err := json.Unmarshal(line, &row); err != nil {
			return nil, err
		}
		at, err := time.Parse("2006-01-02 15:04:05.000", row.CreatedAt)
		if err != nil || !json.Valid([]byte(row.Messages)) || strings.TrimSpace(row.Answer) == "" {
			continue // an unreadable sample cannot be replayed
		}
		out = append(out, Sample{RequestID: row.RequestID, CreatedAt: at.UTC(), Messages: json.RawMessage(row.Messages), Answer: row.Answer})
	}
	return out, nil
}
