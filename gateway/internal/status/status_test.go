package status

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

type fakeSrc struct {
	pw, mw, fast map[string]Counts // fast: the short window (defaults to pw when nil)
	hour         map[string][]Bucket
	minute       map[string][]Bucket
	br           []BreakerState
}

func (f *fakeSrc) ProviderWindow(_ context.Context, since time.Time) (map[string]Counts, error) {
	if f.fast != nil && now.Sub(since) <= time.Minute {
		return f.fast, nil
	}
	return f.pw, nil
}
func (f *fakeSrc) ModelWindow(context.Context, time.Time) (map[string]Counts, error) {
	return f.mw, nil
}
func (f *fakeSrc) ProviderSeries(_ context.Context, _ time.Time, b string) (map[string][]Bucket, error) {
	if b == "minute" {
		return f.minute, nil
	}
	return f.hour, nil
}
func (f *fakeSrc) Breakers(context.Context) ([]BreakerState, error) { return f.br, nil }

var now = time.Date(2026, 11, 15, 12, 30, 0, 0, time.UTC)

func prov(s Snapshot, name string) ProviderStatus {
	for _, p := range s.Providers {
		if p.Name == name {
			return p
		}
	}
	return ProviderStatus{}
}

func TestProviderStatusFromFailureRate(t *testing.T) {
	src := &fakeSrc{pw: map[string]Counts{
		"openai":    {Attempts: 1000, Failures: 10}, // 1%: fine
		"anthropic": {Attempts: 200, Failures: 20},  // 10%: degraded
		"google":    {Attempts: 100, Failures: 80},  // 80%: outage
		"deepseek":  {Attempts: 5, Failures: 5},     // 100% but only 5 attempts: not enough data to alarm
	}}
	s, err := Compute(context.Background(), src, Config{}, now)
	if err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{"openai": Operational, "anthropic": Degraded, "google": Outage, "deepseek": Operational} {
		if got := prov(s, name).Status; got != want {
			t.Errorf("%s: %s want %s", name, got, want)
		}
	}
	if p := prov(s, "google"); p.FailureRatePct != 80 || p.Reason == "" {
		t.Fatalf("%+v", p)
	}
}

func TestCircuitBreakersDriveStatusEvenWithoutTraffic(t *testing.T) {
	src := &fakeSrc{pw: map[string]Counts{"openai": {Attempts: 500, Failures: 0}}, br: []BreakerState{
		{Instance: "a", Key: "openai/gpt-5-mini", Open: true}, {Instance: "b", Key: "openai/gpt-5-mini", Open: false}, // ONE instance has it open: open
		{Instance: "a", Key: "openai/gpt-5", Open: false},
		{Instance: "a", Key: "azure-openai/gpt-5-mini", Open: true}, {Instance: "a", Key: "azure-openai/gpt-5", Open: true},
		{Instance: "a", Key: "anthropic/claude", HalfOpen: true}, // probing: not open
	}}
	s, _ := Compute(context.Background(), src, Config{}, now)
	if p := prov(s, "openai"); p.Status != Degraded || p.RoutesOpen != 1 || p.RoutesTotal != 2 {
		t.Fatalf("some routes open => degraded: %+v", p)
	}
	if p := prov(s, "azure-openai"); p.Status != Outage || p.RoutesOpen != 2 || p.Reason == "" {
		t.Fatalf("every route open => outage even with zero traffic: %+v", p)
	}
	if p := prov(s, "anthropic"); p.Status != Operational {
		t.Fatalf("half-open is a probe, not an outage: %+v", p)
	}
}

func TestModelStatusAndOverall(t *testing.T) {
	src := &fakeSrc{pw: map[string]Counts{"google": {Attempts: 100, Failures: 100}}, mw: map[string]Counts{"gpt-5-mini": {Requests(), 0}, "gemini": {200, 2}}}
	s, _ := Compute(context.Background(), src, Config{}, now)
	if s.Overall != Degraded {
		t.Fatalf("a provider outage that failover hides is a degraded service, not an outage: %s", s.Overall)
	}
	src.mw["gemini"] = Counts{200, 120} // users now SEE failures on a model
	s, _ = Compute(context.Background(), src, Config{}, now)
	if s.Overall != Outage || s.Models[0].Name != "gemini" || s.Models[0].Status != Outage || s.Models[0].ErrorRatePct != 60 {
		t.Fatalf("%s %+v", s.Overall, s.Models)
	}
	src = &fakeSrc{pw: map[string]Counts{"openai": {Attempts: 100, Failures: 0}}, mw: map[string]Counts{"gpt-5-mini": {100, 0}}}
	if s, _ = Compute(context.Background(), src, Config{}, now); s.Overall != Operational {
		t.Fatal(s.Overall)
	}
}

