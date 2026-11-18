// Sources: gateway/internal/server/feedback.go (validation, responses, errors), decisions.md 3.2a/b, gateway/internal/prompts/prompts.go (Reference, ParseHeader, Fill, Apply, overridable),
// gateway/internal/server/promptrender.go (errors, x-gateway-prompt-version), decisions.md 3.7a-c.
import { PromptVersions } from "@/components/docs/diagrams";
import { Callout } from "@/components/docs/callout";
import { CodeBlock, CodeTabs } from "@/components/docs/code-block";
import { GATEWAY } from "../shared";

const fbCurl = `curl ${GATEWAY}/v1/feedback \\
  -H "Authorization: Bearer $GATEWAY_API_KEY" -H "Content-Type: application/json" \\
  -d '{"request_id": "req_d0eeaded569b92e4e0a59d00", "rating": "down", "comment": "wrong category"}'`;

const fbPy = `import os, httpx
from openai import OpenAI

client = OpenAI(base_url="${GATEWAY}/v1", api_key=os.environ["GATEWAY_API_KEY"])
raw = client.chat.completions.with_raw_response.create(
    model="gpt-5-mini", messages=[{"role": "user", "content": "Tag this ticket: my card was charged twice"}])
request_id = raw.headers["x-request-id"]

# later, when your user rates the answer
httpx.post("${GATEWAY}/v1/feedback",
    headers={"Authorization": f"Bearer {os.environ['GATEWAY_API_KEY']}"},
    json={"request_id": request_id, "rating": "up"})`;

const fbResponse = `{ "object": "feedback", "id": "...", "request_id": "req_...", "rating": "down", "score": 0, "comment": "wrong category",
  "labels": {}, "source": "api", "model": "gpt-5-mini", "created_at": "...", "updated_at": "..." }`;

const promptBody = `# by body: label (default "production") or a fixed version, never both
curl ${GATEWAY}/v1/chat/completions -H "Authorization: Bearer $GATEWAY_API_KEY" -H "Content-Type: application/json" \\
  -d '{"prompt": {"id": "ticket-tagger", "label": "production", "variables": {"language": "English"}},
       "messages": [{"role": "user", "content": "My card was charged twice"}]}'

# by header: slug, slug@label or slug@3 (a number is a version); variables travel in "prompt_variables"
curl ${GATEWAY}/v1/chat/completions -H "Authorization: Bearer $GATEWAY_API_KEY" -H "x-gateway-prompt: ticket-tagger@3" -H "Content-Type: application/json" \\
  -d '{"prompt_variables": {"language": "English"}, "messages": [{"role": "user", "content": "My card was charged twice"}]}'

x-gateway-prompt-version: 3`;

export default function FeedbackAndPrompts() {
  return (
    <>
      <h2>Feedback API</h2>
      <p>Send a rating for one answer, using the <code>x-request-id</code> the gateway returned. Ratings appear on the request in Logs and as a thumbs-up rate per model in Usage, and they feed the model scores.</p>
      <CodeTabs id="feedback" samples={[{ label: "curl", lang: "bash", code: fbCurl }, { label: "Python", lang: "python", code: fbPy }]} />
      <table>
        <thead><tr><th>Field</th><th>Rules</th></tr></thead>
        <tbody>
          <tr><td><code>request_id</code></td><td>Required: <code>req_</code> followed by 24 hex characters, the id of a request of your organization that succeeded (status below 400). Unknown fields anywhere in the body are refused with a 400, and the body is limited to 16 KB.</td></tr>
          <tr><td><code>rating</code></td><td><code>&quot;up&quot;</code> / <code>&quot;down&quot;</code> (also <code>thumbs_up</code>, <code>thumbs_down</code>, <code>positive</code>, <code>negative</code>) or <code>1</code> / <code>-1</code>.</td></tr>
          <tr><td><code>score</code></td><td>A number from 0 to 1. Send <code>rating</code>, <code>score</code> or both. A thumb stores score 1 (up) or 0 (down); a numeric score alone is not a thumb and counts only in the average.</td></tr>
          <tr><td><code>comment</code></td><td>Optional text, at most 2,000 characters.</td></tr>
          <tr><td><code>labels</code></td><td>Optional JSON object, at most 4 KB, for your own tags.</td></tr>
        </tbody>
      </table>
      <CodeBlock title="Response (200)" lang="json" code={fbResponse} />
      <ul>
        <li>One feedback row per request and API key: sending again <strong>updates</strong> it, so client retries are safe. <code>GET /v1/feedback/&#123;request_id&#125;</code> lists the feedback of a request.</li>
        <li>An unknown id, an id of another organization or a failed request is a 404 <code>request_not_found</code> (no way to probe other tenants). When ownership cannot be checked right now the answer is 503 <code>feedback_unavailable</code>; retry.</li>
        <li>Thumbs-up rate = ups ÷ (ups + downs).</li>
      </ul>

      <h2>Stored prompts</h2>
      <p>
        A stored prompt (edited on the Prompts page) is a numbered, immutable <strong>version</strong> of a list of messages with <code>&#123;&#123;variables&#125;&#125;</code>, an optional default model and a few default parameters. A <strong>label</strong> such as <code>production</code> points to a version. A new prompt&apos;s first version gets <code>production</code> automatically; later versions go live only when a label is moved.
        Stored prompts are available on chat completions.
      </p>
      <PromptVersions />

      <CodeBlock title="Using a stored prompt" lang="bash" code={promptBody} />
      <ul>
        <li>The <code>prompt</code> object wins over the header. It takes <code>id</code> (the slug), and <code>label</code> <em>or</em> <code>version</code> (a whole number from 1), never both; without either the <code>production</code> label is used.</li>
        <li><strong>Rendering:</strong> the template&apos;s messages are placed <em>before</em> your <code>messages</code> (so history cannot push a stored system prompt out), <code>&#123;&#123;name&#125;&#125;</code> placeholders are filled from the variables (text, numbers or true/false; values are inserted as-is and not expanded again), then <code>prompt</code> and <code>prompt_variables</code> are removed.</li>
        <li><strong>Model and parameters:</strong> your <code>model</code> wins; if you send none the version&apos;s default model is used (else a 400). The version may set default <code>temperature</code>, <code>max_tokens</code>, <code>top_p</code>, <code>stop</code> and <code>seed</code>, used only where the request does not set them.</li>
        <li>The response header <code>x-gateway-prompt-version</code> says which version was used; the request log stores the prompt&apos;s id and version.</li>
        <li>Label lookups are cached for a short time (about 30 s), so moving a label takes effect within about that long.</li>
      </ul>
      <table>
        <thead><tr><th>Status / code</th><th>Meaning</th></tr></thead>
        <tbody>
          <tr><td>400 <code>invalid_prompt_reference</code></td><td>The <code>prompt</code> field or <code>prompt_variables</code> is malformed, or both a label and a version were sent.</td></tr>
          <tr><td>400 <code>invalid_prompt</code></td><td>Missing variables (the message lists them), a variable that is not text/number/boolean, or no model anywhere.</td></tr>
          <tr><td>404 <code>prompt_not_found</code></td><td>No prompt with that slug, label or version in this key&apos;s project.</td></tr>
          <tr><td>503 <code>prompts_unavailable</code></td><td>Stored prompts are off on this gateway, or the lookup is briefly unavailable; retry.</td></tr>
        </tbody>
      </table>
      <Callout kind="note" title="Where prompts live">A prompt belongs to one project (its slug is unique inside it) and is resolved through the calling key&apos;s project. Deleting a prompt deletes its versions and labels; a single version cannot be deleted.</Callout>
    </>
  );
}
