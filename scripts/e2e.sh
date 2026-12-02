#!/usr/bin/env bash
# Full local end-to-end test: mock LLM upstream + gateway + official OpenAI SDK, against the Supabase in .env.
# No provider API keys needed. Creates a dev key (real row) via scripts/dev-key.sh.
set -euo pipefail
. "$(dirname "$0")/paths.sh"
# wait until the gateways on the given ports answer /healthz (a gateway loads its catalog from the hosted Supabase on start: a fixed sleep is not enough on a slow day)
wait_up() { for port in "$@"; do for _ in $(seq 1 120); do curl -fs "http://localhost:$port/healthz" >/dev/null 2>&1 && continue 2; sleep 0.5; done; echo "gateway on :$port did not start in 60 s"; exit 1; done; }
VENV=$E2E_DIR/.venv
# Azure-only pivot (plan 2026-11-22): a suite that tests a removed provider, or a cross-provider behaviour that needs a second Azure resource, is PARKED, not weakened:
# it prints this line and is skipped until the named module deletes it or rewrites it.
parked() { echo "PARKED: $1 (until module $2)"; }
[ -d $VENV ] || { python3 -m venv $VENV && $VENV/bin/pip install -q -r $E2E_DIR/requirements.txt; }
redis-cli ping >/dev/null 2>&1 || redis-server --daemonize yes >/dev/null
(cd "$GATEWAY_DIR" && go build -o /tmp/gateway-bin . && go build -o /tmp/mockllm-bin ./cmd/mockllm && go build -o /tmp/evalworker-bin ./cmd/evalworker && go build -o /tmp/shadowworker-bin ./cmd/shadowworker && go build -o /tmp/logworker-bin ./cmd/logworker && go build -o /tmp/alertworker-bin ./cmd/alertworker && go build -o /tmp/statusworker-bin ./cmd/statusworker && go build -o /tmp/billingworker-bin ./cmd/billingworker && go build -o /tmp/evalworker-bin ./cmd/evalworker && go build -o /tmp/monitorworker-bin ./cmd/monitorworker && go build -o /tmp/scoreworker-bin ./cmd/scoreworker && go build -o /tmp/suggestionworker-bin ./cmd/suggestionworker && go build -o /tmp/collectorworker-bin ./cmd/collectorworker && go build -o /tmp/securityworker-bin ./cmd/securityworker && go build -o /tmp/securityjudgeworker-bin ./cmd/securityjudgeworker && go build -o /tmp/guardcheck-bin ./cmd/guardcheck && go build -o /tmp/builderworker-bin ./cmd/builderworker)
pkill -x gateway-bin 2>/dev/null || true; pkill -x mockllm-bin 2>/dev/null || true
rm -f /tmp/otlp-e2e.jsonl
pkill -f otlp_collector.py 2>/dev/null || true
$VENV/bin/python $E2E_DIR/otlp_collector.py 4318 /tmp/otlp-e2e.jsonl >/tmp/otlp-collector.log 2>&1 &
trap 'set +e; [ -f /tmp/guard-e2e-gw.pid ] && kill $(cat /tmp/guard-e2e-gw.pid) 2>/dev/null; pkill -x gateway-bin 2>/dev/null; pkill -x mockllm-bin 2>/dev/null; pkill -f otlp_collector.py 2>/dev/null; $VENV/bin/python $E2E_DIR/a1_fixture.py delete >/dev/null 2>&1; $VENV/bin/python $E2E_DIR/selfhost_e2e.py delete >/dev/null 2>&1; $VENV/bin/python $E2E_DIR/own_model_gate_e2e.py delete >/dev/null 2>&1' EXIT
MOCK_ADDR=:9001 /tmp/mockllm-bin >/tmp/mockllm.log 2>&1 &
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001 OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 /tmp/gateway-bin >/tmp/gateway.log 2>&1 &
sleep 2.5
wait_up 8080
export GATEWAY_KEY=$("$SCRIPTS_DIR/dev-key.sh")
$VENV/bin/python $E2E_DIR/openai_sdk.py
$VENV/bin/python $E2E_DIR/cross_format.py
$VENV/bin/python $E2E_DIR/stream_cross.py
$VENV/bin/python $E2E_DIR/endpoints_e2e.py

