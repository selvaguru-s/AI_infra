# Plan (2026-11-26): Phase 5, customers' own models (collect, curate, fine-tune by hand, host, serve)

## Context
The user is starting Phase 5 now and moving Phase 4 Security to later. The goal: a customer switches on data collection for a project, and the gateway copies requests and answers **in the background** (never slowing or blocking traffic). The data is cleaned and masked and becomes a training dataset. The customer picks an open-source base model (with a recommendation and a savings estimate) and sends an "own model" request. The **operator (the user) sees the request and dataset on the operator page, prices it, trains it by hand on own GPUs (LoRA), and hosts it on vLLM**. The customer then calls it like any model, from the Models page, Playground and API. It falls back to their old model on errors, with an eval gate, shadow test, canary rollout and rollback.

User decisions (2026-11-26):
- **Train and host:** own GPUs, LoRA adapters served by vLLM. Training is done **manually by the operator**; the platform handles the request queue, data export, quote, delivery and serving.
- **Billing:** the operator sets everything: a training price (quote) and the model's per-token prices. Flow: **quote, then the customer accepts, then credits are charged; refund if the operator cancels or training fails.**
- **Privacy:** **opt-in per project**, with a recorded data-use acceptance. A small built-in masker (emails, phones, cards, keys and secrets) always runs before anything is saved. Phase 4 later replaces it with the full masker.
- **Base model choice:** an operator-managed list plus a "Recommended for your data" pick and a cost/savings estimate.
- **Provider exception:** a new provider type `selfhost` (OpenAI-compatible URL + key, i.e. vLLM). It is **only for customers' own (org-private) models**; the public catalog stays Azure-only.
- **GPU host:** not decided. Everything is built against the mock; choose a host in F19 (ask first, keep it cheap).
- **Extras chosen:** savings estimate, better answers (teacher), shadow test + canary, training script kit.

What already exists and is reused (do not rebuild):
- **Off-path log pipeline:** `gateway/internal/reqlog/reqlog.go` `RedisSink.Emit` is a non-blocking send that drops when full. Workers read the Redis stream through consumer groups (`reqlog/worker.go`). Bodies go to ClickHouse `gateway.request_bodies` (`infra/clickhouse/schema.sql`) only when `orgs.store_bodies` is on (migration `20261114000009_log_privacy.sql`). Retention is per org (`reqlog/retention.go`).
- **Request metadata:** `gateway.requests` already has `use_case`, `prompt_hash`, `system_hash`, `model`, tokens, cost, `status` and `outcome`. Quality scores are in `gateway.quality_scores`, feedback in `internal/feedback` (migration `...017_feedback.sql`).
- **Datasets:** `datasets` and `dataset_items` (migration `...026_datasets.sql`) have versions, frozen sets, `source_request_id`, an editor, and `createDatasetFromLogs` / `createDatasetFromUpload` in `dashboard/src/app/(app)/datasets-actions.ts`.
- **Evals:** `evals`, `eval_claim` and `eval_report` (migrations 027-029), `gateway/cmd/evalworker`, `internal/judge`.
- **Canary and monitors:** `canary_trials` with split rules and two quality monitors, plus apply/discard (migrations 034-037), `quality_monitors` (030) and `model_suggestions` (035).
- **Private models:** `models.owner_org_id` (migration `...003_model_catalog.sql`, with per-org unique names and RLS). Agent fallbacks are in `internal/selection/selection.go` (`Fallbacks`, `usableFallbacks`) and `server/chat.go` (`servedModel`, `candidates()`).
- **Provider adapter:** `gateway/internal/providers/openai/openai.go` already supports Bearer auth (`authHeader ""`) and a custom `urlFor`. Azure providers are registered at runtime by `providers/azure_set.go` (`SyncAzure`) from `providers.adapter`.
- **Credits:** `credit_ledger` (migration `...012_billing.sql`, idempotent `idem`, kinds free_credit/topup/usage/refund/adjustment) and `platform_grant`.
- **Operator app:** `admin/` with `is_platform_admin()` checks raising 42501, and the `catalog_changes` audit. System calls go through `internal/systemkey`.

Rules for every module (CLAUDE.md): one module per sitting; read PROGRESS.md first; run the Accept check, tick the box, add a short note, and record decisions in `docs/decisions.md`; commit only when the user says so. RLS goes on every new table, which is added to the generic suite fixtures. Operator functions check `is_platform_admin()`. Each module needs a SQL test (ending `raise notice '... TESTS PASSED'`), `go test -race` on changed packages, vitest for pure logic, and Playwright with axe in light, dark and 390 px for new pages. The UI uses shadcn black-and-white, plain words, errors inside dialogs, and switches with an aria-label and visible On/Off. **Nothing new may run in the request path** except reading an in-memory flag and serving the own model.

