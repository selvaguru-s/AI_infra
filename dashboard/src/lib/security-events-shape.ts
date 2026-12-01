// Phase 4 G15: the numbers behind the Security events page, shaped for people. Pure functions (no server or browser APIs): the queries are in
// security-events.ts and only fetch rows. Everything here is about WHAT THE GATEWAY RECORDED: it never has the text of a request.

export const EVENT_DAYS = [1, 7, 30] as const;
export type EventDays = (typeof EVENT_DAYS)[number];
export type EventScope = "org" | "project";
export type EventFilters = { days: EventDays; scope: EventScope };

export const DAYS_LABEL: Record<EventDays, string> = { 1: "Last 24 hours", 7: "Last 7 days", 30: "Last 30 days" };

export function parseEventFilters(sp: Record<string, string | string[] | undefined>): EventFilters {
  const d = Number(Array.isArray(sp.days) ? sp.days[0] : sp.days);
  const s = Array.isArray(sp.scope) ? sp.scope[0] : sp.scope;
  return { days: (EVENT_DAYS as readonly number[]).includes(d) ? (d as EventDays) : 7, scope: s === "project" ? "project" : "org" };
}

/** What a guardrail did, in the words the Security page uses. */
export type Outcome = "block" | "mask" | "flag" | "skipped";
export const OUTCOME_LABEL: Record<Outcome, string> = { block: "Refused", mask: "Changed", flag: "Watched", skipped: "Could not be checked" };
export const OUTCOME_ORDER: Outcome[] = ["block", "mask", "flag", "skipped"];
export const isOutcome = (v: unknown): v is Outcome => v === "block" || v === "mask" || v === "flag" || v === "skipped";

/** Plain names for the guardrail ids the gateway records (the same words as the Security page). */
export const TYPE_LABEL: Record<string, string> = {
  secrets: "Secrets", pii: "Personal data", injection: "Prompt injection", harm: "Harmful content", tool_abuse: "Dangerous tool calls", prompt_leak: "System prompt leaks",
  exfiltration: "Data leaving through links", topic: "Your topic rules", schema: "Answer format",
};
export const typeLabel = (id: string) => TYPE_LABEL[id] ?? id;

export type OutcomeRow = { action: string; findings: number; requests: number };
export type TypeRow = { guardrail: string; action: string; findings: number; requests: number };
export type DayRowRaw = { day: string; action: string; requests: number };
export type KeyRowRaw = { key_id: string; key_prefix: string | null; findings: number; blocked: number };
export type UserRowRaw = { user: string; findings: number; blocked: number };
export type CoverageRaw = { needed: number; unchecked: number };
export type Coverage = { needed: number; unchecked: number; checked: number; checkedPct: number | null };
/** Of the requests that needed a MODEL security check, how many were really checked. null percent when nothing needed one (no policy with a model guardrail, or no traffic). */
export function shapeCoverage(c: CoverageRaw | undefined): Coverage {
  const needed = Number(c?.needed ?? 0), unchecked = Math.min(Number(c?.unchecked ?? 0), needed);
  return { needed, unchecked, checked: needed - unchecked, checkedPct: needed > 0 ? Math.round(((needed - unchecked) / needed) * 1000) / 10 : null };
}
export function coverageSentence(c: Coverage): string {
  if (c.checkedPct === null) return "No request in this time needed a model security check (prompt injection, harmful content, names).";
  const n = (v: number) => v.toLocaleString("en-US");
  return `The model checks ran for ${c.checkedPct}% of the ${n(c.needed)} requests that needed one; ${n(c.unchecked)} could not be checked.`;
}

export type CompareRaw = { total: number; ours_block: number; ours_watch: number; azure_input: number; azure_output: number; both: number };

export type Totals = Record<Outcome, { findings: number; requests: number }>;

export function shapeTotals(rows: OutcomeRow[]): Totals {
  const t = Object.fromEntries(OUTCOME_ORDER.map((o) => [o, { findings: 0, requests: 0 }])) as Totals;
  for (const r of rows) if (isOutcome(r.action)) { t[r.action].findings += Number(r.findings); t[r.action].requests += Number(r.requests); }
  return t;
}

