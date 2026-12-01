package alerts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"time"
)

// BudgetEvent is a budget.threshold event published by the gateway (Redis stream gw:events).
type BudgetEvent struct {
	Scope, Tag, KeyID, KeyPrefix, OrgID, ProjectID, Period, PeriodID string
	Threshold                                                        int
	SpentUSD, LimitUSD                                               float64
}

// EventSource yields unprocessed budget events; ack must be called once they are safely turned into alerts.
type EventSource interface {
	Next(ctx context.Context) (events []BudgetEvent, ack func(context.Context) error, err error)
}

type Engine struct {
	Store       Store
	Metrics     Metrics
	Events      EventSource // nil: budget alerts disabled
	Sender      Sender
	Now         func() time.Time
	Log         *slog.Logger
	MaxAttempts int // delivery attempts before giving up (default 6)
}

func (e *Engine) now() time.Time {
	if e.Now != nil {
		return e.Now()
	}
	return time.Now()
}

func (e *Engine) log() *slog.Logger {
	if e.Log != nil {
		return e.Log
	}
	return slog.Default()
}

var polled = map[string]bool{"spend_anomaly": true, "error_rate": true, "latency": true, "provider_outage": true, "quality_drop": true, "suggestion": true, "security_spike": true, "security_unchecked": true}

// Tick runs one full cycle. It is safe to call often and from several workers: the database allows one open alert per
// condition and one delivery per (alert, channel, event), and deliveries are claimed before they are sent.
func (e *Engine) Tick(ctx context.Context) error {
	now := e.now()
	rules, err := e.Store.Rules(ctx)
	if err != nil {
		return fmt.Errorf("load rules: %w", err)
	}
	channels, err := e.Store.Channels(ctx)
	if err != nil {
		return fmt.Errorf("load channels: %w", err)
	}
	open, err := e.Store.OpenAlerts(ctx)
	if err != nil {
		return fmt.Errorf("load open alerts: %w", err)
	}
	byRule := map[string]Rule{}
	for _, r := range rules {
		byRule[r.ID] = r
	}
	openKey := map[string]Alert{}
	for _, a := range open {
		openKey[a.RuleID+"|"+a.DedupeKey] = a
	}

	e.budgetEvents(ctx, now, rules, channels, openKey)
	e.polledRules(ctx, now, rules, channels, byRule, open, openKey)
	e.autoResolve(ctx, now, open)
	return e.deliver(ctx, e.now(), channels, byRule) // a fresh clock reading: what was queued earlier in this very cycle is due
}

// enqueue queues a notification for each enabled channel of the rule (same org only).
func (e *Engine) enqueue(ctx context.Context, rule Rule, a Alert, event string, channels map[string]Channel) {
	var ds []NewDelivery
	for _, id := range rule.ChannelIDs {
		if c, ok := channels[id]; ok && c.Enabled && c.OrgID == rule.OrgID {
			ds = append(ds, NewDelivery{AlertID: a.ID, ChannelID: id, OrgID: rule.OrgID, Event: event, At: e.now()})
		}
	}
	if err := e.Store.EnqueueDeliveries(ctx, ds); err != nil {
		e.log().Error("could not queue notifications", "alert", a.ID, "err", err)
	}
}

// ---------------------------------------------------------------- budget events

func periodEnd(period, periodID string) (time.Time, bool) {
	switch period {
	case "daily":
		if t, err := time.Parse("20060102", periodID); err == nil {
			return t.AddDate(0, 0, 1), true
		}
	case "monthly":
		if t, err := time.Parse("200601", periodID); err == nil {
			return t.AddDate(0, 1, 0), true
		}
	}
	return time.Time{}, false
}

