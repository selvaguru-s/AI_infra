// Sources: docs/plans/2026-11-22-azure-only.md (S1), packages/ai-sdk-provider/src/index.ts (the provider and its checks), gateway middleware extractKey
// (Bearer or x-api-key), supabase migration 20261114000002 (hash-only secrets, rotate_api_key overlap 0-7 days, revoke), keys-view.tsx (allowed models,
// IP allowlist, budgets and limits), tests/e2e SDK suites (base URLs: OpenAI SDK "<gateway>/v1", Anthropic SDK "<gateway>").
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { CodeBlock, CodeTabs } from "@/components/docs/code-block";
import { GATEWAY } from "../shared";

const openaiPy = `import os
from openai import OpenAI

client = OpenAI(base_url="${GATEWAY}/v1", api_key=os.environ["GATEWAY_API_KEY"])

reply = client.chat.completions.create(
    model="gpt-5-mini",
    messages=[{"role": "user", "content": "Hello!"}],
)
print(reply.choices[0].message.content)`;

const openaiTs = `import OpenAI from "openai";

const client = new OpenAI({ baseURL: "${GATEWAY}/v1", apiKey: process.env.GATEWAY_API_KEY });

const reply = await client.chat.completions.create({
  model: "gpt-5-mini",
  messages: [{ role: "user", content: "Hello!" }],
});
console.log(reply.choices[0].message.content);`;

const anthropicPy = `import os
import anthropic

# the Anthropic library adds /v1/messages itself: no /v1 in the base URL
client = anthropic.Anthropic(base_url="${GATEWAY}", api_key=os.environ["GATEWAY_API_KEY"])

message = client.messages.create(
    model="gpt-5-mini",
    max_tokens=200,
    messages=[{"role": "user", "content": "Hello!"}],
)
print(message.content[0].text)`;

const anthropicTs = `import Anthropic from "@anthropic-ai/sdk";

// no /v1 in the base URL: the library adds /v1/messages itself
const client = new Anthropic({ baseURL: "${GATEWAY}", apiKey: process.env.GATEWAY_API_KEY });

const message = await client.messages.create({
  model: "gpt-5-mini",
  max_tokens: 200,
  messages: [{ role: "user", content: "Hello!" }],
});
console.log(message.content[0].type === "text" ? message.content[0].text : "");`;

const aiSdk = `import { generateText, streamText } from "ai";
import { createGateway } from "@gateway/ai-sdk-provider";

// reads GATEWAY_API_KEY and GATEWAY_BASE_URL (for example ${GATEWAY}) from the environment
const gateway = createGateway();

const { text, usage } = await generateText({ model: gateway("gpt-5-mini"), prompt: "Hello!" });

const stream = streamText({ model: gateway("azure-openai/gpt-5-mini"), prompt: "Tell me a short story." });
for await (const chunk of stream.textStream) process.stdout.write(chunk);`;

const aiSdkOptions = `const gateway = createGateway({
  apiKey: process.env.GATEWAY_API_KEY,      // default: GATEWAY_API_KEY
  baseURL: process.env.GATEWAY_BASE_URL,    // with or without /v1; default: GATEWAY_BASE_URL
  headers: { "x-gateway-tags": "customer=acme" },
});

// embeddings work the same way
const { embedding } = await embed({ model: gateway.embeddingModel("text-embedding-3-small"), value: "hello" });`;

const serverSide = `// app/api/chat/route.ts (Next.js): the browser calls YOUR route, your route calls the gateway
import { streamText } from "ai";
import { createGateway } from "@gateway/ai-sdk-provider";

const gateway = createGateway(); // the key stays in this server's environment

export async function POST(req: Request) {
  const { prompt } = await req.json();
  // check who is calling and how much they may spend BEFORE this line (your own login, a per-user limit)
  return streamText({ model: gateway("gpt-5-mini"), prompt }).toTextStreamResponse();
}`;

