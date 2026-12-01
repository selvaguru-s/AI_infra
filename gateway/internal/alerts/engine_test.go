package alerts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// ---------------------------------------------------------------- fakes

type memStore struct {
	mu         sync.Mutex
	rules      []Rule
	channels   map[string]Channel
	alerts     []*Alert
	deliveries []*Delivery
	n          int
}

func (m *memStore) Rules(context.Context) ([]Rule, error) { return m.rules, nil }
func (m *memStore) Channels(context.Context) (map[string]Channel, error) {
	return m.channels, nil
}
func (m *memStore) OpenAlerts(context.Context) ([]Alert, error) {
	var out []Alert
	for _, a := range m.alerts {
		if a.ResolvedAt == nil {
			out = append(out, *a)
		}
	}
	return out, nil
}
func (m *memStore) CreateAlert(_ context.Context, n NewAlert) (Alert, bool, error) {
	for _, a := range m.alerts {
		if a.RuleID == n.RuleID && a.DedupeKey == n.DedupeKey && a.ResolvedAt == nil {
			return Alert{}, false, nil
		}
	}
	m.n++
	d, _ := json.Marshal(n.Details)
	a := &Alert{ID: fmt.Sprintf("a%d", m.n), OrgID: n.OrgID, RuleID: n.RuleID, Type: n.Type, Severity: n.Severity, Title: n.Title, Details: d, DedupeKey: n.DedupeKey, FiredAt: n.FiredAt, ResolveAt: n.ResolveAt}
	m.alerts = append(m.alerts, a)
	return *a, true, nil
}
func (m *memStore) ResolveAlert(_ context.Context, id string, at time.Time) error {
	for _, a := range m.alerts {
		if a.ID == id && a.ResolvedAt == nil {
			a.ResolvedAt = &at
		}
	}
	return nil
}
func (m *memStore) EnqueueDeliveries(_ context.Context, ds []NewDelivery) error {
	for _, d := range ds {
		dup := false
		for _, x := range m.deliveries {
			dup = dup || (x.AlertID == d.AlertID && x.ChannelID == d.ChannelID && x.Event == d.Event)
		}
		if !dup {
			m.n++
			m.deliveries = append(m.deliveries, &Delivery{ID: fmt.Sprintf("d%d", m.n), AlertID: d.AlertID, ChannelID: d.ChannelID, OrgID: d.OrgID, Event: d.Event, Status: "pending"})
		}
	}
	return nil
}
func (m *memStore) ClaimDue(_ context.Context, now time.Time, limit int, lease time.Duration) ([]Delivery, error) {
	var out []Delivery
	for _, d := range m.deliveries {
		if d.Status == "pending" && !d.NextAttemptAt.After(now) && len(out) < limit {
			d.Attempts++
			d.NextAttemptAt = now.Add(lease)
			out = append(out, *d)
		}
	}
	return out, nil
}
func (m *memStore) GetAlerts(_ context.Context, ids []string) (map[string]Alert, error) {
	out := map[string]Alert{}
	for _, a := range m.alerts {
		out[a.ID] = *a
	}
	return out, nil
}
func (m *memStore) FinishDelivery(_ context.Context, id, status, lastErr string, retryAt, sentAt *time.Time) error {
	for _, d := range m.deliveries {
		if d.ID == id {
			d.Status, d.LastError = status, lastErr
			if retryAt != nil {
				d.NextAttemptAt = *retryAt
			}
			d.SentAt = sentAt
		}
	}
	return nil
}
func (m *memStore) open(ruleID string) int {
	n := 0
	for _, a := range m.alerts {
		if a.RuleID == ruleID && a.ResolvedAt == nil {
			n++
		}
	}
	return n
}
func (m *memStore) count(ruleID string) int {
	n := 0
	for _, a := range m.alerts {
		if a.RuleID == ruleID {
			n++
		}
	}
	return n
}

type fakeMetrics struct {
	statuses               map[string]ProviderState
	spend                  map[string]float64 // hour (RFC3339) -> USD
	reqs, errs             int64
	p95                    float64
	p95reqs                int64
	err                    error
	lastProject, lastModel string
	// quality_drop (3.10b): returns (average, scores) for the window [from, to); nil = no scores
	quality     func(from, to time.Time) (float64, int64)
	qualityCall []time.Time // every `from` asked for
	// suggestion (3.14b-2): returns (count, top saving) for the threshold asked
	suggest func(org, project string, min float64) (int64, float64)
	// security_unchecked (M1): returns (requests that needed a model check, how many could not be checked) in [from, to); nil = none
	coverage     func(from, to time.Time) (int64, int64)
	coverageCall []time.Time
	// security_spike (G17): returns the number of refused requests in [from, to); nil = none
	blocked     func(from, to time.Time) int64
	blockedCall []time.Time // every `from` asked for
}

func (f *fakeMetrics) SecurityCoverage(_ context.Context, org, project string, from, to time.Time) (int64, int64, error) {
	f.lastProject = project
	f.coverageCall = append(f.coverageCall, from)
	if f.err != nil || f.coverage == nil {
		return 0, 0, f.err
	}
	n, u := f.coverage(from, to)
	return n, u, nil
}

func (f *fakeMetrics) SecurityBlocked(_ context.Context, org, project string, from, to time.Time) (int64, error) {
	f.lastProject = project
	f.blockedCall = append(f.blockedCall, from)
	if f.err != nil || f.blocked == nil {
		return 0, f.err
	}
	return f.blocked(from, to), nil
}

