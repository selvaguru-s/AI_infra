package scores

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

// ClickHouse reads from the request log over HTTP (typed parameters only).
type ClickHouse struct {
	URL, User, Password string
	HC                  *http.Client
}

func (c *ClickHouse) query(ctx context.Context, sql string, params map[string]string) ([]byte, error) {
	q := url.Values{"default_format": {"JSONEachRow"}, "readonly": {"2"}, "max_execution_time": {"120"}, "output_format_json_quote_64bit_integers": {"0"}}
	for k, v := range params {
		q.Set("param_"+k, v)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.URL, "/")+"/?"+q.Encode(), strings.NewReader(sql))
	if err != nil {
		return nil, err
	}
	if c.User != "" {
		req.Header.Set("X-ClickHouse-User", c.User)
		req.Header.Set("X-ClickHouse-Key", c.Password)
	}
	hc := c.HC
	if hc == nil {
		hc = &http.Client{Timeout: 150 * time.Second}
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

func lines(raw []byte) [][]byte {
	var out [][]byte
	for _, l := range bytes.Split(raw, []byte("\n")) {
		if len(bytes.TrimSpace(l)) > 0 {
			out = append(out, l)
		}
	}
	return out
}

// requestInfo is what the request log knows about a request.
type requestInfo struct{ Model, UseCase string }

// RequestsLookup finds the model and use case of logged requests of one organization (batched). Requests the log no longer has are
// simply absent from the answer.
func (c *ClickHouse) RequestsLookup(ctx context.Context, org string, ids []string) (map[string]requestInfo, error) {
	out := map[string]requestInfo{}
	for i := 0; i < len(ids); i += 500 {
		batch := ids[i:min(i+500, len(ids))]
		quoted := make([]string, len(batch))
		for j, id := range batch {
			quoted[j] = "'" + strings.NewReplacer(`\`, `\\`, `'`, `\'`).Replace(id) + "'"
		}
		raw, err := c.query(ctx, "SELECT request_id, model, use_case FROM gateway.requests WHERE org_id = {org:UUID} AND request_id IN {ids:Array(String)} LIMIT 1 BY request_id",
			map[string]string{"org": org, "ids": "[" + strings.Join(quoted, ",") + "]"})
		if err != nil {
			return nil, err
		}
		for _, l := range lines(raw) {
			var r struct {
				RequestID string `json:"request_id"`
				Model     string `json:"model"`
				UseCase   string `json:"use_case"`
			}
			if err := json.Unmarshal(l, &r); err != nil {
				return nil, err
			}
			out[r.RequestID] = requestInfo{Model: r.Model, UseCase: r.UseCase}
		}
	}
	return out, nil
}

// Monitors reads the live monitors' scores (module 3.10): one score per (monitor, request), the newest row wins.
type Monitors struct {
	CH         *ClickHouse
	WindowDays int
	Now        func() time.Time
}

func (m *Monitors) Name() string { return "monitors" }

func windowStart(now func() time.Time, days int) string {
	t := time.Now()
	if now != nil {
		t = now()
	}
	if days <= 0 {
		days = 90
	}
	return t.UTC().AddDate(0, 0, -days).Format("2006-01-02 15:04:05.000")
}

func (m *Monitors) Stats(ctx context.Context) ([]Stat, error) {
	raw, err := m.CH.query(ctx, `SELECT toString(org_id) AS org, model, use_case AS task, count() AS n, sum(s) AS total FROM
  (SELECT org_id, monitor_id, request_id, any(model) AS model, any(use_case) AS use_case, argMax(score, scored_at) AS s FROM gateway.quality_scores
   WHERE score IS NOT NULL AND created_at >= parseDateTime64BestEffort({from:String}, 3, 'UTC') GROUP BY org_id, monitor_id, request_id)
 GROUP BY org, model, task ORDER BY org, model, task`, map[string]string{"from": windowStart(m.Now, m.WindowDays)})
	if err != nil {
		return nil, err
	}
	var out []Stat
	for _, l := range lines(raw) {
		var r struct {
			Org, Model, Task string
			N                float64
			Total            float64
		}
		if err := json.Unmarshal(l, &r); err != nil {
			return nil, err
		}
		out = append(out, Stat{Org: r.Org, Model: r.Model, Task: r.Task, Source: "monitors", N: int(r.N), Sum: r.Total})
	}
	return out, nil
}

// Evals reads judged evaluation results. The latest result per (organization, item, model) counts, so evaluating the same dataset again
// replaces the old score instead of adding to it. The task comes from the request the item was sampled from.
type Evals struct {
	PG         *evals.PostgREST
	CH         *ClickHouse
	WindowDays int
	Now        func() time.Time
}

func (e *Evals) Name() string { return "evals" }

const page = 1000

func (e *Evals) Stats(ctx context.Context) ([]Stat, error) {
	type row struct {
		OrgID  string  `json:"org_id"`
		Model  string  `json:"model"`
		Score  float64 `json:"score"`
		ItemID string  `json:"item_id"`
		Item   *struct {
			Source *string `json:"source_request_id"`
		} `json:"dataset_items"`
	}
	from := strings.Replace(windowStart(e.Now, e.WindowDays), " ", "T", 1) + "Z"
	seen := map[string]bool{}
	type sample struct {
		org, model, req string
		score           float64
	}
	var samples []sample
	for off := 0; ; off += page {
		var rows []row
		q := fmt.Sprintf("eval_results?select=org_id,model,score,item_id,dataset_items(source_request_id)&score=not.is.null&created_at=gte.%s&order=created_at.desc,id.asc&limit=%d&offset=%d", url.QueryEscape(from), page, off)
		if err := e.PG.Do(ctx, http.MethodGet, q, nil, "", &rows); err != nil {
			return nil, err
		}
		for _, r := range rows {
			k := r.OrgID + "|" + r.ItemID + "|" + r.Model
			if seen[k] {
				continue
			}
			seen[k] = true
			s := sample{org: r.OrgID, model: r.Model, score: r.Score}
			if r.Item != nil && r.Item.Source != nil {
				s.req = *r.Item.Source
			}
			samples = append(samples, s)
		}
		if len(rows) < page {
			break
		}
	}
	// the task of each sampled request, from the request log
	byOrg := map[string][]string{}
	for _, s := range samples {
		if s.req != "" {
			byOrg[s.org] = append(byOrg[s.org], s.req)
		}
	}
	info := map[string]map[string]requestInfo{}
	for org, ids := range byOrg {
		m, err := e.CH.RequestsLookup(ctx, org, ids)
		if err != nil {
			return nil, err
		}
		info[org] = m
	}
	agg := map[[3]string]*Stat{}
	for _, s := range samples {
		task := ""
		if s.req != "" {
			task = info[s.org][s.req].UseCase
		}
		k := [3]string{s.org, s.model, task}
		if agg[k] == nil {
			agg[k] = &Stat{Org: s.org, Model: s.model, Task: task, Source: "evals"}
		}
		agg[k].N++
		agg[k].Sum += s.score
	}
	return flatten(agg), nil
}

// Feedback reads thumbs and numeric scores. The model and task come from the request log; a request the log no longer has is skipped.
type Feedback struct {
	PG         *evals.PostgREST
	CH         *ClickHouse
	WindowDays int
	Now        func() time.Time
}

func (f *Feedback) Name() string { return "feedback" }

func (f *Feedback) Stats(ctx context.Context) ([]Stat, error) {
	type row struct {
		OrgID     string  `json:"org_id"`
		RequestID string  `json:"request_id"`
		Score     float64 `json:"score"`
	}
	from := strings.Replace(windowStart(f.Now, f.WindowDays), " ", "T", 1) + "Z"
	var all []row
	for off := 0; ; off += page {
		var rows []row
		q := fmt.Sprintf("feedback?select=org_id,request_id,score&created_at=gte.%s&order=created_at.desc,id.asc&limit=%d&offset=%d", url.QueryEscape(from), page, off)
		if err := f.PG.Do(ctx, http.MethodGet, q, nil, "", &rows); err != nil {
			return nil, err
		}
		all = append(all, rows...)
		if len(rows) < page {
			break
		}
	}
	byOrg := map[string][]string{}
	for _, r := range all {
		byOrg[r.OrgID] = append(byOrg[r.OrgID], r.RequestID)
	}
	info := map[string]map[string]requestInfo{}
	for org, ids := range byOrg {
		m, err := f.CH.RequestsLookup(ctx, org, ids)
		if err != nil {
			return nil, err
		}
		info[org] = m
	}
	agg := map[[3]string]*Stat{}
	for _, r := range all {
		ri, ok := info[r.OrgID][r.RequestID]
		if !ok || ri.Model == "" {
			continue
		}
		k := [3]string{r.OrgID, ri.Model, ri.UseCase}
		if agg[k] == nil {
			agg[k] = &Stat{Org: r.OrgID, Model: ri.Model, Task: ri.UseCase, Source: "feedback"}
		}
		agg[k].N++
		agg[k].Sum += r.Score
	}
	return flatten(agg), nil
}

func flatten(m map[[3]string]*Stat) []Stat {
	out := make([]Stat, 0, len(m))
	for _, s := range m {
		out = append(out, *s)
	}
	return out
}

// PGStore is the Store backed by Supabase with the service key.
type PGStore struct{ PG *evals.PostgREST }

func (p *PGStore) Baseline(ctx context.Context) (Baseline, error) {
	b := Baseline{}
	for off := 0; ; off += page {
		var rows []struct {
			Model   string  `json:"model"`
			Task    string  `json:"task"`
			Quality float64 `json:"quality"`
		}
		q := "model_task_scores?select=model,task,quality&org_id=is.null&order=model.asc,task.asc&limit=" + strconv.Itoa(page) + "&offset=" + strconv.Itoa(off)
		if err := p.PG.Do(ctx, http.MethodGet, q, nil, "", &rows); err != nil {
			return nil, err
		}
		for _, r := range rows {
			b[[2]string{r.Model, r.Task}] = r.Quality
		}
		if len(rows) < page {
			return b, nil
		}
	}
}

func (p *PGStore) Orgs(ctx context.Context) ([]string, error) {
	seen := map[string]bool{}
	var out []string
	for off := 0; ; off += page {
		var rows []struct {
			Org string `json:"org_id"`
		}
		q := "model_task_scores?select=org_id&org_id=not.is.null&order=org_id.asc&limit=" + strconv.Itoa(page) + "&offset=" + strconv.Itoa(off)
		if err := p.PG.Do(ctx, http.MethodGet, q, nil, "", &rows); err != nil {
			return nil, err
		}
		for _, r := range rows {
			if !seen[r.Org] {
				seen[r.Org] = true
				out = append(out, r.Org)
			}
		}
		if len(rows) < page {
			return out, nil
		}
	}
}

func (p *PGStore) Replace(ctx context.Context, org string, rows []Row) error {
	if rows == nil {
		rows = []Row{}
	}
	err := p.PG.Do(ctx, http.MethodPost, "rpc/scores_replace_org", map[string]any{"p_org": org, "p_rows": rows}, "", nil)
	if err != nil && strings.Contains(err.Error(), `"code":"23503"`) {
		return ErrOrgGone // the request log keeps rows of deleted organizations
	}
	return err
}
