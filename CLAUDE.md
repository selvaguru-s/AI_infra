# AI Gateway: instructions for AI assistants and new developers

Multi-tenant AI gateway for Azure AI Foundry models (Azure is the only provider since 2026-11-22; plan `docs/plans/2026-11-22-azure-only.md`): Go gateway + workers (`gateway/`), hosted Supabase (Postgres, RLS, Auth, Vault; no Docker), Redis, local ClickHouse binary, Next.js 15 customer dashboard (`dashboard/`, port 3000) and a separate operator admin app (`admin/`, port 3100). Everything is verified against a mock LLM; real provider keys have never been used.

**Start here:** `docs/team-guide/SETUP.md` (install and run), `docs/team-guide/DEVELOPMENT.md` (map, conventions, gotchas, what is open), `PROGRESS.md` (live checklist and notes log), `ROADMAP.md` (modules), `docs/decisions.md` (every decision and why), `docs/team-guide/PROMPTS.md` (session prompts), `product_plan.md` (spec).

## Rules
1. **One module (or plan session) per sitting.** Read PROGRESS.md and the module's section first. Do only that. Run its Accept check, tick the box, add a short note, record decisions in `docs/decisions.md`.
2. **Do not commit unless the user says so.** Commit only after the relevant suites pass; one commit per session; message says what changed and how it was verified. If git has no identity use `git -c user.name=... -c user.email=...`; never change git config.
3. **Report honestly**: say what failed, what was not run, what is mock-only. Do not "fix" known flaky items unasked (see DEVELOPMENT.md section 7).
4. **Ask before** downloading or running external binaries, changing the visual direction, or any action that is hard to reverse or outward-facing. Never print, commit or send secrets (`.env` is git-ignored; the service key never goes in `NEXT_PUBLIC_*` or browser code).
5. **Security is not optional**: RLS on every table (add new tables to the generic suite fixtures), operator functions check `is_platform_admin()` and raise 42501, apps act as the signed-in user with the publishable key. Never weaken a test to make it pass.
6. **Tests with every change**: Go `go test -race` (format only changed packages, never `go fmt ./...`), SQL test per migration (ends with `raise notice '... TESTS PASSED'`), Python e2e for gateway behaviour, vitest for pure logic, Playwright with axe in light and dark and 390 px for new pages.
7. **UI**: shadcn/ui black-and-white (like llmgateway.io), plain words, errors inside dialogs, never colour alone, switches with aria-label and visible On/Off. Customer UI in `dashboard/`, operator UI only in `admin/` (never link operator pages from the customer app).

## Commands
- Run: `scripts/dev-up.sh` / `scripts/dev-down.sh` (dashboard :3000, operator app :3100, gateway :8086, mock LLM :9001, plus the collector and builder workers). `pkill -x scoreworker` afterwards when tests need stable score rows.
- Operator accounts: `scripts/operator.sh add|list|remove <email>`. Demo data: `make seed-demo`. Demo customer login: `dash-owner@gateway.local` / `E2e-Passw0rd-fixed-9x`.
- Tests: `cd gateway && go test -race ./...`; `make training-test` (the training kit, no GPU, standard library only); `make test-rls` (about 5 min); `make e2e` (stop the dev stack first, 10-15 min, about 805 checks); `cd dashboard && npx tsc --noEmit && npx vitest run`; `make admin-test`; `make dashboard-e2e` / `make admin-e2e` (Playwright, need the dev stack and `NEXT_PUBLIC_SUPABASE_*` exported from `.env`).

## Gotchas (full list in docs/team-guide/DEVELOPMENT.md)
- Never `next build` in an app folder while its dev server runs; export `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` for builds and Playwright.
- Restart the dev stack after Go changes. Kill stray `/tmp/billingworker-bin` after an aborted e2e run, by pid; never `pkill -f` a pattern that appears in your own command line.
- The key cache stores `KeyInfo` as JSON in Redis: every field the request path reads from the key must be JSON-serialized (a `json:"-"` flag is lost on every cache hit). Nothing new may run in the request path beyond reading a flag and copying bytes; heavy work goes in a background sink or a worker.
- Server-action files may only export async functions. Tests that touch the catalog must delete their own `catalog_changes` rows. Browsers share cookies between ports, so the operator app uses cookie `sb-admin`.

## Current state and next steps
See "Where things stand" in `docs/team-guide/DEVELOPMENT.md` and the START HERE block at the top of `PROGRESS.md`. In short: Phases 0-3 and the Azure-only cut are complete; Phase 5 (customers' own models, plan `docs/plans/2026-11-26-phase5-own-model.md`, modules F0-F20) is in progress and committed through F13 and F17 (the training kit in `training/`); F6 (rewriting weak answers with an allowed teacher model) is committed and F14 (the shadow test, cmd/shadowworker) is committed and F15 (rollout of a live own model with a split rule, roll back, operator stop) is committed and F16 (new versions of an own model, v2 next to v1) is committed and F18 (public docs pages and the operator runbook docs/team-guide/OWN_MODELS_RUNBOOK.md) is built (collection with consent and masking, the Training data page, the dataset builder, the operator's Base models list, the own-model request wizard with its status machine). Next: F19 (first real GPU run, ask first), F20. Phase 4 Security comes after Phase 5. Accepting an own-model quote charges the training price from the org's credit at once and a request that ends before it is live is refunded (F10b). Ask before applying a migration to the hosted Supabase.
