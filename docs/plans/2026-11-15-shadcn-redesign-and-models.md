# Plan (2026-11-15): shadcn/ui black-and-white redesign + new Models catalog

> Provider parts are superseded by 2026-11-22-azure-only (Azure AI Foundry is the only provider); kept as history.

> Status: FINISHED (2026-11-16), kept as history. Current plan: docs/plans/2026-11-16-phase3-intelligence.md.

## Context
The dashboard works and is well tested, but the user finds the UI "3rd grade". After trying HeroUI with a coral theme, they now want **shadcn/ui, black and white, light + dark**, modeled on **https://llmgateway.io**. They also want the **Models page reworked**, with a proper list and a **detail page per model** like llmgateway's.

Decisions made with the user:
- **Color:** black, white and greys only. Status signals (error, uptime, outage dots and badges) may keep small red/green/amber.
- **Models pages:**
  - Prices are shown with markup: the org's own when signed in, the platform default otherwise.
  - The detail page has overview + pricing, providers + live stats, code examples, and your usage + try-it.
  - Models pages are **public** (no sign-in needed).
- **Rollout:** incremental, page by page; HeroUI is removed at the end; app and tests stay green at every step.
- **Layout:** decided from the reference (see below).
- **Safety net:** commit first.

### What the reference looks like (studied via web fetch)
- **Public site:** top navigation, with a ⌘K "Search models by provider, name, ID, or alias" box, Log In / Get Started, and a footer.
- **Models list:**
  - H1 and subtitle; stat tiles (Models, Providers, Vision, Tool-enabled, Free).
  - A filter panel: capability chips (Streaming, Vision, Tools, Reasoning, JSON, ...), provider, input/output price ranges and context size.
  - A Table/Grid toggle and a dense table: Provider, Model ID, Input $/M, Output $/M, Cache read $/M, Features; pagination.
- **Model detail:**
  - "Back to all models", H1, a one-line description and the model id as a code chip.
  - CTAs, then a stats grid: Context, Max output, Input from, Output from, Providers, Released.
  - Capability list.
  - A providers table: provider, context, max output, input/output/cache prices, throughput tok/s, first-token latency, 24h uptime. Stats are hidden below a request threshold.
  - FAQ and related models.
- **Their app stack:** shadcn/ui (new-york, zinc), Radix, Tailwind 4, next-themes, sonner, TanStack Table, cmdk, lucide, Inter + Geist Mono.
- **Their code:** visual direction only; we do not copy it.

## Step 0 (start of execution)
1. Commit all current uncommitted work. This is a local commit; check that `.env` and secrets are excluded, as done for `ecfebde`.
2. Save this plan in the repo as `docs/plans/2026-11-15-shadcn-redesign-and-models.md`, as the user asked.

## Design system
- **Library:** shadcn/ui, new-york style, neutral/zinc base, CSS variables, Tailwind 4, lucide icons. Components live in `dashboard/src/components/ui/`.
- **Tokens:** shadcn's zinc/neutral light and dark variables, pure black and white with grey borders. Status colors use only `--destructive` plus small success/warning tokens for dots and badges. Charts use greys (`--chart-1..5` set to grey tones).
- **Fonts:** Inter (UI) + Geist Mono (ids, keys, code, prices). Self-hosted as pinned `@fontsource-variable/*` packages. Bricolage/DM Sans/coral are removed.
- **Theme:** `next-themes` (`attribute="class"`, `storageKey="gw-theme"`, system default), so the no-flash test and the stored preference keep working. Replaces the hand-written boot script in `app/layout.tsx` and `lib/theme.ts`.
- **Layout:**
  - Signed-in app: shadcn **Sidebar** (collapsible to icons, Sheet on mobile) with the existing grouped nav from `lib/roles.ts` (`NAV`, `navSections`).
  - Top header: breadcrumbs, a **⌘K command palette** (cmdk: jump to pages and search models, like the reference header), theme toggle, Help, account menu.
  - Public pages (`/models`, `/models/[...id]`, `/status`, `/login`): top navigation like the reference.

## Implementation (one session each; full Playwright suite on a production build after each)

### Session 1: Foundation + shell
- `npx shadcn init`, then add: button, card, input, label, textarea, select, table, dialog, sheet, tabs, tooltip, dropdown-menu, switch, badge, alert, sonner, skeleton, progress, separator, sidebar, breadcrumb, command, popover, checkbox, toggle-group, scroll-area. All pinned.
- New `components/app-sidebar.tsx`, `components/site-header.tsx` (public top nav), `components/command-menu.tsx`. Rewrite `components/shell.tsx` on the shadcn Sidebar.
- Feedback rule kept: success = sonner toast; errors stay inline (shadcn `Alert`). The one-time API key warning stays a persistent Alert.
- Reuse unchanged: `getContext` speedups (`lib/data.ts`), help system (`lib/help.ts`, `page-help.tsx`), roles nav.
- Port `term.tsx` to the shadcn Tooltip and `notice.tsx` to shadcn Alert + sonner; port `page-header`, `empty-state`, `stat-card`.
- Tests: update shared helpers for the new roles. Radix Select is a `combobox`, and tables expose `cell` instead of `gridcell`. Keep accessible names (Organization/Project switchers, "+ New organization", nav "Main", top-bar Help, "Account menu"). `shell.spec.ts` and `responsive.spec.ts` stay.

