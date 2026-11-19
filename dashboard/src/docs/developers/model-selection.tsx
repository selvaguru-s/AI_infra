// Sources: gateway/internal/selection/selection.go (the resolver: order, precedence, errors), gateway/internal/server/chat.go (selectModel, headers), decisions.md 3.3a-d,
// supabase/migrations/20261114000019_model_selection.sql (agent and rule columns and limits), PLATFORM_DEFAULT_MODEL default gpt-5-mini (3.3c).
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { CodeBlock } from "@/components/docs/code-block";
import { DefaultChain, SelectionFlow, SelectionOrderDiagram } from "@/components/docs/diagrams";
import { GATEWAY } from "../shared";

const bySelection = `# 1. the key has an agent attached: nothing to send, the agent applies
# 2. name the agent in a header
curl ${GATEWAY}/v1/chat/completions -H "Authorization: Bearer $GATEWAY_API_KEY" \\
  -H "X-Agent: support-bot" -H "Content-Type: application/json" \\
  -d '{"model": "gpt-4o", "messages": [{"role": "user", "content": "Hi"}]}'

# 3. or use the agent as the model name ("whatever support-bot chooses")
curl ${GATEWAY}/v1/chat/completions -H "Authorization: Bearer $GATEWAY_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "@support-bot", "messages": [{"role": "user", "content": "Hi"}]}'`;

const answer = `x-agent: support-bot
x-selection-mode: specific
x-selection-reason: agent support-bot is locked
x-model-requested: gpt-4o
x-model-used: claude-haiku-5-5`;

const byProvider = `# the provider is the part before the first slash
curl ${GATEWAY}/v1/chat/completions \\
  -H "Authorization: Bearer $GATEWAY_API_KEY" -H "Content-Type: application/json" \\
  -d '{"model": "bedrock/claude-sonnet-5-5", "messages": [{"role": "user", "content": "Hello"}]}'

# or a header (the model name stays plain)
curl ${GATEWAY}/v1/chat/completions \\
  -H "Authorization: Bearer $GATEWAY_API_KEY" -H "X-Gateway-Provider: bedrock" -H "Content-Type: application/json" \\
  -d '{"model": "claude-sonnet-5-5", "messages": [{"role": "user", "content": "Hello"}]}'`;

