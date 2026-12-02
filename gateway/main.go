package main

import (
	"context"
	"errors"
	"github.com/selva/ai-gateway/gateway/internal/embed"
	"github.com/selva/ai-gateway/gateway/internal/feedback"
	"github.com/selva/ai-gateway/gateway/internal/guard"
	"github.com/selva/ai-gateway/gateway/internal/prompts"
	"github.com/selva/ai-gateway/gateway/internal/routing"
	"github.com/selva/ai-gateway/gateway/internal/semcache"
	"github.com/selva/ai-gateway/gateway/internal/usecase"
	"log"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/billing"
	"github.com/selva/ai-gateway/gateway/internal/breaker"
	"github.com/selva/ai-gateway/gateway/internal/budget"
	"github.com/selva/ai-gateway/gateway/internal/cache"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/config"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/otel"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	openaiprov "github.com/selva/ai-gateway/gateway/internal/providers/openai"
	"github.com/selva/ai-gateway/gateway/internal/ratelimit"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/server"
	"github.com/selva/ai-gateway/gateway/internal/sidecar"
	"github.com/selva/ai-gateway/gateway/internal/status"
	"github.com/selva/ai-gateway/gateway/internal/training"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	slog.SetDefault(logger)

	cfg, err := config.Load()
	if err != nil {
		log.Fatal(err)
	}
	opt, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		log.Fatalf("bad REDIS_URL: %v", err)
	}
	rdb := redis.NewClient(opt)
	if err := rdb.Ping(context.Background()).Err(); err != nil {
		logger.Warn("redis not reachable at startup; key lookups will go straight to Supabase", "err", err)
	}

	// Credentials: platform keys come from the environment; tenants' own (BYOK) keys from Supabase Vault.
	// A provider's endpoint override (<PROVIDER>_BASE_URL, e.g. a mock server) applies to both.
	platformCreds := providers.NewEnvCredentials()
	azureSet := providers.NewAzureSet()       // provider ids served by the Azure adapter; filled from the catalog below
	selfHostSet := providers.NewSelfHostSet() // self-hosted vLLM providers (customers' own models only); filled from the catalog below
	creds := &providers.Resolver{
		Azure:    azureSet,
		SelfHost: selfHostSet,
		Platform: platformCreds,
		BYOK: providers.NewVaultBYOK(cfg.SupabaseURL, cfg.SupabaseSecretKey, cfg.CredCacheTTL, func(provider string) string {
			if c, ok := platformCreds.EndpointOverride(provider); ok {
				return c
			}
			return ""
		}),
	}
	// Management API (saving tenants' own provider keys). Needs the publishable key to act as the signed-in user.
	var admin *server.AdminConfig
	if cfg.SupabasePublishableKey != "" {
		validators := map[string]providers.KeyValidator{}
		for _, p := range []providers.Provider{openaiprov.NewAzure(os.Getenv("AZURE_OPENAI_API_VERSION"))} {
			if v, ok := p.(providers.KeyValidator); ok {
				validators[p.Name()] = v
			}
		}
		admin = &server.AdminConfig{SupabaseURL: cfg.SupabaseURL, PublishableKey: cfg.SupabasePublishableKey, ServiceKey: cfg.SupabaseSecretKey,
			Validators: validators, Endpoint: func(p string) string { u, _ := platformCreds.EndpointOverride(p); return u }}
	} else {
		logger.Warn("SUPABASE_PUBLISHABLE_KEY not set: the admin API (/admin/v1) is disabled")
	}
	// Billing (module 2.8): prepaid credits. Payments go through a provider interface; "dummy" is the development processor.
	// BILLING_DUMMY_SECRET signs its webhooks (shared with the dashboard server); empty = the dummy provider accepts nothing.
	billStore := &billing.Supabase{URL: cfg.SupabaseURL, ServiceKey: cfg.SupabaseSecretKey}
	credits := &billing.Credits{RDB: rdb, Source: billStore}
	dashURL := os.Getenv("DASHBOARD_URL")
	billSvc := &billing.Service{Store: billStore, Credits: credits, Log: logger, Providers: map[string]billing.Provider{
		"dummy": &billing.Dummy{Secret: os.Getenv("BILLING_DUMMY_SECRET"), DashboardURL: dashURL},
	}}
	reqSink := reqlog.NewRedisSink(rdb)
	// training-data collection (Phase 5, F3): masked samples of projects that switched it on go to their own Redis stream.
	// TRAINING_COLLECT=off disables the whole path (a kill switch for operators); the per-project switch is in the database.
	var trainPub *training.Publisher
	var trainStore server.TrainingStore
	if os.Getenv("TRAINING_COLLECT") != "off" {
		trainPub = training.NewPublisher(rdb)
		if chURL := os.Getenv("CLICKHOUSE_URL"); chURL != "" { // deleting needs a ClickHouse user that may write: TRAINING_CH_USER/PASSWORD, else the normal one
			user, pass := envOr("TRAINING_CH_USER", os.Getenv("CLICKHOUSE_USER")), envOr("TRAINING_CH_PASSWORD", os.Getenv("CLICKHOUSE_PASSWORD"))
			trainStore = training.Admin{CH: &reqlog.ClickHouse{URL: chURL, User: user, Password: pass, Database: os.Getenv("CLICKHOUSE_DATABASE")}}
		}
	}
	// security guardrail events (Phase 4, G4): what the guardrails found (never the matched text) goes to its own Redis stream, stored by
	// securityworker. SECURITY_GUARDRAILS=off removes the whole path (a kill switch for operators); policies live in the database.
	var secPub *guard.Publisher
	if os.Getenv("SECURITY_GUARDRAILS") != "off" {
		secPub = guard.NewPublisher(rdb)
	}
	// the grey-zone second-opinion queue (Phase 4, G18): borderline findings of organizations that switched it on, read by securityjudgeworker
	var judgeQueue *guard.JudgeQueue
	if secPub != nil {
		judgeQueue = &guard.JudgeQueue{RDB: rdb}
	}
	// the security sidecar (Phase 4, G6): small classifiers next to the gateway. GUARD_SIDECAR_URL unset = the model guardrails are not
	// available (the rule guardrails of G4 do not need it). Nothing in the request path calls it before G7; the client is built and watched now.
	// checks that make a request wait (a guardrail in block mode): the time one model check may take and how many may run at once
	inlineGuard := server.NewInlineGuard(time.Duration(envInt("GUARD_INLINE_BUDGET_MS", 400))*time.Millisecond, envInt("GUARD_INLINE_MAX_INFLIGHT", 8))
	var guardSidecar *sidecar.Client
	// GUARD_SIDECAR_URLS (M8): several sidecars, comma separated; calls are shared between them and move to the next when one fails. GUARD_SIDECAR_URL (one) still works.
	var guardURLs []string
	for _, u := range strings.Split(os.Getenv("GUARD_SIDECAR_URLS"), ",") {
		if u = strings.TrimSpace(u); u != "" {
			guardURLs = append(guardURLs, u)
		}
	}
	if u := os.Getenv("GUARD_SIDECAR_URL"); u != "" || len(guardURLs) > 0 {
		guardSidecar = sidecar.New(sidecar.Config{BaseURL: u, BaseURLs: guardURLs, Timeout: time.Duration(envInt("GUARD_SIDECAR_TIMEOUT_MS", 150)) * time.Millisecond,
			Breaker: breaker.Config{Threshold: 5, Window: 30 * time.Second, OpenFor: time.Duration(envInt("GUARD_SIDECAR_OPEN_FOR_MS", 10000)) * time.Millisecond}})
		go watchSidecar(logger, guardSidecar, inlineGuard)
	}
	breakerState := breaker.New(breaker.Config{Threshold: cfg.BreakerThreshold, Window: cfg.BreakerWindow, OpenFor: cfg.BreakerOpenFor})
	go publishBreakers(rdb, breakerState) // lets the status page see this instance's circuit breakers
	// request owners for /v1/feedback (module 3.2a): a 1 h Redis entry per successful request, then ClickHouse (read-only)
	owners := &feedback.Owners{RDB: rdb, CHURL: os.Getenv("CLICKHOUSE_URL"), CHUser: os.Getenv("CLICKHOUSE_USER"), CHPassword: os.Getenv("CLICKHOUSE_PASSWORD")}
	sinks := []reqlog.Sink{reqSink, owners}
	// OpenTelemetry export (module 2.6): OTEL_EXPORTER_OTLP_TRACES_ENDPOINT (full URL) or OTEL_EXPORTER_OTLP_ENDPOINT (base URL),
	// OTEL_EXPORTER_OTLP_HEADERS ("k=v,k2=v2"), OTEL_SERVICE_NAME. Unset = no export (spans are still stored in ClickHouse).
	otelEndpoint := os.Getenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT")
	if otelEndpoint == "" {
		otelEndpoint = os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT")
	}
	otelExp := otel.New(otel.Config{Endpoint: otelEndpoint, Headers: otel.ParseHeaders(os.Getenv("OTEL_EXPORTER_OTLP_HEADERS")), ServiceName: os.Getenv("OTEL_SERVICE_NAME"),
		Resource: otel.ParseHeaders(os.Getenv("OTEL_RESOURCE_ATTRIBUTES"))})
	if otelExp != nil {
		sinks = append(sinks, otelExp)
		logger.Info("OpenTelemetry trace export enabled", "endpoint", otelEndpoint)
	}
	var traceRatio *float64 // TRACE_SAMPLE_RATIO in [0,1]; unset = keep every trace (5xx traces are always kept)
	if v, err := strconv.ParseFloat(os.Getenv("TRACE_SAMPLE_RATIO"), 64); err == nil && v >= 0 && v <= 1 {
		traceRatio = &v
	}
	keySource := keystore.NewSupabaseSource(cfg.SupabaseURL, cfg.SupabaseSecretKey)
	store := keystore.NewCache(rdb, keySource,
		cfg.KeyCacheTTL, cfg.KeyCacheNegTTL, cfg.KeyCacheStaleMax)

	// Model catalog: loaded once at startup, refreshed in the background. A failed first load is not
	// fatal (the gateway still serves auth/health); routes will 503 until the catalog arrives.
	catalogSource := catalog.NewSupabaseSource(cfg.SupabaseURL, cfg.SupabaseSecretKey)
	models := catalog.NewManager(rdb, catalogSource, cfg.CatalogRefresh)
	if err := models.Load(context.Background()); err != nil {
		logger.Error("model catalog not loaded; will keep retrying", "err", err)
	} else {
		logger.Info("model catalog loaded", "models", models.Current().Count)
	}
	bg, stopBG := context.WithCancel(context.Background())
	defer stopBG()
	go models.Run(bg)

	registry := providers.NewRegistry(openaiprov.NewAzure(os.Getenv("AZURE_OPENAI_API_VERSION")))
	// Every provider row with adapter = 'azure' (azure-openai, azure-swedencentral, ...) gets its own Azure adapter, so failover,
	// breakers and status see each resource separately. New rows are picked up every refresh, without a restart.
	// Platform keys per resource: AZURE_<ID>_API_KEY and AZURE_<ID>_BASE_URL (id upper-cased, "-" as "_").
	azureAPIVersion := os.Getenv("AZURE_OPENAI_API_VERSION")
	syncAzure := func(ctx context.Context) {
		ids, err := catalogSource.AzureProviders(ctx)
		if err != nil {
			logger.Warn("azure provider list not refreshed", "err", err)
			return
		}
		added := providers.SyncAzure(registry, azureSet, ids, func(name string) providers.Provider { return openaiprov.NewAzureNamed(name, azureAPIVersion) })
		if len(added) > 0 {
			logger.Info("azure providers registered", "providers", added)
		}
	}
	// Self-hosted (vLLM) providers, for customers' own models only: platform keys SELFHOST_<ID>_API_KEY and SELFHOST_<ID>_BASE_URL.
	syncSelfHost := func(ctx context.Context) {
		ids, err := catalogSource.SelfHostProviders(ctx)
		if err != nil {
			logger.Warn("self-hosted provider list not refreshed", "err", err)
			return
		}
		added := providers.SyncSelfHost(registry, selfHostSet, ids, func(name string) providers.Provider { return openaiprov.NewSelfHost(name) })
		if len(added) > 0 {
			logger.Info("self-hosted providers registered", "providers", added)
		}
	}
	syncAzure(context.Background())
	syncSelfHost(context.Background())
	go func() {
		t := time.NewTicker(cfg.CatalogRefresh)
		defer t.Stop()
		for {
			select {
			case <-bg.Done():
				return
			case <-t.C:
				c, cancel := context.WithTimeout(bg, 20*time.Second)
				syncAzure(c)
				syncSelfHost(c)
				cancel()
			}
		}
	}()
	// platform-paid embeddings for the intelligence features (3.1b); used by the semantic cache, classifier and router
	embedder := &embed.Embedder{Models: models, Providers: registry, Creds: creds, RDB: rdb, Log: logger}

	// use-case labels (module 3.11b): finished requests are labelled in the background; USECASE_ENABLED=0 switches it off,
	// USECASE_SAMPLE_PCT (1-100, default 100) labels only that share of eligible requests
	var useCases server.UseCaseClassifier
	if os.Getenv("USECASE_ENABLED") != "0" {
		cl := &usecase.Classifier{Embedder: embedder, RDB: rdb, Log: logger}
		useCases = cl
		go func() { // build the task centroids ahead of the first request; retry until the embedder answers
			for !cl.Warm(bg) {
				select {
				case <-bg.Done():
					return
				case <-time.After(30 * time.Second):
				}
			}
			logger.Info("use-case classifier ready")
		}()
	}

	// auto router (module 3.13b): `model: "auto"`. AUTO_ROUTER=0 switches it off. AUTO_SCORE_TTL_SECONDS (default 300) is how long quality
	// scores are cached, AUTO_LATENCY_REFRESH_SECONDS (default 300) how often recent p95 latency is read from ClickHouse (needs CLICKHOUSE_URL),
	// AUTO_CLASSIFY_BUDGET_MS (default 250) caps the embedding call that detects the task.
	var auto *server.AutoRouter
	if os.Getenv("AUTO_ROUTER") != "0" {
		lat := &routing.Latency{CHURL: os.Getenv("CLICKHOUSE_URL"), User: os.Getenv("CLICKHOUSE_USER"), Password: os.Getenv("CLICKHOUSE_PASSWORD"), Log: logger,
			Window: time.Duration(envInt("AUTO_LATENCY_WINDOW_SECONDS", 3600)) * time.Second}
		if lat.CHURL != "" {
			go lat.Run(bg, time.Duration(envInt("AUTO_LATENCY_REFRESH_SECONDS", 300))*time.Second)
		}
		auto = &server.AutoRouter{
			Scores:   &routing.Scores{URL: cfg.SupabaseURL, Key: cfg.SupabaseSecretKey, TTL: time.Duration(envInt("AUTO_SCORE_TTL_SECONDS", 300)) * time.Second},
			Latency:  lat,
			Sessions: &routing.RedisSessions{RDB: rdb},
			Classify: useCases,
			Budget:   time.Duration(envInt("AUTO_CLASSIFY_BUDGET_MS", 250)) * time.Millisecond,
		}
	}

	draining := &atomic.Bool{} // set on SIGTERM: /readyz turns 503 while requests in flight finish (module H1)
	srv := &http.Server{
		Addr: cfg.Addr,
		Handler: server.New(server.Deps{
			Keys: store, Log: logger, Models: models,
			Providers: registry,
			Creds:     creds,
			Embed:     embedder,
			// the last link of the "default" model chain (agent, project, org, platform); module 3.3c
			PlatformDefaultModel: envOr("PLATFORM_DEFAULT_MODEL", "gpt-5-mini"),
			Selections:           keySource,
			// semantic cache (module 3.4b): SEMANTIC_CACHE_TIMEOUT_MS caps embedding + lookup (default 250)
			SemCache:       &semcache.Store{URL: cfg.SupabaseURL, ServiceKey: cfg.SupabaseSecretKey},
			SemanticBudget: time.Duration(envInt("SEMANTIC_CACHE_TIMEOUT_MS", 250)) * time.Millisecond,
			Feedback:       &feedback.Store{URL: cfg.SupabaseURL, ServiceKey: cfg.SupabaseSecretKey}, Owners: owners,
			Auto: auto, UseCase: useCases, UseCasePct: envInt("USECASE_SAMPLE_PCT", 100),
			Prompts: &prompts.Store{URL: cfg.SupabaseURL, ServiceKey: cfg.SupabaseSecretKey, RDB: rdb,
				LabelTTL: time.Duration(envInt("PROMPT_LABEL_TTL_SECONDS", 30)) * time.Second}, // a promoted label reaches requests within this long
			Admin:   admin,
			KeyUsed: keyUsedRecorder(rdb, billStore),
			Credits: credits, BillingSettings: server.SettingsCache(billStore, 30*time.Second), Billing: billSvc,
			CreditFailClosed: os.Getenv("CREDIT_FAIL_CLOSED") == "1", DashboardURL: dashURL,
			Limiter: ratelimit.NewRedis(rdb), TrustedProxies: cfg.TrustedProxies,
			RequestLog: sinks, TraceRatio: traceRatio, Training: trainingOrNil(trainPub), TrainingStore: trainStore, Security: securityOrNil(secPub), Judge: judgeQueue, Sidecar: guardSidecar, Inline: inlineGuard,
			Cache:  cache.NewRedis(rdb),
			Budget: budget.NewRedis(rdb), BudgetEvents: budget.NewRedisEvents(rdb), BudgetFailClosed: cfg.BudgetFailClosed,
			Status:        func(ctx context.Context) ([]byte, error) { return status.ReadSnapshot(ctx, rdb) },
			Breaker:       breakerState,
			RequestBudget: cfg.RequestBudget, AttemptTimeout: cfg.AttemptTimeout,
			Draining: draining,
			Ready: map[string]func(context.Context) error{
				"redis": func(ctx context.Context) error { return rdb.Ping(ctx).Err() },
				"catalog": func(context.Context) error {
					if c := models.Current(); c == nil || c.Count == 0 {
						return errors.New("the model catalog is not loaded yet")
					}
					return nil
				},
			},
		}),
		ReadHeaderTimeout: 10 * time.Second, // no WriteTimeout: streamed responses can be long
	}

	go func() {
		logger.Info("gateway listening", "addr", cfg.Addr)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()

	stop := make(chan os.Signal, 2)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop
	// Graceful drain: first tell load balancers to stop sending (/readyz turns 503, answers carry Connection: close), give them
	// GATEWAY_DRAIN_SECONDS to notice, then stop accepting and let requests in flight (streams included) finish for up to
	// GATEWAY_SHUTDOWN_SECONDS. A second signal ends the wait at once.
	drainFor := time.Duration(envInt("GATEWAY_DRAIN_SECONDS", 5)) * time.Second
	draining.Store(true)
	logger.Info("draining: not ready any more, finishing requests in flight", "drain_delay", drainFor.String())
	go func() { <-stop; logger.Warn("second signal: stopping now"); os.Exit(1) }()
	time.Sleep(drainFor)
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(envInt("GATEWAY_SHUTDOWN_SECONDS", 30))*time.Second)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		logger.Warn("shutdown did not finish in time, closing the remaining connections", "err", err)
	}
	reqSink.Close(ctx) // flush queued request-log records
	if secPub != nil {
		secPub.Close(ctx) // flush queued security events
	}
	if trainPub != nil {
		trainPub.Close(ctx) // flush queued training samples
	}
	otelExp.Close(ctx) // and queued trace spans (nil-safe)
}

