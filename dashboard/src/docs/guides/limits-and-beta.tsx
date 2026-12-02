// Sources: PROGRESS.md notes log and decisions.md (not-done lists of each module), docs/usecase-classifier.md (accuracy), models page (price verified flag),
// ROADMAP.md (Vertex deferred; Bedrock built in 1.21a-c, mock-tested; guardrails and own-model phases not built).
import Link from "next/link";
import { Callout } from "@/components/docs/callout";

export default function LimitsAndBeta() {
  return (
    <>
      <p>
        A young product should say plainly where it is still rough. This page lists what is an estimate, what is a stand-in for the real thing, and what does not exist yet, so you can decide what to rely on.
      </p>

      <h2>Estimates (they improve with your data)</h2>
      <ul>
        <li><strong>Starting quality scores.</strong> Before you measure a model, its score for a kind of work is our estimate from the model&apos;s tier, marked <em>not verified</em>. Recommendations and automatic choice use your own number only once it has at least 30 samples.</li>
        <li><strong>Kind-of-work labels.</strong> Measured with a test embedder only: about 64% correct, 10% wrong, the rest <code>other</code> on a held-out set. A real embedding model should do clearly better; that has not been measured.</li>
        <li><strong>Savings figures.</strong> Recommendation savings scale what you actually spent by list-price ratios. Savings shown on the Savings page use fixed, documented assumptions and are estimates.</li>
        <li><strong>Prices.</strong> Catalog prices come from the providers&apos; price lists, but some are placeholders until verified (the Models page shows which). Examples in these docs say &quot;example prices&quot;.</li>
      </ul>

      <h2>Stand-ins for now</h2>
      <ul>
        <li><strong>Payments</strong> use a test payment provider. Prepaid credit, the ledger and markup work as described; real card payments are not connected yet.</li>
        <li><strong>The model list and the provider ids</strong> were written by hand. They have not been compared with what Azure really offers yet (everything is tested against a simulated Azure only). Prices are entered by hand and marked until verified.</li>
        <li><strong>Azure OpenAI</strong> is the main route for GPT models in the catalog, but it has been tested with a simulated provider, not yet with a real Azure account.</li>
      </ul>

      <h2>Works, with limits</h2>
      <ul>
        <li><strong>Caching:</strong> streaming requests are not served from the cache. A saved answer keeps the model it came from. Caches must be switched on per project.</li>
        <li><strong>Cheaper-model-first:</strong> chat completions only, and not for streaming requests. No AI quick-check beyond empty, refusal and JSON checks.</li>
        <li><strong>Trials and monitors:</strong> they need stored request bodies, and judging costs a little (each monitor has a daily cap). A project can have 5 monitors.</li>
        <li><strong>Weekly suggestions:</strong> a scheduled job that whoever runs your gateway must set up.</li>
        <li><strong>Responses API:</strong> stateless on purpose (no stored conversations, no hosted tools such as web search).</li>
        <li><strong>Spend limits</strong> count the provider&apos;s list price and are enforced from a fast counter. If that counter were ever lost, limits would restart from zero until spend is reconciled from the logs.</li>
        <li><strong>Usage and Logs</strong> are as fresh as the log pipeline: a request appears a few seconds after the answer.</li>
      </ul>

      <h2>Own models: built, not yet run for real</h2>
      <ul>
        <li><strong>Security guardrails are built but only tested with stand-ins and small test sets.</strong> They catch a good share, not everything, and the detection models were not tested on live traffic. See <Link href="/docs/guides/security-guardrails">Security guardrails</Link>.</li>
        <li><strong>Everything is tested with stand-ins.</strong> Collection, masking, dataset building, the price and refund, delivery, the quality check, the shadow test, rollouts and new versions all work against a simulated server and a simulated judge. <strong>No model has been trained on a real GPU yet</strong>, so real quality, speed and cost are unknown until the first real run.</li>
        <li><strong>Training is done by our team by hand.</strong> There is no automatic training job: a request waits for us, and the page shows its status.</li>
        <li><strong>The masking step is basic.</strong> It hides emails, phone numbers, cards, IBANs, IPv4 addresses, keys and the national ID numbers of a few countries (see Security guardrails), and can miss names, addresses and secrets written as sentences. See <Link href="/docs/guides/training-data">Training data</Link>.</li>
        <li><strong>Savings and quality figures are estimates</strong> from your last 30 days and from a judge model. See <Link href="/docs/guides/own-models">Your own model</Link>.</li>
      </ul>

      <h2>Does not exist yet</h2>
      <ul>
        <li><strong>Images, audio and other endpoints</strong> beyond chat, messages, responses, embeddings and models.</li>
        <li><strong>The Python SDK (<code>qantuslab</code>)</strong> is built and tested but not published, so it cannot be installed yet. See <Link href="/docs/developers/python-sdk">Python SDK</Link>. A TypeScript package does not exist.</li>
      </ul>

      <Callout kind="tip" title="Rely on it for">
        One door to several providers, failover, budgets and limits, caching, logs and usage, stored prompts, evaluations, quality monitoring, and the recommendations and trials that let you save money safely. Questions? See the <Link href="/docs/guides/faq">FAQ</Link>.
      </Callout>
    </>
  );
}
