# Plan (2026-11-22): Azure AI Foundry only, LLM Gateway-style proxy

## Context
The user is changing direction:
- **Providers:** Azure AI Foundry only. Delete OpenAI direct, Anthropic, Google (Gemini via AI Studio, which is what the repo has, not Vertex), AWS Bedrock and DeepSeek direct. "Only Azure" covers DeepSeek too.
- **Catalog:** list every non-retired model sold directly by Azure. The Microsoft pages give about 125-130 IDs, not 150. Prices are not on those pages; they come from Azure's pricing pages or the public Retail Prices API.
- **Architecture:** work exactly like llmgateway.io. The gateway stays the proxy; there is no client-side SDK that calls Azure. Reasons:
  - our Azure key must never reach customer machines;
  - we can't bill from token counts that clients report.
- **Fail-safe:** come from Azure multi-resource and multi-region failover inside the gateway, plus a stateless gateway that can run as 2+ instances.

Decisions from the user (2026-11-22):
- **SDK:** thin wrapper only, like LLM Gateway: a Vercel AI SDK provider package, plus docs for the OpenAI SDK with `baseURL`. No device fingerprinting. Auth stays as today: API key, server-side only, with the existing IP allowlist, rotation and revoke.
- **Phase 3 features:** all kept. This is a default the user didn't answer directly ("Cut more" was left open), so confirm it in M0. Semantic cache, auto router and cascade stay **opt-in per project, off by default**. They are the only features that add latency in the request path. Everything else is async from the log stream and can't affect traffic (`internal/reqlog` never blocks).
- **Models page:** shows all non-retired Azure models. Ones the gateway can't call (image, audio, realtime, rerank, OCR, video) carry a "Not available yet" badge.
- **`/v1/messages`:** kept as an inbound Anthropic-format endpoint, translated to Azure chat. Only the Anthropic *provider adapter* goes.
- **Billing:** unchanged model (prepaid credits plus markup, BYOK fee, hybrid). This already matches LLM Gateway, which charges about 5% on credits and nothing on BYOK.
- **Phase 4 (guardrails):** use Azure's built-in content filters and Prompt Shields for moderation and injection. Our own layer covers only fast Go PII and secret masking, plus policies.
- **Phase 5 (own model):** use Azure OpenAI fine-tuning, not Together or Fireworks. It comes later, after the base is strong. It is entirely off the request path; a fine-tuned model is just another Azure route with fallback.
- **Repo split:** restructure sessions 4-6 wait until the cuts are done, so a smaller codebase gets split.

Rules for every module below (CLAUDE.md):
- One module per sitting.
- Run the Accept check, tick it in PROGRESS.md, and record decisions in `docs/decisions.md`.
- Commit only when the user says so.
- Never edit applied migrations; changes are new forward migrations.
- Delete only the tests of removed code; never weaken other tests.
- Run the full suites at the end: `go test -race ./...`, `make test-rls`, `make e2e`, dashboard and admin tsc/vitest, Playwright.

---

## M0 - Save the plan and the decisions
- Copy this plan to `docs/plans/2026-11-22-azure-only.md`.
- Add the decisions above to `docs/decisions.md`.
- Add the module checklist (Z, A, C, R, B, S, H, G, P) to PROGRESS.md and ROADMAP.md.
- Mark these old items "removed (Azure only)" without deleting their history lines: 1.8 provider part, 1.10, 1.21, 1.22.
- Accept: docs only; links resolve.

## Cuts (do in this order; each session ends with `go test -race ./...` green)

### Z0 - Switch traffic to Azure before deleting anything
Without this step, Z1-Z4 can't reach a green `make e2e`: about 13 e2e files and several Playwright specs target Claude, Gemini or DeepSeek models.
- Write a forward migration that sets `enabled = false` on every non-Azure row in `providers`. `catalog/source.go:79-100` already drops routes of disabled providers.
- Retarget these to Azure models, keeping every assertion the same; no test gets weaker:
  - every Python e2e file: `openai_sdk`, `endpoints_e2e`, `cache_e2e`, `limits_e2e`, `budget_e2e`, `tagbudget_e2e`, `auto_e2e`, `usecase_e2e`, `status_e2e`, `catalog_admin_e2e`, `cross_format`, `stream_cross` and the rest (grep for `claude-|gemini-|deepseek-|nova-`);
  - dashboard and admin Playwright specs and vitest fixtures;
  - `scripts/seed-demo.py`.
