# Development guide

Read `docs/team-guide/SETUP.md` first (installation). This guide explains how the project is organised and how we work, so a new teammate can continue building.

## 1. What this product is

A multi-tenant AI gateway: customers get one API key that reaches many models (the models on Azure AI Foundry; Azure is the only provider) through an OpenAI- and Anthropic-compatible endpoint (an Anthropic-format caller is translated, nothing is sent to Anthropic). Around it: budgets and limits, caching, logs and analytics, evals, an advisor and auto-router that picks cheaper models, billing with prepaid credit, and a dashboard. The full product spec is `product_plan.md`; the build plan is `ROADMAP.md`; the live checklist is `PROGRESS.md`; every decision with its reason is in `docs/decisions.md`.

## 2. Repository map

```
gateway/                 Go module (github.com/selva/ai-gateway/gateway)
  main.go                the gateway server
  cmd/                   workers + mock: logworker, collectorworker (training samples -> ClickHouse), securityworker (guardrail findings -> ClickHouse security_events, Phase 4), builderworker (training datasets), billingworker, alertworker, statusworker, evalworker,
                         monitorworker, scoreworker, suggestionworker, mockllm
  internal/server/       HTTP handlers: chat.go (model lookup, selection), failover.go, provider_pin.go, admin.go, ...
  internal/providers/    the Azure adapter (internal/providers/openai is the Azure wire format; one instance per Azure resource) + shared contract tests
  internal/catalog/      the model catalog snapshot (reloaded every 60 s from Supabase)
  internal/{selection,router,cascade,advisor,routing,...}  model selection, auto-router, cascade, suggestions
  internal/{keystore,budget,ratelimit,cache,semcache,billing,reqlog,...}  keys, limits, budgets, caches, billing, request log
dashboard/               customer Next.js 15 app (shadcn/ui with the emerald brand accent, packages/ui/src/emerald.css): src/app, src/components, src/lib, e2e/ (Playwright)
admin/                   operator Next.js app (separate, port 3100): catalog admin + platform pricing. Own README
supabase/migrations/     41 SQL migrations (applied with make db-migrate) ; supabase/tests/ = SQL tests (+ generic RLS suite)
tests/e2e/               Python scripts that drive the REAL stack with the official OpenAI/Anthropic SDKs against the mock Azure
infra/                   clickhouse schema (binary + data git-ignored), jaeger (binary git-ignored)
scripts/                 dev-up/down, migrate, test-rls, e2e, operator, seed-demo, ClickHouse helpers
docs/                    SETUP.md, this file, decisions.md, PROMPTS.md, plans/ (one plan per larger piece of work)
```

## 3. How a request flows

`client -> gateway (auth key -> limits -> model resolve/selection -> budget reserve -> cache -> provider adapter (failover, circuit breaker) -> response)`, then asynchronously: request log -> Redis stream -> logworker -> ClickHouse; billing worker -> credit ledger. Provider adapters translate between the canonical OpenAI chat format and each provider (Anthropic Messages, Gemini, Bedrock Converse + AWS event-stream, Azure). Customers may pin a provider with `provider/model` or the header `X-Gateway-Provider` (no failover outside it).

The catalog (`models`, `model_routes` = one provider offer per model with its own price and priority, `model_aliases`, `providers`) is edited only through the operator app, each change recorded in `catalog_changes` with undo; gateways pick changes up within about a minute.

## 4. Security model (do not weaken)

- Tenant isolation is Postgres **RLS** on every table, proven by `make test-rls` (generic suite over all tables + a selftest that must catch deliberate breaks). New tables must be added to the suite's fixtures.
- Operator functions are `private` definer functions plus public invoker wrappers that check `is_platform_admin()` and raise 42501 for others. The apps use only the **publishable key as the signed-in user**; the service key is for scripts and tests only.
- Provider keys of customers (BYOK) live in Supabase Vault; the dashboard never sees the secret.
- Never commit `.env`. Rotate any key that was ever pasted into a chat or ticket.

## 5. How we work (the workflow that built this)