// publishBreakers shares this instance's PLATFORM route breakers (tenants' own-key routes are excluded: a customer's bad key
// is not a provider outage) with the status service every 5 s. Entries expire after 30 s, so a dead instance disappears.
func publishBreakers(rdb *redis.Client, b *breaker.Breaker) {
	host, _ := os.Hostname()
	instance := host + "-" + strconv.Itoa(os.Getpid())
	for range time.Tick(5 * time.Second) {
		var states []status.BreakerState
		for _, st := range b.Snapshot() {
			if strings.Contains(st.Key, "|byok:") {
				continue
			}
			states = append(states, status.BreakerState{Key: st.Key, Open: st.Open, HalfOpen: st.HalfOpen})
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		if err := status.PublishBreakers(ctx, rdb, instance, states); err != nil {
			slog.Warn("could not publish circuit breaker state", "err", err)
		}
		cancel()
	}
}

// keyUsedRecorder records api_keys.last_used_at at most once per key per 5 minutes (a Redis SET NX gate shared by all gateway
// instances), in the background, so the dashboard can show "last used" and its setup checklist can notice a first request.
func keyUsedRecorder(rdb *redis.Client, s *billing.Supabase) func(string) {
	return func(id string) {
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if ok, err := rdb.SetNX(ctx, "gw:keyused:"+id, 1, 5*time.Minute).Result(); err != nil || !ok {
				return
			}
			if err := s.MarkKeyUsed(ctx, id); err != nil {
				slog.Warn("could not record key usage", "err", err)
			}
		}()
	}
}

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func envInt(k string, def int) int {
	if v, err := strconv.Atoi(os.Getenv(k)); err == nil && v > 0 {
		return v
	}
	return def
}

