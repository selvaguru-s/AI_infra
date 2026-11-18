package alerts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Store is the engine's persistence (Supabase). Only the service key can write alerts and deliveries.
type Store interface {
	Rules(ctx context.Context) ([]Rule, error)
	Channels(ctx context.Context) (map[string]Channel, error)
	OpenAlerts(ctx context.Context) ([]Alert, error)
	// CreateAlert inserts a new OPEN alert; created=false means an open alert with the same (rule, dedupe key) already exists.
	CreateAlert(ctx context.Context, a NewAlert) (alert Alert, created bool, err error)
	ResolveAlert(ctx context.Context, id string, at time.Time) error
	EnqueueDeliveries(ctx context.Context, ds []NewDelivery) error
	// ClaimDue returns pending deliveries that are due and marks them as being attempted (attempts+1, pushed back by `lease`),
	// so a second worker cannot take the same one.
	ClaimDue(ctx context.Context, now time.Time, limit int, lease time.Duration) ([]Delivery, error)
	GetAlerts(ctx context.Context, ids []string) (map[string]Alert, error)
	FinishDelivery(ctx context.Context, id, status, lastErr string, retryAt *time.Time, sentAt *time.Time) error
}

type PostgREST struct {
	URL, ServiceKey string
	HC              *http.Client
}

var errConflict = errors.New("conflict")

