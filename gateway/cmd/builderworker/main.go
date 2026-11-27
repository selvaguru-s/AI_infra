// builderworker builds training datasets from collected samples (Phase 5, F5).
//
// A member presses "Build training dataset" in the dashboard; that inserts a queued row in dataset_builds. This worker claims it (one at a time
// per organization, crash-safe), reads the masked samples from ClickHouse and the thumbs from Postgres, cleans and balances them
// (internal/training), and writes the next version of a training dataset with a health report. Needs SUPABASE_URL, SUPABASE_SECRET_KEY and
// CLICKHOUSE_URL (optional CLICKHOUSE_USER / CLICKHOUSE_PASSWORD / CLICKHOUSE_DATABASE). GATEWAY_URL (default http://localhost:8086) is where answers are
// rewritten by a teacher model when a build asks for it. Run any number of copies.
package main

import (
	"context"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/evals"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/training"
)

// gatewayURL is the gateway the rewrite calls go through (GATEWAY_URL, default the local one).
func gatewayURL() string {
	if u := os.Getenv("GATEWAY_URL"); u != "" {
		return u
	}
	return "http://localhost:8086"
}

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	slog.SetDefault(log)
	supaURL, key, chURL := os.Getenv("SUPABASE_URL"), os.Getenv("SUPABASE_SECRET_KEY"), os.Getenv("CLICKHOUSE_URL")
	if supaURL == "" || key == "" || chURL == "" {
		log.Error("SUPABASE_URL, SUPABASE_SECRET_KEY and CLICKHOUSE_URL are required")
		os.Exit(1)
	}
	b := &training.Builder{
		CH:          &reqlog.ClickHouse{URL: chURL, User: os.Getenv("CLICKHOUSE_USER"), Password: os.Getenv("CLICKHOUSE_PASSWORD"), Database: os.Getenv("CLICKHOUSE_DATABASE")},
		SupabaseURL: supaURL, ServiceKey: key, Log: log,
		// rewriting weak answers with a teacher model (F6) goes through the gateway as the project's eval key, tagged relabel=<build id>
		Gateway: &evals.HTTPGateway{BaseURL: gatewayURL(), TagKey: "relabel"},
		Keys:    &evals.KeyProvider{URL: supaURL, ServiceKey: key},
	}
	host, _ := os.Hostname()
	worker := host + "-" + os.Getenv("WORKER_ID")
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	log.Info("builder worker started", "worker", worker)
	b.Loop(ctx, worker, 2*time.Second)
	log.Info("builder worker stopped")
}
