// Diagrams: money and limits. Sources: gateway/internal/server/{limits,budget,credits,chat,cache}.go (order of checks, error codes), decisions.md 1.14 (access modes), 1.15, 1.16, 1.17 (cache), 2.5 (alerts), 2.8 (credit),
// gateway/internal/server/failover.go (3 routes).
import { Meter, Sequence } from "./primitives";
import { Workflow } from "./workflow";

export function RequestPathDiagram() {
  return (
    <Workflow id="request-path" title="What happens to a request" cw={150} rh={112}
      desc="Your app sends a request. The gateway checks the key and limits, looks for a saved answer, chooses a model and calls its provider, trying another route if one fails. The answer returns to your app and a record is saved afterwards."
      nodes={[
        { id: "app", label: "Your app", sub: "sends a request", kind: "start", col: 0, row: 0 },
        { id: "check", label: "Check", sub: "key, limits,\nbudget", col: 1, row: 0 },
        { id: "cache", label: "Saved\nanswer?", kind: "decision", col: 2, row: 0 },
        { id: "choose", label: "Choose model", sub: "code, agent,\nrule or auto", col: 3, row: 0 },
        { id: "prov", label: "Provider\nanswers", sub: "another route\nif one fails", col: 4, row: 0 },
        { id: "done", label: "Answer\nto your app", kind: "end", col: 5, row: 0 },
        { id: "refused", label: "Refused", sub: "401 · 402 · 403 · 429", kind: "bad", col: 1, row: 1 },
        { id: "free", label: "Saved answer\nreturned: free", kind: "good", col: 2, row: 1 },
        { id: "fail", label: "Error only if\nall routes fail", kind: "bad", col: 4, row: 1 },
        { id: "log", label: "Record saved", sub: "logs · usage ·\nquality · alerts", kind: "store", col: 5, row: 1 },
      ]}
      edges={[
        { from: "app", to: "check" }, { from: "check", to: "cache" }, { from: "cache", to: "choose", label: "no" }, { from: "choose", to: "prov" }, { from: "prov", to: "done" },
        { from: "check", to: "refused", label: "no", tone: "bad", sides: "bt" }, { from: "cache", to: "free", label: "yes", tone: "good", sides: "bt" },
        { from: "prov", to: "fail", tone: "bad", sides: "bt", dashed: true }, { from: "done", to: "log", label: "afterwards", sides: "bt", dashed: true },
      ]}
      words={[
        "Your app sends a request to the gateway.",
        "Check: is the key valid, and are the limits and budget fine? If not, it is refused before any money is spent (401, 402, 403 or 429).",
        "Is there a saved answer? If yes, it comes back at once and costs nothing.",
        "If not, the gateway chooses the model (your code, an agent, a rule or automatic) and the provider answers; if that route fails, another is tried (up to 3). Only if every route fails does your app get an error.",
        "The answer returns to your app. Afterwards a record is saved for logs, usage, quality checks and alerts; it never slows the answer.",
      ]} />
  );
}

export function WhoPays() {
  return (
    <Workflow id="who-pays" title="Who pays the AI company" cw={236} rh={100}
      desc="Depending on the access mode, requests use our provider account and you pay from credit, or your own provider account and the provider bills you, or a mix."
      nodes={[
        { id: "app", label: "Your request", kind: "start", col: 0, row: 1 },
        { id: "mode", label: "Which\naccess mode?", kind: "decision", col: 1, row: 1 },
        { id: "ours", label: "Our provider account", col: 2, row: 0 },
        { id: "pay1", label: "You pay from credit", sub: "provider price + small markup", kind: "end", col: 3, row: 0 },
        { id: "yours", label: "Your own provider key", col: 2, row: 1 },
        { id: "pay2", label: "The provider bills you", sub: "gateway adds a small fee", kind: "end", col: 3, row: 1 },
        { id: "mix", label: "Your key where you\nhave one, ours otherwise", col: 2, row: 2 },
        { id: "pay3", label: "Each as above", sub: "fallback to ours is off\nunless you turn it on", kind: "end", col: 3, row: 2 },
      ]}
      edges={[
        { from: "app", to: "mode" }, { from: "mode", to: "ours", label: "our keys", sides: "tl" }, { from: "mode", to: "yours", label: "your keys" }, { from: "mode", to: "mix", label: "hybrid", sides: "bl" },
        { from: "ours", to: "pay1" }, { from: "yours", to: "pay2" }, { from: "mix", to: "pay3" },
      ]}
      words={["Your request arrives; the access mode (set per organization, project or key) decides whose provider account is used.", "Our keys: the request uses our account and you pay from prepaid credit at the provider's price plus a small markup.", "Your own keys: the provider bills you directly; the gateway adds only a small platform fee.", "Hybrid: your key where you have one, ours where you do not; falling back from your key to ours is off unless you turn it on."]} />
  );
}

