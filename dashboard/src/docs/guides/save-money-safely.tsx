// Sources: dashboard/src/lib/advisor-math.ts and gateway/internal/advisor/advisor.go (rules 0.02 / 30% / 0.05, 30 samples, 3 options), decisions.md 3.12b, 3.14b-2,
// dashboard/src/lib/trial-math.ts (10% split, 7 days, 30 judged answers per side, tolerance 0.02, monitor sample rates), tests/e2e/suggestions_e2e.py (96% / $4.80 example from real catalog prices).
import { SavingsLoop, WeeklyTimeline } from "@/components/docs/diagrams";
import { Callout } from "@/components/docs/callout";
import { Example } from "@/components/docs/example";
import { Steps } from "@/components/docs/steps";

export default function SaveMoneySafely() {
  return (
    <>
      <p>
        The idea is simple: find kinds of work where a cheaper model is good enough, <em>prove it on your own traffic</em>, and only then switch. Every step is a click from you; the gateway never changes a model by itself.
      </p>

      <SavingsLoop />

      <h2>Recommendations</h2>
      <p>
        The <strong>Recommendations</strong> page looks at the last 30 days of your real traffic. For each kind of work and model that you use, it looks for other models that are either:
      </p>
      <ul>
        <li><strong>Cheaper:</strong> at least 30% cheaper, with quality no more than 0.02 lower; or</li>
        <li><strong>Better:</strong> quality at least 0.05 higher, at about the same price (at most 10% more).</li>
      </ul>
      <p>
        It shows up to three options per card, with the projected monthly saving. It only makes a suggestion when your <em>current</em> model has at least 30 of your own scored samples for that kind of work; otherwise the card says &quot;not enough data&quot; and offers to run an evaluation.
        An option based on our estimate (not yet measured by you) is labelled as an estimate.
      </p>
      <Example title="Tagging support tickets">
        <p>Assume tickets are tagged with <code>gpt-5</code> and cost $10 last month, with about 10 input tokens for every output token. Your own measurements put <code>gpt-5</code> at 0.94 quality; <code>gpt-5-nano</code> scores 0.93.</p>
        <p>0.93 is within 0.02 of 0.94. At the catalog&apos;s example prices the same tokens cost about 4% as much on <code>gpt-5-nano</code>, so the card reads &quot;save about 96%, about <strong>$9.60 a month</strong>&quot;. The saving is scaled from what you actually spent, so caching discounts you already get are respected.</p>
      </Example>

      <h2>What you can do with a recommendation</h2>
      <ul>
        <li><strong>Confirm with an evaluation:</strong> opens the evaluation wizard with both models chosen, to measure on your own examples.</li>
        <li><strong>Apply:</strong> adds a normal rule to the project (&quot;use the cheaper model instead&quot;), visible and removable on the Model rules page. A rule matches the <em>model name</em>, not the kind of work, so applying it for one job also moves the project&apos;s other requests for that model name. The dialog lists them.</li>
        <li><strong>Try on 10% of traffic:</strong> the careful way, below.</li>
      </ul>

      <h2>Try on 10% of traffic</h2>
      <Steps>
        <li>You press <strong>Try on 10% of traffic</strong>. The gateway adds a rule that sends 10% of the requests for that model name to the new model; the other 90% carry on as before. It also creates two quality monitors: one judges the new model&apos;s answers, one judges the current model&apos;s.</li>
        <li>You wait. The page shows each model&apos;s average judged score and how many answers were judged. After <strong>7 days</strong> and at least <strong>30 judged answers on each side</strong> it gives its opinion: the new model is &quot;good enough&quot; if its average is no more than 0.02 below the current one.</li>
        <li>You decide. <strong>Apply to all requests</strong> turns the trial rule into a normal rule (100%). <strong>Discard</strong> deletes the rule and goes back to how it was. Either way the trial&apos;s monitors are paused.</li>
      </Steps>
      <Callout kind="note" title="What a trial needs and costs">
        Judging needs stored request bodies, and each trial monitor stops judging at $1 a day. A project can have at most 5 monitors and a trial uses two, so remove old ones you no longer need. Only one trial can run at a time for the same model name.
      </Callout>

      <h2>Weekly suggestions</h2>
      <p>
        Once a week a background check runs the same rules over every project&apos;s traffic and saves what it finds. Recommendations then marks new options <strong>New this week</strong>; you can <strong>Dismiss</strong> an option or <strong>Mark all as seen</strong>.
        An alert rule of the type <em>new suggestions</em> can tell you by email, Slack or webhook that something new is waiting (for example only when the saving is at least $10 a month); it closes by itself once you have looked.
        A suggestion that stops being true disappears the next week.
      </p>

      <WeeklyTimeline />

      <Callout kind="beta" title="The weekly check is a scheduled job">
        The weekly check is a program that whoever runs your gateway schedules (for example once a week). Until it runs, the page still shows live recommendations; only the &quot;new this week&quot; flags and the alert depend on it.
      </Callout>
    </>
  );
}
