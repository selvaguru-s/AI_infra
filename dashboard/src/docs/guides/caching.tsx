// Sources: decisions.md 1.17 (exact cache), 3.4a-c (semantic cache), 3.5a/b (savings insights, provider prompt caching);
// gateway/internal/server/cache.go, semantic.go (defaultSemanticThreshold = 0.95, header x-gateway-semantic-threshold 0.5..1), keystore.go (cache settings).
import { CacheLayers } from "@/components/docs/diagrams";
import { Callout } from "@/components/docs/callout";
import { Example } from "@/components/docs/example";

export default function Caching() {
  return (
    <>
      <p>
        A saved answer costs nothing: no provider call, no tokens, no budget used, and it comes back in a few milliseconds. There are three kinds of caching, and they work together.
        The first two are <strong>off until you turn them on</strong> for a project (Settings, then Caching), because a cache stores answers.
      </p>

      <CacheLayers />

      <h2>1. Exact repeats</h2>
      <p>If the very same request arrives again, the saved answer is returned. To make sure a saved answer is never wrong, this only applies to requests that should give the same answer every time:</p>
      <ul>
        <li>the request sets <code>temperature</code> to 0 (a project can also allow other temperatures);</li>
        <li>it does not use tools, and it is not a streaming request;</li>
        <li>and only successful answers are saved.</li>
      </ul>
      <p>Caches are separate for every project of every organization: one customer can never receive another&apos;s answer. A request can opt out with <code>Cache-Control: no-store</code>.</p>

      <h2>2. Same meaning, different words</h2>
      <p>
        People ask the same thing in different ways: &quot;How do I reset my password?&quot; and &quot;I forgot my password, what do I do?&quot;. The <strong>meaning-based cache</strong> compares the last user message by meaning and returns the saved answer when it is
        similar enough (by default 95% similar; a request can ask for a stricter or looser match).
      </p>
      <p>To stay safe, everything else must be identical: the system prompt, the model, and the earlier turns of the conversation. A short follow-up like &quot;yes&quot; therefore never matches an unrelated conversation. If anything goes wrong (the lookup is slow or unavailable), it is simply treated as a miss and the request carries on normally.</p>

      <h2>3. The provider&apos;s own prompt cache</h2>
      <p>
        Providers such as Anthropic charge less for a long, repeated beginning of a prompt (like a big system prompt). With the setting on, the gateway marks a long system prompt (about 4,096 characters or more) so the provider can reuse it.
        The first request pays a small premium to write it, and later ones read it at the cheaper price.
      </p>

      <Example title="What repeats are worth">
        <p>Suppose an app sends 10,000 requests a month and costs $200. If 3 of every 10 are exact or same-meaning repeats and caching is on, those 3,000 requests cost $0, so the bill falls to about <strong>$140</strong> (a 30% hit rate).</p>
        <p>These are illustrative numbers. Your own hit rate is on the Usage page: it is the share of requests that cost nothing.</p>
      </Example>

      <h2>How you know it worked</h2>
      <ul>
        <li>Every response says what the cache did in the header <code>x-gateway-cache</code>: <code>hit</code>, <code>miss</code>, or <code>bypass</code> (with the reason).</li>
        <li>Usage shows the hit rate and the money and tokens saved.</li>
        <li>The Savings page points at traffic that <em>would</em> benefit (for example, the same question asked again and again while the cache is off).</li>
      </ul>

      <Callout kind="beta" title="Good to know">
        Hits are not replayed for streaming requests yet. A saved answer keeps the model it came from, so it can differ from the one an agent would pick today. Answers that came from a backup model are never saved under the main model&apos;s name.
      </Callout>
    </>
  );
}