func (p *PostgREST) do(ctx context.Context, method, path string, body any, prefer string, out any) (int, error) {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return 0, err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(p.URL, "/")+"/rest/v1/"+path, rd)
	if err != nil {
		return 0, err
	}
	req.Header.Set("apikey", p.ServiceKey)
	req.Header.Set("Authorization", "Bearer "+p.ServiceKey)
	req.Header.Set("Content-Type", "application/json")
	if prefer != "" {
		req.Header.Set("Prefer", prefer)
	}
	hc := p.HC
	if hc == nil {
		hc = &http.Client{Timeout: 20 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode == http.StatusConflict {
		return resp.StatusCode, errConflict
	}
	if resp.StatusCode/100 != 2 {
		return resp.StatusCode, fmt.Errorf("supabase %s %s: %d %.200s", method, path, resp.StatusCode, raw)
	}
	if out != nil && len(raw) > 0 {
		return resp.StatusCode, json.Unmarshal(raw, out)
	}
	return resp.StatusCode, nil
}

func (p *PostgREST) Rules(ctx context.Context) ([]Rule, error) {
	var rs []Rule
	_, err := p.do(ctx, "GET", "alert_rules?select=id,org_id,project_id,name,type,params,channel_ids,enabled&limit=100000", nil, "", &rs)
	return rs, err
}

func (p *PostgREST) Channels(ctx context.Context) (map[string]Channel, error) {
	var cs []Channel
	if _, err := p.do(ctx, "GET", "alert_channels?select=id,org_id,type,name,target,secret,enabled&limit=100000", nil, "", &cs); err != nil {
		return nil, err
	}
	m := make(map[string]Channel, len(cs))
	for _, c := range cs {
		m[c.ID] = c
	}
	return m, nil
}

func (p *PostgREST) OpenAlerts(ctx context.Context) ([]Alert, error) {
	var as []Alert
	_, err := p.do(ctx, "GET", "alerts?select=*&resolved_at=is.null&limit=100000", nil, "", &as)
	return as, err
}

func (p *PostgREST) CreateAlert(ctx context.Context, a NewAlert) (Alert, bool, error) {
	row := map[string]any{"org_id": a.OrgID, "rule_id": a.RuleID, "type": a.Type, "severity": a.Severity, "title": a.Title, "details": a.Details,
		"dedupe_key": a.DedupeKey, "fired_at": a.FiredAt.UTC().Format(time.RFC3339Nano)}
	if a.ResolveAt != nil {
		row["resolve_at"] = a.ResolveAt.UTC().Format(time.RFC3339Nano)
	}
	var out []Alert
	_, err := p.do(ctx, "POST", "alerts", row, "return=representation", &out)
	if errors.Is(err, errConflict) {
		return Alert{}, false, nil // the partial unique index: one open alert per (rule, dedupe key)
	}
	if err != nil || len(out) == 0 {
		return Alert{}, false, err
	}
	return out[0], true, nil
}

func (p *PostgREST) ResolveAlert(ctx context.Context, id string, at time.Time) error {
	_, err := p.do(ctx, "PATCH", "alerts?id=eq."+url.QueryEscape(id)+"&resolved_at=is.null", map[string]any{"resolved_at": at.UTC().Format(time.RFC3339Nano)}, "return=minimal", nil)
	return err
}

func (p *PostgREST) EnqueueDeliveries(ctx context.Context, ds []NewDelivery) error {
	if len(ds) == 0 {
		return nil
	}
	rows := make([]map[string]any, len(ds))
	for i, d := range ds {
		rows[i] = map[string]any{"alert_id": d.AlertID, "channel_id": d.ChannelID, "org_id": d.OrgID, "event": d.Event, "next_attempt_at": d.At.UTC().Format(time.RFC3339Nano)}
	}
	_, err := p.do(ctx, "POST", "alert_deliveries?on_conflict=alert_id,channel_id,event", rows, "resolution=ignore-duplicates,return=minimal", nil)
	return err
}

func (p *PostgREST) ClaimDue(ctx context.Context, now time.Time, limit int, lease time.Duration) ([]Delivery, error) {
	var due []Delivery
	q := fmt.Sprintf("alert_deliveries?select=*&status=eq.pending&next_attempt_at=lte.%s&order=next_attempt_at.asc&limit=%d", url.QueryEscape(now.UTC().Format(time.RFC3339Nano)), limit)
	if _, err := p.do(ctx, "GET", q, nil, "", &due); err != nil {
		return nil, err
	}
	var claimed []Delivery
	for _, d := range due {
		// optimistic claim: only succeeds if nobody changed `attempts` since we read the row
		var got []Delivery
		_, err := p.do(ctx, "PATCH", fmt.Sprintf("alert_deliveries?id=eq.%s&status=eq.pending&attempts=eq.%d", url.QueryEscape(d.ID), d.Attempts),
			map[string]any{"attempts": d.Attempts + 1, "next_attempt_at": now.Add(lease).UTC().Format(time.RFC3339Nano)}, "return=representation", &got)
		if err != nil {
			return claimed, err
		}
		if len(got) == 1 {
			claimed = append(claimed, got[0])
		}
	}
	return claimed, nil
}

func (p *PostgREST) GetAlerts(ctx context.Context, ids []string) (map[string]Alert, error) {
	out := map[string]Alert{}
	if len(ids) == 0 {
		return out, nil
	}
	var as []Alert
	if _, err := p.do(ctx, "GET", "alerts?select=*&id=in.("+strings.Join(ids, ",")+")", nil, "", &as); err != nil {
		return nil, err
	}
	for _, a := range as {
		out[a.ID] = a
	}
	return out, nil
}

func (p *PostgREST) FinishDelivery(ctx context.Context, id, status, lastErr string, retryAt, sentAt *time.Time) error {
	row := map[string]any{"status": status, "last_error": lastErr}
	if retryAt != nil {
		row["next_attempt_at"] = retryAt.UTC().Format(time.RFC3339Nano)
	}
	if sentAt != nil {
		row["sent_at"] = sentAt.UTC().Format(time.RFC3339Nano)
	}
	_, err := p.do(ctx, "PATCH", "alert_deliveries?id=eq."+url.QueryEscape(id), row, "return=minimal", nil)
	return err
}

// NewSuggestions: the weekly suggestions (table model_suggestions) of kind "cheaper" that are still new and save at least minSavingsUSD a month.
func (p *PostgREST) NewSuggestions(ctx context.Context, org, project string, minSavingsUSD float64) (int64, float64, error) {
	q := "model_suggestions?select=savings_usd&status=eq.new&kind=eq.cheaper&org_id=eq." + url.QueryEscape(org) +
		"&savings_usd=gte." + strconv.FormatFloat(minSavingsUSD, 'f', -1, 64) + "&order=savings_usd.desc&limit=1000"
	if project != "" {
		q += "&project_id=eq." + url.QueryEscape(project)
	}
	var rows []struct {
		Savings float64 `json:"savings_usd"`
	}
	if _, err := p.do(ctx, "GET", q, nil, "", &rows); err != nil {
		return 0, 0, err
	}
	if len(rows) == 0 {
		return 0, 0, nil
	}
	return int64(len(rows)), rows[0].Savings, nil
}
