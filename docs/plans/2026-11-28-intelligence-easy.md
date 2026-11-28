# Plan: make the Intelligence features easy to use (modules I1-I4)

## Context
The owner says the Intelligence features (Agents, Prompts, Datasets, Evaluations, Quality, Model rules, Auto routing, Savings, Recommendations) feel complex to understand and to wire in. What the code survey found:

- **Most features need no code.** Six of the nine (Datasets, Evaluations, Quality, Model rules, Savings, Recommendations) work from traffic alone.
- **The rest need things no page shows.**
  - Agents need `X-Agent` or `model:"@name"`.
  - Prompts need a `prompt` body field or the `x-gateway-prompt` header.
  - Auto routing needs `model:"auto"` and `x-gateway-goal`.
  - Tags need `x-gateway-tags`, and feedback needs `POST /v1/feedback` with the `x-request-id`.
  - None of the nine pages has a code example or a Copy button. The only in-app snippets are the API keys base_url (`components/keys-view.tsx:174`) and a feedback snippet on /help.
- **Prerequisites are hidden.**
  - Datasets "from my requests" and Quality need "Store prompt and response bodies" on.
  - Recommendations need 20 requests per kind of work and 30 scored answers (`MIN_REQUESTS` / `MIN_SAMPLES` in `lib/advisor-math.ts`). Scores come only from evaluations, monitors or feedback.
- **No guided path.** Home's "Get started" stops at the first request. No Intelligence page links to the docs.

Users are both developers (who wire it once) and product or ops people (who watch and adjust). Chosen with the owner, all four ideas, one module per sitting, committed only when told:

1. **I1** "Use in your code" box.
2. **I2** "What is missing" on each page.
3. **I3** Goal-based "Start here".
4. **I4** A tiny Python SDK, in the repo only; publishing to PyPI is a later, separate decision.

---

## I1: "Use in your code" box (dashboard only, no migration, no Go)

- **Pure logic.** New `dashboard/src/lib/code-snippets.ts`: `snippet(kind, lang, opts)`.
  - Kinds: `agent`, `prompt`, `auto`, `tags`, `feedback`, `plain`.
  - Languages: `python`, `typescript`, `curl`, `sdk` (our SDK; shown once I4 exists).
  - Opts: base URL (the same source the API keys page uses, `keys-view.tsx:174`), name, model, variables, goal and tags. The key is always a placeholder or env var, never a real key.
  - Python and TypeScript use the official OpenAI SDK: `extra_headers` / `extra_body` in Python, request `headers` in TypeScript.
- **Component.** New `dashboard/src/components/use-in-code.tsx`.
  - Tabs: Python, TypeScript, curl, "Our SDK".
  - A Copy button with an `aria-label` and a "Copied" message in words.
  - A link to the matching docs page (`dashboard/src/docs/developers/*`).
- **Where it appears:**
  - **Agents** (`agents-view.tsx`): a "Use in code" button per agent. The snippet uses `X-Agent: <name>`, and the box notes the shorter `model:"@name"`. If the agent is attached to a key, it says "nothing to change for that key".
  - **Prompt detail** (`prompt-detail-view.tsx`): the snippet names the slug, the label or version, and the `{{variables}}` found in the live version, each filled with a placeholder. Reuse the existing variable parser in `gateway/internal/prompts` logic or its dashboard twin if one exists; check first.
  - **Auto routing** (`routing-view.tsx`, empty state and header): `model:"auto"` plus the goal choice.
  - **Quality and Datasets:** the tags snippet, because filters need `x-gateway-tags`.
  - **Feedback snippet:** move it from /help into a shared box used on Quality and Recommendations.
  - **Model rules:** a plain note: "No code change: this rule applies when your code asks for <model>."
- **Tests:**
  - vitest for every kind × language, including escaping of names and variables.
  - A Python e2e, `tests/e2e/snippets_e2e.py`. A tiny node script prints the generated snippets; the e2e then runs the Python and curl ones against the mock gateway and checks the gateway saw the header, agent, prompt or tag. This proves the snippets work, not just that they look right.
  - Playwright with axe in light and dark at 390 px on the Agents, Prompt detail and Routing boxes.

## I2: "What is missing" on each page (dashboard; reads only)

- **Pure logic.** New `dashboard/src/lib/readiness.ts`: `readiness(page, facts)` returns the steps (done or not, a plain sentence, numbers such as "12 of 30", and a fix link or action).
  - The facts: store_bodies on, request count over 30 days, datasets with items, quality monitors running, scored answers, feedback count, tagged requests, agents or keys with agents.
  - Reuse `MIN_REQUESTS` and `MIN_SAMPLES` from `lib/advisor-math.ts` so the numbers can never drift.
- **Loader.** New `lib/readiness-store.ts` (server-only).
  - Supabase reads come from existing tables (settings, datasets, quality_monitors, feedback).
  - ClickHouse counts use the existing query helpers; the summary in `lib/training-store.ts` shows the pattern.
  - Cheap counts only, cached per request.
