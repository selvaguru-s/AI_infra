# Plan (2026-11-16): Phase 3 Intelligence

> Provider parts are superseded by 2026-11-22-azure-only (Azure AI Foundry is the only provider); kept as history.

> Status: ACTIVE. Phases were reordered on 2026-11-16: Phase 3 = Intelligence (this plan), Phase 4 = Security (guardrails last), Phase 5 = Own-model pipeline. Tracker: PROGRESS.md. Roadmap: ROADMAP.md.

## Context
The user chose to build Intelligence before Security. Choices made with the user: embeddings come through our own gateway (`/v1/embeddings`, Azure `text-embedding-3-small`, mock in dev; no local model download); extra features Savings insights, Prompt management, Compare models side by side and Live quality monitors; the auto router and cascade (old 5.7/5.8) move into this phase. Each submodule is sized for one Sonnet 5.5 coding session.

Research takeaways: quality regressions are the main risk of routing, so quality is measured (feedback, evals, monitors) before anything routes automatically, and thresholds lean toward quality; simple routers (rules + embeddings + per-tenant scores) do about as well as heavy ML; competing products win on prompt management, evals and datasets, so those are included.
## Goal of Phase 3
Close the loop **measure → understand → recommend → route**: customers see where money is wasted, get answers cached, control which model every agent uses without code changes, prove a cheaper model is good enough with their own traffic, and finally let the gateway pick models automatically within their quality bar.

## Design decisions (D1-D10, also go into docs/decisions.md)
- **D1 Phase order:** 3 Intelligence → 4 Security (guardrails last inside it) → 5 Own-model. 5.2 "Clean" still needs 4.2 PII masking, so Phase 4 stays before Phase 5.
- **D2 All Go, no Python:** embeddings come from the gateway, so the classifier, judge orchestration and workers are Go (`gateway/internal/...`, `gateway/cmd/...`). `ml/` stays a stub.
- **D3 Embeddings:** one internal package `internal/embed` calls the catalog's embedding route (`text-embedding-3-small`, Azure first) via the provider adapter with **platform** credentials, `dimensions: 512`, Redis cache by sha256(text) 30 days, 300 ms timeout (timeout = feature skipped, never a failed request). Internal embedding cost is **not charged to tenants**; it is logged with `source=internal` so the platform sees it.
- **D4 Mock embedder:** the mock's length-based vectors are useless for similarity; replace with a deterministic hashed bag-of-words (lowercase words + bigrams → 512 dims, L2-normalised) so rephrasings score high and unrelated text low in tests.
- **D5 System keys:** generalise the playground's derived key into `system_key_ensure(project, purpose)` with purposes `playground | eval | monitor` (HMAC label per purpose, `default_tags {"source": purpose}`). Evals and monitors send traffic **through the normal gateway path** (billed, limited, logged like any traffic) with `Cache-Control: no-store`.
- **D6 Where data lives:** config tables in Supabase with RLS (pattern: `private.*` security definer + `public` invoker wrapper, enforced by `supabase/tests/generic/90_checks.sql`); high-volume rows (`routing_decisions`, `quality_scores`, use-case labels) in **ClickHouse**; dataset items in Postgres `jsonb` (cap 5,000 items, 64 KB each) instead of Supabase Storage; semantic cache in **pgvector** on Supabase.
- **D7 Judge:** default judge `gpt-5-mini` (tenant can pick any chat model), strict JSON `{"score":0..1,"reason":"..."}`, one retry on bad JSON, then the item is marked `judge_error`. Billed to the tenant as normal traffic, with a cost estimate shown before every run.
- **D8 Quality first:** suggestions and auto-routing use the spec's quality floor, and only act on tenant data with at least 30 samples; otherwise they show "not enough data — run an eval". No silent switches: Apply is always a user click (canary optional).
- **D9 Placeholders are marked:** the global baseline score table (model × task) ships with placeholder scores marked "not verified", editable by platform admins (same pattern as Azure prices).
- **D10 Migrations** continue the existing numbering: `supabase/migrations/20261114000016_*.sql`, `…17`, … ClickHouse changes go into `infra/clickhouse/schema.sql` as `ALTER TABLE … ADD COLUMN IF NOT EXISTS` (idempotent, applied by `make ch-up`).

