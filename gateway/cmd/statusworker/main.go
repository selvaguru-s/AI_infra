// statusworker computes the public platform status every STATUS_INTERVAL_SECONDS (default 15) and publishes it to Redis,
// where the gateway serves it as GET /status.json (module 2.7). Needs REDIS_URL and CLICKHOUSE_URL (+ CLICKHOUSE_USER /
// CLICKHOUSE_PASSWORD). Tuning: STATUS_WINDOW_SECONDS (300), STATUS_FAST_WINDOW_SECONDS (60, outage detection), STATUS_MIN_ATTEMPTS (10), STATUS_DEGRADED_PCT (5), STATUS_OUTAGE_PCT (50).
//
//	statusworker         run forever
//	statusworker once    compute and publish once, print the JSON, exit
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/status"
)

func num(name string, def float64) float64 {
	if v, err := strconv.ParseFloat(os.Getenv(name), 64); err == nil && v > 0 {
		return v
	}
	return def
}

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if os.Getenv("REDIS_URL") == "" || os.Getenv("CLICKHOUSE_URL") == "" {
		log.Error("REDIS_URL and CLICKHOUSE_URL are required")
		os.Exit(1)
	}
	opt, err := redis.ParseURL(os.Getenv("REDIS_URL"))
	if err != nil {
		log.Error("bad REDIS_URL")
		os.Exit(1)
	}
	rdb := redis.NewClient(opt)
	src := &status.ClickHouseSource{URL: os.Getenv("CLICKHOUSE_URL"), User: os.Getenv("CLICKHOUSE_USER"), Password: os.Getenv("CLICKHOUSE_PASSWORD"), RDB: rdb}
	cfg := status.Config{Window: time.Duration(num("STATUS_WINDOW_SECONDS", 300)) * time.Second, FastWindow: time.Duration(num("STATUS_FAST_WINDOW_SECONDS", 60)) * time.Second, MinAttempts: int64(num("STATUS_MIN_ATTEMPTS", 10)),
		DegradedPct: num("STATUS_DEGRADED_PCT", 5), OutagePct: num("STATUS_OUTAGE_PCT", 50)}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	last := map[string]string{}
	cycle := func() error {
		cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		snap, err := status.Compute(cctx, src, cfg, time.Now())
		if err != nil {
			return err
		}
		if err := status.PublishSnapshot(cctx, rdb, snap); err != nil {
			return err
		}
		for _, p := range snap.Providers { // one log line per change: the audit trail of when a provider went red
			if last[p.Name] != p.Status {
				log.Info("provider status changed", "provider", p.Name, "from", last[p.Name], "to", p.Status, "failure_rate_pct", p.FailureRatePct, "attempts", p.Attempts, "routes_open", p.RoutesOpen, "reason", p.Reason)
				last[p.Name] = p.Status
			}
		}
		if len(os.Args) > 1 && os.Args[1] == "once" {
			b, _ := json.MarshalIndent(snap, "", "  ")
			fmt.Println(string(b))
		}
		return nil
	}
	if len(os.Args) > 1 && os.Args[1] == "once" {
		if err := cycle(); err != nil {
			log.Error("status cycle failed", "err", err)
			os.Exit(1)
		}
		return
	}
	every := time.Duration(num("STATUS_INTERVAL_SECONDS", 15)) * time.Second
	log.Info("status worker started", "interval", every.String(), "window", cfg.Window.String())
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		if err := cycle(); err != nil && ctx.Err() == nil {
			log.Error("status cycle failed (the last published snapshot stays until it expires)", "err", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
