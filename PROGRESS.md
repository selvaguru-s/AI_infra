# Progress Tracker

**NEXT: Phase 3 Intelligence, submodule 3.5a (3.1a-3.4c done; plan: `docs/plans/2026-11-16-phase3-intelligence.md`, one submodule per session, copy the session prompt from that file). Phase order changed 2026-11-16: 3 Intelligence -> 4 Security (guardrails last) -> 5 Own-model. Razorpay 2.9 ON HOLD. Bedrock/Vertex deferred. START THE APP: `make dev-up` (dashboard :3000, gateway :8086 with mock Azure). Commits so far: ecfebde baseline, b782fce HeroUI version, 2d963ed shadcn redesign + public Models, d033fba provider-key autofill fix, b589c37 Azure main provider.**
**State when last stopped (2026-11-16):** nothing in progress. Done: modules through 2.8, the shadcn black-and-white redesign (all pages, HeroUI removed), the public Models catalog, and Azure as the main provider (GPT routes Azure first with OpenAI fallback, 31 Azure chat models, Azure-style model details, "Price not verified" placeholders with an admin price editor). Every test suite is green (Go, RLS + catalog SQL, Azure e2e, 26 vitest, 61 Playwright on a production build). Details in the Notes log at the bottom.

## How to resume (any new session)
1. Read this file, then the module's section in `ROADMAP.md`.
2. Do only that module. Run its **Accept** check.
3. Tick the box, add a 1-3 line note, commit, stop.
Low on tokens? Stop at a green test and write "In progress / next step" above.

## Phase 0: Foundations
- [x] 0.1 Monorepo scaffold (2026-11-14; no docker-compose: hosted Supabase + local Redis; dashboard scaffold deferred to 1.19)
- [x] 0.2 Early decisions (2026-11-14; see docs/decisions.md: providers OpenAI/Anthropic/Google/DeepSeek/OpenRouter, dashed model ids, BYOK fallback off, US only)

## Phase 1: Core gateway + tenancy
- [x] 1.1 Tenancy schema + RLS (2026-11-14; migration 20261114000001, test supabase/tests/rls_1_1.sql, 15 checks pass)
- [x] 1.2 Cross-tenant RLS test suite (2026-11-14; make test-rls, make test-rls-selftest catches 7 deliberate breaks; CI job needs secret SUPABASE_DB_URL_TEST)
- [x] 1.3 API keys + audit log (2026-11-14; migration 20261114000002, test keys_1_3.sql 45 checks, generic suite now 5 tables)
- [x] 1.4 Go gateway skeleton + auth (2026-11-14; verified live against Supabase: valid/bad/revoked/expired keys, warm-cache outage, 503 on cold outage; go test -race passes)
- [x] 1.5 Model catalog (2026-11-14; migration 20261114000003, 11 models/20 routes seeded with PLACEHOLDER prices, make db-seed, loader live-verified, catalog_1_5.sql + Go tests pass)
- [x] 1.6 Provider interface + OpenAI adapter + chat completions (2026-11-14; mock upstream only, no real key; official OpenAI SDK e2e passes via make e2e)
- [x] 1.7 Streaming for chat completions (2026-11-14; SSE passthrough, include_usage forced upstream, disconnect cancels upstream, mid-stream error event; make e2e 19 SDK checks pass)
- [x] 1.8 Anthropic adapter + /v1/messages + translation (2026-11-14; native passthrough + both translation directions, non-streaming; make e2e 52 SDK checks pass, mock only)
- [x] 1.9 Streaming translation, tools, vision (2026-11-14; 4 caller-format x provider combos; make e2e 82 SDK checks pass, mock only)
- [x] 1.10 Adapters A: Google, DeepSeek (2026-11-14; shared contract suite 100 subtests green for 4 adapters; make e2e 132 SDK checks pass, mock only)
- [x] 1.11 Adapter: Azure OpenAI (2026-11-14; replaced OpenRouter; contract suite green for 5 adapters incl. Azure v1+classic; make e2e 156 SDK checks pass, mock only)
- [x] 1.12 Remaining endpoints (2026-11-14; /v1/models, /v1/embeddings, count_tokens, stateless /v1/responses native+translated incl. streaming; make e2e 224 SDK checks pass, mock only)
- [x] 1.13 Failover + circuit breaker (2026-11-14; per-route breaker, <=3 routes, 60s budget, pre-first-token stream failover, route trail header; make e2e 237 SDK checks pass, mock only)
- [x] 1.14 Credentials + access modes (BYOK) (2026-11-14; Vault-stored tenant keys, platform/byok/hybrid, opt-in fallback, admin API with provider key validation; found+fixed a secret-retention bug and an org privilege gap; make e2e 264 checks incl. real Supabase users)
- [x] 1.15 Key limits (2026-11-14; Redis token buckets for rpm/tpm with reserve+settle, model allowlist 403, IP allowlist with trusted proxies, DB validation; make e2e 289 checks on real Supabase+Redis)
- [x] 1.16 Budgets (2026-11-14; atomic reserve->settle in Redis, period-keyed counters (no reset job), 402s, 80/100% events, parallel-overspend bounded; make e2e 306 checks on real Supabase+Redis)
- [x] 1.17 Exact cache (2026-11-14; opt-in per project, org/project-namespaced keys, hits free of tokens/budget, bypass rules + Cache-Control override; make e2e 324 checks on real Supabase+Redis)
- [x] 1.18 Basic logging (2026-11-14; Redis stream -> logworker -> Postgres requests table, non-blocking, at-least-once idempotent, RLS; found+fixed PostgREST bulk-key bug; make e2e 339 checks)
- [x] 1.19 Dashboard shell (2026-11-14; Next.js 15 + HeroUI v3 + Supabase Auth, org/project switchers, members+invites+roles, last-owner guard, role-gated nav; migration 7; 6 real-Chrome tests + 4 unit + members RLS test pass; OAuth/email-confirm untested)
- [x] 1.20 Dashboard: keys + BYOK pages (2026-11-14; keys CRUD+rotate+revoke+copy-once, provider keys/BYOK + mode, Models page; create key in UI -> call gateway OK; 9 Playwright + 4 unit tests; MILESTONE: sellable gateway for design partners)
- [ ] 1.21 Adapter: AWS Bedrock (DEFERRED: do after Phase 2, decided 2026-11-14)
- [ ] 1.22 Adapter: Google Vertex AI (DEFERRED: do after Phase 2, decided 2026-11-14)

