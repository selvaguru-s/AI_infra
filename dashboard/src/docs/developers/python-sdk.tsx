// Sources: sdk/python/README.md and sdk/python/src/qantuslab/{client,errors}.py (the behaviour), tests/e2e/sdk_python_e2e.py (every call and every error here was run
// against a gateway), gateway/internal/server/{budget,credits,failover,feedback,promptrender}.go (the codes and headers behind the errors), decisions.md I4.
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { CodeBlock } from "@/components/docs/code-block";
import { GATEWAY } from "../shared";

const quick = `from qantuslab import Gateway

gw = Gateway(base_url="${GATEWAY}")          # the key is read from GATEWAY_API_KEY
answer = gw.chat("Hello", model="gpt-5-mini")
print(answer.text)
print(answer.gateway.model_used, answer.gateway.cost_usd, answer.gateway.cache)`;

const agent = `answer = gw.chat("Where is my order?", agent="support-bot")`;
const prompt = `answer = gw.chat(prompt="reply@production", variables={"customer": "Ana", "tone": "formal"})   # no messages needed
answer = gw.chat("Also mention the refund.", prompt="reply@3", variables={"customer": "Ana", "tone": "formal"})  # a version number; your message is added`;
const tags = `from qantuslab import Gateway

gw = Gateway(base_url="${GATEWAY}", default_tags={"team": "support"})
answer = gw.chat("Hello", goal="cost", tags={"customer": "acme"})`;
const feedback = `answer = gw.chat("Tag this ticket: my card was charged twice", model="gpt-5-mini")
gw.feedback(answer, good=False, comment="wrong category")     # later, whenever your user rates it; or score=0.0 to 1.0`;
const stream = `stream = gw.chat("Write a haiku", model="gpt-5-mini", stream=True)
print(stream.gateway.model_used)       # known before the first word
for piece in stream:
    print(piece, end="")
print(stream.id)                       # the request id`;
const errors = `import time
from qantuslab import BudgetExceeded, RateLimited

try:
    answer = gw.chat("Hello", model="gpt-5-mini")
except BudgetExceeded as e:
    print(f"Limit reached ({e.period}); it opens again at {e.resets_at}")
except RateLimited as e:
    time.sleep(e.retry_after or 1)`;
const plain = `# the same agent call with the official OpenAI SDK, no new package
import os
from openai import OpenAI
client = OpenAI(base_url="${GATEWAY}/v1", api_key=os.environ["GATEWAY_API_KEY"])
resp = client.chat.completions.create(model="@support-bot", messages=[{"role": "user", "content": "Where is my order?"}])`;

