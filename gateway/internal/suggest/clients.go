package suggest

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

	"github.com/selva/ai-gateway/gateway/internal/advisor"
)

// ClickHouse reads the request log.
type ClickHouse struct {
	URL, User, Password string
	HC                  *http.Client
}

const linesSQL = `SELECT toString(org_id) AS org, toString(project_id) AS project, use_case, model, topK(1)(model_requested)[1] AS requested, count() AS requests,
  sum(prompt_tokens) AS pt, sum(completion_tokens) AS ct, toFloat64(sum(cost_usd)) AS cost
FROM gateway.requests WHERE created_at >= now() - INTERVAL 30 DAY AND source IN ('', 'app') AND status < 400 AND cache NOT IN ('hit', 'semantic') AND model != ''
GROUP BY org_id, project_id, use_case, model HAVING requests >= {min:UInt32} ORDER BY org_id, project_id, cost DESC LIMIT 200000 FORMAT JSONEachRow`

func (c *ClickHouse) Lines(ctx context.Context) ([]ProjectLine, error) {
	qs := url.Values{"readonly": {"2"}, "max_execution_time": {"60"}, "param_min": {strconv.Itoa(advisor.MinRequests)}, "output_format_json_quote_64bit_integers": {"0"}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.URL, "/")+"/?"+qs.Encode(), strings.NewReader(linesSQL))
	if err != nil {
		return nil, err
	}
	if c.User != "" {
		req.SetBasicAuth(c.User, c.Password)
	}
	hc := c.HC
	if hc == nil {
		hc = &http.Client{Timeout: 90 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if resp.StatusCode != 200 || bytes.HasPrefix(bytes.TrimSpace(raw), []byte("Code:")) { // ClickHouse can answer 200 with an error body
		return nil, fmt.Errorf("clickhouse: %d %.200s", resp.StatusCode, raw)
	}
	var out []ProjectLine
	for _, ln := range bytes.Split(bytes.TrimSpace(raw), []byte("\n")) {
		if len(ln) == 0 {
			continue
		}
		var r struct {
			Org, Project, UseCase, Model, Requested string
			Requests                                float64
			PT, CT, Cost                            float64
		}
		var m map[string]any
		if err := json.Unmarshal(ln, &m); err != nil {
			return nil, err
		}
		s := func(k string) string { v, _ := m[k].(string); return v }
		f := func(k string) float64 { v, _ := m[k].(float64); return v }
		r.Org, r.Project, r.UseCase, r.Model, r.Requested = s("org"), s("project"), s("use_case"), s("model"), s("requested")
		r.Requests, r.PT, r.CT, r.Cost = f("requests"), f("pt"), f("ct"), f("cost")
		out = append(out, ProjectLine{Org: r.Org, Project: r.Project, Line: advisor.Line{UseCase: r.UseCase, Model: r.Model, Requested: r.Requested,
			Requests: r.Requests, PromptTokens: r.PT, CompletionTokens: r.CT, CostUSD: r.Cost}})
	}
	return out, nil
}

// PostgREST is the Supabase store (service key).
type PostgREST struct {
	URL, ServiceKey string
	HC              *http.Client
}

func (p *PostgREST) do(ctx context.Context, method, path string, body any, prefer string, out any) error {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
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
		return fmt.Errorf("supabase %s %s: %d %.200s", method, path, resp.StatusCode, raw)
	}
	if out != nil && len(raw) > 0 {
		return json.Unmarshal(raw, out)
	}
	return nil
}

type catalogRow struct {
	PublicName   string          `json:"public_name"`
	Priority     int             `json:"priority"`
	InputPrice   json.Number     `json:"input_price"`
	OutputPrice  json.Number     `json:"output_price"`
	Capabilities map[string]bool `json:"capabilities"`
}

// Prices: the first-choice route's price per chat model (the rpc applies the platform's default markup when called with the service key: it
// scales every model alike, so the savings percentages do not change).
func (p *PostgREST) Prices(ctx context.Context, org string) ([]advisor.Price, error) {
	var rows []catalogRow
	if err := p.do(ctx, "POST", "rpc/model_catalog", map[string]string{"p_org": org}, "", &rows); err != nil {
		return nil, err
	}
	first := map[string]catalogRow{}
	for _, r := range rows {
		if !r.Capabilities["chat"] {
			continue
		}
		if have, ok := first[r.PublicName]; !ok || r.Priority < have.Priority {
			first[r.PublicName] = r
		}
	}
	var out []advisor.Price
	for _, r := range first {
		in, _ := r.InputPrice.Float64()
		o, _ := r.OutputPrice.Float64()
		out = append(out, advisor.Price{Model: r.PublicName, Input: in, Output: o, Vision: r.Capabilities["vision"], Tools: r.Capabilities["tools"]})
	}
	return out, nil
}

func (p *PostgREST) Scores(ctx context.Context, org string) ([]advisor.Score, error) {
	var rows []struct {
		Model   string      `json:"model"`
		Task    string      `json:"task"`
		Quality json.Number `json:"quality"`
		Samples int         `json:"samples"`
		Source  string      `json:"source"`
	}
	if err := p.do(ctx, "POST", "rpc/model_scores_for", map[string]string{"p_org": org}, "", &rows); err != nil {
		return nil, err
	}
	out := make([]advisor.Score, 0, len(rows))
	for _, r := range rows {
		q, _ := r.Quality.Float64()
		out = append(out, advisor.Score{Model: r.Model, Task: r.Task, Quality: q, Samples: r.Samples, Tenant: r.Source == "tenant"})
	}
	return out, nil
}

func (p *PostgREST) Upsert(ctx context.Context, rows []Row) error {
	for i := 0; i < len(rows); i += 200 {
		j := min(i+200, len(rows))
		if err := p.do(ctx, "POST", "model_suggestions?on_conflict=project_id,use_case,model,option_model", rows[i:j], "resolution=merge-duplicates,return=minimal", nil); err != nil {
			return err
		}
	}
	return nil
}

func (p *PostgREST) Retire(ctx context.Context, org, project string, before time.Time) error {
	q := "model_suggestions?org_id=eq." + url.QueryEscape(org) + "&project_id=eq." + url.QueryEscape(project) +
		"&last_seen=lt." + url.QueryEscape(before.UTC().Format(time.RFC3339Nano)) + "&status=in.(new,seen,dismissed)"
	return p.do(ctx, "DELETE", q, nil, "return=minimal", nil)
}