func (f *fakeMetrics) SpendInHour(_ context.Context, org, project, model string, hour time.Time) (float64, error) {
	f.lastProject, f.lastModel = project, model
	return f.spend[hour.UTC().Format(time.RFC3339)], f.err
}
func (f *fakeMetrics) ServerErrorRate(context.Context, string, string, string, time.Time) (int64, int64, error) {
	return f.reqs, f.errs, f.err
}
func (f *fakeMetrics) QualityAverage(_ context.Context, org, project, model string, from, to time.Time) (float64, int64, error) {
	f.lastProject, f.lastModel = project, model
	f.qualityCall = append(f.qualityCall, from)
	if f.err != nil || f.quality == nil {
		return 0, 0, f.err
	}
	a, n := f.quality(from, to)
	return a, n, nil
}
func (f *fakeMetrics) ProviderStatuses(context.Context) (map[string]ProviderState, error) {
	return f.statuses, f.err
}
func (f *fakeMetrics) LatencyP95(context.Context, string, string, string, time.Time) (float64, int64, error) {
	return f.p95, f.p95reqs, f.err
}

type sentMsg struct{ ch, event, title string }
type fakeSender struct {
	mu   sync.Mutex
	sent []sentMsg
	errs []error // consumed in order; nil entries succeed
}

func (s *fakeSender) Send(_ context.Context, ch Channel, p Payload) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.errs) > 0 {
		e := s.errs[0]
		s.errs = s.errs[1:]
		if e != nil {
			return e
		}
	}
	s.sent = append(s.sent, sentMsg{ch.ID, p.Event, p.Alert.Title})
	return nil
}

type fakeEvents struct {
	batches [][]BudgetEvent
	acked   int
}

func (f *fakeEvents) Next(context.Context) ([]BudgetEvent, func(context.Context) error, error) {
	if len(f.batches) == 0 {
		return nil, func(context.Context) error { return nil }, nil
	}
	b := f.batches[0]
	f.batches = f.batches[1:]
	return b, func(context.Context) error { f.acked++; return nil }, nil
}

const org = "11111111-1111-1111-1111-111111111111"

func setup(rules ...Rule) (*Engine, *memStore, *fakeMetrics, *fakeSender, *time.Time) {
	st := &memStore{rules: rules, channels: map[string]Channel{"c1": {ID: "c1", OrgID: org, Type: "webhook", Enabled: true}, "c2": {ID: "c2", OrgID: org, Type: "slack", Enabled: true}}}
	fm := &fakeMetrics{spend: map[string]float64{}}
	fs := &fakeSender{}
	now := time.Date(2026, 11, 14, 10, 30, 0, 0, time.UTC)
	e := &Engine{Store: st, Metrics: fm, Sender: fs}
	e.Now = func() time.Time { return now }
	return e, st, fm, fs, &now
}

func rule(id, typ, params string, channels ...string) Rule {
	return Rule{ID: id, OrgID: org, Name: id, Type: typ, Params: json.RawMessage(params), ChannelIDs: channels, Enabled: true}
}

func tick(t *testing.T, e *Engine) {
	t.Helper()
	if err := e.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
}

// ---------------------------------------------------------------- spend anomaly: the acceptance scenario

func TestSpendSpikeFiresExactlyOneAlertAndResolves(t *testing.T) {
	e, st, fm, fs, now := setup(rule("r-spend", "spend_anomaly", `{"multiplier":3,"min_hourly_usd":0.5}`, "c1", "c2"))
	hour := func(d time.Time) string { return d.Truncate(time.Hour).Format(time.RFC3339) }
	for d := 1; d <= 7; d++ { // a normal week: $1 in this hour of day
		fm.spend[hour(now.Add(-time.Duration(d)*24*time.Hour))] = 1
	}
	fm.spend[hour(*now)] = 1.5
	tick(t, e)
	if st.count("r-spend") != 0 || len(fs.sent) != 0 {
		t.Fatal("normal traffic: no alert")
	}
	fm.spend[hour(*now)] = 40 // the spike: 40x the usual
	tick(t, e)
	if st.count("r-spend") != 1 || st.open("r-spend") != 1 {
		t.Fatalf("the spike fires one alert: %d", st.count("r-spend"))
	}
	if len(fs.sent) != 2 || fs.sent[0].event != "fired" {
		t.Fatalf("both channels are notified once: %+v", fs.sent)
	}
	for i := 0; i < 5; i++ { // the condition persists over many ticks: still exactly one alert, no repeated notifications
		*now = now.Add(2 * time.Minute)
		fm.spend[hour(*now)] = 41
		tick(t, e)
	}
	if st.count("r-spend") != 1 || len(fs.sent) != 2 {
		t.Fatalf("exactly one alert and no repeats: alerts=%d sent=%d", st.count("r-spend"), len(fs.sent))
	}
	if st.alerts[0].Severity != "critical" {
		t.Fatalf("40x is critical: %s", st.alerts[0].Severity)
	}
	*now = time.Date(2026, 11, 14, 11, 5, 0, 0, time.UTC) // the next hour starts quiet
	fm.spend[hour(*now)] = 0.9
	for d := 1; d <= 7; d++ {
		fm.spend[hour(now.Add(-time.Duration(d)*24*time.Hour))] = 1
	}
	tick(t, e)
	if st.open("r-spend") != 0 || st.alerts[0].ResolvedAt == nil {
		t.Fatal("the alert resolves when the spike is over")
	}
	if len(fs.sent) != 4 || fs.sent[3].event != "resolved" {
		t.Fatalf("a resolved notification goes to each channel: %+v", fs.sent)
	}
	tick(t, e)
	if st.count("r-spend") != 1 || len(fs.sent) != 4 {
		t.Fatal("nothing more happens once resolved")
	}
	*now = now.Add(24 * time.Hour) // the next, separate incident is a NEW alert
	fm.spend[hour(*now)] = 99
	tick(t, e)
	if st.count("r-spend") != 2 {
		t.Fatalf("a later incident opens a new alert: %d", st.count("r-spend"))
	}
}

