package status

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	SnapshotKey   = "gw:status:v1"
	breakerPrefix = "gw:breaker:"
)

// ---------------------------------------------------------------- ClickHouse + Redis source

type ClickHouseSource struct {
	URL, User, Password string
	RDB                 *redis.Client // circuit breaker states
	HC                  *http.Client
}

func (c *ClickHouseSource) query(ctx context.Context, sql string, params map[string]string) ([][]string, error) {
	qs := url.Values{"readonly": {"2"}, "max_execution_time": {"20"}, "default_format": {"TSV"}}
	for k, v := range params {
		qs.Set("param_"+k, v)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.URL, "/")+"/?"+qs.Encode(), strings.NewReader(sql))
	if err != nil {
		return nil, err
	}
	if c.User != "" {
		req.Header.Set("X-ClickHouse-User", c.User)
		req.Header.Set("X-ClickHouse-Key", c.Password)
	}
	hc := c.HC
	if hc == nil {
		hc = &http.Client{Timeout: 30 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if resp.StatusCode/100 != 2 || strings.HasPrefix(string(b), "Code:") {
		return nil, fmt.Errorf("clickhouse: %.200s", b)
	}
	var rows [][]string
	for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if l != "" {
			rows = append(rows, strings.Split(l, "\t"))
		}
	}
	return rows, nil
}

func ts(t time.Time) string { return t.UTC().Format("2006-01-02 15:04:05") }

func (c *ClickHouseSource) window(ctx context.Context, table, key, a, f string, since time.Time) (map[string]Counts, error) {
	rows, err := c.query(ctx, fmt.Sprintf("SELECT %s, sum(%s), sum(%s) FROM gateway.%s WHERE minute >= toStartOfMinute(toDateTime({since:String}, 'UTC')) GROUP BY %s", key, a, f, table, key), map[string]string{"since": ts(since)})
	if err != nil {
		return nil, err
	}
	out := map[string]Counts{}
	for _, r := range rows {
		if len(r) == 3 && r[0] != "" {
			at, _ := strconv.ParseInt(r[1], 10, 64)
			fl, _ := strconv.ParseInt(r[2], 10, 64)
			out[r[0]] = Counts{at, fl}
		}
	}
	return out, nil
}

func (c *ClickHouseSource) ProviderWindow(ctx context.Context, since time.Time) (map[string]Counts, error) {
	return c.window(ctx, "provider_attempts_minutely", "provider", "attempts", "failures", since)
}

func (c *ClickHouseSource) ModelWindow(ctx context.Context, since time.Time) (map[string]Counts, error) {
	return c.window(ctx, "model_requests_minutely", "model", "requests", "errors", since)
}

func (c *ClickHouseSource) ProviderSeries(ctx context.Context, since time.Time, bucket string) (map[string][]Bucket, error) {
	fn := "toStartOfHour"
	if bucket == "minute" {
		fn = "toStartOfMinute"
	}
	rows, err := c.query(ctx, fmt.Sprintf("SELECT provider, toUnixTimestamp(%s(minute)) AS b, sum(attempts), sum(failures) FROM gateway.provider_attempts_minutely WHERE minute >= toDateTime({since:String}, 'UTC') GROUP BY provider, b ORDER BY provider, b", fn), map[string]string{"since": ts(since)})
	if err != nil {
		return nil, err
	}
	out := map[string][]Bucket{}
	for _, r := range rows {
		if len(r) == 4 {
			b, _ := strconv.ParseInt(r[1], 10, 64)
			at, _ := strconv.ParseInt(r[2], 10, 64)
			fl, _ := strconv.ParseInt(r[3], 10, 64)
			out[r[0]] = append(out[r[0]], Bucket{Start: time.Unix(b, 0).UTC(), Counts: Counts{at, fl}})
		}
	}
	return out, nil
}

// Breakers merges the states every gateway instance published (keys expire, so a dead instance disappears).
func (c *ClickHouseSource) Breakers(ctx context.Context) ([]BreakerState, error) {
	if c.RDB == nil {
		return nil, nil
	}
	var out []BreakerState
	iter := c.RDB.Scan(ctx, 0, breakerPrefix+"*", 100).Iterator()
	for iter.Next(ctx) {
		raw, err := c.RDB.Get(ctx, iter.Val()).Bytes()
		if err != nil {
			continue // expired between SCAN and GET
		}
		var states []BreakerState
		if json.Unmarshal(raw, &states) == nil {
			for i := range states {
				states[i].Instance = strings.TrimPrefix(iter.Val(), breakerPrefix)
			}
			out = append(out, states...)
		}
	}
	return out, iter.Err()
}

// ---------------------------------------------------------------- Redis publishing

// PublishSnapshot stores the computed status for the gateway's public endpoint.
func PublishSnapshot(ctx context.Context, rdb *redis.Client, s Snapshot) error {
	b, err := json.Marshal(s)
	if err != nil {
		return err
	}
	return rdb.Set(ctx, SnapshotKey, b, 3*time.Minute).Err()
}

// ReadSnapshot returns the raw JSON (nil, nil when none is published or it has expired).
func ReadSnapshot(ctx context.Context, rdb *redis.Client) ([]byte, error) {
	b, err := rdb.Get(ctx, SnapshotKey).Bytes()
	if err == redis.Nil {
		return nil, nil
	}
	return b, err
}

// PublishBreakers is called by every gateway instance every few seconds with the states of its PLATFORM routes.
func PublishBreakers(ctx context.Context, rdb *redis.Client, instance string, states []BreakerState) error {
	b, err := json.Marshal(states)
	if err != nil {
		return err
	}
	return rdb.Set(ctx, breakerPrefix+instance, b, 30*time.Second).Err()
}
