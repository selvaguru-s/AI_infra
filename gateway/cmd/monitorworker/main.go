// monitorworker runs live quality monitors (module 3.10a): it samples a share of each project's real traffic, has a judge model score
// the sampled answers through the gateway (as the project's `monitor` system key) and records the scores in ClickHouse.
//
//	monitorworker         run forever (look for due monitors every MONITOR_POLL_SECONDS, default 5)
//	monitorworker once    run every due monitor once, then exit (cron, tests)
//
// Needs SUPABASE_URL, SUPABASE_SECRET_KEY and CLICKHOUSE_URL (+ CLICKHOUSE_USER / CLICKHOUSE_PASSWORD). GATEWAY_URL is the gateway the judge
// calls go through (default http://localhost:8086). MONITOR_EVERY_SECONDS (30): how often one monitor runs. MONITOR_BATCH (200): most
// requests judged per cycle per monitor. MONITOR_CONCURRENCY (4): judge calls in flight at once.
package main

import (
	"context"
	"log/slog"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/evals"
	"github.com/selva/ai-gateway/gateway/internal/judge"
	"github.com/selva/ai-gateway/gateway/internal/monitor"
	"github.com/selva/ai-gateway/gateway/internal/systemkey"
)

func envInt(k string, def int) int {
	if n, err := strconv.Atoi(os.Getenv(k)); err == nil && n > 0 {
		return n
	}
	return def
}

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	slog.SetDefault(log)
	env := os.Getenv
	if env("SUPABASE_URL") == "" || env("SUPABASE_SECRET_KEY") == "" || env("CLICKHOUSE_URL") == "" {
		log.Error("SUPABASE_URL, SUPABASE_SECRET_KEY and CLICKHOUSE_URL are required")
		os.Exit(1)
	}
	gw := env("GATEWAY_URL")
	if gw == "" {
		gw = "http://localhost:8086"
	}
	host, _ := os.Hostname()
	worker := "monitor-" + host + "-" + strconv.Itoa(os.Getpid())
	zero := 0.0
	r := &monitor.Runner{
		Store: &monitor.PostgREST{
			PostgREST:    &evals.PostgREST{URL: env("SUPABASE_URL"), ServiceKey: env("SUPABASE_SECRET_KEY"), Worker: worker},
			EverySeconds: envInt("MONITOR_EVERY_SECONDS", 30),
		},
		Scores: &monitor.ClickHouse{URL: env("CLICKHOUSE_URL"), User: env("CLICKHOUSE_USER"), Password: env("CLICKHOUSE_PASSWORD")},
		Judge: &judge.Judge{
			Gateway: &evals.HTTPGateway{BaseURL: gw, Temperature: &zero, TagKey: "monitor"},
			Keys:    &evals.KeyProvider{URL: env("SUPABASE_URL"), ServiceKey: env("SUPABASE_SECRET_KEY"), Purpose: systemkey.Monitor},
		},
		Log: log, Batch: envInt("MONITOR_BATCH", 200), Concurrency: envInt("MONITOR_CONCURRENCY", 4),
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if len(os.Args) > 1 && os.Args[1] == "once" {
		n, err := r.Drain(ctx)
		log.Info("monitor worker finished", "monitors", n)
		if err != nil {
			log.Error("worker failed", "err", err)
			os.Exit(1)
		}
		return
	}
	every := time.Duration(envInt("MONITOR_POLL_SECONDS", 5)) * time.Second
	log.Info("monitor worker started", "worker", worker, "gateway", gw, "poll", every.String())
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		if _, err := r.Drain(ctx); err != nil && ctx.Err() == nil {
			log.Error("cycle failed", "err", err) // the lease runs out and the monitor is tried again
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
