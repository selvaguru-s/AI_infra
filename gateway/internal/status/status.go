// Package status computes the PUBLIC platform health shown on the status page (module 2.7): per provider and per model,
// from our own traffic (attempt outcomes, minute aggregates in ClickHouse) and from the circuit breakers of every gateway
// instance (published to Redis). It contains no tenant data: only provider/model names and counts.
package status

import (
	"context"
	"fmt"
	"sort"
	"time"
)

const (
	Operational = "operational"
	Degraded    = "degraded"
	Outage      = "outage"
	NoData      = "no_data"
)

type Config struct {
	Window       time.Duration // look-back for provider health (default 5 min)
	FastWindow   time.Duration // short look-back for OUTAGE detection (default 60 s): a long window is diluted by earlier healthy traffic
	ModelWindow  time.Duration // look-back for model health (default 15 min)
	MinAttempts  int64         // below this many attempts a window is "not enough data" and never alarms (default 10)
	DegradedPct  float64       // failure rate that makes a provider/model degraded (default 5)
	OutagePct    float64       // failure rate that makes it an outage (default 50)
	HistoryDays  int           // days of history (default 30)
	IncidentDays int           // days scanned for incidents (default 7)
}

func (c Config) withDefaults() Config {
	if c.Window <= 0 {
		c.Window = 5 * time.Minute
	}
	if c.FastWindow <= 0 {
		c.FastWindow = 60 * time.Second
	}
	if c.ModelWindow <= 0 {
		c.ModelWindow = 15 * time.Minute
	}
	if c.MinAttempts <= 0 {
		c.MinAttempts = 10
	}
	if c.DegradedPct <= 0 {
		c.DegradedPct = 5
	}
	if c.OutagePct <= 0 {
		c.OutagePct = 50
	}
	if c.HistoryDays <= 0 {
		c.HistoryDays = 30
	}
	if c.IncidentDays <= 0 {
		c.IncidentDays = 7
	}
	return c
}

type Counts struct{ Attempts, Failures int64 }

type BreakerState struct {
	Instance string `json:"instance"`
	Key      string `json:"key"` // "provider/provider-model-id" (platform routes only)
	Open     bool   `json:"open"`
	HalfOpen bool   `json:"half_open"`
}

// Source is where the numbers come from (ClickHouse + Redis in production, a fake in tests).
type Source interface {
	ProviderWindow(ctx context.Context, since time.Time) (map[string]Counts, error)
	ModelWindow(ctx context.Context, since time.Time) (map[string]Counts, error)
	// ProviderSeries returns attempts/failures per provider per time bucket ("hour" or "minute"), oldest first.
	ProviderSeries(ctx context.Context, since time.Time, bucket string) (map[string][]Bucket, error)
	Breakers(ctx context.Context) ([]BreakerState, error)
}

type Bucket struct {
	Start time.Time
	Counts
}

type ProviderStatus struct {
	Name           string  `json:"name"`
	Status         string  `json:"status"`
	Reason         string  `json:"reason,omitempty"`
	Attempts       int64   `json:"attempts"`
	Failures       int64   `json:"failures"`
	FailureRatePct float64 `json:"failure_rate_pct"`
	RoutesOpen     int     `json:"routes_open"`
	RoutesTotal    int     `json:"routes_total"`
}

type ModelStatus struct {
	Name         string  `json:"name"`
	Status       string  `json:"status"`
	Requests     int64   `json:"requests"`
	Errors       int64   `json:"errors"`
	ErrorRatePct float64 `json:"error_rate_pct"`
}

type Day struct {
	Date      string  `json:"date"`
	Status    string  `json:"status"`
	UptimePct float64 `json:"uptime_pct"` // share of hours with traffic that were fully operational
	Attempts  int64   `json:"attempts"`
}

type Incident struct {
	Provider    string     `json:"provider"`
	Status      string     `json:"status"` // the worst status reached
	StartedAt   time.Time  `json:"started_at"`
	EndedAt     *time.Time `json:"ended_at"` // nil = ongoing
	PeakRatePct float64    `json:"peak_failure_rate_pct"`
}

type History struct {
	Days      []string         `json:"days"`
	Providers map[string][]Day `json:"providers"`
}

type Snapshot struct {
	GeneratedAt   time.Time        `json:"generated_at"`
	WindowSeconds int              `json:"window_seconds"`
	Overall       string           `json:"overall"`
	Providers     []ProviderStatus `json:"providers"`
	Models        []ModelStatus    `json:"models"`
	History       History          `json:"history"`
	Incidents     []Incident       `json:"incidents"`
}

func ratePct(c Counts) float64 {
	if c.Attempts == 0 {
		return 0
	}
	return float64(c.Failures) / float64(c.Attempts) * 100
}