func TestSpendAnomalyNeedsTheMinimumAndHandlesNoHistory(t *testing.T) {
	e, st, fm, _, now := setup(rule("r", "spend_anomaly", `{"multiplier":3,"min_hourly_usd":0.5}`))
	fm.spend[now.Truncate(time.Hour).Format(time.RFC3339)] = 0.2 // brand-new org: no history, but below the floor
	tick(t, e)
	if st.count("r") != 0 {
		t.Fatal("below min_hourly_usd never alerts")
	}
	fm.spend[now.Truncate(time.Hour).Format(time.RFC3339)] = 2 // above the floor and above 3x(0)
	tick(t, e)
	if st.count("r") != 1 {
		t.Fatal("a new org spending above the floor alerts")
	}
}

func TestProjectAndModelScopeArePassedToTheMetrics(t *testing.T) {
	r := rule("r", "spend_anomaly", `{"multiplier":3,"min_hourly_usd":0.5,"model":"gpt-5"}`)
	r.ProjectID = "p-1"
	e, _, fm, _, _ := setup(r)
	tick(t, e)
	if fm.lastProject != "p-1" || fm.lastModel != "gpt-5" {
		t.Fatalf("%q %q", fm.lastProject, fm.lastModel)
	}
}

// ---------------------------------------------------------------- error rate / latency

func TestErrorRateRespectsMinimumVolumeAndResolves(t *testing.T) {
	e, st, fm, fs, _ := setup(rule("r-err", "error_rate", `{"threshold_pct":5,"window_minutes":5,"min_requests":20}`, "c1"))
	fm.reqs, fm.errs = 10, 10 // 100% errors but only 10 requests: too little data to page anyone
	tick(t, e)
	if st.count("r-err") != 0 {
		t.Fatal("min_requests guards against noise")
	}
	fm.reqs, fm.errs = 200, 6 // 3%
	tick(t, e)
	if st.count("r-err") != 0 {
		t.Fatal("under the threshold")
	}
	fm.reqs, fm.errs = 200, 30 // 15%
	tick(t, e)
	tick(t, e)
	if st.count("r-err") != 1 || len(fs.sent) != 1 || st.alerts[0].Severity != "critical" {
		t.Fatalf("one critical alert: %d %+v", st.count("r-err"), fs.sent)
	}
	fm.reqs, fm.errs = 200, 1
	tick(t, e)
	if st.open("r-err") != 0 || len(fs.sent) != 2 {
		t.Fatal("resolves when the error rate recovers")
	}
}

func TestLatencyRule(t *testing.T) {
	e, st, fm, _, _ := setup(rule("r-lat", "latency", `{"p95_ms":2000,"window_minutes":10,"min_requests":20}`, "c1"))
	fm.p95, fm.p95reqs = 3500, 5
	tick(t, e)
	if st.count("r-lat") != 0 {
		t.Fatal("not enough requests")
	}
	fm.p95reqs = 500
	tick(t, e)
	if st.count("r-lat") != 1 || st.alerts[0].Severity != "warning" {
		t.Fatal("slow p95 alerts")
	}
	fm.p95 = 900
	tick(t, e)
	if st.open("r-lat") != 0 {
		t.Fatal("resolves")
	}
}

func TestMetricErrorsNeverFireOrResolve(t *testing.T) {
	e, st, fm, _, _ := setup(rule("r", "error_rate", `{"threshold_pct":5,"window_minutes":5,"min_requests":20}`, "c1"))
	fm.reqs, fm.errs = 100, 50
	tick(t, e)
	fm.err = errors.New("clickhouse down")
	tick(t, e)
	tick(t, e)
	if st.count("r") != 1 || st.open("r") != 1 {
		t.Fatal("a metrics outage must neither resolve an open alert nor open new ones")
	}
}

func TestDisabledRuleDoesNothingAndClosesItsOpenAlertQuietly(t *testing.T) {
	r := rule("r", "error_rate", `{"threshold_pct":5,"window_minutes":5,"min_requests":20}`, "c1")
	e, st, fm, fs, _ := setup(r)
	fm.reqs, fm.errs = 100, 50
	tick(t, e)
	if st.open("r") != 1 {
		t.Fatal("setup")
	}
	st.rules[0].Enabled = false
	tick(t, e)
	if st.open("r") != 0 || len(fs.sent) != 1 {
		t.Fatalf("disabling closes the alert without a notification: sent=%d", len(fs.sent))
	}
	tick(t, e)
	if st.count("r") != 1 {
		t.Fatal("and nothing fires while disabled")
	}
}

// ---------------------------------------------------------------- budget events

func ev(th int) BudgetEvent {
	return BudgetEvent{Scope: "key", KeyID: "k1", KeyPrefix: "gw_live_ab12", OrgID: org, ProjectID: "p1", Period: "monthly", PeriodID: "202611", Threshold: th, SpentUSD: 8, LimitUSD: 10}
}

