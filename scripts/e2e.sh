#!/usr/bin/env bash
# Full local end-to-end test: mock LLM upstream + gateway + official OpenAI SDK, against the Supabase in .env.
# No provider API keys needed. Creates a dev key (real row) via scripts/dev-key.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && { set -a; . ./.env; set +a; }
# wait until the gateways on the given ports answer /healthz (a gateway loads its catalog from the hosted Supabase on start: a fixed sleep is not enough on a slow day)
wait_up() { for port in "$@"; do for _ in $(seq 1 120); do curl -fs "http://localhost:$port/healthz" >/dev/null 2>&1 && continue 2; sleep 0.5; done; echo "gateway on :$port did not start in 60 s"; exit 1; done; }
VENV=tests/e2e/.venv
[ -d $VENV ] || { python3 -m venv $VENV && $VENV/bin/pip install -q -r tests/e2e/requirements.txt; }
redis-cli ping >/dev/null 2>&1 || redis-server --daemonize yes >/dev/null
(cd gateway && go build -o /tmp/gateway-bin . && go build -o /tmp/mockllm-bin ./cmd/mockllm && go build -o /tmp/logworker-bin ./cmd/logworker && go build -o /tmp/alertworker-bin ./cmd/alertworker && go build -o /tmp/statusworker-bin ./cmd/statusworker && go build -o /tmp/billingworker-bin ./cmd/billingworker && go build -o /tmp/evalworker-bin ./cmd/evalworker && go build -o /tmp/monitorworker-bin ./cmd/monitorworker && go build -o /tmp/scoreworker-bin ./cmd/scoreworker && go build -o /tmp/suggestionworker-bin ./cmd/suggestionworker)
pkill -x gateway-bin 2>/dev/null || true; pkill -x mockllm-bin 2>/dev/null || true
rm -f /tmp/otlp-e2e.jsonl
pkill -f otlp_collector.py 2>/dev/null || true
$VENV/bin/python tests/e2e/otlp_collector.py 4318 /tmp/otlp-e2e.jsonl >/tmp/otlp-collector.log 2>&1 &
trap 'pkill -x gateway-bin 2>/dev/null; pkill -x mockllm-bin 2>/dev/null; pkill -f otlp_collector.py 2>/dev/null' EXIT
MOCK_ADDR=:9001 /tmp/mockllm-bin >/tmp/mockllm.log 2>&1 &
OPENAI_API_KEY=mock OPENAI_BASE_URL=http://127.0.0.1:9001 ANTHROPIC_API_KEY=mock ANTHROPIC_BASE_URL=http://127.0.0.1:9001 \
  GOOGLE_API_KEY=mock GOOGLE_BASE_URL=http://127.0.0.1:9001 DEEPSEEK_API_KEY=mock DEEPSEEK_BASE_URL=http://127.0.0.1:9001 \
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001 OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 /tmp/gateway-bin >/tmp/gateway.log 2>&1 &
sleep 2.5
wait_up 8080
export GATEWAY_KEY=$(scripts/dev-key.sh)
$VENV/bin/python tests/e2e/openai_sdk.py
$VENV/bin/python tests/e2e/cross_format.py
$VENV/bin/python tests/e2e/stream_cross.py
$VENV/bin/python tests/e2e/providers_e2e.py
$VENV/bin/python tests/e2e/endpoints_e2e.py