func classify(c Counts, cfg Config) string {
	if c.Attempts < cfg.MinAttempts {
		return Operational
	}
	switch r := ratePct(c); {
	case r >= cfg.OutagePct:
		return Outage
	case r >= cfg.DegradedPct:
		return Degraded
	}
	return Operational
}

var rank = map[string]int{NoData: 0, Operational: 1, Degraded: 2, Outage: 3}

func worse(a, b string) string {
	if rank[b] > rank[a] {
		return b
	}
	return a
}

// Compute builds the snapshot at time `now`.
func Compute(ctx context.Context, src Source, cfg Config, now time.Time) (Snapshot, error) {
	cfg = cfg.withDefaults()
	snap := Snapshot{GeneratedAt: now.UTC(), WindowSeconds: int(cfg.Window.Seconds()), Overall: Operational}

	pw, err := src.ProviderWindow(ctx, now.Add(-cfg.Window))
	if err != nil {
		return snap, err
	}
	fw, err := src.ProviderWindow(ctx, now.Add(-cfg.FastWindow))
	if err != nil {
		return snap, err
	}
	mw, err := src.ModelWindow(ctx, now.Add(-cfg.ModelWindow))
	if err != nil {
		return snap, err
	}
	brs, err := src.Breakers(ctx)
	if err != nil {
		return snap, err
	}

	// circuit breakers: a route is "open" if ANY gateway instance has its breaker open (half-open = probing, not open)
	total, open := map[string]map[string]bool{}, map[string]map[string]bool{}
	for _, b := range brs {
		p := providerOf(b.Key)
		if total[p] == nil {
			total[p], open[p] = map[string]bool{}, map[string]bool{}
		}
		total[p][b.Key] = true
		if b.Open {
			open[p][b.Key] = true
		}
	}
	names := map[string]bool{}
	for p := range pw {
		names[p] = true
	}
	for p := range fw {
		names[p] = true
	}
	for p := range total {
		names[p] = true
	}
	for p := range names {
		c := pw[p]
		ps := ProviderStatus{Name: p, Attempts: c.Attempts, Failures: c.Failures, FailureRatePct: round1(ratePct(c)), RoutesTotal: len(total[p]), RoutesOpen: len(open[p])}
		ps.Status = classify(c, cfg)
		if ps.Status != Operational {
			ps.Reason = "high failure rate in the last " + cfg.Window.String()
		}
		// Outage detection looks at the FAST window: most recent attempts failing, or a breaker open while nothing succeeded lately.
		// (Once a breaker opens, attempts stop, so the slow window cannot keep accumulating failures.)
		f := fw[p]
		switch {
		case classify(f, cfg) == Outage:
			ps.Status, ps.Reason = Outage, fmt.Sprintf("%.0f%% of attempts failed in the last %s", ratePct(f), cfg.FastWindow)
		case ps.RoutesOpen > 0 && f.Attempts-f.Failures == 0:
			ps.Status, ps.Reason = Outage, "circuit breaker open and no successful attempt in the last "+cfg.FastWindow.String()
		case ps.RoutesOpen > 0 && f.Failures >= 3 && ratePct(f) >= cfg.OutagePct/2:
			// an open breaker already proves repeated failures; with a clearly elevated recent failure rate it is an outage
			ps.Status, ps.Reason = Outage, fmt.Sprintf("circuit breaker open and %.0f%% of attempts failed in the last %s", ratePct(f), cfg.FastWindow)
		case ps.RoutesOpen > 0 && rank[ps.Status] < rank[Degraded]:
			ps.Status, ps.Reason = Degraded, "some routes are circuit-broken"
		}
		snap.Providers = append(snap.Providers, ps)
		snap.Overall = worse(snap.Overall, mapProvider(ps.Status))
	}
	sort.Slice(snap.Providers, func(i, j int) bool { return snap.Providers[i].Name < snap.Providers[j].Name })

	for m, c := range mw {
		ms := ModelStatus{Name: m, Requests: c.Attempts, Errors: c.Failures, ErrorRatePct: round1(ratePct(c)), Status: classify(c, cfg)}
		snap.Models = append(snap.Models, ms)
		snap.Overall = worse(snap.Overall, ms.Status)
	}
	sort.Slice(snap.Models, func(i, j int) bool { return snap.Models[i].Name < snap.Models[j].Name })

	// history (daily, from hourly buckets) and incidents (from minute buckets)
	hist, err := src.ProviderSeries(ctx, startOfDay(now).AddDate(0, 0, -(cfg.HistoryDays-1)), "hour")
	if err != nil {
		return snap, err
	}
	snap.History = buildHistory(hist, cfg, now)
	mins, err := src.ProviderSeries(ctx, now.AddDate(0, 0, -cfg.IncidentDays), "minute")
	if err != nil {
		return snap, err
	}
	snap.Incidents = buildIncidents(mins, cfg, now)
	snap.ensureLists()
	return snap, nil
}

