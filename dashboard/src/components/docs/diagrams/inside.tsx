// Diagrams: behind the scenes (developers). Sources: gateway/internal/server/{server,chat,limits,budget,failover,stream}.go, gateway/internal/breaker/breaker.go (5 failures in 30 s open for 60 s, one probe),
// gateway/internal/reqlog (RedisSink -> stream gw:requests -> logworker -> ClickHouse), gateway/cmd/* (workers), infra/clickhouse/schema.sql, supabase/migrations, decisions.md D6, 1.13, 1.16, 1.18, 2.1.
import { GATEWAY } from "@/docs/shared";
import { Columns, Sequence } from "./primitives";
import { Workflow } from "./workflow";

export function SystemMapDiagram() {
  return (
    <Workflow id="system-map" title="The pieces and how they talk" cw={290} rh={132}
      desc="Your app calls the gateway. The gateway uses Redis for fast shared state, Supabase for configuration and ClickHouse indirectly through workers, and calls the AI providers. Workers move and compute data between the stores. The dashboard reads Supabase and ClickHouse."
      nodes={[
        { id: "app", label: "Your app", sub: "OpenAI / Anthropic library", kind: "actor", col: 0, row: 1 },
        { id: "prov", label: "AI providers", sub: "OpenAI · Anthropic · Google\nDeepSeek · Azure OpenAI", kind: "actor", col: 1, row: 0 },
        { id: "gw", label: "Gateway", sub: "one Go service, stateless\nchecks · cache · router", col: 1, row: 1 },
        { id: "work", label: "Workers", sub: "log · alert · billing · eval\nmonitor · score · status\nsuggestion", col: 1, row: 2 },
        { id: "redis", label: "Redis", sub: "limits · budgets · sessions\nexact cache · log stream", kind: "store", col: 2, row: 0 },
        { id: "supa", label: "Supabase (Postgres)", sub: "keys · rules · prompts · datasets\nscores · alerts · ledger", kind: "store", col: 2, row: 1 },
        { id: "ch", label: "ClickHouse", sub: "request log · bodies · traces\nquality scores · roll-ups", kind: "store", col: 2, row: 2 },
        { id: "dash", label: "Dashboard", sub: "Next.js", kind: "actor", col: 3, row: 1 },
      ]}
      edges={[
        { from: "app", to: "gw", label: "requests" }, { from: "gw", to: "prov", label: "calls", sides: "tb" }, { from: "gw", to: "redis", label: "fast state", sides: "rb" }, { from: "gw", to: "supa" },
        { from: "work", to: "ch", label: "read, write" }, { from: "dash", to: "supa", label: "own login", sides: "lr" }, { from: "dash", to: "ch", label: "verified org", sides: "bl" },
      ]}
      words={["Your app uses the OpenAI or Anthropic library, pointed at the gateway.", "The gateway (one stateless Go service) checks, caches, chooses the model and calls the AI providers.", "It keeps fast shared state in Redis (limits, budgets, sessions, the exact cache, the log stream) and reads keys and rules from Supabase, keeping them in memory for about a minute.", "Workers (log, alert, billing, evaluation, monitor, score, status, suggestion) read and write the stores on their own schedule and are never on the request path.", "ClickHouse holds the request log, stored bodies, traces, quality scores and roll-ups.", "The dashboard reads Supabase with the signed-in user's own login (row-level security) and ClickHouse with the organization taken from the verified session."]} />
  );
}

export function RequestSequence() {
  return (
    <Sequence id="request-sequence" title="One request, step by step" actors={["Your app", "Gateway", "Redis", "Provider"]} messages={[
      { from: 0, to: 1, text: "POST /v1/chat/completions" },
      { from: 1, to: 1, text: "check the key (cached) and the IP list" },
      { from: 1, to: 2, text: "rate limit, then cache lookup" },
      { from: 2, to: 1, text: "miss", dashed: true },
      { from: 1, to: 2, text: "reserve tokens, budget, credit" },
      { from: 1, to: 3, text: "call the chosen route", note: "another route if it fails (up to 3)" },
      { from: 3, to: 1, text: "answer and usage", dashed: true },
      { from: 1, to: 2, text: "settle the real usage, save to cache, queue the log record" },
      { from: 1, to: 0, text: "answer and x-* headers", dashed: true },
    ]} />
  );
}

