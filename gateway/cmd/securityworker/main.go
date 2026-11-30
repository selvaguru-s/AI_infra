// securityworker moves security guardrail events from the Redis stream gw:security into ClickHouse (Phase 4, G4).
//
// The gateway checks requests and answers against each project's security policy and publishes what it found (one event per guardrail and
// kind, never the matched text); this worker only stores them. Needs REDIS_URL and CLICKHOUSE_URL (optional CLICKHOUSE_USER /
// CLICKHOUSE_PASSWORD / CLICKHOUSE_DATABASE). Run any number of copies; Redis consumer groups split the work. If it is stopped, requests are
// not affected: events wait in Redis (up to the stream's size cap).
package main

import (
	"context"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/guard"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	slog.SetDefault(log)
	redisURL, chURL := os.Getenv("REDIS_URL"), os.Getenv("CLICKHOUSE_URL")
	if redisURL == "" || chURL == "" {
		log.Error("REDIS_URL and CLICKHOUSE_URL are required")
		os.Exit(1)
	}
	opt, err := redis.ParseURL(redisURL)
	if err != nil {
		log.Error("bad REDIS_URL")
		os.Exit(1)
	}
	ch := &reqlog.ClickHouse{URL: chURL, User: os.Getenv("CLICKHOUSE_USER"), Password: os.Getenv("CLICKHOUSE_PASSWORD"), Database: os.Getenv("CLICKHOUSE_DATABASE")}
	host, _ := os.Hostname()
	w := &guard.Worker{RDB: redis.NewClient(opt), S: guard.ClickHouseStore{CH: ch}, Consumer: host + "-" + os.Getenv("WORKER_ID")}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	log.Info("security worker started", "consumer", w.Consumer)
	if err := w.Run(ctx); err != nil && ctx.Err() == nil {
		log.Error("security worker stopped", "err", err)
		os.Exit(1)
	}
	log.Info("security worker stopped")
}
