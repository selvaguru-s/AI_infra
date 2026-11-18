// Sources: decisions.md 3.2a/b (feedback), 3.10a/b (monitors, quality page, quality-drop alert), 3.11a/b (use-case labels), 3.12a (scores and the blend);
// docs/usecase-classifier.md (labels), supabase quality_monitors table (defaults: rate 1%, judge gpt-5-mini, $1/day, at most 5 per project).
import { QualityLoop, ScoreBlend } from "@/components/docs/diagrams";
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { Example } from "@/components/docs/example";

export default function QualityOverTime() {
  return (
    <>
      <p>
        Choosing a model once is not enough: providers update models, your prompts change, your users change. These tools keep measuring quality after you have switched, so a slow decline never goes unnoticed.
      </p>

      <QualityLoop />

      <h2>Thumbs from your users</h2>
      <p>
        Your app can send a <strong>thumbs up or down</strong> (or a score from 0 to 1) for any answer, using the request&apos;s id. People with the right role can also click a thumb on a request in Logs.
        Only answers that worked can be rated, one rating per person per request, and sending it again simply updates it. The Usage page shows the thumbs-up rate for each model.
      </p>

      <h2>Quality monitors: a judge in the background</h2>
      <p>
        A <strong>monitor</strong> picks a small share of your live requests (1% unless you change it), asks an AI judge to score each answer from 0 to 1 against a rubric you choose (correct, helpful, right format, or your own words), and records the score.
        You can limit a monitor to one model, one agent or one tag, choose the judge model, and set a <strong>daily judging budget</strong> (default $1): judging stops for the day when it is spent. A project can have up to 5 monitors.
      </p>
      <ul>
        <li>A monitor only looks at traffic that arrives <em>after</em> it was created, and never at tests, the playground, evaluations or other monitors.</li>
        <li>It needs stored request bodies (see <Link href="/docs/guides/seeing-what-happens">Seeing what happens</Link>). If they are off, the monitor says exactly which setting to turn on instead of failing silently.</li>
        <li>Answers a judge cannot read as text (images, tool calls, very long answers) are marked &quot;not judged&quot;, so the share that was really judged stays honest.</li>
      </ul>

      <h2>The Quality page and the quality-drop alert</h2>
      <p>
        <strong>Quality</strong> charts the average judged score over time for each model or agent, with a table beside the chart that carries every number (you never have to tell colours apart). A <strong>quality-drop alert</strong> compares the last few days with the same number of days before
        (by default a fall of more than 0.05 over 7 days, and only when each period has at least 30 scores), so a quiet project never alerts on noise. It reports; it never changes models by itself.
      </p>

      <h2>Kinds of work</h2>
      <p>
        A model can be excellent at one job and poor at another. The gateway therefore labels what each request is <em>for</em>: <code>classification</code>, <code>extraction</code>, <code>summarization</code>, <code>translation</code>, <code>code</code>, <code>creative</code>, <code>qa</code>, <code>reasoning</code>, <code>rewriting</code>,
        <code>tool_use</code>, <code>vision</code>, or <code>other</code>. Clear cases are decided for free (a request with tools is <code>tool_use</code>, one with an image is <code>vision</code>, one that asks for JSON is <code>extraction</code>); the rest are decided by the meaning of the last user message.
        The label is saved with the request in the background, so it never slows an answer. Usage can then show spending by kind of work.
      </p>

      <h2>Model scores: where &quot;how good is this model for this job?&quot; comes from</h2>
      <p>
        For each model and kind of work the gateway keeps one quality number from 0 to 1. It starts from <strong>our estimate</strong> and gradually moves to <strong>your own measurements</strong> (evaluations, monitors and thumbs) as they accumulate:
        with 50 of your own samples your data and our estimate count equally, with more your data counts more. Recommendations and automatic model choice only trust your own number once it has at least 30 samples.
      </p>
      <Example title="How your data takes over">
        <p>Our estimate for a model on classification is 0.80. You measure it 40 times and it averages 0.90.</p>
        <p>Blend = (40 × 0.90 + 50 × 0.80) ÷ (40 + 50) = <strong>0.844</strong>. After 200 measurements at 0.90: (200 × 0.90 + 50 × 0.80) ÷ 250 = <strong>0.88</strong>. The estimate fades as your evidence grows.</p>
      </Example>

      <ScoreBlend />

      <Callout kind="beta" title="Estimates, and a test embedder">
        Our starting scores are estimates based on each model&apos;s tier and are marked as not verified. The kind-of-work labels were measured with a test embedder only (about 64% correct, 10% wrong, the rest labelled <code>other</code>, on a held-out test set); a real embedding model should do clearly better, but that has not been measured yet.
        The gateway prefers to answer <code>other</code> over guessing wrong.
      </Callout>
    </>
  );
}
