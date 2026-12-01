# Where things live comes from scripts/paths.sh (one place, overridable: REPOS_DIR or single *_DIR variables, see that file).
$(foreach v,ROOT SCRIPTS_DIR DASHBOARD_DIR ADMIN_DIR GATEWAY_DIR SUPABASE_DIR INFRA_DIR E2E_DIR ENV_FILE,$(eval $(v) := $(shell ./scripts/paths.sh --get $(v))))
LOAD_ENV = set -a; [ -f "$(ENV_FILE)" ] && . "$(ENV_FILE)"; set +a
.PHONY: up down test test-go db-migrate test-rls test-rls-selftest db-seed e2e training-test guard-setup guard-test guard-run retrain-test
up:            ## local Redis + gateway (Supabase is hosted; reads .env)
	@redis-cli ping >/dev/null 2>&1 || redis-server --daemonize yes >/dev/null
	@($(LOAD_ENV); cd $(GATEWAY_DIR) && go build -o /tmp/gateway-bin . && /tmp/gateway-bin >/tmp/gateway.log 2>&1 &) ; sleep 2
down:
	-pkill -x gateway-bin ; redis-cli shutdown nosave
test: test-go
test-go:
	cd $(GATEWAY_DIR) && go vet ./... && go test ./...

db-migrate:
	$(SCRIPTS_DIR)/migrate.sh
test-rls:
	$(SCRIPTS_DIR)/test-rls.sh
test-rls-selftest:
	$(SCRIPTS_DIR)/test-rls.sh --selftest

# Security sidecar (Phase 4, G6): small classifiers behind one HTTP call. guard-setup makes guard/.venv (FastAPI, uvicorn; the real-model
# packages arrive with G7); guard-test needs no network and no model weights; guard-run starts it in mock mode on 127.0.0.1:8095.
guard-setup:
	python3 -m venv guard/.venv && guard/.venv/bin/pip install --quiet --disable-pip-version-check -r guard/requirements-dev.txt
guard-test:
	@test -x guard/.venv/bin/python || { echo "guard/.venv is missing: run make guard-setup first"; exit 1; }
	cd guard && .venv/bin/python -m unittest discover -s tests -t . -v
guard-run:
	@test -x guard/.venv/bin/python || { echo "guard/.venv is missing: run make guard-setup first"; exit 1; }
	cd guard && GUARD_MODE=$${GUARD_MODE:-mock} .venv/bin/python -m sidecar

# Retraining pipeline for the security detectors (Phase 4, G19): export labelled examples from the review labels and evaluate a detector (no training, no network, standard library only).
retrain-test:
	cd guard && python3 -W error::ResourceWarning -m unittest discover -s retrain/tests -t . -v

# Training kit (Phase 5, F17): the data, settings and plan checks. Python standard library only, no GPU.
training-test:
	cd training && python3 -m unittest discover -s tests -t . -v

db-seed:
	$(SCRIPTS_DIR)/seed-catalog.sh

e2e:
	$(SCRIPTS_DIR)/e2e.sh

# Dashboard (module 1.19): unit tests, typecheck, and the real-browser UI test against the Supabase in .env.
dashboard-test:
	cd $(DASHBOARD_DIR) && npx tsc --noEmit && npx vitest run

dashboard-e2e:
	@$(LOAD_ENV); cd $(DASHBOARD_DIR) && NEXT_PUBLIC_SUPABASE_URL=$$SUPABASE_URL NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=$$SUPABASE_PUBLISHABLE_KEY npx next build >/dev/null && BILLING_DUMMY_SECRET=$${BILLING_DUMMY_SECRET:-dev-dummy-secret} NEXT_PUBLIC_SUPABASE_URL=$$SUPABASE_URL NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=$$SUPABASE_PUBLISHABLE_KEY npx playwright test

# Operator admin app (admin/, port 3100): unit tests, typecheck, and the real-browser UI test against the Supabase in .env.
admin-test:
	cd $(ADMIN_DIR) && npx tsc --noEmit && npx vitest run

admin-e2e:
	@$(LOAD_ENV); cd $(ADMIN_DIR) && NEXT_PUBLIC_SUPABASE_URL=$$SUPABASE_URL NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=$$SUPABASE_PUBLISHABLE_KEY npx next build >/dev/null && NEXT_PUBLIC_SUPABASE_URL=$$SUPABASE_URL NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=$$SUPABASE_PUBLISHABLE_KEY npx playwright test

dev-up:
	$(SCRIPTS_DIR)/dev-up.sh

seed-demo:  ## fill the demo org with example data (needs make dev-up for ClickHouse)
	$(SCRIPTS_DIR)/seed-demo.sh

dev-down:
	$(SCRIPTS_DIR)/dev-down.sh

# ClickHouse (module 2.1). Needs the binary at infra/clickhouse/clickhouse (not in git).
ch-up:
	$(SCRIPTS_DIR)/ch-up.sh
ch-down:
	$(SCRIPTS_DIR)/ch-down.sh
test-ch:
	cd $(GATEWAY_DIR) && CLICKHOUSE_TEST_URL=$${CLICKHOUSE_URL:-http://localhost:8123} go test -race -run "ClickHouse|Retention" -v ./internal/reqlog

ch-rollups-rebuild:
	$(SCRIPTS_DIR)/ch-rebuild-rollups.sh

# Backfill Postgres rows into ClickHouse, then rebuild the hourly rollups (always together)
ch-backfill:
	cd $(GATEWAY_DIR) && go build -o /tmp/logworker-bin ./cmd/logworker
	@$(LOAD_ENV); CLICKHOUSE_URL=$${CLICKHOUSE_URL:-http://localhost:8123} /tmp/logworker-bin backfill
	$(SCRIPTS_DIR)/ch-rebuild-rollups.sh

# Apply per-org log retention (run daily, e.g. from cron): deletes request rows and bodies older than each org retention_days
ch-retention:
	@$(LOAD_ENV); cd $(GATEWAY_DIR) && go build -o /tmp/logworker-bin ./cmd/logworker && CLICKHOUSE_URL=$${CLICKHOUSE_URL:-http://localhost:8123} /tmp/logworker-bin retention

# Alert worker: one evaluation + delivery cycle (cron) or `make alerts-run` to keep it running
alerts-once:
	@$(LOAD_ENV); cd $(GATEWAY_DIR) && go build -o /tmp/alertworker-bin ./cmd/alertworker && REDIS_URL=$${REDIS_URL:-redis://localhost:6379} CLICKHOUSE_URL=$${CLICKHOUSE_URL:-http://localhost:8123} /tmp/alertworker-bin once

# Roadmap 2.6 check: a trace through the real gateway is visible in a real Jaeger (needs make dev-up)
test-jaeger:
	@$(LOAD_ENV); $(E2E_DIR)/.venv/bin/python $(E2E_DIR)/jaeger_check.py
