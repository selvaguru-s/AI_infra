// Sources: decisions.md modules 1.15 (limits), 1.16 (budgets), 2.2 (tags + tag budgets), 2.5 (alerts), 2.8 (billing); gateway/internal/server/budget.go, limits.go,
// credits.go; supabase alert rule types (migrations 10, 11, 31, 35).
import { AlertLife, BudgetMeter, LimitChecks } from "@/components/docs/diagrams";
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { Example } from "@/components/docs/example";

export default function ControlCosts() {
  return (
    <>
      <p>AI bills grow quietly: one loop in one app, one very chatty customer. These tools make sure that cannot happen to you.</p>

      <h2>One key per app</h2>
      <p>
        Your app sends an <strong>API key</strong> with every request instead of the AI companies&apos; own keys. Make one key per app or environment, so you can stop one without touching the others.
        Each key can have its own rules:
      </p>
      <ul>
        <li><strong>Spending budgets</strong>, per day and per month (in US dollars).</li>
        <li><strong>Rate limits</strong>: a maximum number of requests per minute and of tokens per minute.</li>
        <li><strong>Allowed models</strong>: a short list (names, or patterns like <code>gpt-*</code>) of the only models this key may use.</li>
        <li><strong>Allowed IP addresses</strong>: only requests from your servers are accepted.</li>
        <li><strong>An expiry date</strong>, and the ability to revoke the key at any moment.</li>
      </ul>

      <LimitChecks />

      <h2>Spending budgets</h2>
      <p>
        A budget is checked <em>before</em> the request is sent, using a safe estimate of what it could cost. If the key has no room left, the request is refused with a clear message
        that names the budget, the amount, and when it resets. Daily budgets reset at midnight UTC and monthly ones on the 1st (UTC). A budget of exactly 0 freezes a key.
      </p>
      <Example title="A key with a $50 monthly budget">
        <p>At <strong>80%</strong> ($40 spent) and again at <strong>100%</strong> ($50) the gateway raises an event, and if you set up an alert rule you are told by email, Slack or a webhook.</p>
        <p>After $50, further requests from that key are refused (HTTP 402, <code>budget_exceeded</code>) until the 1st of next month or until you raise the budget. Other keys are not affected.</p>
        <p>A request can also be refused <em>before</em> the limit is reached if its worst case does not fit: &quot;$3 remaining, but this request could cost up to $5&quot;. Lowering <code>max_tokens</code> lets it through.</p>
      </Example>
      <Callout kind="note" title="What a budget counts">Key budgets count the provider&apos;s list price of each request. Prepaid credit (below) counts what you are actually charged, including the markup.</Callout>

      <BudgetMeter />

      <h2>Customer tags and customer budgets</h2>
      <p>
        If you serve many customers from one app, label each request with a <strong>tag</strong> such as <code>customer=acme</code> (sent in a header, or set as a default on the key).
        Then Usage and Logs can show spending per customer, and you can give a tag its own <strong>monthly budget</strong>. Only the traffic with that tag is refused when its budget is gone; everyone else carries on.
      </p>
      <p>A request can carry up to 10 tags. Invalid tags are ignored, never an error.</p>

      <h2>Prepaid credit</h2>
      <p>
        When you use our provider accounts you add money in advance and each request is paid from it. At zero, requests are refused with <code>insufficient_credits</code> until you add more.
        The page <strong>Billing</strong> shows the balance and every movement. Your own provider keys do not use credit.
      </p>
      <Callout kind="beta" title="Payments are a test provider for now">Topping up uses a stand-in payment provider while a real one is being chosen. The balance and ledger work as described.</Callout>

      <h2>Alerts</h2>
      <p>An alert rule watches one condition and tells you when it starts and when it ends. Each condition has at most one open alert, so you are not flooded.</p>
      <table>
        <thead><tr><th>Rule</th><th>It fires when</th></tr></thead>
        <tbody>
          <tr><td>Budget</td><td>a key or customer tag reaches the percentages you choose (for example 80% and 100%)</td></tr>
          <tr><td>Spend spike</td><td>this hour&apos;s spend is several times the usual for that hour of the day</td></tr>
          <tr><td>Error rate</td><td>too many requests fail within a few minutes</td></tr>
          <tr><td>Slow answers</td><td>the slowest 5% of requests take longer than your limit</td></tr>
          <tr><td>Provider outage</td><td>a provider is down or degraded on the public status page</td></tr>
          <tr><td>Security spike</td><td>the security guardrails refuse several times more requests than usual for that time of day</td></tr>
          <tr><td>Security checks not running</td><td>the security guardrails could not check a large share of requests (for example their service is down). See <Link href="/docs/guides/security-guardrails">Security guardrails</Link></td></tr>
          <tr><td>Quality drop</td><td>the average judged quality of answers falls compared with the period before</td></tr>
          <tr><td>New suggestions</td><td>the weekly check found a cheaper model worth looking at (see <Link href="/docs/guides/test-before-you-switch">Test before you switch</Link>)</td></tr>
        </tbody>
      </table>
      <p>Alerts can go to email, a Slack channel, or any webhook (webhooks are signed so you can verify them). An alert closes by itself when the condition clears.</p>
      <AlertLife />
    </>
  );
}
