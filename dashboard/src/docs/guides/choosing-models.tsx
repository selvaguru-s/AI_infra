// Sources: decisions.md 3.3a-d (selection), gateway/internal/selection/selection.go (order of steps, precedence), PLATFORM_DEFAULT_MODEL default gpt-5-mini (3.3c).
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { RuleScope, SelectionOrderDiagram } from "@/components/docs/diagrams";
import { Example } from "@/components/docs/example";

export default function ChoosingModels() {
  return (
    <>
      <p>
        Normally the model is written in your app&apos;s code (<code>model: &quot;gpt-5&quot;</code>). Changing it means changing code and deploying. These tools let you decide <strong>centrally</strong>, from the dashboard,
        and change your mind in a minute (gateways pick up a change within about a minute).
      </p>

      <h2>Agents: a name for a job</h2>
      <p>
        An <strong>agent</strong> is a named setting for one job in your app, like <code>support-bot</code>. It says which model the job uses, which backup models to try if that one fails, and whether it should
        <em> ignore</em> the model written in the code (&quot;lock&quot;). Attach an agent to an API key, or ask for it by name from code.
      </p>
      <ul>
        <li><strong>A specific model:</strong> always this one.</li>
        <li><strong>The default model:</strong> whatever you set as the project or organization default (and, at the very end, the platform default).</li>
        <li><strong>Automatic:</strong> the gateway picks per request from the kind of task, quality, price and speed (see <Link href="/docs/guides/auto-routing">Automatic model choice</Link>).</li>
      </ul>

      <h2>Rules: swap one model for another</h2>
      <p>
        A <strong>rule</strong> says &quot;when code asks for X, use Y instead&quot;, for example <em>when code asks for <code>gpt-4o*</code>, use <code>gpt-5-mini</code></em>. A rule can apply to the whole organization, one project, one agent or one API key; the most specific rule wins.
        A rule can also apply to only a share of the requests (for example 10%), which is how you try a model carefully.
      </p>

      <RuleScope />

      <h2>The order, in short</h2>
      <SelectionOrderDiagram />
      <p>If the key (or request) names an agent, the agent is found first. Then the first matching rule may change the model. A <em>locked</em> agent can overrule both. Finally your policy is applied: a model the key is not allowed to use is refused clearly, never swapped silently.</p>

      <Example title="Switch a model without touching code">
        <p>Your app calls <code>gpt-4o</code> everywhere. You add a rule: <em>organization, when code asks for <code>gpt-4o</code>, use <code>gpt-5-mini</code></em>. Within about a minute every request for <code>gpt-4o</code> runs on <code>gpt-5-mini</code>.</p>
        <p>Changed your mind? Turn the rule off. The Rules page also shows how many requests each rule changed in the last 30 days.</p>
      </Example>

      <h2>Choosing the provider</h2>
      <p>
        The same model can come from more than one provider, each with its own price: the Models page lists one row per provider. Normally you do not care: the gateway uses the provider an administrator put first and
        switches to the next one if it has a problem. If you do care (for example to use your company&apos;s Bedrock agreement), write the provider before the model, like <code>bedrock/claude-sonnet-5-5</code>.
        Then only that provider is used and there is no switching: if it is down, you get an error instead of an answer from somewhere else. Details: <Link href="/docs/developers/model-selection">Model selection</Link>.
      </p>

      <h2>&quot;Why this model?&quot;</h2>
      <p>On the Rules page you can type a model name (and optionally an agent) and press Explain. The tester runs the same decision as real traffic and shows each step, so you can see exactly which agent, rule or default decided, without sending anything.</p>

      <Callout kind="tip" title="Backups are part of an agent">An agent can list up to 5 backup models. If the main model fails, the backups are tried (within the limit of 3 routes per request).</Callout>
    </>
  );
}
