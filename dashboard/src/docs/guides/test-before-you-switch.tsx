// Sources: decisions.md 3.7 (prompts), 3.8 (datasets), 3.9 (evals + judge + report), 3.6 (Compare), 3.2 (feedback), 3.10 (monitors).
import { EvalPipeline, PromptVersions } from "@/components/docs/diagrams";
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { Steps } from "@/components/docs/steps";

export default function TestBeforeYouSwitch() {
  return (
    <>
      <p>A cheaper model is only a saving if the answers are still good. These tools let you find out <strong>on your own real requests</strong>, before anything changes for your users.</p>

      <h2>Compare: a quick look</h2>
      <p>In the Playground, <strong>Compare</strong> sends one prompt to two to four models at once and shows the answers side by side with the speed and the real cost of each. A good first feeling before a proper test.</p>

      <h2>Prompts: keep your instructions in one place</h2>
      <p>
        A <strong>stored prompt</strong> is a named set of instructions you edit in the dashboard instead of in code. Each save creates a new numbered <em>version</em> that never changes afterwards. A <em>label</em> such as <code>production</code> points to the version that live traffic uses.
        Saving does not change live traffic; moving the label does. Rolling back is moving the label back.
      </p>

      <PromptVersions />

      <h2>Datasets: a fixed set of real examples</h2>
      <p>
        A <strong>dataset</strong> is a list of real questions (and the answers your app gave). You can sample one from your logs, upload a file, or save an answer from Compare. Once an evaluation has used it, the dataset is frozen, so scores from different runs stay comparable.
        Sampling needs stored bodies (see <em>Seeing what happens</em>).
      </p>

      <h2>Evaluations: score the candidates</h2>
      <p>An <strong>evaluation</strong> runs your dataset through the models you pick, and an AI <strong>judge</strong> scores each answer from 0 to 1 against a rubric (correctness, helpfulness, format, or your own). You get a report: average score, speed and cost per model, the worst cases, and a file you can download.</p>
      <Steps>
        <li>Pick a dataset and two or more models (the one you use now, and the cheaper candidates).</li>
        <li>Check the <strong>cost estimate</strong> shown before you start. Every run also has a cost cap, and it stops cleanly if a limit is hit.</li>
        <li>Start. You can watch progress and cancel at any time.</li>
        <li>Read the report. &quot;Best score&quot; is a hint, not a decision: nothing is switched for you.</li>
      </Steps>
      <Callout kind="note" title="The judge is an AI too">Judges can be wrong or biased. The gateway tells the judge to ignore instructions inside the answers it reads, which reduces but does not remove manipulation. Look at the worst cases yourself.</Callout>

      <EvalPipeline />

      <h2>Feedback and monitors: keep checking</h2>
      <p>After you switch, quality can drift. Your app can send a thumbs up or down (or a score) for any answer, and <strong>quality monitors</strong> judge a small share of live requests in the background. The Quality page charts the average over time, and a quality-drop alert tells you when it falls.</p>

      <p>Next: <Link href="/docs/guides/quality-over-time">Quality over time</Link> explains the ongoing checks, and <Link href="/docs/guides/save-money-safely">Save money safely</Link> turns what you measured into a safe switch.</p>

      <Callout kind="beta" title="Estimates versus your data">
        Until you evaluate a model on your own data, its quality score is an <strong>estimate</strong> from our starting table, clearly marked as not verified. Recommendations only count your own measurements once there are at least 30 scored samples.
      </Callout>
    </>
  );
}
