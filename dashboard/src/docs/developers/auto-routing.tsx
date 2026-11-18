// Sources: gateway/internal/router/router.go (goalWeights, FloorFraction/FloorFractionHard, filters, typicalOutput, Limits), gateway/internal/server/autoroute.go (planAuto, routeAuto, routingRecord),
// gateway/internal/routing/{scores,latency,sessions}.go, gateway/internal/selection/selection.go (goal precedence), gateway/main.go (AUTO_* settings), decisions.md 3.13a-c.
import { AutoPipelineDev, GoalWeights, StickySession } from "@/components/docs/diagrams";
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { CodeBlock } from "@/components/docs/code-block";
import { GATEWAY } from "../shared";

const request = `curl -i ${GATEWAY}/v1/chat/completions \\
  -H "Authorization: Bearer $GATEWAY_API_KEY" \\
  -H "x-gateway-goal: cost" \\
  -H "X-Gateway-Session-Id: conv-1842" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "auto", "messages": [{"role": "user", "content": "Extract the invoice number as JSON: INV-2041 due Friday."}],
       "response_format": {"type": "json_object"}}'

x-model-requested: auto
x-model-used: gpt-5-mini
x-selection-mode: auto
x-selection-reason: auto (goal cost, task extraction)`;

const limits = `{
  "max_input_price": 3,        // USD per 1M input tokens; models above it are dropped
  "max_output_price": 15,      // USD per 1M output tokens
  "max_latency_ms": 2000,      // p95 latency cap (models with unknown latency are not dropped by it)
  "allowed_models": ["gpt-5", "gpt-5-mini", "gpt-5-nano"],
  "explore_pct": 2             // optional, 0-10: share of requests sent to the runner-up (see Cascade and experiments)
}`;

const record = `{
  "task": "extraction", "task_source": "rule", "difficulty": 2,
  "goal": "cost", "floor": 0.873, "chosen": "gpt-5-mini",
  "sticky": false, "session": "header",
  "prompt_tokens": 40, "expected_output_tokens": 150, "took_ms": 3,
  "ranked": [
    {"model": "gpt-5-mini", "score": 0.0310, "quality": 0.92, "quality_source": "tenant", "samples": 60, "est_cost_usd": 0.0003, "p95_ms": 850},
    {"model": "gpt-5-nano", "score": 0.0000, "quality": 0.90, "quality_source": "baseline", "est_cost_usd": 0.00005}
  ],
  "dropped": [{"Model": "deepseek-chat", "Reason": "no vision support"}]
}`;