export function LogFlow() {
  return (
    <Workflow id="log-flow" title="From a request to a dashboard" cw={176} rh={110}
      desc="The gateway queues one record per request and batches it onto a Redis stream. The log worker reads the stream in batches, writes ClickHouse, and acknowledges only after ClickHouse accepted the batch. Dashboards read ClickHouse."
      nodes={[
        { id: "gw", label: "Gateway", sub: "one record per request,\nnever blocks the answer", kind: "start", col: 0, row: 0 },
        { id: "st", label: "Redis stream", sub: "gw:requests", kind: "store", col: 1, row: 0 },
        { id: "lw", label: "logworker", sub: "reads batches of 100", col: 2, row: 0 },
        { id: "ch", label: "ClickHouse", sub: "rows · bodies · spans\nhourly roll-ups", kind: "store", col: 3, row: 0 },
        { id: "dash", label: "Dashboard", sub: "Logs · Usage · Quality ·\nAuto routing", kind: "end", col: 4, row: 0 },
      ]}
      edges={[{ from: "gw", to: "st", label: "batches" }, { from: "st", to: "lw" }, { from: "lw", to: "ch", label: "insert" }, { from: "ch", to: "dash" }, { from: "lw", to: "st", label: "acknowledged after ClickHouse accepts", dashed: true, sides: "tt", via: [[2, -0.55], [1, -0.55]] }]}
      words={["The gateway queues one record per request in memory and batches it onto the Redis stream gw:requests; this never blocks the answer.", "The logworker reads the stream in batches of 100 and inserts them into ClickHouse (rows, bodies, spans); hourly roll-ups fill automatically on insert.", "Only after ClickHouse accepted a batch is it acknowledged on the stream, so a crash re-does the work instead of losing it.", "The dashboard pages read ClickHouse: Logs the raw rows, Usage the roll-ups, Quality the judged scores, Auto routing the routing and cascade records."]} caption="If the worker is down, requests still succeed and records wait on the stream. If the gateway process itself dies, only records still in its in-memory queue can be lost." />
  );
}

export function FailoverSequence() {
  return (
    <Sequence id="failover-sequence" title="A route fails, the next one answers" actors={["Your app", "Gateway", "Route 1", "Route 2"]} messages={[
      { from: 0, to: 1, text: "request" },
      { from: 1, to: 2, text: "call route 1" },
      { from: 2, to: 1, text: "500 server error", dashed: true, note: "counts toward route 1's circuit breaker" },
      { from: 1, to: 3, text: "call route 2" },
      { from: 3, to: 1, text: "answer", dashed: true },
      { from: 1, to: 0, text: "answer", dashed: true, note: "x-gateway-route-trail: route1=server_error,route2=ok" },
    ]} />
  );
}

export function BreakerStates() {
  return (
    <Workflow id="breaker-states" title="The circuit breaker of one route" cw={250} rh={118}
      desc="A route starts closed. Five failures within 30 seconds open it for 60 seconds, during which it is skipped. Then one probe request is let through: success closes it, failure opens it again for another 60 seconds."
      nodes={[
        { id: "closed", label: "Closed", sub: "requests flow", kind: "good", col: 0, row: 0 },
        { id: "open", label: "Open", sub: "route skipped\n(circuit_open in the trail)", kind: "bad", col: 1, row: 0 },
        { id: "half", label: "Half-open", sub: "exactly one probe request", col: 2, row: 0 },
      ]}
      edges={[
        { from: "closed", to: "open", label: "5 failures in 30 s" }, { from: "open", to: "half", label: "after 60 s" },
        { from: "half", to: "closed", label: "probe succeeds", tone: "good", sides: "bb", via: [[2, 0.9], [0, 0.9]] }, { from: "half", to: "open", label: "probe fails: open 60 s more", tone: "bad", sides: "tt", via: [[2, -0.75], [1, -0.75]] },
      ]}
      words={["Closed: requests flow normally.", "Five failures within 30 seconds open the breaker for 60 seconds; the route is skipped and other routes answer.", "After 60 seconds the breaker is half-open and exactly one probe request is let through.", "If the probe succeeds the breaker closes again; if it fails it opens for another 60 seconds."]}
      caption="One breaker per route (provider and model id). Each customer-provided key has its own, so one customer's bad key never blocks anyone else. State is per gateway instance." />
  );
}

export function BudgetSequence() {
  return (
    <Sequence id="budget-sequence" title="Reserve, then settle" actors={["Your app", "Gateway", "Redis", "Provider"]} messages={[
      { from: 0, to: 1, text: "request" },
      { from: 1, to: 2, text: "reserve the worst-case cost", note: "priciest route it could fail over to; daily and monthly, counting everyone's in-flight reservations" },
      { from: 2, to: 1, text: "ok (or refuse: 402 budget_exceeded)", dashed: true },
      { from: 1, to: 3, text: "call the provider" },
      { from: 3, to: 1, text: "answer and usage", dashed: true },
      { from: 1, to: 2, text: "replace the reservation with the real cost", note: "or release it all if the request failed" },
      { from: 1, to: 0, text: "answer", dashed: true },
    ]} />
  );
}

export function QuickstartChange() {
  return (
    <Columns id="quickstart-change" title="The whole change to your code" caption="Two values. The request body, streaming, tools and error handling stay as they are." cols={[
      { title: "Before", code: `client = OpenAI(api_key=os.environ["OPENAI_API_KEY"])` },
      { title: "After", badge: { text: "2 lines changed", tone: "good" }, code: `client = OpenAI(\n    base_url="${GATEWAY}/v1",\n    api_key=os.environ["GATEWAY_API_KEY"],\n)` },
    ]} />
  );
}