// ensureLists makes the public JSON always carry arrays: a nil slice would serialize as null and break clients that call .map on it.
func (s *Snapshot) ensureLists() {
	if s.Providers == nil {
		s.Providers = []ProviderStatus{}
	}
	if s.Models == nil {
		s.Models = []ModelStatus{}
	}
	if s.Incidents == nil {
		s.Incidents = []Incident{}
	}
}

// A provider outage that failover hides from users makes the PAGE degraded, not an outage of the service: the overall
// "outage" is reserved for models users can actually see failing.
func mapProvider(s string) string {
	if s == Outage {
		return Degraded
	}
	return s
}

func providerOf(key string) string {
	for i := 0; i < len(key); i++ {
		if key[i] == '/' {
			return key[:i]
		}
	}
	return key
}

func round1(v float64) float64 { return float64(int64(v*10+0.5)) / 10 }

func startOfDay(t time.Time) time.Time {
	t = t.UTC()
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC)
}

func buildHistory(series map[string][]Bucket, cfg Config, now time.Time) History {
	first := startOfDay(now).AddDate(0, 0, -(cfg.HistoryDays - 1))
	h := History{Providers: map[string][]Day{}}
	for d := 0; d < cfg.HistoryDays; d++ {
		h.Days = append(h.Days, first.AddDate(0, 0, d).Format("2006-01-02"))
	}
	for p, buckets := range series {
		type agg struct {
			status         string
			hours, okHours int
			attempts       int64
		}
		perDay := map[string]*agg{}
		for _, b := range buckets {
			day := b.Start.UTC().Format("2006-01-02")
			a := perDay[day]
			if a == nil {
				a = &agg{status: NoData}
				perDay[day] = a
			}
			a.attempts += b.Attempts
			if b.Attempts == 0 {
				continue
			}
			a.hours++
			st := classify(b.Counts, cfg)
			if b.Attempts < cfg.MinAttempts { // too little traffic to judge an hour: count it as fine
				st = Operational
			}
			if st == Operational {
				a.okHours++
			}
			a.status = worse(a.status, st)
		}
		days := make([]Day, len(h.Days))
		for i, ds := range h.Days {
			d := Day{Date: ds, Status: NoData}
			if a := perDay[ds]; a != nil && a.hours > 0 {
				d.Status, d.Attempts = a.status, a.attempts
				d.UptimePct = round1(float64(a.okHours) / float64(a.hours) * 100)
			}
			days[i] = d
		}
		h.Providers[p] = days
	}
	return h
}

// buildIncidents finds runs of minutes in which the trailing-window failure rate of a provider was degraded or worse.
func buildIncidents(series map[string][]Bucket, cfg Config, now time.Time) []Incident {
	var out []Incident
	win := int(cfg.Window / time.Minute)
	if win < 1 {
		win = 1
	}
	for p, buckets := range series {
		byMin := map[int64]Counts{}
		for _, b := range buckets {
			byMin[b.Start.Unix()/60] = b.Counts
		}
		if len(buckets) == 0 {
			continue
		}
		startMin, endMin := buckets[0].Start.Unix()/60, now.Unix()/60
		var cur *Incident
		lastBad := int64(0)
		flush := func(end int64) {
			if cur == nil {
				return
			}
			if end-startOf(cur) >= 2 { // ignore blips shorter than 2 minutes
				if end < endMin-1 {
					e := time.Unix((end+1)*60, 0).UTC()
					cur.EndedAt = &e
				}
				out = append(out, *cur)
			}
			cur = nil
		}
		for m := startMin; m <= endMin; m++ {
			var c Counts
			for k := m - int64(win) + 1; k <= m; k++ {
				x := byMin[k]
				c.Attempts += x.Attempts
				c.Failures += x.Failures
			}
			st := classify(c, cfg)
			if st == Operational {
				if cur != nil && m-lastBad > 2 { // quiet for 3 minutes: the incident is over
					flush(lastBad)
				}
				continue
			}
			lastBad = m
			if cur == nil {
				cur = &Incident{Provider: p, Status: st, StartedAt: time.Unix(m*60, 0).UTC()}
			}
			cur.Status = worse(cur.Status, st)
			if r := round1(ratePct(c)); r > cur.PeakRatePct {
				cur.PeakRatePct = r
			}
		}
		flush(lastBad)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].StartedAt.After(out[j].StartedAt) })
	if len(out) > 20 {
		out = out[:20]
	}
	return out
}

func startOf(i *Incident) int64 { return i.StartedAt.Unix() / 60 }
