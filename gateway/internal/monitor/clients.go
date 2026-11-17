package monitor

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/evals"
)

// PostgREST is the Store backed by Supabase with the SERVICE key (retries come from the shared client).
type PostgREST struct {
	*evals.PostgREST
	EverySeconds int // a monitor runs at most this often (default 30)
	LeaseSeconds int // a worker that dies loses its monitor after this long (default 300)
}

func (p *PostgREST) Claim(ctx context.Context) (*Monitor, error) {
	every, lease := p.EverySeconds, p.LeaseSeconds
	if every <= 0 {
		every = 30
	}
	if lease <= 0 {
		lease = 300
	}
	var rows []Monitor
	if err := p.Do(ctx, http.MethodPost, "rpc/monitor_claim", map[string]any{"p_worker": p.Worker, "p_every_seconds": every, "p_lease_seconds": lease}, "", &rows); err != nil {
		return nil, err
	}
	if len(rows) == 0 || rows[0].ID == "" {
		return nil, nil
	}
	return &rows[0], nil
}

func (p *PostgREST) BodiesStored(ctx context.Context, orgID string) (bool, error) {
	var rows []struct {
		Store bool `json:"store_bodies"`
	}
	if err := p.Do(ctx, http.MethodGet, "orgs?select=store_bodies&id=eq."+url.QueryEscape(orgID), nil, "", &rows); err != nil {
		return false, err
	}
	return len(rows) == 1 && rows[0].Store, nil
}

// Finish writes the cycle's outcome and releases the lease. The cursor never moves backwards.
func (p *PostgREST) Finish(ctx context.Context, id string, o Outcome) error {
	body := map[string]any{
		"scan_cursor": o.Cursor.UTC().Format(time.RFC3339Nano), "status": o.Status, "last_run_at": time.Now().UTC().Format(time.RFC3339Nano), "lease_until": nil,
	}
	if o.Note == "" {
		body["status_note"] = nil
	} else {
		body["status_note"] = clipText(o.Note, 500)
	}
	return p.Do(ctx, http.MethodPatch, "quality_monitors?id=eq."+url.QueryEscape(id)+"&scan_cursor=lte."+url.QueryEscape(o.Cursor.UTC().Format(time.RFC3339Nano)), body, "return=minimal", nil)
}

// Release gives a claimed monitor back without touching its state.
func (p *PostgREST) Release(ctx context.Context, id string) error {
	return p.Do(ctx, http.MethodPatch, "quality_monitors?id=eq."+url.QueryEscape(id), map[string]any{"lease_until": nil}, "return=minimal", nil)
}

// ClickHouse is the Scores implementation (HTTP interface, typed query parameters only).
type ClickHouse struct {
	URL, User, Password string
	HC                  *http.Client
}

func (c *ClickHouse) do(ctx context.Context, sql string, params map[string]string, body []byte, settings map[string]string) ([]byte, error) {
	q := url.Values{}
	for k, v := range params {
		q.Set("param_"+k, v)
	}
	for k, v := range settings {
		q.Set(k, v)
	}
	var rd io.Reader
	if body != nil {
		q.Set("query", sql)
		rd = bytes.NewReader(body)
	} else {
		rd = strings.NewReader(sql)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.URL, "/")+"/?"+q.Encode(), rd)
	if err != nil {
		return nil, err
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
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<20))
	if resp.StatusCode/100 != 2 {
		return nil, fmt.Errorf("clickhouse %d: %.300s", resp.StatusCode, raw)
	}
	return raw, nil
}

const chTime = "2006-01-02 15:04:05.000"