## Rules for every submodule (for Sonnet sessions)
- One submodule per session. Read `PROGRESS.md`, this plan's section for the submodule, and only the files it names.
- Reuse what exists (listed per module). Don't add libraries without asking. UI = shadcn components in `dashboard/src/components/ui` + helpers in `components/form.tsx`; success = toast, errors inline; new menu pages need a `lib/help.ts` entry (a unit test enforces it).
- Every new table: RLS + fixture in `supabase/tests/fixtures/` + its own `supabase/tests/<feature>_<module>.sql`. Every new gateway behaviour: Go unit tests + a `tests/e2e/<feature>_e2e.py` script added to `scripts/e2e.sh`. Every new page: a Playwright spec, and it must pass `responsive.spec.ts` and the axe scan.
- Finish = Accept check green → tick `PROGRESS.md` + 2-3 note lines → decisions in `docs/decisions.md`. Stop and report honestly if blocked; never leave code that doesn't compile.

**Session prompt (copy, replace `<ID>`):**
```
Read PROGRESS.md, then section <ID> of docs/plans/2026-11-16-phase3-intelligence.md
(plus "Design decisions" and "Rules for every submodule"). Do only <ID>.
Plan briefly, build, run its Accept check, update PROGRESS.md and docs/decisions.md.
If something blocks you or the plan is unclear, stop and ask instead of expanding scope.
```

## Submodules (in build order)

### 3.1 Foundations
**3.1a Log columns + system keys**
- ClickHouse `requests` + `reqlog.Record` (`gateway/internal/reqlog/reqlog.go`, `reqlog/clickhouse.go`): add `agent`, `selection_mode`, `rule_id`, `use_case`, `prompt_id`, `prompt_version`, `system_hash` (sha256 of system prompt), `prompt_hash` (sha256 of canonical messages), `max_tokens_requested`, `source` (app/playground/eval/monitor/internal, from key default tag), all with empty/0 defaults.
- Migration 16: `private.system_key_ensure(project, purpose)` + wrapper (service_role only); `playground_ensure_key` becomes a call to it (keep the old name working). Gateway: generalise `playgroundSecret()` in `server/billing.go` to `systemSecret(purpose, project)`.
- Accept: Go tests; `make test-ch`; e2e shows an `eval` key works and its rows carry `source=eval`; old playground tests stay green.

**3.1b Embedder + better mock**
- `gateway/internal/embed` (D3), reused later by semantic cache, classifier and router. Mock embedder per D4 in `gateway/cmd/mockllm` (keep `dimensions` support).
- Accept: unit tests; against the mock, "how do I reset my password" vs "I forgot my password, how to reset it" cosine ≥ 0.8, vs "weather in Chennai" ≤ 0.3; timeout returns "skip", never an error.

### 3.2 Feedback
**3.2a `/v1/feedback` API**
- Migration: `feedback` (org, project, request_id, rating -1|1 or score 0..1, comment ≤ 2 KB, labels jsonb, source api|dashboard, created_by key/user, unique per request+source+creator). Gateway `POST /v1/feedback` (auth like `/v1/*`) and `GET` by request id.
- Ownership check: gateway writes `gw:reqown:{request_id}` = org|project (24 h TTL, async) after each response; feedback checks Redis, then ClickHouse (`org_id` + `request_id`); other tenant's id → 404.
- Accept: SQL test + e2e: thumbs-down stored and linked; cross-tenant id rejected; idempotent update.

**3.2b Feedback in the dashboard**
- Logs drawer shows feedback and lets users thumb a request (human label); Usage gets "thumbs-up rate" by model; code snippet on the API keys / Help page.
- Accept: Playwright: thumb in Logs → visible on reload; counts match SQL.

### 3.3 Model selection (agents, rules, defaults, lock) — spec "Model selection logic"
**3.3a Tables**
- Migration: `model_profiles` (agents: org, project, name, mode default|specific|auto, fixed_model, goal, limits jsonb, fallbacks text[], locked, monthly_budget), `model_rules` (scope key|agent|project|org, scope_id, pattern with `*`, action model|default|auto, target, goal, priority, enabled), `api_keys.profile_id`, `projects.routing_settings` (default_model, unknown_to_default), `orgs.default_model`. RLS: owner/admin/developer write, analyst read.
- Gateway loads them into `KeyInfo` (`keystore/supabase.go` `Fetch` join) or a per-org Redis snapshot like `catalog/manager.go`.
- Accept: SQL tests (roles, cross-tenant); keystore unit test.