export default function ModelSelection() {
  return (
    <>
      <p>
        Every request goes through one resolver that decides which model answers. It is the same code for live traffic and for the dashboard&apos;s &quot;Why this model?&quot; tester, so the tester can never disagree with real routing.
        The decision is returned in the <code>x-selection-*</code> headers and stored with the request in Logs.
      </p>

      <h2>The order</h2>
      <SelectionOrderDiagram />
      <ol>
        <li>
          <strong>Agent.</strong> The key&apos;s attached agent; else the <code>X-Agent</code> header; else a model written as <code>&quot;@name&quot;</code>. The key&apos;s agent wins over the header (the header is noted and ignored).
          An unknown name is a 400 <code>agent_not_found</code>; <code>&quot;@other&quot;</code> on a key whose agent is a different one is a 400 <code>agent_conflict</code>. Agent names are unique per organization.
        </li>
        <li><strong>Requested model.</strong> The <code>model</code> in the body. <code>&quot;@name&quot;</code> means &quot;whatever the agent chooses&quot;, so no rule is applied to it.</li>
        <li>
          <strong>Rules.</strong> Scopes are tried in this order: <em>API key, agent, project, organization</em>; inside one scope lower <code>priority</code> numbers run first. The <strong>first</strong> enabled rule whose pattern matches the requested model rewrites the request
          (patterns match case-insensitively and <code>*</code> matches any characters, including <code>/</code>). A rule with a <code>split_pct</code> below 100 applies to only that share of matching requests; the others continue to the next rule.
        </li>
        <li><strong>Lock.</strong> A <em>locked</em> agent (or one named with <code>@</code>) replaces whatever was asked, by code or by a rule, with its own mode.</li>
        <li><strong>Mode.</strong> An exact model name is <em>specific</em>; <code>&quot;default&quot;</code> is the <em>default chain</em>; <code>&quot;auto&quot;</code> is <em>automatic</em>. An unknown name is a 404 <code>model_not_found</code>, unless the project turned on &quot;unknown model → default&quot;.</li>
        <li>
          <strong>Policy.</strong> A model that was <em>named</em> (by code, a rule or an agent) but is not allowed for the key is a 403 <code>model_not_allowed</code> with the reason; it is never swapped silently. The default chain is more forgiving: it skips links that are not allowed, do not exist or cannot serve the request (capabilities, context length) and fails only if none is left.
        </li>
      </ol>
      <Callout kind="note" title="Errors still carry the decision">Selection headers are set on errors too, so a 403 tells you which agent or rule picked the forbidden model.</Callout>

      <SelectionFlow />

      <h2>The default chain</h2>
      <p>For <code>&quot;default&quot;</code> (or when a rule or agent says &quot;use the default&quot;), the first usable link wins:</p>
      <ol>
        <li>the agent&apos;s own model, if its mode is <em>specific</em>;</li>
        <li>the <strong>project</strong> default model;</li>
        <li>the <strong>organization</strong> default model;</li>
        <li>the <strong>platform</strong> default (<code>PLATFORM_DEFAULT_MODEL</code>, <code>gpt-5-mini</code> unless the operator changed it).</li>
      </ol>
      <p>If every link is unusable, the answer is a 400 <code>no_default_model</code>.</p>

      <DefaultChain />

      <h2>Agents</h2>
      <table>
        <thead><tr><th>Field</th><th>Meaning</th></tr></thead>
        <tbody>
          <tr><td><code>name</code></td><td>Lowercase letters, numbers, <code>-</code> and <code>_</code> (up to 63). Used as <code>X-Agent: name</code> and <code>&quot;@name&quot;</code>.</td></tr>
          <tr><td><code>mode</code></td><td><code>specific</code> (needs <code>fixed_model</code>), <code>default</code> or <code>auto</code>.</td></tr>
          <tr><td><code>goal</code>, <code>limits</code></td><td>For <code>auto</code> mode (goal and price/latency caps).</td></tr>
          <tr><td><code>fallbacks</code></td><td>Up to 5 backup models, tried after the selected model&apos;s own routes and inside the limit of 3 routes per request. A backup&apos;s answer is not stored in the cache under the main model.</td></tr>
          <tr><td><code>locked</code></td><td>Ignore the model written in the code.</td></tr>
          <tr><td><code>project_id</code></td><td>Optional: limit the agent to one project (otherwise every project of the organization can use it).</td></tr>
        </tbody>
      </table>

      <h2>Rules</h2>
      <table>
        <thead><tr><th>Field</th><th>Meaning</th></tr></thead>
        <tbody>
          <tr><td><code>scope</code>, <code>scope_id</code></td><td><code>org</code>, <code>project</code>, <code>agent</code> or <code>key</code> (and which one).</td></tr>
          <tr><td><code>pattern</code></td><td>The requested model name; <code>*</code> is a wildcard.</td></tr>
          <tr><td><code>action</code></td><td><code>model</code> (use <code>target</code>), <code>default</code>, or <code>auto</code> (use <code>goal</code>).</td></tr>
          <tr><td><code>priority</code></td><td>0 to 10000; lower runs first inside a scope (default 100).</td></tr>
          <tr><td><code>split_pct</code></td><td>1 to 99 applies the rule to that share of matching requests (model rules only; see <em>canary</em>); 100 is a normal rule.</td></tr>
          <tr><td><code>enabled</code></td><td>Turn a rule off without deleting it.</td></tr>
        </tbody>
      </table>
      <p>Changes made in the dashboard reach every gateway within about a minute.</p>

      <h2>Choosing the provider</h2>
      <p>
        A model can be offered by several providers (for example Claude by Anthropic and by Amazon Bedrock, or Llama by Azure and by Bedrock). The Models page lists every offer with that provider&apos;s own price.
        By default the gateway tries the providers in the order an administrator set (the first healthy one answers, the next is tried if it fails). To use one provider only, name it:
      </p>
      <CodeBlock title="Two ways to choose a provider" lang="bash" code={byProvider} />
      <ul>
        <li><strong>Prefix.</strong> <code>&quot;bedrock/claude-sonnet-5-5&quot;</code>: the part before the first slash is the provider id (<code>openai</code>, <code>azure-openai</code>, <code>anthropic</code>, <code>bedrock</code>, <code>google</code>, <code>deepseek</code>). A model or alias whose real name contains a slash is never read this way, and a prefix that is not a provider is an ordinary <code>model_not_found</code>.</li>
        <li><strong>Header.</strong> <code>X-Gateway-Provider: bedrock</code>. If you send both, they must agree (<code>conflicting_provider</code> otherwise).</li>
        <li><strong>No failover.</strong> Only that provider is tried; if it fails you get its error, never an answer from another provider. The response header <code>x-gateway-provider-requested</code> echoes your choice.</li>
        <li><strong>Which model is unchanged.</strong> Agents, rules and locks still decide the MODEL; the provider choice only restricts who serves it. A provider that does not offer the chosen model is a 400 <code>provider_not_offered</code> that lists the providers that do. It cannot be combined with automatic model choice (<code>provider_not_supported_with_auto</code>).</li>
        <li><strong>Everywhere.</strong> It works the same on chat completions, the Anthropic <code>/v1/messages</code> format, responses and embeddings, streaming included.</li>
      </ul>

      <h2>Try it</h2>
      <CodeBlock title="Three ways to use an agent" lang="bash" code={bySelection} />
      <CodeBlock title="Headers of a locked agent's answer" lang="bash" code={answer} />

      <Callout kind="tip" title="Not sure why a request used a model?">
        In the dashboard, open <strong>Model rules</strong> and use <em>Why this model?</em>: it replays the decision step by step. For one real request, read <code>x-selection-reason</code> or open the request in Logs. Headers are listed on <Link href="/docs/developers/headers">Headers and errors</Link>.
      </Callout>
    </>
  );
}
