# Plan: move the operator (platform admin) tools out of the customer dashboard into their own admin app

> Provider parts are superseded by 2026-11-22-azure-only (Azure AI Foundry is the only provider); kept as history.

## Context
The catalog admin (Providers, Offers, Models, Aliases, History), Platform pricing (markup, credit, quality scores) and "Check models" were built as hidden pages inside the customer-facing Next.js dashboard (`dashboard/src/app/(app)/admin/**`, reached from two buttons on the customer Billing page). The owner uses them only for themself, so they must not ship with, or be linkable from, the customer side.

Decisions (2026-11-19): a SEPARATE Next.js app in a new top-level folder `admin/`, own port, own session; everything operator-only moves (Catalog admin, Platform pricing, Check models, the make-admin script); sign-in = dedicated operator logins (admin-only accounts created by a script, in the same Supabase auth, no customer org), with its own session so signing in there never signs in the customer app and the reverse.

Findings that shape the plan:
- Security needs no change: every `platform_*` function and `catalog_changes` already enforce `is_platform_admin()` (42501), `platform_admins` is locked down. The admin app only needs the user's own JWT (publishable key), never the service key.
- The gateway needs no change: `POST /admin/v1/catalog-check` already authorises with the caller's JWT; the admin app just calls `GATEWAY_URL`.
- Today's admin pages wrongly require an org membership with `members.view` (`requireCap` -> `getContext`); the new app drops that (a pure operator has no org).
- Supabase cookies are host-scoped, not port-scoped, so an app on `localhost:3100` would share `sb-*` cookies with `localhost:3000`. The admin app therefore uses its own cookie name (`cookieOptions.name`, e.g. `sb-admin`).
- `lib/providers.ts`, `lib/catalog.ts` and `/models` stay in the customer app (the BYOK credentials page and public models page use them).
- `/models` is dynamic (reads cookies), so it needs no cross-app `revalidatePath`; verify this in session 1.

## Two sessions
### Session E1: build `admin/` (customer app untouched, everything still passes)
1. Scaffold `admin/` (Next 15.5.28, React 19, Tailwind 4, same shadcn black-and-white theme): `package.json` (only needed deps: next, react, @supabase/ssr, supabase-js, radix-ui, cva, clsx, tailwind-merge, lucide-react, sonner, next-themes, tw-animate-css, tailwindcss, server-only, fontsource), `tsconfig` (`@/* -> ./src/*`), `next.config.ts` (same security headers + `X-Robots-Tag: noindex`), `postcss`, `components.json`, `vitest.config.ts`, `playwright.config.ts` (port 3100, `next start -p 3100`, channel chrome, workers 1).
2. Copy (once) the shared UI it needs from `dashboard/src/`: `components/ui/{button,card,checkbox,label,switch,table,tabs}`, `form.tsx`, `dialog.tsx`, `notice.tsx`, `page-header.tsx`, `lib/utils.ts`, `globals.css`, the theme provider; the `money` helper; `fail()`/`ActionResult`/`UUID`. (~20 small files; no shared package, to keep builds independent. Note it in the admin README.)
3. Move (git mv) the operator code: pages `app/(app)/admin/{billing,catalog}/page.tsx` -> `admin/src/app/{pricing,catalog}/page.tsx`; `components/platform-billing-view.tsx`, `catalog-check-card.tsx`, `components/admin/*`; `lib/catalog-admin.ts`, `lib/catalog-check.ts` (+ their vitest files); the operator server actions from `app/(app)/actions.ts` (`checkCatalog`, `savePlatformSettings`, `saveOrgPricing`, `grantCredit`, `saveModelScore`, `saveProvider`, `setProviderEnabled`, `saveOffer`, `setOfferEnabled`, `reorderOffers`, `saveModel`, `setModelEnabled`, `saveAlias`, `undoChange`, `listChanges`) -> `admin/src/app/actions.ts`; a tiny `loadProviders` read of the `providers` table. (In E1 they are COPIED, not removed, so the customer app keeps working until E2.)
4. Own auth: `src/lib/supabase/{server,client}.ts` and `middleware.ts` with cookie name `sb-admin`; own `/login` page; gate = signed in AND `rpc("is_platform_admin")` true, else sign out and show a plain "This account is not an operator" page (no org, no `requireCap`). Simple layout: top bar with Catalog / Pricing, theme toggle, sign out. No sidebar, no org/project switcher, no robots.
5. Operator accounts: `scripts/operator.sh add|list|remove <email>` replaces `make-platform-admin.sh` (kept as a thin alias). `add` creates the auth user through the GoTrue admin API if missing (password prompted, never in argv), inserts into `platform_admins`; `list` shows operators; `remove` deletes the row. Dev: create `operator@gateway.local`; remove the admin row from the demo customer `dash-owner@gateway.local`.
6. Tooling: `scripts/dev-up.sh` / `dev-down.sh` start and stop the admin app on port 3100 (exact process names, no broad `pkill`); `Makefile`: `admin-test` (tsc + vitest), `admin-e2e`; `scripts/e2e.sh` runs it; `admin/.env.example` (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `GATEWAY_URL`).
7. Tests (run in `admin/`): vitest (moved: 23 catalog-admin + catalog-check); Playwright moved from `dashboard/e2e`: `admin-catalog`, `admin-catalog-c`, `catalog-check`, and the two platform tests of `billing.spec.ts`, adapted to port 3100 and the new login; new specs: a non-operator (customer account) is refused, an operator login does not sign in the customer app on :3000 and vice versa (separate cookies), signed-out redirect, axe light + dark, 390 px.