### Session 2: Models catalog (backend + public pages)
- **Migration 14:**
  - `models` gets `vendor`, `description`, `released_at`, `status` ('active'|'deprecated'); seed values for the current catalog.
  - New `private.model_catalog(p_org uuid default null)` (SECURITY DEFINER, in `private`) with an invoker wrapper `public.model_catalog` granted to `anon` + `authenticated`.
  - It returns enabled global models (plus the caller's org models when signed in) with per-provider customer prices: route price × (1 + markup). Markup is the org's override when the caller is a member, else the `billing_settings` default.
  - It never returns `provider_model_id` or raw cost columns.
  - RLS/selftest suites extended. `generic/90_checks.sql` already lists global tables.
- **Live stats, `lib/model-stats.ts` (server only, ClickHouse):**
  - Per model × provider for the last 24h: requests, uptime % (from `provider_attempts_minutely`), p50 first-token latency, throughput (completion tokens / generation time).
  - Aggregated across tenants, like the status page: counts only, no tenant data. Hidden below 50 requests.
  - "Your usage" is org-scoped (30-day requests and spend from `requests_hourly`), shown only when signed in.
- **Pages:**
  - `app/(public)/models/page.tsx`: stat tiles, search, capability chips, provider and price/context filters, sort, Table/Grid toggle.
  - `app/(public)/models/[...id]/page.tsx`: the detail page. Ids can contain `/`, hence the catch-all.
  - Detail sections:
    - Back link, H1, description, copyable id chip.
    - CTAs: "Try in Playground" (to `/playground?model=<id>`) and "Get API key".
    - Stats grid, capabilities.
    - Providers table with stats.
    - Code examples in tabs: cURL, Python (OpenAI SDK), TypeScript (OpenAI SDK), Anthropic SDK; copy buttons.
    - Your usage (signed in); related models from the same vendor.
  - Middleware: add `/models` to `PUBLIC`.
  - The sidebar "Models" item links to the same pages.
  - The playground reads `?model=`.
- Tests:
  - New `models.spec.ts` covers list, filters, detail, signed-out prices = default markup, signed-in = org markup.
  - A pgTAP-style SQL test for `model_catalog` (no cost leak, anon sees only global enabled models).
  - Rewrite `keys.spec.ts` "models page lists the catalog without prices": prices are now shown by design.

### Session 3: Migrate the app pages
Home, Billing, Checkout, Playground, Projects, API keys, Provider keys, Members, Settings, Help, Platform pricing, Login/New organization, public Status. Each view keeps its props and data code and swaps HeroUI for shadcn components in `components/ui/`. Tables become shadcn Table with horizontal scroll on small screens.

### Session 4: Monitor pages + removal + QA
- Usage: recharts in greys via `--chart-*`.
- Logs: filters collapse on mobile; request detail in a Sheet that is full-screen on mobile.
- Alerts.
- Remove `@heroui/react`, `@heroui/styles`, the old fonts and coral tokens.
- Final axe pass (`a11y.spec.ts`), responsive pass, docs (`PROGRESS.md`, `docs/decisions.md`, memory).

## Constraints and known gotchas
- Keep tenant isolation: ClickHouse queries take `org_id` from the verified session only. Public stats are cross-tenant aggregates with no org/key/tag data.
- Pin every new dependency to an exact version. Do not run `next build` while `make dev-up` runs. Run Playwright against a production build. `loading.tsx` makes pages stream (HTTP 200 on notFound); wait for the real heading before navigating away.
- The status page loader already normalizes null lists (`lib/status-types.ts`); the gateway fix needs the status worker restarted (`make dev-up`).

## Verification
- `cd dashboard && npx tsc --noEmit && npx vitest run`, `make test-rls`, `cd gateway && go test ./...` (regression).
- Production build + full Playwright suite after each session (background run), including `a11y.spec.ts` (axe, light and dark) and `responsive.spec.ts` (390/820 px, no sideways scroll).
- New: `models.spec.ts`, a `model_catalog` SQL test, and a theme spec that the stored theme applies before hydration (next-themes).
- Screenshots of Models list/detail, Home, Logs and Usage at 390 and 1440 px in light and dark, shown to the user before moving to the next session.
