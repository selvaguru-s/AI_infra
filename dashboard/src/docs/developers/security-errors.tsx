// Sources: gateway/internal/server/security.go (writeErrorCode calls, Retry-After), streamhold.go (holdCutCode), docs/security/guardrail-latency.md. Plan: post-Phase-4 M2.
import Link from "next/link";
import { Callout } from "@/components/docs/callout";

export default function SecurityErrors() {
  return (
    <>
      <h2>Errors your code can get</h2>
      <table>
        <thead><tr><th>HTTP</th><th>Code</th><th>Meaning and what to do</th></tr></thead>
        <tbody>
          <tr>
            <td>400</td>
            <td><code>blocked_by_security_policy</code></td>
            <td>A guardrail set to refuse matched the request, or (streaming with hold-back) the answer. The message names the kind of finding, for example &quot;prompt injection&quot;. <strong>Do not retry the same text</strong>: it will be refused again. Change the content, or ask the owner to change the policy.</td>
          </tr>
          <tr>
            <td>503</td>
            <td><code>security_check_unavailable</code></td>
            <td>A guardrail set to <em>fail closed</em> could not run its check (helper service slow, down, or too busy). The response carries <code>Retry-After: 2</code>. Retrying after that many seconds is correct.</td>
          </tr>
        </tbody>
      </table>
      <p>Both use the usual error body (<code>error.code</code>, <code>error.message</code>, <code>error.type</code>), so existing handling of other gateway errors works. See <Link href="/docs/developers/headers">Headers and errors</Link>.</p>

      <h2>In a stream</h2>
      <p>
        Without hold-back the request was already accepted, so a finding in the answer is recorded and the stream is not touched. With <strong>check streamed answers before showing them</strong> on (and at least one
        guardrail set to refuse), the gateway holds back about 512 bytes of events, or 250 ms, whichever comes first, checks them, and on a problem ends the stream with an error event carrying
        <code> blocked_by_security_policy</code>. Text already delivered cannot be taken back, so handle a stream that ends in an error by discarding the partial answer.
      </p>

      <h2>Modes and fail settings</h2>
      <ul>
        <li><strong>Watch</strong> (flag): the bytes are copied and checked after the response. No added wait, never an error.</li>
        <li><strong>Hide</strong> (mask): the sensitive part is replaced before the model sees it. The request continues.</li>
        <li><strong>Refuse</strong> (block): <code>blocked_by_security_policy</code>.</li>
        <li>Each model-based guardrail also has a fail setting: <em>open</em> (the request goes through and is recorded as <code>skipped</code>) or <em>closed</em> (<code>security_check_unavailable</code>).</li>
      </ul>

      <h2>Silenced findings</h2>
      <p>
        Each finding of the injection and harm models is stored with a <code>chunk_hash</code>: HMAC-SHA256 of the lower-cased, whitespace-collapsed chunk with your organization&apos;s secret salt, cut to 16 bytes. Owners and admins can put a hash on the
        silence list (<strong>Never flag this again</strong>); a finding with the same guardrail, label and hash is then dropped before it is counted, recorded or refused. The salt stays inside the gateway. The check that waits for the request cuts shorter chunks than the
        background check, so a long text can have two different hashes; a message that fits in one chunk has one. Personal-data and rule-based findings cannot be silenced this way.
      </p>

      <h2>Tool allow and deny lists</h2>
      <p>
        The <code>tool_abuse</code> guardrail takes two optional lists of tool names (up to 40 each, letters, digits, <code>_ . : -</code>): <code>deny</code> refuses a call to any name on it, and <code>allow</code>, when present,
        refuses a call to any other name. Names match exactly. A call that breaks a list is reported with the label <code>tool_denied</code> (never the name) and, in refuse mode, answers with
        <code> blocked_by_security_policy</code>: &quot;a tool your policy does not allow&quot;. Names that pass the lists still get the dangerous-call check. Merging: an organization&apos;s and a project&apos;s <code>deny</code> lists are joined; when both have an
        <code> allow</code> list only the names on both are allowed (no overlap means no tool is allowed); a project can never be looser than its organization.
      </p>

      <h2>Embeddings and cache hits</h2>
      <ul>
        <li><code>POST /v1/embeddings</code> runs the input guardrails on <strong>every</strong> string of <code>input</code>, before the cache and the provider. Token arrays are skipped. A refusal is the same <code>blocked_by_security_policy</code> 400. Hide mode sends the masked list to the provider.</li>
        <li>A <strong>cache hit</strong> (exact or semantic) is re-checked with the rule-based guardrails of the current policy: no model call. If the stored answer would be refused, the entry is treated as a miss and the model is called again; that answer goes through the full output checks and is cached only if it passes. A rule that only hides something returns the stored answer with that part hidden, still as a hit.</li>
      </ul>

      <h2>Bounds on the wait</h2>
      <ol>
        <li>A <strong>time budget</strong> of 400 ms per inline check. Going over it counts as a failure of the helper.</li>
        <li>A <strong>circuit breaker</strong>: 5 failures in 30 s open it for 10 s, then one probe. While open, a request follows its fail setting at once (about 1 ms).</li>
        <li><strong>At most 8 checks at once</strong>; a busy helper is not queued behind.</li>
      </ol>
      <p>Typical added latency with the check set to refuse: under 1 ms for rules, about 5 to 25 ms for a short message, about 45 to 180 ms for 4,000 characters, depending on the check. Watch mode adds nothing.</p>

      <h2>Knowing what happened to a request</h2>
      <p>
        Every finding is stored with the request: the Logs page shows its guardrail flags, and <strong>Security events</strong> aggregates them. A request that could not be checked is recorded as
        <em> skipped</em>, so a quiet helper outage is visible rather than silent.
      </p>
      <Callout kind="note" title="Plain-words version">
        What each guardrail catches and misses, with detection rates, is in <Link href="/docs/guides/security-guardrails">Security guardrails</Link>.
      </Callout>
    </>
  );
}
