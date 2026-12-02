-- Module 2.1: request log in ClickHouse (replaces the temporary Postgres `requests` table).
CREATE DATABASE IF NOT EXISTS gateway;

CREATE TABLE IF NOT EXISTS gateway.requests
(
    request_id            String,
    created_at            DateTime64(3, 'UTC'),
    org_id                UUID,
    project_id            UUID,
    key_id                UUID,
    key_prefix            LowCardinality(String),
    api                   LowCardinality(String),
    stream                Bool,
    model_requested       LowCardinality(String),
    model                 LowCardinality(String),
    provider              LowCardinality(String),
    credential_source     LowCardinality(String),
    status                UInt16,
    error_code            LowCardinality(String),
    outcome               LowCardinality(String),
    cache                 LowCardinality(String),
    prompt_tokens         UInt32,
    completion_tokens     UInt32,
    cached_tokens         UInt32,
    cache_creation_tokens UInt32,
    cost_usd              Decimal(18, 8),
    saved_cost_usd        Decimal(18, 8),
    saved_tokens          UInt32 DEFAULT 0,                    -- 3.4c: tokens a cache hit avoided (the original call's)
    latency_ms            UInt32,
    ttft_ms               Nullable(UInt32),
    attempts              UInt8,
    route_trail           String,
    tags                  Map(String, String),
    trace_id              String DEFAULT '',
    session_id            String DEFAULT '',
    billed_usd            Decimal(18, 8) DEFAULT 0,  -- what the customer was charged (provider cost + markup / BYOK fee); 0 for cache hits and grandfathered orgs
    -- module 3.1a (intelligence): source = app | playground | eval | monitor; hashes = sha256 prefixes (no prompt text)
    source                LowCardinality(String) DEFAULT '',
    system_hash           String DEFAULT '',
    prompt_hash           String DEFAULT '',
    max_tokens_requested  UInt32 DEFAULT 0,
    agent                 LowCardinality(String) DEFAULT '',   -- 3.3
    selection_mode        LowCardinality(String) DEFAULT '',   -- 3.3
    selection_reason      String DEFAULT '',                   -- 3.3c: e.g. "agent support-bot is locked", "rule 1a2b3c4d"
    rule_id               String DEFAULT '',                   -- 3.3
    use_case              LowCardinality(String) DEFAULT '',   -- 3.11b: what the request is for (internal/usecase)
    difficulty            UInt8 DEFAULT 0,                     -- 3.11b: 1-5 heuristic, 0 = not classified
    language              LowCardinality(String) DEFAULT '',   -- 3.11b: ISO code, "und" = undetermined
    prompt_id             String DEFAULT '',                   -- 3.7
    prompt_version        UInt32 DEFAULT 0,                    -- 3.7
    filtered              LowCardinality(String) DEFAULT '',   -- G1: Azure's content filter: input (prompt blocked), output (answer filtered or cut), '' = nothing
    filter_detail         String DEFAULT ''                    -- G1: the categories that fired, e.g. {"hate":"high"}
)
-- ReplacingMergeTree is the backstop for at-least-once delivery: a duplicate (same sorting key) disappears at merge time.
-- The ingest also sends a deterministic insert_deduplication_token, so an identical retried batch is dropped at insert time.
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(created_at)
ORDER BY (org_id, project_id, created_at, request_id)
SETTINGS non_replicated_deduplication_window = 10000;

-- upgrade path for tables created before billing (no-op on a fresh install); must run before any view that reads the column
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS billed_usd Decimal(18, 8) DEFAULT 0;
-- module 3.1a upgrade path (no-op on a fresh install)
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS source LowCardinality(String) DEFAULT '';
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS system_hash String DEFAULT '';
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS prompt_hash String DEFAULT '';
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS max_tokens_requested UInt32 DEFAULT 0;
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS agent LowCardinality(String) DEFAULT '';
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS selection_mode LowCardinality(String) DEFAULT '';
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS selection_reason String DEFAULT '';
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS saved_tokens UInt32 DEFAULT 0;
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS rule_id String DEFAULT '';
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS cascade String DEFAULT '' CODEC(ZSTD(3)); -- 3.14a: the cascade outcome (JSON): cheap model first, escalated to the strong one or not, cost per step
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS routing String DEFAULT '' CODEC(ZSTD(3)); -- 3.13b: the auto router decision (JSON) of requests sent with model auto
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS use_case LowCardinality(String) DEFAULT '';
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS difficulty UInt8 DEFAULT 0;
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS language LowCardinality(String) DEFAULT '';
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS prompt_id String DEFAULT '';
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS prompt_version UInt32 DEFAULT 0;
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS filtered LowCardinality(String) DEFAULT ''; -- G1: Azure's content filter: input | output | ''
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS filter_detail String DEFAULT '';             -- G1: the categories that fired (JSON)
-- module 3.2a: /v1/feedback checks a request id inside one org; the bloom filter skips granules without it. Parts written
-- before this index existed are simply scanned (run `ALTER TABLE gateway.requests MATERIALIZE INDEX idx_request_id` once to index them).
ALTER TABLE gateway.requests ADD INDEX IF NOT EXISTS idx_request_id request_id TYPE bloom_filter(0.01) GRANULARITY 4;

-- ---------------------------------------------------------------------------------------------------------------------
-- Module 2.2: hourly rollups, filled automatically by materialized views on every insert into gateway.requests.
-- Sums are exact (Decimal for money). Percentiles are stored as t-digest states: merge them with quantilesTDigestMerge.
-- Query with sum()/GROUP BY (rows are partial until ClickHouse merges them): see docs/decisions.md for sample queries.
-- ---------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS gateway.requests_hourly
(
    hour              DateTime('UTC'),
    org_id            UUID,
    project_id        UUID,
    key_id            UUID,
    model             LowCardinality(String),
    provider          LowCardinality(String),
    api               LowCardinality(String),
    credential_source LowCardinality(String),
    requests          SimpleAggregateFunction(sum, UInt64),
    errors            SimpleAggregateFunction(sum, UInt64),
    cache_hits        SimpleAggregateFunction(sum, UInt64),
    failovers         SimpleAggregateFunction(sum, UInt64),
    prompt_tokens     SimpleAggregateFunction(sum, UInt64),
    completion_tokens SimpleAggregateFunction(sum, UInt64),
    cached_tokens     SimpleAggregateFunction(sum, UInt64),
    cost_usd          SimpleAggregateFunction(sum, Decimal(38, 8)),
    saved_cost_usd    SimpleAggregateFunction(sum, Decimal(38, 8)),
    latency_ms_sum    SimpleAggregateFunction(sum, UInt64),
    latency_q         AggregateFunction(quantilesTDigest(0.5, 0.95, 0.99), UInt32),
    ttft_n            SimpleAggregateFunction(sum, UInt64),   -- streamed requests with a time-to-first-token (module 2.4)
    ttft_q            AggregateFunction(quantilesTDigest(0.5, 0.95), UInt32),
    billed_usd        SimpleAggregateFunction(sum, Decimal(38, 8)),  -- module 2.8
    semantic_hits     SimpleAggregateFunction(sum, UInt64),          -- module 3.4c: answered by the semantic cache
    saved_tokens      SimpleAggregateFunction(sum, UInt64)           -- module 3.4c: tokens avoided by cache hits (both layers)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(hour)
ORDER BY (org_id, project_id, key_id, model, provider, api, credential_source, hour)
-- the window lets a retried (identical) batch be dropped here too, so rollups never double count (see insert settings in the writer)
SETTINGS non_replicated_deduplication_window = 10000;

-- upgrade path for a table created before 2.4 (no-ops on a fresh install). If a view DEFINITION changes: DROP VIEW gateway.requests_hourly_mv, re-apply this file, then `make ch-rollups-rebuild`.
ALTER TABLE gateway.requests_hourly ADD COLUMN IF NOT EXISTS ttft_n SimpleAggregateFunction(sum, UInt64);
ALTER TABLE gateway.requests_hourly ADD COLUMN IF NOT EXISTS ttft_q AggregateFunction(quantilesTDigest(0.5, 0.95), UInt32);
ALTER TABLE gateway.requests_hourly ADD COLUMN IF NOT EXISTS billed_usd SimpleAggregateFunction(sum, Decimal(38, 8));
-- module 3.4c. UPGRADE of an existing install: DROP VIEW gateway.requests_hourly_mv; re-apply this file; make ch-rollups-rebuild
ALTER TABLE gateway.requests_hourly ADD COLUMN IF NOT EXISTS semantic_hits SimpleAggregateFunction(sum, UInt64);
ALTER TABLE gateway.requests_hourly ADD COLUMN IF NOT EXISTS saved_tokens SimpleAggregateFunction(sum, UInt64);

CREATE MATERIALIZED VIEW IF NOT EXISTS gateway.requests_hourly_mv TO gateway.requests_hourly AS
SELECT
    toStartOfHour(created_at) AS hour, org_id, project_id, key_id, model, provider, api, credential_source,
    count() AS requests,
    countIf(status >= 400) AS errors,
    countIf(cache = 'hit') AS cache_hits,
    countIf(attempts > 1) AS failovers,
    sum(prompt_tokens) AS prompt_tokens,
    sum(completion_tokens) AS completion_tokens,
    sum(cached_tokens) AS cached_tokens,
    sum(cost_usd) AS cost_usd,
    sum(saved_cost_usd) AS saved_cost_usd,
    sum(latency_ms) AS latency_ms_sum,
    quantilesTDigestState(0.5, 0.95, 0.99)(latency_ms) AS latency_q,
    countIf(ttft_ms IS NOT NULL) AS ttft_n,
    quantilesTDigestStateIf(0.5, 0.95)(toUInt32(assumeNotNull(ttft_ms)), isNotNull(ttft_ms)) AS ttft_q,
    sum(billed_usd) AS billed_usd,
    countIf(cache = 'semantic') AS semantic_hits,
    sum(saved_tokens) AS saved_tokens
FROM gateway.requests
GROUP BY hour, org_id, project_id, key_id, model, provider, api, credential_source;

-- Per customer tag (one row per tag key/value of a request; untagged requests have no row here).
CREATE TABLE IF NOT EXISTS gateway.requests_hourly_by_tag
(
    hour              DateTime('UTC'),
    org_id            UUID,
    project_id        UUID,
    tag_key           LowCardinality(String),
    tag_value         String,
    requests          SimpleAggregateFunction(sum, UInt64),
    errors            SimpleAggregateFunction(sum, UInt64),
    cache_hits        SimpleAggregateFunction(sum, UInt64),
    prompt_tokens     SimpleAggregateFunction(sum, UInt64),
    completion_tokens SimpleAggregateFunction(sum, UInt64),
    cost_usd          SimpleAggregateFunction(sum, Decimal(38, 8)),
    saved_cost_usd    SimpleAggregateFunction(sum, Decimal(38, 8))
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(hour)
ORDER BY (org_id, project_id, tag_key, tag_value, hour)
SETTINGS non_replicated_deduplication_window = 10000;

CREATE MATERIALIZED VIEW IF NOT EXISTS gateway.requests_hourly_by_tag_mv TO gateway.requests_hourly_by_tag AS
SELECT
    toStartOfHour(created_at) AS hour, org_id, project_id, tag_key, tag_value,
    count() AS requests,
    countIf(status >= 400) AS errors,
    countIf(cache = 'hit') AS cache_hits,
    sum(prompt_tokens) AS prompt_tokens,
    sum(completion_tokens) AS completion_tokens,
    sum(cost_usd) AS cost_usd,
    sum(saved_cost_usd) AS saved_cost_usd
FROM gateway.requests
ARRAY JOIN mapKeys(tags) AS tag_key, mapValues(tags) AS tag_value
GROUP BY hour, org_id, project_id, tag_key, tag_value;

-- Module 2.3: prompt/response bodies, stored ONLY for orgs that switched on "store bodies" (orgs.store_bodies).
-- Kept apart from gateway.requests so list queries never read big strings. Deleted by the retention job like the log rows.
CREATE TABLE IF NOT EXISTS gateway.request_bodies
(
    request_id    String,
    created_at    DateTime64(3, 'UTC'),
    org_id        UUID,
    project_id    UUID,
    request_body  String CODEC(ZSTD(3)),
    response_body String CODEC(ZSTD(3)),
    truncated     Bool
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(created_at)
ORDER BY (org_id, request_id)
SETTINGS non_replicated_deduplication_window = 10000;

-- Module 2.6: tracing. Every request gets a trace id (W3C traceparent, X-Gateway-Trace-Id, or generated) and an optional
-- session id; the request row carries both, and each span of the request is one row in gateway.spans (kept for the same
-- retention as the request log).
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS trace_id String DEFAULT '';
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS session_id String DEFAULT '';

CREATE TABLE IF NOT EXISTS gateway.spans
(
    trace_id       String,
    span_id        String,
    parent_span_id String,
    org_id         UUID,
    project_id     UUID,
    request_id     String,
    name           LowCardinality(String),
    start_time     DateTime64(6, 'UTC'),
    duration_us    UInt64,
    status         LowCardinality(String),   -- ok | error | (empty = unset)
    attrs          Map(String, String)
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(start_time)
ORDER BY (org_id, request_id, start_time, span_id)
SETTINGS non_replicated_deduplication_window = 10000;

-- ---------------------------------------------------------------------------------------------------------------------
-- Module 2.7: platform health for the public status page. PLATFORM-WIDE aggregates only (no org/project/key dimension, no
-- content), kept 90 days. Provider health is computed from the ATTEMPTS in each request's route trail ("openai=server_error,
-- azure-openai=ok"), so a failure hidden by a successful failover still counts against the provider that failed. Attempts on
-- tenants' own keys (":byok") are excluded: a customer's bad key is not a provider outage.
-- ---------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS gateway.provider_attempts_minutely
(
    minute   DateTime('UTC'),
    provider LowCardinality(String),
    attempts SimpleAggregateFunction(sum, UInt64),
    failures SimpleAggregateFunction(sum, UInt64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(minute)
ORDER BY (provider, minute)
TTL minute + INTERVAL 90 DAY
SETTINGS non_replicated_deduplication_window = 10000;

CREATE MATERIALIZED VIEW IF NOT EXISTS gateway.provider_attempts_minutely_mv TO gateway.provider_attempts_minutely AS
SELECT
    toStartOfMinute(created_at) AS minute,
    splitByChar('=', t)[1] AS provider,
    count() AS attempts,
    countIf(splitByChar('=', t)[2] IN ('server_error', 'timeout', 'network_error', 'rate_limited', 'auth_error')) AS failures
FROM gateway.requests
ARRAY JOIN splitByChar(',', route_trail) AS t
WHERE t != ''
  AND position(splitByChar('=', t)[1], ':byok') = 0
  AND splitByChar('=', t)[2] IN ('ok', 'server_error', 'timeout', 'network_error', 'rate_limited', 'auth_error')
GROUP BY minute, provider;

-- Client-visible health per model: requests answered vs requests that ended in a 5xx (after failover).
CREATE TABLE IF NOT EXISTS gateway.model_requests_minutely
(
    minute   DateTime('UTC'),
    model    LowCardinality(String),
    requests SimpleAggregateFunction(sum, UInt64),
    errors   SimpleAggregateFunction(sum, UInt64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(minute)
ORDER BY (model, minute)
TTL minute + INTERVAL 90 DAY
SETTINGS non_replicated_deduplication_window = 10000;

CREATE MATERIALIZED VIEW IF NOT EXISTS gateway.model_requests_minutely_mv TO gateway.model_requests_minutely AS
SELECT toStartOfMinute(created_at) AS minute, model, count() AS requests, countIf(status >= 500) AS errors
FROM gateway.requests
WHERE model != '' AND cache != 'hit'
GROUP BY minute, model;

-- Module 3.10a: quality monitor scores. One row per judged request (score NULL = the judge failed; the row still records its cost, so
-- the daily budget counts it). Kept 180 days. ReplacingMergeTree on (org, monitor, request) makes a repeated write harmless.
CREATE TABLE IF NOT EXISTS gateway.quality_scores
(
    monitor_id     UUID,
    org_id         UUID,
    project_id     UUID,
    request_id     String,
    created_at     DateTime64(3, 'UTC'),                         -- when the judged request happened
    scored_at      DateTime64(3, 'UTC') DEFAULT now64(3),
    model          LowCardinality(String),
    agent          LowCardinality(String) DEFAULT '',
    use_case       LowCardinality(String) DEFAULT '',            -- 3.11
    score          Nullable(Float32),
    reason         String DEFAULT '',
    judge_model    LowCardinality(String),
    judge_cost_usd Decimal(18, 8) DEFAULT 0,
    error          String DEFAULT ''
)
ENGINE = ReplacingMergeTree(scored_at)
PARTITION BY toYYYYMM(created_at)
ORDER BY (org_id, monitor_id, request_id)
TTL toDateTime(created_at) + INTERVAL 180 DAY
SETTINGS non_replicated_deduplication_window = 10000;

-- Phase 5 (F3): masked training samples collected from projects that switched collection on. One row per request. Only masked text is
-- stored here (the gateway masks before publishing). Follows the organization's retention like the request log (reqlog ApplyRetention).
CREATE TABLE IF NOT EXISTS gateway.training_samples
(
    request_id        String,
    created_at        DateTime64(3, 'UTC'),
    org_id            UUID,
    project_id        UUID,
    api               LowCardinality(String),
    stream            Bool,
    model             LowCardinality(String),
    provider          LowCardinality(String),
    use_case          LowCardinality(String) DEFAULT '',
    prompt_hash       String DEFAULT '',
    system_hash       String DEFAULT '',
    prompt_tokens     UInt32 DEFAULT 0,
    completion_tokens UInt32 DEFAULT 0,
    messages          String CODEC(ZSTD(3)),
    answer            String CODEC(ZSTD(3)),
    mask_counts       Map(String, UInt32),
    collected_at      DateTime DEFAULT now()
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(created_at)
ORDER BY (org_id, project_id, created_at, request_id)
SETTINGS non_replicated_deduplication_window = 10000;

-- Phase 4 (G4): what the security guardrails found. One row per guardrail finding of a request; NEVER the text that matched. The gateway
-- publishes the events to Redis (gw:security) and securityworker stores them. Follows the organization's retention (reqlog ApplyRetention).
CREATE TABLE IF NOT EXISTS gateway.security_events
(
    request_id   String,
    created_at   DateTime64(3, 'UTC'),
    org_id       UUID,
    project_id   UUID,
    key_id       String DEFAULT '',
    api          LowCardinality(String),
    model        LowCardinality(String) DEFAULT '',
    guardrail    LowCardinality(String),             -- secrets | pii | injection | ...
    source       LowCardinality(String),             -- rules | model | azure | llm
    label        LowCardinality(String),             -- what was found: email, card, secret, ...
    action       LowCardinality(String),             -- flag | mask | block
    stage        LowCardinality(String),             -- in | out
    count        UInt32 DEFAULT 1,
    score        Float32 DEFAULT 1,
    latency_ms   Float32 DEFAULT 0,
    ingested_at  DateTime DEFAULT now()
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(created_at)
ORDER BY (org_id, project_id, created_at, request_id, guardrail, label, stage);

-- the request log says which guardrails fired, as a compact list such as "secrets:block:in,pii:flag:out" (details are in security_events)
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS guardrail_flags String DEFAULT '';

-- 1 when the request needed a MODEL security check (injection, harmful content or names) and so counts in the "checked" coverage of the Security events page and in
-- the "security checks not running" alert; the checks that could not run are the security_events rows labelled "unavailable" (M1 of the post-Phase-4 plan)
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS sec_model UInt8 DEFAULT 0;

-- M5: the caller's own end user id (header x-end-user-id, body "user" / metadata.user_id, or the "user" tag), on the request and on each security event;
-- chunk_hash (M6) is a keyed hash of the text a finding came from, never the text
ALTER TABLE gateway.requests ADD COLUMN IF NOT EXISTS end_user_id String DEFAULT '';
ALTER TABLE gateway.security_events ADD COLUMN IF NOT EXISTS end_user_id String DEFAULT '';
ALTER TABLE gateway.security_events ADD COLUMN IF NOT EXISTS chunk_hash String DEFAULT '';
