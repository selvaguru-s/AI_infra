# Setup guide: install and run the project on a new machine

This gets a teammate from an empty laptop to the whole product running locally (customer dashboard, operator admin app, gateway, workers) with a mock LLM, so **no real provider keys and no Docker are needed**. Allow about 45 minutes the first time.

The system has these running parts:

| Part | Where | Port | What it is |
|---|---|---|---|
| Customer dashboard | `dashboard/` | 3000 | Next.js 15 app for customers (also the public Models, Docs and Status pages) |
| Operator admin app | `admin/` | 3100 | Separate Next.js app for the platform owner only (catalog, pricing). See `admin/README.md` |
| Gateway | `gateway/` | 8086 (dev) | Go service: the OpenAI/Anthropic-compatible API, routing, limits, budgets, caches |
| Workers | `gateway/cmd/*` | none | Go processes: log, billing, alert, status, eval, monitor, score, suggestion workers |
| Mock LLM | `gateway/cmd/mockllm` | 9001 | Fake provider used in dev and tests (stands in for Azure; it only speaks Azure OpenAI style) |
| Postgres, Auth, Vault | **hosted Supabase** | cloud | Tenancy, keys, catalog, billing, RLS. There is no local database |
| Redis | local | 6379 | Rate limits, budgets, caches, log streams |
| ClickHouse | local binary | 8123 | Request logs and analytics (binary is not in git) |
| Jaeger (optional) | local binary | 16686 | Trace viewer (binary is not in git) |

## 1. Install the tools

| Tool | Version used | Notes |
|---|---|---|
| Go | 1.27 (`gateway/go.mod`) | https://go.dev/dl |
| Node.js + npm | 20.x or newer | dashboard and admin app (some packages warn about Node 22; it works on 20) |
| Python | 3.13 | only for the e2e test scripts |
| Redis | 7 or 8 | `redis-server` and `redis-cli` on the PATH |
| PostgreSQL client | 17 | only `psql` (used by the migration, test and operator scripts) |
| `jq`, `curl` | any | used by scripts |
| Google Chrome | any recent | Playwright drives the system Chrome (no browser download) |

On Ubuntu: `sudo apt install redis-server postgresql-client jq curl` and install Go, Node and Chrome from their sites.

## 2. Get the code and install dependencies

```bash
git clone <your repo url> AI_infra && cd AI_infra

# dashboard, operator admin app and the shared UI package (packages/ui):
# one npm workspace, so ONE install at the repo root (there is no per-app node_modules or lockfile)
npm ci

# python environments (the e2e scripts)
python3 -m venv tests/e2e/.venv && tests/e2e/.venv/bin/pip install -r tests/e2e/requirements.txt

# the security sidecar (small classifiers, Phase 4): its own venv. Optional: without it dev-up simply does not start the sidecar.
make guard-setup
# the real models (optional, Apache 2.0): python3 guard/fetch_model.py injection (about 750 MB) python3 guard/fetch_model.py pii (about 125 MB) and python3 guard/fetch_model.py harm (about 24 MB), then GUARD_MODE=onnx scripts/dev-up.sh

# go modules download on first build
(cd gateway && go build ./...)
```

## 3. Create your Supabase project (the only cloud dependency)

1. Create a free project at https://supabase.com (any region). Use a **separate project for development**; the tests create and delete data in it.
2. Copy `.env.example` to `.env` (it is git-ignored, never commit it) and fill the four Supabase values from the project settings:
   - `SUPABASE_URL` (Project URL)
   - `SUPABASE_PUBLISHABLE_KEY` (the publishable / anon key)
   - `SUPABASE_SECRET_KEY` (service key; server side and tests only, never in `NEXT_PUBLIC_*`)
   - `SUPABASE_DB_URL` (the Postgres connection string, use the pooler URL if direct connections are blocked)
3. The migrations create the extensions `vector` (pgvector) and `pg_cron` themselves; if `make db-migrate` complains about permissions, enable them once in the Supabase dashboard (Database > Extensions) and rerun. The Vault is on by default. Email sign-up works with the default settings; for local use you can turn off "Confirm email".
4. Apply the migrations (41 files in `supabase/migrations`, tracked in `public.schema_migrations`, safe to re-run):
   ```bash
   make db-migrate
   make db-seed        # model catalog (providers, models, prices are PLACEHOLDERS until checked)
   ```
5. Check tenant isolation: `make test-rls` (about 5 minutes; every SQL runs in a rolled-back transaction).

Leave all provider keys in `.env` empty. `make dev-up` points every provider at the mock LLM.

**Testing against real Azure, cheaply (optional).** Put your Foundry endpoint and key in `.env` as `R1_AZURE_BASE_URL` (for example `https://<resource>.services.ai.azure.com`) and `R1_AZURE_KEY`, start the stack with `scripts/dev-up.sh`, then run `scripts/dev-real.sh`. It replaces only the gateway on :8086 with one that talks to your resource, and stops `monitorworker` and `evalworker`, which would call models on their own and cost money. Only the models you deployed on that resource work (use their deployment names); keep prompts and `max_tokens` small, give the test key a daily budget on the Keys page, and set a budget alert in Azure. `scripts/dev-up.sh` brings the mock back. Never commit `.env`.

## 4. ClickHouse (analytics) and Jaeger (optional)

The logs, usage, quality and status pages read from ClickHouse. The single binary is not in git (about 890 MB with data):

1. Download the official single binary from https://clickhouse.com (for example `curl https://clickhouse.com/ | sh`, which creates a `clickhouse` file) and put it at `infra/clickhouse/clickhouse` (`chmod +x`). The project was built against ClickHouse 26.10.
2. `scripts/dev-up.sh` starts it and applies `infra/clickhouse/schema.sql` automatically.