## Phase 2: Analytics, monitoring, billing
- [x] 2.1 ClickHouse pipeline (2026-11-14; ClickHouse 26.10 local binary, ReplacingMergeTree + insert dedup, HTTP writer, per-sink Redis groups, backfill; 10k-event sums test + e2e; make e2e 351 checks)
- [x] 2.2 Rollups + tags + tag budgets (2026-11-14; hourly ClickHouse rollups by key/model and by tag, tag_budgets table+RLS, gateway enforcement with 402, rollback across key+tag counters; found+fixed rollup double counting on retries/backfill; make e2e 369 checks). No dashboard UI for tag budgets yet.
- [x] 2.3 Logs page (2026-11-14; ClickHouse-backed page with filters, keyset pagination, detail drawer, CSV export, org-scoped queries; per-org store_bodies privacy switch + Settings page; retention job; make e2e 381 checks + 8 Playwright logs tests)
- [x] 2.4 Usage dashboard (2026-11-14; /usage from hourly rollups: spend+projection, requests/errors, tokens, latency p50/p95, TTFT, failover rate, by model/provider/key/customer, charts, live refresh, customer-budget management UI; 7 Playwright tests compare every number to raw ClickHouse ground truth)
- [x] 2.5 Alerts engine (2026-11-14; rules/channels/alerts/deliveries tables + default rules, worker evaluating budget events + spend anomaly + error rate + latency, webhook/Slack/email with SSRF guard + signing + retries, /alerts page + nav badge; spend spike fires exactly one alert and resolves; make e2e 407 checks)
- [x] 2.6 Tracing + OpenTelemetry (2026-11-15; trace per request with spans for auth/limits/model/routing/cache/budget/each provider attempt/stream + guardrail stubs, W3C traceparent + X-Gateway-Trace-Id/Session-Id, spans in ClickHouse + Logs drawer waterfall, OTLP/HTTP exporter; trace verified in a REAL Jaeger via `make test-jaeger`; make e2e 433 checks)
- [x] 2.7 Status page (2026-11-15; public /status page + gateway /status.json from attempt outcomes + circuit breakers, fast outage window, provider_outage alert rule; failing a fake provider turns it red in ~10 s; make e2e 449 checks)
- [x] 2.8 Billing: prepaid credits + markup, dummy payments (2026-11-15)
- [ ] 2.9 Razorpay

