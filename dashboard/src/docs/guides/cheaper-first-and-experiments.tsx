// Sources: decisions.md 3.14a (cascade), 3.14b-1 (canary split, exploration), 3.14b-2 (trials); gateway/internal/cascade/cascade.go, gateway/internal/server/cascade.go,
// gateway/internal/selection/selection.go (split rule), gateway/internal/server/autoroute.go (exploration), tests/e2e/cascade_e2e.py and experiment_e2e.py (costs, counts).
import { CanarySplit, CascadeFlow } from "@/components/docs/diagrams";
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { Example } from "@/components/docs/example";
import { Steps } from "@/components/docs/steps";

export default function CheaperFirstAndExperiments() {
  return (
    <>
      <h2>Cheaper model first</h2>
      <p>
        On an agent you can switch on <strong>Try a cheaper model first</strong> and pick a cheap model. For each request:
      </p>
      <Steps>
        <li>The cheap model answers first.</li>
        <li>The gateway <strong>checks the answer</strong>: is it empty (no text and no tool call)? Is it a refusal (&quot;I&apos;m sorry, but I can&apos;t…&quot;)? If the request asked for JSON, is the answer valid JSON that fits the schema you gave? You choose which checks apply.</li>
        <li>If it passes, that answer is returned and you paid for one cheap call.</li>
        <li>If it fails, or the cheap model itself failed, the request runs <strong>once</strong> on the agent&apos;s normal model and that answer is returned.</li>
      </Steps>
      <Example title="What it costs (example prices)">
        <p>Suppose a cheap call costs $0.00001 and the normal model $0.00007. When the cheap answer is accepted you pay <strong>$0.00001</strong>. When it is rejected you pay for both: <strong>$0.00008</strong>, because the cheap call was really made.</p>
        <p>It pays off when most cheap answers are accepted. The Auto routing page shows how many were kept, how many moved to the normal model, why, and how much was spent on answers that were thrown away.</p>
      </Example>
      <ul>
        <li>The response header <code>x-gateway-cascade</code> says <code>accepted</code> or <code>escalated</code>, and the logged cost covers both calls.</li>
        <li>It is skipped, and the header says why, for streaming requests (a streamed answer cannot be checked before it is sent), when the key may not use the cheap model, when it cannot do what the request needs (tools, images), when it has no working route, or when it is paused after failures.</li>
        <li>An accepted cheap answer is not saved in the cache under the normal model&apos;s name.</li>
      </ul>
      <Callout kind="beta" title="Today">Cheaper-model-first works on chat completions requests that do not stream. A quick AI check of the cheap answer (beyond the empty, refusal and JSON checks) is not built yet.</Callout>

      <CascadeFlow />

      <h2>Test a model on a share of traffic</h2>
      <p>
        A rule that swaps one model for another can apply to <strong>only a share</strong> of the matching requests, for example 10%. The other 90% carry on exactly as before. Requests are assigned by their id, so the share is steady and repeatable. The simple way to use this is the
        <strong> Try on 10% of traffic</strong> button (see <Link href="/docs/guides/save-money-safely">Save money safely</Link>), which also sets up the quality checks for you.
      </p>

      <h2>Learn from a small share: exploration</h2>
      <p>
        An agent in automatic mode can have <strong>Explore the runner-up</strong> set to a small percentage (up to 10). That share of its requests goes to the second-best model, so its real quality can be measured instead of guessed. The runner-up already passed the quality bar, so it is never a model the router considers too weak.
        Exploration never moves a conversation: a session keeps its model.
      </p>

      <CanarySplit />

      <h2>How experiments get judged</h2>
      <p>
        Canary and exploration requests are tagged (<code>experiment=canary</code> or <code>experiment=explore</code>). Create a quality monitor filtered on that tag and it judges them in the background (see <Link href="/docs/guides/quality-over-time">Quality over time</Link>).
        A 10% trial creates its monitors for you; for exploration you create the monitor yourself.
      </p>
    </>
  );
}