func Requests() int64 { return 50 }

func TestThresholdsAreConfigurable(t *testing.T) {
	src := &fakeSrc{pw: map[string]Counts{"openai": {Attempts: 100, Failures: 3}}}
	if s, _ := Compute(context.Background(), src, Config{DegradedPct: 2}, now); prov(s, "openai").Status != Degraded {
		t.Fatal("3% with a 2% threshold")
	}
	if s, _ := Compute(context.Background(), src, Config{MinAttempts: 500}, now); prov(s, "openai").Status != Operational {
		t.Fatal("below the minimum volume")
	}
}

func hourly(day string, hour int, a, f int64) Bucket {
	d, _ := time.Parse("2006-01-02", day)
	return Bucket{Start: d.Add(time.Duration(hour) * time.Hour), Counts: Counts{a, f}}
}

func TestDailyHistory(t *testing.T) {
	src := &fakeSrc{hour: map[string][]Bucket{"openai": {
		hourly("2026-11-13", 9, 100, 0), hourly("2026-11-13", 10, 100, 1), // perfect day
		hourly("2026-11-14", 9, 100, 0), hourly("2026-11-14", 10, 100, 70), hourly("2026-11-14", 11, 100, 10), // an outage hour and a degraded hour
		hourly("2026-11-15", 3, 4, 4), // 100% failures but only 4 attempts: ignored
	}}}
	s, _ := Compute(context.Background(), src, Config{HistoryDays: 5}, now)
	days := s.History.Providers["openai"]
	if len(s.History.Days) != 5 || len(days) != 5 || s.History.Days[0] != "2026-11-11" || s.History.Days[4] != "2026-11-15" {
		t.Fatalf("%v", s.History.Days)
	}
	by := map[string]Day{}
	for _, d := range days {
		by[d.Date] = d
	}
	if by["2026-11-11"].Status != NoData || by["2026-11-12"].Status != NoData {
		t.Fatal("days without traffic say so")
	}
	if d := by["2026-11-13"]; d.Status != Operational || d.UptimePct != 100 {
		t.Fatalf("%+v", d)
	}
	if d := by["2026-11-14"]; d.Status != Outage || d.UptimePct != 33.3 || d.Attempts != 300 {
		t.Fatalf("worst hour wins; uptime = share of fully fine hours: %+v", d)
	}
	if d := by["2026-11-15"]; d.Status != Operational {
		t.Fatalf("too little traffic never counts as an outage: %+v", d)
	}
}

func minuteSeries(start time.Time, spec map[int][2]int64, n int) []Bucket {
	var out []Bucket
	for i := 0; i < n; i++ {
		c := spec[i]
		out = append(out, Bucket{Start: start.Add(time.Duration(i) * time.Minute), Counts: Counts{c[0], c[1]}})
	}
	return out
}

func TestIncidentsAreDetectedWithStartEndAndPeak(t *testing.T) {
	start := now.Add(-120 * time.Minute)
	spec := map[int][2]int64{}
	for i := 0; i < 120; i++ {
		spec[i] = [2]int64{10, 0}
	}
	for i := 40; i < 50; i++ { // ten minutes of 100% failures
		spec[i] = [2]int64{10, 10}
	}
	for i := 100; i < 120; i++ { // ongoing right now
		spec[i] = [2]int64{10, 9}
	}
	src := &fakeSrc{minute: map[string][]Bucket{"openai": minuteSeries(start, spec, 120)}}
	s, _ := Compute(context.Background(), src, Config{}, now)
	if len(s.Incidents) != 2 {
		t.Fatalf("%+v", s.Incidents)
	}
	cur, old := s.Incidents[0], s.Incidents[1]
	if cur.EndedAt != nil || cur.Status != Outage || cur.Provider != "openai" || cur.PeakRatePct < 85 {
		t.Fatalf("the ongoing incident has no end: %+v", cur)
	}
	if old.EndedAt == nil || old.Status != Outage || old.PeakRatePct != 100 || old.StartedAt.After(start.Add(41*time.Minute)) || old.EndedAt.Before(start.Add(50*time.Minute)) {
		t.Fatalf("a finished incident: %+v", old)
	}
}

