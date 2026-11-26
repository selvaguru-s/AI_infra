# AI Gateway: Build Roadmap

Source spec: `product_plan.md`. Tracker: `PROGRESS.md`.
Each module is sized for **one Claude Pro session (~30-60 min)** and must end with a passing acceptance check.

## Direction change (2026-11-22): Azure AI Foundry only
Modules 1.8 (provider part), 1.10, 1.21 and 1.22 are superseded. The new module list (Z0-Z8, A1, C1-C4, R1, B1, S1, H1, revised Phase 4, Phase 5 on Azure fine-tuning) is in `docs/plans/2026-11-22-azure-only.md` and the "Azure-only pivot" checklist in `PROGRESS.md`. Phase 4 and 5 text below is the OLD plan until those modules are done.

## Direction change (2026-11-26): Phase 5 before Phase 4, own GPUs
Phase 5 is now the F modules (F0-F20) in `docs/plans/2026-11-26-phase5-own-model.md`: opt-in background collection with masking, training datasets, an own-model request that the operator prices and trains by hand (LoRA on own GPUs), hosting on vLLM as a `selfhost` provider for org-private models only, eval gate, shadow test, canary and rollback. The Phase 5 text below (5.1-5.6, Together/Fireworks) is SUPERSEDED. Phase 4 Security comes after Phase 5.

## Working rules (read first, every session)
1. Do **one module per session**. Do not start the next one.
2. Start every session with the prompt template below.
3. Finish only when the **Accept** check passes. Then tick the box in `PROGRESS.md`, write 2-3 lines of notes, commit.
4. Running low on tokens? Stop at the last green test, write state into `PROGRESS.md` ("In progress: ... next step: ..."), commit. Never leave code that does not compile.
5. Record any decision in `docs/decisions.md` (one line each: date, decision, why).
6. Keep modules small: if one grows past a session, split it in `PROGRESS.md` (e.g. 1.9a / 1.9b) instead of rushing.
7. Spec wins on behavior. If the spec is unclear, ask the user, do not guess.

### Session start prompt (copy, replace `<ID>`)
```
Read PROGRESS.md, then the section for module <ID> in ROADMAP.md, and the spec sections it cites in product_plan.md.
Do only module <ID>. Plan briefly, build, run the Accept check, then update PROGRESS.md and commit.
If something blocks you, stop and tell me instead of expanding scope.
```

## Dependency overview
Phase 0 -> Phase 1 (1.1-1.3 tenancy, 1.4-1.18 gateway, 1.19-1.20 dashboard) -> Phase 2 (needs 1.18 logs) -> Phase 3 Intelligence (needs 2.1 logs; embeddings through the gateway, no Python ML service) -> Phase 4 Security (needs 1.4 hook point; guardrails last) -> Phase 5 Own-model (needs 3.9 evals, 4.2 PII cleaning). Order changed by the user on 2026-11-16 (Intelligence before Security).
Within Phase 1, 1.19-1.20 (dashboard) can be done any time after 1.3.

---

## Phase 0: Foundations

### 0.1 Monorepo scaffold
- Spec: Tech stack
- Goal: empty but runnable skeleton for every service.
- Tasks: dirs `gateway/` (Go module, `/healthz`), `ml/` (FastAPI stub, deleted in Z7), `dashboard/` (Next.js + Tailwind + shadcn), `supabase/` (CLI init, migrations dir), `infra/`; `docker-compose.yml` (Postgres via Supabase CLI or plain, Redis); `Makefile` (`make up`, `make test`); GitHub Actions running tests; `.env.example`; `docs/decisions.md`.
- Accept: `make up` starts everything; `curl localhost:8080/healthz` and `:8000/healthz` return ok; CI file lints.

### 0.2 Early decisions
- Spec: Open questions
- Goal: unblock later modules. Ask the user, write answers to `docs/decisions.md`.
- Decide: first 5 providers; launch regions; BYOK fallback to platform keys (default on/off); placeholder product name and env var prefix (`GW_`); open-source gateway licence check (LiteLLM, Portkey) for reuse; canonical model id spelling (spec mixes `claude-sonnet-5.5` and `claude-sonnet-5-5`).
- Accept: every item answered or explicitly deferred in `docs/decisions.md`.

---

## Phase 1: Core gateway + tenancy