func TestBudgetEventsBecomeAlertsOncePerThresholdAndResolveAtPeriodEnd(t *testing.T) {
	e, st, _, fs, now := setup(rule("r-bud", "budget", `{"thresholds":[80,100]}`, "c1"))
	fe := &fakeEvents{batches: [][]BudgetEvent{{ev(50), ev(80)}, {ev(80), ev(100)}}}
	e.Events = fe
	tick(t, e)
	if st.count("r-bud") != 1 || st.alerts[0].Severity != "warning" || len(fs.sent) != 1 {
		t.Fatalf("50%% is not in the rule's thresholds; 80%% is: %d", st.count("r-bud"))
	}
	tick(t, e) // the same 80% event again (e.g. another gateway) + 100%
	if st.count("r-bud") != 2 || len(fs.sent) != 2 || st.alerts[1].Severity != "critical" {
		t.Fatalf("deduplicated 80%%, new 100%%: %d alerts, %d sent", st.count("r-bud"), len(fs.sent))
	}
	if fe.acked != 2 {
		t.Fatalf("events are acknowledged: %d", fe.acked)
	}
	*now = time.Date(2026, 12, 1, 0, 0, 5, 0, time.UTC) // the new month: the budget period is over
	tick(t, e)
	if st.open("r-bud") != 0 || len(fs.sent) != 2 {
		t.Fatalf("budget alerts end with their period, without another notification: open=%d sent=%d", st.open("r-bud"), len(fs.sent))
	}
}

func TestBudgetEventFilters(t *testing.T) {
	other := rule("r-other-org", "budget", `{"thresholds":[80]}`, "c1")
	other.OrgID = "22222222-2222-2222-2222-222222222222"
	proj := rule("r-proj", "budget", `{"thresholds":[80]}`, "c1")
	proj.ProjectID = "p-other"
	off := rule("r-off", "budget", `{"thresholds":[80]}`, "c1")
	off.Enabled = false
	mine := rule("r-mine", "budget", `{"thresholds":[80]}`, "c1")
	e, st, _, _, _ := setup(other, proj, off, mine)
	e.Events = &fakeEvents{batches: [][]BudgetEvent{{ev(80)}}}
	tick(t, e)
	if st.count("r-mine") != 1 || st.count("r-other-org") != 0 || st.count("r-proj") != 0 || st.count("r-off") != 0 {
		t.Fatal("only the enabled rule of the SAME org (and matching project) fires")
	}
	// an event from a finished period is ignored
	old := ev(100)
	old.PeriodID = "202601"
	e.Events = &fakeEvents{batches: [][]BudgetEvent{{old}}}
	tick(t, e)
	if st.count("r-mine") != 1 {
		t.Fatal("stale events do not alert")
	}
}

func TestTagBudgetAlertNamesTheTag(t *testing.T) {
	e, st, _, _, _ := setup(rule("r", "budget", `{"thresholds":[100]}`, "c1"))
	x := ev(100)
	x.Scope, x.Tag, x.KeyID = "tag", "customer=acme", "tag:org:abc"
	e.Events = &fakeEvents{batches: [][]BudgetEvent{{x}}}
	tick(t, e)
	if st.count("r") != 1 || !contains(st.alerts[0].Title, "customer=acme") {
		t.Fatalf("%v", st.alerts)
	}
}

func contains(s, sub string) bool {
	return len(s) >= len(sub) && (func() bool { return indexOf(s, sub) >= 0 })()
}
func indexOf(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}

// ---------------------------------------------------------------- deliveries

func TestTransientFailuresRetryWithBackoffThenSucceed(t *testing.T) {
	e, st, fm, fs, now := setup(rule("r", "error_rate", `{"threshold_pct":5,"window_minutes":5,"min_requests":20}`, "c1"))
	fs.errs = []error{&SendError{Err: errors.New("receiver answered 503")}, &SendError{Err: errors.New("receiver answered 503")}, nil}
	fm.reqs, fm.errs = 100, 50
	tick(t, e)
	d := st.deliveries[0]
	if d.Status != "pending" || d.Attempts != 1 || !d.NextAttemptAt.Equal(now.Add(time.Minute)) || d.LastError == "" {
		t.Fatalf("1st failure: retry in 1 minute: %+v", d)
	}
	tick(t, e)
	if d.Attempts != 1 {
		t.Fatal("not due yet: no attempt")
	}
	*now = now.Add(61 * time.Second)
	tick(t, e)
	if d.Status != "pending" || d.Attempts != 2 || !d.NextAttemptAt.Equal(now.Add(2*time.Minute)) {
		t.Fatalf("2nd failure: backoff doubles: %+v", d)
	}
	*now = now.Add(3 * time.Minute)
	tick(t, e)
	if d.Status != "sent" || d.SentAt == nil || len(fs.sent) != 1 {
		t.Fatalf("3rd attempt succeeds: %+v", d)
	}
}

func TestPermanentFailureAndGivingUp(t *testing.T) {
	e, st, fm, fs, now := setup(rule("r", "error_rate", `{"threshold_pct":5,"window_minutes":5,"min_requests":20}`, "c1", "c2"))
	e.MaxAttempts = 3
	fs.errs = []error{&SendError{Err: errors.New("receiver answered 404"), Permanent: true}, &SendError{Err: errors.New("503")}}
	fm.reqs, fm.errs = 100, 50
	tick(t, e)
	if st.deliveries[0].Status != "failed" {
		t.Fatalf("a permanent error is not retried: %s", st.deliveries[0].Status)
	}
	for i := 0; i < 4 && st.deliveries[1].Status == "pending"; i++ {
		fs.errs = append(fs.errs, &SendError{Err: errors.New("503")})
		*now = now.Add(time.Hour)
		tick(t, e)
	}
	if st.deliveries[1].Status != "failed" || st.deliveries[1].Attempts != 3 {
		t.Fatalf("gives up after MaxAttempts: %+v", st.deliveries[1])
	}
}

func TestEmailWithoutSMTPIsSkippedNotRetried(t *testing.T) {
	e, st, fm, fs, _ := setup(rule("r", "error_rate", `{"threshold_pct":5,"window_minutes":5,"min_requests":20}`, "c1"))
	fs.errs = []error{&SendError{Err: ErrNotConfigured, Permanent: true}}
	fm.reqs, fm.errs = 100, 50
	tick(t, e)
	if st.deliveries[0].Status != "skipped" {
		t.Fatalf("%s", st.deliveries[0].Status)
	}
}