**3.3b Resolver (pure Go)**
- `gateway/internal/selection`: `Resolve(scope, requested, cfg) Decision` doing spec steps 1-7 (agent by key → `X-Agent` → `@name`; rules key→agent→project→org, first match; lock; mode; policy = existing `modelAllowed` + capabilities; explicit model failing → 403/400 with reason, default falls through). `auto` returns "not available yet" until 3.13.
- Accept: table tests for spec worked examples 1, 3, 6 plus wildcards, lock, `@name`, header; benchmark < 1 ms.

**3.3c Wire into the gateway**
- Call the resolver inside `lookupModelInner` (`server/chat.go`; shared by chat/messages/responses/embeddings). Profile fallbacks join failover after the model's own routes (`server/failover.go` `candidates`). Headers `x-selection-mode`, `x-selection-reason`, `x-agent`; ClickHouse `routing_decisions` table + record fields from 3.1a.
- Accept: e2e for the same spec examples over HTTP; existing e2e (449+ checks) stays green.

**3.3d Agents & Rules UI + "Why this model?"**
- New nav group **Intelligence** (`lib/roles.ts` `NavGroup`/`NAV`, `components/shell.tsx` `ICON`): Agents (list, editor, attach to key), Rules (with hit counts from ClickHouse), project default model in Settings. Gateway `POST /admin/v1/explain-model` (dry run, user JWT) powers a tester that shows every step.
- Accept: Playwright: lock an agent → a request with another model name uses the agent's model; tester shows the same reason as the response header.

### 3.4 Semantic cache — spec Feature 5
**3.4a Storage**
- Migration: `create extension vector`; `semantic_cache` (org, project, model, embedding vector(512), prompt_hash, response jsonb ≤ 1 MB, usage, expires_at, hits), HNSW cosine index, RLS (service role only; members see stats only), `private.semantic_lookup(org, project, model, embedding, threshold)` + `semantic_store(...)`, expiry cleanup.
- Accept: SQL tests: lookup never returns another project's/org's rows; threshold respected; expired rows ignored.

**3.4b Gateway lookup/store**
- After an exact-cache miss (`server/cache.go` `cacheLookup`): embed the last user message (+ system hash as part of the key), call `semantic_lookup` with a 250 ms budget; on hit return the stored answer with `x-gateway-cache: semantic` and `x-gateway-cache-similarity`; store asynchronously after success. Skip rules = exact cache's `cacheable` (temperature, tools, stream) + never for tool calls. Per-project settings in `cache_settings.semantic` (enabled, threshold 0.95, ttl), header overrides.
- Logs: `cache='semantic'`, `saved_cost_usd`.
- Accept: e2e: rephrased question hits; another project and another org never hit; Supabase down → normal miss; p95 added latency on a miss recorded in the notes.

**3.4c Cache settings + analytics**
- Settings: per-project toggles for exact/semantic, TTL, threshold. Usage: cache section with hit rate by layer, tokens and USD saved per day/project/model (from `requests_hourly`; add a `cache` dimension if needed).
- Accept: Playwright: numbers equal ClickHouse ground truth (same method as `usage.spec.ts`).

### 3.5 Savings insights (extra)
**3.5a Insights engine + page**
- `dashboard/src/lib/insights.ts` (server-only ClickHouse queries, last 30 days, org-scoped): repeated identical prompts with cache off (`prompt_hash` counts → $ saveable), long stable system prompts not using provider caching (`system_hash` count, input > 1,024 tokens, cached tokens 0), `max_tokens_requested` far above real output, frontier models with tiny outputs (< 50 tokens), retries/failover waste, errors billed. Each card: what, why, $ per month estimate, one action button (turn on cache, open Rules, open eval).
- Page "Savings" in the Intelligence group.
- Accept: seeded traffic (e2e script) makes each card appear with the expected $ math (vitest for the math, Playwright for the page).

**3.5b Provider prompt caching assist**
- Opt-in project setting: for Anthropic routes, add `cache_control` to long stable system prompts (OpenAI/Azure cache automatically; just report it). Report cached tokens and $ saved in Usage.
- Accept: Go adapter test shows the hint is added only when on and the prompt is long; e2e via mock `cached=N`.

