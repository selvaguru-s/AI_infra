// Sources: decisions.md modules 2.1 (ClickHouse pipeline), 2.3 (Logs, bodies switch, retention), 2.4 (Usage), 2.6 (traces), 2.7 (status page), 3.2 (feedback), 3.11 (use-case labels).
import Link from "next/link";
import { Callout } from "@/components/docs/callout";

export default function SeeingWhatHappens() {
  return (
    <>
      <p>Every request your apps send is recorded, so you can answer &quot;what happened?&quot; and &quot;what did it cost?&quot; without guessing. The record is written after the answer is sent, so it never slows an answer down.</p>

      <h2>Logs: every request</h2>
      <p>
        The <strong>Logs</strong> page lists requests with the time, the result, the model and provider that answered, which key sent it, its tags, the tokens in and out, the cost, how long it took, and how many providers were tried.
        You can filter by time, project, model, key, provider and result (success, errors, rate limited, budget refused), look up a session or trace id, and export what you see as a file. Click a row for the details.
      </p>
      <Callout kind="note" title="Your prompts are not stored unless you say so">
        By default only the <em>facts</em> about a request are kept (model, tokens, cost, time), not the words. Owners and admins can switch on &quot;store prompt and response bodies&quot; in Settings. Stored text is cut at 16 KB each, and you choose how many days (1 to 365) everything is kept before it is deleted.
        Several features below (datasets, evaluations, quality monitors) need stored bodies to work.
      </Callout>

      <h2>Traces: the story of one request</h2>
      <p>Open a request and you see a step-by-step timeline: the key check, the cache lookup, which model was chosen and why, each provider that was tried and how long it took. When a request was slow or failed over, this shows where the time went.</p>

      <h2>Usage: the big picture</h2>
      <p>
        <strong>Usage</strong> shows spending and traffic over time: spend for the period and for this month, a projection of month-end spend (a simple run-rate, marked low-confidence in the first days of a month), how much caching saved,
        error rates, speed, and the share of requests that moved to a backup provider. You can split it by day, model, key and customer tag. It also shows whether users rated answers well (thumbs up or down sent from your app).
      </p>
      <p>The Usage page also has the customer budgets and, once classification has run, a breakdown by <strong>kind of work</strong> (for example classification, summarising, code). See <Link href="/docs/guides/choosing-models">Choosing models</Link> for why that matters.</p>

      <h2>The public status page</h2>
      <p>
        <Link href="/status">The status page</Link> is open to everyone. For each provider and model it shows <em>operational</em>, <em>degraded</em> or <em>outage</em>, a 30-day history, and recent incidents. It is based on real traffic, including attempts that failed and were hidden by a backup provider, so a quiet failure still shows.
      </p>

      <h2>Where to look when…</h2>
      <table>
        <thead><tr><th>You wonder…</th><th>Look at</th></tr></thead>
        <tbody>
          <tr><td>Why was this one request slow or expensive?</td><td>Logs, then the request&apos;s trace</td></tr>
          <tr><td>How much did we spend, and on what?</td><td>Usage (by model, key, customer)</td></tr>
          <tr><td>Is a provider having problems right now?</td><td>The status page</td></tr>
          <tr><td>Did the cache save us money?</td><td>Usage, caching section</td></tr>
          <tr><td>Are answers getting worse?</td><td>Quality (see <Link href="/docs/guides/test-before-you-switch">Test before you switch</Link>)</td></tr>
        </tbody>
      </table>
    </>
  );
}
