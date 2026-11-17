// Package routing holds the data sources the auto router needs at request time (module 3.13b): quality scores, recent latency and sticky
// sessions. Every source is bounded in time and degrades quietly: a slow or failing source never fails a request, it only means the
// router decides with less information (and says so in the decision).
package routing

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sync"
	"time"
)

// MinTenantSamples is decision D8: auto-routing acts on a tenant's own data only with at least this many scored samples; below that the
// global baseline is used.
const MinTenantSamples = 30

// Quality is one model's score for a task.
type Quality struct {
	Value   float64
	Samples int    // the tenant's own samples behind it (0 for the baseline)
	Source  string // "tenant" or "baseline"
}

type scoreRow struct {
	Model   string  `json:"model"`
	Task    string  `json:"task"`
	Quality float64 `json:"quality"`
	Samples int     `json:"samples"`
}

// ScoreSet is the scores usable for one organization right now.
type ScoreSet struct {
	base   map[[2]string]float64
	tenant map[[2]string]scoreRow
}

// Lookup returns the model's quality for the task. A tenant row counts only with >= MinTenantSamples samples (D8, its stored value is
// the blend with the baseline); otherwise the baseline for the task, then the baseline for `general`. ok=false = no score at all.
func (s *ScoreSet) Lookup(model, task string) (Quality, bool) {
	if s == nil {
		return Quality{}, false
	}
	if r, ok := s.tenant[[2]string{model, task}]; ok && r.Samples >= MinTenantSamples {
		return Quality{Value: r.Quality, Samples: r.Samples, Source: "tenant"}, true
	}
	if v, ok := s.base[[2]string{model, task}]; ok {
		return Quality{Value: v, Source: "baseline"}, true
	}
	if v, ok := s.base[[2]string{model, "general"}]; ok {
		return Quality{Value: v, Source: "baseline"}, true
	}
	return Quality{}, false
}

// Scores reads model_task_scores with the service key and keeps the rows in memory for TTL. When a refresh fails the previous rows keep
// being used (stale is better than blind); with nothing cached yet the set is empty and every model is "unscored".
type Scores struct {
	URL, Key string
	TTL      time.Duration // default 5 minutes
	Timeout  time.Duration // per refresh, default 800 ms: the request waits for this at most
	HC       *http.Client
	Now      func() time.Time

	mu     sync.Mutex
	base   map[[2]string]float64
	baseAt time.Time
	orgs   map[string]orgScores
}

type orgScores struct {
	rows map[[2]string]scoreRow
	at   time.Time
}

func (s *Scores) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

func (s *Scores) ttl() time.Duration {
	if s.TTL > 0 {
		return s.TTL
	}
	return 5 * time.Minute
}

func (s *Scores) get(ctx context.Context, query string, out any) error {
	timeout := s.Timeout
	if timeout <= 0 {
		timeout = 800 * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.URL+"/rest/v1/model_task_scores?"+query, nil)
	if err != nil {
		return err
	}
	req.Header.Set("apikey", s.Key)
	req.Header.Set("Authorization", "Bearer "+s.Key)
	hc := s.HC
	if hc == nil {
		hc = http.DefaultClient
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("scores: supabase %d", resp.StatusCode)
	}
	return json.Unmarshal(raw, out)
}

// For returns the score set of an organization (cached).
func (s *Scores) For(ctx context.Context, org string) *ScoreSet {
	now := s.now()
	s.mu.Lock()
	base, baseAt := s.base, s.baseAt
	o, haveOrg := s.orgs[org]
	s.mu.Unlock()
	if base == nil || now.Sub(baseAt) > s.ttl() {
		var rows []scoreRow
		if err := s.get(ctx, "select=model,task,quality&org_id=is.null&limit=5000", &rows); err == nil {
			base = make(map[[2]string]float64, len(rows))
			for _, r := range rows {
				base[[2]string{r.Model, r.Task}] = r.Quality
			}
			s.mu.Lock()
			s.base, s.baseAt = base, now
			s.mu.Unlock()
		}
	}
	if !haveOrg || now.Sub(o.at) > s.ttl() {
		var rows []scoreRow
		if err := s.get(ctx, "select=model,task,quality,samples&org_id=eq."+url.QueryEscape(org)+"&limit=5000", &rows); err == nil {
			o = orgScores{rows: make(map[[2]string]scoreRow, len(rows)), at: now}
			for _, r := range rows {
				o.rows[[2]string{r.Model, r.Task}] = r
			}
			s.mu.Lock()
			if s.orgs == nil || len(s.orgs) > 2000 { // bounded: a gateway serves many orgs over its lifetime
				s.orgs = map[string]orgScores{}
			}
			s.orgs[org] = o
			s.mu.Unlock()
		}
	}
	return &ScoreSet{base: base, tenant: o.rows}
}
