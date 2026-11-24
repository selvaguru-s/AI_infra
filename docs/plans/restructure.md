# Plan: split the AI Gateway repo into easy-to-manage repos

> Provider parts are superseded by 2026-11-22-azure-only (Azure AI Foundry is the only provider); kept as history.

## Context
The project is one repo today (`gateway/`, `dashboard/`, `admin/`, `supabase/`, `infra/`, `ml/`, `scripts/`, `tests/`, `docs/`, big root docs). The user wants it organised so it is easy to manage, with Docker added LATER (not in this work). Decisions made with the user:
- **Several repos (3 + a workspace repo)**, history kept (git filter-repo), hosted on GitHub.
- **Shared UI package** for the 22 files identical in `dashboard/` and `admin/`.
- This is PLAN ONLY. Output of the first session: `docs/plans/restructure.md` in the repo (copy of this plan). No folder moves until the user approves it.

## Target layout (siblings in one parent folder)
| Repo | Contents (from today) |
|---|---|
| `gateway-frontend` | `dashboard/`, `admin/`, `packages/ui` (shared shadcn files, utils, globals.css). npm workspaces. |
| `gateway-backend` | `gateway/` (Go gateway + 9 workers, own go.mod), `ml/` |
| `gateway-platform` | `supabase/` (migrations, seed, RLS SQL tests), `infra/` (ClickHouse schema, Jaeger notes), DB scripts (`migrate.sh`, `test-rls.sh`, `ch-*.sh`) |
| `gateway-workspace` | `docs/`, `PROGRESS.md`, `ROADMAP.md`, `product_plan.md`, `CLAUDE.md`, `Screenshots/`, `tests/e2e/`, `dev-up/dev-down.sh`, Makefile, `.env`; clones the other three side by side |

Names are placeholders; user to confirm.

## Shared UI (22 identical files)
Move `components/ui/*` (17), `dialog.tsx`, `form.tsx`, `notice.tsx`, `page-header.tsx`, `lib/utils.ts`, `globals.css` to `packages/ui`. Keep the 8 same-named-but-different files (`layout`, `login/page`, `providers`, `theme-switch`, `lib/providers`, `supabase/client|server`, `middleware`) per app. Near-duplicate configs (`tsconfig`, `postcss`, `vitest`, `playwright`) can later extend one base.

## Things that will break and must be fixed (found in exploration)
- Makefile and `scripts/*.sh` assume the repo root as cwd and a root `.env` (`cd gateway|ml|dashboard|admin`, `infra/clickhouse/...`, `tests/e2e/...`). They move to the workspace repo and take a `REPOS_DIR` path to the siblings.
- `.github/workflows/ci.yml` (go, ml, migrate + RLS jobs) is split per repo; frontend currently has no CI job (add typecheck + vitest).
- Root `.env` is read only by scripts; each repo gets its own `.env.example`.
- `CLAUDE.md`, `README.md`, team-guide docs hardcode paths (about 250 mentions across docs/PROGRESS/ROADMAP); rewrite in the workspace repo.
- `dashboard/src/lib/clickhouse.ts`, `dashboard/src/docs/shared.ts`, `dashboard/e2e/docs.spec.ts` have `../` or `infra/` references: check before moving.
- Pre-existing: Makefile has literal `\&amp;\&amp;` in ch-backfill, ch-retention, alerts-once; tracked `__pycache__` files; `test-results/`, `tsbuildinfo` should be ignored. Fix as separate small items, not silently.
- Not yet inspected: `migrate.sh`, `test-rls.sh`, ml env use.

## Sessions (small, one at a time, each ends with tests green and a commit only when asked)
1. Write `docs/plans/restructure.md` and agree it (this plan). No moves.
2. In-place prep, still one repo: extract `packages/ui` with npm workspaces, both apps import it; run tsc, vitest, Playwright (light, dark, 390px). Safest step to do before splitting.
3. Parameterise scripts/Makefile by sibling paths and root-independent `.env`; run in the old repo to prove it.
4. Split with `git filter-repo` into 4 repos, history kept. Needs git-filter-repo: ASK before installing. Work on fresh clones, never the original.
5. Per-repo CI, README, `.env.example`; workspace `bootstrap.sh` that clones the siblings.
6. Update CLAUDE.md, PROGRESS.md, DEVELOPMENT.md, SETUP.md; push to GitHub (outward-facing: confirm first). Original repo kept as archive.
Docker: later, one Dockerfile per service in its own repo; this layout is chosen so that is easy.

## Verification
After session 3 and again after session 5: `scripts/dev-up.sh` starts everything; `cd gateway && go test -race ./...`; `make test-rls`; `cd dashboard && npx tsc --noEmit && npx vitest run`; `make admin-test`; `make e2e`; `make dashboard-e2e` and `make admin-e2e`.

## Open questions for the user
- Repo names and GitHub owner/org; public or private.
- Does `ml/` belong with the backend (assumed) or on its own?
- Shared UI: npm workspace inside the frontend repo (assumed) is fine, since both apps are in one repo.
- Root clutter (PROGRESS/ROADMAP to the workspace repo, Screenshots, untrack pycache): assumed yes as above.