- **Component.** `components/readiness-card.tsx`, shown at the top of each of the nine pages only while something is missing.
  - Steps are shown in words with a check or "Not yet" (never colour alone), and one-click fixes link to the right place.
  - Example: "Store bodies is Off → Turn on in Settings".
- **Tests:**
  - vitest for every page rule, including the empty org and a fully set-up org.
  - Playwright: a fresh project shows the missing steps; after the fix they disappear. Axe in light and dark, 390 px.

## I3: Goal-based "Start here" (`/intelligence`)

- **Page.** New page `dashboard/src/app/(app)/intelligence/page.tsx` with a view component. It has four goal cards:
  - **Spend less:** Savings cards, Recommendations, a trial rule.
  - **Check quality:** store bodies, a quality monitor with safe defaults (small share, small daily budget, default judge), and feedback.
  - **Try a new model safely:** a dataset from requests, an evaluation, then a 10% trial.
  - **Keep prompts out of my code:** a first prompt and the I1 snippet.
- **Checklists.** Each card is a checklist built from the same `readiness` facts as I2, with progress such as "2 of 4 done".
- **One-click steps use existing server actions only.** No new database writes. Find and reuse:
  - the Settings store_bodies action;
  - the quality monitor create action;
  - the dataset-from-requests action;
  - the eval wizard;
  - `trial-actions.ts`.

  Each step that spends money (a monitor or an evaluation) shows the cost cap and needs a click. Nothing starts by itself.
- **Navigation.** "Start here" becomes the first item of the Intelligence group in `lib/roles.ts`. Update `lib/help.ts` (PAGE_HELP), `lib/roles.test.ts` and `e2e/sidebar.spec.ts`: F21 lists exact items, so these updates are expected, not weakened tests. Add a line in Home's "Get started" that points here after the first request.
- **Tests:**
  - vitest for goal progress.
  - Playwright for each goal on a fresh project: steps, one-click store bodies, a monitor created with the shown defaults, axe in light and dark, 390 px.

## I4: Tiny Python SDK (`sdk/python/`, in the repo only, not published)

- **Package.** `sdk/python/` (name to confirm, e.g. `aigateway`). It depends only on `openai`.
  - **Client:** `Gateway(api_key=None, base_url=None)` reads `GATEWAY_API_KEY` / `GATEWAY_URL`. `gw.client` is the plain OpenAI client, so nothing is lost.
  - **Calls:** `gw.chat(model=..., messages=..., agent=..., prompt=..., variables=..., tags=..., goal=..., stream=False)` returns an `Answer` with:
    - `.text`;
    - `.gateway` with `request_id`, `cost_usd`, `cache`, `provider`, `model_used`, `selection_reason` and `warning`, read from the response headers via `with_raw_response`;
    - `.raw`.

    Streaming yields text chunks and the details at the end.
  - **Other helpers:**
    - `gw.feedback(answer_or_request_id, good=True|False, score=None, comment=None)` calls `POST /v1/feedback` (shape in `gateway/internal/server/feedback.go`);
    - `gw.whoami()` and `gw.models()`.
  - **Typed errors:** `BudgetExceeded` (with `resets_at` from `x-gateway-budget-resets-at`), `RateLimited`, `NoCredit` (with `x-gateway-credit-available-usd`), and `ModelNotAllowed`, mapped from status plus `x-gateway-*` headers.
  - **Docs:** `README.md` with five copy-paste recipes. The I1 "Our SDK" tab is switched on.
- **Tests:**
  - Unit tests (`unittest`, no network) with a fake HTTP transport.
  - `tests/e2e/sdk_python_e2e.py` against the mock gateway, covering chat, agent, prompt with variables, tags, feedback round trip, streaming and a budget error. Added to `scripts/e2e.sh`.

## Order, rules, verification
- **Order:** I1, then I2, then I3, then I4. One per sitting. Record each in PROGRESS.md and docs/decisions.md.
- **Ask first:** before any migration (none planned), before publishing the SDK, and before changing the visual style.
- **Every module runs:**
  - `cd dashboard && npx tsc --noEmit && npx vitest run`;
  - the module's Playwright specs with axe, light and dark, 390 px;
  - the Python e2e for I1 and I4 against the mock gateway, with the dev stack on the MOCK (`scripts/dev-up.sh`, not dev-real);
  - a manual look at the pages as `dash-owner@gateway.local`.
- **Pending before I1:** the four-table text-overlap fix (evals-view, base-models-view, history-tab, models-tab, plus two new specs) is uncommitted. Commit it first if the owner says so.

---

## Starting now: I1 first
1. Commit the pending four-table text-overlap fix first, only if the owner says so (it is separate from I1).
2. Put this plan in the repo as `docs/plans/2026-11-28-intelligence-easy.md` and add I1-I4 as unticked boxes in `PROGRESS.md`.
3. Do I1 only (dashboard only, no migration, no Go): `lib/code-snippets.ts` + tests, `components/use-in-code.tsx`, the boxes on Agents, Prompt detail, Auto routing, Quality/Datasets (tags) and the shared feedback snippet, then `tests/e2e/snippets_e2e.py`, Playwright with axe, notes. The dev stack must be on the MOCK (`scripts/dev-up.sh`) for the snippet e2e.
