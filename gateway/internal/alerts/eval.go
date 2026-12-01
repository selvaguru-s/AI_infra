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
	// QualityAverage is the average judge score (0..1) and how many scores there were, for requests that happened in [from, to).
	// Each (monitor, request) counts once; failed judgements (no score) are not counted. project/model "" = no filter.
	QualityAverage(ctx context.Context, org, project, model string, from, to time.Time) (avg float64, scores int64, err error)
	// ProviderStatuses is the PUBLIC platform status (module 2.7): provider -> operational|degraded|outage.
	ProviderStatuses(ctx context.Context) (map[string]ProviderState, error)
	// SecurityBlocked counts the requests the security guardrails refused in [from, to) (each request once). project "" = the whole organization.
	SecurityBlocked(ctx context.Context, org, project string, from, to time.Time) (int64, error)
	// SecurityCoverage: of the requests in [from, to) that needed a model security check, how many had one that could not run. project "" = the whole organization.
	SecurityCoverage(ctx context.Context, org, project string, from, to time.Time) (needed, unchecked int64, err error)
	// NewSuggestions counts the weekly "cheaper model" suggestions still marked new that would save at least minSavingsUSD a month, and the largest
	// saving among them. project "" = the whole organization.
	NewSuggestions(ctx context.Context, org, project string, minSavingsUSD float64) (count int64, topUSD float64, err error)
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
	case "quality_drop":
		b, err = evalQualityDrop(ctx, m, r, now)
	case "suggestion":
		b, err = evalSuggestion(ctx, m, r)
	case "security_spike":
		b, err = evalSecuritySpike(ctx, m, r, now)
	case "security_unchecked":
		b, err = evalSecurityUnchecked(ctx, m, r, now)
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

// Quality drop (module 3.10b): the last N days against the N days before them. It stays quiet until BOTH windows have enough scores,
// and an open alert resolves as soon as the gap closes (or the data thins out). A metrics error never fires or resolves anything.
func evalQualityDrop(ctx context.Context, m Metrics, r Rule, now time.Time) (Breach, error) {
	p := qualityParams{Drop: 0.05, WindowDays: 7, MinScores: 30}
	if err := json.Unmarshal(r.Params, &p); err != nil {
		return Breach{}, err
	}
	w := time.Duration(p.WindowDays) * 24 * time.Hour
	now = now.UTC()
	recent, nRecent, err := m.QualityAverage(ctx, r.OrgID, r.ProjectID, p.Model, now.Add(-w), now.Add(time.Second))
	if err != nil {
		return Breach{}, err
	}
	base, nBase, err := m.QualityAverage(ctx, r.OrgID, r.ProjectID, p.Model, now.Add(-2*w), now.Add(-w))
	if err != nil {
		return Breach{}, err
	}
	fell := base - recent
	enough := nRecent >= p.MinScores && nBase >= p.MinScores
	b := Breach{Active: enough && fell > p.Drop, Severity: "warning",
		Details: map[string]any{"window_days": p.WindowDays, "recent_avg": round(recent), "recent_scores": nRecent, "baseline_avg": round(base), "baseline_scores": nBase,
			"drop": round(fell), "threshold_drop": p.Drop, "min_scores": p.MinScores}}
	if p.Model != "" {
		b.Details["model"] = p.Model
	}
	if enough && round(fell) >= round(2*p.Drop) { // rounded: 0.9 - 0.8 is 0.0999999... in floating point
		b.Severity = "critical"
	}
	b.Title = fmt.Sprintf("Answer quality fell by %.2f: average judge score %.2f over the last %d days vs %.2f the %d days before (%d and %d scores)", fell, recent, p.WindowDays, base, p.WindowDays, nRecent, nBase)
	return b, nil
}

// Suggestions: active while there is at least one new "cheaper model" suggestion worth the threshold. It resolves by itself when the user has
// looked at them (status seen, dismissed or applied), so one open alert at a time is the "there is something to look at" signal.
func evalSuggestion(ctx context.Context, m Metrics, r Rule) (Breach, error) {
	p := suggestionParams{}
	if len(r.Params) > 0 {
		if err := json.Unmarshal(r.Params, &p); err != nil {
			return Breach{}, err
		}
	}
	n, top, err := m.NewSuggestions(ctx, r.OrgID, r.ProjectID, p.MinSavingsUSD)
	if err != nil {
		return Breach{}, err
	}
	b := Breach{Active: n > 0, Severity: "info", Details: map[string]any{"suggestions": n, "top_savings_usd": round(top), "min_savings_usd": p.MinSavingsUSD}}
	b.Title = fmt.Sprintf("%d new model suggestion(s): the best would save about $%.2f per month", n, top)
	return b, nil
}