## Phase 3: Intelligence (plan: docs/plans/2026-11-16-phase3-intelligence.md)
- [x] 3.1a Log columns + system keys (2026-11-16; migration 16 `system_key_ensure` + `api_keys.system_purpose`, package `internal/systemkey`, 10 new ClickHouse columns, prompt/system hashes; SQL test system_keys_3_1.sql, tests/e2e/intel_foundations_e2e.py)
- [x] 3.1b Embedder + better mock embeddings (2026-11-16; `internal/embed` (platform creds, Redis cache, 300 ms budget, never an error), `internal/mockembed` hashed bag of words used by mockllm; unit tests + e2e similarity check)
- [x] 3.2a /v1/feedback API (2026-11-16; migration 17 `feedback` + `feedback_upsert`, `internal/feedback` ownership lookup Redis 1 h -> ClickHouse, POST/GET /v1/feedback; SQL test feedback_3_2.sql, tests/e2e/feedback_e2e.py; make e2e 517 checks)
- [x] 3.2b Feedback in the dashboard (2026-11-16; migration 18, gateway POST /admin/v1/feedback, Logs drawer thumbs + note, Usage 'Feedback by model', Help snippet; SQL feedback_3_2b.sql, Go tests, Playwright e2e/feedback.spec.ts)
- [x] 3.3a Model selection tables (agents, rules, defaults) (2026-11-16; migrations 19-20, keystore loads `KeyInfo.Selection`; SQL model_selection_3_3.sql (30 checks), keystore unit tests; RLS generic suite 26 tables)
- [x] 3.3b Selection resolver (pure Go) (2026-11-16; `internal/selection.Resolve`, 7 table tests incl. the spec's 6 worked examples, ~1.8 µs per decision with 50 rules)
- [x] 3.3c Wire selection into the gateway (2026-11-16; resolver in lookupModelInner, x-selection-mode/-reason + x-agent headers, agent fallback models in failover, log columns agent/selection_mode/selection_reason/rule_id; tests/e2e/selection_e2e.py; make e2e 531 checks)
- [x] 3.3d Agents & Rules UI + "Why this model?" (2026-11-16; Intelligence menu with Agents + Model rules, Settings default models, gateway POST /admin/v1/explain-model, migration 21; Go tests, Playwright e2e/selection.spec.ts; Playwright 68 tests)
- [x] 3.4a Semantic cache storage (pgvector) (2026-11-16; migration 22, SQL semantic_cache_3_4.sql (25 checks), RLS generic suite 27 tables)
- [x] 3.4b Semantic cache lookup/store in the gateway (2026-11-16; `server/semantic.go`, `internal/semcache`, migration 23; Go tests + tests/e2e/semantic_e2e.py; make e2e 540 checks)
- [x] 3.4c Cache settings + analytics (2026-11-16; Settings > Caching, Usage > Caching, rollups count semantic hits + saved tokens, pg_cron purge (migration 24); Playwright e2e/caching.spec.ts; Playwright 71 tests, make e2e 540 checks)
- [ ] 3.5a Savings insights engine + page
- [ ] 3.5b Provider prompt caching assist
- [ ] 3.6 Compare models side by side
- [ ] 3.7a Prompt management tables
- [ ] 3.7b Prompt rendering in the gateway
- [ ] 3.7c Prompt editor UI
- [ ] 3.8a Datasets tables + sampling from logs
- [ ] 3.8b Datasets UI + JSONL upload
- [ ] 3.9a Eval tables + cost estimate
- [ ] 3.9b Eval worker
- [ ] 3.9c Judge
- [ ] 3.9d Eval UI + report
- [ ] 3.10a Live quality monitor worker
- [ ] 3.10b Quality chart + quality_drop alert
- [ ] 3.11a Use-case classifier
- [ ] 3.11b Label traffic with use cases
- [ ] 3.12a Model task scores
- [ ] 3.12b Recommendations (advisor) page
- [ ] 3.13a Auto router scoring engine
- [ ] 3.13b Wire model: auto + sticky sessions
- [ ] 3.13c Auto router UI
- [ ] 3.14a Cascade
- [ ] 3.14b Exploration, suggestions, canary

## Phase 4: Security (guardrails last; order: 4.7, 4.5, 4.1-4.4, 4.6)
- [ ] 4.1 Guardrail service skeleton
- [ ] 4.2 PII + secrets
- [ ] 4.3 Injection + moderation
- [ ] 4.4 Topic rules + output checks
- [ ] 4.5 Security policies + routing policy
- [ ] 4.6 Security dashboard + review queue
- [ ] 4.7 Platform security (audit UI, IP allowlist, SSO, 2FA)

## Phase 5: Own-model pipeline (5.7/5.8 moved to 3.13/3.14)
- [ ] 5.1 Opt-in collection
- [ ] 5.2 Clean (needs 4.2)
- [ ] 5.3 Curate + dataset editor
- [ ] 5.4 Managed fine-tuning
- [ ] 5.5 Eval gate + deploy
- [ ] 5.6 Retrain + rollback

## Phase 6: Backlog
(decide after launch)

## Notes log
(date, module, what was done, anything the next session must know)

**2026-11-14, end of session 1: Phase 0, all of Phase 1 (except deferred 1.21/1.22) and modules 2.1-2.5 are DONE.**
- GIT: the repo exists (`git init` done) but has NO COMMITS. First thing next session: review `git status`, then `git add -A && git commit` (`.env`, node_modules, .venv, .next and the 890 MB ClickHouse binary/data are git-ignored; checked with a dry run). Then commit after every module.
- RUN IT: `make dev-up` starts Redis, mock LLM :9001, gateway :8086, log worker (Postgres), ClickHouse :8123 + its log worker, alert worker, dashboard http://localhost:3000. `make dev-down` stops all. Demo login dash-owner@gateway.local / E2e-Passw0rd-fixed-9x (test users; delete before any real launch).
- CHECKS THAT MUST STAY GREEN: `make test` (Go) and `go test -race ./...` in gateway/, `make test-rls` (+ `make test-rls-selftest`), `make test-ch` (needs `make ch-up`), `make e2e` (407 checks; needs the dev stack STOPPED because it uses ports 8086/9001), `make dashboard-test` (tsc + 21 unit tests), Playwright `cd dashboard && npx playwright test` (28 tests, needs `make dev-up` running and .env exported as NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY).
- DO NOT run `next build` while `make dev-up` is running (it corrupts the dev server's .next).
- DB: 10 migrations (supabase/migrations, applied with scripts/migrate.sh), 16 tables covered by the cross-tenant RLS suite.
- SECURITY TO-DO FOR THE USER: the Supabase secret key and DB password were pasted into chat early on: ROTATE them in Supabase and update .env. Webhook/Slack/SMTP secrets are never in git.
- BEFORE REAL DESIGN PARTNERS: set real catalog prices (still placeholders), real provider keys, SMTP (invites + email alerts) and Google/GitHub OAuth in Supabase (see dashboard/README.md), run Redis with AOF, use a read-only ClickHouse user for the dashboard and insert-only for workers, schedule `make ch-retention` daily, deploy gateway + logworker + alertworker + dashboard (Node 22), drop the temporary Postgres `requests` table and Postgres log worker path, rotate secrets.
- KNOWN GAPS (all recorded in docs/decisions.md): invite emails not sent; streamed response bodies not stored; no purge-cache endpoint; no "send test alert" button; org/project rename/delete and ownership transfer UI; mobile/dark-mode polish; billing/markup (budgets and usage use provider LIST cost); rollups must be rebuilt (`make ch-rollups-rebuild`) after any backfill (`make ch-backfill` does both).
- ENGINEERING LESSONS (cost real debugging time, keep in mind): HeroUI v3 is client-only (never import it in a Server Component) and Switch.Control must be INSIDE Switch.Content; HeroUI Table rows need text filters in tests (accessible names unreliable); ClickHouse can answer HTTP 200 with an error body, and with prefer_column_name_to_alias=1 ORDER BY must use explicit aggregates; PostgREST bulk inserts need identical keys in every object; sum(Decimal(18,8)) widens to Decimal(38,8); Go struct tags written from Python heredocs must not be escaped.
- NEXT (updated 2026-11-15): module 2.8 Stripe billing (needs pricing decision; done: 2.6 tracing, 2.7 status page; Jaeger v2.23 binary in infra/jaeger, git-ignored, approved by the user), then 2.8 Stripe billing (needs the user's PRICING decision first), 2.9 Razorpay, then Phase 3 security, Phase 4 intelligence, Phase 5 own-model pipeline; 1.21 Bedrock / 1.22 Vertex adapters are deferred until after Phase 2 (user decision).

**2026-11-15, module 2.8 (billing) DONE.** Prepaid credits + markup with a DUMMY payment provider (the user has no payment API yet).
- RUN: `make dev-up` now also starts `billingworker`; the dashboard has Billing (balance, top-up, payments, ledger), a test checkout page and, for platform admins, /admin/billing. Make yourself a platform admin: `scripts/make-platform-admin.sh you@example.com`.
- ENV (see .env.example): BILLING_DUMMY_SECRET (must be the SAME for gateway and dashboard server; dev default `dev-dummy-secret`), DASHBOARD_URL (gateway; links in 402 messages and checkout URLs), CREDIT_FAIL_CLOSED=1 (refuse when the credit store is down; default allows), BILLING_FLUSH_SECONDS (worker, default 5).
- NEW CHECKS: `go test` internal/billing (pricing, Redis credit gate, webhook/flush idempotency), 12 credit tests in internal/server, supabase/tests/billing_2_8.sql (RLS suite now 23 tables), tests/e2e/billing_e2e.py (in `make e2e`), dashboard/e2e/billing.spec.ts (5 Playwright tests; `make dashboard-e2e` passes BILLING_DUMMY_SECRET).
- EXISTING ORGS ARE GRANDFATHERED (credit not enforced, no free credit); new orgs follow the platform setting `enforce_for_new_orgs` (default off, so nothing changes until an operator turns it on). An operator can enforce per org on /admin/billing.
- NEXT: 2.9 Razorpay (= a second `billing.Provider`), then Phase 3 security. For real Stripe/Razorpay: implement Provider, register it in gateway/main.go, delete the dev checkout page's simulate buttons (`simulatePayment` in dashboard actions), configure the processor's webhook to POST /billing/webhooks/<provider>.

**2026-11-15, frontend simplification (between 2.8 and Phase 3) DONE**, decided with the user (they found the dashboard complicated; roles are "both, separated"; approach "guided setup first").
- MENU: Home, then groups Build (Projects, API keys, Playground, Provider keys, Models), Monitor (Usage, Logs, Alerts), Account (Billing, Members, Settings); groups with nothing visible for the role disappear. "Overview" is now "Home". Help link in the top bar.
- HOME: role-aware setup checklist (create project, create API key, send first request, see it in Logs, add credit) that ticks itself; the next step is highlighted. Analysts see none.
- PLAIN WORDS: `lib/help.ts` (PAGE_HELP + GLOSSARY, one place), a dismissible one-line "what is this page" note under the top bar (`PageHelp`, dismissal stored in localStorage only), `/help` page (pages your role can open + glossary), `<Term k="...">` tooltips (hover or keyboard focus) on BYOK, Failover, p95, TTFT. More `<Term>` spots can be added anywhere by wrapping words.
- PLAYGROUND (/playground, owners/admins/developers): model, optional instructions, message, max length; shows answer, model, provider, time, tokens, "from cache". Non-streaming for now. Backend: migration 13 (`can_use_playground`, `playground_ensure_key`), gateway `POST /admin/v1/playground-key` (checks the user's role with THEIR JWT, then returns a key DERIVED as HMAC(service key, project id), never stored, only its hash is, in an api_keys row named "Playground"); the dashboard SERVER uses it for a normal /v1/chat/completions call, so playground traffic is logged, limited, cached and billed like any other and the key never reaches the browser. A user may revoke the Playground key; the next playground use re-activates it.
- NEW BACKEND PIECE: the gateway now records api_keys.last_used_at (async, at most once per key per 5 minutes via a Redis SET NX; it was never written before, so "last used" in the keys page was always empty).
- TESTS: vitest 26, Playwright home (2), playground (3), help (2), plus billing/dashboard/keys/usage re-run green; Go suite green incl. playground key test.
- LESSONS: a Tooltip trigger renders a <div>; inside a <p> that is invalid HTML and breaks hydration (render it as a span); Playwright locator.hover() does not open react-aria tooltips (use real mouse moves or focus); the Next dev server sometimes throws a one-off "client-side exception" right after a code change (a 404 chunk) so rerun a failing UI spec once before debugging, and after changing gateway code restart the stack (`make dev-down; make dev-up`).
- STILL TO DO for the frontend (ideas): streaming in the playground and a "copy as code" button, more `<Term>` tooltips on the Keys/Settings/Alerts pages, a simple "today" summary (spend, requests, errors, balance) on Home, a separate simpler view for owners/billing, mobile polish.

**2026-11-15, UI redesign sessions 1-3 DONE (HeroUI + custom theme; sessions 4 = Usage, Logs, Alerts, Status + final QA still to do).** Chosen with the user: keep HeroUI, friendly/colorful look, CORAL accent, light + dark, foundation first.
- Baseline git commit `ecfebde` was made before the redesign (the user approved; identity set per-commit, git config untouched). Later work is UNCOMMITTED.
- TOKENS: `dashboard/src/app/globals.css` (HeroUI variables overridden unlayered; coral `#f2603b` with INK text on buttons because white is only 3.2:1; `--accent-ink` for coral used as text; indigo ink, warm peach canvas, dark indigo canvas; radius 10/16/24; nav hues Build violet, Monitor blue, Account green). Fonts: Bricolage Grotesque (headings) + DM Sans (body) from pinned @fontsource-variable packages; icons lucide-react (pinned).
- THEME: inline boot script in `app/layout.tsx` (no flash, keeps /login and /status static; NEVER read cookies() in the root layout), `lib/theme.ts`, `components/theme-switch.tsx` (Match my device / Light / Dark, localStorage `gw-theme`).
- SHELL: `components/shell.tsx` sidebar from 1024px, HeroUI Drawer below; locators kept (Organization/Project selects, "+ New organization", nav "Main", top-bar Help, role chip, Account menu).
- SHARED: `page-header`, `empty-state`, `stat-card`, `(app)/loading.tsx` skeleton (client component!), `providers.tsx` (Toast). FEEDBACK RULE: success = toast, errors stay inline (`notice.tsx`); the one-time API key warning is a persistent Alert on purpose.
- PAGES DONE: login (coral split panel), Home (progress ring), Billing (balance hero), Checkout, Playground (copy), Projects, API keys, Provider keys, Models, Members, Settings, Help, Platform pricing (headers + empty states). Charts tooltips follow the theme.
- TESTS: new specs `shell.spec.ts` (4), `responsive.spec.ts` (every page fits 390 and 820 px in light+dark, no sideways scroll). Run the WHOLE Playwright suite against a PRODUCTION build (`next build` then `playwright test`, dev dashboard stopped): the dev server causes random one-off failures and the production build catches errors the dev server hides (e.g. HeroUI in a Server Component).
- LESSONS: `loading.tsx` makes pages stream, so notFound() returns HTTP 200 (content is still the not-found page); navigations queue behind a slow page, so tests must wait for the REAL page heading before clicking away; PageHelp changes instantly while the page streams. Logs takes ~4 s to load: look at that in session 4.
- NEXT: session 4 (Usage, Logs, Alerts, public Status page, final accessibility pass: contrast, focus order, keyboard).

**2026-11-15, shadcn/ui redesign sessions 1-2 DONE** (the user switched from HeroUI to shadcn, black and white, modeled on llmgateway.io; plan saved as `docs/plans/2026-11-15-shadcn-redesign-and-models.md`).
- Commits: `b782fce` = the finished HeroUI version (safety net, 57 Playwright tests green). Sessions 1-2 of shadcn are uncommitted.
- SESSION 1 (foundation + shell): shadcn new-york/zinc in `src/components/ui/` (CLI 4.23.0). The CLI added a stray npm package `cn` and imported it in 23 files: removed, imports point to `@/lib/utils`. Theme `globals.css` is black/white (status colors only) and drives BOTH libraries during the transition: `muted`/`accent` keep HeroUI meanings (grey text / primary black-white); shadcn components were edited to use `secondary` for subtle backgrounds. next-themes (`storageKey gw-theme`, attribute class + data-theme). Inter + Geist Mono. New shell: shadcn Sidebar (icons-collapsible; Sheet below 1024 px, see `hooks/use-mobile.ts` and `md:`->`lg:` in sidebar.tsx), breadcrumb header, Cmd/Ctrl+K command palette (pages + models), sonner toasts.
- SESSION 2 (Models): migration 14 (`models.vendor/description/released_at/status`; schema `catalog_api` with ONE security-definer function, anon may use only that schema; wrapper `public.model_catalog(p_org)`): customer prices = cost x (1 + markup), org markup only for members, never `provider_model_id`. SQL test `supabase/tests/model_catalog_s2.sql` (12 checks). Public pages `/models` and `/models/[...id]` (top-nav layout, `components/site-header.tsx`, `components/models/*`), live stats from ClickHouse (`lib/model-stats.ts`, cross-tenant aggregates, hidden below 50 requests), "Your usage" when signed in, code examples, Try in Playground (`/playground?model=`). Old in-app Models page removed. Spec `e2e/models.spec.ts` (4).
- LESSONS: HeroUI and shadcn share CSS color names with different meanings, so true side-by-side needs the mapping above; a Tailwind `@theme inline` entry must not reference itself (`--font-mono: var(--font-mono)` silently fell back to Courier); Radix Select is role `combobox`, menu radio items are `menuitemradio`.

**2026-11-15, shadcn redesign session 3 DONE.** Every page except Usage and Logs is now on shadcn: Home, Billing, Checkout, Playground, Projects, API keys, Provider keys, Members, Settings, Platform pricing, Sign-in, New organization, public Status (now with the public top nav, `app/status/layout.tsx`), and ALERTS (moved up from session 4: HeroUI popovers cannot be clicked inside a Radix dialog, which blocks pointer events outside itself).
- Shared helpers in `components/form.tsx`: TextInput / TextAreaInput (real <label for>), SimpleSelect (Radix Select with "" mapped to a sentinel), SwitchField, TableFrame (the ONE scroll container for wide tables, keyboard-focusable; the inner shadcn table-container no longer scrolls), Tone (status badge: green/amber/red text tokens `--success-text`, `--warning-text`, `--destructive-text` tuned for AA). `components/dialog.tsx` keeps its old props on top of shadcn Dialog.
- Multi-selects (allowed models on API keys, channels on alert rules) are Popover + Command lists (button + options), since shadcn has no multi-select.
- Test changes: table cells are role `cell` (not gridcell/rowheader); selects are `combobox`; switches are found by role `switch`; no required-field asterisk inside labels (it broke `getByLabel("Name", {exact})`).

**2026-11-16, shadcn redesign session 4 DONE: the redesign is complete.** Usage and Logs are on shadcn (charts in theme greys with red only for errors; request details in a side Sheet, full width on phones; filters fold away on phones). HeroUI is REMOVED (`@heroui/react`, `@heroui/styles` uninstalled; no imports left). `globals.css` is now a plain shadcn theme with canonical `muted`/`accent` meanings; inline links use the `.link` class (underlined); status colours via `--success`/`--warning`/`--destructive` and readable `--*-text` tokens. Empty wide tables keep their message pinned to the visible area on phones.
- Verified: production build, 26 vitest, full Playwright suite (57/57 after a locator update for the status page bars), axe accessibility scan clean on every page in light and dark (signed in and signed out), responsive spec (390/820 px) clean.
- The shadcn components in `src/components/ui` still use `secondary` where upstream uses `accent`/`muted` for hover/selected backgrounds (identical colours in this theme); fine to leave.

**2026-11-16, Azure as the main provider DONE** (plan: `docs/plans/2026-11-16-azure-models.md`). Migration 15 (model details, Azure first, 31 Azure models, price verification, admin price editor), catalog SQL test extended (13 new checks), `tests/e2e/azure_catalog_e2e.py` (added to `make e2e`), model pages show GA/Preview, version, token split, modalities, knowledge cutoff and "Price not verified" markers; Platform pricing has a Model prices editor. TODO for the user: when an Azure resource exists, put `AZURE_OPENAI_API_KEY` / `AZURE_OPENAI_BASE_URL` in `.env`, create deployments named exactly like the catalog's Azure model names, and enter real prices on Platform pricing > Model prices.

**2026-11-16, Phase 3 Intelligence planned (docs only).** Azure work committed (b589c37). The user swapped phases: 3 = Intelligence, 4 = Security (guardrails last: 4.7, 4.5, 4.1-4.4, 4.6), 5 = Own-model (5.7/5.8 moved to 3.13/3.14). The plan `docs/plans/2026-11-16-phase3-intelligence.md` has 34 small submodules (3.1a ... 3.14b), each with files to touch and an Accept check, sized for one Sonnet 5.5 session; use its session prompt. Key choices: embeddings through our own gateway (no Python ML service, all Go), pgvector semantic cache, system keys (playground/eval/monitor) so evals and monitors go through the normal billed path, high-volume rows in ClickHouse. Older plan files are marked FINISHED. NEXT: 3.1a.

**2026-11-16, module 3.1a DONE (log columns + system keys).**
- SYSTEM KEYS: `public.system_key_ensure(org, project, purpose, hash, prefix)` (service role only; purposes playground | eval | monitor; one key per project and purpose; re-activates a revoked key; moves the row to a new hash when the service key is rotated). `playground_ensure_key` still works (now a wrapper). `api_keys.system_purpose` marks them: members can read it, never write it. Go: `internal/systemkey` (`Secret`, `Ensure`, `Source`); the eval worker (3.9) and monitors (3.10) use `systemkey.Ensure` with the service key, then call /v1 like a customer (send `Cache-Control: no-store`).
- LOG COLUMNS (ClickHouse `requests` + `reqlog.Record`): `source` (app/playground/eval/monitor, from the key's system purpose, NOT from tags, so it cannot be faked), `system_hash`, `prompt_hash` (128-bit sha256 hex of canonical JSON, per API format), `max_tokens_requested`, plus empty-for-now `agent`, `selection_mode`, `rule_id` (3.3), `use_case` (3.11), `prompt_id`, `prompt_version` (3.7). Filled in `cacheLookup` (`server/promptinfo.go`), so cache hits have them too. Not sent to the temporary Postgres log. Apply with `make ch-up` (ALTERs are idempotent).

**2026-11-16, module 3.1b DONE (embedder + mock embeddings).**
- `gateway/internal/embed`: `Embedder.Embed(ctx, texts) (vecs, ok)` / `Embed1`. Calls the catalog model `text-embedding-3-small` (Azure first, then OpenAI) with PLATFORM credentials only, `dimensions: 512`, float encoding; vectors normalised; Redis cache `gw:emb:<model>:<dims>:<sha256/128>` 30 days (only misses go upstream, batches up to 64); whole call budget 300 ms; ANY failure returns ok=false (callers skip the feature, never fail a request). Platform cost goes to a daily Redis hash `gw:internal:embed:YYYY-MM-DD` (calls, tokens, cost_micros), NOT to the request log, so it never appears in a customer's usage. `Cosine`, `Normalize` helpers. Wired as `Deps.Embed` in main.go (not used by any request yet; 3.4 and 3.11 will).
- MOCK EMBEDDINGS: `gateway/internal/mockembed` (hashed bag of content words + order-free word pairs, stopwords dropped, unit length) now powers mockllm `/v1/embeddings`. Default size without `dimensions` is still 8. It only knows shared words, not synonyms: keep test sentences lexically related.
- E2E GREEN AGAIN (2026-11-16): `make e2e` = 502 checks, 0 failures. It had been stopping at openai_sdk.py since the Azure commit (b589c37). Fixed: Azure's empty prompt-filter stream chunk is now dropped by the gateway; the failover and status tests now kill AZURE (tried first) and expect OpenAI to take over; billing and cache tests wait for async state instead of fixed sleeps. Gotchas seen: a stray mock/worker from a manual run silently takes a port or a consumer group and makes later runs fail oddly (check `pgrep -fa "[m]ockllm|[g]ateway-bin|[b]illingworker"` first); hosted Supabase DNS sometimes fails mid-run (URLError: rerun).

**2026-11-16, module 3.2a DONE (/v1/feedback API).**
- API: `POST /v1/feedback` `{request_id, rating: "up"|"down"|1|-1 and/or score 0..1, comment? (<= 2,000 chars), labels? (JSON object <= 4 KB)}` -> the feedback object; `GET /v1/feedback/{request_id}` -> `{object:"list", data:[...]}` (all of the org's feedback for that request). Unknown fields are refused. Sending again from the same key updates the same row. Not rate limited and not written to the request log.
- OWNERSHIP: request ids come from the response header `x-request-id`. The gateway only accepts feedback for a SUCCESSFUL request of the caller's org: a Redis entry `gw:reqown:<id>` (1 h, written by a reqlog sink after each successful request) and then ClickHouse (`org_id` + `request_id`, typed params, read-only; bloom-filter index `idx_request_id`). Another org's id gets the same 404 as an unknown one. If neither can be checked: 503 (never a guess). Without CLICKHOUSE_URL, feedback works only for 1 h after a request. The gateway now gets CLICKHOUSE_URL in dev-up and e2e.
- DB: `public.feedback` (rating -1/1 or null, score 0..1 always set, source api|dashboard, key_id/user_id, creator = key:<id> | user:<id>, unique per request + creator). Members of every role READ their org's feedback; nobody writes it directly; `feedback_upsert` is service-role only and re-checks key/project belong to the org. The dashboard write path (user thumbs) comes in 3.2b.

**2026-11-16, module 3.2b DONE (feedback in the dashboard).**
- LOGS DRAWER: a Feedback section lists every rating on the request (Good/Bad or Score, who: "You", "A teammate" or "API key gw_live_xxxx", note). Owners, admins and developers get "Good answer" / "Bad answer" buttons plus an optional note; pressing your current choice again removes it. Failed requests (status >= 400) cannot be rated. Analysts only see (new capability `feedback.give` in lib/roles.ts).
- PATH: dashboard server action `giveFeedback` -> gateway `POST /admin/v1/feedback` with the user's session token -> `can_give_feedback` (as the user) -> ownership check in Redis/ClickHouse (same as 3.2a) -> `feedback_user_upsert` / `feedback_user_delete` (service role; re-checks membership + role). The user id is the `sub` of the token Supabase just accepted.
- USAGE: "Feedback by model" table (ratings, good/bad, thumbs-up rate among thumbs, average score) from `feedback_summary` (security invoker, RLS), same period and project/org scope as the page. `lib/feedback.ts` holds client-safe helpers (lib/usage.ts is server-only: a client component may only import TYPES from it, or the production build fails).
- DB (migration 18): `feedback.model` (filled from the request log by the gateway for API and dashboard feedback), `feedback_upsert` gained `p_model`, new `can_give_feedback`, `feedback_user_upsert`, `feedback_user_delete`, `feedback_summary`.
- HELP: "Send feedback from your app" snippet (Python) + glossary word "Feedback".

**2026-11-16, module 3.3a DONE (model selection tables).**
- TABLES (migration 19): `model_profiles` = agents (name slug unique per org, optional project_id = only that project's keys may use it, mode default|specific|auto, fixed_model, goal, limits JSON, up to 5 fallbacks, locked); `model_rules` (scope org|project|agent|key + scope_id, pattern with `*`, action model|default|auto, target, goal, priority (lower first), enabled, note); `orgs.default_model`; `projects.routing_settings` now validated (`default_model`, `unknown_to_default` only); `api_keys.profile_id` (the key's agent).
- PERMISSIONS: agents/rules: owners, admins, developers write; analysts read. Org default: owners/admins (orgs_update policy). Project defaults: owners/admins (projects_update policy). Key's agent: key managers. Same-org triggers stop pointing at another tenant's project/agent/key; a project-only agent cannot be attached to another project's key; org_id can never change (42501). All changes go to audit_log. Deleting an agent or project deletes its rules (migration 20).
- NOT INCLUDED on purpose: the spec's per-agent budget (nothing would enforce it yet; add it when it can be enforced).
- GATEWAY: the key lookup embeds the org's default model, the project's routing settings, the org's agents and rules; `buildSelection` keeps only what can apply to this key (agents of its project or org-wide; rules of the org, its project, the key itself or those agents; enabled only; sorted by priority then id) into `KeyInfo.Selection`. Cached with the key: dashboard changes reach the gateway within KEY_CACHE_TTL_SECONDS (60 s). Nothing APPLIES it yet: 3.3b writes the resolver, 3.3c wires it in.

**2026-11-16, module 3.3b DONE (selection resolver, pure Go, not wired in yet).**
- `gateway/internal/selection`: `Resolve(requested, xAgentHeader, key.Selection, Config{KeyID, ProjectID, PlatformDefault, AutoAvailable}, Env{Lookup, Allowed, Fits}) (Decision, *Error)`. Decision = requested, canonical model, mode (specific/default/auto), goal, agent, rule id, a short reason, the agent's usable fallbacks, and `Steps` (the full explanation for "Why this model?"). Error = HTTP status + code + message.
- Behaviour (see the package doc): agent from key > X-Agent > "@name" (unknown agent = 400 `agent_not_found`; "@other" while the key has an agent = 400 `agent_conflict`); rules key > agent > project > org, priority order inside a scope, first match only, case-insensitive `*` globs (match `/` too); a locked agent overrides code AND rules; "@name" uses the agent's own choice and skips rules; an unlocked agent only supplies the model for "default"; default chain agent > project > org > platform, skipping models that are unknown, not allowed or cannot serve the request; explicit models (code, rule or agent) that are not allowed = 403 naming the rule/agent, never swapped; unknown model = 404 unless the project's unknown_to_default; auto = 400 `auto_not_available` until 3.13 (AutoAvailable=false).
- For 3.3c: call it inside `lookupModelInner` (server/chat.go) with Env built from `d.Models.Resolve` + `modelAllowed` (and `checkFeatures` as Fits for the default chain); put `Decision.Fallbacks` after the model's own routes in failover.

**2026-11-16, module 3.3c DONE (model selection is live in the gateway).**
- Every chat/messages/responses/embeddings/count_tokens request goes through `selection.Resolve` inside `lookupModelInner` (server/chat.go). Env: catalog lookup, the key's allowlist, and "can serve this endpoint" (chat or embeddings) for the default chain. Errors keep their codes: 403 model_not_allowed (now naming the rule/agent), 404 model_not_found, and new 400s agent_not_found, agent_conflict, auto_not_available, no_default_model.
- NEW BEHAVIOUR for callers: `model: "default"` now works (agent > project > org > `PLATFORM_DEFAULT_MODEL`, default gpt-5-mini); `model: "@agent"` and `X-Agent:` headers select agents; a key attached to a locked agent ignores the code's model. Responses carry `x-selection-mode`, `x-selection-reason`, `x-agent` (also on selection errors).
- FALLBACK MODELS: an agent's fallbacks become extra failover attempts after the selected model's routes (`routeAttempt.model`); the response, log row and cost are the model that actually answered (`servedModel`); a fallback's answer is not stored in the selected model's cache. The existing limit of 3 attempts per request still applies, so a model with 3 routes leaves no room for fallbacks.
- LOGS: request rows get `agent`, `selection_mode`, `selection_reason` (new ClickHouse column) and `rule_id`. The planned `routing_decisions` table is moved to 3.13 (it only adds value once auto routing records candidates and scores).
- The resolution trace span (`model.resolve`) now has selection.mode/reason/agent attributes.

**2026-11-16, module 3.3d DONE (model selection in the dashboard).**
- MENU: new group **Intelligence** (between Build and Monitor): **Agents** (/agents) and **Model rules** (/rules). Everyone who sees Logs can view them; owners/admins/developers (`keys.manage`) edit. Analysts see no key names (RLS).
- AGENTS: table (name, uses, locked, backup models, where, API keys of the current project); create/edit dialog (name, description, "a specific model" or "the default model", lock switch, up to 5 backup models, "only for this project", which API keys of the current project use it); delete with confirmation. "Auto" is hidden until the auto router (3.13) exists.
- MODEL RULES: table (applies to, pattern, then, priority, uses in the last 30 days from ClickHouse `rule_id`, on/off switch); create/edit dialog (scope org/project/agent/key + which one, pattern with *, use a specific model / the default model, priority, note, on). Plus the **Why this model?** tester: model as the code sends it, optional API key, optional X-Agent -> the model, mode, reason and every step, or the exact error a request would get.
- SETTINGS: "Default models" card: org default (owners/admins), the current project's default and "send unknown model names to the default".
- GATEWAY: `POST /admin/v1/explain-model` (user JWT; `can_view_selection` from migration 21; loads the key's settings with `keystore.SupabaseSource.KeyByID` or the project's with `ProjectSelection`; runs `selectModel`, the same function live requests use). Nothing is called, logged or billed.
- Server actions live in `src/app/(app)/selection-actions.ts`. Shared multi-select: `components/multi-pick.tsx`.
- TESTS: Playwright `e2e/selection.spec.ts` (3): lock an agent in the UI -> a real request asking for gpt-5-mini is answered by the agent's model, and the tester shows the SAME reason as the response header; a project rule and the project default are explained. a11y + responsive specs now include /agents and /rules. `logs.spec.ts` Settings "Save" locator made exact (a second Save button exists now).
- FLAKES SEEN (not code): alerts.spec "1 alert is firing now" can fail if the dev alert worker resolves the seeded alert first (passed on rerun); the RLS catalog check can fail while Playwright's billing spec temporarily verifies gpt-6-sol's price (do not run both at once); hosted Supabase was slow (0.4-1.3 s) and reset connections, which broke BYOK e2e checks twice before a clean 531/531 run.

**2026-11-16, module 3.4a DONE (semantic cache storage).**
- pgvector 0.8.2 enabled (schema `extensions`). Table `public.semantic_cache`: namespace = (org, project, model, system_hash), prompt_hash (unique per namespace: same prompt refreshes its entry), embedding vector(512), response jsonb (<= 1 MB), provider, tokens, cost_usd (what the original call cost = what a hit saves), expires_at, hits, last_hit_at.
- Functions (service role only = the gateway): `semantic_lookup(org, project, model, system_hash, embedding_text '[..]', threshold 0.5..1)` returns the best entry of that ONE namespace at/above the threshold and counts the hit; `semantic_store(..., ttl 60 s..30 days)` inserts/refreshes, deletes the namespace's expired entries and trims it to 5,000 newest (`private.semantic_cache_cap()`); `semantic_cache_purge_expired()` for a daily job (NOT scheduled yet: wire it in 3.4b/3.4c). Members: no table access at all (answers are sensitive); `semantic_cache_stats(org)` gives entries, hits and saved USD per project/model.
- DESIGN CHANGE vs plan: no HNSW index. A lookup filters to one namespace with a btree index and computes EXACT cosine similarity: an approximate index searches all tenants first and can miss a tenant's own match. Measured ~21 ms of DB time for a full 5,000-entry namespace on the hosted dev project.
- Bug found by the test and fixed before commit: eviction ordered by created_at only, so same-instant entries were evicted arbitrarily; now `created_at desc, id desc`. (Migration 22 was dropped and re-applied on the dev DB since it was minutes old.)

**2026-11-16, module 3.4b DONE (semantic cache in the gateway).**
- FLOW: `cacheLookup` = exact cache, then (only on a miss) `semanticLookup` (server/semantic.go). Chat completions and the Messages API, non-streaming, text-only last user message. Same skip rules as the exact cache (tools, temperature != 0 unless the project allows it, stream) plus images/files. The last user message is embedded (`Deps.Embed`, now an interface); everything else (system prompt, earlier turns, all parameters except model/stream/user/metadata/store) goes into a context hash, so a follow-up like "yes" only matches the same conversation. Namespace = org, project, "<api>:<model>", context hash.
- HIT: stored answer (jsonb: same JSON, key order may differ), headers `x-gateway-cache: semantic`, `x-gateway-cache-similarity`, `x-gateway-cache-age`; no TPM/budget/credit used (before admit); log row cache='semantic', saved_cost_usd = the original call's cost. MISS: header `x-gateway-semantic` says why (miss, bypass:<reason>, skip:embedding|unavailable|no-cache). Stored after a successful answer, in the background, reusing the lookup's vector; agent-fallback answers are not stored.
- SETTINGS: `projects.cache_settings.semantic` = {enabled, threshold (0.5-1, default 0.95), ttl_seconds (default: exact TTL or 1 h, max 30 days)}; header `x-gateway-semantic-threshold` overrides per request; `Cache-Control: no-store` bypasses, `no-cache` skips the read but stores. Works with the exact cache on or off. No UI yet (3.4c).
- BUDGET: `SEMANTIC_CACHE_TIMEOUT_MS` (default 250) caps embedding + lookup; over budget = a normal miss. `make dev-up` uses 2000 and e2e 3000 because the hosted dev DB is far away. MEASURED against the hosted dev DB: a miss adds ~300-390 ms median, ~625-715 ms p95 (network distance). In production put the database close to the gateway; the 250 ms cap bounds the worst case.
- BUG FOUND by the full e2e and fixed (migration 23): the temporary Postgres `requests` table only allowed cache in (hit, miss, bypass), so the Postgres log worker dropped every semantic hit (and slowed down retrying them). requests_1_18.sql now checks every cache value.
- KNOWN GAPS for 3.4c: ClickHouse rollups count only exact hits in `cache_hits` (semantic savings ARE in saved_cost_usd); the daily `semantic_cache_purge_expired()` is not scheduled yet; Responses API and streaming are not semantically cached.

**2026-11-16, module 3.4c DONE (cache settings + analytics). The semantic cache feature (3.4) is complete.**
- SETTINGS > Caching (current project; owners/admins): exact cache on/off + keep-for minutes (1 min - 7 days), "also cache temperature > 0", semantic cache on/off + similarity (0.50-1.00, default 0.95) + keep-for minutes (1 min - 30 days). Saved to `projects.cache_settings` as {"exact":{enabled, ttl_seconds, cache_nonzero_temperature}, "semantic":{enabled, threshold, ttl_seconds}}; gateways pick it up with the key (within a minute). This is the FIRST cache settings UI (before, cache_settings could only be set in the database).
- USAGE > Caching: hit rate (exact + semantic over all requests), exact hits, semantic hits, saved USD and tokens not sent to a model, plus tables by day and by model (`cacheByDay`/`cacheByModel` in lib/usage.ts, client-safe math in lib/cache-math.ts). The "Saved by cache" KPI now counts both layers.
- CLICKHOUSE: `requests.saved_tokens` (set on exact and semantic hits = the original call's tokens); `requests_hourly` gained `semantic_hits` and `saved_tokens`. UPGRADE STEP for an existing install (done on this machine): `DROP VIEW gateway.requests_hourly_mv`, `make ch-up` (re-applies schema.sql), `make ch-rollups-rebuild`. Rows logged before 3.4c have saved_tokens = 0.
- PURGE: pg_cron job `semantic-cache-purge` runs `semantic_cache_purge_expired()` daily at 03:17 UTC (migration 24; checked in semantic_cache_3_4.sql).
- FLAKES while verifying (not this module; both passed alone/on rerun): alerts_e2e "error spike fires exactly one alert" once, billing_e2e "a request with no credit is refused" once (passed twice when run alone). When e2e.sh aborts on a failure it leaves its billingworker running: kill it before the next run.

**2026-11-16, END OF DAY HAND-OFF.** Done today (all committed, working tree clean): Azure committed (b589c37); phases reordered + Phase 3 plan (1fcbc90); e2e fixed after Azure-first (462de42); modules 3.1a, 3.1b, 3.2a, 3.2b, 3.3a, 3.3b, 3.3c, 3.3d, 3.4a, 3.4b, 3.4c (11 of 34 Phase 3 submodules). Last verified: make e2e 540/540, Playwright 71/71, Go -race, RLS (27 tables) all green.
- RESUME TOMORROW WITH: 3.5a Savings insights engine + page (section 3.5a of docs/plans/2026-11-16-phase3-intelligence.md). It can use the 3.1a log columns (`prompt_hash`, `system_hash`, `max_tokens_requested`, `source`), `saved_tokens` and the cache settings from 3.4c.
- DB migrations applied to the hosted dev project: up to 20261114000024. ClickHouse schema re-applied and rollups rebuilt on this machine.
- BEFORE TESTING: stop strays (`ps -eo pid,args | grep -E "/tmp/(gateway|mockllm|logworker|billingworker)-bin|/tmp/gw-dev/"`), never run `make test-rls` while Playwright runs, and expect occasional hosted-Supabase network errors (rerun).