Without the binary the stack still starts, but the Logs, Usage, Quality, Status, Alerts and several workers have nothing to read. Jaeger (trace UI) is optional: put the Jaeger v2 binary in `infra/jaeger/bin/jaeger` and `dev-up` starts it on http://localhost:16686.

## 5. Start everything

```bash
scripts/dev-up.sh          # or: make dev-up   (runs in the foreground; use nohup ... & if you want the terminal back)
pkill -x scoreworker       # only needed before the demo seed and some tests (it rewrites score rows)
```

It builds all Go binaries into `/tmp/gw-dev/`, starts Redis if needed, the mock LLM, the gateway on :8086, the workers, ClickHouse, the dashboard on :3000 and the operator app on :3100. Logs are in `/tmp/gw-dev/`. Stop it with `scripts/dev-down.sh`.

| What | URL | Login |
|---|---|---|
| Customer dashboard | http://localhost:3000 | register on the login page, or use the demo user `dash-owner@gateway.local` / `E2e-Passw0rd-fixed-9x` once it exists (`make seed-demo` or the tests create it) |
| Public pages | http://localhost:3000/models, /docs, /status | none |
| Operator admin app | http://localhost:3100 | an operator account, see below |
| Gateway API | http://localhost:8086/v1 | an API key created in the dashboard (Keys page) |

### Create your operator login (for the admin app)

```bash
scripts/operator.sh add you@example.com      # asks for a password (12+ characters); creates the user if missing
scripts/operator.sh list
scripts/operator.sh remove you@example.com
```

Operators are ordinary sign-in users listed in `public.platform_admins`; they need no organization and should be separate from customer accounts. The operator app uses its own session cookie (`sb-admin`).

### Using the operator admin app (http://localhost:3100)

For the platform owner only; customers never see it and the customer dashboard has no link to it.
- **Catalog:** providers, offers (one row per model and provider with its own price and failover order), models, aliases, and the change history with Undo. A save is live for the gateways within about a minute. Removing something means switching it off; nothing is deleted.
- **Pricing:** platform markup and fees, per-organization overrides, credit adjustments, model quality scores.
- It needs `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` and `GATEWAY_URL` (`admin/.env.example`; `dev-up.sh` sets them). It uses the publishable key as the signed-in operator and never the service key.
- A customer account that signs in there sees only "This account is not an operator". Details: `admin/README.md`.

### Fill the demo data (optional, for seeing every page working)

```bash
make seed-demo     # needs ClickHouse; creates org "Demo: cheaper models" with prompts, datasets, an eval, monitors, ~620 requests
```

### Try the API

Create a key in the dashboard (Keys page), then:

```bash
curl http://localhost:8086/v1/chat/completions \
  -H "Authorization: Bearer $GATEWAY_API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"gpt-5","messages":[{"role":"user","content":"Hello"}]}'
```

The answer comes from the mock LLM. Use `provider/model` (for example `azure-eastus2/gpt-5`, where the provider is an Azure resource) or the header `X-Gateway-Provider` to choose one resource.

## 6. Run the tests

| Command | What it covers | Notes |
|---|---|---|
| `cd gateway && go vet ./... && go test -race ./...` | all Go unit tests | fast |
| `cd dashboard && npx tsc --noEmit && npx vitest run` | customer app types and unit tests | |
| `make admin-test` | operator app types and unit tests | |
| `make guard-test` | the security sidecar's Python tests (no network, no model weights) | needs `make guard-setup` once |
| `make test-rls` | cross-tenant isolation + every SQL test | ~5 min, hits your Supabase project, rolls back |
| `make e2e` | the whole real stack with the SDKs against a mock provider (~870 checks) | **stop the dev stack first**; ~7-10 min |
| `make dashboard-e2e` | Playwright browser tests of the customer app | builds first; needs the dev stack |
| `make admin-e2e` | Playwright tests of the operator app | needs the dev stack (customer app and gateway) |

Playwright needs `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` exported; the make targets do it from `.env`. Never run `next build` while `dev-up` is running in the same app folder.

## 7. Troubleshooting

- **A page shows "URL and Key are required" / every page 500s**: the dashboard or admin app was started without `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`. Use `dev-up.sh` or export them.
- **Port already in use** (3000, 3100, 8086, 9001, 8123): an old stack is running. `scripts/dev-down.sh`, then check `ss -ltnp`.
- **e2e fails in odd ways after an aborted run**: a stray `/tmp/billingworker-bin` or mock LLM is still running. Kill it by pid (`pgrep -fa "[b]illingworker"`), never `pkill -f` with a pattern that also appears in your own command line (it kills your shell).
- **`make e2e` stops with a DNS / name-resolution error**: the hosted Supabase was briefly unreachable; just rerun.
- **Logs and Usage pages are empty**: ClickHouse is not running or no traffic exists yet (send a request, or `make seed-demo`).
- **The `ClickHouse binary not found` message**: see section 4.
- Everything else known is in the "Gotchas" part of `docs/team-guide/DEVELOPMENT.md` and the Notes log at the end of `PROGRESS.md`.

## 8. Going to production (not done yet)

This repository is built and tested for development against a mock provider. Before real traffic: a real Azure key and endpoint (module R1) to verify deployment names and prices; Redis with persistence (AOF); a real payment provider (the billing uses a dummy one; Razorpay is on hold); the operator app on its own host name behind a VPN or IP allow-list; a CI secret `SUPABASE_DB_URL_TEST` for the RLS job; rotating any key that was ever pasted into chat.
