// Sources: gateway/main.go and gateway/cmd/* (the workers and their intervals: alertworker 60 s, statusworker 15 s, scoreworker 3,600 s, monitorworker poll 5 s, evalworker poll 2 s), decisions.md D6 (where data lives),
// 1.18 and 2.1 (log pipeline), 2.3 (isolation of the analytics reads), 1.14 (credentials in Vault), 3.4 (semantic cache in pgvector), gateway/internal/server/chat.go (order of steps).
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { LogFlow, RequestSequence, SystemMapDiagram } from "@/components/docs/diagrams";

export default function Architecture() {
  return (
    <>
      <p>
        A short tour of what runs where, so you can reason about behaviour, failure and cost. Nothing here is needed to <em>use</em> the gateway; it is what to know when you operate it or when something surprises you.
      </p>

      <h2>The pieces</h2>
      <SystemMapDiagram />
      <p>
        The gateway is <strong>stateless</strong>: everything it needs is either read from Supabase (and kept in memory for about a minute), or kept in Redis. You can run several copies behind a load balancer. The slow, optional work (judging answers, blending scores, sending alerts) is done by separate worker programs that are never on the request path.
      </p>

      <h2>A request, step by step</h2>
      <RequestSequence />
      <p>
        The order of the checks is deliberate: the IP list comes first (a blocked address must not burn a leaked key&apos;s limit), the cache comes before the token, budget and credit reservations (a hit costs nothing and works while providers are down), and the reservations are replaced by the real usage after the answer.
        Details: <Link href="/docs/developers/limits-and-failover">Limits, budgets and failover</Link>.
      </p>

      <h2>After the answer: the log</h2>
      <LogFlow />
      <p>
        Every authenticated generative call becomes one row, including failures, refusals and cache hits. The row holds the identity (organization, project, key), the model asked for and the model that answered, tokens, cost, timings, the route trail, tags, the model-selection decision and, when they apply, the automatic-routing and cascade records. Stored prompt and answer text is <strong>opt-in</strong> per organization and capped at 16 KB each.
      </p>

      <h2>Where data lives</h2>
      <table>
        <thead><tr><th>Store</th><th>Holds</th><th>Why there</th></tr></thead>
        <tbody>
          <tr><td><strong>Redis</strong></td><td>Rate-limit buckets, spend and credit holds, sticky sessions, the exact cache, the request-log stream, alert events, the published status snapshot.</td><td>Fast and shared between gateway copies. Not a ledger: if it were lost, spend counters would restart from zero.</td></tr>
          <tr><td><strong>Supabase (Postgres)</strong></td><td>Organizations, projects, members, API keys, provider keys (encrypted in Vault), the model catalog, agents, rules, prompts, datasets, evaluations, monitors, model scores, suggestions, trials, alert rules and alerts, the credit ledger, feedback, the meaning-based cache (pgvector).</td><td>Configuration and results that people edit and that must be consistent. Row-level security means one organization can never read another&apos;s rows, even through a buggy query.</td></tr>
          <tr><td><strong>ClickHouse</strong></td><td>The request log, stored bodies, traces, judged quality scores and the hourly roll-ups.</td><td>Large, append-only, analytic data. It has no row-level security, so every dashboard query takes the organization from the verified session and passes every value as a typed parameter.</td></tr>
        </tbody>
      </table>

      <h2>The workers</h2>
      <table>
        <thead><tr><th>Worker</th><th>What it does</th><th>When</th></tr></thead>
        <tbody>
          <tr><td><code>logworker</code></td><td>Moves request records from the Redis stream into ClickHouse. Also <code>backfill</code> (copy an older Postgres log) and <code>retention</code> (delete rows older than each organization&apos;s retention).</td><td>Continuously; retention daily</td></tr>
          <tr><td><code>alertworker</code></td><td>Evaluates alert rules, opens and resolves alerts, delivers notifications with retries.</td><td>Every 60 s</td></tr>
          <tr><td><code>statusworker</code></td><td>Computes the public provider and model status and publishes it to Redis.</td><td>Every 15 s</td></tr>
          <tr><td><code>billingworker</code></td><td>Posts the usage the gateway charged to the credit ledger and keeps balances in step with top-ups.</td><td>Continuously</td></tr>
          <tr><td><code>evalworker</code></td><td>Runs evaluation runs: sends dataset items to each candidate through the gateway (as the project&apos;s evaluation key) and stores answers and judge scores.</td><td>Polls every 2 s</td></tr>
          <tr><td><code>monitorworker</code></td><td>Samples live traffic for each quality monitor and has a judge model score it (as the project&apos;s monitor key).</td><td>Polls every 5 s</td></tr>
          <tr><td><code>scoreworker</code></td><td>Blends evaluations, monitors and feedback with the baseline into model scores.</td><td>Hourly</td></tr>
          <tr><td><code>suggestionworker</code></td><td>The weekly check: finds cheaper or better models per project and stores suggestions.</td><td>Once a week (you schedule it)</td></tr>
        </tbody>
      </table>
      <Callout kind="note" title="Judging goes through the gateway too">
        Evaluations and monitors send their calls through the normal gateway path with system keys, so they are billed, limited and logged like any traffic, tagged as tests so they are never counted as customer traffic or judged themselves.
      </Callout>
    </>
  );
}