export type TypeSummary = { guardrail: string; label: string; counts: Record<Outcome, number>; total: number };
/** One row per guardrail with the number of REQUESTS per outcome, the busiest first (refusals break ties). */
export function shapeTypes(rows: TypeRow[]): TypeSummary[] {
  const by = new Map<string, TypeSummary>();
  for (const r of rows) {
    if (!isOutcome(r.action)) continue;
    const s = by.get(r.guardrail) ?? { guardrail: r.guardrail, label: typeLabel(r.guardrail), counts: { block: 0, mask: 0, flag: 0, skipped: 0 }, total: 0 };
    s.counts[r.action] += Number(r.requests);
    s.total += Number(r.requests);
    by.set(r.guardrail, s);
  }
  return [...by.values()].sort((a, b) => b.total - a.total || b.counts.block - a.counts.block || a.label.localeCompare(b.label));
}

export type DayPoint = { day: string; block: number; mask: number; flag: number; skipped: number };
/** Every day of the range, also the quiet ones, oldest first. `today` is a yyyy-mm-dd in the same time zone the day labels use (UTC). */
export function shapeDays(rows: DayRowRaw[], days: number, today: string): DayPoint[] {
  const end = Date.parse(today + "T00:00:00Z");
  const points = new Map<string, DayPoint>();
  const n = days === 1 ? 2 : days; // "last 24 hours" spans two calendar days
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(end - i * 86_400_000).toISOString().slice(0, 10);
    points.set(d, { day: d, block: 0, mask: 0, flag: 0, skipped: 0 });
  }
  for (const r of rows) {
    const p = points.get(r.day);
    if (p && isOutcome(r.action)) p[r.action] += Number(r.requests);
  }
  return [...points.values()];
}

export type KeyRow = { id: string; label: string; findings: number; blocked: number };
export function shapeKeys(rows: KeyRowRaw[]): KeyRow[] {
  return rows.map((r) => ({ id: r.key_id, label: r.key_prefix ? `${r.key_prefix}…` : "A key that was deleted", findings: Number(r.findings), blocked: Number(r.blocked) }))
    .sort((a, b) => b.findings - a.findings || b.blocked - a.blocked);
}

export type UserRow = { user: string; findings: number; blocked: number };
export const shapeUsers = (rows: UserRowRaw[]): UserRow[] => rows.filter((r) => r.user !== "").map((r) => ({ user: r.user, findings: Number(r.findings), blocked: Number(r.blocked) }))
  .sort((a, b) => b.findings - a.findings || b.blocked - a.blocked);

export type Compare = {
  total: number; oursRefused: number; oursWatched: number; azureInput: number; azureOutput: number; azureAny: number; both: number; onlyOurs: number; onlyAzure: number;
};
export function shapeCompare(c: CompareRaw | undefined): Compare {
  const x = c ?? { total: 0, ours_block: 0, ours_watch: 0, azure_input: 0, azure_output: 0, both: 0 };
  const ours = Number(x.ours_block) + Number(x.ours_watch);
  const azureAny = Number(x.azure_input) + Number(x.azure_output);
  const both = Number(x.both);
  return { total: Number(x.total), oursRefused: Number(x.ours_block), oursWatched: Number(x.ours_watch), azureInput: Number(x.azure_input), azureOutput: Number(x.azure_output), azureAny,
    both, onlyOurs: Math.max(0, ours - both), onlyAzure: Math.max(0, azureAny - both) };
}

/** A sentence for the header: what the numbers are, in words. */
export function headline(t: Totals, days: EventDays): string {
  const refused = t.block.requests, changed = t.mask.requests, watched = t.flag.requests;
  if (!refused && !changed && !watched && !t.skipped.requests) return `Nothing was found in the ${DAYS_LABEL[days].toLowerCase()}.`;
  const parts = [`${refused.toLocaleString("en-US")} refused`, `${changed.toLocaleString("en-US")} changed`, `${watched.toLocaleString("en-US")} only watched`];
  return `${DAYS_LABEL[days]}: ${parts.join(", ")}.`;
}
