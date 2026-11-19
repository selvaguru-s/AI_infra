// Sources: dashboard/src/lib/roles.ts (the nine Intelligence menu pages), and the guides this page summarises: choosing-models, test-before-you-switch,
// quality-over-time, auto-routing, save-money-safely, cheaper-first-and-experiments. Numbers here are copied from those pages; change them together.
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { Example } from "@/components/docs/example";

const ROWS: { page: string; href: string; job: string; kind: string }[] = [
  { page: "Agents", href: "/agents", job: "A name for a job (support-bot) that says which model it uses", kind: "Choose" },
  { page: "Model rules", href: "/rules", job: "Swap one model for another, centrally, for all or a share of requests", kind: "Choose" },
  { page: "Auto routing", href: "/routing", job: "Let the gateway pick the model for each request, and see why", kind: "Choose" },
  { page: "Prompts", href: "/prompts", job: "Keep your instructions here, with history and labels", kind: "Test" },
  { page: "Datasets", href: "/datasets", job: "Saved example questions to test with", kind: "Test" },
  { page: "Evaluations", href: "/evals", job: "Run a dataset through models and score the answers", kind: "Test" },
  { page: "Quality", href: "/quality", job: "Watch answer quality on live traffic, and get warned of a drop", kind: "Measure" },
  { page: "Savings", href: "/savings", job: "See where money goes and what would cost less", kind: "Save" },
  { page: "Recommendations", href: "/advisor", job: "Cheaper or better model suggestions, with a safe 10% trial", kind: "Save" },
];