func TestDisabledOrForeignChannelsReceiveNothing(t *testing.T) {
	e, st, fm, fs, _ := setup(rule("r", "error_rate", `{"threshold_pct":5,"window_minutes":5,"min_requests":20}`, "c1", "c2", "ghost", "foreign"))
	st.channels["c2"] = Channel{ID: "c2", OrgID: org, Type: "slack", Enabled: false}
	st.channels["foreign"] = Channel{ID: "foreign", OrgID: "22222222-2222-2222-2222-222222222222", Type: "webhook", Enabled: true}
	fm.reqs, fm.errs = 100, 50
	tick(t, e)
	if len(fs.sent) != 1 || fs.sent[0].ch != "c1" {
		t.Fatalf("only the org's enabled channel: %+v", fs.sent)
	}
}

func TestBackoffCap(t *testing.T) {
	for a, want := range map[int]time.Duration{1: time.Minute, 2: 2 * time.Minute, 3: 4 * time.Minute, 5: 16 * time.Minute, 6: 30 * time.Minute, 20: 30 * time.Minute} {
		if got := backoff(a); got != want {
			t.Errorf("attempt %d: %v want %v", a, got, want)
		}
	}
}

// ---------------------------------------------------------------- provider outage (module 2.7)

func TestProviderOutageFiresOncePerProviderAndResolvesIndependently(t *testing.T) {
	e, st, fm, fs, _ := setup(rule("r-out", "provider_outage", `{"min_status":"outage"}`, "c1"))
	fm.statuses = map[string]ProviderState{"openai": {Status: "operational"}, "anthropic": {Status: "operational"}}
	tick(t, e)
	if st.count("r-out") != 0 {
		t.Fatal("all operational: nothing")
	}
	fm.statuses["openai"] = ProviderState{Status: "outage", Reason: "all routes of this provider are circuit-broken", FailureRatePct: 100, Attempts: 40}
	tick(t, e)
	tick(t, e)
	if st.count("r-out") != 1 || st.alerts[0].Severity != "critical" || st.alerts[0].DedupeKey != "openai" || len(fs.sent) != 1 || !contains(st.alerts[0].Title, "openai") {
		t.Fatalf("one critical alert for openai: %+v sent=%d", st.alerts, len(fs.sent))
	}
	fm.statuses["anthropic"] = ProviderState{Status: "degraded"} // below min_status: no alert
	tick(t, e)
	if st.count("r-out") != 1 {
		t.Fatal("degraded does not alert when min_status is outage")
	}
	fm.statuses["anthropic"] = ProviderState{Status: "outage", FailureRatePct: 90, Attempts: 20}
	tick(t, e)
	if st.count("r-out") != 2 || st.open("r-out") != 2 || len(fs.sent) != 2 {
		t.Fatalf("a second provider gets its own alert: %d open", st.open("r-out"))
	}
	fm.statuses["openai"] = ProviderState{Status: "operational"}
	tick(t, e)
	if st.open("r-out") != 1 || len(fs.sent) != 3 || fs.sent[2].event != "resolved" {
		t.Fatalf("openai recovers: only its alert resolves, with a notification: open=%d sent=%+v", st.open("r-out"), fs.sent)
	}
}

func TestProviderOutageMinStatusDegradedAndProviderFilter(t *testing.T) {
	e, st, fm, _, _ := setup(rule("r-deg", "provider_outage", `{"min_status":"degraded","provider":"google"}`, "c1"))
	fm.statuses = map[string]ProviderState{"google": {Status: "degraded", FailureRatePct: 8}, "openai": {Status: "outage"}}
	tick(t, e)
	if st.count("r-deg") != 1 || st.alerts[0].DedupeKey != "google" || st.alerts[0].Severity != "warning" {
		t.Fatalf("only google, as a warning: %+v", st.alerts)
	}
	delete(fm.statuses, "google") // a provider with no traffic and no breakers vanishes from the status: its alert is over
	tick(t, e)
	if st.open("r-deg") != 0 {
		t.Fatal("an alert for a provider that left the status resolves")
	}
}

func TestMissingStatusSnapshotNeverFiresOrResolves(t *testing.T) {
	e, st, fm, _, _ := setup(rule("r", "provider_outage", `{"min_status":"outage"}`, "c1"))
	fm.statuses = map[string]ProviderState{"openai": {Status: "outage"}}
	tick(t, e)
	fm.err = errors.New("no status snapshot published")
	tick(t, e)
	tick(t, e)
	if st.count("r") != 1 || st.open("r") != 1 {
		t.Fatal("when the status service is down we know nothing: keep what is open, open nothing new")
	}
}

// ---------------------------------------------------------------- quality drop (module 3.10b)

// recentVsBaseline makes the fake answer for the last 7 days (the window that ends after `now`) and the 7 days before it.
func recentVsBaseline(now time.Time, window time.Duration, recent *float64, nRecent *int64, base float64, nBase int64) func(from, to time.Time) (float64, int64) {
	return func(from, to time.Time) (float64, int64) {
		if to.After(now.Add(-window)) {
			return *recent, *nRecent
		}
		return base, nBase
	}
}

