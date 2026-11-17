// Module 3.13c: reading the auto router's decision (the JSON the gateway stores in requests.routing). The column is written by the
// gateway, but it is read defensively: a malformed or future-shaped value shows as "no details", never as a crash.

export type RankedCandidate = { model: string; score: number; quality: number; qualitySource: "tenant" | "baseline"; samples: number; costUsd: number; p95Ms: number | null };
export type DroppedCandidate = { model: string; reason: string };
export type RoutingDecision = {
  task: string; difficulty: number; taskSource: string; goal: string; floor: number; chosen: string; sticky: boolean; session: string;
  promptTokens: number; expectedOutputTokens: number; tookMs: number; ranked: RankedCandidate[]; dropped: DroppedCandidate[];
};

const num = (v: unknown, d = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** Parses the stored JSON (a string) or an already parsed object (the gateway's dry-run answer). null when it is not a decision. */
export function parseRouting(raw: unknown): RoutingDecision | null {
  let v: unknown = raw;
  if (typeof raw === "string") {
    if (raw.trim() === "") return null;
    try { v = JSON.parse(raw); } catch { return null; }
  }
  const o = obj(v);
  if (!o || typeof o.chosen !== "string" || o.chosen === "" || !Array.isArray(o.ranked)) return null;
  const ranked: RankedCandidate[] = [];
  for (const r of o.ranked) {
    const c = obj(r);
    if (!c || typeof c.model !== "string") continue;
    ranked.push({ model: c.model, score: num(c.score), quality: num(c.quality), qualitySource: c.quality_source === "tenant" ? "tenant" : "baseline", samples: num(c.samples),
      costUsd: num(c.est_cost_usd), p95Ms: typeof c.p95_ms === "number" && c.p95_ms > 0 ? c.p95_ms : null });
  }
  const dropped: DroppedCandidate[] = [];
  for (const d of Array.isArray(o.dropped) ? o.dropped : []) {
    const c = obj(d);
    if (c && typeof c.Model === "string") dropped.push({ model: c.Model, reason: str(c.Reason) });
  }
  return {
    task: str(o.task) || "general", difficulty: num(o.difficulty), taskSource: str(o.task_source), goal: str(o.goal) || "balanced", floor: num(o.floor), chosen: o.chosen,
    sticky: o.sticky === true, session: str(o.session), promptTokens: num(o.prompt_tokens), expectedOutputTokens: num(o.expected_output_tokens), tookMs: num(o.took_ms), ranked, dropped,
  };
}

/** One sentence on why the winner won, from the stored numbers: "gpt-5-mini scored 0.45, ahead of gpt-5 (0.31)". */
export function explainWinner(d: RoutingDecision): string {
  const top = d.ranked[0];
  if (!top) return `${d.chosen} was the only model left.`;
  const next = d.ranked[1];
  const lead = d.sticky ? `${d.chosen} was kept because this session already uses it` : `${d.chosen} scored highest`;
  return next ? `${lead} (${top.model} ${top.score.toFixed(2)}, next ${next.model} ${next.score.toFixed(2)}).` : `${lead} (it was the only model left after the filters).`;
}

export type RoutingRow = { requestId: string; at: string; agent: string; servedModel: string; status: number; latencyMs: number; costUsd: number; decision: RoutingDecision | null };

/** True when the model that answered is not the router's pick: a failover happened. */
export const failedOver = (r: RoutingRow): boolean => !!r.decision && r.servedModel !== "" && r.servedModel !== r.decision.chosen;

export type RoutingSummary = { requests: number; failovers: number; sticky: number; errors: number; byModel: { model: string; requests: number }[] };

export function summarize(rows: RoutingRow[]): RoutingSummary {
  const by = new Map<string, number>();
  let failovers = 0, sticky = 0, errors = 0;
  for (const r of rows) {
    if (failedOver(r)) failovers++;
    if (r.decision?.sticky) sticky++;
    if (r.status >= 400) errors++;
    const m = r.decision?.chosen ?? r.servedModel;
    if (m) by.set(m, (by.get(m) ?? 0) + 1);
  }
  return { requests: rows.length, failovers, sticky, errors, byModel: [...by].map(([model, requests]) => ({ model, requests })).sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model)) };
}