### Session E2: remove it from the customer side + wrap up
1. Delete the moved pages, components, lib files, actions (and now-unused imports, `UUID_RE`, `ADMIN_PATHS`, `LIVE`) from `dashboard/`; remove the `isPlatformAdmin` prop and the "Platform pricing" / "Catalog" buttons in `components/billing-view.tsx` and the `is_platform_admin` call in `app/(app)/billing/page.tsx`.
2. Customer Playwright: `billing.spec.ts` keeps "no Platform pricing button for a normal user"; add: `/admin`, `/admin/catalog`, `/admin/billing` are plain 404s on the customer app even for an operator; moved specs deleted there.
3. Docs wording: `src/docs/guides/limits-and-beta.tsx:24` ("Check models on Platform pricing" -> "in the operator admin app"), `developers/quality-data.tsx:22`; `docs/decisions.md`, `PROGRESS.md`, `README`/run notes, memory (ports, operator login, scripts).
4. Full verification below, then ask the user to commit each session separately.

## Reused pieces
Existing operator code (moved, not rewritten), `fail()` pattern, shadcn components, `is_platform_admin()` / `platform_*` DB functions and `catalog-check` gateway route (unchanged), Supabase SSR client pattern from `dashboard/src/lib/supabase/*` and `middleware.ts`, scripts/dev-up pattern, Playwright config pattern, `e2e/helpers.ts` (`ensureUser`, `svc`, `rows`) copied.

## Risks and limits
- ~20 UI files are duplicated; a later UI-library tweak must be applied in both (acceptable for a one-person tool; a shared package is the alternative).
- Ports: dev stack uses 3000/8086/9001 etc.; admin 3100 must not collide with e2e gateways (checked: 8096-8101, 9094); stop the dev stack before `make e2e`, kill stray processes by pid.
- The same Supabase auth hosts customer and operator users; separation is by session cookie, port/host and the `is_platform_admin()` gate, not by a different user table (by choice; the DB checks remain the real security). In production put the admin app on a different host name, ideally behind VPN/IP allow-list.
- No DB migration, no gateway change; Go and RLS suites are expected untouched.

## Verification
- E1: `cd admin && npx tsc --noEmit && npx vitest run`; `make admin-e2e` (Playwright against admin on :3100 with dev stack up); manually log in as `operator@gateway.local` at :3100 and use Catalog (edit price, reorder, undo) and Pricing; screenshots light/dark/phone.
- E2: customer `tsc`, vitest, Playwright (billing, models, docs, credentials) with the admin routes gone (404); grep proves no `admin/`, `platform_`, `catalog-admin` or `is_platform_admin` left in `dashboard/src`; full `make e2e` (dev stack stopped first) plus `make test-rls` (unchanged, sanity); check `/models` still reflects an admin change within the gateway's refresh/page load.
