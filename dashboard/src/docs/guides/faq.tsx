// Sources: every answer points at a verified behaviour documented in the other pages (decisions.md modules cited there).
import Link from "next/link";

export default function Faq() {
  return (
    <>
      <h2>Getting started</h2>
      <h3>Do I have to change my code?</h3>
      <p>Only two things: the address your app calls and the API key. If you use the OpenAI or Anthropic library, the rest stays the same. See the <Link href="/docs/developers/quickstart">Quickstart</Link>.</p>
      <h3>Which models can I use?</h3>
      <p>Models served by Azure AI Foundry (OpenAI GPT models and the other families Azure hosts). The public <Link href="/models">Models page</Link> lists them with prices and what each can do. In the OpenAI format you can call any of them.</p>
      <h3>Can I use my own provider accounts?</h3>
      <p>Yes. Add your provider keys and the providers bill you directly; the gateway adds only a small platform fee. You can also mix: your key where you have one, ours where you do not.</p>

      <h2>Privacy and safety</h2>
      <h3>Are my prompts and answers stored?</h3>
      <p>Not by default. The gateway keeps facts about each request (model, tokens, cost, time). Owners and admins can switch on storing the text, with a retention period of 1 to 365 days. Datasets, evaluations and quality monitors need it.</p>
      <h3>Could another customer see my cached answers?</h3>
      <p>No. Caches are separate for every project of every organization, and the key decides which one is used.</p>
      <h3>Will it ever change my model without asking?</h3>
      <p>No. Recommendations, suggestions and trials only show you what they found. Changing what runs is always something you press: Apply, or a trial you start and end.</p>

      <h3>Is my data used to train models?</h3>
      <p>Only if you switch it on. Collection is off by default and is a switch per project that only owners and admins can change, with a record of who changed it. The copies are used to build training datasets for <strong>your</strong> organization, never for another customer. See <Link href="/docs/guides/training-data">Training data</Link>.</p>
      <h3>Can I delete what was collected?</h3>
      <p>Yes. Owners and admins can delete one saved copy or all of them on the Training data page, and switching collection off stops new copies within about a minute. Datasets you already built from the copies are separate and are not changed by a delete.</p>

      <h2>Cost</h2>
      <h3>What does it cost?</h3>
      <p>With our provider accounts you pay the provider&apos;s price plus a small markup, from prepaid credit. With your own keys the providers bill you and the gateway adds a small fee. Budgets and alerts let you cap and watch it: <Link href="/docs/guides/control-costs">Control costs</Link>.</p>
      <h3>Does the cache really save money?</h3>
      <p>A saved answer costs nothing: no provider call, no tokens, no budget. How much you save depends on how many of your requests repeat. Usage shows your real hit rate.</p>
      <h3>Is the saving shown on Recommendations guaranteed?</h3>
      <p>No, it is a projection from your last 30 days. That is why the trial exists: run the cheaper model on 10% of real traffic and compare the judged quality before you commit.</p>

      <h2>Reliability</h2>
      <h3>What does an own model cost, and what if it fails?</h3>
      <p>You pay a training price once, taken from your credit when you accept our quote and refunded in full if the request ends before the model is live. After that you pay the quoted per-token prices, with nothing added. If your own model cannot answer, the public model it replaces does, at that model&apos;s normal price. See <Link href="/docs/guides/own-models">Your own model</Link>.</p>
      <h3>What if a provider is down?</h3>
      <p>The gateway tries another route for the same model when one exists (at most 3 routes per request, within 60 seconds), and pauses a route that keeps failing. The public <Link href="/status">status page</Link> shows provider health.</p>
      <h3>Does the gateway slow my requests down?</h3>
      <p>The checks (key, limits, cache) happen before the call and logging happens after the answer. Automatic model choice may spend up to 250 ms to understand a request, only when it cannot tell from free signals. A cache hit is much faster than a model call.</p>

      <h2>Quality</h2>
      <h3>How do I know a cheaper model is good enough?</h3>
      <p>Evaluate it on your own examples with a judge model, or run a 10% trial and compare. See <Link href="/docs/guides/test-before-you-switch">Test before you switch</Link> and <Link href="/docs/guides/save-money-safely">Save money safely</Link>.</p>
      <h3>Can I trust the AI judge?</h3>
      <p>It is useful, not perfect. It can be wrong or biased, so the reports show the worst cases for you to read, and nothing is switched automatically on a score.</p>
      <h3>Where do the starting quality scores come from?</h3>
      <p>They are our estimates, marked as not verified, and they fade as your own measurements accumulate. See <Link href="/docs/guides/quality-over-time">Quality over time</Link>.</p>

      <h2>Still missing something?</h2>
      <p>See <Link href="/docs/guides/limits-and-beta">What is beta, and the limits</Link> for an honest list of what does not exist yet.</p>
    </>
  );
}
