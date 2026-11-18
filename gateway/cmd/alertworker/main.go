// alertworker evaluates alert rules and delivers notifications (module 2.5).
//
//	alertworker          run forever (one cycle every ALERT_INTERVAL_SECONDS, default 60)
//	alertworker once     run a single cycle and exit (cron, tests)
//
// Needs REDIS_URL, SUPABASE_URL, SUPABASE_SECRET_KEY and CLICKHOUSE_URL (+ CLICKHOUSE_USER / CLICKHOUSE_PASSWORD).
// Email needs SMTP_ADDR (host:port), SMTP_FROM and optionally SMTP_USER / SMTP_PASSWORD; without them email deliveries are
// recorded as "skipped". DASHBOARD_URL is linked from messages. ALERT_ALLOW_PRIVATE_TARGETS=true (dev/test ONLY) lets
// webhooks use http:// and private addresses; by default the SSRF guard refuses them.
package main

import (
	"context"
	"log/slog"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/alerts"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	slog.SetDefault(log)
	env := os.Getenv
	if env("REDIS_URL") == "" || env("SUPABASE_URL") == "" || env("SUPABASE_SECRET_KEY") == "" || env("CLICKHOUSE_URL") == "" {
		log.Error("REDIS_URL, SUPABASE_URL, SUPABASE_SECRET_KEY and CLICKHOUSE_URL are required")
		os.Exit(1)
	}
	opt, err := redis.ParseURL(env("REDIS_URL"))
	if err != nil {
		log.Error("bad REDIS_URL")
		os.Exit(1)
	}
	host, _ := os.Hostname()
	rdb := redis.NewClient(opt)
	store := &alerts.PostgREST{URL: env("SUPABASE_URL"), ServiceKey: env("SUPABASE_SECRET_KEY")}
	eng := &alerts.Engine{
		Store:   store,
		Metrics: &alerts.ClickHouseMetrics{URL: env("CLICKHOUSE_URL"), User: env("CLICKHOUSE_USER"), Password: env("CLICKHOUSE_PASSWORD"), RDB: rdb, Suggestions: store},
		Events:  &alerts.RedisEvents{RDB: rdb, Consumer: "alerts-" + host},
		Sender: &alerts.Notifier{AllowPrivate: env("ALERT_ALLOW_PRIVATE_TARGETS") == "true", DashboardURL: env("DASHBOARD_URL"),
			SMTP: alerts.SMTPConfig{Addr: env("SMTP_ADDR"), User: env("SMTP_USER"), Password: env("SMTP_PASSWORD"), From: env("SMTP_FROM")}},
		Log: log,
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if len(os.Args) > 1 && os.Args[1] == "once" {
		if err := eng.Tick(ctx); err != nil {
			log.Error("cycle failed", "err", err)
			os.Exit(1)
		}
		return
	}
	every := 60 * time.Second
	if s, err := strconv.Atoi(env("ALERT_INTERVAL_SECONDS")); err == nil && s > 0 {
		every = time.Duration(s) * time.Second
	}
	log.Info("alert worker started", "interval", every.String(), "private_targets_allowed", env("ALERT_ALLOW_PRIVATE_TARGETS") == "true")
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		if err := eng.Tick(ctx); err != nil && ctx.Err() == nil {
			log.Error("cycle failed", "err", err) // a failed cycle is retried next interval; nothing is lost
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