func (e *Engine) budgetEvents(ctx context.Context, now time.Time, rules []Rule, channels map[string]Channel, openKey map[string]Alert) {
	if e.Events == nil {
		return
	}
	evs, ack, err := e.Events.Next(ctx)
	if err != nil {
		e.log().Warn("could not read budget events", "err", err)
		return
	}
	failed := false
	for _, ev := range evs {
		end, ok := periodEnd(ev.Period, ev.PeriodID)
		if !ok || !end.After(now) { // malformed, or an event from a period that is already over: nothing to alert about
			continue
		}
		subject := "key " + ev.KeyPrefix
		if ev.Scope == "tag" {
			subject = "tag " + ev.Tag
		}
		sev := "info"
		if ev.Threshold >= 100 {
			sev = "critical"
		} else if ev.Threshold >= 80 {
			sev = "warning"
		}
		for _, r := range rules {
			if r.Type != "budget" || !r.Enabled || r.OrgID != ev.OrgID || (r.ProjectID != "" && r.ProjectID != ev.ProjectID) {
				continue
			}
			var p budgetParams
			_ = json.Unmarshal(r.Params, &p)
			match := false
			for _, t := range p.Thresholds {
				match = match || t == ev.Threshold
			}
			if !match {
				continue
			}
			key := fmt.Sprintf("%s:%s:%d", ev.KeyID, ev.PeriodID, ev.Threshold)
			if _, exists := openKey[r.ID+"|"+key]; exists {
				continue
			}
			resolveAt := end
			a, created, err := e.Store.CreateAlert(ctx, NewAlert{OrgID: r.OrgID, RuleID: r.ID, Type: "budget", Severity: sev, DedupeKey: key, FiredAt: now, ResolveAt: &resolveAt,
				Title:   fmt.Sprintf("Budget %d%% reached for %s (%s): $%.2f of $%.2f", ev.Threshold, subject, ev.Period, ev.SpentUSD, ev.LimitUSD),
				Details: map[string]any{"scope": scopeOr(ev.Scope), "subject": subject, "period": ev.Period, "period_id": ev.PeriodID, "threshold_pct": ev.Threshold, "spent_usd": ev.SpentUSD, "limit_usd": ev.LimitUSD, "project_id": ev.ProjectID}})
			if err != nil {
				e.log().Error("could not create budget alert", "err", err)
				failed = true
				continue
			}
			if created {
				openKey[r.ID+"|"+key] = a
				e.enqueue(ctx, r, a, "fired", channels)
			}
		}
	}
	if !failed { // leave the events unacknowledged when storing failed: they are retried on the next tick
		if err := ack(ctx); err != nil {
			e.log().Warn("could not acknowledge budget events", "err", err)
		}
	}
}

func scopeOr(s string) string {
	if s == "" {
		return "key"
	}
	return s
}

// ---------------------------------------------------------------- polled rules

func (e *Engine) polledRules(ctx context.Context, now time.Time, rules []Rule, channels map[string]Channel, byRule map[string]Rule, open []Alert, openKey map[string]Alert) {
	for _, r := range rules {
		if !polled[r.Type] {
			continue
		}
		mine := map[string]Alert{} // this rule's open alerts by key
		for k, a := range openKey {
			if a.RuleID == r.ID {
				mine[a.DedupeKey] = a
				_ = k
			}
		}
		if !r.Enabled {
			for _, a := range mine { // a disabled rule closes its open alerts quietly
				_ = e.Store.ResolveAlert(ctx, a.ID, now)
			}
			continue
		}
		breaches, err := Evaluate(ctx, e.Metrics, r, now)
		if err != nil {
			e.log().Warn("rule evaluation failed", "rule", r.ID, "type", r.Type, "err", err) // never resolve or fire on an error
			continue
		}
		seen := map[string]bool{}
		for _, b := range breaches {
			seen[b.Key] = true
			cur, isOpen := mine[b.Key]
			switch {
			case b.Active && !isOpen:
				a, created, err := e.Store.CreateAlert(ctx, NewAlert{OrgID: r.OrgID, RuleID: r.ID, Type: r.Type, Severity: b.Severity, Title: b.Title, Details: b.Details, DedupeKey: b.Key, FiredAt: now})
				if err != nil {
					e.log().Error("could not create alert", "rule", r.ID, "err", err)
				} else if created {
					e.enqueue(ctx, r, a, "fired", channels)
				}
			case !b.Active && isOpen:
				if err := e.Store.ResolveAlert(ctx, cur.ID, now); err != nil {
					e.log().Error("could not resolve alert", "alert", cur.ID, "err", err)
					continue
				}
				cur.ResolvedAt = &now
				e.enqueue(ctx, r, cur, "resolved", channels)
			}
		}
		for key, a := range mine { // an open alert whose key is no longer reported (e.g. a provider left the status): it is over
			if !seen[key] {
				if err := e.Store.ResolveAlert(ctx, a.ID, now); err == nil {
					a.ResolvedAt = &now
					e.enqueue(ctx, r, a, "resolved", channels)
				}
			}
		}
	}
}

