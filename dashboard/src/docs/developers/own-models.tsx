// Sources: decisions.md F8 (status machine), F10b (charge and refund), F11 (self-hosted provider), F12 (delivery, fallback, prices), F13 (quality check), F14 (shadow test),
// F15 (rollout), F16 (versions), F6 (relabel tag); gateway/internal/server/{chat,failover,credits}.go, gateway/internal/shadow, supabase/migrations/20261127*.
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { CodeBlock } from "@/components/docs/code-block";
import { RolloutOrder } from "@/components/docs/diagrams";
import { GATEWAY } from "../shared";

export default function OwnModelsReference() {
  return (
    <>
      <p>
        The behaviour behind <Link href="/docs/guides/own-models">Your own model</Link>, with the exact numbers: how to call a model, what happens when it fails, what each status allows, how the checks decide, how a rollout picks requests, and what is written to the log.
      </p>

      <h2>Calling your model</h2>
      <p>
        An own model is a private model of your organization, called by its name like any other model: <code>&lt;name&gt;-v&lt;version&gt;</code>, for example <code>support-bot-v1</code>. It works with chat completions (streaming or not) and the Responses API, with any of your keys.
        It is a chat model with chat and streaming only: tools, vision and embeddings are not claimed for it.
      </p>
      <CodeBlock lang="bash" title="Call your own model" code={`curl ${GATEWAY}/v1/chat/completions \\
  -H "Authorization: Bearer $GATEWAY_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "support-bot-v1", "messages": [{"role": "user", "content": "Where is my order?"}]}'`} />
      <ul>
        <li><strong>Before it is live</strong> the name does not exist for your apps: the API answers <code>404 model_not_found</code> and the model is not in <code>GET /v1/models</code>. Only your organization&apos;s evaluation key can reach it, so the quality check can run first.</li>
        <li><strong>After it is live</strong> it is listed in <code>GET /v1/models</code> for your organization only, on the Models page under &quot;Your models&quot;, in the Playground and in the pickers. Another organization gets <code>404</code> for the same name.</li>
        <li><strong>After it is retired</strong> it is switched off and answers <code>404</code> again.</li>
        <li>It is served by a self-hosted vLLM server, always with our server key whatever your credential mode is. You never need a key for it.</li>
      </ul>

      <h2>Fallback and headers</h2>
      <p>
        When every route of your model fails (the server is down, times out or returns an error), the gateway tries the public model it replaces, inside your own organization. The answer then carries:
      </p>
      <ul>
        <li><code>x-model-requested</code>: the name you sent (<code>support-bot-v1</code>);</li>
        <li><code>x-model-used</code>: the model that really answered, here the public model;</li>
        <li><code>x-gateway-route-attempts</code> and <code>x-gateway-route-trail</code>: how many routes were tried and what happened on each (see <Link href="/docs/developers/headers">Headers and errors</Link>).</li>
      </ul>
      <p>
        The request is logged and billed as the <strong>public model</strong>, with your normal markup. The <strong>evaluation key gets no fallback</strong>: an evaluation measures the model itself, so a dead server shows up there as errors, not as the public model&apos;s good answers.
      </p>

      <h2>Prices and money</h2>
      <ul>
        <li>The per-token prices of an accepted quote are <strong>final</strong>: the cost of a call is tokens times those prices, with no markup. <code>x-gateway-cost-usd</code> shows it.</li>
        <li>The training price is posted to your credit ledger once when you accept (kind <code>training</code>). A refund is posted once (<code>training_refund</code>) when the request ends as rejected, failed or cancelled after that charge. The charge and the status change are one transaction: if the balance is too low, nothing changes.</li>
        <li>Accepting needs a balance of at least the price, for every organization. The balance may reach exactly 0. A $0 quote is accepted and posts no ledger line.</li>
        <li>Only the operator&apos;s quote can change the price, and only while the request is <em>requested</em> or <em>quoted</em>, so what is charged is always the price you saw when you accepted.</li>
      </ul>

      <h2>Statuses</h2>
      <p>One status machine in the database; every action goes through it, and an illegal move is refused with a plain message.</p>
      <table>
        <thead><tr><th>From</th><th>To</th><th>Who</th></tr></thead>
        <tbody>
          <tr><td>requested</td><td>quoted, rejected, cancelled</td><td>operator (quoted, rejected), you (cancelled)</td></tr>
          <tr><td>quoted</td><td>quoted (a new price), accepted, rejected, cancelled</td><td>operator, you (accepted: owners and admins; cancelled)</td></tr>
          <tr><td>accepted</td><td>training, rejected, cancelled</td><td>operator, you (cancelled)</td></tr>
          <tr><td>training</td><td>delivered, failed</td><td>operator</td></tr>
          <tr><td>delivered</td><td>live, failed</td><td>operator (live needs a passed or released check)</td></tr>
          <tr><td>live</td><td>retired</td><td>operator</td></tr>
        </tbody>
      </table>
      <p>Owners, admins and developers can ask and cancel; only owners and admins can accept a price; analysts can read. The operator can never accept or cancel for you.</p>

      <h2>The quality check</h2>
      <ul>
        <li>It runs when the model is delivered: a run on the <strong>held-back examples only</strong> of the dataset (the rest is what the model trained on), with your model and the public model it replaces, scored by the judge (by default the replaced model; the operator can choose another public chat model).</li>
        <li><strong>Pass</strong> means <code>own average − replaced average ≥ tolerance</code>. The tolerance is <code>−0.05</code> by default, set per request by the operator until it is live; exactly on the edge passes.</li>
        <li>It never passes on little evidence: if the replaced model was scored on fewer than half the examples, the result is an <strong>error</strong>; if your model was scored on fewer than 90% of them, it is a <strong>fail</strong>.</li>
        <li>The run is capped at <strong>$2</strong> and charged to your credit. If the credit runs out the check ends as an error, never a pass, and the operator can run it again (a new run replaces the old one).</li>
        <li>With no held-back examples there is no check; going live then needs an operator override with a written reason. An override is kept in the audit log with the check as it was; you see only that it was released after a review.</li>
        <li>The result is computed from the run&apos;s results when read, so it always matches them.</li>
      </ul>

      <h2>The shadow test</h2>
      <ul>
        <li>A background worker replays a share of your <strong>collected</strong> requests of the replaced model against your model and has a judge compare the two answers (win, tie or loss). Nothing is added to the request path.</li>
        <li><strong>Which requests:</strong> a stable hash of the collected request&apos;s id decides, so the same request is always in or out and a higher rate only adds requests. Default 2%, set by the operator between 0 and 100%.</li>
        <li><strong>Limits:</strong> 100 replays a day by default (1 to 5,000, counted in UTC), at most 20 per worker cycle, and only samples from the last 24 hours (48 at most).</li>
        <li><strong>Failures:</strong> a call your model could not answer is recorded as an <em>error</em>, never as a loss, and is not counted in the rate. An empty credit stops the cycle.</li>
        <li><strong>Cost:</strong> the calls use your project&apos;s evaluation key, are tagged <code>shadow=&lt;request id&gt;</code> and are charged to your credit. They are logged with source <em>eval</em>, so they never count as your app&apos;s traffic.</li>
        <li>It runs for models that are delivered or live, and only where collection is on.</li>
      </ul>

      <h2>Rollout</h2>
      <p>
        A rollout is a <strong>model rule</strong> (see <Link href="/docs/developers/model-selection">Model selection</Link>) plus a canary trial (see <Link href="/docs/developers/cascade-and-experiments">Cascade and experiments</Link>):
      </p>
      <ul>
        <li>The rule has the project as its scope, the replaced model&apos;s name as its pattern, your own model as its target and a share of 5% or 25%; 100% is a normal rule.</li>
        <li>Each request gets a number from 0 to 99 worked out from its id. A rule with a share of N applies when the number is below N; otherwise the next rule decides.</li>
        <li>Two quality monitors judge the new model (50% of its requests, tagged <code>canary_rule=&lt;first 8 characters of the rule id&gt;</code>) and the model it competes with (5%), each capped at $1 a day.</li>
        <li><strong>Roll back</strong> deletes <em>every</em> rule that targets the model, including ones made by hand, closes the trial and pauses its monitors. Retiring, failing or switching off the model does the same, in the same database transaction.</li>
        <li><strong>Effect time:</strong> the gateway reads rules through its key cache and models through its catalog refresh, both 60 seconds by default, so a change is in force within about a minute.</li>
        <li>Only owners, admins and developers change it. Our operator can only stop a rollout, never start or move one.</li>
      </ul>

      <h2>Versions</h2>
      <ul>
        <li>A new version is a new request with the same name and the next number (never reused), with the earlier request as its parent. Only one newer version can be on its way at a time.</li>
        <li>The base model, the replaced model, the goal and the project are copied; you choose the dataset. It is priced, charged and refunded like any request.</li>
        <li>Its quality check runs three models: itself, the replaced model, and the previous version if that one is live. The go-live check still compares only with the replaced model.</li>
        <li>A newer version&apos;s rule gets priority <code>110 − 10 × version</code> (version 1: 100, version 2: 90 ...), so its share is taken first and the rest falls through to the older version&apos;s rule.</li>
      </ul>
      <RolloutOrder />

      <h2>What is in your log</h2>
      <ul>
        <li>Calls made by the quality check, the shadow test and the teacher rewrite use your project&apos;s evaluation key and are logged with source <code>eval</code>: they never count as your app&apos;s traffic (the savings estimate ignores them).</li>
        <li>Teacher rewrite calls are tagged <code>relabel=&lt;build id&gt;</code>, shadow calls <code>shadow=&lt;request id&gt;</code>.</li>
        <li>Calls made by your apps are ordinary requests with your own model&apos;s name in <code>x-model-requested</code>.</li>
      </ul>

      <Callout kind="beta" title="Not verified on a real server yet">
        All of this has been tested with a simulated vLLM server and a simulated judge. The first real training and serving run has not happened yet, so latency, memory use and real quality are unknown. The training and serving commands in our kit are written from the documentation of the tools and are checked on that first run.
      </Callout>
    </>
  );
}