### 1.1 Tenancy schema + RLS
- Spec: Multi-tenancy on Supabase
- Tasks: migrations for `orgs`, `projects`, `org_members` (roles: owner, admin, developer, analyst, billing); helper SQL fn reading `org_id`/role from JWT; RLS policies per role; signup trigger creates org + owner.
- Accept: SQL tests (pgTAP or script) show a member reads own org rows and nothing else.

### 1.2 Cross-tenant RLS test suite
- Spec: Risks (RLS leaks)
- Tasks: test harness creating 2 orgs x 3 roles; generic test that loops all tables with `org_id` and asserts no cross-read/write; run in CI.
- Accept: `make test-rls` passes; deliberately breaking one policy makes it fail.

### 1.3 API keys + audit log
- Spec: Feature 2 (key settings, key security)
- Tasks: `api_keys` table (prefix, SHA-256 hash, budgets, rpm, tpm, allowed_models, ip_allowlist, default_tags, expires_at, revoked_at); `audit_log`; key create/rotate/revoke via RPC or Edge Function (secret shown once; rotation overlap window); audit triggers.
- Accept: create key returns secret once; DB holds only hash; rotate keeps old key valid for window; audit rows written.

### 1.4 Go gateway skeleton + auth
- Spec: Architecture, Feature 1 (auth headers), Isolation rules 1
- Tasks: Go HTTP server, config, middleware chain (request id, auth, limits placeholder); Redis config cache loaded from Supabase (key hash -> org, project, settings) with refresh; accept `Authorization: Bearer` and `x-api-key`; org/project resolved only from key hash.
- Accept: valid key -> 200 on a stub endpoint with `x-request-id`; bad/revoked/expired key -> 401; works with Supabase down once cache is warm.

### 1.5 Model catalog
- Spec: Feature 1 (model catalog), Data model
- Tasks: `models`, `model_routes` migrations; seed 10+ models across the chosen providers with prices, context, capabilities; loader into Redis cache.
- Accept: gateway can resolve a public model name to an ordered route list (unit test).

### 1.6 Provider interface + OpenAI adapter + chat completions (non-stream)
- Spec: Feature 1 (adapters, endpoints)
- Tasks: `Provider` interface (request map, response map, error map, usage); OpenAI adapter; `POST /v1/chat/completions` non-streaming; usage + cost calc from provider-reported tokens.
- Accept: official OpenAI SDK pointed at gateway base URL gets a completion (use a mock upstream in tests, one real call optional).

### 1.7 Streaming for chat completions
- Tasks: SSE passthrough with flush, client-disconnect cancel, stream usage capture, error event mid-stream.
- Accept: SDK `stream=True` prints tokens incrementally; cancel closes upstream; test for mid-stream upstream error.

### 1.8 Anthropic adapter + /v1/messages + translation (non-stream) [the provider adapter was removed in Z3; /v1/messages and the translation stay]
- Tasks: Anthropic adapter; native `POST /v1/messages`; translate both ways (OpenAI request -> Claude model, Anthropic request -> GPT model); system prompt, roles, stop reasons, usage mapping.
- Accept: Anthropic SDK calls a GPT model; OpenAI SDK calls a Claude model; golden-file translation tests pass.

### 1.9 Streaming translation, tools, vision
- Tasks: translate stream events both ways; tool calls/results; image content blocks.
- Accept: cross-format streaming + tool-call round trip tests pass for OpenAI<->Anthropic.

### 1.10 Adapters batch A: Google, DeepSeek [SUPERSEDED: removed in the Azure-only pivot, see docs/plans/2026-11-22-azure-only.md; history]
- Tasks: adapters via the same interface (DeepSeek is OpenAI-compatible, Gemini needs mapping); seed models.
- Accept: contract test suite (shared across adapters) passes for both against mocks.

### 1.11 Adapter: Azure OpenAI (replaces OpenRouter, dropped for its no-reselling terms)
- Tasks: Azure OpenAI adapter (OpenAI-compatible; `api-key` header; per-resource endpoint; deployment names as provider_model_id; v1 and classic api-version APIs); contract suite coverage. Groq/Together/Fireworks are deferred (Together/Fireworks return at 5.4).
- Accept: shared contract suite passes for all 5 providers (OpenAI, Anthropic, Google, DeepSeek, Azure OpenAI).

### 1.12 Remaining endpoints
- Spec: Endpoints table
- Tasks: `GET /v1/models` (filtered by key allowlist, both formats), `POST /v1/embeddings`, `POST /v1/messages/count_tokens`, `POST /v1/responses`.
- Accept: each endpoint has an SDK-driven test; `/v1/models` hides non-allowed models.

