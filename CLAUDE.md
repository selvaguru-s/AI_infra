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
- Run: `scripts/dev-up.sh` / `scripts/dev-down.sh` (dashboard :3000, operator app :3100, gateway :8086, mock LLM :9001). `pkill -x scoreworker` afterwards when tests need stable score rows.
- Operator accounts: `scripts/operator.sh add|list|remove <email>`. Demo data: `make seed-demo`. Demo customer login: `dash-owner@gateway.local` / `E2e-Passw0rd-fixed-9x`.
- Tests: `cd gateway && go test -race ./...`; `make test-rls` (about 5 min); `make e2e` (stop the dev stack first, 7-10 min); `cd dashboard && npx tsc --noEmit && npx vitest run`; `make admin-test`; `make dashboard-e2e` / `make admin-e2e` (Playwright, need the dev stack and `NEXT_PUBLIC_SUPABASE_*` exported from `.env`).

## Gotchas (full list in docs/team-guide/DEVELOPMENT.md)
- Never `next build` in an app folder while its dev server runs; export `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` for builds and Playwright.
- Restart the dev stack after Go changes. Kill stray `/tmp/billingworker-bin` after an aborted e2e run, by pid; never `pkill -f` a pattern that appears in your own command line.
- Server-action files may only export async functions. Tests that touch the catalog must delete their own `catalog_changes` rows. Browsers share cookies between ports, so the operator app uses cookie `sb-admin`.

## Current state and next steps
See "Where things stand" in `docs/team-guide/DEVELOPMENT.md` and the top of `PROGRESS.md`. In short: Phases 0-3 are complete, plus the catalog admin with Azure resources as providers (multi-region failover, provider pinning), and the separate operator app (the operator tools live only in `admin/`). The Azure-only cut (Z0-Z8) is done. Next: the catalog-from-Foundry modules (C1-C4), then the first real Azure key run (R1, ask first), the billing-worker fix for deleted orgs (B1), then Phase 4 Security (see `PROGRESS.md`).
