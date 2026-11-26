// collectorworker moves masked training samples from the Redis stream gw:training into ClickHouse (Phase 5, F3).
//
// The gateway builds and masks the samples in the background (internal/training); this worker only stores them. Needs REDIS_URL and
// CLICKHOUSE_URL (optional CLICKHOUSE_USER / CLICKHOUSE_PASSWORD / CLICKHOUSE_DATABASE). Run any number of copies; Redis consumer
// groups split the work. If it is stopped, requests are not affected: samples wait in Redis (up to the stream's size cap).
package main

import (
	"context"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/training"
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
	w := &training.Worker{RDB: redis.NewClient(opt), S: training.ClickHouseStore{CH: ch}, Consumer: host + "-" + os.Getenv("WORKER_ID")}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	log.Info("collector worker started", "consumer", w.Consumer)
	if err := w.Run(ctx); err != nil && ctx.Err() == nil {
		log.Error("collector worker stopped", "err", err)
		os.Exit(1)
	}
	log.Info("collector worker stopped")
}
