// Sources: gateway/internal/advisor/advisor.go + dashboard/src/lib/advisor-math.ts (thresholds), gateway/internal/suggest/suggest.go + cmd/suggestionworker (weekly job), gateway/internal/alerts/eval.go (suggestion, quality_drop),
// gateway/internal/monitor/*.go, gateway/internal/judge, gateway/internal/evals, gateway/internal/scores, supabase migrations 27-37, dashboard/src/lib/trial-math.ts, decisions.md 3.9-3.14b-2.
import { RecommendationRules, ScoreBlend } from "@/components/docs/diagrams";
import { Callout } from "@/components/docs/callout";
import { CodeBlock } from "@/components/docs/code-block";

const alertRules = `// alert_rules.params
{ "type": "quality_drop", "params": { "drop": 0.05, "window_days": 7, "min_scores": 30, "model": "gpt-5-mini (optional)" } }
{ "type": "suggestion",   "params": { "min_savings_usd": 10 } }`;

const worker = `# the weekly job (one pass and exit; run it from cron or a timer)
SUPABASE_URL=... SUPABASE_SECRET_KEY=... CLICKHOUSE_URL=... suggestionworker

# or keep it running and repeat
SUGGESTION_EVERY=168h suggestionworker`;

export default function QualityData() {
  return (
    <>
      <h2>Model scores</h2>
      <p>
        Table <code>model_task_scores</code>: one row per (model, task) with <code>quality</code> from 0 to 1. Global rows (<code>org_id</code> null) are the <strong>baseline</strong>, shipped as placeholders (<code>verified = false</code>) estimated from the model&apos;s tier and editable by the platform operator.
        Organization rows are written by the score worker (a polling worker, service key) from three sources: evaluations, quality monitors and feedback. It replaces an organization&apos;s rows as a whole, so rows whose data aged out disappear; a failing source aborts the run rather than blending two of three sources.
      </p>
      <ul>
        <li><strong>Blend:</strong> <code>Q = (n·Q<sub>tenant</sub> + k·Q<sub>global</sub>) ÷ (n + k)</code> with <code>k = 50</code>, where <code>n</code> is the tenant&apos;s own sample count. The stored <code>quality</code> is already the blend; the tenant&apos;s raw average (<code>tenant_quality</code>) and <code>samples</code> are kept beside it.</li>
        <li><strong>Tasks:</strong> <code>general</code> (every sample), <code>tool_use</code>, <code>vision</code>, <code>extraction</code>, <code>classification</code>, <code>code</code>, <code>creative</code>, <code>qa</code>, <code>reasoning</code>, <code>rewriting</code>, <code>summarization</code>, <code>translation</code>, <code>other</code>. A task with no baseline of its own falls back to the model&apos;s <code>general</code> row.</li>
        <li><strong>The 30-sample rule (decision D8):</strong> suggestions and automatic routing use a tenant row only with at least 30 of the tenant&apos;s own samples; the blend alone is not enough, because a tenant with 3 samples would then silently drive decisions.</li>
        <li>Function <code>model_scores_for(org)</code> returns, per (model, task), the tenant&apos;s row where it has one, else the baseline, with <code>source</code> = <code>tenant</code> or <code>baseline</code>.</li>
      </ul>

      <ScoreBlend />

      <h2>Evaluations</h2>
      <ul>
        <li>Creating a run freezes its dataset in the same database step. One result per (run, item, model) is a database rule, which makes a crashed worker safe to resume.</li>
        <li>Calls go through the normal gateway path with a system key (billed, limited, logged) and <code>Cache-Control: no-store</code>, so an evaluation measures the model. The cost on a result equals its request-log row (<code>x-gateway-cost-usd</code>).</li>
        <li>Each run shows an estimate as a range (0.7× to 1.6×) computed from the dataset&apos;s real sizes and the tenant&apos;s prices, and has a cost cap (default 1.5× the high end).</li>
        <li><strong>Judge:</strong> default <code>gpt-5-mini</code>, temperature 0, strict JSON <code>&#123;&quot;score&quot;: 0..1, &quot;reason&quot;: …&#125;</code>, one retry on bad JSON, then the item is marked with a judge error (shown as unscored, never counted as 0). Quoted conversation and answers are fenced as data and the judge is told to ignore instructions inside them.</li>
        <li>Report numbers come from database functions: averages count scored answers only, speeds successful calls only, percentiles are nearest-rank.</li>
      </ul>

      <h2>Quality monitors</h2>
      <ul>
        <li>Table <code>quality_monitors</code>: <code>sample_rate</code> (default 0.01), filters <code>model</code>, <code>agent</code> and <code>tag</code> (<code>key=value</code>), <code>rubric_kind</code> (<code>correctness</code>, <code>helpfulness</code>, <code>format_match</code>, <code>custom</code>), <code>judge_model</code> (default <code>gpt-5-mini</code>), <code>daily_budget_usd</code> (default 1), at most 5 per project.</li>
        <li><strong>Sampling</strong> is by hash, not random draws: a request is judged when <code>cityHash64(request_id, seed) mod 1,000,000</code> is below the rate × 1,000,000, so it is stateless and repeatable. Only app traffic of the monitor&apos;s project after its creation, with stored bodies, is considered (not playground, evaluation or monitor traffic, not cache hits, not failures).</li>
        <li>Scores go to <code>gateway.quality_scores</code> (monitor, request, model, agent, use case, nullable <code>score</code>, judge model and cost, error). Readers take the newest row per (monitor, request) and count only rows with a score. The daily budget is checked before every judge call (concurrency 4, so it can overshoot by up to 4 calls).</li>
        <li>A monitor without stored bodies reports a status naming the setting to turn on; unreadable answers become &quot;not judged&quot; rows.</li>
      </ul>

      <h2>Recommendation rules</h2>
      <table>
        <thead><tr><th>Constant</th><th>Value</th><th>Meaning</th></tr></thead>
        <tbody>
          <tr><td>quality tolerance</td><td>0.02</td><td>A <em>cheaper</em> option may be at most this much lower in quality.</td></tr>
          <tr><td>minimum saving</td><td>30%</td><td>A cheaper option must cost at most 70% of the current model for the same tokens.</td></tr>
          <tr><td>quality gain</td><td>0.05</td><td>A <em>better</em> option must be at least this much higher...</td></tr>
          <tr><td>similar cost</td><td>×1.10</td><td>...at no more than 110% of the current cost.</td></tr>
          <tr><td>minimum samples</td><td>30</td><td>The current model needs this many of the tenant&apos;s own scored samples for the use case (else <code>insufficient</code>).</td></tr>
          <tr><td>minimum requests</td><td>20</td><td>A use case needs this many successful app requests in 30 days to get a card.</td></tr>
          <tr><td>options per card</td><td>3</td><td>Cheaper first (most saved first), then better (largest gain first).</td></tr>
        </tbody>
      </table>
      <p>
        Per (use case, model) of a project&apos;s last 30 days (app traffic, status below 400, not cache hits). The projected saving is <code>actual spend × (1 − projected cost ratio)</code>, where the ratio compares the same tokens at list prices (the tenant&apos;s own markup included on the dashboard). A model that is both cheaper and clearly better is offered as <em>cheaper</em>. A use case of <code>vision</code> or <code>tool_use</code> only offers models with that ability.
        The rules exist twice, in the dashboard (TypeScript) and in the weekly job (Go), and both are tested against the same worked examples so they cannot drift apart.
      </p>

      <RecommendationRules />

      <h2>The weekly job and its alert</h2>
      <CodeBlock title="suggestionworker" lang="bash" code={worker} />
      <ul>
        <li>One pass reads 30 days of traffic for every project from the analytics store, prices (<code>model_catalog</code> with the service key, so the platform&apos;s default markup applies; it scales all models alike) and scores per organization, runs the rules, and upserts <code>model_suggestions</code> on (project, use case, model, option).</li>
        <li><code>status</code> is <code>new</code>, <code>seen</code>, <code>dismissed</code> or <code>applied</code>. A rerun updates the numbers but never the status a user chose. Rows that stop holding are deleted (new, seen and dismissed); applied ones stay as history. Users may only change <code>status</code>; they cannot create or delete suggestions.</li>
        <li>Only cards with a verdict &quot;ok&quot; (at least 30 own samples on the current model and an option that passes the rules) produce rows. A failing organization or project is reported and does not stop the others.</li>
        <li>The alert rule type <code>suggestion</code> is active while the project (or organization) has <code>new</code> suggestions of kind <code>cheaper</code> worth at least <code>min_savings_usd</code> a month; it resolves when they are seen, dismissed or applied. Severity <code>info</code>.</li>
      </ul>
      <CodeBlock title="Alert rule params" lang="json" code={alertRules} />

      <h2>Trial verdict</h2>
      <p>
        A trial (table <code>canary_trials</code>) compares the average judged score of its canary monitor with its baseline monitor. It is only an opinion: after at least 7 days and 30 judged answers on each side, <em>good</em> when the canary average is no more than 0.02 below the baseline, otherwise <em>worse</em>. Applying or discarding is always the user&apos;s click.
      </p>
      <Callout kind="beta" title="Estimates">Baseline scores are placeholders until measured, and the weekly job&apos;s prices use the platform&apos;s default markup, not an organization&apos;s own. Cached-input and BYOK pricing differences are not modelled.</Callout>
    </>
  );
}
