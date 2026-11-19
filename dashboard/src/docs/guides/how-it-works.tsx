// Sources: docs/decisions.md (modules 1.6-1.14 providers/failover/credentials, 1.15-1.17 limits/budgets/cache, 2.8 billing, Phase order + Intelligence design D8),
// gateway/internal/server/failover.go (3 routes, 60 s budget), gateway/internal/server/chat.go (order of steps).
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { RequestPathDiagram, SavingsLevers, WhoPays } from "@/components/docs/diagrams";
import { Steps } from "@/components/docs/steps";

export default function HowItWorks() {
  return (
    <>
      <h2>What it is</h2>
      <p>
        AI Gateway sits between your app and the AI companies (OpenAI, Anthropic Claude, Google Gemini, DeepSeek, Azure OpenAI, Amazon Bedrock). Instead of calling each company
        directly, your app calls the gateway. Your code barely changes: you change <strong>the address and the key</strong>, and keep using the same libraries.
      </p>
      <p>In return, every request goes through one place that can protect your budget, keep your app running when a provider has a bad day, and learn what each part of your app really needs.</p>

      <h2>What happens to a request</h2>
      <RequestPathDiagram />
      <Steps>
        <li><strong>Check.</strong> Is the key valid and not expired? Is the caller allowed (IP address list)? Is it within the key&apos;s limits per minute, and within its spending budget or your prepaid credit? If not, the request is refused before any money is spent.</li>
        <li><strong>Cache.</strong> If you turned caching on and this question was answered before, the saved answer comes back immediately and costs nothing. <Link href="/docs/guides/caching">More on caching</Link>.</li>
        <li><strong>Choose.</strong> Which model should answer? Your code can name one, but you can also decide centrally with agents and rules, or let the gateway pick. <Link href="/docs/guides/choosing-models">More on choosing models</Link>.</li>
        <li><strong>Provider.</strong> The gateway calls the model&apos;s provider. If that provider fails, is overloaded, or says it is busy, the gateway tries another route (at most 3 per request, within 60 seconds) and your app still gets an answer.</li>
      </Steps>
      <p>After the answer is on its way back, the gateway writes a record of the request (who, which model, how long, what it cost). That happens afterwards, so it never makes an answer slower. The record feeds the logs, the usage charts, alerts and the quality tools.</p>

      <h2>Where the savings come from</h2>
      <ul>
        <li><strong>Repeats cost nothing.</strong> A saved answer is free: no provider call, no tokens, no budget used.</li>
        <li><strong>The right-sized model.</strong> Many tasks (tagging tickets, extracting fields) do not need the most expensive model. The Intelligence tools measure on <em>your own</em> data whether a cheaper model is good enough, and only then suggest it.</li>
        <li><strong>No surprises.</strong> Budgets stop a runaway key. Alerts tell you before a limit is reached.</li>
        <li><strong>Backups.</strong> When a provider fails, requests move to another one, so an outage is not your outage.</li>
      </ul>

      <Callout kind="tip" title="Nothing changes behind your back">
        The gateway never switches a model on its own because a score looked good. It shows you what it found; changing what runs is always a click from you (Apply, or a trial you start and finish yourself).
      </Callout>

      <SavingsLevers />

      <h2>Who pays the AI companies</h2>
      <p>You choose, for your whole organization, a project, or a single key:</p>
      <ul>
        <li><strong>Our keys:</strong> requests use our accounts with the providers. You pay from credit you add in advance (the provider&apos;s price plus a small markup).</li>
        <li><strong>Your own keys:</strong> you add your provider keys; the providers bill you directly and the gateway only adds its small platform fee.</li>
        <li><strong>Hybrid:</strong> your own key where you have one, ours where you do not. A fallback from your key to ours is off unless you turn it on.</li>
      </ul>

      <WhoPays />

      <h2>Where to go next</h2>
      <ul>
        <li>Keep spending under control: <Link href="/docs/guides/control-costs">Control costs</Link>.</li>
        <li>See what your apps did: <Link href="/docs/guides/seeing-what-happens">Seeing what happens</Link>.</li>
        <li>Change a model without changing code: <Link href="/docs/guides/choosing-models">Choosing models</Link>.</li>
        <li>Find out if a cheaper model is good enough: <Link href="/docs/guides/test-before-you-switch">Test before you switch</Link>.</li>
        <li>Save money step by step: <Link href="/docs/guides/save-money-safely">Save money safely</Link>, <Link href="/docs/guides/auto-routing">Automatic model choice</Link> and <Link href="/docs/guides/cheaper-first-and-experiments">Cheaper model first and experiments</Link>.</li>
        <li>What is still an estimate or missing: <Link href="/docs/guides/limits-and-beta">What is beta, and the limits</Link>; quick answers: <Link href="/docs/guides/faq">FAQ</Link>.</li>
        <li>Building with it? <Link href="/docs/developers/quickstart">Quickstart</Link>.</li>
      </ul>

      <Callout kind="beta" title="An early version">
        This is a young product. For example, payments use a test payment provider for now, and some estimates (such as the starting quality scores of models) are marked as estimates until you measure them on your own data.
      </Callout>
    </>
  );
}