# Thin AI SDK provider (S1): the Vercel AI SDK talks to this gateway only through packages/ai-sdk-provider.
(cd "$ROOT/packages/ai-sdk-provider" && GATEWAY_BASE_URL=http://localhost:8080 GATEWAY_API_KEY="$GATEWAY_KEY" npx vitest run e2e)

# Availability (H1): two gateways behind one front door: /readyz, graceful drain on SIGTERM, a hard kill, no sticky state (starts its own gateways on :8111/:8112 and a front door on :8113).
GATEWAY_BIN=/tmp/gateway-bin $VENV/bin/python $E2E_DIR/h1_e2e.py

# Azure: a second gateway that has ONLY Azure credentials (so OpenAI models must route to azure-openai),
# once with the v1 API and once with the classic api-version API.
for spec in "8081:" "8082:2024-10-21"; do
  port=${spec%%:*}; ver=${spec#*:}
  GATEWAY_ADDR=:$port AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001 AZURE_OPENAI_API_VERSION=$ver /tmp/gateway-bin >/tmp/gateway-azure-$port.log 2>&1 &
done
sleep 2
wait_up 8081 8082
GATEWAY_URL=http://localhost:8081 AZURE_MODE=v1 $VENV/bin/python $E2E_DIR/azure_e2e.py
GATEWAY_URL=http://localhost:8082 AZURE_MODE=classic $VENV/bin/python $E2E_DIR/azure_e2e.py

# Failover / circuit breaker across two Azure resources (module A1). The catalog fixture adds a second resource (azure-eastus2) and models with a route on each
# (deleted again below and on exit). Resource A (azure-openai) points at a DEAD mock (always 500), resource B (azure-eastus2) at the healthy one.
$VENV/bin/python $E2E_DIR/a1_fixture.py create
MOCK_ADDR=:9002 MOCK_FAIL=500 /tmp/mockllm-bin >/tmp/mockllm-dead.log 2>&1 &
MOCK_ADDR=:9003 MOCK_FAIL=429 /tmp/mockllm-bin >/tmp/mockllm-429.log 2>&1 &
GATEWAY_ADDR=:8083 BREAKER_OPEN_SECONDS=3 AZURE_EASTUS2_API_KEY=mock AZURE_EASTUS2_BASE_URL=http://127.0.0.1:9001 \
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9002 /tmp/gateway-bin >/tmp/gateway-failover.log 2>&1 &
GATEWAY_ADDR=:8084 AZURE_EASTUS2_API_KEY=mock AZURE_EASTUS2_BASE_URL=http://127.0.0.1:9002 \
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9002 /tmp/gateway-bin >/tmp/gateway-alldown.log 2>&1 &
GATEWAY_ADDR=:8085 AZURE_EASTUS2_API_KEY=mock AZURE_EASTUS2_BASE_URL=http://127.0.0.1:9003 \
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9003 /tmp/gateway-bin >/tmp/gateway-429.log 2>&1 &
sleep 2
wait_up 8083 8084 8085
GATEWAY_URL=http://localhost:8083 DEAD_STATS=http://127.0.0.1:9002 ALLDOWN_URL=http://localhost:8084 RATELIMIT_URL=http://localhost:8085 BREAKER_OPEN_SECONDS=3 \
  $VENV/bin/python $E2E_DIR/failover_e2e.py

# Azure as the main provider: a gateway whose first Azure resource is the DEAD mock (the second one healthy) proves the fallback.
GATEWAY_ADDR=:8088 AZURE_EASTUS2_API_KEY=mock AZURE_EASTUS2_BASE_URL=http://127.0.0.1:9001 \
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9002 /tmp/gateway-bin >/tmp/gateway-azure-down.log 2>&1 &
sleep 2
wait_up 8088
GATEWAY_URL=http://localhost:8080 AZURE_DOWN_URL=http://localhost:8088 $VENV/bin/python $E2E_DIR/azure_catalog_e2e.py


# Provider pin (catalog admin, session D): "provider/model" or X-Gateway-Provider picks which Azure resource serves a model; failover stays inside it.
# :8098 both resources healthy; :8096 resource A dead (the failover mock :9002), resource B healthy. Uses the a1 catalog fixture created above.
GATEWAY_ADDR=:8098 AZURE_EASTUS2_API_KEY=mock AZURE_EASTUS2_BASE_URL=http://127.0.0.1:9001 \
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001 /tmp/gateway-bin >/tmp/gateway-pin.log 2>&1 &
GATEWAY_ADDR=:8096 AZURE_EASTUS2_API_KEY=mock AZURE_EASTUS2_BASE_URL=http://127.0.0.1:9001 \
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9002 /tmp/gateway-bin >/tmp/gateway-pin-failover.log 2>&1 &
sleep 2
wait_up 8098 8096
GATEWAY_URL=http://localhost:8098 PIN_FAILOVER_URL=http://localhost:8096 $VENV/bin/python $E2E_DIR/provider_pin_e2e.py

# Model kinds (C3a): the image fixture model (kind image) is listed with its kind and refused on every endpoint with a clear 400. Uses the gateway started above, after the fixture rows exist.
GATEWAY_URL=http://localhost:8098 $VENV/bin/python $E2E_DIR/kind_e2e.py

# Catalog admin (session B): what a platform admin does through the admin functions reaches a real gateway (1 s catalog refresh).
# The test adds the Azure resource azure-e2eadmin at run time (a provider row with adapter azure): this gateway has its key and endpoint in the environment, but the row
# does not exist when it starts, so serving from it proves a new resource is registered without a restart.
GATEWAY_ADDR=:8101 CATALOG_REFRESH_SECONDS=1 AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001 AZURE_E2EADMIN_API_KEY=mock AZURE_E2EADMIN_BASE_URL=http://127.0.0.1:9001 /tmp/gateway-bin >/tmp/gateway-catalogadmin.log 2>&1 &
sleep 2
wait_up 8101
GATEWAY_URL=http://localhost:8101 $VENV/bin/python $E2E_DIR/catalog_admin_e2e.py

# BYOK + access modes against the REAL Supabase (Auth, Vault, RLS) with 1s key/credential cache TTLs.
# the security sidecar in MOCK mode for the model guardrails (Phase 4, G6/G7): skipped without guard/.venv (then security_e2e.py skips its injection checks)
GUARD_URL=""
if [ -x "$ROOT/guard/.venv/bin/python" ]; then
  (cd "$ROOT/guard" && GUARD_MODE=mock GUARD_PORT=8095 .venv/bin/python -m sidecar >/tmp/guard-e2e-gw.log 2>&1 & echo $! >/tmp/guard-e2e-gw.pid)
  GUARD_URL=http://127.0.0.1:8095
fi
SEMANTIC_CACHE_TIMEOUT_MS=3000 CLICKHOUSE_URL=http://localhost:8123 BILLING_DUMMY_SECRET=e2e-dummy-secret DASHBOARD_URL=http://localhost:3000 GATEWAY_ADDR=:8086 KEY_CACHE_TTL_SECONDS=1 AUTO_SCORE_TTL_SECONDS=1 PROMPT_LABEL_TTL_SECONDS=1 CRED_CACHE_TTL_SECONDS=1 GUARD_SIDECAR_URL=$GUARD_URL \
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001 OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 /tmp/gateway-bin >/tmp/gateway-byok.log 2>&1 &
sleep 2
wait_up 8086
parked byok_e2e.py Z5b

# Key limits (1.15) against real Supabase + real Redis. A second gateway trusts loopback as a proxy (X-Forwarded-For).
GATEWAY_ADDR=:8087 TRUSTED_PROXY_CIDRS=127.0.0.0/8,::1/128 KEY_CACHE_TTL_SECONDS=1 CRED_CACHE_TTL_SECONDS=1 \
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001 /tmp/gateway-bin >/tmp/gateway-proxy.log 2>&1 &
sleep 2
wait_up 8087
GATEWAY_URL=http://localhost:8086 PROXY_GATEWAY_URL=http://localhost:8087 $VENV/bin/python $E2E_DIR/limits_e2e.py

# Budgets (1.16) against real Supabase + real Redis.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/budget_e2e.py

# Exact cache (1.17) against real Supabase + real Redis.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/cache_e2e.py

# Request logging (1.18): gateway -> Redis stream -> worker -> real Supabase table.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/logging_e2e.py

# ClickHouse pipeline (2.1): skipped automatically when ClickHouse is not running (make ch-up).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/clickhouse_e2e.py

# Training-data collection (Phase 5, F3): switch on -> background masked samples -> Redis -> collectorworker -> ClickHouse (skipped without ClickHouse).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/collect_e2e.py

# Deleting collected training data (Phase 5, F4): gateway endpoint + real role check + real ClickHouse (skipped without ClickHouse).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/training_delete_e2e.py

# Training-dataset builder (Phase 5, F5): queued build -> builderworker -> a cleaned, balanced dataset version with a health report (skipped without ClickHouse).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/dataset_build_e2e.py

# Better answers (Phase 5, F6): a build rewrites weak answers with an allowed teacher model through the gateway, within the customer's budget cap (skipped without ClickHouse).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/relabel_e2e.py

# Own-model requests (Phase 5, F8): customer submits, operator quotes and moves it, the status machine refuses illegal moves, another org sees nothing.
$VENV/bin/python $E2E_DIR/own_model_e2e.py

# Self-hosted (vLLM) provider (F11): a customer's PRIVATE model served by a selfhost provider (a second mock on :9014, Bearer auth). `create` adds the provider and
# the model BEFORE the gateway that uses them starts (a gateway registers providers at start); `delete` removes them again (and on exit).
$VENV/bin/python $E2E_DIR/selfhost_e2e.py create
MOCK_ADDR=:9014 /tmp/mockllm-bin >/tmp/mockllm-selfhost.log 2>&1 &
GATEWAY_ADDR=:8099 KEY_CACHE_TTL_SECONDS=1 CRED_CACHE_TTL_SECONDS=1 CATALOG_REFRESH_SECONDS=1 AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001 \
  SELFHOST_MOCK_API_KEY=key-vllm1 SELFHOST_MOCK_BASE_URL=http://127.0.0.1:9014 /tmp/gateway-bin >/tmp/gateway-selfhost.log 2>&1 &
sleep 2
# a second gateway whose self-hosted server is dead (always 500): the own model falls back to the public model it replaces
MOCK_ADDR=:9015 MOCK_FAIL=500 /tmp/mockllm-bin >/tmp/mockllm-selfhost-dead.log 2>&1 &
GATEWAY_ADDR=:8100 KEY_CACHE_TTL_SECONDS=1 CRED_CACHE_TTL_SECONDS=1 CATALOG_REFRESH_SECONDS=1 AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001 \
  SELFHOST_MOCK_API_KEY=key-vllm1 SELFHOST_MOCK_BASE_URL=http://127.0.0.1:9015 /tmp/gateway-bin >/tmp/gateway-selfhost-dead.log 2>&1 &
sleep 2
wait_up 8099 8100
GATEWAY_URL=http://localhost:8099 GATEWAY_DEAD_URL=http://localhost:8100 MOCK_SELFHOST=http://127.0.0.1:9014 SELFHOST_KEY_TAIL=key-vllm1 $VENV/bin/python $E2E_DIR/selfhost_e2e.py
$VENV/bin/python $E2E_DIR/selfhost_e2e.py delete

# Own-model quality gate (F13): two own models on two mock servers (one answers like the model it replaces, one is weaker: MOCK_ANSWER_SUFFIX), the real eval worker
# scores them on the held-out examples with the mock judge, and the gate passes, fails and is overridden. `create` runs BEFORE the gateway starts (it registers providers at start).
$VENV/bin/python $E2E_DIR/own_model_gate_e2e.py create
MOCK_ADDR=:9016 /tmp/mockllm-bin >/tmp/mockllm-gate-good.log 2>&1 &
MOCK_ADDR=:9017 MOCK_ANSWER_SUFFIX=" [weak]" /tmp/mockllm-bin >/tmp/mockllm-gate-weak.log 2>&1 &
GATEWAY_ADDR=:8102 KEY_CACHE_TTL_SECONDS=1 CRED_CACHE_TTL_SECONDS=1 CATALOG_REFRESH_SECONDS=1 AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001 \
  SELFHOST_GATE_GOOD_API_KEY=key-good SELFHOST_GATE_GOOD_BASE_URL=http://127.0.0.1:9016 SELFHOST_GATE_WEAK_API_KEY=key-weak SELFHOST_GATE_WEAK_BASE_URL=http://127.0.0.1:9017 \
  /tmp/gateway-bin >/tmp/gateway-gate.log 2>&1 &
sleep 2
wait_up 8102
GATEWAY_URL=http://localhost:8102 EVALWORKER=/tmp/evalworker-bin SHADOWWORKER=/tmp/shadowworker-bin $VENV/bin/python $E2E_DIR/own_model_gate_e2e.py

# Intelligence foundations (3.1a + 3.1b): eval system key, new log columns, mock embeddings similarity (ClickHouse part skipped if not running).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/intel_foundations_e2e.py

# Feedback (3.2a): /v1/feedback with Redis + ClickHouse ownership checks, RLS (ClickHouse part skipped if not running).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/feedback_e2e.py

# Model selection (3.3c): agents, rules, defaults, lock over HTTP; log columns (ClickHouse part skipped if not running).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/selection_e2e.py

# Semantic cache (3.4b): rephrased questions over real pgvector; isolation; miss latency (log check skipped without ClickHouse).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/semantic_e2e.py

# Provider prompt-caching assist (3.5b): cache_control added only when the project opts in and the system prompt is long.

# Tag budgets + hourly rollups (2.2): real Supabase + Redis (+ ClickHouse if running).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/tagbudget_e2e.py

# Azure's content filter (G1): a blocked prompt is a clear 400, a filtered answer is marked, both are in the request log (real logworker + ClickHouse).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/filter_e2e.py

# Security guardrails, rule layer (Phase 4 G4): refuse, hide and watch secrets and personal data in prompts and answers; findings in ClickHouse; watching adds no latency.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/security_e2e.py
# Grey-zone second opinion (Phase 4 G18): borderline findings reach the judge worker through Redis, the mock model answers, events are stored; off by default; budget; no loop.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/security_judge_e2e.py
# Security checks not running (post-Phase-4 M1): an unavailable sidecar is visible, the coverage rule fires once and resolves, and a fail-closed refusal is not a "security spike".
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/security_unchecked_e2e.py

# The security sidecar (Phase 4, G6): the real Python sidecar in mock mode and the real Go client; fail-open/closed, circuit breaker, recovery (skipped without guard/.venv).
$VENV/bin/python $E2E_DIR/guard_sidecar_e2e.py

# The real injection model through the real sidecar (skipped without the model files: python3 guard/fetch_model.py injection)
$VENV/bin/python $E2E_DIR/guard_real_model_e2e.py

# Inline refusal of prompt injection (Phase 4, G8): its own gateway and sidecar, slowed, killed and restarted; fail open/closed, circuit breaker, latency report (skipped without guard/.venv)
GATEWAY_BIN=/tmp/gateway-bin $VENV/bin/python $E2E_DIR/guard_inline_e2e.py

# Several security sidecars and load (M8): its own gateways and sidecars on ports 8186/8187/8196/8197 (mock sidecars: failover behaviour; GUARD_LOAD_MODE=onnx measures the real model).
GATEWAY_BIN=/tmp/gateway-bin $VENV/bin/python $E2E_DIR/guard_load_e2e.py

# Prepaid credits (2.8): real Supabase ledger + RLS, Redis, the gateway and a real billing worker (1 s flush).
BILLING_FLUSH_SECONDS=1 /tmp/billingworker-bin >/tmp/billingworker.log 2>&1 &
BW=$!
BILLING_DUMMY_SECRET=e2e-dummy-secret GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/billing_e2e.py
kill $BW 2>/dev/null || true

# Stored prompts (3.7b): rendering, labels, versions, promote/rollback within one refresh, isolation by project.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/prompts_e2e.py
# 'Use in your code' snippets (I1): every dashboard snippet is generated by code-snippets.ts and RUN against the gateway (needs node, the repo's node_modules and curl)
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/snippets_e2e.py
# the qantuslab Python SDK (I4): unit tests without network, then every feature and typed error against the gateway
PYTHONPATH=$E2E_DIR/../../sdk/python/src $VENV/bin/python -m unittest discover -s $E2E_DIR/../../sdk/python/tests
# (a logworker runs meanwhile: the tags check reads the request log in ClickHouse)
WORKER_ID=sdk-e2e CLICKHOUSE_URL=http://localhost:8123 /tmp/logworker-bin >/tmp/logworker-sdk.log 2>&1 &
LW=$!
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/sdk_python_e2e.py
kill $LW 2>/dev/null || true
# the Python examples on the public docs page 'Python SDK (qantuslab)' are cut out of the page and RUN
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/docs_sdk_examples_e2e.py

# Evaluation worker (3.9b): 20 items x 2 models, cancel, crash + resume, cost cap, costs equal the request log.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/evals_e2e.py

# Quality monitors (3.10a): sampled share judged, filters, no back-fill, isolation, daily budget, no stored bodies.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/monitors_e2e.py

# Quality-drop alert (3.10b): a forced drop fires exactly one alert and resolves on recovery (real alertworker, Supabase, ClickHouse).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/quality_alerts_e2e.py
# Security-spike alert (Phase 4 G17): a surge of refused requests fires exactly one alert and resolves; watched requests and other projects do not count.
$VENV/bin/python $E2E_DIR/security_spike_alert_e2e.py
# Model scores (3.12a): the blend of tenant monitors/thumbs with the baseline, computed independently.
$VENV/bin/python $E2E_DIR/scores_e2e.py

# Use-case labels (3.11b): rules, embeddings, all three APIs, the system-prompt cache, language, difficulty, no label on failures.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/usecase_e2e.py
# A gateway for the auto-routing family (3.13 / 3.14) with EVERY provider configured: the catalog is Azure first and auto only considers models with a
# usable route, so on the BYOK gateway above (no Azure, no DeepSeek) a model like gpt-4.1 would silently drop out of the ranking.
# No CLICKHOUSE_URL on purpose: that is the router's only source of recent p95 latency, and the traffic of the scripts that ran before (slow-path tests, hundreds of
# fast requests) would change the ranking from run to run; the scripts below compute their expectations with the latency term at 0.
GATEWAY_ADDR=:8094 KEY_CACHE_TTL_SECONDS=1 AUTO_SCORE_TTL_SECONDS=1 CRED_CACHE_TTL_SECONDS=1 \
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001 /tmp/gateway-bin >/tmp/gateway-auto.log 2>&1 &
sleep 2.5
wait_up 8094
# Auto routing (3.13b): goals, limits, sticky sessions, failover to the next candidate, vision, the decision in the request log.
GATEWAY_URL=http://localhost:8094 $VENV/bin/python $E2E_DIR/auto_e2e.py

# Cascade (3.14a): the cheap model answers first; a failed check costs a second call on the strong model; calls counted at the mock.
GATEWAY_URL=http://localhost:8094 $VENV/bin/python $E2E_DIR/cascade_e2e.py

# Canary split and exploration (3.14b): ~10% of 1,000 requests use a split rule, opt-in exploration of the runner-up, tags in ClickHouse.
GATEWAY_URL=http://localhost:8094 $VENV/bin/python $E2E_DIR/experiment_e2e.py

# Weekly model suggestions (3.14b-2): the real worker over seeded traffic and scores; saving equals an independent computation; statuses survive reruns.
$VENV/bin/python $E2E_DIR/suggestions_e2e.py

# Suggestion alert (3.14b-2): real alertworker + Supabase + signed webhook: one alert per batch, resolves when the suggestions are looked at.
$VENV/bin/python $E2E_DIR/suggestion_alert_e2e.py

# Logs (2.3): body-storage switch + retention job (skipped when ClickHouse is not running).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/logs_e2e.py

# Alerts (2.5): real worker, Supabase, ClickHouse, Redis and a local webhook receiver (skipped without ClickHouse).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/alerts_e2e.py

# Tracing (2.6): spans in ClickHouse + OTLP export validated by a strict collector (skipped without ClickHouse).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python $E2E_DIR/trace_e2e.py

# Status page (2.7): failing a fake provider turns it red within a minute (gateway :8083: azure-openai is a dead mock, azure-eastus2 healthy; skipped without ClickHouse).
GATEWAY_URL=http://localhost:8086 FAILING_URL=http://localhost:8083 $VENV/bin/python $E2E_DIR/status_e2e.py
$VENV/bin/python $E2E_DIR/a1_fixture.py delete   # the two-resource catalog rows are not needed any more (also removed on exit)
