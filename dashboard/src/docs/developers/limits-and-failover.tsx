// Sources: decisions.md 1.13 (failover, breaker), 1.15 (limits), 1.16 (budgets), 2.8 (credits); gateway/internal/server/{failover,limits,budget,credits,stream}.go, gateway/internal/breaker/breaker.go,
// gateway/internal/ratelimit. Numbers: 3 routes, 60 s budget, 45 s per attempt, 5 failures in 30 s, 60 s open, 32 MB body.
import { BreakerStates, BudgetSequence, FailoverSequence, LimitChecks } from "@/components/docs/diagrams";
import { Callout } from "@/components/docs/callout";

export default function LimitsAndFailover() {
  return (
    <>
      <h2>Order of checks on a request</h2>
      <ol>
        <li>Key authentication (unknown, revoked or expired keys: 401).</li>
        <li><strong>IP allowlist</strong>, first on purpose, so a blocked address cannot burn a leaked key&apos;s rate limit.</li>
        <li><strong>Requests per minute</strong>.</li>
        <li>Model resolution and the key&apos;s <strong>model allowlist</strong> (403 <code>model_not_allowed</code>).</li>
        <li><strong>Cache lookups</strong> (a hit stops here).</li>
        <li><strong>Tokens per minute</strong> reservation.</li>
        <li><strong>Budget</strong> reservation (key and tag budgets), then <strong>credit</strong> reservation.</li>
        <li>Provider call with failover. Then the reservations are settled to the real usage.</li>
      </ol>

      <LimitChecks />

      <h2>Rate limits</h2>
      <ul>
        <li><strong>Token buckets in Redis</strong>, one atomic script per check, with the time taken from Redis, so several gateway instances agree. The bucket refills continuously at <code>limit ÷ 60</code> per second and holds up to the per-minute limit (a burst).</li>
        <li><strong>Requests per minute</strong> counts POSTs to chat, messages, responses, embeddings and count_tokens from one bucket; <code>GET /v1/models</code> and <code>/v1/whoami</code> are free.</li>
        <li><strong>Tokens per minute</strong> reserves an estimate first: about 4 characters per token over every string value of the body, a flat 800 per inline image or <code>data:</code> URL, plus the request&apos;s <code>max_tokens</code> (or <code>max_completion_tokens</code> / <code>max_output_tokens</code>), else the smaller of the model&apos;s output limit and 1,024. After the answer the estimate is corrected with the provider&apos;s real usage; a failed request gets it all back.</li>
        <li>A 429 carries the exact wait in <code>Retry-After</code>, the limit headers and <code>x-gateway-limit-type</code> (<code>requests</code> or <code>tokens</code>).</li>
        <li><strong>If Redis is unreachable the limiter lets requests through</strong> (an outage of the limiter must not take the API down).</li>
      </ul>

      <h2>Budgets: reserve, then settle</h2>
      <ol>
        <li><strong>Estimate</strong> = estimated prompt tokens × input price + expected output tokens × output price, at the <em>most expensive route</em> the request could fail over to (so the reservation holds on the priciest backup). Expected output is the caller&apos;s <code>max_tokens</code>, else the smaller of the model&apos;s limit and 1,024.</li>
        <li><strong>Reserve</strong> atomically against both the daily and the monthly limit, counting settled spend <em>plus everyone&apos;s in-flight reservations</em>. A budget already reached refuses everything; a budget with room but not for this request&apos;s worst case refuses with a message to lower <code>max_tokens</code>. A budget of exactly 0 freezes the key.</li>
        <li><strong>Settle:</strong> after the response the reservation is replaced by the real cost (provider list price). A failed request releases it entirely.</li>
      </ol>
      <ul>
        <li>Counters live in Redis as integer micro-dollars in keys that contain the UTC period (<code>…:d:YYYYMMDD</code>, <code>…:m:YYYYMM</code>), so a new day or month starts at zero with no reset job.</li>
        <li>Crossing 80% and 100% publishes one <code>budget.threshold</code> event per key, period and threshold to the stream the alert worker reads; tag budgets (monthly, per organization) do the same.</li>
        <li><strong>Outage policy:</strong> if the spend store is unreachable the default is to <em>allow</em> the request and log a warning; <code>BUDGET_FAIL_CLOSED=true</code> refuses with 503 <code>budget_check_unavailable</code>. <code>CREDIT_FAIL_CLOSED</code> does the same for prepaid credit.</li>
        <li><strong>Prepaid credit</strong> reserves the worst-case <em>charge</em> (provider cost plus the markup, or the platform fee on your own key); at zero, 402 <code>insufficient_credits</code>.</li>
      </ul>

      <BudgetSequence />

      <h2>Failover</h2>
      <ul>
        <li>A model&apos;s routes are tried in catalog priority order, each with the credentials your access mode allows (your own provider key, then ours if you allowed that fallback).</li>
        <li><strong>Fails over on:</strong> 429, 5xx, 404 and 402 from the provider, timeouts, connection errors, and <em>our</em> credential being rejected (401/403). A request this provider cannot express (for example <code>n &gt; 1</code> on Claude) also moves on, without counting against the route; if every route says so the caller gets that 400.</li>
        <li><strong>Does not fail over on</strong> errors caused by the caller (400, 413, 422 …): they are returned as they are. The same route is never retried.</li>
        <li><strong>Limits:</strong> at most <strong>3 routes</strong> per request; <strong>60 seconds</strong> overall; each attempt except the last is capped at 45 seconds (the last gets what is left). An agent&apos;s backup models and automatic choice&apos;s ranked #2 and #3 use the same 3-route limit.</li>
        <li><strong>Streaming</strong> fails over only before the first token. After the first byte a failure ends the stream with an <code>error</code> event (and <code>response.failed</code> on the Responses API); it never switches provider mid-answer.</li>
        <li>Callers get the format they asked for even after a cross-format failover: an Anthropic-format caller (<code>/v1/messages</code>) still receives a Messages answer even when a failed route is followed by another Azure route.</li>
        <li>When nothing succeeds: one route tried gives that route&apos;s own mapping (429, 502, 504); several tried and all rate limited gives 429 with the shortest <code>Retry-After</code>; mixed failures give 503 <code>all_providers_failed</code> with <code>Retry-After: 5</code>; every route skipped by an open circuit gives 503 <code>no_provider_available</code> with the time until a probe is possible.</li>
      </ul>

      <FailoverSequence />

      <h2>Circuit breaker</h2>
      <ul>
        <li>One breaker per <strong>route</strong> (provider and provider model id), so one overloaded model cannot black-hole a provider&apos;s other models. Platform traffic shares a breaker per route; each tenant credential (BYOK) has its own, so one customer&apos;s revoked or rate-limited key never blocks anyone else.</li>
        <li><strong>5 failures within 30 seconds</strong> open it for <strong>60 seconds</strong> (<code>BREAKER_THRESHOLD</code>, <code>BREAKER_WINDOW_SECONDS</code>, <code>BREAKER_OPEN_SECONDS</code>). Then exactly <strong>one probe</strong> is admitted: success closes the breaker, failure re-opens it for another 60 seconds.</li>
        <li>Streams are judged when they end; a client disconnect is neutral and releases the probe slot. Skipped (open-circuit) routes appear in the route trail as <code>circuit_open</code> and do not count as attempts.</li>
        <li>Breaker state is per gateway instance (it is not shared through Redis).</li>
      </ul>

      <BreakerStates />

      <h2>Sizes</h2>
      <p>A request body is limited to 32 MB (413 <code>request_too_large</code>); images arrive as base64 inside it.</p>
      <Callout kind="note" title="Operator settings">Each number above that has a name in code font is an environment variable of the gateway; the defaults are the ones shown.</Callout>
    </>
  );
}