// Security spike (Phase 4, G17): refused requests in the last N minutes against the usual for the same time of day. It stays quiet below min_blocked, fires
// within one poll of a real surge, and resolves by itself when the surge is over. A metrics error never fires or resolves anything.
func evalSecuritySpike(ctx context.Context, m Metrics, r Rule, now time.Time) (Breach, error) {
	p := securityParams{Multiplier: 5, MinBlocked: 10, WindowMinutes: 60}
	if len(r.Params) > 0 {
		if err := json.Unmarshal(r.Params, &p); err != nil {
			return Breach{}, err
		}
	}
	if p.Multiplier <= 0 || p.WindowMinutes <= 0 {
		return Breach{}, fmt.Errorf("security_spike: bad parameters")
	}
	w := time.Duration(p.WindowMinutes) * time.Minute
	now = now.UTC()
	cur, err := m.SecurityBlocked(ctx, r.OrgID, r.ProjectID, now.Add(-w), now.Add(time.Second))
	if err != nil {
		return Breach{}, err
	}
	var total int64
	for d := 1; d <= 7; d++ {
		end := now.Add(-time.Duration(d) * 24 * time.Hour)
		n, err := m.SecurityBlocked(ctx, r.OrgID, r.ProjectID, end.Add(-w), end.Add(time.Second))
		if err != nil {
			return Breach{}, err
		}
		total += n
	}
	avg := float64(total) / 7
	threshold := p.Multiplier * avg
	b := Breach{Active: cur >= p.MinBlocked && float64(cur) > threshold, Severity: "warning",
		Details: map[string]any{"window_minutes": p.WindowMinutes, "blocked_requests": cur, "baseline_avg": round(avg), "multiplier": p.Multiplier, "threshold": round(max(threshold, float64(p.MinBlocked))), "min_blocked": p.MinBlocked}}
	b.Title = fmt.Sprintf("Security spike: %d requests refused in the last %d minutes, against %.1f usual for this time of day", cur, p.WindowMinutes, avg)
	if avg > 0 {
		b.Title += fmt.Sprintf(" (%.1fx)", float64(cur)/avg)
	}
	if cur >= 5*p.MinBlocked && float64(cur) >= 2*max(threshold, float64(p.MinBlocked)) {
		b.Severity = "critical"
	}
	return b, nil
}

// Security checks not running (post-Phase-4 M1): too large a share of the requests that needed a model check had a check that could not run. This is the loud
// version of a quiet failure: with a guardrail that fails OPEN, a dead sidecar lets every request through unchecked and nothing else tells the owner.
// It stays quiet below min_requests, resolves by itself when the share drops, and a metrics error never fires or resolves anything.
func evalSecurityUnchecked(ctx context.Context, m Metrics, r Rule, now time.Time) (Breach, error) {
	p := uncheckedParams{MaxUncheckedPct: 10, WindowMinutes: 15, MinRequests: 10}
	if len(r.Params) > 0 {
		if err := json.Unmarshal(r.Params, &p); err != nil {
			return Breach{}, err
		}
	}
	if p.MaxUncheckedPct <= 0 || p.WindowMinutes <= 0 {
		return Breach{}, fmt.Errorf("security_unchecked: bad parameters")
	}
	now = now.UTC()
	needed, unchecked, err := m.SecurityCoverage(ctx, r.OrgID, r.ProjectID, now.Add(-time.Duration(p.WindowMinutes)*time.Minute), now.Add(time.Second))
	if err != nil {
		return Breach{}, err
	}
	pct := 0.0
	if needed > 0 {
		pct = float64(unchecked) / float64(needed) * 100
	}
	// compared as unchecked*100 > max*needed, not as a division: 18 of 90 is exactly 20%, but 18/90*100 is 20.000000000000004 and "more than 20%" must not be true
	over := float64(unchecked)*100 > p.MaxUncheckedPct*float64(needed)
	b := Breach{Active: needed >= p.MinRequests && over, Severity: "warning",
		Details: map[string]any{"window_minutes": p.WindowMinutes, "requests_needing_a_check": needed, "unchecked": unchecked, "unchecked_pct": round(pct), "max_unchecked_pct": p.MaxUncheckedPct, "min_requests": p.MinRequests}}
	b.Title = fmt.Sprintf("Security checks are not running: %d of %d requests (%.0f%%) could not be checked in the last %d minutes", unchecked, needed, pct, p.WindowMinutes)
	if pct >= 50 {
		b.Severity = "critical"
	}
	return b, nil
}
