#!/usr/bin/env bash
# Starts the whole product locally (mock LLM, no real provider keys): Redis, mock LLM :9001, gateway :8086,
# log worker, dashboard :3000, operator admin app :3100. Logs in /tmp/gw-dev/. Stop with "$SCRIPTS_DIR/dev-down.sh".
set -euo pipefail
. "$(dirname "$0")/paths.sh"
mkdir -p /tmp/gw-dev
redis-cli ping >/dev/null 2>&1 || redis-server --daemonize yes >/dev/null
"$SCRIPTS_DIR/dev-down.sh" >/dev/null 2>&1 || true
(cd "$GATEWAY_DIR" && go build -o /tmp/gw-dev/statusworker ./cmd/statusworker && go build -o /tmp/gw-dev/gateway . && go build -o /tmp/gw-dev/mockllm ./cmd/mockllm && go build -o /tmp/gw-dev/shadowworker ./cmd/shadowworker && go build -o /tmp/gw-dev/logworker ./cmd/logworker && go build -o /tmp/gw-dev/alertworker ./cmd/alertworker && go build -o /tmp/gw-dev/billingworker ./cmd/billingworker && go build -o /tmp/gw-dev/evalworker ./cmd/evalworker && go build -o /tmp/gw-dev/monitorworker ./cmd/monitorworker && go build -o /tmp/gw-dev/scoreworker ./cmd/scoreworker && go build -o /tmp/gw-dev/collectorworker ./cmd/collectorworker && go build -o /tmp/gw-dev/securityworker ./cmd/securityworker && go build -o /tmp/gw-dev/builderworker ./cmd/builderworker)
# Jaeger (module 2.6): local trace backend, UI http://localhost:16686, OTLP intake on :4318 (started if the binary is installed)
if [ -x "$INFRA_DIR/jaeger/bin/jaeger" ]; then
  (cd "$INFRA_DIR/jaeger" && setsid ./bin/jaeger >/tmp/gw-dev/jaeger.log 2>&1 & echo $! >>/tmp/gw-dev/pids)
  export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
fi
MOCK_ADDR=:9001 /tmp/gw-dev/mockllm >/tmp/gw-dev/mock.log 2>&1 & echo $! >/tmp/gw-dev/pids
# the security sidecar (Phase 4, G6) in MOCK mode (GUARD_MODE=onnx runs the real injection model, G7: python3 guard/fetch_model.py injection first). Skipped when guard/.venv does not exist (make guard-setup) or GUARD_SIDECAR=off.
if [ "${GUARD_SIDECAR:-on}" != "off" ] && [ -x "$GUARD_DIR/.venv/bin/python" ]; then
  (cd "$GUARD_DIR" && GUARD_MODE=${GUARD_MODE:-mock} GUARD_PORT=8095 .venv/bin/python -m sidecar >/tmp/gw-dev/guard.log 2>&1 & echo $! >>/tmp/gw-dev/pids)
  export GUARD_SIDECAR_URL=http://127.0.0.1:8095
fi
# a second mock plays a self-hosted vLLM server (Bearer key, /v1 paths) for customers' own models: provider id selfhost-mock
MOCK_ADDR=:9014 /tmp/gw-dev/mockllm >/tmp/gw-dev/mock-selfhost.log 2>&1 & echo $! >>/tmp/gw-dev/pids
# a stand-in for the Hugging Face dataset list (F23, public dataset suggestions); the dashboard below is pointed at it with HF_HUB_URL
MOCK_HF_PORT=9015 node "$SCRIPTS_DIR/mock-hf.mjs" >/tmp/gw-dev/mock-hf.log 2>&1 & echo $! >>/tmp/gw-dev/pids
 SELFHOST_MOCK_API_KEY=mock SELFHOST_MOCK_BASE_URL=http://127.0.0.1:9014 AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001 AZURE_EASTUS2_API_KEY=mock AZURE_EASTUS2_BASE_URL=http://127.0.0.1:9001 \
 SEMANTIC_CACHE_TIMEOUT_MS=${SEMANTIC_CACHE_TIMEOUT_MS:-2000} CLICKHOUSE_URL=http://localhost:8123 BILLING_DUMMY_SECRET=${BILLING_DUMMY_SECRET:-dev-dummy-secret} DASHBOARD_URL=http://localhost:3000 GATEWAY_ADDR=:8086 PROMPT_LABEL_TTL_SECONDS=${PROMPT_LABEL_TTL_SECONDS:-3} /tmp/gw-dev/gateway >/tmp/gw-dev/gateway.log 2>&1 & echo $! >>/tmp/gw-dev/pids
