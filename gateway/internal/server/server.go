// Package server wires the HTTP routes and the middleware chain.
package server

import (
	"context"
	"encoding/json"
	"github.com/selva/ai-gateway/gateway/internal/feedback"
	"github.com/selva/ai-gateway/gateway/internal/semcache"
	"log/slog"
	"net/http"
	"net/netip"
	"sync/atomic"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/billing"
	"github.com/selva/ai-gateway/gateway/internal/breaker"
	"github.com/selva/ai-gateway/gateway/internal/budget"
	"github.com/selva/ai-gateway/gateway/internal/cache"
	"github.com/selva/ai-gateway/gateway/internal/guard"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/mask"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/ratelimit"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/sidecar"
)

// Embedder turns text into a unit vector for the platform's own features (internal/embed implements it); ok=false = skip.
type Embedder interface {
	Embed1(ctx context.Context, text string) ([]float32, bool)
}

type Deps struct {
	Keys      keystore.Store
	Models    ModelResolver
	Providers *providers.Registry
	Creds     providers.CredentialResolver
	// Embed: platform-paid text embeddings (module 3.1b). nil = intelligence features that need vectors are skipped.
	Embed Embedder
	// Feedback + Owners: POST/GET /v1/feedback (module 3.2a). nil = the endpoints answer 503 feedback_unavailable.
	// PlatformDefaultModel ends the "default" chain (agent, project, org, platform); "" = none (module 3.3c)
	PlatformDefaultModel string
	// SemCache + Embed: the semantic cache (module 3.4b); nil = off. SemanticBudget caps embedding + lookup (default 250 ms).
	SemCache       *semcache.Store
	SemanticBudget time.Duration
	// Selections backs the "Why this model?" tester (POST /admin/v1/explain-model, module 3.3d); nil = 503
	Selections SelectionSource
	// Prompts: stored prompts referenced by chat requests (module 3.7b); nil = such requests answer 503
	Prompts PromptResolver
	// UseCase labels finished requests in the background (module 3.11b); nil = no labels. UseCasePct: share of eligible requests labelled (1-100, default 100).
	UseCase UseCaseClassifier
	// Auto enables `model: "auto"` (module 3.13b); nil = it answers auto_not_available.
	Auto       *AutoRouter
	UseCasePct int
	// Training receives masked training samples built in the background from requests of projects that switched collection on
	// (Phase 5, F3); nil = nothing is collected. TrainMasker masks them first (nil = the built-in basic masker).
	Training    TrainingPublisher
	TrainMasker mask.Masker
	// Security receives the events of the security guardrails (Phase 4, G4): what was found in requests and answers, never the matched
	// text. nil = findings are not stored (the guardrails still act on requests: mask and block do not need it).
	Security SecurityPublisher
	// Sidecar is the client for the security sidecar (Phase 4, G6); nil = no sidecar configured. The model guardrails (G7 onwards) use it.
	Sidecar *sidecar.Client
	// Inline limits the security checks that make a request wait (a guardrail in block mode): time budget and how many at once. nil = the defaults.
	Inline *InlineGuard
	// PII asks the sidecar for names and addresses and remembers its answers (Phase 4, G9). nil = built from Sidecar when there is one.
	PII *guard.PIIFinder
	// Judge is the queue of grey-zone second opinions (Phase 4, G18); nil = none are queued. Only used for organizations whose policy says "judge": true.
	Judge *guard.JudgeQueue
	// TrainingStore deletes collected samples for POST /admin/v1/training/delete (F4); nil = 503.
	TrainingStore TrainingStore
	Feedback      *feedback.Store
	Owners        *feedback.Owners
	Log           *slog.Logger
	Now           func() time.Time // injectable for tests; defaults to time.Now

	// Streaming limits (zero = defaults). Idle = max silence from the provider, which also bounds
	// the wait for the first token; Max = hard cap on one stream's total duration.
	StreamIdleTimeout time.Duration
	StreamMaxDuration time.Duration

	// Failover (zero = defaults): Breaker is shared by all requests of this gateway instance;
	// RequestBudget bounds one request across all its attempts (spec: 60s); AttemptTimeout caps a
	// single attempt unless it is the last chance.
	Admin            *AdminConfig      // nil = no management API
	Limiter          ratelimit.Limiter // nil = no rate limits
	RequestLog       []reqlog.Sink     // finished-request records (nil = no request log)
	TraceRatio       *float64          // share of traces whose spans are kept and exported (nil = all); 5xx traces are always kept
	Cache            cache.Store       // nil = exact cache off
	Budget           budget.Store      // nil = budgets are not enforced
	BudgetEvents     budget.Events     // 80% / 100% threshold events (nil = none)
	BudgetFailClosed bool              // budget store down: refuse (true) or allow and reconcile later (false, default)
	TrustedProxies   []netip.Prefix    // peers whose forwarding headers are believed (client IP for allowlists)
	Breaker          *breaker.Breaker
	Status           func(ctx context.Context) ([]byte, error)  // the published platform status JSON (nil = no status endpoint)
	KeyUsed          func(keyID string)                         // called after a key authenticates (nil = off)
	Credits          *billing.Credits                           // nil = credit enforcement off
	BillingSettings  func(ctx context.Context) billing.Settings // platform price defaults (cached)
	CreditFailClosed bool                                       // credit store down: refuse (true) or allow (false, default)
	DashboardURL     string                                     // linked from 402 messages
	Billing          *billing.Service                           // checkout + payment webhooks (nil = off)
	RequestBudget    time.Duration
	AttemptTimeout   time.Duration

	// Readiness (H1): GET /readyz answers 200 only when every check passes and the gateway is not draining. Each check gets 1 s.
	// /healthz stays a plain "the process is up" answer, so a drain never makes an orchestrator kill the instance.
	Ready    map[string]func(ctx context.Context) error // name -> check (nil = ready as soon as the process runs)
	Draining *atomic.Bool                               // set on SIGTERM: /readyz turns 503 and answers carry Connection: close (nil = never)
}