export function SavingsLevers() {
  return (
    <Workflow id="savings-levers" title="Four ways your AI bill goes down" cw={230} rh={92}
      desc="Caching, the right-sized model, budgets with alerts, and backup providers all act on your AI bill."
      nodes={[
        { id: "cache", label: "Saved answers", sub: "repeats cost nothing", col: 0, row: 0 },
        { id: "size", label: "The right-sized model", sub: "measured on your own data", col: 2, row: 0 },
        { id: "bill", label: "Your AI bill", kind: "start", col: 1, row: 1 },
        { id: "limits", label: "Budgets and alerts", sub: "no runaway key or customer", col: 0, row: 2 },
        { id: "backup", label: "Backup providers", sub: "an outage is not your outage", col: 2, row: 2 },
      ]}
      edges={[
        { from: "cache", to: "bill", label: "less spent", sides: "rt", via: [[1, 0]] }, { from: "size", to: "bill", label: "less spent", sides: "lt", via: [[1, 0]] },
        { from: "limits", to: "bill", label: "capped", sides: "rb", via: [[1, 2]] }, { from: "backup", to: "bill", label: "no lost work", sides: "lb", via: [[1, 2]] },
      ]}
      words={["Saved answers: a repeated question costs nothing.", "The right-sized model: many jobs do not need the most expensive model; this is measured on your own data first.", "Budgets and alerts cap a runaway key or customer.", "Backup providers: when one fails another answers, so an outage elsewhere is not yours."]} />
  );
}

export function BudgetMeter() {
  return (
    <Meter id="budget-meter" title="A key's monthly budget, as it fills up" unit="%" max={100}
      zones={[{ from: 0, to: 80, label: "Normal: requests go through.", tone: "good" }, { from: 80, to: 100, label: "Warning zone: an alert is sent when you cross 80%.", tone: "warn" }]}
      marks={[{ at: 100, label: "Limit reached: new requests are refused (402) until the budget resets (the 1st; midnight UTC for a daily budget) or you raise it." }]}
      caption="A request can also be refused just before the limit, when its worst case would not fit. Lowering max_tokens lets it through." />
  );
}

export function LimitChecks() {
  return (
    <Workflow id="limit-checks" title="The checks a request passes, in order" cw={160} rh={104}
      desc="The request passes the IP list, requests per minute, the model allowlist, the cache, tokens per minute, the budget and the credit, and then the provider is called. Each check can refuse with an error code."
      nodes={[
        { id: "e1", label: "403", sub: "ip_not_allowed", kind: "bad", col: 1, row: 0 }, { id: "e2", label: "429", sub: "rate_limit_exceeded", kind: "bad", col: 2, row: 0 }, { id: "e3", label: "403", sub: "model_not_allowed", kind: "bad", col: 3, row: 0 },
        { id: "req", label: "Request", kind: "start", col: 0, row: 1 },
        { id: "ip", label: "IP address\nallowed?", kind: "decision", col: 1, row: 1 },
        { id: "rate", label: "Requests per\nminute OK?", kind: "decision", col: 2, row: 1 },
        { id: "model", label: "Model allowed\nfor this key?", kind: "decision", col: 3, row: 1 },
        { id: "cache", label: "Saved\nanswer?", kind: "decision", col: 4, row: 1 },
        { id: "free", label: "Answer returned", sub: "free", kind: "good", col: 5, row: 1 },
        { id: "tok", label: "Tokens per\nminute OK?", kind: "decision", col: 4, row: 2 },
        { id: "bud", label: "Budget\nhas room?", kind: "decision", col: 3, row: 2 },
        { id: "cred", label: "Credit\nenough?", kind: "decision", col: 2, row: 2 },
        { id: "prov", label: "Call the provider", sub: "with backups", kind: "end", col: 1, row: 2 },
        { id: "e4", label: "429", sub: "rate_limit_exceeded", kind: "bad", col: 4, row: 3 }, { id: "e5", label: "402", sub: "budget_exceeded", kind: "bad", col: 3, row: 3 }, { id: "e6", label: "402", sub: "insufficient_credits", kind: "bad", col: 2, row: 3 },
      ]}
      edges={[
        { from: "req", to: "ip" }, { from: "ip", to: "rate", label: "yes" }, { from: "rate", to: "model", label: "yes" }, { from: "model", to: "cache", label: "yes" },
        { from: "cache", to: "free", label: "yes", tone: "good" }, { from: "cache", to: "tok", label: "no", sides: "bt" }, { from: "tok", to: "bud", label: "yes" }, { from: "bud", to: "cred", label: "yes" }, { from: "cred", to: "prov", label: "yes" },
        { from: "ip", to: "e1", label: "no", tone: "bad", sides: "tb" }, { from: "rate", to: "e2", label: "no", tone: "bad", sides: "tb" }, { from: "model", to: "e3", label: "no", tone: "bad", sides: "tb" },
        { from: "tok", to: "e4", label: "no", tone: "bad", sides: "bt" }, { from: "bud", to: "e5", label: "no", tone: "bad", sides: "bt" }, { from: "cred", to: "e6", label: "no", tone: "bad", sides: "bt" },
      ]}
      words={[
        "The IP address must be on the key's allowed list (if it has one), otherwise 403. This is checked first so a blocked address cannot use up a leaked key's limit.",
        "Requests per minute within the key's limit, otherwise 429.", "The model must be allowed for this key, otherwise 403.", "A saved answer ends the request here, for free.",
        "Tokens per minute within the limit, otherwise 429. Then the budget must have room for this request's worst case, otherwise 402; then prepaid credit, otherwise 402.",
        "Only then is the provider called, with backups. The real cost replaces the estimate afterwards.",
      ]} />
  );
}

