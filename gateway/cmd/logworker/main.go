// logworker moves finished-request records from the Redis stream into the request store.
//
// Store: ClickHouse when CLICKHOUSE_URL is set (module 2.1; optional CLICKHOUSE_USER / CLICKHOUSE_PASSWORD /
// CLICKHOUSE_DATABASE), otherwise the temporary Postgres table (module 1.18; needs SUPABASE_URL + SUPABASE_SECRET_KEY).
// Run any number of copies; Redis consumer groups split the work.
//
//	logworker            run the worker
//	logworker retention  delete log rows older than each org's retention_days (run daily), then exit
//	logworker backfill   copy existing Postgres rows into ClickHouse (idempotent: safe to re-run), then exit
package main

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	slog.SetDefault(log)
	redisURL, supaURL, key := os.Getenv("REDIS_URL"), os.Getenv("SUPABASE_URL"), os.Getenv("SUPABASE_SECRET_KEY")
	chURL := os.Getenv("CLICKHOUSE_URL")
	if redisURL == "" || (chURL == "" && (supaURL == "" || key == "")) {
		log.Error("REDIS_URL is required, plus CLICKHOUSE_URL or (SUPABASE_URL and SUPABASE_SECRET_KEY)")
		os.Exit(1)
	}
	var store reqlog.Writer = &reqlog.PostgREST{URL: supaURL, ServiceKey: key}
	if chURL != "" {
		store = &reqlog.ClickHouse{URL: chURL, User: os.Getenv("CLICKHOUSE_USER"), Password: os.Getenv("CLICKHOUSE_PASSWORD"), Database: os.Getenv("CLICKHOUSE_DATABASE")}
		log.Info("request store: ClickHouse")
	} else {
		log.Info("request store: Postgres (set CLICKHOUSE_URL to use ClickHouse)")
	}
	if len(os.Args) > 1 && os.Args[1] == "retention" {
		ch, ok := store.(*reqlog.ClickHouse)
		if !ok || supaURL == "" || key == "" {
			log.Error("retention needs CLICKHOUSE_URL, SUPABASE_URL and SUPABASE_SECRET_KEY")
			os.Exit(1)
		}
		ctx := context.Background()
		orgs, err := (&reqlog.PostgREST{URL: supaURL, ServiceKey: key}).OrgRetentions(ctx)
		if err == nil && len(orgs) == 0 {
			err = errors.New("no organizations returned: refusing to apply the default retention to everything")
		}
		if err == nil {
			var n int
			n, err = ch.ApplyRetention(ctx, orgs, time.Now())
			log.Info("retention applied", "orgs", len(orgs), "rows_deleted", n)
		}
		if err != nil {
			log.Error("retention failed", "err", err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "backfill" {
		if chURL == "" || supaURL == "" || key == "" {
			log.Error("backfill needs CLICKHOUSE_URL, SUPABASE_URL and SUPABASE_SECRET_KEY")
			os.Exit(1)
		}
		n, err := reqlog.Backfill(context.Background(), &reqlog.PostgREST{URL: supaURL, ServiceKey: key}, store, 1000)
		log.Info("backfill finished: now run `make ch-rollups-rebuild` (rows already delivered live were inserted again; the raw table collapses them, the hourly rollups must be rebuilt)", "rows", n, "err", err)
		if err != nil {
			os.Exit(1)
		}
		return
	}
	opt, err := redis.ParseURL(redisURL)
	if err != nil {
		log.Error("bad REDIS_URL")
		os.Exit(1)
	}
	group := os.Getenv("LOG_GROUP") // one consumer group per sink: ClickHouse and Postgres workers can run side by side
	if group == "" {
		group = reqlog.Group
		if chURL != "" {
			group = "clickhouse"
		}
	}
	host, _ := os.Hostname()
	w := &reqlog.Worker{RDB: redis.NewClient(opt), W: store, Group: group, Consumer: host + "-" + os.Getenv("WORKER_ID")}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	log.Info("log worker started", "consumer", w.Consumer)
	if err := w.Run(ctx); err != nil && ctx.Err() == nil {
		log.Error("log worker stopped", "err", err)
		os.Exit(1)
	}
	log.Info("log worker stopped")
}