### 3.6 Compare models side by side (extra)
- Playground "Compare" mode: one prompt to 2-4 models in parallel (server actions, system key `playground`), columns with answer, cost, latency, tokens; "copy as code"; "save as dataset item" appears after 3.8.
- Accept: Playwright: 3 models answer; costs equal the log rows.

### 3.7 Prompt management (extra)
**3.7a Tables**: `prompts` (org, project, slug), `prompt_versions` (immutable: messages template with `{{var}}`, default model/params, note, created_by), `prompt_labels` (production/staging → version). RLS + SQL tests.
**3.7b Gateway**: a chat request may send `prompt: {"id": "...", "label"|"version": ..., "variables": {...}}` (or header `x-gateway-prompt`); the gateway renders it (missing variable → 400), applies its defaults unless the request overrides, logs `prompt_id`/`prompt_version`; versions cached in Redis, refreshed on change. Accept: e2e render, label switch takes effect within one refresh, missing variable error.
**3.7c Editor UI**: list, version history with diff, promote/rollback label, "test in Playground". Accept: Playwright: create v2, promote, request uses v2, rollback to v1.

### 3.8 Datasets — old 4.4
**3.8a Tables + from-logs sampling**: `datasets` (org, project, name, version, source filter jsonb, size, frozen), `dataset_items` (input messages, original answer, expected answer, label, included). Server action samples from ClickHouse `request_bodies` by model, tag, date, status, feedback, size (needs `store_bodies` on; clear message if off). Freeze on first eval; "new version" copies.
**3.8b UI + JSONL upload**: create from filters, upload JSONL (validated, line errors shown), view/edit/include/exclude items, add from Compare. Accept: 500-row sample created and re-read; RLS verified; bad JSONL lines reported.

### 3.9 Evals — spec Feature 4, old 4.5/4.6
**3.9a Tables + estimate**: `eval_runs` (dataset version, candidates, judge, rubric, status queued|running|done|cancelled|failed, estimate, totals), `eval_results` (item, model, answer, score, reason, cost, latency, error), built-in rubrics (correctness, helpfulness, format match) + custom; estimate from token counts × prices (`providers.Cost` rules mirrored in SQL or computed by the gateway endpoint).
**3.9b Eval worker**: `gateway/cmd/evalworker` copying `cmd/alertworker` layout: claim queued runs (`for update skip locked` RPC), per-org concurrency limit, each item → each candidate through the gateway with the `eval` system key + `x-gateway-tags: eval_run=<id>`, tool calls replayed without executing tools (first reply only), cancel checked between items, partial results kept, crash-safe resume.
**3.9c Judge**: `internal/judge` (D7), compares candidate vs original answer, also win/tie/loss; mock judge directive in `mockllm` (`[[mock:judge]]` → deterministic JSON score) for tests. Accept 3.9b+c: 20 items × 2 models → scores + cost; cancel mid-run keeps partial results; bad judge JSON retried once.
**3.9d Eval UI**: wizard (dataset → candidates → judge/rubric → estimate → confirm), runs list with live progress, report (avg score, win/tie/loss, cost per request, p50/p95, 20 worst side by side, CSV). Accept: report numbers equal DB aggregates (Playwright + SQL).

### 3.10 Live quality monitors (extra)
**3.10a Monitor worker**: per-project monitors (sample rate default 1%, filters by model/agent/tag, rubric, judge model, daily judge budget cap). Worker reads new sampled requests with bodies from ClickHouse, judges via the gateway (`monitor` key), writes ClickHouse `quality_scores` (request, model, use_case, score). Accept: seeded traffic → about the sampled share judged; budget cap stops judging.
**3.10b Quality chart + alert**: quality over time by model/agent; new alert rule type `quality_drop` in the existing alerts engine (`gateway/internal/alerts`), e.g. 7-day average down > 0.05. Accept: a forced drop fires exactly one alert and resolves.

### 3.11 Use-case classifier — old 4.7
**3.11a Classifier**: `internal/usecase`: rules first (tools → tool_use, images → vision, `response_format` → extraction), then nearest-centroid on embeddings against a shipped seed set (`internal/usecase/seed.json`, ~30 labelled prompts × 9 task types; centroids cached in Redis), difficulty 1-5 heuristic, language by script/stopwords; cache by `system_hash`. Accept: held-out labelled set accuracy recorded in docs (honest note: mock embedder numbers ≠ real), cache hit verified.
**3.11b Label traffic**: classify after the response (never on the hot path) and write `use_case` into the log record; Usage/Logs filter and "by use case" breakdown. Accept: e2e rows carry labels; Playwright filter works.

