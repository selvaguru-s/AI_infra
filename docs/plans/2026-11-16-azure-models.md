# Plan (2026-11-16): Azure as the main provider + Azure catalog models with official details

> Provider parts are superseded by 2026-11-22-azure-only (Azure AI Foundry is the only provider); kept as history.

> Status: FINISHED (2026-11-16), kept as history. Current plan: docs/plans/2026-11-16-phase3-intelligence.md.

## Context
The user wants Azure AI Foundry (https://ai.azure.com/catalog/models) to be the main source and route for models, with model pages showing Azure-style details. Today Azure OpenAI is only the *fallback* route for 4 GPT models, and the local dev stack does not even give the gateway Azure credentials. Decisions made with the user:
- **Route Azure first** for every catalog model Azure offers. GPT-5 family + Text Embedding 3 Small: Azure first, OpenAI fallback. Claude stays on Anthropic, Gemini on Google, and deepseek-chat/reasoner on DeepSeek, because Azure's versions differ or aren't offered.
- **Add Azure's chat models** from the user's pasted catalog list, GA and Preview. Gated research previews are left out. Video, image, audio, realtime and classification models are skipped: the gateway has no APIs for them yet.
- **Also add the earlier-ticked models** sold directly by Azure: GPT-4.1, GPT-4.1 mini, o3, o4-mini, DeepSeek-V3.2, Llama-3.3-70B, Llama-4-Maverick, Cohere Command A.
- **Model details:** lifecycle (GA/Preview), version, input/output types, the token split (context, input, max output), and training cutoff where Microsoft publishes it.
- **Prices:** OpenAI public list prices where known (marked as list prices). Everything else gets a placeholder clearly marked **"Price not verified"**, plus a **price editor for platform admins** so real Azure prices can be typed in from the portal.
- **No real Azure key yet:** everything is proven against the mock Azure server; real keys and deployments come later.

Facts gathered: Azure's pricing page hides prices. Azure's v1 API addresses a model by the **deployment name** in the `model` field. Our adapter (`gateway/internal/providers/openai/openai.go`, `NewAzure`) already does this; convention: name each deployment exactly like the model. Microsoft docs: GPT-5 / mini / nano are version 2025-08-07, 400K window (272K in / 128K out), with training cutoffs Sep 30 2024 / May 31 2024 / May 31 2024. GPT-4.1 is version 2025-04-14 (1,047,576 / 32,768). o3 and o4-mini are 2025-04-16 (200K / 100K).

## Step 0
Save this plan as `docs/plans/2026-11-16-azure-models.md`.

## 1. Database (migration 15, `supabase/migrations/20261114000015_azure_catalog.sql`)
- `models` gets new columns:
  - `lifecycle` ('ga'|'preview', default 'ga')
  - `version` text
  - `input_modalities` text[] and `output_modalities` text[]
  - `max_input_tokens` int
  - `training_cutoff` date
- Update the existing 11 models with these facts. Swap route priorities for the 4 OpenAI models: azure-openai = 1, openai = 2. Use the existing `unique (model_id, priority)` safely, e.g. move to a temporary priority first.
- Insert ~33 new global models. Lowercase `public_name` (the regex requires it), e.g. `kimi-k3.1-pro`. Each gets one `azure-openai` route whose `provider_model_id` is the exact Azure deployment name (`Kimi-K3.1-Pro`, `gpt-6.1-sol`, `FW-GLM-5.3`, …). Context, max output, modalities and lifecycle come from the user's pasted catalog; vendor is derived from the name (OpenAI, xAI, Moonshot, DeepSeek, Zhipu, Microsoft, Mistral, Meta, Cohere, …).
- Prices: known list prices get `verified_at = now()`. Placeholders keep `verified_at = null`, the existing column meaning "price/id not yet checked".
- `catalog_api.model_catalog`: drop and recreate it to also return the new model columns and `price_verified boolean`. It still never returns `provider_model_id` or raw cost.
- Platform-admin functions, following the existing `private.platform_*` + public invoker wrapper pattern in migration 12:
  - `platform_list_routes()`: model, provider, priority, prices, verified.
  - `platform_set_route_price(p_model, p_provider, p_input, p_output, p_cached)`: sets prices and `verified_at = now()`, records `price_updated_by`. Platform admins only.
- Tests: extend `supabase/tests/model_catalog_s2.sql`:
  - New fields are present.
  - The Azure route is first for gpt-5.
  - `price_verified` is false for a placeholder.
  - Only platform admins can call the price functions.
  - The generic RLS suite still passes.

## 2. Gateway and local stack
- `scripts/dev-up.sh`: add `AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001` to the gateway, so Azure-first routing works locally (the mock already serves `/openai/...` for any model name).
- No adapter change needed. The catalog loader (`gateway/internal/catalog/source.go`) reads routes by priority and picks up the swap on its next refresh.
- e2e (`tests/e2e/azure_e2e.py` or `providers_e2e.py`):
  - A request for `gpt-5-mini` is answered by `azure-openai` (header `x-gateway-provider`).
  - If Azure fails, it fails over to `openai`.
  - An Azure-only model (`gpt-6.1-sol`) works.
  - `/v1/models` lists the new models.

## 3. Dashboard
- `src/lib/catalog.ts`: map the new fields (lifecycle, version, modalities, maxInput, trainingCutoff, priceVerified per route).
- Model detail `src/app/models/[...id]/page.tsx`:
  - Badges: GA or Preview, and the version.
  - Stats: Context (with the "272K in · 128K out" split when known), Input types, Output types, Knowledge cutoff.
  - Providers table: an unverified price shows the number with a "not verified" marker and tooltip.
  - Provider names are shown as "Azure OpenAI" / "OpenAI".
- Models list `src/components/models/models-browser.tsx`: a Preview badge, a "not verified" marker on prices, and a Lifecycle filter (All / GA / Preview).
- Platform pricing `src/components/platform-billing-view.tsx` + `src/app/(app)/admin/billing/page.tsx`: a new **Model prices** section. Table with filters for unverified first; an edit dialog for input/output/cached price per 1M tokens, saved through `platform_set_route_price`. Success is a toast; errors stay inline. Built with `components/form.tsx` and the shadcn table/dialog.
- Playground model list automatically includes the new chat models (it reads `models` where chat is true).

## 4. Docs
`docs/decisions.md` (Azure first, deployment naming convention, unverified-price policy, unsupported model types), `PROGRESS.md`, and memory. `.env.example` notes for `AZURE_OPENAI_*`.

## Verification
- `make test-rls` (incl. extended catalog test), `cd gateway && go test ./...`.
- `make e2e` sections for Azure (mock): Azure first, failover to OpenAI, an Azure-only model works.
- Dashboard: `npx tsc --noEmit`, `npx vitest run`, production build, full Playwright suite. New Playwright checks:
  - The gpt-5 detail page shows "Azure OpenAI tried first", GA, version 2025-08-07, the 272K/128K split and the knowledge cutoff.
  - A preview model shows its Preview badge and a "Price not verified" marker.
  - A platform admin edits a price and the marker disappears.
  - The axe accessibility spec stays clean.
- Screenshots of the models list and a detail page, light and dark, for the user.
- Commit only when the user asks.
