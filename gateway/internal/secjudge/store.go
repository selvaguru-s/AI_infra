package secjudge

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// RedisBudget counts the day's spend per organization in Redis (a key per org and UTC day, kept two days). The check before a call and the add after it are
// separate, so a few calls in flight at once can overshoot the budget by their own cost: the budget is a cap on the day, not an exact meter.
type RedisBudget struct{ RDB *redis.Client }

func budgetKey(org string, day time.Time) string {
	return "gw:secjudge:spend:" + org + ":" + day.UTC().Format("20060102")
}

func (b RedisBudget) Spent(ctx context.Context, org string, day time.Time) (float64, error) {
	v, err := b.RDB.Get(ctx, budgetKey(org, day)).Float64()
	if err == redis.Nil {
		return 0, nil
	}
	return v, err
}

func (b RedisBudget) Add(ctx context.Context, org string, day time.Time, usd float64) error {
	k := budgetKey(org, day)
	if err := b.RDB.IncrByFloat(ctx, k, usd).Err(); err != nil {
		return err
	}
	return b.RDB.Expire(ctx, k, 48*time.Hour).Err()
}

// PostgRESTSettings reads security_judge_settings with the service key; answers are kept for TTL (default 30 s) so a busy queue does not hit the database
// for every job, and a switch-off is honoured within that time.
type PostgRESTSettings struct {
	URL, ServiceKey string
	HC              *http.Client
	TTL             time.Duration

	mu    sync.Mutex
	cache map[string]cached
	Now   func() time.Time
}

type cached struct {
	s  Settings
	at time.Time
}

func (p *PostgRESTSettings) Get(ctx context.Context, org string) (Settings, error) {
	now := time.Now
	if p.Now != nil {
		now = p.Now
	}
	ttl := p.TTL
	if ttl == 0 {
		ttl = 30 * time.Second
	}
	p.mu.Lock()
	if c, ok := p.cache[org]; ok && now().Sub(c.at) < ttl {
		p.mu.Unlock()
		return c.s, nil
	}
	p.mu.Unlock()
	hc := p.HC
	if hc == nil {
		hc = &http.Client{Timeout: 15 * time.Second}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(p.URL, "/")+"/rest/v1/security_judge_settings?select=enabled,daily_budget_usd,model&org_id=eq."+url.QueryEscape(org), nil)
	if err != nil {
		return Settings{}, err
	}
	req.Header.Set("apikey", p.ServiceKey)
	req.Header.Set("Authorization", "Bearer "+p.ServiceKey)
	resp, err := hc.Do(req)
	if err != nil {
		return Settings{}, err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
	if resp.StatusCode/100 != 2 {
		return Settings{}, fmt.Errorf("settings: %d %.200s", resp.StatusCode, b)
	}
	var rows []struct {
		Enabled bool            `json:"enabled"`
		Budget  json.RawMessage `json:"daily_budget_usd"`
		Model   string          `json:"model"`
	}
	if err := json.Unmarshal(b, &rows); err != nil {
		return Settings{}, err
	}
	var s Settings // no row = off
	if len(rows) > 0 {
		f, _ := strconv.ParseFloat(strings.Trim(string(rows[0].Budget), `"`), 64)
		s = Settings{Enabled: rows[0].Enabled, DailyBudgetUSD: f, Model: rows[0].Model}
	}
	p.mu.Lock()
	if p.cache == nil {
		p.cache = map[string]cached{}
	}
	p.cache[org] = cached{s, now()}
	p.mu.Unlock()
	return s, nil
}