func TestQualityDropFiresExactlyOneAlertAndResolves(t *testing.T) {
	e, st, fm, fs, now := setup(rule("r-q", "quality_drop", `{"drop":0.05,"window_days":7,"min_scores":30}`, "c1"))
	recent, nRecent := 0.88, int64(120)
	fm.quality = recentVsBaseline(*now, 7*24*time.Hour, &recent, &nRecent, 0.90, 100)
	tick(t, e)
	if st.count("r-q") != 0 || len(fs.sent) != 0 {
		t.Fatal("a 0.02 dip is below the 0.05 threshold: no alert")
	}
	recent = 0.80            // the forced drop: 0.10 lower
	for i := 0; i < 4; i++ { // the condition persists over many ticks: still exactly one alert and one notification
		tick(t, e)
	}
	if st.count("r-q") != 1 || st.open("r-q") != 1 || len(fs.sent) != 1 || fs.sent[0].event != "fired" {
		t.Fatalf("the drop fires one alert and notifies once: alerts %d sent %+v", st.count("r-q"), fs.sent)
	}
	a := st.alerts[0]
	if a.Type != "quality_drop" || a.Severity != "critical" || !strings.Contains(a.Title, "fell by 0.10") || !strings.Contains(a.Title, "0.80") || !strings.Contains(a.Title, "0.90") {
		t.Fatalf("0.10 is twice the threshold (critical) and the title says what happened: %s / %s", a.Severity, a.Title)
	}
	var d map[string]any
	_ = json.Unmarshal(a.Details, &d)
	if d["recent_avg"] != 0.8 || d["baseline_avg"] != 0.9 || d["recent_scores"] != 120.0 || d["baseline_scores"] != 100.0 || d["window_days"] != 7.0 {
		t.Fatalf("details: %v", d)
	}
	recent = 0.89 // quality recovers
	tick(t, e)
	if st.open("r-q") != 0 || st.alerts[0].ResolvedAt == nil || len(fs.sent) != 2 || fs.sent[1].event != "resolved" {
		t.Fatalf("the alert resolves when the gap closes: %+v", fs.sent)
	}
	tick(t, e)
	if st.count("r-q") != 1 || len(fs.sent) != 2 {
		t.Fatal("nothing more happens once resolved")
	}
	recent = 0.70 // a later, separate drop is a NEW alert
	tick(t, e)
	if st.count("r-q") != 2 {
		t.Fatalf("a later incident opens a new alert: %d", st.count("r-q"))
	}
}

func TestQualityDropNeedsEnoughScoresInBothWindows(t *testing.T) {
	e, st, fm, _, now := setup(rule("r-q", "quality_drop", `{"drop":0.05,"window_days":7,"min_scores":30}`, "c1"))
	recent, nRecent := 0.5, int64(29) // a huge drop but only 29 recent scores
	fm.quality = recentVsBaseline(*now, 7*24*time.Hour, &recent, &nRecent, 0.95, 500)
	tick(t, e)
	if st.count("r-q") != 0 {
		t.Fatal("too few recent scores: stay quiet")
	}
	nRecent = 300
	fm.quality = recentVsBaseline(*now, 7*24*time.Hour, &recent, &nRecent, 0.95, 10) // few baseline scores
	tick(t, e)
	if st.count("r-q") != 0 {
		t.Fatal("too few baseline scores: stay quiet")
	}
	fm.quality = recentVsBaseline(*now, 7*24*time.Hour, &recent, &nRecent, 0.95, 40)
	tick(t, e)
	if st.count("r-q") != 1 {
		t.Fatal("enough on both sides: it fires")
	}
	nRecent = 5 // the data thins out: the alert closes rather than hanging open on noise
	tick(t, e)
	if st.open("r-q") != 0 {
		t.Fatal("it resolves when there is no longer enough data to judge")
	}
}

func TestQualityDropUsesTwoWindowsOfTheConfiguredLengthAndScopes(t *testing.T) {
	r := rule("r-q", "quality_drop", `{"drop":0.05,"window_days":3,"min_scores":1,"model":"gpt-5-mini"}`, "c1")
	r.ProjectID = "proj-9"
	e, _, fm, _, now := setup(r)
	fm.quality = func(from, to time.Time) (float64, int64) { return 0.8, 10 }
	tick(t, e)
	if len(fm.qualityCall) != 2 || !fm.qualityCall[0].Equal(now.Add(-3*24*time.Hour)) || !fm.qualityCall[1].Equal(now.Add(-6*24*time.Hour)) {
		t.Fatalf("the last 3 days, then the 3 days before: %v", fm.qualityCall)
	}
	if fm.lastProject != "proj-9" || fm.lastModel != "gpt-5-mini" {
		t.Fatalf("the rule's project and model scope reach the metric: %q %q", fm.lastProject, fm.lastModel)
	}
}

func TestQualityDropMetricErrorsNeverFireOrResolve(t *testing.T) {
	e, st, fm, _, now := setup(rule("r-q", "quality_drop", `{"drop":0.05,"window_days":7,"min_scores":1}`, "c1"))
	recent, n := 0.5, int64(100)
	fm.quality = recentVsBaseline(*now, 7*24*time.Hour, &recent, &n, 0.9, 100)
	tick(t, e)
	if st.open("r-q") != 1 {
		t.Fatal("setup: an open alert")
	}
	fm.err = errors.New("clickhouse down")
	_ = e.Tick(context.Background())
	if st.open("r-q") != 1 {
		t.Fatal("a metrics error must not resolve an open alert")
	}
}

func (f *fakeMetrics) NewSuggestions(_ context.Context, org, project string, min float64) (int64, float64, error) {
	if f.err != nil || f.suggest == nil {
		return 0, 0, f.err
	}
	n, top := f.suggest(org, project, min)
	return n, top, nil
}