- Confirm and write down what `server/failover.go` does with a route whose provider isn't registered. It must skip the route, not crash; add a Go test.
- Accept: every suite is green with the non-Azure providers disabled. After this, each Z module is a pure code deletion.

### Z1 - Remove Bedrock
- Delete:
  - `gateway/internal/providers/bedrock/`
  - `gateway/internal/bedrock/`
  - `providers/contract/bedrock_fake.go`
  - the Bedrock parts of `cmd/mockllm` (`bedrock.go`; the `/model/`, `/foundation-models` and `/inference-profiles` routes in `main.go`)
  - the `bedrockprov` wiring in `gateway/main.go`
  - `Credential.Region` and its uses (`providers/env.go`, `byok.go`, `server/admin.go:19,183-187`)
- e2e: delete `tests/e2e/bedrock_e2e.py`, `bedrock_byok_e2e.py` and `bedrock_catalog_e2e.py`, and their gateways in `scripts/e2e.sh`.
- Accept: `go test -race ./...` green; `make e2e` green without the Bedrock suites.

### Z2 - Remove Google (Gemini)
- Delete:
  - `providers/google/`
  - `gateway/internal/gemini/`
  - the Gemini fakes in `providers/contract/fakes.go`
  - `mockllm/gemini.go` and the `/v1beta/models/` route
  - the wiring in `main.go`
- Then fix the Python e2e files that use gemini models.
- Accept: as Z1.

### Z3 - Remove the Anthropic provider adapter (keep `/v1/messages`)
- Delete:
  - `providers/anthropic/`
  - the Anthropic fakes
  - the mockllm `/v1/messages` and `count_tokens` provider routes
  - the prompt-cache assist (3.5 part) and its e2e `prompt_cache_e2e.py`
  - the `AnthropicNative` and `TokenCounter` interfaces if nothing else implements them
- Keep:
  - `gateway/internal/anthropic/` (the format package)
  - `server/messages.go`, which now always translates to chat completions
  - `server/count_tokens.go`, which now always estimates
  - the Anthropic stream fronts in `server/stream.go`
- `cross_format.py` and `stream_cross.py` keep testing the Anthropic SDK as the **caller** against an Azure model.
- The `anthropic` pin in `tests/e2e/requirements.txt` stays.
- Accept: Anthropic SDK e2e checks pass against Azure models through `/v1/messages`, streaming included.

### A1 - Several Azure resources as separate providers (our own fail-safe)
Today there is one `azure-openai` credential. For failover across regions and resources:
- Allow provider rows of kind `azure`, e.g. `azure-openai` (kept as primary), `azure-swedencentral`, `azure-eastus2`.
- In `main.go`, register `NewAzure` under every enabled azure-kind provider id.
- Env names follow the existing `providers/env.go` rule: `AZURE_SWEDENCENTRAL_API_KEY` and `_BASE_URL`.
- Migration: add the marker to `providers` (`20261114000041_catalog_admin.sql` defines the table). **Built as a new column `adapter` (see decisions.md 2026-11-24): `kind` already exists with another meaning.**
- Routes for the same model can then be priority 1 = resource A, priority 2 = resource B. Failover, the breaker and the 3-attempt limit in `server/failover.go` work unchanged.
- Allow Foundry endpoints `https://*.services.ai.azure.com` next to `*.openai.azure.com` and `*.cognitiveservices.azure.com`. The check is in three places: `server/admin.go:41,83-99`, and the SQL regex in a new migration (replacing the `000004:165` and `000038:42` versions).
- BYOK: `provider_credentials` is unique per (org, provider id), and `Resolver.Resolve` (`providers/credentials.go:47-100`) looks a credential up by the route's provider id. Change the lookup to go **by kind**: a customer stores one Azure credential, and it serves any azure-kind route.
- Platform credentials stay per provider id, one env pair per resource.
- Mock: run a second mock Azure on another port in `scripts/e2e.sh`.
- e2e: rewrite `failover_e2e.py` and the failover part of `azure_catalog_e2e.py` to fail over from Azure A to Azure B.
- Accept:
  - When resource A fails, the request is answered by B, and the `x-gateway-provider` header shows B.
  - The breaker opens on A.
  - A SQL test covers `kind` and the new URL rule.