export function AlertLife() {
  return (
    <Workflow id="alert-life" title="The life of an alert" cw={270} rh={110}
      desc="A condition starts and one alert opens with a notification. While the condition continues there are no more messages. When it clears the alert resolves with a notification. If it happens again later a new alert opens."
      nodes={[
        { id: "quiet", label: "Everything normal", kind: "start", col: 0, row: 0 },
        { id: "open", label: "Alert open", sub: "you are notified once;\nno repeats while it continues", col: 1, row: 0 },
        { id: "res", label: "Alert resolved", sub: "you get a 'resolved' message", kind: "good", col: 2, row: 0 },
      ]}
      edges={[
        { from: "quiet", to: "open", label: "condition starts" },
        { from: "open", to: "res", label: "condition clears" }, { from: "res", to: "quiet", label: "later, it happens again: a new alert", sides: "bb", via: [[2, 0.9], [0, 0.9]] },
      ]}
      words={["Everything is normal until a condition starts (a spend spike, rising errors…).", "One alert opens and you are notified once (email, Slack or a signed webhook).", "While the condition continues it stays one alert and sends no repeated messages.", "When the condition clears the alert resolves and you get a 'resolved' message.", "If it happens again later, a new alert opens."]} />
  );
}

export function HeadersInFlow() {
  return (
    <Sequence id="headers-in-flow" title="Headers: what you send and what comes back" colW={250} actors={["Your app", "Gateway", "Provider"]} messages={[
      { from: 0, to: 1, text: "Authorization, X-Agent, x-gateway-goal," },
      { from: 0, to: 1, text: "x-gateway-tags, Cache-Control, x-gateway-prompt" },
      { from: 1, to: 1, text: "choose the model, apply limits and cache" },
      { from: 1, to: 2, text: "call the chosen route" },
      { from: 2, to: 1, text: "answer and usage", dashed: true },
      { from: 1, to: 0, text: "x-request-id, x-model-used, x-selection-reason,", dashed: true },
      { from: 1, to: 0, text: "x-gateway-cost-usd, x-gateway-cache, route trail", dashed: true },
    ]} />
  );
}

export function CacheLayers() {
  return (
    <Workflow id="cache-layers" title="The three kinds of caching, in order" cw={185} rh={104}
      desc="The gateway first looks for an exact repeat, then a question with the same meaning; if neither is found the model is asked, with the provider's prompt cache making long repeated beginnings cheaper, and the answer is saved."
      nodes={[
        { id: "req", label: "Request", kind: "start", col: 0, row: 0 },
        { id: "exact", label: "Exact repeat\nof an earlier one?", kind: "decision", col: 1, row: 0 },
        { id: "sem", label: "Same meaning as\nan earlier one?", kind: "decision", col: 2, row: 0 },
        { id: "model", label: "Ask the model", sub: "provider prompt cache makes\nlong repeated parts cheaper", col: 3, row: 0 },
        { id: "save", label: "Save the answer", sub: "for next time", col: 4, row: 0 },
        { id: "hit1", label: "Saved answer: free", kind: "good", col: 1, row: 1 },
        { id: "hit2", label: "Saved answer: free", kind: "good", col: 2, row: 1 },
      ]}
      edges={[
        { from: "req", to: "exact" }, { from: "exact", to: "sem", label: "no" }, { from: "sem", to: "model", label: "no" }, { from: "model", to: "save" },
        { from: "exact", to: "hit1", label: "yes", tone: "good", sides: "bt" }, { from: "sem", to: "hit2", label: "yes", tone: "good", sides: "bt" },
      ]}
      words={["The request first goes to the exact cache: the very same request answered before returns the saved answer for free.", "If not, the meaning-based cache looks for an earlier question with the same meaning (same system prompt, model and earlier turns).", "If neither matches, the model is asked; a long repeated beginning can be cheaper through the provider's own prompt cache.", "The answer is saved so the next identical or similar request is free."]} />
  );
}
