// Module 3.14a: reading the cascade record the gateway stores with a request (gateway.requests.cascade). Read defensively: a damaged or
// future-shaped value is "no record", never a crash.

export type CascadeStep = { model: string; role: "cheap" | "strong"; outcome: string; check: string; reason: string; costUsd: number; tokens: number; latencyMs: number };
export type CascadeRecord = { cheap: string; strong: string; escalated: boolean; steps: CascadeStep[] };

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function parseCascade(raw: unknown): CascadeRecord | null {
  let v: unknown = raw;
  if (typeof raw === "string") {
    if (raw.trim() === "") return null;
    try { v = JSON.parse(raw); } catch { return null; }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.cheap !== "string" || o.cheap === "" || !Array.isArray(o.steps)) return null;
  const steps: CascadeStep[] = [];
  for (const s of o.steps) {
    if (!s || typeof s !== "object") continue;
    const c = s as Record<string, unknown>;
    if (typeof c.model !== "string") continue;
    steps.push({ model: c.model, role: c.role === "strong" ? "strong" : "cheap", outcome: str(c.outcome), check: str(c.check), reason: str(c.reason), costUsd: num(c.cost_usd), tokens: num(c.tokens), latencyMs: num(c.latency_ms) });
  }
  return { cheap: o.cheap, strong: str(o.strong), escalated: o.escalated === true, steps };
}

export type CascadeRow = { requestId: string; at: string; agent: string; status: number; costUsd: number; record: CascadeRecord | null };

export type CascadeSummary = {
  requests: number; accepted: number; escalated: number;
  wastedUsd: number;                           // spent on cheap answers that were then thrown away
  byCheck: { check: string; requests: number }[]; // why cheap answers were rejected ("error" = the cheap model failed)
};

/** Counts the rows that have a readable record (a damaged one is left out of every number). */
export function summarizeCascade(rows: CascadeRow[]): CascadeSummary {
  const by = new Map<string, number>();
  let accepted = 0, escalated = 0, wasted = 0, requests = 0;
  for (const r of rows) {
    if (!r.record) continue;
    requests++;
    if (r.record.escalated) escalated++; else accepted++;
    for (const s of r.record.steps) {
      if (s.role !== "cheap" || s.outcome === "accepted") continue;
      wasted += s.costUsd;
      const k = s.outcome === "error" ? "error" : s.check || "other";
      by.set(k, (by.get(k) ?? 0) + 1);
    }
  }
  return { requests, accepted, escalated, wastedUsd: wasted, byCheck: [...by].map(([check, n]) => ({ check, requests: n })).sort((a, b) => b.requests - a.requests || a.check.localeCompare(b.check)) };
}
