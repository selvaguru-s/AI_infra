// Sources: gateway/internal/server/cache.go (cacheable, headers, order), semantic.go (defaultSemanticThreshold 0.95, x-gateway-semantic-threshold, namespace), gateway/internal/keystore/keystore.go (ParseCacheSettings),
// decisions.md 1.17, 3.4a-c, 3.5b.
import { CacheLayers } from "@/components/docs/diagrams";
import { Callout } from "@/components/docs/callout";
import { CodeBlock } from "@/components/docs/code-block";
import { GATEWAY } from "../shared";

const settings = `// projects.cache_settings (Settings > Caching in the dashboard)
{
  "exact":       { "enabled": true, "ttl_seconds": 3600, "cache_nonzero_temperature": false },
  "semantic":    { "enabled": true, "threshold": 0.95, "ttl_seconds": 3600 },
  "prompt_cache": { "enabled": true }
}`;

const demo = `# same request twice, temperature 0
curl -si ${GATEWAY}/v1/chat/completions -H "Authorization: Bearer $GATEWAY_API_KEY" -H "Content-Type: application/json" \\
  -d '{"model":"gpt-5-mini","temperature":0,"messages":[{"role":"user","content":"What is the capital of France?"}]}' | grep -i '^x-gateway-cache'
x-gateway-cache: miss
... (repeat) ...
x-gateway-cache: hit
x-gateway-cache-age: 4

# skip the cache for one request
curl ... -H "Cache-Control: no-store" ...        # neither read nor write
curl ... -H "Cache-Control: no-cache" ...        # skip the read, refresh the saved answer`;

export default function CachingRef() {
  return (
    <>
      <p>
        Three layers, all <strong>off by default</strong> and set per project (<code>projects.cache_settings</code>). Settings reach gateways when the cached key refreshes (about a minute).
      </p>
      <CodeBlock title="Settings" lang="json" code={settings} />

      <h2>Order in the request path</h2>
      <p>
        auth → requests-per-minute → model resolution and allowlist → <strong>exact lookup</strong> → <strong>meaning-based lookup</strong> (only after an exact miss) → tokens-per-minute → budget → provider.
        A hit therefore needs the key to be allowed to use the model, costs no tokens-per-minute, budget or credit and no provider call, and still works while providers are down or a budget is used up. Hits do count against requests-per-minute.
      </p>

      <CacheLayers />

      <h2>Exact cache</h2>
      <ul>
        <li><strong>Key:</strong> organization, project and a SHA-256 of the endpoint and the <em>canonical</em> body (sorted keys, the resolved canonical model name, and answer-neutral fields such as <code>stream</code>, <code>user</code>, <code>metadata</code>, <code>store</code>, <code>service_tier</code> removed). Org and project come from the authenticated key, never from the request.</li>
        <li><strong>Eligible:</strong> non-streaming requests; <code>temperature</code> present and 0 (unless <code>cache_nonzero_temperature</code>); no tools, <code>tool_choice</code> or functions. Embeddings are always eligible. Only HTTP 200 answers are stored; entries over 1 MB are skipped; storing is asynchronous and best effort.</li>
        <li><strong>TTL:</strong> <code>ttl_seconds</code>, default 1 hour.</li>
        <li><strong>Failures:</strong> a Redis error or a lookup slower than 200 ms is a miss, never an error.</li>
        <li>An answer produced by an agent&apos;s <em>backup</em> model, or accepted from a cheaper-model-first attempt, is not stored under the selected model&apos;s key.</li>
      </ul>

      <h2>Meaning-based (semantic) cache</h2>
      <ul>
        <li><strong>Eligible:</strong> text questions of the chat and messages APIs that pass the exact cache&apos;s rules. Only the <em>last user message</em> is compared by meaning; the system prompt, earlier turns, the model and the parameters must match exactly (they form the namespace: organization, project, model, system-prompt hash, context hash).</li>
        <li><strong>Match:</strong> cosine similarity at or above the threshold: <code>semantic.threshold</code> (0.5 to 1; default <strong>0.95</strong>), or per request the header <code>x-gateway-semantic-threshold</code> (0.5 to 1). The search is exact over at most 5,000 stored vectors per namespace, not approximate.</li>
        <li><strong>Time limit:</strong> <code>SEMANTIC_CACHE_TIMEOUT_MS</code> (default 250). The embedder, the database or the time budget failing is a plain miss. The platform pays for the lookup&apos;s embedding; hits are free to the tenant.</li>
        <li><strong>TTL:</strong> <code>semantic.ttl_seconds</code>, else the exact TTL, else 1 hour. Expired entries are purged in the database.</li>
        <li>Stored answers are JSON values, so a hit is semantically the same JSON but its key order may differ from the original bytes.</li>
      </ul>

      <h2>Provider prompt caching assist</h2>
      <p>
        With <code>prompt_cache.enabled</code>, a plain-string system prompt of 4,096 characters or more sent to an Anthropic route gets one <code>cache_control</code> breakpoint covering the whole system prompt. The first request pays the provider&apos;s cache-write premium; later ones read at the cached price.
        Array-form system prompts and native <code>/v1/messages</code> requests are left untouched, because the caller already controls <code>cache_control</code>. Cached input tokens appear in the log.
      </p>

      <h2>Headers</h2>
      <table>
        <thead><tr><th>Header</th><th>Meaning</th></tr></thead>
        <tbody>
          <tr><td><code>x-gateway-cache</code></td><td><code>hit</code>, <code>miss</code>, <code>bypass</code>; absent when the project has the cache off.</td></tr>
          <tr><td><code>x-gateway-cache-reason</code></td><td>On a bypass: <code>temperature</code>, <code>tools</code>, <code>stream</code> or <code>body</code>. A request sent with <code>Cache-Control: no-store</code> is also a <code>bypass</code>, without a reason header.</td></tr>
          <tr><td><code>x-gateway-cache-age</code></td><td>Exact hit: seconds since it was saved.</td></tr>
          <tr><td><code>x-gateway-cache-similarity</code></td><td>Meaning-based hit: similarity from 0 to 1.</td></tr>
          <tr><td><code>x-gateway-semantic</code></td><td>Why the meaning-based lookup was skipped.</td></tr>
        </tbody>
      </table>
      <CodeBlock title="Try it" lang="bash" code={demo} />
      <Callout kind="note" title="Known limits">
        Streaming requests bypass the cache. A hit keeps the original model and provider in <code>x-model-used</code> and <code>x-gateway-provider</code>. The log row of a hit has cost 0 and records the saved cost and tokens.
      </Callout>
    </>
  );
}
