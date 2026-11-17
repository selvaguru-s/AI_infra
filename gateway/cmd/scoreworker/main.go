// scoreworker computes the per-organization model scores (module 3.12a): how good each model is at each task, blending the tenant's own
// judged results (monitors, evaluations, thumbs) with our baseline using Q = (n Qtenant + 50 Qglobal) / (n + 50).
//
//	scoreworker         run forever (once an hour, SCORE_INTERVAL_SECONDS)
//	scoreworker once    one run, then exit (cron, tests)
//
// Needs SUPABASE_URL, SUPABASE_SECRET_KEY and CLICKHOUSE_URL (+ CLICKHOUSE_USER / CLICKHOUSE_PASSWORD). SCORE_WINDOW_DAYS (default 90) is how far
// back results count.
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
	"github.com/selva/ai-gateway/gateway/internal/scores"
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
	pg := &evals.PostgREST{URL: env("SUPABASE_URL"), ServiceKey: env("SUPABASE_SECRET_KEY"), Worker: "scores"}
	ch := &scores.ClickHouse{URL: env("CLICKHOUSE_URL"), User: env("CLICKHOUSE_USER"), Password: env("CLICKHOUSE_PASSWORD")}
	days := envInt("SCORE_WINDOW_DAYS", 90)
	sources := []scores.Source{&scores.Monitors{CH: ch, WindowDays: days}, &scores.Evals{PG: pg, CH: ch, WindowDays: days}, &scores.Feedback{PG: pg, CH: ch, WindowDays: days}}
	store := &scores.PGStore{PG: pg}
	run := func(ctx context.Context) error {
		t0 := time.Now()
		orgs, rows, err := scores.Run(ctx, store, sources)
		if err != nil {
			return err
		}
		log.Info("scores updated", "organizations", orgs, "rows", rows, "took", time.Since(t0).String())
		return nil
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if len(os.Args) > 1 && os.Args[1] == "once" {
		if err := run(ctx); err != nil {
			log.Error("score run failed", "err", err)
			os.Exit(1)
		}
		return
	}
	every := time.Duration(envInt("SCORE_INTERVAL_SECONDS", 3600)) * time.Second
	log.Info("score worker started", "interval", every.String(), "window_days", days)
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		if err := run(ctx); err != nil && ctx.Err() == nil {
			log.Error("score run failed", "err", err) // the previous scores stay in place; the next run tries again
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