// New builds the handler: requestID -> recover -> access log -> [auth -> limits] -> routes.
func New(d Deps) http.Handler {
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.Log == nil {
		d.Log = slog.Default()
	}
	if d.PII == nil && d.Sidecar != nil {
		d.PII = guard.NewPIIFinder(d.Sidecar, 0)
	}
	if d.Inline == nil {
		d.Inline = NewInlineGuard(0, 0) // the defaults: a 400 ms budget, 8 checks at once
	}
	if d.Breaker == nil {
		d.Breaker = breaker.New(breaker.DefaultConfig())
	}
	if d.RequestBudget == 0 {
		d.RequestBudget = requestTimeout
	}
	if d.AttemptTimeout == 0 {
		d.AttemptTimeout = 45 * time.Second
	}
	if d.StreamIdleTimeout == 0 {
		d.StreamIdleTimeout = 60 * time.Second
	}
	if d.StreamMaxDuration == 0 {
		d.StreamMaxDuration = 15 * time.Minute
	}

	v1 := http.NewServeMux()
	v1.HandleFunc("GET /v1/whoami", whoami)
	v1.HandleFunc("POST /v1/chat/completions", d.chatCompletions)
	v1.HandleFunc("POST /v1/messages", d.messages)
	v1.HandleFunc("POST /v1/embeddings", d.embeddings)
	v1.HandleFunc("POST /v1/responses", d.responses)
	v1.HandleFunc("POST /v1/messages/count_tokens", d.countTokens)
	v1.HandleFunc("GET /v1/models", d.listModels)
	v1.HandleFunc("GET /v1/models/{id...}", d.getModel)
	v1.HandleFunc("POST /v1/feedback", d.postFeedback)
	v1.HandleFunc("GET /v1/feedback/{request_id}", d.getFeedback)
	v1.HandleFunc("/v1/", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, r, http.StatusNotFound, kindNotFound, "Unknown endpoint: "+r.URL.Path)
	})

	root := http.NewServeMux()
	root.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok","service":"gateway"}`))
	})
	root.HandleFunc("GET /readyz", d.readyz)
	if d.Status != nil {
		root.HandleFunc("GET /status.json", d.statusJSON)
	}
	root.Handle("/v1/", Chain(v1, auth(d.Keys, d.Now, d.KeyUsed), d.limits))
	if d.Admin != nil {
		root.HandleFunc("POST /admin/v1/provider-credentials", d.createCredential)
		root.HandleFunc("POST /admin/v1/playground-key", d.playgroundKey)
		root.HandleFunc("POST /admin/v1/feedback", d.userFeedback)
		root.HandleFunc("POST /admin/v1/training/delete", d.trainingDelete)
		root.HandleFunc("POST /admin/v1/keys/refresh", d.keyRefresh)
		root.HandleFunc("POST /admin/v1/explain-model", d.explainModel)
		if d.Billing != nil {
			root.HandleFunc("POST /admin/v1/billing/checkout", d.billingCheckout)
		}
	}
	if d.Billing != nil {
		root.HandleFunc("POST /billing/webhooks/{provider}", d.billingWebhook)
	}

	sinks := d.RequestLog
	if d.Security != nil && len(sinks) > 0 { // before the training sink, so both strip their own copies from the record
		var model guard.Classifier // a typed nil must not become a non-nil interface
		if d.Sidecar != nil {
			model = d.Sidecar
		}
		sinks = []reqlog.Sink{newSecuritySink(d.Security, model, d.PII, d.Judge, sinks, 2, 512, d.Log)}
	}
	if d.Training != nil && len(sinks) > 0 { // innermost, so the use-case label is already on the record when the sample is built
		sinks = []reqlog.Sink{newTrainingSink(d.Training, d.TrainMasker, sinks, 2, 256, d.Log)}
	}
	if d.UseCase != nil && len(sinks) > 0 {
		sinks = []reqlog.Sink{newClassifyingSink(d.UseCase, sinks, 4, 512, d.UseCasePct, d.Log)}
	}
	return Chain(root, requestID, d.drainHeader, recoverer(d.Log), accessLogT(d.Log, d.Now, d.traceRatio(), sinks...))
}

// whoami is a stub authenticated endpoint: it echoes what the API key resolved to.
func whoami(w http.ResponseWriter, r *http.Request) {
	k := gwctx.Key(r.Context())
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"request_id": gwctx.RequestID(r.Context()),
		"org_id":     k.OrgID,
		"project_id": k.ProjectID,
		"key_id":     k.ID,
		"key_prefix": k.Prefix,
		"key_name":   k.Name,
		"env":        k.Environment,
	})
}

func (d Deps) traceRatio() float64 {
	if d.TraceRatio == nil {
		return 1
	}
	return *d.TraceRatio
}
