// Package alerts is the alerting engine (module 2.5): it evaluates the org's alert rules against ClickHouse, turns the
// gateway's budget-threshold events into alerts, keeps exactly one OPEN alert per condition, resolves it when the
// condition clears, and delivers fired/resolved notifications (webhook, Slack, email) with retries.
package alerts

import (
	"encoding/json"
	"time"
)

type Rule struct {
	ID         string          `json:"id"`
	OrgID      string          `json:"org_id"`
	ProjectID  string          `json:"project_id"` // "" = the whole org
	Name       string          `json:"name"`
	Type       string          `json:"type"` // budget | spend_anomaly | error_rate | latency
	Params     json.RawMessage `json:"params"`
	ChannelIDs []string        `json:"channel_ids"`
	Enabled    bool            `json:"enabled"`
}

type Channel struct {
	ID      string `json:"id"`
	OrgID   string `json:"org_id"`
	Type    string `json:"type"` // email | slack | webhook
	Name    string `json:"name"`
	Target  string `json:"target"`
	Secret  string `json:"secret"`
	Enabled bool   `json:"enabled"`
}

type Alert struct {
	ID         string          `json:"id"`
	OrgID      string          `json:"org_id"`
	RuleID     string          `json:"rule_id"`
	Type       string          `json:"type"`
	Severity   string          `json:"severity"`
	Title      string          `json:"title"`
	Details    json.RawMessage `json:"details"`
	DedupeKey  string          `json:"dedupe_key"`
	FiredAt    time.Time       `json:"fired_at"`
	ResolvedAt *time.Time      `json:"resolved_at"`
	ResolveAt  *time.Time      `json:"resolve_at"`
}

type NewAlert struct {
	OrgID, RuleID, Type, Severity, Title, DedupeKey string
	Details                                         map[string]any
	FiredAt                                         time.Time
	ResolveAt                                       *time.Time
}

type Delivery struct {
	ID            string     `json:"id"`
	AlertID       string     `json:"alert_id"`
	ChannelID     string     `json:"channel_id"`
	OrgID         string     `json:"org_id"`
	Event         string     `json:"event"` // fired | resolved
	Status        string     `json:"status"`
	Attempts      int        `json:"attempts"`
	NextAttemptAt time.Time  `json:"next_attempt_at"`
	LastError     string     `json:"last_error"`
	SentAt        *time.Time `json:"sent_at"`
}

type NewDelivery struct {
	AlertID, ChannelID, OrgID, Event string
	At                               time.Time // when it becomes due (the worker's clock, the same clock ClaimDue compares against)
}

// Parameter shapes (validated by the database on write; defaults here are only a safety net).
type budgetParams struct {
	Thresholds []int `json:"thresholds"`
}
type anomalyParams struct {
	Multiplier   float64 `json:"multiplier"`
	MinHourlyUSD float64 `json:"min_hourly_usd"`
	Model        string  `json:"model"`
}
type outageParams struct {
	MinStatus string `json:"min_status"` // outage (default) | degraded
	Provider  string `json:"provider"`   // "" = every provider
}

type windowParams struct {
	ThresholdPct float64 `json:"threshold_pct"` // error_rate
	P95MS        float64 `json:"p95_ms"`        // latency
	WindowMin    int     `json:"window_minutes"`
	MinRequests  int64   `json:"min_requests"`
	Model        string  `json:"model"`
}

// suggestionParams: the suggestion rule (module 3.14b-2). Active while the project (or the organization) has weekly model suggestions nobody has
// looked at yet that would save at least MinSavingsUSD per month.
type suggestionParams struct {
	MinSavingsUSD float64 `json:"min_savings_usd"`
}

// qualityParams: the quality_drop rule (module 3.10b). The average judge score of the last WindowDays days is compared with the
// average of the WindowDays before that.
type qualityParams struct {
	Drop       float64 `json:"drop"`        // fire when the average fell by MORE than this (0.05 = five points of a 0..1 score)
	WindowDays int     `json:"window_days"` // 1-30
	MinScores  int64   `json:"min_scores"`  // each window needs at least this many scores, so a quiet project never alerts on noise
	Model      string  `json:"model"`
}

// securityParams: the security_spike rule (Phase 4, G17). The number of requests the security guardrails REFUSED in the last WindowMinutes is compared with
// the average of the same window at the same time of day over the previous 7 days (a day with nothing counts as zero).
type securityParams struct {
	Multiplier    float64 `json:"multiplier"`     // fire when the count is more than this many times the usual (5 = five times)
	MinBlocked    int64   `json:"min_blocked"`    // and at least this many, so a quiet project never alerts on two refusals
	WindowMinutes int     `json:"window_minutes"` // 5-240
}

// uncheckedParams: the security_unchecked rule. Of the requests that needed a model security check in the last WindowMinutes, more than MaxUncheckedPct percent had a check that could not run (the sidecar was down, slow or missing).
type uncheckedParams struct {
	MaxUncheckedPct float64 `json:"max_unchecked_pct"` // 1-100
	WindowMinutes   int     `json:"window_minutes"`    // 5-240
	MinRequests     int64   `json:"min_requests"`      // so a quiet project never alerts on three requests
}

// Breach is the outcome of evaluating a polled rule.
type Breach struct {
	Key      string // dedupe key: one alert lifecycle per key ("" for single-condition rules, the provider for provider_outage)
	Active   bool
	Severity string
	Title    string
	Details  map[string]any
}