// CandidatesSQL is the sampling query. Every value is a typed parameter; org, project and monitor come from the monitor row.
func CandidatesSQL(m Monitor) (string, map[string]string) {
	params := map[string]string{
		"org": m.OrgID, "project": m.ProjectID, "mon": m.ID, "seed": strconv.FormatInt(m.Seed, 10), "thr": strconv.FormatUint(SampleThreshold(m.SampleRate), 10),
	}
	w := []string{
		"r.org_id = {org:UUID}", "r.project_id = {project:UUID}",
		"r.created_at >= parseDateTime64BestEffort({from:String}, 3, 'UTC')", "r.created_at < parseDateTime64BestEffort({to:String}, 3, 'UTC')",
		"r.status < 400", "r.api IN ('chat', 'messages')", "r.source IN ('', 'app')", "r.cache NOT IN ('hit', 'semantic')",
		"b.truncated = 0", "b.response_body != ''",
		"cityHash64(r.request_id, {seed:UInt64}) % 1000000 < {thr:UInt64}",
		"r.request_id NOT IN (SELECT request_id FROM gateway.quality_scores WHERE org_id = {org:UUID} AND monitor_id = {mon:UUID})",
	}
	if m.Model != nil && *m.Model != "" {
		w = append(w, "r.model = {model:String}")
		params["model"] = *m.Model
	}
	if m.Agent != nil && *m.Agent != "" {
		w = append(w, "r.agent = {agent:String}")
		params["agent"] = *m.Agent
	}
	if m.Tag != nil && *m.Tag != "" {
		if k, v, ok := strings.Cut(*m.Tag, "="); ok {
			w = append(w, "r.tags[{tagk:String}] = {tagv:String}")
			params["tagk"], params["tagv"] = k, v
		}
	}
	sql := `SELECT r.request_id AS request_id, toString(r.created_at) AS created_at, r.model AS model, r.agent AS agent, r.use_case AS use_case, r.api AS api,
       b.request_body AS request_body, b.response_body AS response_body
FROM gateway.requests AS r INNER JOIN gateway.request_bodies AS b ON b.org_id = r.org_id AND b.request_id = r.request_id
WHERE ` + strings.Join(w, " AND ") + `
ORDER BY r.created_at, r.request_id LIMIT 1 BY r.request_id LIMIT {limit:UInt32} FORMAT JSONEachRow`
	return sql, params
}

func (c *ClickHouse) Candidates(ctx context.Context, m Monitor, from, to time.Time, limit int) ([]Candidate, error) {
	sql, params := CandidatesSQL(m)
	params["from"], params["to"], params["limit"] = from.UTC().Format(chTime), to.UTC().Format(chTime), strconv.Itoa(limit)
	raw, err := c.do(ctx, sql, params, nil, map[string]string{"max_execution_time": "60"})
	if err != nil {
		return nil, err
	}
	var out []Candidate
	for _, line := range bytes.Split(raw, []byte("\n")) {
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var r struct {
			RequestID    string `json:"request_id"`
			CreatedAt    string `json:"created_at"`
			Model        string `json:"model"`
			Agent        string `json:"agent"`
			UseCase      string `json:"use_case"`
			API          string `json:"api"`
			RequestBody  string `json:"request_body"`
			ResponseBody string `json:"response_body"`
		}
		if err := json.Unmarshal(line, &r); err != nil {
			return nil, err
		}
		t, err := time.ParseInLocation("2006-01-02 15:04:05.000", r.CreatedAt, time.UTC)
		if err != nil {
			t, err = time.ParseInLocation("2006-01-02 15:04:05", r.CreatedAt, time.UTC)
			if err != nil {
				return nil, fmt.Errorf("bad created_at %q", r.CreatedAt)
			}
		}
		out = append(out, Candidate{RequestID: r.RequestID, CreatedAt: t, Model: r.Model, Agent: r.Agent, UseCase: r.UseCase, API: r.API, RequestBody: r.RequestBody, ResponseBody: r.ResponseBody})
	}
	return out, nil
}

// SpentToday is what the monitor's judge calls cost since dayStart (a request counts once even if its row was written twice).
func (c *ClickHouse) SpentToday(ctx context.Context, m Monitor, dayStart time.Time) (float64, error) {
	raw, err := c.do(ctx, `SELECT toFloat64(sum(c)) FROM (SELECT request_id, max(judge_cost_usd) AS c FROM gateway.quality_scores
WHERE org_id = {org:UUID} AND monitor_id = {mon:UUID} AND scored_at >= parseDateTime64BestEffort({day:String}, 3, 'UTC') GROUP BY request_id)`,
		map[string]string{"org": m.OrgID, "mon": m.ID, "day": dayStart.UTC().Format(chTime)}, nil, nil)
	if err != nil {
		return 0, err
	}
	f, err := strconv.ParseFloat(strings.TrimSpace(string(raw)), 64)
	if err != nil {
		return 0, nil // an empty table answers nothing parseable (nan/empty): no spend
	}
	if f != f { // NaN
		return 0, nil
	}
	return f, nil
}

func (c *ClickHouse) Save(ctx context.Context, rows []Score) error {
	var b bytes.Buffer
	for _, r := range rows {
		j, _ := json.Marshal(r)
		b.Write(j)
		b.WriteByte('\n')
	}
	_, err := c.do(ctx, "INSERT INTO gateway.quality_scores (monitor_id, org_id, project_id, request_id, created_at, model, agent, use_case, score, reason, judge_model, judge_cost_usd, error) FORMAT JSONEachRow",
		nil, b.Bytes(), map[string]string{"date_time_input_format": "best_effort"})
	return err
}
