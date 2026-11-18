// suggestionworker runs the weekly model-suggestion job (module 3.14b-2). Default: one pass and exit (run it from cron or a timer once a week).
// SUGGESTION_EVERY=168h keeps it running and repeats the pass at that interval.
//
//	SUPABASE_URL, SUPABASE_SECRET_KEY, CLICKHOUSE_URL (+ CLICKHOUSE_USER / CLICKHOUSE_PASSWORD)
package main

import (
	"context"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/suggest"
)

func env(k string) string { return os.Getenv(k) }

func main() {
	if env("SUPABASE_URL") == "" || env("SUPABASE_SECRET_KEY") == "" || env("CLICKHOUSE_URL") == "" {
		slog.Error("SUPABASE_URL, SUPABASE_SECRET_KEY and CLICKHOUSE_URL are required")
		os.Exit(1)
	}
	src := &suggest.ClickHouse{URL: env("CLICKHOUSE_URL"), User: env("CLICKHOUSE_USER"), Password: env("CLICKHOUSE_PASSWORD")}
	st := &suggest.PostgREST{URL: env("SUPABASE_URL"), ServiceKey: env("SUPABASE_SECRET_KEY")}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	every, _ := time.ParseDuration(env("SUGGESTION_EVERY"))
	for {
		sum, err := suggest.Run(ctx, src, st, time.Now)
		switch {
		case err != nil:
			slog.Error("suggestion run failed", "err", err)
		default:
			slog.Info("suggestion run done", "projects", sum.Projects, "suggestions", sum.Suggestions, "errors", len(sum.Errors))
			for _, e := range sum.Errors {
				slog.Warn("suggestion run", "error", e)
			}
		}
		if every <= 0 {
			if err != nil || len(sum.Errors) > 0 {
				os.Exit(1)
			}
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(every):
		}
	}
}