---

## Modules (run in this order, one per sitting)

### F0 Save plan + decisions (docs only)
- Copy this plan to `docs/plans/2026-11-26-phase5-own-model.md`. Mark the old Phase 5 text in `ROADMAP.md` as superseded, and add the F-module checklist to `PROGRESS.md`. Note that Phase 4 is moved after Phase 5.
- In `docs/decisions.md`, record:
  - the selfhost provider exception;
  - manual operator training;
  - the quote/accept/charge/refund flow;
  - opt-in plus basic masking (Phase 4 replaces the masker);
  - the GPU host is not decided yet.
- Accept: the docs are in place; a grep shows the PROGRESS checklist F0-F20.

### F1 Collection switch + consent
- Migration:
  - `project_training_settings` (project_id PK, org_id, collect boolean default false, accepted_terms_version, accepted_by, accepted_at, updated_at), with RLS (owner/admin write; owner/admin/developer/analyst read).
  - `training_consents` as an append-only log of every on/off change, with who, when and which terms version.
  - A function `set_training_collection(project, on, terms_version)` that refuses "on" without accepting the current terms.
- Keystore: expose `CollectTraining` per project in the cached project config, next to the existing project settings in `gateway/internal/keystore`, with no extra DB call per request.
- Dashboard: Settings > Training data: an On/Off switch (aria-label, visible On/Off), the data-use note in a dialog with an Accept button, and the plain-words text "Copies of requests and answers are saved in the background after masking. Turning this off stops new copies; existing data stays until you delete it."
- Tests:
  - SQL: off by default; can't turn on without consent; an analyst can't change it; the consent log is append-only.
  - Go: keystore test.
  - Playwright: the switch, the dialog, axe.
- Accept: the switch round-trips; the gateway sees the flag after one cache refresh.

### F2 Basic masker (pure Go package)
- New `gateway/internal/mask`: `Mask(text) (string, Counts)` replaces emails, phone numbers, card numbers (Luhn-checked), IBAN, IPv4, JWTs, bearer tokens, private-key blocks and common key prefixes (sk-, AKIA, ghp_, xox, AIza, Azure-style 32-hex keys) with typed placeholders such as `[EMAIL]` and `[SECRET]`. `MaskMessages` handles chat message arrays, including content parts.
- Designed so Phase 4 (G2) can replace or extend it behind the same interface.
- Tests: table tests (true positives, and look-alikes that must NOT be masked, e.g. order numbers, dates), a fuzz test (never panics; output never contains the original secret), and a benchmark (target < 1 ms per 10 KB).
- Accept: `go test -race ./internal/mask` passes; the benchmark number is noted in PROGRESS.

### F3 Background collector (off the request path)
- Gateway: when the project's `CollectTraining` is on, the reqlog Record carries request and response bodies even if `store_bodies` is off. This is still the same non-blocking `Emit`. First check how streamed answers are assembled for the log, and reuse that.
- New worker `gateway/cmd/collectorworker`, with its own consumer group on the same Redis stream (pattern of `reqlog/worker.go`). It:
  - keeps only successful (2xx, outcome ok) chat-kind requests from opted-in projects, skipping cache hits;
  - masks with F2;
  - writes ClickHouse `gateway.training_samples` (org_id, project_id, request_id, created_at, model, use_case, prompt_hash, messages masked, answer masked, mask_counts, prompt/completion tokens, api). It is a ReplacingMergeTree on request_id, follows org retention, and its schema goes in `infra/clickhouse/schema.sql`.
- Add the worker to `scripts/dev-up.sh` and `scripts/e2e.sh`.
- Tests:
  - Go: filter rules, masking applied, idempotent on redelivery.
  - Python e2e `tests/e2e/collect_e2e.py`: off means no rows; on means a row with a masked email; switching off stops new rows; with the collector stopped, requests still return 200 and are collected once it restarts; streaming is collected.
  - A latency check: p50 of 200 requests with collection on vs off differs by less than noise (record the numbers).
- Accept: the e2e passes; `make e2e` is green.