### Z4 - Remove OpenAI direct and DeepSeek direct
- In `providers/openai/openai.go`, delete the `New()` and `NewDeepSeek()` constructors. Keep the package: it is the Azure wire format.
- Remove from mockllm the plain `/v1/*` OpenAI routes and the DeepSeek `/chat/completions` and `/models` routes. Keep `/openai/v1/*` and `/openai/deployments/*`.
- `modelsHandler` no longer needs provider sniffing.
- Catalog check (`internal/catalogcheck`, `server/catalogcheck.go`): with no listers left, either remove "Check models" or keep it behind an Azure deployments lister. **Recommend removing it now** and re-adding it in R1 with a real key.
- `internal/embed` keeps `text-embedding-3-small` on Azure.
- Accept: `go test -race ./...`; `make e2e`.

### Z5a - Database: catalog and routes (forward migration; ask the user before applying to hosted Supabase)
- **Disable, don't delete:**
  - set `enabled = false` on non-Azure routes;
  - set `enabled = false` on models left with no route (claude-*, gemini-*, deepseek-chat/reasoner, amazon-nova-*, mistral-large-2407) and their aliases.
- First list the rows that reference these models: agents, override rules, default models, datasets, trials, prompts, `model_task_scores`. Delete only rows with no FK users, and report the rest to the user.
- Rewrite `supabase/seed/catalog.sql` to Azure only. It deletes every route it doesn't list, which caused the 2026-11-20 incident, so check it carefully.
- Update the SQL tests: `catalog_admin_a.sql`, `catalog_1_5.sql`, `model_catalog_s2.sql`, `model_selection_3_3.sql`, `semantic_cache_3_4.sql`, `evals_3_9.sql`.
- New test `azure_only_z5a.sql`: no enabled non-Azure route remains. It ends with `raise notice '... TESTS PASSED'`.
- Accept: `make test-rls` green.

### Z5b - Database: credentials and region (forward migration; ask the user before applying)
- Revoke active `provider_credentials` for the removed providers; the purge trigger deletes their Vault secrets. Ask first: this can't be undone.
- Restrict providers to Azure: an FK from `provider_credentials.provider` to `providers` plus a trigger that requires `kind = 'azure'`. It can't be a CHECK, because a CHECK can't read another table.
- Drop the `region` column and its constraints.
- Recreate `create_provider_credential` / `get_provider_credentials` without `p_region`, following migration 38.
- Update the SQL tests `byok_1_14.sql`, `limits_1_15.sql`, `feedback_3_2b.sql` and `fixtures/03_provider_credentials.sql`; delete `bedrock_1_21c.sql`.
- New test `azure_only_z5b.sql`: a non-Azure credential is rejected, and RLS still holds.
- Accept: `make test-rls` green.

### Z6 - Dashboard and operator app: Azure only
- Credentials page (`dashboard/src/components/credentials-view.tsx`, `src/app/(app)/actions.ts:229-246`):
  - Azure only: endpoint plus key, with an optional label per resource.
  - No provider picker, no region field.
- Replace examples that name removed models or providers:
  - `docs/developers/*` and `guides/choosing-models.tsx`
  - `models-list.ts`, `copy-name.tsx`, `alerts-view.tsx`
- Admin app: providers, offers, models tabs and provider badges show azure-kind only. Remove the catalog-check card if it was removed in Z4.
- Update vitest and Playwright specs that used removed models.
- Accept:
  - `npx tsc --noEmit && npx vitest run` in both apps;
  - `make dashboard-e2e` and `make admin-e2e`;
  - axe in light and dark at 390 px on the credentials page.

### Z7 - Scripts, env, CI
- `scripts/dev-up.sh` and `scripts/e2e.sh`: Azure env only, with two mock Azure resources.
- `.env.example`: Azure only.
- Delete `ml/` (an unused FastAPI stub) and its CI job in `.github/workflows/ci.yml`.
- Drop the legacy Postgres `requests` logworker path only if the user agrees; ask in the session.
- Accept: `scripts/dev-up.sh` starts everything; `make e2e` green.