1. **One module per session.** Read `PROGRESS.md` and the module's section in `ROADMAP.md` (or the plan under `docs/plans/`), do only that module, run its **Accept** check, tick the box in `PROGRESS.md`, add a short note, record decisions in `docs/decisions.md`, then commit.
2. **Plan before big work**: write a plan in `docs/plans/<date>-<topic>.md`, agree it, then build in small sessions.
3. **A change is done only when tests pass**: Go `-race`, SQL tests, Python e2e on the real stack, vitest, Playwright (including axe accessibility in light and dark and a 390 px phone width for every new page). Say honestly what is untested.
4. **Commit after the suites pass**, one commit per session, with a message that says what and how it was verified. Commit identity if git has none: `git -c user.name=<you> -c user.email=<you> commit ...`.
5. **Mock first**: everything is verified against the mock LLM; real keys have never been used. The first real-key run (R1) must start by checking the Azure deployments against the catalog (Check models was removed in Z4 and returns in R1 with an Azure deployments lister).

## 6. Conventions

- **UI**: shadcn/ui components from `src/components/ui`, light and dark; the customer app has an emerald brand accent (`packages/ui/src/emerald.css`, dashboard only), the operator app stays black and white; status colours (red/green/amber) mean state only and are never the brand colour. Plain words for customers, glossary tooltips, no jargon. Errors inside dialogs (Radix modals hide the page), switches with an aria-label and a visible On/Off, never colour alone, tables in `TableFrame`.
- **Server actions** (`"use server"` files may only export async functions): validate, `createClient()` (acts as the user), call an rpc, map errors with `fail()`, `revalidatePath`. Pure logic goes in `src/lib/*.ts` with a vitest file next to it.
- **Go**: small packages, pure functions where possible, table tests, `go test -race`. Do not run `go fmt ./...` over the whole repo; format only what you changed.
- **SQL**: a new migration file `supabase/migrations/<timestamp>_<name>.sql` (never edit an applied one), a SQL test in `supabase/tests/` that ends with `raise notice '... TESTS PASSED'`, RLS on every table, row guards that raise 42501 when an org/project is changed.
- **E2E hygiene**: tests that touch shared data (catalog, history) delete their own rows. `make e2e` needs the dev stack stopped; never edit `scripts/e2e.sh` while it runs.

## 7. Gotchas that cost time

- `next build` needs `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` exported; never build in `dashboard/` or `admin/` while the dev server of the same app runs.
- After changing gateway or worker Go code, restart the dev stack (`scripts/dev-down.sh && scripts/dev-up.sh`), or old workers silently drop new fields.
- `pkill -f <pattern>` inside a command whose own text contains the pattern kills your shell (exit 144). Kill by exact name (`pkill -x`) or pid.
- Playwright specs with a setup test are serial: run the whole file, not `-g`. Check saves by polling the database, not by a success flash. Use `exact: true` for names like `gpt-5` vs `gpt-5-mini`.
- PostgREST bulk inserts need identical keys in every object. ClickHouse can return HTTP 200 with an error body.
- `make e2e` is environmentally flaky in two known ways: the hosted Supabase DNS fails now and then (rerun), and a stray `/tmp/billingworker-bin` from an aborted run breaks the next run (kill by pid). Known product bug to fix later: the billing worker keeps retrying usage of deleted organizations (stale Redis `gw:credit:<org>` hashes).
- Browsers share cookies between ports of one host: that is why the operator app uses the cookie name `sb-admin`.

## 8. Where things stand (checklist summary; details in PROGRESS.md)

Done: Phase 0-1 (tenancy, gateway, Azure only after the 2026-11-22 pivot (the former OpenAI, Anthropic, Google, DeepSeek and Bedrock adapters were removed in Z1-Z4), failover between Azure resources, BYOK, limits, budgets, caches, logs, dashboard), Phase 2 (ClickHouse, usage, alerts, tracing, status page, prepaid billing with a dummy payment provider), Phase 3 Intelligence (feedback, agents and model rules, semantic cache, savings, prompts, datasets, evals, quality monitors, use-case classifier, task scores, advisor, auto-router, cascade, exploration/suggestions/canary), public docs and demo seed, the catalog admin with provider offers and provider pinning, and the separate operator app (sessions E1 and E2: the operator tools live only in `admin/`).

