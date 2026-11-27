// shadowworker runs the shadow test of customers' own models (Phase 5, F14): it replays a small sample of a project's collected traffic against the own model after the
// fact and has a judge compare the answers. It never touches the request path. Needs SUPABASE_URL, SUPABASE_SECRET_KEY and CLICKHOUSE_URL (optional CLICKHOUSE_USER /
// CLICKHOUSE_PASSWORD / CLICKHOUSE_DATABASE); GATEWAY_URL (default http://localhost:8086) is where the own model and the judge are called, as the project's eval key.
//
//	shadowworker        run forever (SHADOW_POLL_SECONDS, default 30)
//	shadowworker once   one cycle, then exit (tests, cron)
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
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/shadow"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	slog.SetDefault(log)
	supaURL, key, chURL := os.Getenv("SUPABASE_URL"), os.Getenv("SUPABASE_SECRET_KEY"), os.Getenv("CLICKHOUSE_URL")
	if supaURL == "" || key == "" || chURL == "" {
		log.Error("SUPABASE_URL, SUPABASE_SECRET_KEY and CLICKHOUSE_URL are required")
		os.Exit(1)
	}
	gw := os.Getenv("GATEWAY_URL")
	if gw == "" {
		gw = "http://localhost:8086"
	}
	keys := &evals.KeyProvider{URL: supaURL, ServiceKey: key}
	zero := 0.0
	w := &shadow.Worker{
		Store:   &shadow.PostgREST{URL: supaURL, ServiceKey: key},
		Source:  &shadow.ClickHouseSource{CH: &reqlog.ClickHouse{URL: chURL, User: os.Getenv("CLICKHOUSE_USER"), Password: os.Getenv("CLICKHOUSE_PASSWORD"), Database: os.Getenv("CLICKHOUSE_DATABASE")}},
		Gateway: &evals.HTTPGateway{BaseURL: gw, TagKey: "shadow"},
		Judge:   &judge.Judge{Gateway: &evals.HTTPGateway{BaseURL: gw, Temperature: &zero, TagKey: "shadow"}, Keys: keys},
		Keys:    keys, Log: log,
	}
	if v, err := strconv.Atoi(os.Getenv("SHADOW_PER_CYCLE")); err == nil && v > 0 {
		w.PerCycle = v
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if len(os.Args) > 1 && os.Args[1] == "once" {
		n, err := w.Cycle(ctx)
		log.Info("shadow test cycle finished", "replays", n)
		if err != nil {
			log.Error("cycle failed", "err", err)
			os.Exit(1)
		}
		return
	}
	every := 30 * time.Second
	if v, err := strconv.Atoi(os.Getenv("SHADOW_POLL_SECONDS")); err == nil && v > 0 {
		every = time.Duration(v) * time.Second
	}
	log.Info("shadow worker started", "poll", every.String())
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		if _, err := w.Cycle(ctx); err != nil && ctx.Err() == nil {
			log.Error("cycle failed", "err", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