export default function Sdks() {
  return (
    <>
      <p>
        The gateway speaks the OpenAI format and the Anthropic format, so the libraries you already use work with two changes: the <strong>base URL</strong> and the <strong>API key</strong>.
        There is no gateway-specific client to learn. For the Vercel AI SDK there is a small provider that sets those two things for you.
        The first request, the endpoint list and the headers are on the <Link href="/docs/developers/quickstart">Quickstart</Link>.
      </p>

      <h2>The base URL differs by library</h2>
      <table>
        <thead><tr><th>Library</th><th>Base URL</th><th>Why</th></tr></thead>
        <tbody>
          <tr><td>OpenAI (Python, Node)</td><td><code>{GATEWAY}/v1</code></td><td>The library adds <code>/chat/completions</code> itself.</td></tr>
          <tr><td>Anthropic (Python, Node)</td><td><code>{GATEWAY}</code></td><td>The library adds <code>/v1/messages</code> itself.</td></tr>
          <tr><td>Vercel AI SDK provider</td><td><code>{GATEWAY}</code> or <code>{GATEWAY}/v1</code></td><td>The provider accepts both and adds <code>/v1</code> when it is missing.</td></tr>
        </tbody>
      </table>
      <p>Use the address you were given for your organization; the samples show the one this site is configured with. Every sample reads the key from <code>GATEWAY_API_KEY</code>.</p>

      <h2>OpenAI library</h2>
      <CodeTabs id="openai" samples={[
        { label: "Python", lang: "python", code: openaiPy },
        { label: "TypeScript", lang: "typescript", code: openaiTs },
      ]} />
      <p>Streaming, tools, JSON mode and image inputs are passed through. Any model in the catalog works in this format, including models that do not come from OpenAI.</p>

      <h2>Anthropic library</h2>
      <CodeTabs id="anthropic" samples={[
        { label: "Python", lang: "python", code: anthropicPy },
        { label: "TypeScript", lang: "typescript", code: anthropicTs },
      ]} />
      <p>
        Requests go to <code>POST /v1/messages</code>. Any model can answer: the gateway translates the request and the answer, so you can ask a non-Anthropic model in the Anthropic format.
        Settings with no equivalent (for example <code>top_k</code>) are dropped; content the target model cannot take (documents, server tools) gets a clear 400 instead of a silent change.
      </p>
      <Callout kind="note" title="Tools on some reasoning models">
        Some reasoning models refuse function tools on the chat-completions API while reasoning is on. If you did not choose a reasoning effort, the gateway retries once with reasoning off, so the call works but that call does not reason.
        To use tools <em>and</em> reasoning together, call <code>POST /v1/responses</code>.
      </Callout>

      <Callout kind="note" title="An empty answer from a reasoning model">
        Reasoning models think before they answer, and that hidden thinking counts against <code>max_tokens</code> (and is billed). With a small limit, such as 50, the model can use every token on thinking and return an
        <strong> empty reply with HTTP 200</strong> and <code>finish_reason: &quot;length&quot;</code>. Use a limit of 400 or more, or send <code>reasoning_effort: &quot;none&quot;</code> for short answers.
        When the reply is empty for this reason, non-streaming answers carry an <code>x-gateway-warning</code> header that says so. See <Link href="/docs/developers/headers">Headers and errors</Link>.
      </Callout>

      <h2>Vercel AI SDK</h2>
      <p>
        <code>@gateway/ai-sdk-provider</code> is a thin provider for the <a href="https://ai-sdk.dev">Vercel AI SDK</a>. It only points the SDK at the gateway and sends your key as <code>Authorization: Bearer &lt;key&gt;</code>.
        Models, routing, caching, budgets and failover stay in the gateway, so the provider has nothing else to configure.
      </p>
      <CodeBlock title="Install and use" lang="typescript" code={aiSdk} />
      <CodeBlock title="Settings" lang="typescript" code={aiSdkOptions} />
      <p>
        It stops with a plain message when the key or the address is missing, and it refuses to run in a browser unless you pass <code>dangerouslyAllowBrowser: true</code>, so a key is not shipped to a page by accident.
        The package lives in this repository under <code>packages/ai-sdk-provider</code> and is not published to npm yet.
      </p>

      <h2>Keep the key on the server</h2>
      <p>
        An API key is a secret: whoever holds it can spend your credit and read what your key may read. Anything that runs in a browser or a phone app can be opened and read, so a key placed there is public.
        Call the gateway from your own server, and let your pages call your server.
      </p>
      <CodeBlock title="A server route that keeps the key private" lang="typescript" code={serverSide} />
      <ul>
        <li>Put the key in an environment variable on the server, never in code, never in a variable that your build sends to the browser (in Next.js, anything named <code>NEXT_PUBLIC_*</code>).</li>
        <li>Do not commit it. If it ever leaks (a log, a screenshot, a chat), revoke it at once.</li>
        <li>Your server decides who may call and how often: the gateway sees your key, not your end users.</li>
      </ul>

      <h2>What protects a key</h2>
      <p>The gateway relies on the key, not on tracking devices: it does no device fingerprinting. These controls are on the Keys page.</p>
      <table>
        <thead><tr><th>Control</th><th>What it does</th></tr></thead>
        <tbody>
          <tr><td>Hash-only storage</td><td>The secret is shown once, when you create it. Only a SHA-256 hash is stored, so nobody, including us, can read it back.</td></tr>
          <tr><td>Rotation with overlap</td><td>Rotate creates a new key with the same settings, and the old key keeps working for the overlap you choose (0 to 7 days), so you can switch your servers without downtime.</td></tr>
          <tr><td>Revoke</td><td>Stops a key immediately. Use it when a key may have leaked.</td></tr>
          <tr><td>IP allowlist</td><td>Only requests from the listed addresses (CIDR ranges allowed) are accepted for this key.</td></tr>
          <tr><td>Allowed models</td><td>The key can only call the models you list. An empty list means all models.</td></tr>
          <tr><td>Limits and budgets</td><td>Requests per minute, tokens per minute, and daily and monthly spend caps, so a leaked key has a ceiling. See <Link href="/docs/developers/limits-and-failover">Limits and failover</Link>.</td></tr>
        </tbody>
      </table>
      <Callout kind="tip" title="One key per app and environment">
        Give each app its own key with the smallest set of models and the lowest limits that work. A leak then costs little, and you can revoke one key without touching the others.
      </Callout>
    </>
  );
}
