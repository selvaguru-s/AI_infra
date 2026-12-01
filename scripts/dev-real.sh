#!/usr/bin/env bash
# Real-Azure test mode for the running dev stack (start it first with scripts/dev-up.sh). Cheap on purpose:
#   * replaces ONLY the gateway on :8086 with one that talks to your real Azure resource (R1_AZURE_BASE_URL / R1_AZURE_KEY in .env, never printed)
#   * stops the workers that call models on their own: monitorworker (judges live traffic) and evalworker (runs queued evaluations)
#   * switches off the use-case labelling, which would call an embedding model you have not deployed
# Only the models you deployed on that resource work (today: gpt-6-sol); any other model name answers an error from Azure.
# The security sidecar (mock mode unless dev-up was started with GUARD_MODE=onnx) is reused, so the guardrails keep working.
# Go back to the mock with scripts/dev-up.sh (restarts everything on the mock).
set -euo pipefail
. "$(dirname "$0")/paths.sh"
: "${R1_AZURE_BASE_URL:?set R1_AZURE_BASE_URL in .env}" "${R1_AZURE_KEY:?set R1_AZURE_KEY in .env}"
[ -x /tmp/gw-dev/gateway ] || { echo "Start the stack first: scripts/dev-up.sh"; exit 1; }
pkill -x monitorworker 2>/dev/null || true
pkill -x evalworker 2>/dev/null || true
pkill -x gateway 2>/dev/null || true
for _ in $(seq 1 20); do ss -ltn | grep -q ":8086 " || break; sleep 0.3; done
# the security sidecar dev-up started (Phase 4, G6): without its address the model guardrails (prompt injection, harmful content, names) cannot run, and a guardrail
# that refuses or fails closed would turn every request into "could not be checked"
GUARD_SIDECAR_URL=""
curl -fs -m 2 http://127.0.0.1:8095/healthz >/dev/null 2>&1 && GUARD_SIDECAR_URL=http://127.0.0.1:8095
export GUARD_SIDECAR_URL
AZURE_OPENAI_API_KEY="$R1_AZURE_KEY" AZURE_OPENAI_BASE_URL="$R1_AZURE_BASE_URL" \
  AZURE_EASTUS2_API_KEY=unused AZURE_EASTUS2_BASE_URL=http://127.0.0.1:9 \
  USECASE_ENABLED=0 SEMANTIC_CACHE_TIMEOUT_MS=2000 CLICKHOUSE_URL=http://localhost:8123 BILLING_DUMMY_SECRET=${BILLING_DUMMY_SECRET:-dev-dummy-secret} \
  DASHBOARD_URL=http://localhost:3000 GATEWAY_ADDR=:8086 PROMPT_LABEL_TTL_SECONDS=3 \
  setsid /tmp/gw-dev/gateway >/tmp/gw-dev/gateway-real.log 2>&1 &
echo $! >>/tmp/gw-dev/pids
for _ in $(seq 1 40); do curl -fs localhost:8086/readyz >/dev/null 2>&1 && break; sleep 0.5; done
curl -fs localhost:8086/readyz >/dev/null && echo "Gateway :8086 now talks to your REAL Azure resource (log: /tmp/gw-dev/gateway-real.log)." || { echo "Gateway did not become ready, see /tmp/gw-dev/gateway-real.log"; exit 1; }
echo "Stopped: monitorworker, evalworker (they would spend on their own). Use the model gpt-6-sol only."