export default function PythonSdk() {
  return (
    <>
      <p>
        <code>qantuslab</code> is a small Python client for the gateway. It sits on top of the official OpenAI SDK, so everything you already do keeps working, and it adds what is easy to get wrong
        by hand: agents, stored prompts with variables, tags and goals without remembering header names, the gateway&apos;s details on every answer, feedback, and errors you can catch by name.
      </p>

      <Callout kind="beta" title="Not available yet">
        The package is built and tested in our own repository, but it is <strong>not published</strong>, so <code>pip install qantuslab</code> does not work yet. This page describes what it will do.
        Until then use the official OpenAI or Anthropic library (see <Link href="/docs/developers/sdks">SDKs and keeping your key safe</Link>): every feature below is a header or a field you can
        send yourself, and the &quot;Use in your code&quot; boxes in the dashboard show the exact code for each one. We will say here when it is published.
      </Callout>

      <h2>The first call</h2>
      <CodeBlock lang="python" title="Connect once, then call" code={quick} />
      <p>
        <code>Gateway(api_key=..., base_url=...)</code> takes the key and the address directly. With no arguments it reads <code>GATEWAY_API_KEY</code> and <code>GATEWAY_URL</code>. The address may end
        in <code>/v1</code> or not. <code>gw.client</code> is the plain <code>openai.OpenAI</code> client, if you want it.
      </p>

      <h2>Five recipes</h2>
      <h3>1. An agent</h3>
      <p>A named setting from the dashboard. It decides which model answers, so you can change the model without touching code.</p>
      <CodeBlock lang="python" code={agent} />
      <h3>2. A stored prompt</h3>
      <p>Instructions kept in the dashboard, with <code>{"{{variables}}"}</code>. <code>slug@label</code> asks for the version a label points at, <code>slug@3</code> for version 3. With a stored prompt you can leave out the messages and the model: the gateway uses the prompt&apos;s own.</p>
      <CodeBlock lang="python" code={prompt} />
      <h3>3. Tags and automatic model choice</h3>
      <p>Tags show up in Logs, Usage, budgets and dataset filters. The goal is <code>cost</code>, <code>balanced</code>, <code>quality</code> or <code>speed</code>, and with no model it lets the gateway choose.</p>
      <CodeBlock lang="python" code={tags} />
      <p>A tag name uses letters, digits, <code>_ . -</code> (1 to 40 characters), a value is up to 100 characters, and a request carries at most 10. The SDK checks this itself and raises an error, instead of the gateway quietly dropping a tag.</p>
      <h3>4. Feedback</h3>
      <p>A thumbs up or down counts as a quality score and as a signal for training data. <code>answer.id</code> is the request id; <code>gw.feedback</code> also takes a request id directly.</p>
      <CodeBlock lang="python" code={feedback} />
      <h3>5. Streaming</h3>
      <CodeBlock lang="python" code={stream} />

      <h2>What is on every answer</h2>
      <table>
        <thead><tr><th>You read</th><th>What it is</th></tr></thead>
        <tbody>
          <tr><td><code>answer.text</code>, <code>str(answer)</code></td><td>The reply.</td></tr>
          <tr><td><code>answer.id</code></td><td>The request id: quote it to support, or use it for feedback.</td></tr>
          <tr><td><code>answer.usage</code>, <code>answer.raw</code></td><td>The OpenAI SDK&apos;s own usage and the untouched <code>ChatCompletion</code>.</td></tr>
          <tr><td><code>answer.gateway.cost_usd</code></td><td>What this answer cost, from <code>x-gateway-cost-usd</code>.</td></tr>
          <tr><td><code>answer.gateway.cache</code>, <code>cache_hit</code></td><td><code>&quot;hit&quot;</code>, <code>&quot;miss&quot;</code>, <code>&quot;bypass&quot;</code> or <code>&quot;&quot;</code> when the cache is not on.</td></tr>
          <tr><td><code>provider</code>, <code>model_used</code>, <code>model_requested</code></td><td>Who answered, and which model, next to what you asked for.</td></tr>
          <tr><td><code>agent</code>, <code>selection_mode</code>, <code>selection_reason</code></td><td>How the model was chosen (see <Link href="/docs/developers/model-selection">Model selection</Link>).</td></tr>
          <tr><td><code>prompt_version</code></td><td>Which version of a stored prompt was used.</td></tr>
          <tr><td><code>warning</code></td><td>The gateway&apos;s warning, for example an empty answer from a reasoning model.</td></tr>
        </tbody>
      </table>
      <p>A field the gateway did not send is <code>None</code> or an empty string. All of them come from the response headers listed in <Link href="/docs/developers/headers">Headers and errors</Link>.</p>

      <h2>Errors you can catch</h2>
      <p>Every error is a <code>GatewayError</code> with <code>status</code>, <code>code</code>, <code>message</code>, <code>request_id</code> and a few safe headers. The API key is never part of an error.</p>
      <table>
        <thead><tr><th>Exception</th><th>When</th><th>Useful fields</th></tr></thead>
        <tbody>
          <tr><td><code>AuthError</code></td><td>401: the key is missing, wrong or revoked.</td><td></td></tr>
          <tr><td><code>BudgetExceeded</code></td><td>402 <code>budget_exceeded</code>: a spending limit was reached.</td><td><code>scope</code>, <code>period</code>, <code>tag</code>, <code>resets_at</code></td></tr>
          <tr><td><code>NoCredit</code></td><td>402 <code>insufficient_credits</code>: no prepaid credit left.</td><td><code>available_usd</code></td></tr>
          <tr><td><code>RateLimited</code></td><td>429 <code>rate_limit_exceeded</code>.</td><td><code>retry_after</code> (seconds), <code>limit_type</code></td></tr>
          <tr><td><code>ModelNotAllowed</code></td><td>403 <code>model_not_allowed</code>: this key may not use that model.</td><td></td></tr>
          <tr><td><code>ModelNotFound</code>, <code>PromptNotFound</code></td><td>404.</td><td></td></tr>
          <tr><td><code>AgentNotFound</code></td><td>400 <code>agent_not_found</code>.</td><td></td></tr>
          <tr><td><code>ServiceUnavailable</code></td><td>5xx: the gateway or every model behind it failed.</td><td></td></tr>
          <tr><td><code>ConnectionFailed</code></td><td>The gateway could not be reached.</td><td></td></tr>
        </tbody>
      </table>
      <CodeBlock lang="python" title="Catch a limit by name" code={errors} />
      <p>The SDK retries a 429 and a 5xx answer twice by default (<code>max_retries=</code> changes it). A 402 is never retried: waiting does not help until the limit resets or credit is added. See <Link href="/docs/developers/limits-and-failover">Limits, budgets and failover</Link> for what each limit means.</p>

      <h2>Without the package</h2>
      <p>Nothing here needs it. For example, an agent is just a model name that starts with <code>@</code>:</p>
      <CodeBlock lang="python" code={plain} />

      <h2>Also in the package</h2>
      <ul>
        <li><code>gw.whoami()</code>: which organization, project and key this is. A quick check that the key and address are right.</li>
        <li><code>gw.models()</code>: the models this key may use.</li>
        <li><code>Gateway(http_client=httpx.Client(...))</code>: your own proxy or a test transport. <code>with Gateway(...) as gw:</code> closes the connection for you.</li>
      </ul>

      <Callout kind="note" title="What has and has not been checked">
        Every call and every error above was run against our test gateway with a simulated model, using real keys, a real agent and a real stored prompt, and the errors were produced by real
        budgets, rate limits and allow-lists. Running <code>NoCredit</code> and <code>ConnectionFailed</code> against a live gateway, a TypeScript package and an async client are not done yet.
      </Callout>
    </>
  );
}
