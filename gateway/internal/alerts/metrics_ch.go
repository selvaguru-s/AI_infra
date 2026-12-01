package alerts

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/status"
)

// ClickHouseMetrics reads the metrics from ClickHouse over HTTP. Every value is a typed query parameter.
type ClickHouseMetrics struct {
	URL, User, Password string
	HC                  *http.Client
	RDB                 *redis.Client    // the published public status snapshot (provider_outage rules)
	Suggestions         SuggestionSource // where the weekly model suggestions live (module 3.14b-2); nil = the suggestion rule is never active
}

// SuggestionSource answers the suggestion rule (implemented by PostgREST).
type SuggestionSource interface {
	NewSuggestions(ctx context.Context, org, project string, minSavingsUSD float64) (int64, float64, error)
}

func (c *ClickHouseMetrics) NewSuggestions(ctx context.Context, org, project string, minSavingsUSD float64) (int64, float64, error) {
	if c.Suggestions == nil {
		return 0, 0, nil
	}
	return c.Suggestions.NewSuggestions(ctx, org, project, minSavingsUSD)
}

func (c *ClickHouseMetrics) query(ctx context.Context, sql string, params map[string]string) (string, error) {
	qs := url.Values{"readonly": {"2"}, "max_execution_time": {"20"}, "default_format": {"TSV"}}
	for k, v := range params {
		qs.Set("param_"+k, v)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.URL, "/")+"/?"+qs.Encode(), strings.NewReader(sql))
	if err != nil {
		return "", err
	}
	if c.User != "" {
		req.Header.Set("X-ClickHouse-User", c.User)
		req.Header.Set("X-ClickHouse-Key", c.Password)
	}
	hc := c.HC
	if hc == nil {
		hc = &http.Client{Timeout: 30 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 || strings.HasPrefix(string(b), "Code:") {
		return "", fmt.Errorf("clickhouse: %.200s", b)
	}
	return strings.TrimSpace(string(b)), nil
}

func scope(org, project, model string) (string, map[string]string) {
	w, p := "org_id = {org:UUID}", map[string]string{"org": org}
	if project != "" {
		w += " AND project_id = {project:UUID}"
		p["project"] = project
	}
	if model != "" {
		w += " AND model = {model:String}"
		p["model"] = model
	}
	return w, p
}

func (c *ClickHouseMetrics) SpendInHour(ctx context.Context, org, project, model string, hour time.Time) (float64, error) {
	w, p := scope(org, project, model)
	p["hour"] = hour.UTC().Format("2006-01-02 15:04:05")
	out, err := c.query(ctx, "SELECT toFloat64(sum(cost_usd)) FROM gateway.requests_hourly WHERE "+w+" AND hour = toDateTime({hour:String}, 'UTC')", p)
	if err != nil {
		return 0, err
	}
	return strconv.ParseFloat(out, 64)
}

// SecurityBlocked: requests with at least one refusal by a security guardrail in [from, to). One request counts once however many findings it had, and the
// events table is a ReplacingMergeTree, so a repeated write counts once too.
func (c *ClickHouseMetrics) SecurityBlocked(ctx context.Context, org, project string, from, to time.Time) (int64, error) {
	w, p := scope(org, project, "")
	p["from"], p["to"] = from.UTC().Format("2006-01-02 15:04:05.000"), to.UTC().Format("2006-01-02 15:04:05.000")
	out, err := c.query(ctx, "SELECT uniqExact(request_id) FROM gateway.security_events WHERE "+w+" AND action = 'block' AND label != 'unavailable' AND created_at >= parseDateTime64BestEffort({from:String}, 3, 'UTC') AND created_at < parseDateTime64BestEffort({to:String}, 3, 'UTC')", p)
	if err != nil {
		return 0, err
	}
	return strconv.ParseInt(out, 10, 64)
}

// SecurityCoverage: of the requests in [from, to) that needed a MODEL security check (requests.sec_model = 1), how many had a check that could not run (a
// security_events row labelled "unavailable": a sidecar that was down, slow, busy or missing). A request counts once. Used by the "security checks not running" rule.
func (c *ClickHouseMetrics) SecurityCoverage(ctx context.Context, org, project string, from, to time.Time) (int64, int64, error) {
	w, p := scope(org, project, "")
	p["from"], p["to"] = from.UTC().Format("2006-01-02 15:04:05.000"), to.UTC().Format("2006-01-02 15:04:05.000")
	win := " AND created_at >= parseDateTime64BestEffort({from:String}, 3, 'UTC') AND created_at < parseDateTime64BestEffort({to:String}, 3, 'UTC')"
	needed := "SELECT request_id FROM gateway.requests WHERE " + w + " AND sec_model = 1 AND source IN ('', 'app')" + win
	out, err := c.query(ctx, "SELECT (SELECT count() FROM ("+needed+")), (SELECT uniqExact(request_id) FROM gateway.security_events WHERE "+w+" AND label = 'unavailable'"+win+" AND request_id IN ("+needed+"))", p)
	if err != nil {
		return 0, 0, err
	}
	f := strings.Split(out, "\t")
	if len(f) != 2 {
		return 0, 0, fmt.Errorf("unexpected answer %q", out)
	}
	n, _ := strconv.ParseInt(f[0], 10, 64)
	u, _ := strconv.ParseInt(f[1], 10, 64)
	return n, u, nil
}

func (c *ClickHouseMetrics) ServerErrorRate(ctx context.Context, org, project, model string, since time.Time) (int64, int64, error) {
	w, p := scope(org, project, model)
	p["since"] = since.UTC().Format("2006-01-02 15:04:05.000")
	out, err := c.query(ctx, "SELECT count(), countIf(status >= 500) FROM gateway.requests WHERE "+w+" AND created_at >= parseDateTime64BestEffort({since:String}, 3, 'UTC')", p)
	if err != nil {
		return 0, 0, err
	}
	f := strings.Split(out, "\t")
	if len(f) != 2 {
		return 0, 0, fmt.Errorf("unexpected answer %q", out)
	}
	n, _ := strconv.ParseInt(f[0], 10, 64)
	e, _ := strconv.ParseInt(f[1], 10, 64)
	return n, e, nil
}

func (c *ClickHouseMetrics) LatencyP95(ctx context.Context, org, project, model string, since time.Time) (float64, int64, error) {
	w, p := scope(org, project, model)
	p["since"] = since.UTC().Format("2006-01-02 15:04:05.000")
	out, err := c.query(ctx, "SELECT quantileExact(0.95)(latency_ms), count() FROM gateway.requests WHERE "+w+" AND status < 400 AND created_at >= parseDateTime64BestEffort({since:String}, 3, 'UTC')", p)
	if err != nil {
		return 0, 0, err
	}
	f := strings.Split(out, "\t")
	if len(f) != 2 {
		return 0, 0, fmt.Errorf("unexpected answer %q", out)
	}
	v, _ := strconv.ParseFloat(f[0], 64)
	n, _ := strconv.ParseInt(f[1], 10, 64)
	if f[0] == "nan" {
		v = 0
	}
	return v, n, nil
}

// QualityAverage: one score per (monitor, request) however many times it was written, and only judgements that produced a score.
func (c *ClickHouseMetrics) QualityAverage(ctx context.Context, org, project, model string, from, to time.Time) (float64, int64, error) {
	w, p := scope(org, project, model)
	p["from"], p["to"] = from.UTC().Format("2006-01-02 15:04:05.000"), to.UTC().Format("2006-01-02 15:04:05.000")
	out, err := c.query(ctx, `SELECT avg(s), count() FROM (SELECT monitor_id, request_id, argMax(score, scored_at) AS s FROM gateway.quality_scores
WHERE `+w+` AND score IS NOT NULL AND created_at >= parseDateTime64BestEffort({from:String}, 3, 'UTC') AND created_at < parseDateTime64BestEffort({to:String}, 3, 'UTC')
GROUP BY monitor_id, request_id)`, p)
	if err != nil {
		return 0, 0, err
	}
	f := strings.Split(out, "\t")
	if len(f) != 2 {
		return 0, 0, fmt.Errorf("unexpected answer %q", out)
	}
	n, _ := strconv.ParseInt(f[1], 10, 64)
	v, _ := strconv.ParseFloat(f[0], 64) // "nan" (no rows) parses as NaN
	if f[0] == "nan" || v != v {
		v = 0
	}
	return v, n, nil
}

// ProviderStatuses reads the snapshot the status worker published to Redis.
func (c *ClickHouseMetrics) ProviderStatuses(ctx context.Context) (map[string]ProviderState, error) {
	if c.RDB == nil {
		return nil, fmt.Errorf("status snapshot unavailable: no Redis client")
	}
	raw, err := status.ReadSnapshot(ctx, c.RDB)
	if err != nil {
		return nil, err
	}
	if raw == nil {
		return nil, fmt.Errorf("no status snapshot published (is the status worker running?)")
	}
	var snap status.Snapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		return nil, err
	}
	if time.Since(snap.GeneratedAt) > 3*time.Minute {
		return nil, fmt.Errorf("status snapshot is stale (%s old)", time.Since(snap.GeneratedAt).Round(time.Second))
	}
	out := make(map[string]ProviderState, len(snap.Providers))
	for _, p := range snap.Providers {
		out[p.Name] = ProviderState{Status: p.Status, Reason: p.Reason, FailureRatePct: p.FailureRatePct, Attempts: p.Attempts, RoutesOpen: p.RoutesOpen, RoutesTotal: p.RoutesTotal}
	}
	return out, nil
}
