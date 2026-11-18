// Sources: gateway/internal/server/server.go (routes), middleware.go extractKey (Bearer or x-api-key), decisions.md 1.8 (Anthropic translation), 1.12 (endpoints, /v1/responses is
// stateless), tests/e2e SDK suites (base URLs: OpenAI SDK "<gateway>/v1", Anthropic SDK "<gateway>"), docs/decisions.md 3.7b (stored prompts).
import { QuickstartChange } from "@/components/docs/diagrams";
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { CodeBlock, CodeTabs } from "@/components/docs/code-block";
import { Steps } from "@/components/docs/steps";
import { GATEWAY } from "../shared";

const curl = `curl ${GATEWAY}/v1/chat/completions \\
  -H "Authorization: Bearer $GATEWAY_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "gpt-5-mini", "messages": [{"role": "user", "content": "Say hello in five words."}]}'`;

const python = `import os
from openai import OpenAI

client = OpenAI(base_url="${GATEWAY}/v1", api_key=os.environ["GATEWAY_API_KEY"])

reply = client.chat.completions.create(
    model="gpt-5-mini",
    messages=[{"role": "user", "content": "Say hello in five words."}],
)
print(reply.choices[0].message.content)`;

const node = `import OpenAI from "openai";

const client = new OpenAI({ baseURL: "${GATEWAY}/v1", apiKey: process.env.GATEWAY_API_KEY });

const reply = await client.chat.completions.create({
  model: "gpt-5-mini",
  messages: [{ role: "user", content: "Say hello in five words." }],
});
console.log(reply.choices[0].message.content);`;

const anthropic = `import os
import anthropic

# the Anthropic SDK adds /v1/messages itself, so the base URL has no /v1
client = anthropic.Anthropic(base_url="${GATEWAY}", api_key=os.environ["GATEWAY_API_KEY"])

message = client.messages.create(
    model="claude-haiku-5-5",
    max_tokens=100,
    messages=[{"role": "user", "content": "Say hello in five words."}],
)
print(message.content[0].text)`;

const headers = `curl -i ${GATEWAY}/v1/chat/completions ... | grep -i '^x-'

x-request-id: req_...            # use it for feedback and to find the request in Logs
x-model-requested: gpt-5-mini
x-model-used: gpt-5-mini
x-gateway-provider: azure-openai # the route that answered (GPT models try Azure first, then OpenAI)
x-gateway-cost-usd: 0.00001000   # what this request cost (provider list price)`;

const whoami = `curl ${GATEWAY}/v1/whoami -H "Authorization: Bearer $GATEWAY_API_KEY"
curl ${GATEWAY}/v1/models   -H "Authorization: Bearer $GATEWAY_API_KEY"`;

export default function Quickstart() {
  return (
    <>
      <p>
        If your code already uses the OpenAI or the Anthropic library, switching to the gateway is two changes: the <strong>base URL</strong> and the <strong>API key</strong>.
        Everything else (request body, streaming, tools, error shapes) stays the same.
      </p>

      <QuickstartChange />

      <h2>1. Get a key</h2>
      <Steps>
        <li>Sign in, create a project, then create an <strong>API key</strong> on the Keys page. Create one per app.</li>
        <li>Choose how requests are paid: our provider accounts (prepaid credit) or your own provider keys (Provider keys page).</li>
        <li>Put the key in an environment variable such as <code>GATEWAY_API_KEY</code>. The gateway accepts it as <code>Authorization: Bearer &lt;key&gt;</code> or as <code>x-api-key: &lt;key&gt;</code>.</li>
      </Steps>

      <h2>2. Send a request</h2>
      <CodeTabs id="chat" samples={[
        { label: "curl", lang: "bash", code: curl },
        { label: "Python", lang: "python", code: python },
        { label: "Node", lang: "javascript", code: node },
      ]} />
      <p>Any model in the catalog works in this OpenAI format, including Claude, Gemini and DeepSeek models: the gateway translates the request and the answer for you. List the names with <code>GET /v1/models</code> or on the public <Link href="/models">Models page</Link>.</p>

      <h3>Already using the Anthropic library?</h3>
      <CodeBlock title="Anthropic SDK (Python)" lang="python" code={anthropic} />

      <h2>3. Look at the answer&apos;s headers</h2>
      <CodeBlock title="Response headers worth reading" lang="bash" code={headers} />
      <p>The full list is on <Link href="/docs/developers/headers">Headers and errors</Link>.</p>

      <h2>Endpoints</h2>
      <table>
        <thead><tr><th>Endpoint</th><th>What it is</th></tr></thead>
        <tbody>
          <tr><td><code>POST /v1/chat/completions</code></td><td>OpenAI chat format. Streaming (<code>stream: true</code>) works.</td></tr>
          <tr><td><code>POST /v1/messages</code></td><td>Anthropic Messages format. Any model can answer; non-Claude models are translated.</td></tr>
          <tr><td><code>POST /v1/responses</code></td><td>OpenAI Responses format, <strong>stateless</strong>: <code>previous_response_id</code>, <code>conversation</code>, <code>store: true</code> and hosted tools (web search, file search, …) are refused with a 400.</td></tr>
          <tr><td><code>POST /v1/embeddings</code></td><td>OpenAI-compatible embeddings, for models that offer them.</td></tr>
          <tr><td><code>POST /v1/messages/count_tokens</code></td><td>Exact for Claude models, an estimate for the others (header <code>x-gateway-token-count</code> says which).</td></tr>
          <tr><td><code>GET /v1/models</code>, <code>GET /v1/models/&#123;id&#125;</code></td><td>The models this key may use.</td></tr>
          <tr><td><code>POST /v1/feedback</code>, <code>GET /v1/feedback/&#123;request_id&#125;</code></td><td>Send a thumbs up/down or a score for an answer.</td></tr>
          <tr><td><code>GET /v1/whoami</code></td><td>Which organization, project and key the gateway sees: a quick check that your key works.</td></tr>
        </tbody>
      </table>
      <CodeBlock title="Check your key" lang="bash" code={whoami} />

      <h2>Special model names</h2>
      <ul>
        <li><code>&quot;default&quot;</code>: the default model chain (agent, project, organization, platform).</li>
        <li><code>&quot;@support-bot&quot;</code>: whatever the agent named <code>support-bot</code> chooses. See <Link href="/docs/developers/model-selection">Model selection</Link>.</li>
        <li><code>&quot;auto&quot;</code>: let the gateway pick the model for each request (chat completions, messages and responses only).</li>
      </ul>

      <Callout kind="note" title="Your gateway address">
        The samples use <code>{GATEWAY}</code>, the address this site is configured with. Use the address you were given for your organization.
      </Callout>
      <Callout kind="tip" title="Cost control from the first request">
        Add <code>x-gateway-tags: customer=acme</code> to label a request, give each app its own key with a budget, and watch the result in Usage. See <Link href="/docs/guides/control-costs">Control costs</Link>.
      </Callout>
    </>
  );
}