# Azure: a second gateway that has ONLY Azure credentials (so OpenAI models must route to azure-openai),
# once with the v1 API and once with the classic api-version API.
for spec in "8081:" "8082:2024-10-21"; do
  port=${spec%%:*}; ver=${spec#*:}
  GATEWAY_ADDR=:$port AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001 AZURE_OPENAI_API_VERSION=$ver /tmp/gateway-bin >/tmp/gateway-azure-$port.log 2>&1 &
done
sleep 2
wait_up 8081 8082
GATEWAY_URL=http://localhost:8081 AZURE_MODE=v1 $VENV/bin/python tests/e2e/azure_e2e.py
GATEWAY_URL=http://localhost:8082 AZURE_MODE=classic $VENV/bin/python tests/e2e/azure_e2e.py

# Failover / circuit breaker: azure-openai (tried first for GPT) points at a DEAD mock (always 500), openai at the healthy one.
MOCK_ADDR=:9002 MOCK_FAIL=500 /tmp/mockllm-bin >/tmp/mockllm-dead.log 2>&1 &
MOCK_ADDR=:9003 MOCK_FAIL=429 /tmp/mockllm-bin >/tmp/mockllm-429.log 2>&1 &
GATEWAY_ADDR=:8083 BREAKER_OPEN_SECONDS=3 OPENAI_API_KEY=mock OPENAI_BASE_URL=http://127.0.0.1:9001 \
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9002 /tmp/gateway-bin >/tmp/gateway-failover.log 2>&1 &
GATEWAY_ADDR=:8084 OPENAI_API_KEY=mock OPENAI_BASE_URL=http://127.0.0.1:9002 \
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9002 /tmp/gateway-bin >/tmp/gateway-alldown.log 2>&1 &
GATEWAY_ADDR=:8085 OPENAI_API_KEY=mock OPENAI_BASE_URL=http://127.0.0.1:9003 \
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9003 /tmp/gateway-bin >/tmp/gateway-429.log 2>&1 &
sleep 2
wait_up 8083 8084 8085
GATEWAY_URL=http://localhost:8083 DEAD_STATS=http://127.0.0.1:9002 ALLDOWN_URL=http://localhost:8084 RATELIMIT_URL=http://localhost:8085 BREAKER_OPEN_SECONDS=3 \
  $VENV/bin/python tests/e2e/failover_e2e.py

# Azure as the main provider: a gateway whose Azure endpoint is the DEAD mock (OpenAI healthy) proves the fallback.
GATEWAY_ADDR=:8088 OPENAI_API_KEY=mock OPENAI_BASE_URL=http://127.0.0.1:9001 \
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9002 /tmp/gateway-bin >/tmp/gateway-azure-down.log 2>&1 &
sleep 2
wait_up 8088
GATEWAY_URL=http://localhost:8080 AZURE_DOWN_URL=http://localhost:8088 $VENV/bin/python tests/e2e/azure_catalog_e2e.py

# Amazon Bedrock (1.21c): (a) a gateway whose ONLY credential is Bedrock, (b) Anthropic + Azure dead with Bedrock healthy (failover),
# (c) Anthropic healthy and NO Bedrock credentials (the Bedrock routes must be skipped cleanly), (d) every provider healthy INCLUDING Bedrock.
# The main gateway on :8080 deliberately has NO Bedrock credentials: with them, a Claude request the mock Anthropic fails on (cross_format's 529 check)
# is rescued by the Bedrock fallback and answers 200, which is the product working but not what that error-mapping test is about.
GATEWAY_ADDR=:8095 BEDROCK_API_KEY=mock BEDROCK_BASE_URL=http://127.0.0.1:9001 /tmp/gateway-bin >/tmp/gateway-bedrock.log 2>&1 &
GATEWAY_ADDR=:8096 ANTHROPIC_API_KEY=mock ANTHROPIC_BASE_URL=http://127.0.0.1:9002 AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9002 \
  BEDROCK_API_KEY=mock BEDROCK_BASE_URL=http://127.0.0.1:9001 /tmp/gateway-bin >/tmp/gateway-bedrock-failover.log 2>&1 &
GATEWAY_ADDR=:8097 ANTHROPIC_API_KEY=mock ANTHROPIC_BASE_URL=http://127.0.0.1:9001 /tmp/gateway-bin >/tmp/gateway-bedrock-nocred.log 2>&1 &
GATEWAY_ADDR=:8098 OPENAI_API_KEY=mock OPENAI_BASE_URL=http://127.0.0.1:9001 ANTHROPIC_API_KEY=mock ANTHROPIC_BASE_URL=http://127.0.0.1:9001 GOOGLE_API_KEY=mock GOOGLE_BASE_URL=http://127.0.0.1:9001 \
  DEEPSEEK_API_KEY=mock DEEPSEEK_BASE_URL=http://127.0.0.1:9001 AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001 BEDROCK_API_KEY=mock BEDROCK_BASE_URL=http://127.0.0.1:9001 /tmp/gateway-bin >/tmp/gateway-bedrock-all.log 2>&1 &
sleep 2
wait_up 8095 8096 8097 8098
GATEWAY_URL=http://localhost:8095 $VENV/bin/python tests/e2e/bedrock_e2e.py
GATEWAY_URL=http://localhost:8098 BR_FAILOVER_URL=http://localhost:8096 BR_NOCRED_URL=http://localhost:8097 $VENV/bin/python tests/e2e/bedrock_catalog_e2e.py

# Provider pin (catalog admin, session D): "provider/model" or X-Gateway-Provider picks which provider serves a model; failover stays inside it.
GATEWAY_URL=http://localhost:8098 PIN_FAILOVER_URL=http://localhost:8096 $VENV/bin/python tests/e2e/provider_pin_e2e.py

# Platform-admin catalog check against the providers' model lists: its own mock (:9094, controlled lists) and two gateways:
# :8099 with platform keys for OpenAI, Anthropic, Google and Bedrock; :8100 where the Anthropic key is rejected and Google has no key.
MOCK_ADDR=:9094 /tmp/mockllm-bin >/tmp/mockllm-lists.log 2>&1 &
GATEWAY_ADDR=:8099 OPENAI_API_KEY=mock OPENAI_BASE_URL=http://127.0.0.1:9094 ANTHROPIC_API_KEY=mock ANTHROPIC_BASE_URL=http://127.0.0.1:9094 GOOGLE_API_KEY=mock GOOGLE_BASE_URL=http://127.0.0.1:9094 \
  BEDROCK_API_KEY=mock BEDROCK_REGION=us-east-1 BEDROCK_BASE_URL=http://127.0.0.1:9094 /tmp/gateway-bin >/tmp/gateway-catalogcheck.log 2>&1 &
GATEWAY_ADDR=:8100 OPENAI_API_KEY=mock OPENAI_BASE_URL=http://127.0.0.1:9094 ANTHROPIC_API_KEY=mock-BADKEY ANTHROPIC_BASE_URL=http://127.0.0.1:9094 \
  BEDROCK_API_KEY=mock BEDROCK_REGION=us-east-1 BEDROCK_BASE_URL=http://127.0.0.1:9094 /tmp/gateway-bin >/tmp/gateway-catalogcheck2.log 2>&1 &
sleep 2
wait_up 8099 8100
GATEWAY_URL=http://localhost:8099 STATUS_GATEWAY_URL=http://localhost:8100 MOCK_URL=http://127.0.0.1:9094 $VENV/bin/python tests/e2e/catalog_check_e2e.py

# Catalog admin (session B): what a platform admin does through the admin functions reaches a real gateway (1 s catalog refresh).
GATEWAY_ADDR=:8101 CATALOG_REFRESH_SECONDS=1 OPENAI_API_KEY=mock OPENAI_BASE_URL=http://127.0.0.1:9001 BEDROCK_API_KEY=mock BEDROCK_BASE_URL=http://127.0.0.1:9001 /tmp/gateway-bin >/tmp/gateway-catalogadmin.log 2>&1 &
sleep 2
wait_up 8101
GATEWAY_URL=http://localhost:8101 $VENV/bin/python tests/e2e/catalog_admin_e2e.py

# BYOK + access modes against the REAL Supabase (Auth, Vault, RLS) with 1s key/credential cache TTLs.
SEMANTIC_CACHE_TIMEOUT_MS=3000 CLICKHOUSE_URL=http://localhost:8123 BILLING_DUMMY_SECRET=e2e-dummy-secret DASHBOARD_URL=http://localhost:3000 GATEWAY_ADDR=:8086 KEY_CACHE_TTL_SECONDS=1 AUTO_SCORE_TTL_SECONDS=1 PROMPT_LABEL_TTL_SECONDS=1 CRED_CACHE_TTL_SECONDS=1 OPENAI_API_KEY=PLATFORM-openai-key-1111 OPENAI_BASE_URL=http://127.0.0.1:9001 BEDROCK_BASE_URL=http://127.0.0.1:9001 \
  ANTHROPIC_API_KEY=PLATFORM-anthropic-key-2222 ANTHROPIC_BASE_URL=http://127.0.0.1:9001 OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 /tmp/gateway-bin >/tmp/gateway-byok.log 2>&1 &
sleep 2
wait_up 8086
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/byok_e2e.py
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/bedrock_byok_e2e.py

# Key limits (1.15) against real Supabase + real Redis. A second gateway trusts loopback as a proxy (X-Forwarded-For).
GATEWAY_ADDR=:8087 TRUSTED_PROXY_CIDRS=127.0.0.0/8,::1/128 KEY_CACHE_TTL_SECONDS=1 CRED_CACHE_TTL_SECONDS=1 OPENAI_API_KEY=PLATFORM-openai-key-1111 OPENAI_BASE_URL=http://127.0.0.1:9001 \
  ANTHROPIC_API_KEY=PLATFORM-anthropic-key-2222 ANTHROPIC_BASE_URL=http://127.0.0.1:9001 /tmp/gateway-bin >/tmp/gateway-proxy.log 2>&1 &
sleep 2
wait_up 8087
GATEWAY_URL=http://localhost:8086 PROXY_GATEWAY_URL=http://localhost:8087 $VENV/bin/python tests/e2e/limits_e2e.py

# Budgets (1.16) against real Supabase + real Redis.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/budget_e2e.py

# Exact cache (1.17) against real Supabase + real Redis.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/cache_e2e.py

# Request logging (1.18): gateway -> Redis stream -> worker -> real Supabase table.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/logging_e2e.py

# ClickHouse pipeline (2.1): skipped automatically when ClickHouse is not running (make ch-up).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/clickhouse_e2e.py

# Intelligence foundations (3.1a + 3.1b): eval system key, new log columns, mock embeddings similarity (ClickHouse part skipped if not running).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/intel_foundations_e2e.py

# Feedback (3.2a): /v1/feedback with Redis + ClickHouse ownership checks, RLS (ClickHouse part skipped if not running).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/feedback_e2e.py

# Model selection (3.3c): agents, rules, defaults, lock over HTTP; log columns (ClickHouse part skipped if not running).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/selection_e2e.py

# Semantic cache (3.4b): rephrased questions over real pgvector; isolation; miss latency (log check skipped without ClickHouse).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/semantic_e2e.py

# Provider prompt-caching assist (3.5b): cache_control added only when the project opts in and the system prompt is long.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/prompt_cache_e2e.py

# Tag budgets + hourly rollups (2.2): real Supabase + Redis (+ ClickHouse if running).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/tagbudget_e2e.py

# Prepaid credits (2.8): real Supabase ledger + RLS, Redis, the gateway and a real billing worker (1 s flush).
BILLING_FLUSH_SECONDS=1 /tmp/billingworker-bin >/tmp/billingworker.log 2>&1 &
BW=$!
BILLING_DUMMY_SECRET=e2e-dummy-secret GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/billing_e2e.py
kill $BW 2>/dev/null || true

# Stored prompts (3.7b): rendering, labels, versions, promote/rollback within one refresh, isolation by project.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/prompts_e2e.py

# Evaluation worker (3.9b): 20 items x 2 models, cancel, crash + resume, cost cap, costs equal the request log.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/evals_e2e.py

# Quality monitors (3.10a): sampled share judged, filters, no back-fill, isolation, daily budget, no stored bodies.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/monitors_e2e.py

# Quality-drop alert (3.10b): a forced drop fires exactly one alert and resolves on recovery (real alertworker, Supabase, ClickHouse).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/quality_alerts_e2e.py
# Model scores (3.12a): the blend of tenant monitors/thumbs with the baseline, computed independently.
$VENV/bin/python tests/e2e/scores_e2e.py

# Use-case labels (3.11b): rules, embeddings, all three APIs, the system-prompt cache, language, difficulty, no label on failures.
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/usecase_e2e.py
# A gateway for the auto-routing family (3.13 / 3.14) with EVERY provider configured: the catalog is Azure first and auto only considers models with a
# usable route, so on the BYOK gateway above (no Azure, no Google, no DeepSeek) a model like gpt-4.1 would silently drop out of the ranking.
# No CLICKHOUSE_URL on purpose: that is the router's only source of recent p95 latency, and the traffic of the scripts that ran before (slow-path tests, hundreds of
# fast requests) would change the ranking from run to run; the scripts below compute their expectations with the latency term at 0.
GATEWAY_ADDR=:8094 KEY_CACHE_TTL_SECONDS=1 AUTO_SCORE_TTL_SECONDS=1 CRED_CACHE_TTL_SECONDS=1 OPENAI_API_KEY=PLATFORM-openai-key-1111 OPENAI_BASE_URL=http://127.0.0.1:9001 \
  ANTHROPIC_API_KEY=PLATFORM-anthropic-key-2222 ANTHROPIC_BASE_URL=http://127.0.0.1:9001 GOOGLE_API_KEY=mock GOOGLE_BASE_URL=http://127.0.0.1:9001 DEEPSEEK_API_KEY=mock DEEPSEEK_BASE_URL=http://127.0.0.1:9001 \
  AZURE_OPENAI_API_KEY=mock AZURE_OPENAI_BASE_URL=http://127.0.0.1:9001 /tmp/gateway-bin >/tmp/gateway-auto.log 2>&1 &
sleep 2.5
wait_up 8094
# Auto routing (3.13b): goals, limits, sticky sessions, failover to the next candidate, vision, the decision in the request log.
GATEWAY_URL=http://localhost:8094 $VENV/bin/python tests/e2e/auto_e2e.py

# Cascade (3.14a): the cheap model answers first; a failed check costs a second call on the strong model; calls counted at the mock.
GATEWAY_URL=http://localhost:8094 $VENV/bin/python tests/e2e/cascade_e2e.py

# Canary split and exploration (3.14b): ~10% of 1,000 requests use a split rule, opt-in exploration of the runner-up, tags in ClickHouse.
GATEWAY_URL=http://localhost:8094 $VENV/bin/python tests/e2e/experiment_e2e.py

# Weekly model suggestions (3.14b-2): the real worker over seeded traffic and scores; saving equals an independent computation; statuses survive reruns.
$VENV/bin/python tests/e2e/suggestions_e2e.py

# Suggestion alert (3.14b-2): real alertworker + Supabase + signed webhook: one alert per batch, resolves when the suggestions are looked at.
$VENV/bin/python tests/e2e/suggestion_alert_e2e.py

# Logs (2.3): body-storage switch + retention job (skipped when ClickHouse is not running).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/logs_e2e.py

# Alerts (2.5): real worker, Supabase, ClickHouse, Redis and a local webhook receiver (skipped without ClickHouse).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/alerts_e2e.py

# Tracing (2.6): spans in ClickHouse + OTLP export validated by a strict collector (skipped without ClickHouse).
GATEWAY_URL=http://localhost:8086 $VENV/bin/python tests/e2e/trace_e2e.py

# Status page (2.7): failing a fake provider turns it red within a minute (gateway :8083 has a dead Azure OpenAI mock, OpenAI healthy; skipped without ClickHouse).
GATEWAY_URL=http://localhost:8086 FAILING_URL=http://localhost:8083 $VENV/bin/python tests/e2e/status_e2e.py