Phase 5 (customers' own models; plan `docs/plans/2026-11-26-phase5-own-model.md`), done through F18, F20, F17 and F6 (only F19, the first real GPU run, is open) (see PROGRESS.md for what is committed; F15 is the Rollout card on a live own model's request page: 5% / 25% / 100% through the existing split rule and canary trial, roll back, the operator can stop it, retiring a model removes its rule by a trigger, no gateway change; F18 added the public docs pages (training-data, own-models and the Own models reference) and the operator runbook `docs/team-guide/OWN_MODELS_RUNBOOK.md`; F16 adds new versions: a new request with the same name and version+1, the model is <name>-vN, its check also runs the live previous version, and its rollout rule goes ahead of the older version's rule): per-project opt-in collection with a consent log (F1), a basic masker `internal/mask` (F2), background collection (the gateway builds and masks samples off the request path, `collectorworker` stores them in ClickHouse `training_samples`, F3), the customer Training data page with delete and JSONL download (F4), the dataset builder `builderworker` with dedupe, balance, a held-out split and a health report (F5), the operator's Base models list (F7) and the own-model request wizard with its status machine (F8). Also done: F9 savings estimate, F10a operator queue and audited export, F10b quote/charge/refund. F11 is done: a self-hosted vLLM provider (adapter selfhost, id selfhost-<name>, platform keys SELFHOST_<NAME>_API_KEY/_BASE_URL) serves only customers' own models. F12 is done too: delivery makes the customer's private model (switched off until Go live) with the quoted prices as FINAL prices (no markup) and a fallback to the public model it replaces. F13 is done too: delivery starts a quality check on the held-out examples (paid by the customer, capped at $2) and a model goes live only when it passed or an operator released it with a reason; an unreleased model is reachable only by its org's eval key. F17 is done too: `training/` holds the operator's training kit (README there; `make training-test`). Next, then F17, F6, F14-F16, F18-F20. An accepted quote is charged from the org's credit at once and refunded in full if the request ends before the model is live (F10b). The collection design rules: never in the request path beyond a flag read and byte copies; only masked text leaves the gateway; the key cache stores KeyInfo as JSON, so every field the request path needs must be serialized.

Since then (2026-11-28): F22 and F23 (training datasets inside the own-model request; public dataset suggestions), the Intelligence ease-of-use plan I1-I4 (`docs/plans/2026-11-28-intelligence-easy.md`: code boxes, "what this page still needs" cards, the Start here page `/intelligence`, the `qantuslab` Python SDK in `sdk/python/`, not published), and a UI pilot on `/models` only (emerald accent; `packages/ui/src/pilot-emerald.css`, scoped to `:root:has([data-pilot="emerald"])`; rollout to the whole app and the docs is planned for the next session, see decisions.md "emerald pilot on /models"). The UI rule in section 4 ("black and white, status colours only") still applies everywhere except `/models` until that rollout.

Open, in the order we suggest:
1. First **real Azure key** (R1), then verify the catalog against the real deployments and the prices.
2. **Restructure for maintenance and deployment** (requested, not started; plan first): clearer separation of frontend, backend, database and infra, per-service build and deploy, shared UI between the two Next apps.
3. Product fixes: billing worker retrying deleted orgs; Azure deployments check; Phase 3 gaps (cascade on `/v1/messages`, quick judge).
4. Finish Phase 5 (see above), then Phase 4 Security (platform security 4.7, security policies 4.5, guardrails 4.1-4.4, review queue 4.6; its G2 masker replaces the Phase 5 basic masker), 2.9 Razorpay (on hold).

## 9. Starting a new AI-assisted session

Use the prompts in `docs/team-guide/PROMPTS.md`. The repo root `CLAUDE.md` is read automatically by Claude Code and carries the rules above in short form.
