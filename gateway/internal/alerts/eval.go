package alerts

import (
	"context"
	"encoding/json"
	"fmt"
	"time"
)

// Metrics is what the evaluators read (ClickHouse in production, a fake in unit tests). project/model "" = no filter.
type Metrics interface {
	// SpendInHour is the spend of exactly one whole hour.
	SpendInHour(ctx context.Context, org, project, model string, hour time.Time) (float64, error)
	// ServerErrorRate counts requests and 5xx responses since `since` (raw log).
	ServerErrorRate(ctx context.Context, org, project, model string, since time.Time) (requests, errors int64, err error)
	// LatencyP95 is the p95 latency in ms of successful requests since `since`, and how many there were.
	LatencyP95(ctx context.Context, org, project, model string, since time.Time) (p95 float64, requests int64, err error)
	// ProviderStatuses is the PUBLIC platform status (module 2.7): provider -> operational|degraded|outage.
	ProviderStatuses(ctx context.Context) (map[string]ProviderState, error)
}

// ProviderState is one provider's entry of the public status.
type ProviderState struct {
	Status         string
	Reason         string
	FailureRatePct float64
	Attempts       int64
	RoutesOpen     int
	RoutesTotal    int
}

// Evaluate runs one polled rule at time `now` and returns one result per alert key (a single result with Key "" for most
// rules; one per provider for provider_outage). Budget rules are event driven and never evaluated here.
func Evaluate(ctx context.Context, m Metrics, r Rule, now time.Time) ([]Breach, error) {
	var b Breach
	var err error
	switch r.Type {
	case "spend_anomaly":
		b, err = evalSpendAnomaly(ctx, m, r, now)
	case "error_rate":
		b, err = evalErrorRate(ctx, m, r, now)
	case "latency":
		b, err = evalLatency(ctx, m, r, now)
	case "provider_outage":
		return evalProviderOutage(ctx, m, r)
	default:
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return []Breach{b}, nil
}

var statusRank = map[string]int{"operational": 1, "degraded": 2, "outage": 3}

// Provider outage: one result per provider in the public status; active while its status is at least min_status.
func evalProviderOutage(ctx context.Context, m Metrics, r Rule) ([]Breach, error) {
	p := outageParams{MinStatus: "outage"}
	if len(r.Params) > 0 {
		if err := json.Unmarshal(r.Params, &p); err != nil {
			return nil, err
		}
	}
	if statusRank[p.MinStatus] == 0 {
		p.MinStatus = "outage"
	}
	all, err := m.ProviderStatuses(ctx)
	if err != nil {
		return nil, err // no snapshot (status service down): never fire and never resolve on missing data
	}
	var out []Breach
	for prov, st := range all {
		if p.Provider != "" && prov != p.Provider {
			continue
		}
		b := Breach{Key: prov, Active: statusRank[st.Status] >= statusRank[p.MinStatus], Severity: "warning",
			Details: map[string]any{"provider": prov, "status": st.Status, "reason": st.Reason, "failure_rate_pct": st.FailureRatePct, "attempts_in_window": st.Attempts, "routes_open": st.RoutesOpen, "routes_total": st.RoutesTotal}}
		if st.Status == "outage" {
			b.Severity = "critical"
		}
		b.Title = fmt.Sprintf("Provider %s: %s (%s; %.0f%% of recent attempts failed)", prov, st.Status, st.Reason, st.FailureRatePct)
		out = append(out, b)
	}
	if p.Provider != "" && len(out) == 0 { // a rule for one provider that has no traffic: report it as fine so an open alert can resolve
		out = append(out, Breach{Key: p.Provider, Active: false})
	}
	return out, nil
}

// Spend anomaly: spend of the CURRENT hour so far against the average of the same hour of day over the previous 7 days
// (days without traffic count as zero). Comparing the partial current hour with a full-hour average is conservative: it
// only fires on a real spike, but fires within minutes instead of an hour later. It clears when the next hour starts low.
func evalSpendAnomaly(ctx context.Context, m Metrics, r Rule, now time.Time) (Breach, error) {
	p := anomalyParams{Multiplier: 3, MinHourlyUSD: 0.5}
	if err := json.Unmarshal(r.Params, &p); err != nil {
		return Breach{}, err
	}
	hour := now.UTC().Truncate(time.Hour)
	cur, err := m.SpendInHour(ctx, r.OrgID, r.ProjectID, p.Model, hour)
	if err != nil {
		return Breach{}, err
	}
	var total float64
	for d := 1; d <= 7; d++ {
		s, err := m.SpendInHour(ctx, r.OrgID, r.ProjectID, p.Model, hour.Add(-time.Duration(d)*24*time.Hour))
		if err != nil {
			return Breach{}, err
		}
		total += s
	}
	avg := total / 7
	threshold := p.Multiplier * avg
	b := Breach{Active: cur > threshold && cur >= p.MinHourlyUSD, Severity: "warning",
		Details: map[string]any{"hour_utc": hour.Format(time.RFC3339), "spend_usd": round(cur), "baseline_avg_usd": round(avg), "multiplier": p.Multiplier, "threshold_usd": round(max(threshold, p.MinHourlyUSD))}}
	if p.Model != "" {
		b.Details["model"] = p.Model
	}
	b.Title = fmt.Sprintf("Spend spike: $%.2f this hour vs $%.2f usual for this hour (%.1fx)", cur, avg, ratio(cur, avg))
	if cur >= 10*max(avg, p.MinHourlyUSD) {
		b.Severity = "critical"
	}
	return b, nil
}

func evalErrorRate(ctx context.Context, m Metrics, r Rule, now time.Time) (Breach, error) {
	p := windowParams{ThresholdPct: 5, WindowMin: 5, MinRequests: 20}
	if err := json.Unmarshal(r.Params, &p); err != nil {
		return Breach{}, err
	}
	reqs, errs, err := m.ServerErrorRate(ctx, r.OrgID, r.ProjectID, p.Model, now.Add(-time.Duration(p.WindowMin)*time.Minute))
	if err != nil {
		return Breach{}, err
	}
	rate := 0.0
	if reqs > 0 {
		rate = float64(errs) / float64(reqs) * 100
	}
	b := Breach{Active: reqs >= p.MinRequests && rate > p.ThresholdPct, Severity: "critical",
		Details: map[string]any{"window_minutes": p.WindowMin, "requests": reqs, "server_errors": errs, "error_rate_pct": round(rate), "threshold_pct": p.ThresholdPct}}
	if p.Model != "" {
		b.Details["model"] = p.Model
	}
	b.Title = fmt.Sprintf("Error rate %.1f%% (%d of %d requests failed) in the last %d minutes", rate, errs, reqs, p.WindowMin)
	return b, nil
}

func evalLatency(ctx context.Context, m Metrics, r Rule, now time.Time) (Breach, error) {
	p := windowParams{P95MS: 10000, WindowMin: 10, MinRequests: 20}
	if err := json.Unmarshal(r.Params, &p); err != nil {
		return Breach{}, err
	}
	p95, reqs, err := m.LatencyP95(ctx, r.OrgID, r.ProjectID, p.Model, now.Add(-time.Duration(p.WindowMin)*time.Minute))
	if err != nil {
		return Breach{}, err
	}
	b := Breach{Active: reqs >= p.MinRequests && p95 > p.P95MS, Severity: "warning",
		Details: map[string]any{"window_minutes": p.WindowMin, "requests": reqs, "p95_ms": round(p95), "target_p95_ms": p.P95MS}}
	if p.Model != "" {
		b.Details["model"] = p.Model
	}
	b.Title = fmt.Sprintf("Latency p95 %.0f ms is above the %.0f ms target (last %d minutes, %d requests)", p95, p.P95MS, p.WindowMin, reqs)
	return b, nil
}

func round(v float64) float64 { return float64(int64(v*10000+0.5)) / 10000 }
func ratio(a, b float64) float64 {
	if b <= 0 {
		return 0
	}
	return a / b
}
