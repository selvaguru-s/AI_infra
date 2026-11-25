# Availability: running more than one gateway, and what happens when something is down

Module H1 (2026-11-25). This page is the gateway's side of "no downtime". Everything marked **built** is covered by a test; everything marked **plan** is not built yet (there is no deployment setup in this repository today).

## 1. Health, readiness and shutdown (built)

| Endpoint | Meaning | Use it for |
|---|---|---|
| `GET /healthz` | The process is up. Always 200, also while draining. | Liveness: restart the process when this fails. |
| `GET /readyz` | 200 only when Redis answers (1 s limit) **and** the model catalog is loaded **and** the gateway is not draining. Otherwise 503 with `{"status":"not_ready"\|"draining","checks":{"redis":"ok\|failing","catalog":"ok\|failing"}}`. No error details are shown. | Readiness: a load balancer sends traffic only to instances that answer 200. |

On `SIGTERM` or `SIGINT` the gateway drains:

1. `/readyz` turns 503 (`draining`) and every answer carries `Connection: close`, so keep-alive clients reconnect elsewhere.
2. It waits `GATEWAY_DRAIN_SECONDS` (default 5) so the load balancer notices.
3. It stops accepting and lets requests in flight, streams included, finish for up to `GATEWAY_SHUTDOWN_SECONDS` (default 30), then flushes the request log and the traces.
4. A second signal stops it at once.

Settings for whoever runs it: the load balancer's health check should call `/readyz`; its deregistration delay should be at least `GATEWAY_DRAIN_SECONDS`; the orchestrator's termination grace period should be at least `GATEWAY_DRAIN_SECONDS + GATEWAY_SHUTDOWN_SECONDS`. The gateway takes whole seconds from 1 up (0 means "use the default").

## 2. Two gateways behind one door (built, proven by `tests/e2e/h1_e2e.py`)

The gateway keeps no per-process state that a request depends on. Everything shared lives in Redis (rate-limit counters, caches, budgets, sticky sessions of the auto router, key cache, credit balances) or in Supabase. The e2e starts two gateways behind a small health-aware front door and checks:

- one key's traffic is served by both, and a limit of 12 requests per minute is shared (12 of 30 allowed; per-process counters would allow about 24);
- `SIGTERM` on one gateway during traffic: `/readyz` says `draining`, the requests in flight finish, **0 of 52 requests failed**, the process exits with code 0;
- `SIGKILL` on one gateway during traffic: every request started after the kill succeeded through the other one; only the requests that were running on the killed gateway at that moment failed (2 of 47 in the run, at most one per worker).

The front door in the test only retries a **refused** connection on the other gateway (nothing was sent) and never replays a request that was already sent. A real load balancer should be configured the same way: a failed POST must not be replayed blindly, or a generation can run and be charged twice.

## 3. Degraded modes that already exist (built)

| What is down | What the gateway does | How long / the setting |
|---|---|---|
| **Supabase** (keys, catalog, billing settings) | Keys already seen keep working from the cache; when the refresh fails a stale entry is served and the source is not retried on every request. New and unknown keys cannot be checked. The model catalog keeps its last snapshot, and a restarted gateway starts from the copy in Redis. | A stale key is served for up to `KEY_CACHE_STALE_MAX_SECONDS` (default 24 h); fresh for `KEY_CACHE_TTL_SECONDS` (60 s); catalog refresh `CATALOG_REFRESH_SECONDS` (60 s). Changes made in Supabase (revoking a key, a budget) reach a gateway only after Supabase is back, or after the key's cache entry is replaced. |
| **Redis** | Requests per minute and tokens per minute **fail open** (the request is allowed and a warning is logged). The key cache is skipped and the keys are read from Supabase directly. Budgets and credit follow the settings below. `/readyz` turns 503, so a load balancer stops sending traffic to an instance that cannot reach Redis. | Budgets: allow by default, `BUDGET_FAIL_CLOSED=true` refuses instead. Credit: allow by default, `CREDIT_FAIL_CLOSED=1` refuses instead. |
| **The request log (Redis stream, workers, ClickHouse)** | Logging **drops, never blocks**: the request path does a non-blocking send into a queue, and a full queue drops the record (and warns, at the 1st and every 1000th drop). A request is never slowed or failed by the log. | The queue length and the drop counter are in `internal/reqlog`. |
| **One Azure resource** | Failover to the next resource of the model, circuit breaker per route. | `BREAKER_OPEN_SECONDS` (60 s), `REQUEST_BUDGET_SECONDS` (60 s). See "Limits and failover". |

Two honest consequences: with Redis down every gateway reports not ready, so a load balancer that removes all of them means **no traffic at all** (a redundant Redis is the real answer, see below); and while Supabase is down, a key that was revoked during the outage still works until its stale entry expires.

## 4. What the gateway does not do yet (not built)

- No automatic Redis or Supabase failover: both are single services in the dev setup.
- No readiness check for Supabase on purpose: a Supabase outage is survivable for 24 h (see above), so it must not take every instance out of rotation.
- No per-region routing: nothing steers a customer to the nearest gateway.

## 5. Multi-region deployment note (plan, for the later Docker and deploy work)

Treat the gateway as a stateless service that needs a Redis and a Supabase, and decide where those two live.

1. **Per region:** at least two gateway instances behind one load balancer, health check on `/readyz`, liveness on `/healthz`, rolling updates with the drain settings of section 1. A region can lose one instance without any customer seeing it (proven by section 2).
2. **Redis per region.** Cross-region Redis adds a round trip to every request. The price: rate limits, budgets and sticky sessions are then **per region**, so a customer spread over two regions can use up to twice a per-region limit, and a spend budget is enforced per region and reconciled from the logs. If that is not acceptable, use one Redis for all regions and accept the latency, or keep each customer in one region.
3. **Supabase is hosted in one region today.** It stays the source of keys, the catalog and billing for every region; a regional outage there is covered by the stale-cache rules in section 3 for up to 24 h, but billing top-ups and new keys wait.
4. **Azure resources in several regions are already supported:** an Azure resource is a provider with its own endpoint and key (module A1), models can have a route on each, and the circuit breaker fails over between them. Put the resources in the same regions as the gateways, so a gateway region that loses its Azure resource still answers through another one.
5. **Workers** (billing, log, alert, status, eval and others): the billing worker posts usage with idempotent keys, so a second copy cannot charge twice, but run one of each per Redis unless a module says otherwise. They are not on the request path.
6. **DNS or a global load balancer** in front of the regional load balancers, with health checks on the regional `/readyz`; fail a region out when all of its instances are not ready.

Open decisions for the deploy work: where Redis lives (section 5.2), whether a customer is pinned to a region, and how Supabase is made regionally redundant.