func (e *Engine) autoResolve(ctx context.Context, now time.Time, open []Alert) {
	for _, a := range open {
		if a.ResolveAt != nil && !a.ResolveAt.After(now) {
			if err := e.Store.ResolveAlert(ctx, a.ID, now); err != nil {
				e.log().Error("could not auto-resolve alert", "alert", a.ID, "err", err)
			}
		}
	}
}

// ---------------------------------------------------------------- deliveries

func backoff(attempts int) time.Duration {
	d := time.Minute << max(attempts-1, 0)
	return min(d, 30*time.Minute)
}

func (e *Engine) deliver(ctx context.Context, now time.Time, channels map[string]Channel, byRule map[string]Rule) error {
	max := e.MaxAttempts
	if max == 0 {
		max = 6
	}
	ds, err := e.Store.ClaimDue(ctx, now, 50, 2*time.Minute)
	if err != nil {
		return fmt.Errorf("claim deliveries: %w", err)
	}
	if len(ds) == 0 {
		return nil
	}
	ids := make([]string, 0, len(ds))
	for _, d := range ds {
		ids = append(ids, d.AlertID)
	}
	alerts, err := e.Store.GetAlerts(ctx, ids)
	if err != nil {
		return fmt.Errorf("load alerts: %w", err)
	}
	for _, d := range ds {
		a, okA := alerts[d.AlertID]
		ch, okC := channels[d.ChannelID]
		if !okA || !okC || !ch.Enabled {
			_ = e.Store.FinishDelivery(ctx, d.ID, "skipped", "channel disabled or removed", nil, nil)
			continue
		}
		sctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		err := e.Sender.Send(sctx, ch, Payload{Event: d.Event, Alert: a, RuleName: byRule[a.RuleID].Name, OrgID: a.OrgID})
		cancel()
		var se *SendError
		switch {
		case err == nil:
			t := e.now()
			_ = e.Store.FinishDelivery(ctx, d.ID, "sent", "", nil, &t)
		case errors.Is(err, ErrNotConfigured):
			_ = e.Store.FinishDelivery(ctx, d.ID, "skipped", err.Error(), nil, nil)
		case errors.As(err, &se) && se.Permanent, d.Attempts >= max: // d.Attempts already counts this try
			e.log().Warn("notification failed permanently", "delivery", d.ID, "channel", ch.Type, "attempts", d.Attempts, "err", err)
			_ = e.Store.FinishDelivery(ctx, d.ID, "failed", trunc(err.Error()), nil, nil)
		default:
			retry := now.Add(backoff(d.Attempts))
			e.log().Warn("notification failed, will retry", "delivery", d.ID, "channel", ch.Type, "attempt", d.Attempts, "retry_at", retry, "err", err)
			_ = e.Store.FinishDelivery(ctx, d.ID, "pending", trunc(err.Error()), &retry, nil)
		}
	}
	return nil
}

func trunc(s string) string {
	if len(s) > 300 {
		return s[:300]
	}
	return s
}

var _ = strconv.Itoa