### Z8 - Docs and memory cleanup
- Rewrite these for Azure only, plus the LLM Gateway-style positioning:
  - `README.md`, `CLAUDE.md`
  - `docs/team-guide/DEVELOPMENT.md`, `SETUP.md`
  - `product_plan.md`, `ROADMAP.md`
  - the PROGRESS.md top state
- Old plans in `docs/plans/` stay as history, each with a "superseded by 2026-11-22-azure-only" line.
- Update the memory files in `/root/.claude/projects/-home-selva-AI-infra/memory/`:
  - `project-ai-gateway-state.md`
  - `reference-run-and-test.md`
  - `MEMORY.md`
- Accept: `grep -riE 'bedrock|gemini|anthropic adapter|deepseek direct|vertex'` over the docs only hits history and decisions lines.

## Catalog: all Azure direct models with correct details

### C1 - Model data import script
- Get the model tables from the docs source markdown on GitHub, not from the HTML page. The pages are `models-sold-directly-by-azure`, both pivots: Azure OpenAI and others.
- Write `scripts/catalog/foundry_models.py`. It outputs `supabase/seed/foundry_models.json` with these fields per model:
  - id, vendor, family, kind (chat / embeddings / image / stt / tts / realtime / rerank / ocr / video)
  - version, lifecycle (ga / preview), retirement date
  - context, max input, max output
  - input and output modalities
  - tools / reasoning / vision flags
  - training cutoff
- Skip retired models.
- Check the result by hand against the page for 10 models, and record which ones.
- Accept: the JSON validates against a small schema test; the count is reported honestly.

### C2 - Prices
- Check whether the public Azure Retail Prices API (`prices.azure.com/api/retail/prices`) has meters for Azure OpenAI and the Foundry partner models: per 1M input/output/cached tokens, plus per-image, per-second and per-character units.
- Write `scripts/catalog/foundry_prices.py` to merge prices into the JSON. Use the Global Standard, US region list price.
- Models with no price found keep the existing "Price not verified" flag (`verified_at = null`, migration 15). Operators can then enter the price in the admin pricing page.
- Accept: a report of priced versus unverified models, and a unit test for the meter-name matching.

### C3a - Schema and gateway kind check
- Migration:
  - `models.kind`
  - `models.retires_at`
  - `model_routes.price_unit` (token / image / second / 1k_chars / hour) and `unit_price`
  - `model_routes.deployed_at`, null = not deployed on our Azure resource yet
  - update `catalog_api.model_catalog` to return them
- Gateway:
  - a model whose `kind` doesn't match the endpoint returns a clear 400 `model_not_supported`, with a message such as "image models are not available yet";
  - `/v1/models` marks the kind.
- Tests: an SQL test, Go tests for the kind check, and a Python e2e that a non-callable model gets the 400.
- Accept: all suites green.

### C3b - Import the catalog
- Import the JSON as an Azure-only upsert into `models` and `model_routes`, with deployment name = model id, as the existing convention says. Reuse the `catalog_changes` audit pattern from migration 41.
- **Routes are imported disabled** with `deployed_at = null`. A route only works once our Azure resource has a deployment with that name and enough quota.
- An operator enables a route in the admin app after deploying it; R1 confirms the real ones.
- The models already routed today (gpt-5*, text-embedding-3-small, etc.) keep their current state.
- Add placeholder baseline `model_task_scores` for the imported chat models, so the opt-in auto router has candidates. Mark them as placeholders, as today.
- Accept: the models page data has every imported model; only deployed routes are callable; the SQL test passes.

### C4 - Models page UI
- Changes in `dashboard/src/app/models/`, `components/models/models-browser.tsx` and `offers-table.tsx`:
  - a Type filter;
  - a "Not available yet" badge for kinds we can't call, and "Not deployed yet" for routes with no deployment (text, not colour only);
  - unit prices for non-token models;
  - Preview and retirement badges;
  - "Price not verified" kept.
- The admin models tab shows `kind`.
- Accept: Playwright with axe in light and dark at 390 px; vitest for the filter logic.

## R1 - First real Azure key run (needs the user's Azure resource; ask first)
- The user provides an endpoint and key in `.env`; never print them.
- Deploy 3-5 models: gpt-5-mini, an embedding model, one partner model such as DeepSeek or Grok.
- Verify through the gateway:
  - chat, streaming, tools, responses, embeddings;
  - `/v1/messages` translation;
  - Foundry partner models over the `/openai/v1` path;
  - real content-filter fields.
