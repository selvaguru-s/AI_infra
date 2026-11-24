# Plan: provider-offer model list + platform admin for the catalog

> Provider parts are superseded by 2026-11-22-azure-only (Azure AI Foundry is the only provider); kept as history.

## Context
The user wants the Models page to look like llmgateway.io/models: one row per **provider offer** (the same model, e.g. gpt-6.2-astra, listed once for Azure, once for OpenAI, once for Bedrock, each with its own price), and an **admin page** to configure all of it. Today the database can already hold this (a model has several `model_routes`, each a provider + provider model id + prices + region + priority) and `public.model_catalog` already returns one row per enabled route, but `loadCatalog` (dashboard/src/lib/catalog.ts:35-73) merges them into one row per model. The admin side is the gap: only route prices (`platform_set_route_price`, which updates every route of a provider at once) and quality scores are editable; adding a model, adding/editing/switching off a route, priority, region, aliases and model details have only ever been changed by migrations. There is no providers table (names are hard-coded in 5 places: lib/catalog.ts:84, platform-billing-view.tsx:16, credentials-view.tsx:17, catalog-check-card.tsx:10, actions.ts:230) and no logos.

Decisions made with the user (2026-11-19):
- Public list: rows per provider offer by default, with a toggle to the current one-row-per-model view; pages.
- Admin can configure: provider offers (routes), models, providers, aliases.
- Going live: save = live (gateways refresh the catalog every 60 s, `CATALOG_REFRESH_SECONDS`), every change recorded in a history with undo.
- Logos: simple black-and-white letter badges (no downloads).
- Customers MAY pick a provider: `model: "bedrock/gpt-6.2-astra"` (or header `X-Gateway-Provider: bedrock`); plain `gpt-6.2-astra` keeps the admin order.
- Removing = switching off only (never deleted; logs keep their names).
- 4 sessions, A to D, each committed after its tests.