func TestOneMinuteBlipIsNotAnIncident(t *testing.T) {
	spec := map[int][2]int64{}
	for i := 0; i < 60; i++ {
		spec[i] = [2]int64{100, 0}
	}
	spec[30] = [2]int64{100, 7} // 7% for one minute: the 5-minute window dips to ~1.4%
	src := &fakeSrc{minute: map[string][]Bucket{"openai": minuteSeries(now.Add(-60*time.Minute), spec, 60)}}
	if s, _ := Compute(context.Background(), src, Config{}, now); len(s.Incidents) != 0 {
		t.Fatalf("%+v", s.Incidents)
	}
}

func TestOutageIsDetectedQuicklyEvenWhenTheLongWindowIsDilutedByHealthyHistory(t *testing.T) {
	// 5 minutes: 2000 healthy attempts then a sudden total failure. The 5-minute rate is only ~2.4%, the last minute is 100%.
	src := &fakeSrc{pw: map[string]Counts{"openai": {Attempts: 2050, Failures: 50}}, fast: map[string]Counts{"openai": {Attempts: 50, Failures: 50}}}
	s, _ := Compute(context.Background(), src, Config{}, now)
	if p := prov(s, "openai"); p.Status != Outage || !contains(p.Reason, "attempts failed") {
		t.Fatalf("red within a minute despite the diluted 5-minute window: %+v", p)
	}
	// an open breaker with healthy traffic in the last minute is only a degradation
	src = &fakeSrc{pw: map[string]Counts{"openai": {Attempts: 500, Failures: 5}}, fast: map[string]Counts{"openai": {Attempts: 100, Failures: 1}}, br: []BreakerState{{Key: "openai/gpt-5", Open: true}, {Key: "openai/gpt-5-mini"}}}
	if s, _ = Compute(context.Background(), src, Config{}, now); prov(s, "openai").Status != Degraded {
		t.Fatalf("%+v", prov(s, "openai"))
	}
	// an open breaker and not a single success lately (the circuit stopped the attempts): outage
	src = &fakeSrc{pw: map[string]Counts{"openai": {Attempts: 500, Failures: 5}}, fast: map[string]Counts{"openai": {Attempts: 3, Failures: 3}}, br: []BreakerState{{Key: "openai/gpt-5", Open: true}, {Key: "openai/gpt-5-mini"}}}
	if s, _ = Compute(context.Background(), src, Config{}, now); prov(s, "openai").Status != Outage {
		t.Fatalf("%+v", prov(s, "openai"))
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}

func TestOpenBreakerWithAnElevatedRecentFailureRateIsAnOutage(t *testing.T) {
	// 5 failures among 13 recent attempts (38%) and a breaker that opened: not diluted away by the healthy attempts
	src := &fakeSrc{pw: map[string]Counts{"openai": {Attempts: 300, Failures: 5}}, fast: map[string]Counts{"openai": {Attempts: 13, Failures: 5}}, br: []BreakerState{{Key: "openai/gpt-5-mini", Open: true}}}
	if s, _ := Compute(context.Background(), src, Config{}, now); prov(s, "openai").Status != Outage {
		t.Fatalf("%+v", prov(s, "openai"))
	}
	// the same failures without an open breaker (and below the 50% rate) are not an outage yet
	src.br = nil
	if s, _ := Compute(context.Background(), src, Config{}, now); prov(s, "openai").Status == Outage {
		t.Fatal("no breaker, 38% failures: not an outage")
	}
}

func TestSnapshotListsAreNeverNull(t *testing.T) {
	// no traffic at all: the public JSON must still have arrays, not null (the status page calls .map on them)
	empty := Snapshot{}
	empty.ensureLists()
	b, err := json.Marshal(empty)
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{`"providers":[]`, `"models":[]`, `"incidents":[]`} {
		if !strings.Contains(string(b), f) {
			t.Fatalf("%s missing in %s", f, b)
		}
	}
}
