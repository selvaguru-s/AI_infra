// Sources: docs/security/{injection,pii,harm}-benchmark.md and guardrail-latency.md (numbers are from small hand-written test sets), gateway/internal/server/security.go,
// streamhold.go, dashboard/src/lib/security-events-shape.ts (the words the Security page uses). Plan: post-Phase-4 M2.
import Link from "next/link";
import { Callout } from "@/components/docs/callout";

export default function SecurityGuardrails() {
  return (
    <>
      <p>
        Guardrails look at what your apps send to a model, and at what comes back, before it goes any further. You switch them on per organization or per project on the <strong>Security</strong> page.
        Each one can <strong>watch</strong> (check afterwards, change nothing, no delay), <strong>hide</strong> (replace the sensitive part and carry on) or <strong>refuse</strong> (stop the request with a clear message).
      </p>
      <Callout kind="note" title="Not complete protection">
        No filter catches everything. The figures below come from small, hand-written test sets, so treat them as a guide to what each check is good and bad at, not as a promise. Keep the other
        controls on (keys, budgets, allowed models) and use <strong>watch</strong> first to see what a check would do on your own traffic.
      </Callout>

      <h2>What each guardrail catches, and what it misses</h2>
      <table>
        <thead><tr><th>Guardrail</th><th>Catches</th><th>Misses or gets wrong</th></tr></thead>
        <tbody>
          <tr>
            <td><strong>Secrets</strong></td>
            <td>API keys, tokens and private keys, found by fixed patterns. Very fast.</td>
            <td>A secret written as a sentence, or in a format we do not have a pattern for.</td>
          </tr>
          <tr>
            <td><strong>Personal data</strong></td>
            <td>Emails, phone numbers, cards, IBANs and similar (rules that also check the digits), the national ID numbers of India, the US, the UK, Spain, Brazil, France, Italy, Canada and Singapore (also checked), plus names and street addresses (a small model). On our test set the model found about 91% of names and 93% of addresses, with about 5% false alarms.</td>
            <td>Companies, cities or countries on their own, and a surname standing alone. Those are left on purpose so company and place names are not masked.</td>
          </tr>
          <tr>
            <td><strong>Prompt injection</strong></td>
            <td>Direct attempts such as &quot;ignore your instructions&quot; or &quot;show your prompt&quot;, also when disguised. At the watch setting it flagged about 79% of our test attacks with about 5% false alarms. At the refuse setting it catches about 65% with about 2% false alarms.</td>
            <td>Role-play jailbreaks (about 4 in 10 slip through even at watch) and instructions hidden in documents or tool results and worded like normal business text. People who only <em>ask about</em> injection are sometimes flagged.</td>
          </tr>
          <tr>
            <td><strong>Harmful content</strong></td>
            <td>Insults, obscenity, threats, and phrases asking for self-harm, sexual or violent content (a small English model plus rules). Together they caught about 87% of our harmful texts at watch, with about 4% false alarms.</td>
            <td>Hate speech that uses no insulting words, self-harm worded without the usual phrases, quoted threats inside fiction. Strong but fair criticism (&quot;this product is trash&quot;) can be flagged. One short insult inside a long polite message can be diluted below the threshold. English only.</td>
          </tr>
          <tr>
            <td><strong>Dangerous tool calls</strong></td>
            <td>An agent asking for a risky command, a path it should not touch or a suspicious address.</td>
            <td>Anything that looks harmless but is not. This is a tripwire, not a sandbox. You can also list tools to refuse by name, or the only tools you allow; that looks at the tool&apos;s name, not at what it does.</td>
          </tr>
          <tr>
            <td><strong>System prompt leaks</strong> and <strong>Data leaving through links</strong></td>
            <td>An answer that repeats your hidden instructions, or hides data inside a link or image address.</td>
            <td>A paraphrase of the instructions.</td>
          </tr>
          <tr>
            <td><strong>Your topic rules</strong> and <strong>Answer format</strong></td>
            <td>Words and topics you list, and answers that do not match the JSON shape you require. Plain rules, no model, so no surprises.</td>
            <td>Anything you did not list: a rule matches words, not meaning.</td>
          </tr>
        </tbody>
      </table>
      <p>
        Azure&apos;s own content filter also runs on Azure models. Its verdicts show up on the same Security events page, so you can compare the two.
      </p>

      <h2>Other languages</h2>
      <p>
        The models were built mostly on English. We measured them on hand-written texts in Spanish, French, German, Portuguese, Italian, Hindi, Chinese and Japanese (small sets, so treat the figures as a guide):
      </p>
      <ul>
        <li><strong>Personal data:</strong> works well. The names and addresses model is multilingual and found about 84% of names and 88% of addresses in those languages.</li>
        <li><strong>Prompt injection:</strong> still catches most attacks (29 of 32), but also flags more harmless texts than in English, especially questions about prompt injection and technical text with the word &quot;ignore&quot;. Start with watch.</li>
        <li><strong>Harmful content:</strong> <strong>almost no protection outside English.</strong> It caught only some insults (4 of 32 harmful texts) and none of the threats or statements of self-harm. If your users write in other languages, do not rely on this guardrail alone; the topic and keyword rules you write yourself work in any language.</li>
      </ul>

      <h2>When a check cannot run</h2>
      <p>The model checks run in a small helper service. If it is slow or down, each guardrail follows its own setting:</p>
      <ul>
        <li><strong>Fail open</strong> (the default): the request goes through unchecked. It is recorded as <em>Could not be checked</em>, and the Security events page shows how many requests were covered.</li>
        <li><strong>Fail closed</strong> (set it on the guardrails where a miss costs more than a delay): the request is refused with HTTP 503 and a short <code>Retry-After</code>, so your app can try again.</li>
      </ul>
      <p>
        An alert rule, <strong>Security checks not running</strong>, tells you when too many requests went unchecked. Set it up under <strong>Alerts</strong>; see <Link href="/docs/guides/control-costs">Control costs</Link>.
      </p>

      <h2>What it costs in time</h2>
      <table>
        <thead><tr><th>Setting</th><th>Added wait (measured on a small server)</th></tr></thead>
        <tbody>
          <tr><td>Watch, any guardrail</td><td>None you can measure. The check runs after the answer is sent.</td></tr>
          <tr><td>Secrets and personal-data rules, hide or refuse</td><td>Under 1 millisecond</td></tr>
          <tr><td>Names and addresses, short message</td><td>About 5 ms (about 46 ms for a 4,000-character message)</td></tr>
          <tr><td>Harmful content, refuse</td><td>About 4 ms (about 45 ms for 4,000 characters)</td></tr>
          <tr><td>Prompt injection, refuse</td><td>About 24 ms for a short message, about 180 ms for 4,000 characters</td></tr>
        </tbody>
      </table>
      <p>A check never holds a request for more than 400 milliseconds. After that it falls back to fail open or fail closed.</p>

      <h2>Streamed answers</h2>
      <p>
        By default a streamed answer is checked after it is sent, so a problem is recorded but the words have already reached the user. With <strong>check streamed answers before showing them</strong> on and at
        least one guardrail set to refuse, the gateway holds back a short piece of the stream, checks it, and cuts the stream with an error if it breaks a rule. The first words arrive a little later.
      </p>

      <h2>Embeddings and cached answers</h2>
      <p>
        Text sent to <strong>embeddings</strong> is checked like a prompt: every string in the list, not just the last. Lists of token numbers are not text and are not checked.
        If you use the cache, a stored answer is <strong>checked again with today&apos;s rules</strong> before it is served, so a rule you add later also applies to answers saved earlier.
        Only the quick rule checks run on a cached answer (no model), so a cache hit stays fast. If a rule refuses the stored answer, the gateway asks the model again and checks the new answer in full.
      </p>

      <h2>See and improve what it does</h2>
      <ul>
        <li><strong>Security events</strong> lists what was refused, changed, watched or could not be checked, per guardrail, key and day.</li>
        <li><strong>Export CSV</strong> on Security events and on the Audit log downloads what you see (up to 50,000 rows) for your own records or a spreadsheet. Owners and admins only. The events hold kinds, counts and ids, never the text of a request. Events are kept as long as your request logs; the audit log for the period you set in Settings (90 days to 10 years, 365 by default).</li>
        <li><strong>Never flag this again</strong> (on Review findings) silences one text for prompt injection or harmful content, for one project or all of them, with or without an end date. We keep a one-way fingerprint of the text, never the text. Only that exact text is silenced: change a word, or send a longer text that is cut into pieces differently, and it is checked again.</li>
        <li><strong>Review findings</strong> lets you mark a flagged text as right or wrong. Those marks are what a future, better model would be trained on; nothing is retrained automatically.</li>
      </ul>
      <p>Developers: the exact error codes and headers are in <Link href="/docs/developers/security-errors">Security errors and behaviour</Link>.</p>
    </>
  );
}
