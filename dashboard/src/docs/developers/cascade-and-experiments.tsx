// Sources: gateway/internal/cascade/cascade.go (Config, Check, Record), gateway/internal/server/cascade.go (planCascade, tryCheap, finishCascade, carry), gateway/internal/server/limits.go, budget.go, credits.go,
// gateway/internal/selection/selection.go (matchRule, split_pct), gateway/internal/server/reqlog.go (rollOf, addTag), gateway/internal/server/autoroute.go (exploration), dashboard/src/lib/trial-math.ts,
// supabase/migrations 33 (cascade column), 34 (split_pct), 35-37 (canary_trials), decisions.md 3.14a / 3.14b-1 / 3.14b-2.
import { CanarySplit, CascadeFlow } from "@/components/docs/diagrams";
import { Callout } from "@/components/docs/callout";
import { CodeBlock } from "@/components/docs/code-block";

const config = `// model_profiles.cascade  ({} = off)
{ "model": "gpt-5-nano", "checks": ["empty", "refusal", "json"] }   // "checks" optional: missing = all three`;

const record = `// gateway.requests.cascade (one JSON per request that ran a cascade)
{
  "cheap": "gpt-5-nano", "strong": "gpt-5", "escalated": true,
  "steps": [
    {"model": "gpt-5-nano", "role": "cheap",  "outcome": "rejected", "check": "refusal", "reason": "the answer is a refusal", "cost_usd": 0.00001, "tokens": 15, "latency_ms": 310},
    {"model": "gpt-5",      "role": "strong", "outcome": "ok",                                                              "cost_usd": 0.00007, "tokens": 15, "latency_ms": 940}
  ]
}`;

export default function CascadeRef() {
  return (
    <>
      <h2>Cheaper model first (cascade)</h2>
      <p>
        An agent can carry a <code>cascade</code> setting. The <em>strong</em> model is whatever the agent&apos;s normal decision resolves to (specific, default or auto); only the cheap model is new. It applies to <code>POST /v1/chat/completions</code> without streaming; other endpoints ignore the setting.
      </p>
      <CodeBlock title="Setting" lang="json" code={config} />
      <ol>
        <li>The cheap model answers, with its own failover across the cheap model&apos;s routes. It gets at most half of the request budget (60 s), so a slow cheap model cannot starve the strong one.</li>
        <li>The answer is checked. <em>Pass:</em> it is returned (<code>x-model-used</code> is the cheap model). <em>Fail,</em> or the cheap model failed on every route: the answer is discarded and the request runs once on the strong model with the normal failover.</li>
      </ol>

      <CascadeFlow />

      <h2>The checks</h2>
      <table>
        <thead><tr><th>Check</th><th>Fails when</th></tr></thead>
        <tbody>
          <tr><td><code>empty</code></td><td>no text, no tool call and no refusal field; or the answer cannot be read at all.</td></tr>
          <tr><td><code>refusal</code></td><td><code>message.refusal</code> is set; or <code>finish_reason</code> is <code>content_filter</code>; or an answer of at most 400 characters <em>starts with</em> a refusal phrase such as &quot;I&apos;m sorry, but I can&apos;t&quot;, &quot;I cannot assist&quot;, &quot;As an AI language model, I cannot&quot;. Longer answers are never judged a refusal by phrase.</td></tr>
          <tr><td><code>json</code></td><td>only when the request has <code>response_format</code> <code>json_object</code> or <code>json_schema</code> (and the answer has no tool calls): the answer is not valid JSON, is not an object for <code>json_object</code>, or does not satisfy the schema. Schema support is a deliberate subset: top-level and nested <code>type</code>, <code>required</code> keys, <code>properties</code> types and <code>items</code> types. Patterns, ranges and <code>oneOf</code> are not checked.</td></tr>
        </tbody>
      </table>

      <h2>Billing and logging</h2>
      <ul>
        <li><strong>The tenant pays for every call made.</strong> The token, budget and credit reservations are made for the sum of the two worst cases. A rejected cheap call stays charged even if the strong call then fails (the strong reservation is returned).</li>
        <li><code>x-gateway-cost-usd</code> and the logged <code>cost_usd</code> and token counts are the sum of both calls, and they are equal.</li>
        <li>The request row gets a <code>cascade</code> JSON with a step per call. The Auto routing page summarizes how many cheap answers were kept, why others were rejected, and the money spent on thrown-away answers.</li>
        <li>An accepted cheap answer is never stored in the exact or meaning-based cache (those keys belong to the strong model).</li>
      </ul>
      <CodeBlock title="Record of an escalated request" lang="json" code={record} />

      <h3>When it is skipped</h3>
      <p>The cascade never fails a request. When it cannot run, <code>x-gateway-cascade</code> is <code>skipped: &lt;reason&gt;</code> and the strong model answers normally. Reasons: <code>streaming</code>; the cheap model is not in the catalog, is the same as the strong one, is not allowed for the key, cannot chat, lacks a feature the request needs (tools, images), has no usable route, or its circuit is open.</p>

      <h2>Canary split on a rule</h2>
      <p>
        A <code>model</code> rule can have <code>split_pct</code> from 1 to 99 (100 = a normal rule; the database refuses a split on other actions). Each request has a <em>roll</em> from 0 to 99: FNV-1a (32-bit) of <code>&quot;canary:&quot; + request id</code>, modulo 100. A split rule applies when <code>roll &lt; split_pct</code>; otherwise it is skipped
        and the next rule (or the requested model) decides. The explanation says &quot;rule … is a N% split and this request is not in it&quot;.
      </p>
      <ul>
        <li><code>x-selection-reason</code> is <code>rule &lt;id8&gt; (canary N%)</code> for requests in the split.</li>
        <li>Those requests are tagged <code>experiment=canary</code> and <code>canary_rule=&lt;first 8 characters of the rule id&gt;</code>.</li>
        <li>The dashboard&apos;s <em>Why this model?</em> uses roll 0 (always &quot;in the split&quot;).</li>
      </ul>

      <h2>Exploration</h2>
      <p>
        <code>limits.explore_pct</code> on an agent in <code>auto</code> mode (0 to 10, capped at 10, off by default). A request whose <code>&quot;explore:&quot; + request id</code> roll is below it goes to <strong>ranked #2</strong>, the router&apos;s runner-up, if there is one. Exploration neither reads nor writes the sticky session.
        The routing record has <code>&quot;explored&quot;: true</code>, the reason ends with <code>exploration (runner-up)</code>, and the request is tagged <code>experiment=explore</code>.
      </p>

      <CanarySplit />

      <h2>Judging experiments and trials</h2>
      <p>
        A quality monitor with tag filter <code>experiment=explore</code>, <code>experiment=canary</code> or <code>canary_rule=&lt;id8&gt;</code> judges exactly those requests (it needs stored bodies). The dashboard&apos;s <strong>Try on 10% of traffic</strong> creates, in one step, a project rule with <code>split_pct = 10</code>, a canary monitor (50% of the tagged traffic) and a baseline monitor
        (5% of the current model&apos;s traffic), both with judge <code>gpt-5-mini</code> and a $1 daily cap, and a <code>canary_trials</code> row. Applying sets the rule&apos;s <code>split_pct</code> to 100; discarding deletes the rule; both pause the monitors.
      </p>
      <Callout kind="note" title="Constraints">One running trial per project and model name. A trial&apos;s project, models and start time cannot be changed by users. Trials are never deleted, so they stay as a record of what was tried.</Callout>
    </>
  );
}
