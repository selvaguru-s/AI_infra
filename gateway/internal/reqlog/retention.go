package reqlog

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// OrgRetention is how long one org's request log is kept (orgs.retention_days).
type OrgRetention struct {
	OrgID string `json:"id"`
	Days  int    `json:"retention_days"`
}

// DefaultRetentionDays applies to log rows whose org no longer exists (a deleted org's data must not linger forever).
const DefaultRetentionDays = 30

var uuidRE = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// OrgRetentions reads every org's retention from Supabase (service key).
func (p *PostgREST) OrgRetentions(ctx context.Context) ([]OrgRetention, error) {
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, p.URL+"/rest/v1/orgs?select=id,retention_days&limit=100000", nil)
	req.Header.Set("apikey", p.ServiceKey)
	req.Header.Set("Authorization", "Bearer "+p.ServiceKey)
	hc := p.HC
	if hc == nil {
		hc = &http.Client{Timeout: 30 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, &HTTPError{Status: resp.StatusCode, Body: string(b)}
	}
	var orgs []OrgRetention
	return orgs, json.NewDecoder(resp.Body).Decode(&orgs)
}

// Exec runs one statement on ClickHouse and returns its output.
func (c *ClickHouse) Exec(ctx context.Context, sql string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.URL, "/")+"/", strings.NewReader(sql))
	if err != nil {
		return "", err
	}
	if c.User != "" {
		req.Header.Set("X-ClickHouse-User", c.User)
		req.Header.Set("X-ClickHouse-Key", c.Password)
	}
	hc := c.HC
	if hc == nil {
		hc = &http.Client{Timeout: 10 * time.Minute}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return "", &HTTPError{Status: resp.StatusCode, Body: strings.TrimSpace(string(b))}
	}
	return strings.TrimSpace(string(b)), nil
}

// ApplyRetention deletes log rows (and stored bodies) older than each org's retention, and rows of unknown orgs older than
// DefaultRetentionDays. It returns how many request rows were removed. The hourly rollups are aggregates without any
// content and are kept (cost history); they hold no prompts, tags values aside.
func (c *ClickHouse) ApplyRetention(ctx context.Context, orgs []OrgRetention, now time.Time) (int, error) {
	db := c.Database
	if db == "" {
		db = "gateway"
	}
	cutoff := func(days int) string { return now.UTC().AddDate(0, 0, -days).Format("2006-01-02 15:04:05") }
	conds := map[string][]string{"created_at": nil, "start_time": nil} // spans are keyed by start_time, the other tables by created_at
	var known []string
	for _, o := range orgs {
		if !uuidRE.MatchString(o.OrgID) || o.Days < 1 {
			return 0, fmt.Errorf("retention: refusing invalid org entry %+v", o) // never build a DELETE from untrusted shapes
		}
		known = append(known, "'"+o.OrgID+"'")
		for col := range conds {
			conds[col] = append(conds[col], fmt.Sprintf("(org_id = '%s' AND %s < toDateTime64('%s', 6, 'UTC'))", o.OrgID, col, cutoff(o.Days)))
		}
	}
	for col := range conds {
		if len(known) > 0 {
			conds[col] = append(conds[col], fmt.Sprintf("(org_id NOT IN (%s) AND %s < toDateTime64('%s', 6, 'UTC'))", strings.Join(known, ","), col, cutoff(DefaultRetentionDays)))
		} else {
			conds[col] = append(conds[col], fmt.Sprintf("(%s < toDateTime64('%s', 6, 'UTC'))", col, cutoff(DefaultRetentionDays)))
		}
	}
	where := strings.Join(conds["created_at"], " OR ")
	out, err := c.Exec(ctx, fmt.Sprintf("SELECT count() FROM %s.requests WHERE %s", db, where))
	if err != nil {
		return 0, err
	}
	var n int
	fmt.Sscanf(out, "%d", &n)
	for tbl, col := range map[string]string{"requests": "created_at", "request_bodies": "created_at", "spans": "start_time", "training_samples": "created_at", "security_events": "created_at"} {
		if _, err := c.Exec(ctx, fmt.Sprintf("DELETE FROM %s.%s WHERE %s SETTINGS lightweight_deletes_sync = 2", db, tbl, strings.Join(conds[col], " OR "))); err != nil {
			return n, err
		}
	}
	return n, nil
}