### F4 Training data page (customer)
- Dashboard `(app)/training`: per project, sample counts by day, model and use case, masked counts per type, and a list with masked preview, filters (model, use case, date, has thumbs up/down, min score) and joined quality score and feedback.
- Actions: delete one sample, delete all of a project's samples (ClickHouse delete), and export JSONL in OpenAI chat fine-tune format.
- Tests: vitest for the JSONL formatter and filters; Playwright with axe light/dark/390 px; SQL/RLS if any Postgres table is added.
- Accept: delete-all leaves 0 rows; the export validates line by line.

### F5 Dataset builder + health report
- Migration: `dataset_builds` job rows (claim pattern from `...028_eval_claim.sql`) and `datasets.purpose` ('eval' | 'training'). The `dataset_items` flag `held_out` is a 10% split, stable by hash.
- Worker step (in collectorworker, or reuse the evalworker loop):
  - reads samples by the filters;
  - de-duplicates by `prompt_hash`, then near-duplicates (normalized text shingles, Jaccard ≥ 0.9);
  - excludes thumbs-down and score below the threshold;
  - balances by use case (cap per use case);
  - writes a new dataset version via the existing tables, with a cap (e.g. 20k items, tune to the existing size checks);
  - stores a **health report** JSON: in, kept, removed per reason, masked counts, token length p50/p95, use-case mix, average score, held-out size.
- Dashboard: "Build training dataset" on the Training page. The existing dataset editor and versions are reused, and the report is shown on the dataset page.
- Tests: Go dedupe/balance/split unit tests, SQL test, e2e (build from seeded samples, check the counts), Playwright.
- Accept: version N+1 differs from N by the edits made; the report numbers match the e2e's expected counts.

### F6 Better answers (teacher relabel), optional per build
- In the builder, an option: "Rewrite weak answers with a stronger model". It picks a callable teacher model from `loadPickerModels` and selects items with low score or thumbs-down.
- It shows a cost estimate (tokens × price) and needs a confirm. The worker calls the gateway with the org's system key (`internal/systemkey`), so it is billed and logged normally, with a budget cap. The item keeps the original answer and the teacher answer, plus `relabelled_by`.
- Tests: Go (selection of items, budget stop), e2e against the mock (cost charged, items updated), vitest for the estimate.
- Accept: the budget cap stops the job; no item is changed without a confirm.

### F7 Tunable base models (operator list)
- Migration: `tunable_base_models` (id, display_name, hf_repo, params_b, context_length, license, license_url, good_for use cases, min_examples, max_examples, default_train_price_usd_per_1k_examples, default input/output price per 1M, enabled, notes). RLS: customers read enabled rows; operator functions `platform_save_base_model` / `platform_list_base_models` check `is_platform_admin()` and raise 42501.
- Seed 3-4 small instruct models as **disabled** placeholders. The operator confirms licenses and enables them; there is no download in this module.
- Admin page `admin/` `/base-models`: list, add/edit in a dialog, On/Off.
- Tests: SQL (RLS, 42501), admin vitest + Playwright.
- Accept: the operator enables a model and the customer API sees it.

### F8 Own-model request (customer wizard)
- Migration: `own_model_requests` (org, project, dataset_id + version frozen at submit, base_model_id, goal cheaper/faster/better, source_model, name, status, quote fields, notes, timestamps) and `own_model_events` (append-only status history).
- Status machine in SQL functions, with only allowed moves:
  - customer: `submit`, `accept_quote`, `cancel` (before training);
  - operator: `quote`, `start_training`, `deliver`, `fail`, `reject`;
  - plus `live` and `retired` later.
- Dashboard `(app)/own-models`:
  - a wizard: pick a training dataset (must be frozen and have at least min_examples), pick the base model from the list with a **Recommended** badge (pure rules in `lib/own-models.ts`: dataset size vs min/max, use-case fit, prompt length vs context, license);
  - a name and a goal, then submit;
  - a status timeline.
- Tests: SQL (illegal moves raise, RLS), vitest (recommendation rules), Playwright.
- Accept: a request walks requested → quoted → accepted → cancelled correctly; illegal moves fail.