### 1.13 Failover + circuit breaker
- Spec: Failover rules 1-6
- Tasks: ordered route attempts, fail on 429/5xx/timeout only, stream failover only pre-first-token, max 3 routes, 60 s cap, per-route breaker (5 fails/30 s, 60 s open, probe), skip routes lacking features, headers for route used and attempts.
- Accept: table-driven tests for each rule using fake providers; chaos test with a failing primary succeeds on the secondary.

### 1.14 Credentials + access modes
- Spec: Access modes, Data model (`provider_credentials`)
- Tasks: platform credentials; BYOK save with validation call, stored in Supabase Vault, never returned; mode per org/project/key (platform, BYOK, hybrid, optional fallback); gateway credential selection.
- Accept: BYOK tenant's request uses their key; other tenants cannot; hybrid falls back per setting.

### 1.15 Key limits
- Spec: Feature 2 (allowlist, expiry, rate limits)
- Tasks: model allowlist 403, expiry 401, RPM/TPM token-bucket in Redis, `Retry-After`, IP allowlist.
- Accept: load test shows 429 beyond limit with correct header; allowlist violation returns 403.

### 1.16 Budgets
- Spec: Feature 2 (enforcement)
- Tasks: spend reservation from estimate, correction after real usage, daily/monthly counters, 402 with clear error, reset job at 00:00 UTC / month start, 80/100% events emitted.
- Accept: parallel-request test cannot overspend by more than the reservation margin; reset works.

### 1.17 Exact cache
- Spec: Feature 5 (exact layer, controls)
- Tasks: hash of model + messages + params; Redis storage namespaced by org/project; TTL; skip rules (temperature > 0, tools); `cache` header; per-request override header.
- Accept: second identical request returns in a few ms with `cache: hit`; tenants never share entries (test).

### 1.18 Basic logging
- Spec: Feature 3 (data path)
- Tasks: after-response event to Redis Streams; worker writes a `requests` table (temporary Postgres); fields per spec incl. cost, latency, ttft, attempts, tags; optional body to Storage.
- Accept: 100 requests produce 100 rows; logging failure never fails a request.

### 1.19 Dashboard shell
- Tasks: Next.js app, Supabase Auth (email + Google/GitHub), org/project switcher, members and role management, role-gated nav.
- Accept: sign up, create org and project, invite a member, role limits visible in UI.

### 1.20 Dashboard: keys + BYOK pages
- Tasks: create/rotate/revoke keys with all settings; BYOK credentials form; copy-once secret modal; quickstart snippet with base URL.
- Accept: end-to-end: create key in UI, call gateway with it, see the call succeed.
- **Milestone: sellable gateway for design partners.**