### 3.12 Scores + advisor — old 4.8
**3.12a Scores**: `model_task_scores` (org or global, model, task, quality, samples, updated_at); global baseline seed (placeholders "not verified", platform-admin editor like Model prices); hourly job blends evals, monitors and feedback with the spec formula Q = (n·Qtenant + k·Qglobal)/(n + k), k = 50. Accept: unit tests for the blend; SQL RLS tests.
**3.12b Recommendations page**: per project and use case: current model, cost, quality, 2-3 options with projected monthly savings; rules 0.02 / 30% / 0.05 (spec); D8 minimum samples; buttons **Apply** (creates rule/sets agent model via 3.3) and **Confirm with an eval** (pre-filled 3.9 run). Accept: seeded data produces the spec's "Ticket tagging … save about 80%" style card with correct math.

### 3.13 Auto router — old 5.7
**3.13a Scoring engine (pure Go)**: `internal/router`: candidate filter (policy from 3.3, breaker closed, context fits, capabilities), task from 3.11, Q from 3.12, C (estimated cost) and L (p95 from `model_requests_minutely`) scaled 0-1, goal weights table, quality floor (90% of best, higher for difficulty 4-5). Accept: unit tests reproduce the spec's worked examples for cost/balanced/quality/speed and the `@code-reviewer` price cap.
**3.13b Wire `model: auto`**: from requests, rules and agent profiles; goal via profile or `x-gateway-goal`; sticky sessions 30 min (Redis, session id or hash of system + first user message); candidates with scores into `routing_decisions`; headers. Accept: e2e: auto picks per goal, image → vision model, sticky session holds, failure moves to next candidate.
**3.13c UI**: auto mode in the agent editor (goal, max price, max latency, allowed models), routing decisions table, tester shows candidate scores.

### 3.14 Cascade, exploration, canary — old 5.8
**3.14a Cascade**: profile option: cheap model first; checks = valid JSON/schema, not empty, no refusal pattern, optional quick judge; on fail retry once on the strong model; stats per step. Accept: e2e with mock directives: pass → 1 call; fail → 2 calls and the strong answer.
**3.14b Exploration + suggestions + canary**: opt-in 2% of auto traffic to the runner-up, judged in the background; weekly suggestion job (spec thresholds); "Try on 10% of traffic" = a rule with a split %, judged for a week, then Apply or discard. Accept: thresholds tested; canary split ≈ 10% over 1,000 requests.

## Order and dependencies
3.1 → 3.2 → 3.3 → 3.4 → 3.5 → 3.6 → 3.7 → 3.8 → 3.9 → 3.10 → 3.11 → 3.12 → 3.13 → 3.14 (34 submodules, one session each). Hard dependencies: 3.4/3.11 need 3.1b; 3.9 needs 3.8 and 3.1a; 3.12 needs 3.2, 3.9, 3.10, 3.11; 3.13 needs 3.3, 3.11, 3.12; 3.14 needs 3.13. 3.5-3.7 can be reordered freely.

## Out of scope for Phase 3 (recorded)
Human annotation queues beyond thumbs in Logs, pairwise A-vs-B judging UI, scheduled weekly evals (3.10 monitors cover drift first), RAG as a service, Batch API, real-key accuracy benchmarks (need an Azure key).

## Sources
- Braintrust, "AI gateway comparison 2026": https://www.braintrust.dev/articles/ai-gateway-comparison-2026
- Arize, "LLM gateways for production 2026": https://arize.com/resources/best-llm-gateways-comparison/
- llmgateway.io, "Best LLM gateways in 2026": https://llmgateway.io/blog/best-ai-gateways
- tianpan.co, "Quality-aware model routing": https://tianpan.co/blog/2026/04/14/quality-aware-model-routing
- tianpan.co, "LLM routing and model cascades": https://tianpan.co/blog/2025-11-03-llm-routing-model-cascades
- IntuitionLabs, "AI model routing: cost vs quality": https://intuitionlabs.ai/articles/ai-model-routing-cost-quality