### F9 Savings estimate
- Pure logic `lib/savings-own-model.ts` plus a server loader. It reads the last 30 days of the project's traffic for the source model and use case from ClickHouse (tokens, cost) and compares it with the base model's per-token price (the quote's price when one exists, else the operator default). It shows "$Y/month now → about $X/month on your own model". The training price is shown separately, with the payback months.
- Shown in the wizard (F8) and on the request page.
- Tests: vitest (zero traffic, no price, payback), Playwright check of the text.
- Accept: the numbers match a hand calculation on seeded data.

### F10a Operator queue + data export
- Admin `/own-models`: a list by status, and a detail page with the dataset health report, sample preview and request history.
- **Download training JSONL** (train and held-out files) via `platform_export_training_dataset(request_id)`: it checks `is_platform_admin()`, works only for requests in quoted/accepted/training status, and writes an audit row per export (who, when, request).
- Tests: SQL (42501 for non-operators, audit row written), admin Playwright.
- Accept: the operator downloads valid JSONL; a customer can't call the function.

### F10b Quote, accept, charge, refund
- Migration: add credit_ledger kinds 'training' and 'training_refund' (new forward migration; never edit applied ones).
- `platform_quote_own_model(training_price_usd, input/output price per 1M, note)`. The customer's `accept_quote` checks the balance and posts one idempotent debit (`idem = 'train:' || request_id`). `fail`, `reject` or an operator cancel after accept posts one idempotent refund.
- UI: a quote card for the customer (Accept dialog with the balance), and a quote form for the operator.
- Tests: SQL (double accept charges once, refund once, insufficient balance blocked), Playwright both apps.
- Accept: the ledger shows exactly one debit and at most one refund per request.

### F11 Self-hosted provider (vLLM, OpenAI-compatible)
- Migration: `providers.adapter` gets `selfhost`. A trigger/constraint makes a route on a selfhost provider valid only for a model with `owner_org_id is not null`. A SQL test covers it.
- Go:
  - `openai.NewSelfHost(name)`: Bearer auth, `base + "/v1/" + endpoint`, `renameMaxTokens` false.
  - A runtime sync like `providers/azure_set.go` `SyncAzure` for selfhost providers, with platform keys `SELFHOST_<ID>_API_KEY` / `_BASE_URL`.
  - Breaker, status and failover work unchanged.
- Mock: `gateway/cmd/mockllm` gets an OpenAI-style `/v1/chat/completions` with Bearer auth (re-added on purpose, for selfhost only). Add a mock selfhost server to `dev-up.sh` and `e2e.sh`.
- Operator app: Catalog > Add provider lets you pick "Self-hosted (vLLM)".
- Tests: Go adapter tests (contract tests in `providers/contract`), SQL, e2e (a private model on selfhost serves through the mock; a public model can't get a selfhost route).
- Accept: `go test -race ./...`, `make test-rls` and `make e2e` are green.

### F12 Deliver + serve the own model
- Operator "Deliver" dialog on the request: pick the selfhost provider and adapter name (the vLLM `--lora-modules` name). Then `platform_deliver_own_model` creates the private model `<name>-v1` (owner_org_id, kind chat, family = base) and its route with the quoted prices (verified, deployed_at now), and sets the status to delivered.
- Fallback: a new column for a private model's fallback model (= the request's source model). In the gateway, when every route of a private model fails, try the fallback via the existing fallback path in `server/chat.go` / `selection`. The log shows it as a fallback.
- Markup: decide in this module whether the operator's own-model price is final or gets the platform markup, and record the decision (ask the user).
- Customer: the Models page gets a "Your models" section; the detail page, Playground and pickers offer it (`pickerModels` / `callableChatModels` already include callable private models; verify).
- Tests: SQL, Go fallback test, e2e (call the own model through the mock; selfhost down falls back to the source model, billed at the source price), Playwright.
- Accept: the customer calls `<name>-v1`; a killed mock selfhost falls back.

### F13 Eval gate
- On delivery, auto-create an eval with the existing evals module: the held-out split, the own model vs the source model, judged by `internal/judge`. The report goes on the request page in both apps.
- "Go live" (status live) is allowed only when the own model scores within tolerance of the source model (tolerance set by the operator, default −0.05), or when the operator overrides with a recorded reason.
- Tests: SQL (gate blocks), e2e through the mock judge, Playwright.
- Accept: a failing gate blocks go-live; an override is audited.

### F14 Shadow test (background)
- Off-path: the collector (F3) also sends a sampled share (default 2%, daily cap, operator-set) of the project's collected source-model requests to the own model after the fact, and judges the two answers. Results go into `gateway.quality_scores` / a monitor. There is no copy of live traffic in the request path; it replays from what was collected.
- The shadow token cost is operator-set (default free on own GPUs) and recorded.
- UI: a "Shadow test" card with the win/tie/loss rate and examples.
- Tests: Go sampling/cap, e2e (shadow rows appear; the request path is unchanged when the own model is down).
- Accept: the shadow never adds latency (same latency check as F3).

### F15 Canary rollout + rollback
- "Send 5% / 25% / 100%" buttons create or update a `canary_trials` row with candidate = the own model (reuse the split rules and two monitors). Apply = 100%; rollback = discard, back to the source model.
- Tests: SQL, e2e (the split share is about right; rollback restores routing within one cache refresh), Playwright.
- Accept: as the original 5.6 rollback rule.

### F16 Retrain (v2) + version comparison
- "Request a new version": prefill a dataset build with the samples collected since v1 plus the v1 dataset, and the same base model. Delivery creates `<name>-v2`; v1 stays until it is retired. A comparison view shows the eval reports side by side.
- Optional reminder: an alert when N new good samples have been collected since the last version (reuse `internal/alerts`).
- Tests: SQL, e2e, Playwright.
- Accept: v2 can go live while v1 still answers; rollback to v1 works.

### F17 Training script kit (operator tooling)
- `training/` in the repo: a Python script that takes the F10a JSONL, trains a LoRA adapter (Unsloth or TRL+PEFT; choose and record), and writes an adapter folder plus the exact `vllm serve ... --enable-lora --lora-modules <name>=<path>` command. Include a README for the operator: rent a GPU, run it, start vLLM, add the provider (F11), deliver (F12).
- **Ask before downloading packages or model weights.** Unit tests cover only the data conversion and config (no GPU); they run with the tests venv.
- Accept: the tests pass; a dry run (`--dry-run`) validates a JSONL and prints the plan.

### F18 Customer and operator docs
- Docs pages in the dashboard (`(app)/help` / `docs`): what is collected, masking, opt-out, delete, how an own model is made, pricing (quote), fallback, eval gate, shadow, canary. Add an operator runbook in `docs/team-guide/`.
- Accept: the docs Playwright/a11y checks pass.

### F19 First real own-model run (ASK FIRST; outward-facing, costs money)
- Choose the GPU host with the user. Train a tiny adapter on a small base model from a small real dataset with F17, serve it on vLLM, register the selfhost provider, deliver, call it through the gateway, and check fallback and billing. Keep it cheap and record the cost.
- Accept: a real call is answered by the own model; the costs are noted.

### F20 Wrap-up
- Full suites; update `PROGRESS.md`, `DEVELOPMENT.md` "Where things stand", `CLAUDE.md` short state, and memory.
- Accept: all suites green (or known flakes named).

### F21 Own models as its own sidebar section (added 2026-11-28 at the owner's request; frontend only)
- The customer sidebar listed Training data and Own models inside Intelligence. They now form their own section **Own models** (Training data, Datasets, Own models, in the order of the workflow) between Intelligence and Monitor. The two features keep sharing code and the **Datasets** page, which is listed under both sections (the owner's choice); the command menu and the Help page list each page once. No database, gateway, API or URL change; the operator app has its own menu and is unchanged.
- Done in `dashboard/src/lib/roles.ts` (`NavGroup`, `NAV`, `navSections`, `navFor`), `lib/help.ts` (one sentence on Datasets), `lib/roles.test.ts` and a new `e2e/sidebar.spec.ts`.
- Accept: the sidebar shows the section and Datasets under both; the command menu and Help list Datasets once; the accessibility spec still passes.

## Order summary
F0 → F1 → F2 → F3 → F4 → F5 → F7 → F8 → F9 → F10a → F10b → F11 → F12 → F13 → F17 → F6 → F14 → F15 → F16 → F18 → F19 (ask) → F20. Phase 4 Security comes after Phase 5; its G2 masker replaces F2.

## Verification (end of each module, full after F12 and F20)
- `cd gateway && go test -race ./...` (format only changed packages)
- `make test-rls` (new tables are in the generic suite fixtures)
- `make e2e` with the dev stack stopped (includes collect_e2e, own-model e2e, shadow and canary)
- `cd dashboard && npx tsc --noEmit && npx vitest run`; `make admin-test`
- `make dashboard-e2e` and `make admin-e2e` (Playwright with axe, light, dark and 390 px for the new pages)
- Manual: `scripts/dev-up.sh`, switch collection on in the demo project, send chat requests, see masked samples, build a dataset, request an own model, quote and deliver it as the operator (mock selfhost), and call it from the Playground.
- The collection latency check (F3, F14): p50 with collection on is within noise of off.