// module 3.14b-2: the suggestion rule is active while new suggestions worth the threshold exist
func TestSuggestionRuleFiresOnceAndResolvesWhenTheyAreLookedAt(t *testing.T) {
	e, st, fm, fs, _ := setup(rule("r-s", "suggestion", `{"min_savings_usd":10}`, "c1"))
	var n int64
	top := 0.0
	var asked []float64
	fm.suggest = func(org, project string, min float64) (int64, float64) { asked = append(asked, min); return n, top }
	tick(t, e)
	if st.count("r-s") != 0 || len(fs.sent) != 0 {
		t.Fatal("no suggestions, no alert")
	}
	n, top = 2, 42.5
	for i := 0; i < 3; i++ {
		tick(t, e)
	}
	if st.count("r-s") != 1 || len(fs.sent) != 1 || fs.sent[0].event != "fired" {
		t.Fatalf("new suggestions fire one alert, once: %d %+v", st.count("r-s"), fs.sent)
	}
	a := st.alerts[0]
	if a.Type != "suggestion" || a.Severity != "info" || !strings.Contains(a.Title, "2 new model suggestion") || !strings.Contains(a.Title, "$42.50") {
		t.Fatalf("%s / %s", a.Severity, a.Title)
	}
	for _, m := range asked {
		if m != 10 {
			t.Fatalf("the rule's threshold is passed on: %v", asked)
		}
	}
	n, top = 0, 0 // the user looked at them (seen / dismissed / applied)
	tick(t, e)
	if st.open("r-s") != 0 || len(fs.sent) != 2 || fs.sent[1].event != "resolved" {
		t.Fatalf("resolves once nothing is new: %+v", fs.sent)
	}
	n, top = 1, 15 // next week's run finds something else: a new alert
	tick(t, e)
	if st.count("r-s") != 2 {
		t.Fatalf("a later batch opens a new alert: %d", st.count("r-s"))
	}
}

// ---------------------------------------------------------------- security spike (G17)

func TestSecuritySpikeFiresOnceResolvesAndStaysQuietBelowTheMinimum(t *testing.T) {
	e, st, fm, fs, now := setup(rule("r-sec", "security_spike", `{"multiplier":5,"min_blocked":10,"window_minutes":60}`, "c1", "c2"))
	cur := int64(2)
	fm.blocked = func(from, to time.Time) int64 {
		if to.After(now.Add(-time.Hour)) { // the window that ends now
			return cur
		}
		return 3 // the same window on each of the previous 7 days: 3 refusals, so "usual" is 3 and 5x is 15
	}
	tick(t, e)
	if st.count("r-sec") != 0 {
		t.Fatal("normal traffic: no alert")
	}
	cur = 9 // three times the usual but under min_blocked (10): too little to page anyone
	tick(t, e)
	if st.count("r-sec") != 0 {
		t.Fatal("below min_blocked never alerts")
	}
	cur = 15 // exactly 5x: not MORE than 5x
	tick(t, e)
	if st.count("r-sec") != 0 {
		t.Fatal("exactly 5x is not above 5x")
	}
	cur = 40
	tick(t, e)
	if st.count("r-sec") != 1 || st.open("r-sec") != 1 || len(fs.sent) != 2 || fs.sent[0].event != "fired" {
		t.Fatalf("the surge fires one alert, both channels hear it once: %d %d %+v", st.count("r-sec"), st.open("r-sec"), fs.sent)
	}
	if !strings.Contains(st.alerts[0].Title, "40 requests refused in the last 60 minutes") || !strings.Contains(st.alerts[0].Title, "3.0 usual") || !strings.Contains(st.alerts[0].Title, "13.3x") {
		t.Fatalf("the title says what happened: %s", st.alerts[0].Title)
	}
	if st.alerts[0].Severity != "warning" {
		t.Fatalf("13x of 3 is a warning: %s", st.alerts[0].Severity)
	}
	for i := 0; i < 4; i++ { // the surge goes on: still one alert, no repeated messages
		*now = now.Add(2 * time.Minute)
		tick(t, e)
	}
	if st.count("r-sec") != 1 || len(fs.sent) != 2 {
		t.Fatalf("exactly one alert and no repeats: %d %d", st.count("r-sec"), len(fs.sent))
	}
	cur = 4
	tick(t, e)
	if st.open("r-sec") != 0 || len(fs.sent) != 4 || fs.sent[3].event != "resolved" {
		t.Fatalf("it resolves when the surge is over, with a message to each channel: %d %+v", st.open("r-sec"), fs.sent)
	}
}

func TestSecuritySpikeWithNoHistoryAndSeverityAndScope(t *testing.T) {
	r := rule("r-sec", "security_spike", `{"multiplier":5,"min_blocked":10,"window_minutes":30}`)
	r.ProjectID = "p-1"
	e, st, fm, _, now := setup(r)
	fm.blocked = func(from, to time.Time) int64 {
		if to.After(now.Add(-time.Hour)) {
			return 120
		}
		return 0 // a new project: no history at all
	}
	tick(t, e)
	if st.count("r-sec") != 1 || fm.lastProject != "p-1" {
		t.Fatalf("a brand-new project with 120 refusals alerts, scoped to its project: %d %q", st.count("r-sec"), fm.lastProject)
	}
	if st.alerts[0].Severity != "critical" || strings.Contains(st.alerts[0].Title, "x)") {
		t.Fatalf("a huge surge is critical, and there is no ratio against nothing: %s %s", st.alerts[0].Severity, st.alerts[0].Title)
	}
	if len(fm.blockedCall) != 8 { // this window and the same window on each of the previous 7 days
		t.Fatalf("eight windows are read: %d", len(fm.blockedCall))
	}
	// the windows are 30 minutes long, ending at the same time of day each day
	if got := fm.blockedCall[0]; !got.Equal(now.Add(-30 * time.Minute)) {
		t.Fatalf("%v", got)
	}
	if got := fm.blockedCall[3]; !got.Equal(now.Add(-3*24*time.Hour - 30*time.Minute)) {
		t.Fatalf("%v", got)
	}
}

