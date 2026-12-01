// securityjudgeworker gives the grey-zone second opinions (Phase 4, G18).
//
// The gateway's security checks sometimes find something that scored between "worth recording" and "sure enough to refuse". When the organization
// switched the second opinion on, the borderline chunk of text is put on the Redis stream gw:secjudge (kept 15 minutes at most). This worker reads it, asks a
// chat model through the gateway as the organization's own system key (billed to the organization, within its daily budget), and publishes the verdict as one
// more security event (source "llm") on gw:security, where securityworker stores it and the review page shows it. It never refuses or changes anything.
//
// Needs REDIS_URL, SUPABASE_URL and SUPABASE_SECRET_KEY. GATEWAY_URL (default http://localhost:8086) is the gateway the calls go through.
// SECURITY_JUDGE_MODEL (default gpt-5-mini) is the model used when the organization did not choose one; SECURITY_JUDGE_CONCURRENCY (4) calls at once.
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

	"github.com/selva/ai-gateway/gateway/internal/evals"
	"github.com/selva/ai-gateway/gateway/internal/guard"
	"github.com/selva/ai-gateway/gateway/internal/secjudge"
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
	if env("REDIS_URL") == "" || env("SUPABASE_URL") == "" || env("SUPABASE_SECRET_KEY") == "" {
		log.Error("REDIS_URL, SUPABASE_URL and SUPABASE_SECRET_KEY are required")
		os.Exit(1)
	}
	opt, err := redis.ParseURL(env("REDIS_URL"))
	if err != nil {
		log.Error("bad REDIS_URL")
		os.Exit(1)
	}
	rdb := redis.NewClient(opt)
	gw := env("GATEWAY_URL")
	if gw == "" {
		gw = "http://localhost:8086"
	}
	model := env("SECURITY_JUDGE_MODEL")
	if model == "" {
		model = "gpt-5-mini"
	}
	zero := 0.0
	pub := guard.NewPublisher(rdb)
	host, _ := os.Hostname()
	w := &secjudge.Worker{
		RDB: rdb, Concurrency: envInt("SECURITY_JUDGE_CONCURRENCY", 4), Consumer: host + "-" + strconv.Itoa(os.Getpid()),
		J: &secjudge.Judge{
			Settings: &secjudge.PostgRESTSettings{URL: env("SUPABASE_URL"), ServiceKey: env("SUPABASE_SECRET_KEY")},
			Budget:   secjudge.RedisBudget{RDB: rdb},
			Gateway:  &evals.HTTPGateway{BaseURL: gw, Temperature: &zero, TagKey: "security_judge"},
			Keys:     &evals.KeyProvider{URL: env("SUPABASE_URL"), ServiceKey: env("SUPABASE_SECRET_KEY"), Purpose: systemkey.Monitor},
			Out:      pub, DefaultModel: model,
		},
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	log.Info("security judge worker started", "consumer", w.Consumer, "gateway", gw, "default_model", model)
	if err := w.Run(ctx); err != nil && ctx.Err() == nil {
		log.Error("security judge worker stopped", "err", err)
		os.Exit(1)
	}
	cctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	pub.Close(cctx)
	log.Info("security judge worker stopped", "judged", w.Counts[0].Load(), "disabled", w.Counts[1].Load(), "over_budget", w.Counts[2].Load(), "unsure", w.Counts[3].Load(), "failed", w.Counts[4].Load())
}