export default function IntelligenceOverview() {
  return (
    <>
      <p>
        The <strong>Intelligence</strong> menu has nine pages. Together they answer one question: <em>which model should each job in my app use, and can I prove it?</em> This page explains every one of them in one place, in the order you would use them.
      </p>

      <h2>The nine pages at a glance</h2>
      <div className="not-prose overflow-x-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="bg-muted text-left">
            <tr><th className="p-2 font-medium">Page</th><th className="p-2 font-medium">What it does</th><th className="p-2 font-medium">Group</th></tr>
          </thead>
          <tbody>
            {ROWS.map((r) => (
              <tr key={r.page} className="border-t">
                <td className="p-2 whitespace-nowrap"><strong>{r.page}</strong> <span className="text-muted-foreground">({r.href})</span></td>
                <td className="p-2">{r.job}</td>
                <td className="p-2 whitespace-nowrap">{r.kind}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>How they fit together</h2>
      <ol>
        <li><strong>Choose</strong> which model a job uses (Agents, Model rules, Auto routing).</li>
        <li><strong>Test</strong> a change on your own examples before it goes live (Prompts, Datasets, Evaluations).</li>
        <li><strong>Measure</strong> quality on real traffic after it goes live (Quality).</li>
        <li><strong>Save</strong> money: the gateway finds cheaper options and proves them (Savings, Recommendations).</li>
      </ol>
      <p>
        Nothing here changes a model on its own because a score looked good. The gateway shows you what it found; changing what runs is always a click from you (Apply, or a trial you start and finish yourself).
      </p>

      <h2>1. Agents</h2>
      <p>
        An <strong>agent</strong> is a named setting for one job in your app, such as <code>support-bot</code>. Your app asks for <code>@support-bot</code> (or sends an <code>X-Agent</code> header, or the agent is attached to an API key), and you decide in the dashboard which model that name means.
        To switch models you edit the agent; there is no code change and no deploy.
      </p>
      <ul>
        <li><strong>A specific model:</strong> the agent always uses it, with optional backup models if it fails.</li>
        <li><strong>The default model:</strong> whatever you set as the project or organization default.</li>
        <li><strong>Automatic:</strong> the gateway picks per request (see Auto routing below).</li>
        <li><strong>Lock:</strong> ignore the model written in the code, so the agent always wins.</li>
        <li><strong>Cheaper model first:</strong> try a cheap model, check the answer (empty? a refusal? invalid JSON?), and move up to the normal model only if it fails. Both calls are billed.</li>
        <li><strong>Explore the runner-up:</strong> send up to 10% of automatic requests to the second-best model, so the gateway can learn from them.</li>
      </ul>
      <p>More: <Link href="/docs/guides/choosing-models">Choosing models</Link>, <Link href="/docs/guides/cheaper-first-and-experiments">Cheaper model first and experiments</Link>.</p>

      <h2>2. Model rules</h2>
      <p>
        A <strong>rule</strong> says &quot;when code asks for X, use Y instead&quot;, for example <em>when code asks for <code>gpt-4o*</code>, use <code>gpt-5-mini</code></em>. A rule can cover the whole organization, one project, one agent or one API key; the most specific rule wins.
        A rule can also apply to only a share of requests (1 to 100%). A rule at 10% is a <strong>canary</strong>: a safe way to try a new model on a little traffic.
      </p>
      <p>
        Agents are asked for <em>by your app</em>, by name. Rules are applied <em>by you</em>, centrally, to everything that matches. The exact order in which the gateway decides is in the <Link href="/docs/developers/model-selection">Model selection reference</Link>.
      </p>

      <h2>3. Auto routing</h2>
      <p>
        With an agent in <strong>Automatic</strong> mode the gateway picks the model for each request. It works out the kind of task, drops models that cannot do the job (for example no vision, or too small a context window), drops models below your quality floor, then ranks what is left by your goal:
        cheapest, fastest, best quality or balanced. You can set limits such as a maximum price. A <strong>sticky session</strong> header keeps one conversation on one model.
      </p>
      <p>
        The <strong>Routing</strong> page lists recent decisions, and the <strong>Why this model?</strong> tester shows every candidate&apos;s score and why the winner won. More: <Link href="/docs/guides/auto-routing">Automatic model choice</Link>.
      </p>

      <h2>4. Prompts</h2>
      <p>
        A <strong>stored prompt</strong> is a named set of instructions you edit in the dashboard instead of in code. Your app sends the prompt&apos;s name and the variable parts (for example <code>customer_name</code>) and the gateway fills in the rest.
        Each save creates a new numbered <em>version</em> that never changes afterwards. A <em>label</em> such as <code>production</code> points to the version that live traffic uses.
      </p>
      <ul>
        <li>Saving does not change live traffic; <strong>moving the label does</strong>. Rolling back is moving the label back.</li>
        <li>Logs record which prompt and version produced each answer.</li>
      </ul>

      <h2>5. Datasets</h2>
      <p>
        A <strong>dataset</strong> is a saved list of real questions (and, optionally, the answers you expect). You can sample one from your logs, upload a JSONL file, or save an answer from Compare in the Playground.
        Once an evaluation has used a dataset it is frozen, so scores from different runs stay comparable.
      </p>

      <h2>6. Evaluations</h2>
      <p>
        An <strong>evaluation</strong> runs a dataset through the models (or prompt versions) you choose, and an AI <em>judge</em> scores each answer from 0 to 1. You see a cost estimate first, then a report with each candidate&apos;s average score, cost, speed and failures, which you can export as CSV.
      </p>
      <Example title="What a report tells you">
        <p>On 50 support questions, <code>gpt-5</code> scores 0.93 and <code>gpt-5-mini</code> scores 0.91 at about a fifth of the price. The 0.02 gap is small enough that the cheaper model is probably good enough for this job.</p>
      </Example>
      <p>More: <Link href="/docs/guides/test-before-you-switch">Test before you switch</Link>.</p>

      <h2>7. Quality</h2>
      <p>
        Evaluations test sample questions once. <strong>Quality</strong> measures real answers continuously, from three sources: thumbs up or down sent by your app or clicked in Logs, <strong>quality monitors</strong> (a judge scores a small share of live requests, 1% by default, with a daily budget, default $1), and your evaluation results.
      </p>
      <ul>
        <li>The Quality page charts the average score over time for each model or agent, with a table of the same numbers.</li>
        <li>A <strong>quality-drop alert</strong> fires when the last 7 days fall more than 0.05 below the 7 days before (and only with at least 30 scores in each period).</li>
        <li>Monitors need stored request bodies; if that setting is off, the monitor says which one to turn on.</li>
        <li>The gateway also labels each request with its kind of work (classification, extraction, code, and so on), so scores are per job, not just per model.</li>
      </ul>
      <p>More: <Link href="/docs/guides/quality-over-time">Quality over time</Link>.</p>

      <h2>8. Savings</h2>
      <p>
        The <strong>Savings</strong> page reads the last 30 days of your real traffic and lists places where it could have cost less, each with an estimated amount. It looks for six patterns:
      </p>
      <ul>
        <li><strong>Repeated identical prompts:</strong> the same question paid for again (turn caching on).</li>
        <li><strong>Long system prompts without provider caching:</strong> a discount you are not using.</li>
        <li><strong>Big models giving tiny answers:</strong> a smaller model would do.</li>
        <li><strong>Errors that were still billed.</strong></li>
        <li><strong>max_tokens far above the real answer.</strong></li>
        <li><strong>Retries and failovers</strong> that cost extra.</li>
      </ul>
      <p>
        Every figure is an estimate and nothing changes until you press a button. A new project with little traffic shows &quot;No savings found&quot;.
      </p>

      <h2>9. Recommendations</h2>
      <p>
        <strong>Recommendations</strong> looks at the last 30 days of real traffic. For each kind of work and model you use, it finds models that are at least 30% cheaper with quality no more than 0.02 lower, or at least 0.05 better at about the same price, and shows up to three options with the projected monthly saving.
        It only suggests when your current model has at least 30 of your own scored samples for that kind of work.
      </p>
      <ul>
        <li><strong>Confirm with an evaluation:</strong> opens the wizard with both models chosen.</li>
        <li><strong>Apply:</strong> adds a normal rule to the project. A rule matches the model name, so it also moves the project&apos;s other requests for that name; the dialog lists them.</li>
        <li><strong>Try on 10% of traffic:</strong> adds a 10% rule and two quality monitors. After 7 days and 30 judged answers on each side it gives an opinion, and you press Apply or Discard.</li>
        <li><strong>Weekly suggestions:</strong> a scheduled job finds new options and an alert rule can tell you; one you ignore disappears when it stops being true.</li>
      </ul>
      <p>More: <Link href="/docs/guides/save-money-safely">Save money safely</Link>.</p>

      <h2>A typical path, start to finish</h2>
      <ol>
        <li>Create an agent <code>support-bot</code> on a strong model and use <code>@support-bot</code> in your app.</li>
        <li>Move the instructions into a stored prompt and label a version <code>production</code>.</li>
        <li>Sample a dataset from your logs. Run an evaluation of your model against a cheaper one.</li>
        <li>Turn on a quality monitor so live answers keep being scored.</li>
        <li>Recommendations suggests the cheaper model. Press <strong>Try on 10% of traffic</strong> and wait for the opinion.</li>
        <li>If it is good enough, press Apply. Savings shows the effect, and Quality warns you if scores slip afterwards.</li>
      </ol>

      <Callout kind="beta" title="Estimates, and test stand-ins">
        Starting model scores are our estimates until you measure your own; the judge, providers and payment in a local demo are test stand-ins, so demo numbers are not real quality or cost. See <Link href="/docs/guides/limits-and-beta">What is beta, and the limits</Link>.
      </Callout>
    </>
  );
}