/tmp/gw-dev/logworker >/tmp/gw-dev/logworker.log 2>&1 & echo $! >>/tmp/gw-dev/pids
# ClickHouse request log (module 2.1): started if the binary exists; its own worker (own consumer group) writes there
if [ -x "$INFRA_DIR/clickhouse/clickhouse" ]; then
  "$SCRIPTS_DIR/ch-up.sh" >/tmp/gw-dev/clickhouse.out 2>&1 && CLICKHOUSE_URL=http://localhost:8123 WORKER_ID=ch /tmp/gw-dev/logworker >/tmp/gw-dev/logworker-ch.log 2>&1 & echo $! >>/tmp/gw-dev/pids
  # security events (Phase 4, G4): what the guardrails found -> ClickHouse security_events
  (while ! curl -s -m 1 http://localhost:8123/ping >/dev/null; do sleep 1; done; CLICKHOUSE_URL=http://localhost:8123 WORKER_ID=ch /tmp/gw-dev/securityworker >/tmp/gw-dev/securityworker.log 2>&1 & echo $! >>/tmp/gw-dev/pids) &
  # training-data collector (Phase 5, F3): masked samples of projects that switched collection on -> ClickHouse
  (while ! curl -s -m 1 http://localhost:8123/ping >/dev/null; do sleep 1; done; CLICKHOUSE_URL=http://localhost:8123 WORKER_ID=ch /tmp/gw-dev/collectorworker >/tmp/gw-dev/collectorworker.log 2>&1 & echo $! >>/tmp/gw-dev/pids) &
  (while ! curl -s -m 1 http://localhost:8123/ping >/dev/null; do sleep 1; done; CLICKHOUSE_URL=http://localhost:8123 GATEWAY_URL=http://localhost:8086 /tmp/gw-dev/shadowworker >/tmp/gw-dev/shadowworker.log 2>&1 & echo $! >>/tmp/gw-dev/pids) &
  # training-dataset builder (Phase 5, F5): "Build training dataset" in the dashboard -> a new dataset version with a health report
  (while ! curl -s -m 1 http://localhost:8123/ping >/dev/null; do sleep 1; done; CLICKHOUSE_URL=http://localhost:8123 WORKER_ID=ch /tmp/gw-dev/builderworker >/tmp/gw-dev/builderworker.log 2>&1 & echo $! >>/tmp/gw-dev/pids) &
fi
/tmp/gw-dev/billingworker >/tmp/gw-dev/billingworker.log 2>&1 & echo $! >>/tmp/gw-dev/pids
(cd "$DASHBOARD_DIR" && HF_HUB_URL=http://127.0.0.1:9015 BILLING_DUMMY_SECRET=${BILLING_DUMMY_SECRET:-dev-dummy-secret} NEXT_PUBLIC_SUPABASE_URL=$SUPABASE_URL NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=$SUPABASE_PUBLISHABLE_KEY npx next dev --turbopack -p 3000 >/tmp/gw-dev/dashboard.log 2>&1 & echo $! >>/tmp/gw-dev/pids)
# operator admin app (separate from the customer dashboard: own folder, own port, own session cookie)
(cd "$ADMIN_DIR" && GATEWAY_URL=http://localhost:8086 NEXT_PUBLIC_SUPABASE_URL=$SUPABASE_URL NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=$SUPABASE_PUBLISHABLE_KEY npx next dev --turbopack -p 3100 >/tmp/gw-dev/admin.log 2>&1 & echo $! >>/tmp/gw-dev/pids)
# status worker (module 2.7): publishes the public platform status (GET /status.json, page http://localhost:3000/status)
if [ -x "$INFRA_DIR/clickhouse/clickhouse" ]; then
  REDIS_URL=redis://localhost:6379 CLICKHOUSE_URL=http://localhost:8123 /tmp/gw-dev/statusworker >/tmp/gw-dev/statusworker.log 2>&1 & echo $! >>/tmp/gw-dev/pids
fi
# alert worker (module 2.5): evaluates rules every 60 s and delivers notifications
if [ -x "$INFRA_DIR/clickhouse/clickhouse" ]; then
  REDIS_URL=redis://localhost:6379 CLICKHOUSE_URL=http://localhost:8123 DASHBOARD_URL=http://localhost:3000 /tmp/gw-dev/alertworker >/tmp/gw-dev/alertworker.log 2>&1 & echo $! >>/tmp/gw-dev/pids
fi
# eval worker (module 3.9b): runs queued evaluation runs through the gateway
GATEWAY_URL=http://localhost:8086 /tmp/gw-dev/evalworker >/tmp/gw-dev/evalworker.log 2>&1 & echo $! >>/tmp/gw-dev/pids
# quality monitor worker (module 3.10a): judges a sample of live traffic (needs ClickHouse)
if [ -x "$INFRA_DIR/clickhouse/clickhouse" ]; then
  GATEWAY_URL=http://localhost:8086 CLICKHOUSE_URL=http://localhost:8123 /tmp/gw-dev/monitorworker >/tmp/gw-dev/monitorworker.log 2>&1 & echo $! >>/tmp/gw-dev/pids
fi
# score worker (module 3.12a): hourly blend of each org's own results with the baseline (needs ClickHouse)
if [ -x "$INFRA_DIR/clickhouse/clickhouse" ]; then
  CLICKHOUSE_URL=http://localhost:8123 /tmp/gw-dev/scoreworker >/tmp/gw-dev/scoreworker.log 2>&1 & echo $! >>/tmp/gw-dev/pids
fi
for i in $(seq 1 40); do curl -fs localhost:3000/login >/dev/null 2>&1 && break; sleep 1; done
echo "Dashboard: http://localhost:3000   (login: dash-owner@gateway.local / E2e-Passw0rd-fixed-9x)"
for i in $(seq 1 40); do curl -fs localhost:3100/login >/dev/null 2>&1 && break; sleep 1; done
echo "Operator:  http://localhost:3100   (operator accounts: scripts/operator.sh add|list|remove)"
echo "Gateway:   http://localhost:8086/v1   Mock LLM: :9001   Logs: /tmp/gw-dev/"
