// billingworker posts the usage the gateway charged (kept in Redis) to the credit ledger and keeps Redis balances in step with
// the ledger (picking up top-ups and admin grants). Safe to run more than one: each flush is idempotent.
package main

import (
	"context"
	"log"
	"log/slog"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"
	"github.com/selva/ai-gateway/gateway/internal/billing"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	url, key, rurl := os.Getenv("SUPABASE_URL"), os.Getenv("SUPABASE_SECRET_KEY"), os.Getenv("REDIS_URL")
	if url == "" || key == "" || rurl == "" {
		log.Fatal("SUPABASE_URL, SUPABASE_SECRET_KEY and REDIS_URL are required")
	}
	opt, err := redis.ParseURL(rurl)
	if err != nil {
		log.Fatalf("bad REDIS_URL: %v", err)
	}
	interval := 5 * time.Second
	if n, err := strconv.Atoi(os.Getenv("BILLING_FLUSH_SECONDS")); err == nil && n > 0 {
		interval = time.Duration(n) * time.Second
	}
	store := &billing.Supabase{URL: url, ServiceKey: key}
	f := &billing.Flusher{Store: store, Credits: &billing.Credits{RDB: redis.NewClient(opt), Source: store}, Log: logger}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	logger.Info("billing worker started", "interval", interval.String())
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		c, cancel := context.WithTimeout(ctx, 30*time.Second)
		if n, err := f.Tick(c); err != nil {
			logger.Warn("flush cycle had errors (will retry)", "flushed", n, "err", err)
		} else if n > 0 {
			logger.Info("usage posted to the ledger", "orgs", n)
		}
		cancel()
		select {
		case <-ctx.Done():
			// final flush so a deploy does not leave usage waiting
			c, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			_, _ = f.Tick(c)
			cancel()
			return
		case <-t.C:
		}
	}
}
