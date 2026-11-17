// evalworker runs evaluation runs (module 3.9b): it claims queued runs, sends every included dataset item to each candidate model
// through the gateway as the project's `eval` system key, and stores the answers with the judge's scores (module 3.9c).
//
//	evalworker         run forever (poll every EVAL_POLL_SECONDS, default 2)
//	evalworker once    process every claimable run, then exit (cron, tests)
//
// Needs SUPABASE_URL and SUPABASE_SECRET_KEY. GATEWAY_URL is the gateway to send traffic through (default http://localhost:8086).
// EVAL_STALE_SECONDS (default 120): a running run whose worker stopped heartbeating is taken over, so a crash never strands a run.
// EVAL_PER_ORG (default 2): runs one organization may have running at once. EVAL_MAX_TOKENS (default 1024): cap on each answer.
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
	if env("SUPABASE_URL") == "" || env("SUPABASE_SECRET_KEY") == "" {
		log.Error("SUPABASE_URL and SUPABASE_SECRET_KEY are required")
		os.Exit(1)
	}
	gw := env("GATEWAY_URL")
	if gw == "" {
		gw = "http://localhost:8086"
	}
	host, _ := os.Hostname()
	worker := "eval-" + host + "-" + strconv.Itoa(os.Getpid())
	keys := &evals.KeyProvider{URL: env("SUPABASE_URL"), ServiceKey: env("SUPABASE_SECRET_KEY")}
	zero := 0.0
	r := &evals.Runner{
		Store:     &evals.PostgREST{URL: env("SUPABASE_URL"), ServiceKey: env("SUPABASE_SECRET_KEY"), Worker: worker, StaleSeconds: envInt("EVAL_STALE_SECONDS", 120), PerOrg: envInt("EVAL_PER_ORG", 2)},
		Gateway:   &evals.HTTPGateway{BaseURL: gw},
		Keys:      keys,
		// the judge (module 3.9c) calls the gateway at temperature 0 so the same answer gets the same score
		Judge:     &judge.Judge{Gateway: &evals.HTTPGateway{BaseURL: gw, Temperature: &zero}, Keys: keys},
		Log:       log,
		MaxTokens: envInt("EVAL_MAX_TOKENS", 1024),
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if len(os.Args) > 1 && os.Args[1] == "once" {
		n, err := r.Drain(ctx)
		log.Info("eval worker finished", "runs", n)
		if err != nil {
			log.Error("worker failed", "err", err)
			os.Exit(1)
		}
		return
	}
	every := time.Duration(envInt("EVAL_POLL_SECONDS", 2)) * time.Second
	log.Info("eval worker started", "worker", worker, "gateway", gw, "poll", every.String())
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		if _, err := r.Drain(ctx); err != nil && ctx.Err() == nil {
			log.Error("cycle failed", "err", err) // retried on the next tick; an interrupted run is picked up again when its heartbeat is stale
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