// watchSidecar logs when the security sidecar becomes reachable or stops being reachable (not every check), with its mode and the latency the
// gateway sees, so an operator can tell "the models are off" from "the models are slow".
func watchSidecar(log *slog.Logger, c *sidecar.Client, inline *server.InlineGuard) {
	var lastCalls, lastChecks int64
	up := make([]bool, c.Instances())
	first, wasAny := true, false
	time.Sleep(3 * time.Second) // the sidecar starts together with the gateway in dev: do not report a start-up race as an outage
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		hs := c.HealthAll(ctx)
		cancel()
		anyUp := false
		for i, h := range hs {
			ok := h.Err == nil
			anyUp = anyUp || ok
			if first || ok != up[i] { // each sidecar is reported when it changes, not every check
				if ok {
					log.Info("security sidecar reachable", "instance", i+1, "of", len(hs), "url", h.URL, "mode", h.Mode)
				} else if len(hs) == 1 {
					log.Warn("security sidecar NOT reachable: model guardrails use their fail-open or fail-closed setting until it is back", "err", h.Err)
				} else {
					log.Warn("a security sidecar is NOT reachable: calls go to the others; model guardrails use their fail-open or fail-closed setting only when none is", "instance", i+1, "of", len(hs), "url", h.URL, "err", h.Err)
				}
			}
			up[i] = ok
		}
		if len(hs) > 1 && !anyUp && (first || wasAny) {
			log.Warn("NO security sidecar is reachable: model guardrails use their fail-open or fail-closed setting until one is back", "instances", len(hs))
		}
		wasAny, first = anyUp, false
		// the added-latency report: what the sidecar costs (its own calls) and what the checks that made requests wait cost (p50 and p95 of the last 512)
		if st, is := c.Stats(), inline.Stats(); st.Calls != lastCalls || is.Checks != lastChecks {
			log.Info("security sidecar report", "instances", len(hs), "calls", st.Calls, "errors", st.Errors, "timeouts", st.Timeouts, "circuit_refused", st.Rejected, "circuit_open", st.Open,
				"p50_ms", st.P50MS, "p95_ms", st.P95MS, "inline_checks", is.Checks, "inline_p50_ms", is.P50MS, "inline_p95_ms", is.P95MS, "inline_results", is.Counts)
			if len(hs) > 1 {
				for i, e := range c.EndpointStats() {
					log.Info("security sidecar instance", "instance", i+1, "url", e.URL, "calls", e.Calls, "errors", e.Errors, "timeouts", e.Timeouts, "circuit_refused", e.Rejected, "circuit_open", e.Open, "p50_ms", e.P50MS, "p95_ms", e.P95MS)
				}
			}
			lastCalls, lastChecks = st.Calls, is.Checks
		}
		time.Sleep(10 * time.Second)
	}
}

// securityOrNil avoids the typed-nil trap, like trainingOrNil.
func securityOrNil(p *guard.Publisher) server.SecurityPublisher {
	if p == nil {
		return nil
	}
	return p
}

// trainingOrNil avoids the typed-nil trap: a nil *training.Publisher inside the interface would not compare equal to nil.
func trainingOrNil(p *training.Publisher) server.TrainingPublisher {
	if p == nil {
		return nil
	}
	return p
}