### 1.21 Adapter: AWS Bedrock (DEFERRED until after Phase 2, decided 2026-11-14) [SUPERSEDED: removed in the Azure-only pivot, see docs/plans/2026-11-22-azure-only.md; history]
- Spec: Feature 1 (provider adapters), Access modes (BYOK with the tenant's own AWS account is a strong enterprise feature).
- Tasks: Bedrock Converse/ConverseStream adapter (Claude, Llama, Mistral, Nova ...); AWS SigV4 signing; region + model/inference-profile ids in model_routes; tenant BYOK with their own AWS credentials; contract suite coverage.
- Accept: contract suite passes; Anthropic- and OpenAI-format callers can use a Bedrock-served Claude, streaming included.

### 1.22 Adapter: Google Vertex AI (DEFERRED until after Phase 2, decided 2026-11-14) [SUPERSEDED: removed in the Azure-only pivot, see docs/plans/2026-11-22-azure-only.md; history]
- Tasks: Vertex AI adapter for Gemini (and Claude on Vertex): service-account OAuth2, project/region URLs, `streamGenerateContent`; reuse internal/gemini translation; contract suite coverage; data-residency by region.
- Accept: contract suite passes; per-org region respected.

---

## Phase 2: Analytics, monitoring, billing

### 2.1 ClickHouse pipeline
- Tasks: ClickHouse schema for `requests`; worker consumes Redis Streams into ClickHouse (batching); remove temp Postgres logging; backfill script.
- Accept: 10k synthetic events ingested; query returns correct sums.

### 2.2 Rollups + tags + tag budgets
- Tasks: hourly materialized views (by model, key, project, tag); `X-Gateway-Tags` parsing + key default tags; `tag_budgets` enforcement.
- Accept: per-tag spend query matches raw sums; tag budget returns 402.

### 2.3 Logs page
- Spec: Feature 3
- Tasks: table with filters, detail drawer, CSV export, body-storage privacy switch, retention job.
- Accept: filters return correct rows; export matches; retention deletes old rows in test.

### 2.4 Usage dashboard
- Tasks: spend + projection, requests/errors, tokens, latency p50/p95/TTFT, failover rate, top customers, per-model table; Realtime refresh.
- Accept: dashboard numbers equal ClickHouse ground-truth query on seed data.

### 2.5 Alerts engine
- Spec: Feature 8
- Tasks: `alert_rules`/`alerts`; checks for budget, spend anomaly, error rate, latency via `pg_cron`/worker; email, Slack, webhook channels.
- Accept: simulated spend spike fires exactly one alert and resolves.

### 2.6 Tracing + OpenTelemetry
- Tasks: spans for auth, guardrails (stub), cache, routing, provider attempts; `trace_id`/session id headers; OTel exporter.
- Accept: trace visible in a local Grafana/Tempo or Jaeger.

### 2.7 Status page
- Tasks: public page of provider/model health from circuit-breaker + traffic; outage alert hook.
- Accept: failing a fake provider turns it red within a minute.

### 2.8 Billing: prepaid credits + markup, dummy payments (DONE 2026-11-15; decided with the user: no payment API yet)
- Done: integer micro-dollar credit ledger, per-org markup / BYOK fee (platform defaults editable by an operator), free credit and min/max top-up configurable, 402 `insufficient_credits`, dummy payment provider behind a `Provider` interface (Stripe/Razorpay plug in later), signed webhooks, billing worker, dashboard Billing + test checkout + Platform pricing pages.
- Accept (met): a signed test payment credits the org once, usage is charged with markup and posted to the ledger, an empty balance gives 402 (tests/e2e/billing_e2e.py, dashboard/e2e/billing.spec.ts).
- Real Stripe = a new `billing.Provider` (CreateCheckout + ParseWebhook) plus one line in main.go; nothing else changes.

### 2.9 Razorpay (INR/UPI)
- Tasks: INR checkout and subscription/credits alongside Stripe; webhook handling.
- Accept: test-mode INR payment credits an org.

---

## Phase 3: Intelligence

Full plan with design decisions, files to touch and Accept checks per submodule: `docs/plans/2026-11-16-phase3-intelligence.md` (one submodule per Sonnet session; use the session prompt in that file). Goal: measure -> understand -> recommend -> route.

- 3.1 Foundations: 3.1a log columns + system keys, 3.1b embedder + better mock embeddings
- 3.2 Feedback: 3.2a `/v1/feedback` API, 3.2b feedback in the dashboard
- 3.3 Model selection (spec "Model selection logic"): 3.3a tables, 3.3b resolver, 3.3c wire into gateway, 3.3d Agents/Rules UI + "Why this model?"
- 3.4 Semantic cache (spec Feature 5): 3.4a pgvector storage, 3.4b gateway lookup/store, 3.4c cache settings + analytics
- 3.5 Savings insights: 3.5a insights engine + page, 3.5b provider prompt caching assist
- 3.6 Compare models side by side (Playground)
- 3.7 Prompt management: 3.7a tables, 3.7b gateway rendering, 3.7c editor UI
- 3.8 Datasets: 3.8a tables + sampling from logs, 3.8b UI + JSONL upload
- 3.9 Evals (spec Feature 4): 3.9a tables + estimate, 3.9b eval worker, 3.9c judge, 3.9d eval UI
- 3.10 Live quality monitors: 3.10a monitor worker, 3.10b quality chart + alert
- 3.11 Use-case classifier: 3.11a classifier, 3.11b label traffic
- 3.12 Scores + advisor: 3.12a model task scores, 3.12b recommendations page
- 3.13 Auto router (was 5.7): 3.13a scoring engine, 3.13b wire `model: auto`, 3.13c UI
- 3.14 Cascade, exploration, canary (was 5.8): 3.14a cascade, 3.14b exploration + suggestions + canary

---

## Phase 4: Security

Order inside this phase (user decision 2026-11-16, guardrails last): 4.7 platform security, 4.5 security policies + routing policy, then the guardrail modules 4.1-4.4, then 4.6. 4.2 (PII masking) must be done before 5.2.

### 4.1 Guardrail service skeleton
- Spec: Feature 7 (engines)
- Tasks: FastAPI `/check` (input/output stages), gateway client with timeout + fail-open/closed policy, latency metric; budget under 30 ms.
- Accept: gateway calls service on every request; p95 added latency reported.

### 4.2 PII + secrets
- Tasks: Presidio with India recognizers (Aadhaar, PAN), card numbers; regex secret packs; actions log/mask/block.
- Accept: labeled test set meets agreed precision/recall; mask round-trip correct.

### 4.3 Injection + moderation
- Tasks: injection/jailbreak classifier, moderation (Llama Guard or similar), flag vs block, RAG-content scanning.
- Accept: benchmark set results recorded in `docs/`; async "flag" mode works.

### 4.4 Topic rules + output checks
- Tasks: keyword/topic rules with fallback message; JSON/schema validation with one retry.
- Accept: tests for rewrite, block, retry-once-then-fail.

### 4.5 Security policies + routing policy
- Tasks: `security_policies` per project, policy editor API; data-residency and `trains_on_data` provider filter in routing.
- Accept: provider that trains on data is skipped when policy forbids it.

### 4.6 Security dashboard + review queue
- Tasks: blocked/flagged charts, top offenders, false-positive review (stored as detector training data).
- Accept: marking false positive stores a labeled example.

### 4.7 Platform security
- Tasks: audit log UI, per-key IP allowlist UI, SSO (SAML), 2FA.
- Accept: login with 2FA works; SSO tested with a dev IdP.

---

## Phase 5: Own-model pipeline

### 5.1 Opt-in collection
- Tasks: per-project switch, data-use agreement acceptance recorded, collection records (prompt, response, score, feedback, label).
- Accept: nothing collected until opt-in; opt-out stops it; export and delete work.

### 5.2 Clean
- Tasks: PII/secret masking via 4.2, drop blocked/errored, near-duplicate removal.
- Accept: sample dataset shrinks as expected; zero PII in output on test set.

### 5.3 Curate + dataset editor
- Tasks: quality filters (thumbs up, score > 0.8), balance by use case, editor UI, versions, audit report with 10% held-out set.
- Accept: version N+1 differs from N by the edits made; report numbers correct.

### 5.4 Managed fine-tuning
- Tasks: `training_jobs`; adapter for first provider (Together or Fireworks); LoRA job submit/poll; metrics stored; provider-terms check recorded.
- Accept: a tiny job completes in a sandbox account and records output model id.

### 5.5 Eval gate + deploy
- Tasks: held-out + live-slice eval vs current model; tolerance gate; register `org/<name>-v1` in `models`/`model_routes` with fallback to frontier model.
- Accept: failing gate blocks deploy; passing deploy serves traffic with fallback on error.

### 5.6 Retrain + rollback
- Tasks: scheduled/threshold retrain, version comparison view, one-click rollback.
- Accept: rollback restores previous routing within one cache refresh.

(5.7 Auto router and 5.8 Cascade moved to Phase 3 as 3.13 and 3.14 on 2026-11-16.)

---

## Phase 6: Backlog (pick by demand)
Batch API, Usage-based rebilling, (dropped: Gemini-native endpoint), RAG as a service, Agent tracing, Multimodal endpoints, Self-hosted edition, Tenant model marketplace, SDKs and integrations, INR extras. Break each into modules when chosen. (Prompt management moved to 3.7; Playground was built in 2026-11-15, side-by-side compare is 3.6.)

---

## Notes and spec issues found
- **Model ids:** spec mixes `claude-sonnet-5.5` and `claude-sonnet-5-5`; pick one canonical form in 0.2 and support aliases.
- **Selection logic timing:** resolved 2026-11-16: advisor, rules/profiles and auto routing are all in Phase 3 (3.3, 3.12, 3.13).
- **Pricing:** decided for 2.8 (credits + markup, see docs/decisions.md); plans/subscriptions come later.
- **Reuse licences:** check LiteLLM/Portkey licences before copying adapter code (1.6-1.11).
- **Provider terms:** review reselling and output-training restrictions before launch (1.14) and before 5.4. OpenRouter was dropped in 1.11 because its standard terms bar "reselling API access to Models" (see docs/decisions.md); the same review is still needed for every direct provider and for Azure/AWS/Google Cloud.
- **Compliance (DPA, SOC 2, DPDP, GDPR):** start in parallel; not a build module.