export default function AutoRoutingRef() {
  return (
    <>
      <p>
        <code>model: &quot;auto&quot;</code> (or an agent or rule whose mode is automatic) makes the gateway pick a model per request with the engine in <code>internal/router</code>. It works on <code>/v1/chat/completions</code>, <code>/v1/messages</code> and <code>/v1/responses</code>;
        embeddings and <code>count_tokens</code> refuse it with 400 <code>auto_not_supported</code>. If the router is switched off the answer is 400 <code>auto_not_available</code>; if no model can serve the request it is 400 <code>auto_no_model</code>.
      </p>
      <CodeBlock title="An automatic request" lang="bash" code={request} />

      <h2>Pipeline</h2>
      <ol>
        <li>
          <strong>Task.</strong> Free rules first: tools in the request give <code>tool_use</code>, an image gives <code>vision</code>, a JSON <code>response_format</code> gives <code>extraction</code>. Then a per-organization cache keyed by the system prompt (24 h). Then one embedding of the last user message under a hard budget
          (<code>AUTO_CLASSIFY_BUDGET_MS</code>, default 250 ms). Otherwise <code>general</code>. The label is stored on the request row so the background classifier does not embed it again. Difficulty is 1 to 5.
        </li>
        <li>
          <strong>Candidates.</strong> Every chat model of the organization with: the key&apos;s allowlist; a real usable route and credential (a BYOK tenant without a key for a provider drops that provider&apos;s models); a breaker that is not open; the capabilities the request needs (tools, vision); a context window that fits the prompt plus the expected answer;
          the agent&apos;s allowed models, price caps and latency cap; and a quality score. Every drop is recorded with its reason.
        </li>
        <li><strong>Quality floor.</strong> Computed from the best <em>remaining</em> candidate: drop models whose quality is below <code>0.90 ×</code> that best (<code>0.95 ×</code> for difficulty 4 to 5), so a price cap does not make everything else look bad.</li>
        <li>
          <strong>Score.</strong> <code>score = wq·Q − wc·C − wl·L</code> where Q, C and L are each rescaled to 0..1 across the survivors. C is this request&apos;s estimated cost (<code>prompt tokens × input price + expected output tokens × output price</code>, at the tenant&apos;s list price);
          L is the recent p95 latency. An unknown latency counts as the median of the known ones, or 0 if none is known.
        </li>
        <li><strong>Choose.</strong> Highest score; ties go to the higher quality, then the lower cost, then the name (the result never depends on input order). Ranked #2 and #3 become the decision&apos;s fallbacks, followed by the agent&apos;s own fallbacks, inside the usual limit of 3 routes.</li>
      </ol>

      <AutoPipelineDev />

      <h2>Goals</h2>
      <table>
        <thead><tr><th>Goal</th><th>wq</th><th>wc</th><th>wl</th></tr></thead>
        <tbody>
          <tr><td><code>balanced</code> (default, also for an unknown value)</td><td>0.60</td><td>0.30</td><td>0.10</td></tr>
          <tr><td><code>cost</code></td><td>0.40</td><td>0.50</td><td>0.10</td></tr>
          <tr><td><code>quality</code></td><td>0.85</td><td>0.10</td><td>0.05</td></tr>
          <tr><td><code>speed</code></td><td>0.50</td><td>0.10</td><td>0.40</td></tr>
        </tbody>
      </table>
      <p>
        <strong>Precedence:</strong> a locked agent, or an agent named with <code>@</code>, owns the goal (the header is ignored and the explanation says so); otherwise the <code>x-gateway-goal</code> header, then the matching rule&apos;s goal, then the agent&apos;s goal, then <code>balanced</code>.
        An invalid header value is ignored with a note, not rejected.
      </p>
      <p><strong>Expected answer length</strong> (used for cost when you do not send <code>max_tokens</code>): classification 20, extraction 150, tool_use 150, qa 200, vision 250, summarization 300, other 300, reasoning 500, code 600, creative 600 tokens.</p>

      <GoalWeights />

      <h2>Quality and latency inputs</h2>
      <ul>
        <li><strong>Quality.</strong> A tenant&apos;s own row counts only with at least 30 samples (its stored blend is then used); otherwise the baseline for the task, then the baseline <code>general</code> row. A model with no score at all is dropped (&quot;no quality score yet&quot;). Scores are cached <code>AUTO_SCORE_TTL_SECONDS</code> (300).</li>
        <li><strong>Latency.</strong> The p95 of successful, non-cached requests per model over the last <code>AUTO_LATENCY_WINDOW_SECONDS</code> (3600), only for models with at least 20 such requests, refreshed in the background every <code>AUTO_LATENCY_REFRESH_SECONDS</code> (300). Needs the analytics store; without it latency is unknown for every model.</li>
      </ul>

      <h2>Sticky sessions</h2>
      <p>
        Key: organization, project, agent, goal and a session id: the <code>X-Gateway-Session-Id</code> header (up to 200 characters), else a hash of the system prompt and the first user message. The model is remembered in Redis for 30 minutes, renewed by every request, and reused only while it is still a valid candidate for the request in hand
        (not filtered out, above the floor). If failover answers from another model, the session moves to the model that worked. If Redis is unavailable there is simply no stickiness.
      </p>

      <StickySession />

      <h2>Agent limits</h2>
      <CodeBlock title="model_profiles.limits (auto mode)" lang="json" code={limits} />

      <h2>The routing record</h2>
      <p>Each automatic request stores its decision as JSON on the request row (column <code>routing</code>, at most 8 ranked and 20 dropped entries). The Auto routing page and the &quot;Why this model?&quot; tester read the same shape.</p>
      <CodeBlock title="Example record" lang="json" code={record} />
      <Callout kind="note" title="Operator settings">
        <code>AUTO_ROUTER=0</code> switches the router off; the other values above are environment variables of the gateway. The latency source is the analytics store (<code>CLICKHOUSE_URL</code>).
      </Callout>
      <p>See also <Link href="/docs/developers/model-selection">Model selection</Link> for how <code>auto</code> is reached (request, rule or agent) and <Link href="/docs/developers/headers">Headers and errors</Link>.</p>
    </>
  );
}
