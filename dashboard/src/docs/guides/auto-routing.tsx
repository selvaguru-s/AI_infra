// Sources: gateway/internal/router/router.go (goalWeights, FloorFraction 0.90 / 0.95, filters), gateway/internal/server/autoroute.go, routing/sessions.go (30 minutes),
// decisions.md 3.13a-c, 3.12a (blend, 30-sample rule), tests (autoroute_test.go, auto_e2e.py).
import { AutoPipelineGuide, GoalWeights } from "@/components/docs/diagrams";
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { Example } from "@/components/docs/example";
import { Steps } from "@/components/docs/steps";

export default function AutoRouting() {
  return (
    <>
      <p>
        Instead of naming a model, your app (or an agent, or a rule) can say <code>auto</code>. For every request the gateway then picks the model that best fits the <em>kind of work</em>, within the rules and limits you set, and tells you why.
      </p>

      <h2>What it does for each request</h2>
      <Steps>
        <li><strong>Find the kind of work.</strong> A request with tools is <code>tool_use</code>, one with an image is <code>vision</code>, one that asks for JSON is <code>extraction</code>; for the rest the meaning of the last message decides, within a short time limit (250 ms), and otherwise it counts as <code>general</code>.</li>
        <li><strong>Keep only models that are allowed and able.</strong> The key may use the model; your agent&apos;s list and price or speed limits allow it; it has a working provider route that is not paused after failures; it can handle images, tools and the length of this request; and it has a quality score. Models with no score are left out, not guessed at.</li>
        <li><strong>Set a quality bar.</strong> Models scoring below 90% of the best remaining model are dropped (95% for hard prompts), so a cheap choice cannot be much worse.</li>
        <li><strong>Score the rest by your goal</strong> (below) from quality, estimated cost of <em>this</em> request, and recent speed.</li>
        <li><strong>Pick the best.</strong> The next two best are lined up as backups, ahead of the agent&apos;s own backups, so if the first fails the answer comes from the second.</li>
      </Steps>

      <AutoPipelineGuide />

      <h2>The four goals</h2>
      <table>
        <thead><tr><th>Goal</th><th>It prefers</th><th>Weights (quality / cost / speed)</th></tr></thead>
        <tbody>
          <tr><td><strong>Balanced</strong> (the default)</td><td>Quality first; cost and speed matter</td><td>0.60 / 0.30 / 0.10</td></tr>
          <tr><td><strong>Cost</strong></td><td>The cheapest model that is still good enough</td><td>0.40 / 0.50 / 0.10</td></tr>
          <tr><td><strong>Quality</strong></td><td>The best model; cost matters little</td><td>0.85 / 0.10 / 0.05</td></tr>
          <tr><td><strong>Speed</strong></td><td>Quick answers</td><td>0.50 / 0.10 / 0.40</td></tr>
        </tbody>
      </table>
      <p>Set the goal on an agent or a rule, or per request with the header <code>x-gateway-goal</code>. A locked agent keeps its own goal.</p>
      <Example title="Three models, two goals (made-up numbers to show the arithmetic)">
        <p>Model A: quality 0.94, $0.0010 for this request. Model B: quality 0.93, $0.0002. Model C: quality 0.88, $0.0001. Every model passes the 90% bar (0.846). Each of quality and cost is rescaled so the best is 1 and the worst 0 among these three. Speed is ignored here.</p>
        <p><strong>Cost goal</strong> (0.40 × quality − 0.50 × cost): A = 0.40 − 0.50 = −0.10, B = 0.33 − 0.06 = <strong>0.28</strong>, C = 0 − 0 = 0. B wins: almost as good as A at a fifth of the price.</p>
        <p><strong>Quality goal</strong> (0.85 × quality − 0.10 × cost): A = 0.85 − 0.10 = <strong>0.75</strong>, B = 0.71 − 0.01 = 0.70, C = 0. A wins.</p>
      </Example>

      <GoalWeights />

      <h2>Your data or our estimate?</h2>
      <p>The quality number used is yours only when you have at least 30 of your own samples for that kind of work; otherwise the estimate for that kind of work is used, then the model&apos;s general estimate. See <Link href="/docs/guides/quality-over-time">Quality over time</Link>.</p>

      <h2>Conversations stay put</h2>
      <p>Within a conversation the gateway keeps the same model for 30 minutes (the session is recognised from a session id header, or from the system prompt and first message), so a chat does not switch models mid-way. If that model stops being a valid choice (a limit, a paused provider, a missing ability), the request is routed again.</p>

      <h2>Limits you can put on an agent</h2>
      <ul>
        <li>a maximum input price and output price (US dollars per million tokens);</li>
        <li>a maximum typical latency (the slowest 5% of recent requests, in milliseconds);</li>
        <li>a list of the only models it may choose from.</li>
      </ul>

      <h2>Seeing why</h2>
      <ul>
        <li>The response headers say <code>x-selection-mode: auto</code> and a reason such as <code>auto (goal cost, task extraction)</code>.</li>
        <li>The <strong>Auto routing</strong> page lists recent decisions: the task, the goal, the model chosen and the one that answered. Open <em>Details</em> for every candidate&apos;s score, quality (yours or our estimate), estimated cost and speed, and the models that were left out with the reason.</li>
        <li><strong>Why this model?</strong> on the Rules page: type a sample prompt and a goal and see the same decision without sending anything.</li>
      </ul>

      <Callout kind="beta" title="Estimates in, estimates out">
        Until you have measured your models, the choice rests on our estimated scores. Treat early choices as a starting point, run evaluations for your important jobs, and watch the Auto routing page. Automatic choice works on chat, messages and responses requests; not on embeddings.
      </Callout>
    </>
  );
}