## Session A: database (migration 41) + SQL tests
1. `public.providers` (id text PK matching `^[a-z0-9_-]+$`, display_name, website, badge text (1-3 letters), kind ('built-in'|'other'), enabled, sort, notes, updated_at/by). Seed the 6 we have (openai, azure-openai, anthropic, google, deepseek, bedrock). `model_routes.provider` gets a FK to it (all existing rows match). Readable by everyone (public page), writable only through admin functions. `enabled = false` hides the provider's offers and the gateway skips them. Adding a provider row does NOT make the gateway able to call it (an adapter is code); the admin page says so and `kind = 'built-in'` marks the ones the gateway can call.
2. `public.catalog_changes` history: id, at, by (user), table ('providers'|'models'|'model_routes'|'model_aliases'), row key, action ('insert'|'update'|'enable'|'disable'), `before` jsonb, `after` jsonb, note. Written by triggers on the four tables (also catches migrations), readable by platform admins only.
3. Platform-admin functions (private definer + public invoker wrapper + `is_platform_admin()` check raising 42501, same pattern as `platform_set_route_price`, migration 15:154-190), each validating like the table constraints and returning the saved row:
   - `platform_save_provider(...)`, `platform_save_model(...)` (create or update: public_name immutable after creation and must not contain '/'; display_name, vendor, description, family, lifecycle, status, capabilities, context_length, max_output_tokens, max_input_tokens, modalities, version, training_cutoff, enabled).
   - `platform_save_route(route_id or null, model, provider, provider_model_id, prices, region, trains_on_data, enabled)`: addresses ONE route by id (fixes today's "all routes of a provider" update). Price edits keep the existing verified rules (`verified_at` set only when the admin ticks "checked against the provider's price list").
   - `platform_reorder_routes(model, route_ids[])`: sets priority 1..n in one statement (the `unique(model_id, priority)` constraint is not deferrable, so it moves rows out of the way first, like migration 15:29-36).
   - `platform_save_alias(alias, model)` / `platform_set_alias_enabled` (aliases get an `enabled` column instead of being deleted).
   - `platform_list_catalog()` (everything, including switched-off rows and route ids), `platform_list_changes(limit, before)`, `platform_undo_change(change_id)` (re-applies `before`; refuses if the row changed again since, so an undo never overwrites a newer edit).
   - Existing `platform_set_route_price` stays for the current price editor until session B replaces it.
4. `model_catalog` (public) returns `route_id`, `provider_model_id`, provider display name and badge, and skips switched-off providers. The gateway's PostgREST select (gateway/internal/catalog/source.go:20-22) also filters routes whose provider is switched off.
5. Tests: `supabase/tests/catalog_admin_a.sql` (non-admin denied each function with 42501, validation errors 22023/23514, reorder keeps priorities unique, history rows for every change incl. before/after, undo works and refuses when stale, FK to providers, switched-off provider hidden from `model_catalog`), `make test-rls` (new tables in the generic cross-tenant suite), gateway catalog test for the provider filter.

## Session B: admin page, part 1 (providers + provider offers)
New platform-admin area `/admin/catalog` (gated like `/admin/billing`: `requireCap` + `is_platform_admin` -> notFound), linked from Platform pricing, with tabs: Providers, Offers, Models, Aliases, History.
- Providers tab: table (badge, name, id, built-in or not, offers count, on/off), add/edit dialog.
- Offers tab: one row per route like the public list (provider badge, model, provider model id, input/output/cache price, region, verified, on/off, "tried first / fallback #n"), search + filters (provider, model, on/off, unverified); add-offer dialog (pick model + provider, provider model id, prices, region); edit dialog; switch on/off; per model a "Provider order" dialog with up/down buttons (keyboard accessible, no drag-only control). The current "Model prices" table on Platform pricing is replaced by a link here.
- Server actions in `dashboard/src/app/(app)/actions.ts` following `saveRoutePrice` (L794-804): validate, `createClient()`, rpc, `fail()`, `revalidatePath('/admin/catalog')` + `'/models'`.
- One shared provider name/badge source: `lib/providers.ts` loads from the providers table (server) with the 6 hard-coded maps replaced by it.
- Tests: vitest for validation helpers; Playwright `admin-catalog.spec.ts` (non-admin gets 404; add an offer for an existing model, it appears on /models within the page and is served by the gateway after a refresh; reorder; switch off; axe light + dark; 390 px).

## Session C: admin page, part 2 (models, aliases, history + undo)
- Models tab: list with search/filters, create dialog (public name checked live for the allowed format and uniqueness), edit dialog (all model fields; capabilities as switches; modalities as checkboxes), switch a whole model on/off.
- Aliases tab: alias -> model, add, switch on/off.
- History tab: newest first, who/when/what, before -> after shown as changed fields only, Undo button (disabled with a reason when a newer change exists), paging.
- Tests: Playwright (create a model + an offer, call it through the gateway with the dev mock; edit, undo restores; stale undo refused), vitest for the before/after diff formatter.

## Session D: public Models page + choosing a provider in requests
- `/models`: default view "By provider offer" (one row per route: provider badge + name, model id with copy button, input, output, cache read, context, features icons-as-text-badges, region shown like "Amazon Bedrock (us)"), paged (50 per page) with page numbers, sorting by provider, model, prices, context; filters reuse the current ones plus Provider; stats row: models, providers, offers, vision, tools. Toggle "By model" keeps today's table. Signed-out works as today; prices keep the org markup and the "not verified" asterisk.
- Detail page: providers table keyed by route id (fixes the same-provider collision at [...id]/page.tsx:129-131), each row with "Use this provider" copy text `provider/model`.
- Gateway: `provider/model` resolution: if the full name is not a model or alias, and the part before the first '/' is a provider id, resolve the model and keep only that provider's routes (failover stays within that provider); same for header `X-Gateway-Provider`. Clear 400 errors ("model X is not offered by provider Y", "unknown provider"). Applies after agents/rules decide the model (a pinned provider never overrides a locked agent: documented). `/v1/models` unchanged (one entry per model). Tests: Go (resolution, conflicts, header vs prefix, failover limited to the pinned provider, error texts), e2e `provider_pin_e2e.py` (pin Bedrock for a Claude model through the mock), Playwright for the new list (paging, sort, filter, toggle, axe, phone width), docs (Developer docs "Model selection" + a guide line).

## Reused pieces
`is_platform_admin` (migration 12:162-169), admin page gate (app/(app)/admin/billing/page.tsx:8-11), action + `fail()` pattern (actions.ts:19, 794-804), `loadCatalog` and `ModelsBrowser` (lib/catalog.ts, components/models/models-browser.tsx), shadcn `Table`, `Dialog`, `Tone`, `TextInput`, `SimpleSelect`, `SwitchField` (components/form.tsx), `providerName` (to be fed by the providers table), catalog snapshot `Resolve` (gateway/internal/catalog/catalog.go:121).

## Risks and limits
- Save = live: a wrong price or a switched-off offer affects traffic within 60 s; history + undo is the safety net, and "switch off" never deletes.
- A provider added in the admin is a label until the gateway has an adapter for it; offers for such providers are stored but marked "not callable yet" and skipped by the gateway.
- Prices remain entered by hand (no provider publishes them through an API); the catalog check (Check models) stays read-only and can link to the Offers tab.
- Every session runs the full `make e2e`, `make test-rls`, vitest and its Playwright specs, and stops the dev stack first (shared ports); stray `/tmp/billingworker-bin` from aborted runs must be killed by pid.

## Verification per session
A: SQL tests + `make test-rls` + Go catalog tests + full `make e2e`. B/C: tsc, vitest, Playwright new specs + a11y/responsive scans of the new pages, full `make e2e`. D: Go `-race`, new e2e, Playwright models specs, docs spec, full `make e2e`; screenshot of /models next to the user's reference.
