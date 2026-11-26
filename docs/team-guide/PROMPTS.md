# Prompts for starting work (copy, fill the `<...>`)

Use these with Claude Code (or any coding assistant) opened at the repo root. The root `CLAUDE.md` is loaded automatically; these prompts add the task.

## 1. First day: get oriented (no code changes)
```
Read CLAUDE.md, docs/team-guide/SETUP.md, docs/team-guide/DEVELOPMENT.md and the top of PROGRESS.md. Then explain in plain words: what the product does, how a request flows through the gateway, what is done and what is open. Do not change any files. Then list the 3 smallest next tasks and ask me which to start.
```

## 2. Set up my machine
```
Follow docs/team-guide/SETUP.md with me step by step on this machine. Check each tool version, create .env from .env.example (ask me for the Supabase values; never print or commit them), run make db-migrate and make db-seed, start the stack with scripts/dev-up.sh, create my operator login with scripts/operator.sh, and confirm http://localhost:3000, :3100 and the gateway answer. Stop and ask before downloading any binary (ClickHouse, Jaeger).
```

## 3. Build one module (the standard session)
```
Read PROGRESS.md, then the section for module <ID> in ROADMAP.md (or the plan file <docs/plans/...>) and the spec sections it cites in product_plan.md.
Do only module <ID>. Plan briefly and show me the plan first. Then build, with tests: Go -race, SQL test if there is a migration, a Python e2e on the real stack if the gateway changed, vitest for pure logic, Playwright with axe (light and dark) and 390 px width for any new page. Run the Accept check. Update PROGRESS.md and docs/decisions.md. Do not commit until I say so. If something blocks you, stop and tell me instead of expanding scope.
```

## 3b. Build a Phase 5 module (own models)
```
Read PROGRESS.md (the START HERE block), then module <F-ID> in docs/plans/2026-11-26-phase5-own-model.md and the decisions of the modules it depends on in docs/decisions.md.
Do only module <F-ID>. Explore the code it touches, then show me a SHORT plan and wait for my "go ahead". Then build with tests: Go -race, a SQL test per migration (run it first in a rolled-back transaction), vitest for pure logic, a Python e2e on the real stack when the gateway or a worker changed, Playwright with axe in light, dark and 390 px for new pages. Ask me before applying a migration to the hosted Supabase, before downloading anything, and before any real GPU or Azure run. Run make test-rls and make e2e at the end, tick PROGRESS.md, add the decisions, and ask "commit?" (commit only when I say so, with the identity from git log).
```

## 4. Plan a bigger feature first
```
I want <feature>. Do not write code yet. Read the relevant code, then write a plan to docs/plans/<date>-<topic>.md: context, decisions that need my answer (ask me), sessions sized for one sitting each, files to change, reuse of existing functions, risks, and how each session is verified. Ask me questions, then wait.
```

## 5. Add a provider or model
```
Add the model <name> offered by <provider> (provider model id <id>, prices <in/out per 1M tokens>, context <n>). Do it through the operator app flow or a migration as appropriate, not by hard-coding. The provider is an Azure resource (provider_model_id is the deployment name); add or extend the tests. Prices from me are "not verified" until the provider's price list is checked.
```

## 6. Fix a bug
```
Bug: <what happens, where, how to reproduce>. First reproduce it with a failing test, tell me the root cause, then fix it and show the test passing plus the related suites. Do not fix unrelated things; list them for me instead.
```

## 7. Review before commit
```
Review my uncommitted changes (git diff): correctness bugs, missing tests, security (RLS, service key use, secrets), accessibility of new UI. Run the relevant suites and report honestly what passed, failed or was not run. Then propose a commit message that says what changed and how it was verified.
```

## 8. Finish a session
```
Update PROGRESS.md (tick the box, 1-3 line note with what was verified and what was not), add decisions to docs/decisions.md, and tell me the exact commands to resume. Then ask whether to commit.
```