func TestSecuritySpikeMetricsErrorNeverFiresOrResolves(t *testing.T) {
	e, st, fm, _, now := setup(rule("r-sec", "security_spike", `{"multiplier":5,"min_blocked":10,"window_minutes":60}`))
	fm.blocked = func(from, to time.Time) int64 {
		if to.After(now.Add(-time.Hour)) {
			return 500
		}
		return 0
	}
	fm.err = errors.New("clickhouse down")
	tick(t, e)
	if st.count("r-sec") != 0 {
		t.Fatal("no data, no alert")
	}
	fm.err = nil
	tick(t, e)
	if st.count("r-sec") != 1 {
		t.Fatal("it fires once the data is back")
	}
	fm.err = errors.New("clickhouse down")
	fm.blocked = nil
	tick(t, e)
	if st.open("r-sec") != 1 {
		t.Fatal("an open alert is not resolved by an outage of the metrics")
	}
}

// ---------------------------------------------------------------- security checks not running (M1)

func TestSecurityUncheckedFiresOnceResolvesAndStaysQuietBelowTheMinimum(t *testing.T) {
	e, st, fm, fs, now := setup(rule("r-cov", "security_unchecked", `{"max_unchecked_pct":10,"window_minutes":15,"min_requests":20}`, "c1", "c2"))
	needed, unchecked := int64(100), int64(2)
	fm.coverage = func(from, to time.Time) (int64, int64) { return needed, unchecked }
	tick(t, e)
	if st.count("r-cov") != 0 {
		t.Fatal("2% unchecked is under the 10% limit: no alert")
	}
	needed, unchecked = 10, 10 // everything unchecked, but only 10 requests: too little to page anyone
	tick(t, e)
	if st.count("r-cov") != 0 {
		t.Fatal("below min_requests never alerts")
	}
	needed, unchecked = 100, 10 // exactly 10%: not MORE than 10%
	tick(t, e)
	if st.count("r-cov") != 0 {
		t.Fatal("exactly the limit is not above it")
	}
	needed, unchecked = 40, 30
	tick(t, e)
	if st.count("r-cov") != 1 || st.open("r-cov") != 1 || len(fs.sent) != 2 || fs.sent[0].event != "fired" {
		t.Fatalf("the outage fires one alert, both channels hear it once: %d %d %+v", st.count("r-cov"), st.open("r-cov"), fs.sent)
	}
	if !strings.Contains(st.alerts[0].Title, "30 of 40 requests (75%)") || !strings.Contains(st.alerts[0].Title, "last 15 minutes") || st.alerts[0].Severity != "critical" {
		t.Fatalf("%s %s", st.alerts[0].Title, st.alerts[0].Severity)
	}
	for i := 0; i < 3; i++ {
		*now = now.Add(2 * time.Minute)
		tick(t, e)
	}
	if st.count("r-cov") != 1 || len(fs.sent) != 2 {
		t.Fatalf("still exactly one alert and no repeats: %d %d", st.count("r-cov"), len(fs.sent))
	}
	needed, unchecked = 60, 1
	tick(t, e)
	if st.open("r-cov") != 0 || len(fs.sent) != 4 || fs.sent[3].event != "resolved" {
		t.Fatalf("it resolves when the checks run again: %d %+v", st.open("r-cov"), fs.sent)
	}
}

func TestSecurityUncheckedWindowScopeAndMetricsErrors(t *testing.T) {
	r := rule("r-cov", "security_unchecked", `{"max_unchecked_pct":5,"window_minutes":30,"min_requests":1}`)
	r.ProjectID = "p-1"
	e, st, fm, _, now := setup(r)
	fm.coverage = func(from, to time.Time) (int64, int64) { return 10, 1 }
	tick(t, e)
	if fm.lastProject != "p-1" || len(fm.coverageCall) != 1 || !fm.coverageCall[0].Equal(now.Add(-30*time.Minute)) {
		t.Fatalf("scoped to its project, over its own window: %q %v", fm.lastProject, fm.coverageCall)
	}
	if st.count("r-cov") != 1 || st.alerts[0].Severity != "warning" {
		t.Fatalf("10%% is above 5%% and below the critical 50%%: %d", st.count("r-cov"))
	}
	fm.err = errors.New("clickhouse down")
	fm.coverage = nil
	tick(t, e)
	if st.open("r-cov") != 1 {
		t.Fatal("an outage of the metrics neither resolves an open alert nor opens a new one")
	}
}

func TestSecuritySpikeIgnoresUnavailableVerdictsBecauseTheQueryDoes(t *testing.T) {
	// the filter itself lives in the SQL (a fail-closed "unavailable" verdict has action block); this guards the SQL text so it is not removed by accident
	src, err := os.ReadFile("metrics_ch.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(src), "action = 'block' AND label != 'unavailable'") {
		t.Fatal("SecurityBlocked must not count an unavailable verdict as a refusal: a sidecar outage would fire the Security spike alert")
	}
}

func TestSecurityUncheckedExactlyAtTheLimitIsNotOverItEvenWhenTheDivisionIsInexact(t *testing.T) {
	e, st, fm, _, _ := setup(rule("r-cov", "security_unchecked", `{"max_unchecked_pct":20,"window_minutes":60,"min_requests":10}`))
	fm.coverage = func(from, to time.Time) (int64, int64) { return 90, 18 } // 18/90*100 = 20.000000000000004 in floating point
	tick(t, e)
	if st.count("r-cov") != 0 {
		t.Fatal("exactly 20% is not more than 20%")
	}
	fm.coverage = func(from, to time.Time) (int64, int64) { return 90, 19 }
	tick(t, e)
	if st.count("r-cov") != 1 {
		t.Fatal("19 of 90 is over the limit")
	}
}
