.PHONY: up down test test-go test-ml db-migrate test-rls test-rls-selftest db-seed e2e
up:            ## local Redis + gateway + ml (Supabase is hosted; reads .env)
	@redis-cli ping >/dev/null 2>&1 || redis-server --daemonize yes >/dev/null
	@(set -a; . ./.env; set +a; cd gateway && go build -o /tmp/gateway-bin . && /tmp/gateway-bin >/tmp/gateway.log 2>&1 &) ; (cd ml && .venv/bin/uvicorn main:app --port 8000 &) ; sleep 2
down:
	-pkill -x gateway-bin ; pkill -f "uvicorn main:app" ; redis-cli shutdown nosave
test: test-go test-ml
test-go:
	cd gateway && go vet ./... && go test ./...
test-ml:
	cd ml && .venv/bin/pytest -q

db-migrate:
	./scripts/migrate.sh
test-rls:
	./scripts/test-rls.sh
test-rls-selftest:
	./scripts/test-rls.sh --selftest

db-seed:
	./scripts/seed-catalog.sh

e2e:
	./scripts/e2e.sh

# Dashboard (module 1.19): unit tests, typecheck, and the real-browser UI test against the Supabase in .env.
dashboard-test:
	cd dashboard && npx tsc --noEmit && npx vitest run

dashboard-e2e:
	@set -a; . ./.env; set +a; cd dashboard && NEXT_PUBLIC_SUPABASE_URL=$$SUPABASE_URL NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=$$SUPABASE_PUBLISHABLE_KEY npx next build >/dev/null && BILLING_DUMMY_SECRET=$${BILLING_DUMMY_SECRET:-dev-dummy-secret} NEXT_PUBLIC_SUPABASE_URL=$$SUPABASE_URL NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=$$SUPABASE_PUBLISHABLE_KEY npx playwright test

# Operator admin app (admin/, port 3100): unit tests, typecheck, and the real-browser UI test against the Supabase in .env.
admin-test:
	cd admin && npx tsc --noEmit && npx vitest run

admin-e2e:
	@set -a; . ./.env; set +a; cd admin && NEXT_PUBLIC_SUPABASE_URL=$$SUPABASE_URL NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=$$SUPABASE_PUBLISHABLE_KEY npx next build >/dev/null && NEXT_PUBLIC_SUPABASE_URL=$$SUPABASE_URL NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=$$SUPABASE_PUBLISHABLE_KEY npx playwright test

dev-up:
	./scripts/dev-up.sh

seed-demo:  ## fill the demo org with example data (needs make dev-up for ClickHouse)
	./scripts/seed-demo.sh

dev-down:
	./scripts/dev-down.sh

# ClickHouse (module 2.1). Needs the binary at infra/clickhouse/clickhouse (not in git).
ch-up:
	./scripts/ch-up.sh
ch-down:
	./scripts/ch-down.sh
test-ch:
	cd gateway && CLICKHOUSE_TEST_URL=$${CLICKHOUSE_URL:-http://localhost:8123} go test -race -run "ClickHouse|Retention" -v ./internal/reqlog

ch-rollups-rebuild:
	./scripts/ch-rebuild-rollups.sh

# Backfill Postgres rows into ClickHouse, then rebuild the hourly rollups (always together)
ch-backfill:
	cd gateway \&\& go build -o /tmp/logworker-bin ./cmd/logworker
	@set -a; . ./.env; set +a; CLICKHOUSE_URL=$${CLICKHOUSE_URL:-http://localhost:8123} /tmp/logworker-bin backfill
	./scripts/ch-rebuild-rollups.sh

# Apply per-org log retention (run daily, e.g. from cron): deletes request rows and bodies older than each org retention_days
ch-retention:
	@set -a; . ./.env; set +a; cd gateway \&\& go build -o /tmp/logworker-bin ./cmd/logworker \&\& CLICKHOUSE_URL=$${CLICKHOUSE_URL:-http://localhost:8123} /tmp/logworker-bin retention

# Alert worker: one evaluation + delivery cycle (cron) or `make alerts-run` to keep it running
alerts-once:
	@set -a; . ./.env; set +a; cd gateway \&\& go build -o /tmp/alertworker-bin ./cmd/alertworker \&\& REDIS_URL=$${REDIS_URL:-redis://localhost:6379} CLICKHOUSE_URL=$${CLICKHOUSE_URL:-http://localhost:8123} /tmp/alertworker-bin once

# Roadmap 2.6 check: a trace through the real gateway is visible in a real Jaeger (needs make dev-up)
test-jaeger:
	@set -a; . ./.env; set +a; tests/e2e/.venv/bin/python tests/e2e/jaeger_check.py
