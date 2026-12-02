// Sources: every header below is set or read in gateway/internal/server/*.go (grep of Header().Set / Header.Get), decisions.md 1.13 (route trail), 1.15 (limits), 1.16 (budgets),
// 1.17 (cache), 2.6 (trace), 3.3 (selection), 3.4 (semantic cache), 3.7b (prompts), 3.13b (goal, session), 3.14a (cascade); error codes from writeErrorCode calls and selection/autoroute.
import { HeadersInFlow } from "@/components/docs/diagrams";
import Link from "next/link";
import { Callout } from "@/components/docs/callout";

export default function Headers() {
  return (
    <>
      <HeadersInFlow />

      <h2>Request headers you can send</h2>
      <table>
        <thead><tr><th>Header</th><th>Value and effect</th></tr></thead>
        <tbody>
          <tr><td><code>Authorization</code> or <code>x-api-key</code></td><td>Your gateway API key (<code>Bearer &lt;key&gt;</code> or the bare key).</td></tr>
          <tr><td><code>X-Gateway-Provider</code></td><td>Serve this request from ONE provider only, for example <code>azure-eastus2</code> (the same as writing <code>provider/model</code> as the model name). There is no failover to another provider. See <Link href="/docs/developers/model-selection">Model selection</Link>.</td></tr>
          <tr><td><code>X-Agent</code></td><td>Name of an agent to use for this request. An unknown name is a 400 <code>agent_not_found</code>. A key that already has an agent ignores this header.</td></tr>
          <tr><td><code>x-gateway-goal</code></td><td>For <code>model: &quot;auto&quot;</code>: <code>cost</code>, <code>balanced</code>, <code>quality</code> or <code>speed</code>. An invalid value is ignored (the explanation says so), not rejected. A locked agent keeps its own goal.</td></tr>
          <tr><td><code>X-Gateway-Session-Id</code></td><td>Keeps one conversation on the same model for 30 minutes when using <code>auto</code>. Also recorded for tracing. Without it, a hash of the system prompt and first user message is used.</td></tr>
          <tr><td><code>x-end-user-id</code></td><td>Your own id for the person behind the request (up to 128 characters, no control characters; longer ids are cut). Without it the gateway uses the OpenAI-style <code>user</code> field of the body, Anthropic&apos;s <code>metadata.user_id</code>, then a <code>user</code> tag. It appears on the logs and the Security events (&quot;People with the most findings&quot;). Use an opaque id, not an email address or a name.</td></tr>
          <tr><td><code>x-gateway-tags</code></td><td><code>customer=acme,team=data</code>. Up to 10 tags; keys <code>[A-Za-z0-9_.-]</code> up to 40 characters, values up to 100. Merged over the key&apos;s default tags (the header wins). Bad entries are ignored.</td></tr>
          <tr><td><code>Cache-Control</code></td><td><code>no-store</code>: neither read nor write the exact cache. <code>no-cache</code>: skip the read, refresh the saved answer.</td></tr>
          <tr><td><code>x-gateway-semantic-threshold</code></td><td>A number from 0.5 to 1: the similarity needed for a meaning-based cache hit on this request (default 0.95). Values outside the range are ignored.</td></tr>
          <tr><td><code>x-gateway-prompt</code></td><td>Use a stored prompt: <code>slug</code>, <code>slug@label</code> or <code>slug@3</code> (a number is a version). Variables go in the body field <code>prompt_variables</code>. The body form <code>&#123;&quot;prompt&quot;: &#123;&quot;id&quot;: …&#125;&#125;</code> wins over the header.</td></tr>
          <tr><td><code>traceparent</code> / <code>X-Gateway-Trace-Id</code></td><td>Continue your own trace. The gateway returns <code>traceparent</code> pointing at its span.</td></tr>
          <tr><td><code>anthropic-version</code>, <code>anthropic-beta</code></td><td>Accepted on <code>/v1/messages</code>; the gateway translates the request, so nothing is sent on to a provider.</td></tr>
        </tbody>
      </table>

      <h2>Response headers you get back</h2>
      <h3>Identity and routing</h3>
      <table>
        <thead><tr><th>Header</th><th>Meaning</th></tr></thead>
        <tbody>
          <tr><td><code>x-request-id</code></td><td>The id of this request. Use it for feedback and to find the request in Logs.</td></tr>
          <tr><td><code>x-gateway-trace-id</code></td><td>The trace id (open the request in Logs to see the timeline).</td></tr>
          <tr><td><code>x-model-requested</code> / <code>x-model-used</code></td><td>What the caller asked for, and the model that really answered (they differ when a rule, agent, <code>auto</code> or a backup model decided).</td></tr>
          <tr><td><code>x-gateway-provider</code></td><td>The provider route that answered.</td></tr>
          <tr><td><code>x-gateway-provider-requested</code></td><td>Only when you chose a provider: the provider you asked for (the answer always comes from it).</td></tr>
          <tr><td><code>x-gateway-credential</code></td><td><code>platform</code> (our account) or <code>byok</code> (your own key).</td></tr>
          <tr><td><code>x-gateway-route-attempts</code>, <code>x-gateway-route-trail</code></td><td>How many routes were tried, and what happened on each, for example <code>openai=server_error,azure-openai=ok</code>. Outcomes: <code>ok</code>, <code>rate_limited</code>, <code>server_error</code>, <code>timeout</code>, <code>network_error</code>, <code>auth_error</code>, <code>unsupported_request</code>, <code>client_error</code>, <code>circuit_open</code>.</td></tr>
          <tr><td><code>x-gateway-cost-usd</code></td><td>The provider list price of this request, equal to the cost in the log. When an agent tries a cheaper model first, it also includes a rejected cheap attempt (you pay for both calls).</td></tr>
          <tr><td><code>x-gateway-filter</code></td><td>Only when the AI provider&apos;s own content filter acted on this request. <code>input</code>: the <strong>prompt was blocked</strong> (the call fails with HTTP 400, code <code>content_filter</code>, and the message names the categories that fired, such as hate or violence). <code>output</code>: the <strong>answer was filtered or cut</strong> (HTTP 200, <code>finish_reason: &quot;content_filter&quot;</code>, the body is passed on unchanged). Both are shown in the Logs drawer under &quot;Provider filter&quot;. Not set on streams, whose headers are sent before the end is known. Chat, <code>/v1/messages</code> and <code>/v1/responses</code>.</td></tr>
          <tr><td><code>x-gateway-warning</code></td><td>Only when something is worth knowing about a successful answer. Today: the reply is <strong>empty because the output limit ran out</strong> before the model wrote any text (<code>finish_reason: &quot;length&quot;</code>, empty content). It happens with reasoning models, which count their hidden thinking in the limit. Raise <code>max_tokens</code> (400 or more) or send <code>reasoning_effort: &quot;none&quot;</code>. The thinking tokens are billed. Not set on streams, whose headers are sent before the end is known. Chat, <code>/v1/messages</code> and <code>/v1/responses</code>.</td></tr>
        </tbody>
      </table>
      <h3>Which model was chosen, and why</h3>
      <table>
        <thead><tr><th>Header</th><th>Meaning</th></tr></thead>
        <tbody>
          <tr><td><code>x-selection-mode</code></td><td><code>specific</code>, <code>default</code> or <code>auto</code>.</td></tr>
          <tr><td><code>x-selection-reason</code></td><td>A short sentence: <code>requested</code>, <code>rule 1a2b3c4d</code>, <code>agent support-bot is locked</code>, <code>auto (goal cost, task extraction)</code>, <code>project default</code>…</td></tr>
          <tr><td><code>x-agent</code></td><td>The agent that was used, if any.</td></tr>
          <tr><td><code>x-gateway-prompt-version</code></td><td>The version number of the stored prompt that was rendered.</td></tr>
          <tr><td><code>x-gateway-cascade</code></td><td>Only when the agent has a cheaper-model-first setting: <code>accepted</code>, <code>escalated</code>, or <code>skipped: &lt;reason&gt;</code>.</td></tr>
        </tbody>
      </table>
      <h3>Cache</h3>
      <table>
        <thead><tr><th>Header</th><th>Meaning</th></tr></thead>
        <tbody>
          <tr><td><code>x-gateway-cache</code></td><td><code>hit</code>, <code>miss</code> or <code>bypass</code>. Absent when the project has caching off.</td></tr>
          <tr><td><code>x-gateway-cache-reason</code></td><td>On a bypass: why (for example <code>temperature</code>, <code>tools</code>, <code>stream</code>).</td></tr>
          <tr><td><code>x-gateway-cache-age</code></td><td>On an exact hit: seconds since the answer was saved.</td></tr>
          <tr><td><code>x-gateway-cache-similarity</code></td><td>On a meaning-based hit: how similar the question was (0 to 1).</td></tr>
          <tr><td><code>x-gateway-semantic</code></td><td>When the meaning-based lookup was skipped, the reason.</td></tr>
        </tbody>
      </table>
      <h3>Limits, budgets and credit</h3>
      <table>
        <thead><tr><th>Header</th><th>Meaning</th></tr></thead>
        <tbody>
          <tr><td><code>x-ratelimit-limit-requests</code>, <code>x-ratelimit-remaining-requests</code></td><td>The key&apos;s requests-per-minute limit and what is left (only when the key has one).</td></tr>
          <tr><td><code>x-ratelimit-limit-tokens</code>, <code>x-ratelimit-remaining-tokens</code></td><td>The same for tokens per minute.</td></tr>
          <tr><td><code>x-gateway-limit-type</code>, <code>Retry-After</code></td><td>On a 429: which limit (<code>requests</code> or <code>tokens</code>) and the exact seconds to wait.</td></tr>
          <tr><td><code>x-gateway-budget-period</code>, <code>-resets-at</code>, <code>-scope</code>, <code>-tag</code></td><td>On a budget 402: <code>daily</code> or <code>monthly</code>, when it resets (UTC), whether it is the key or a tag budget, and which tag.</td></tr>
          <tr><td><code>x-gateway-credit-available-usd</code></td><td>On an <code>insufficient_credits</code> 402: the credit that is left.</td></tr>
          <tr><td><code>x-gateway-token-count</code></td><td>On <code>count_tokens</code>: <code>exact</code> or <code>estimated</code>.</td></tr>
        </tbody>
      </table>

      <h2>Errors</h2>
      <p>
        Errors use the shape of the API you called: OpenAI-style <code>&#123;&quot;error&quot;: &#123;&quot;message&quot;, &quot;type&quot;, &quot;param&quot;, &quot;code&quot;&#125;&#125;</code> on most endpoints, and Anthropic-style
        <code> &#123;&quot;type&quot;: &quot;error&quot;, &quot;error&quot;: &#123;&quot;type&quot;, &quot;message&quot;&#125;, &quot;request_id&quot;&#125;</code> on <code>/v1/messages</code>, so the official libraries parse them.
      </p>
      <table>
        <thead><tr><th>Status</th><th><code>code</code></th><th>What it means and what to do</th></tr></thead>
        <tbody>
          <tr><td>400</td><td><code>invalid_request</code>, <code>invalid_prompt</code>, <code>invalid_prompt_reference</code></td><td>The request is malformed (or a stored prompt could not be filled). The message says what is wrong.</td></tr>
          <tr><td>400</td><td><code>unknown_provider</code>, <code>conflicting_provider</code>, <code>provider_not_offered</code>, <code>provider_not_supported_with_auto</code>, <code>provider_not_supported_here</code></td><td>A provider choice that cannot be honoured: the name is not a provider the gateway can call, the model name and the header ask for different providers, that provider does not offer the model (the message lists the ones that do), or the model is chosen automatically.</td></tr>
          <tr><td>400</td><td><code>agent_not_found</code>, <code>agent_conflict</code></td><td>An unknown <code>X-Agent</code> or <code>@name</code>, or <code>@other</code> on a key that already has an agent.</td></tr>
          <tr><td>400</td><td><code>no_default_model</code>, <code>auto_not_available</code>, <code>auto_no_model</code>, <code>auto_not_supported</code></td><td>No usable default model is configured; <code>auto</code> is switched off, has no candidate that fits, or is used on an endpoint that does not support it.</td></tr>
          <tr><td>400</td><td><code>unsupported_feature</code>, <code>model_not_supported</code>, <code>byok_key_required</code></td><td>The model cannot do what the request needs (tools, images, chat), or your access mode needs a provider key of your own.</td></tr>
          <tr><td>400 / 503</td><td><code>blocked_by_security_policy</code>, <code>security_check_unavailable</code></td><td>A security guardrail refused the request, or could not run and is set to fail closed (retry after <code>Retry-After</code>). See <Link href="/docs/developers/security-errors">Security errors</Link>.</td></tr>
          <tr><td>401</td><td><code>invalid_api_key</code></td><td>Missing, unknown, revoked or expired key.</td></tr>
          <tr><td>402</td><td><code>budget_exceeded</code>, <code>insufficient_credits</code></td><td>A budget is reached (or this request&apos;s worst case does not fit), or the prepaid credit is too low. See the budget headers above.</td></tr>
          <tr><td>403</td><td><code>model_not_allowed</code>, <code>ip_not_allowed</code>, <code>forbidden</code></td><td>The key may not use that model (also returned for names that do not exist, so the list cannot be probed) or the caller&apos;s address is not allowed.</td></tr>
          <tr><td>404</td><td><code>model_not_found</code>, <code>prompt_not_found</code></td><td>The model or stored prompt does not exist (or you cannot use it).</td></tr>
          <tr><td>413</td><td><code>request_too_large</code></td><td>The body is over the 32 MB limit.</td></tr>
          <tr><td>429</td><td><code>rate_limit_exceeded</code></td><td>The key&apos;s per-minute limit, or every upstream route is rate limiting. <code>Retry-After</code> says how long.</td></tr>
          <tr><td>502 / 504</td><td><code>upstream_error</code>, <code>provider_auth_error</code>, <code>upstream_timeout</code></td><td>The provider failed or timed out and no backup route could answer.</td></tr>
          <tr><td>503</td><td><code>all_providers_failed</code>, <code>no_provider_available</code>, <code>prompts_unavailable</code>, <code>budget_check_unavailable</code></td><td>Every route failed or is paused by its circuit breaker, or a dependency is briefly down. Retry after the <code>Retry-After</code> seconds.</td></tr>
        </tbody>
      </table>
      <Callout kind="note" title="Backups first">A request that fails on one route is retried on another (at most 3 routes within 60 seconds) before you ever see an error. Errors caused by the request itself (a bad body) are returned straight away.</Callout>
    </>
  );
}