- Re-add "Check models" as an Azure deployments lister if the API allows it.
- Accept: a written results table in PROGRESS.md; failures reported honestly.

## B1 - Billing defaults and the deleted-org fix
- Fix the open billing-worker item: usage of deleted orgs is retried forever.
- Set the default platform markup and BYOK fee in operator settings, LLM Gateway style, e.g. 5% and 0%. Ask the user for the numbers.
- Accept: a Go test for deleted-org usage; `billing_e2e.py` green.

## S1 - Thin SDK (LLM Gateway style)
- `packages/ai-sdk-provider`: a Vercel AI SDK provider that only sets our base URL and API key header. The user chooses the name.
- Docs pages for:
  - the OpenAI SDK (TS and Python) with `baseURL`;
  - the Anthropic SDK against `/v1/messages`;
  - "keep the key server-side".
- No device fingerprinting. Security stays with API keys: hash-only storage, rotation with overlap, revoke, IP allowlist, model allowlist, limits.
- Accept: a vitest unit test plus one Python/TS e2e calling the mock through the package.

## H1 - Gateway availability readiness (our side of "no downtime")
- Add `/readyz` (Redis and catalog loaded) next to the existing health check, with graceful drain on SIGTERM.
- Prove two gateway processes behind one port-forward serve traffic with no sticky state; sticky sessions already live in Redis.
- Document the degraded modes that already exist:
  - stale key cache during a Supabase outage;
  - rate limits fail open without Redis;
  - logging drops instead of blocking.
- Write the multi-region deployment note (for the later Docker/deploy work).
- Accept: e2e kills one of two gateways mid-traffic and requests still succeed via the other.

## Phase 4 (revised) - Security and guardrails
- **G0 Research:** what Azure gives, and its price and latency:
  - default deployment content filters;
  - configurable filter levels;
  - Prompt Shields (jailbreak and indirect injection);
  - protected material;
  - the Content Safety API.

  Record a decision.
- **G1 Azure filter results:**
  - keep `prompt_filter_results` and `content_filter_results` (today `openai/stream.go:99,120` drops them);
  - map `finish_reason: content_filter` and Azure 400 content-filter errors to a clear gateway error;
  - log a `filtered` column;
  - show it in the Logs drawer.
- **G2 Our PII and secret masking (Go, in path, under 5 ms):**
  - regex packs: cards with a Luhn check, Aadhaar, PAN, emails, phones, API keys;
  - per-project action: log / mask / block.

  This replaces the Presidio plan.
- **G3 Security policies:** the old 4.4 and 4.5 combined. Per-project policy, topic and keyword rules, output JSON schema check with one retry.
- **G4 Security dashboard and review queue:** the old 4.6.
- **G5 Platform security:** the old 4.7 (audit log UI, IP allowlist UI, 2FA, SSO).
- Order: G5, G0, G1, G2, G3, G4.

## Restructure (resume after the Z modules)
Sessions 4-6 of `docs/plans/restructure.md`. The repo split asks before installing git-filter-repo.

## Phase 5 (later) - Own model on Azure
- 5.1 and 5.3: unchanged.
- 5.2 uses G2 for PII masking.
- 5.4 becomes Azure OpenAI fine-tuning: the `training_jobs` table, file upload, then a job submit-and-poll loop.
- 5.5 deploys as an Azure deployment, i.e. a new route `org/<name>-v1` with fallback to the base model.
- 5.6: unchanged.
- None of it is in the request path except serving the deployed model.

## Order summary
M0 → Z0 → Z1 → Z2 → Z3 → A1 → Z4 → Z5a → Z5b → Z6 → Z7 → Z8 → C1 → C2 → C3a → C3b → C4 → R1 → B1 → S1 → H1 → Phase 4 (G5, G0-G4) → restructure 4-6 → Phase 5.

## Verification (end of each module, and fully after Z8 and C4)
- `cd gateway && go test -race ./...`
- `make test-rls`
- `make e2e` (dev stack stopped)
- `cd dashboard && npx tsc --noEmit && npx vitest run`
- `make admin-test`
- `make dashboard-e2e` and `make admin-e2e`
- `scripts/dev-up.sh`, then a manual check that the models page lists the Azure catalog and a chat call works through the mock.
- Everything stays mock-only until R1.
