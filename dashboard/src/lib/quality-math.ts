// Quality monitoring helpers (module 3.10b): client-safe shaping and the monitor form's validation (the database re-checks every value).
import { resolveRubric } from "@/lib/eval-rubrics";

export type DailyRow = { day: string; key: string; avg: number; n: number };
export type SummaryRow = { key: string; n: number; avg: number | null; prevN: number; prevAvg: number | null; unjudged: number; costUsd: number };

/** The `days` most recent UTC days ending at `now`, oldest first, as YYYY-MM-DD. */
export function lastDays(days: number, now: Date): string[] {
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i--) out.push(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i)).toISOString().slice(0, 10));
  return out;
}

/** One chart point per day with a column per key (null where the key had no scores that day). */
export function pivotDaily(rows: DailyRow[], keys: string[], days: string[]): Record<string, string | number | null>[] {
  const by = new Map(rows.map((r) => [`${r.day}|${r.key}`, r.avg]));
  return days.map((day) => Object.fromEntries([["day", day], ...keys.map((k) => [k, by.get(`${day}|${k}`) ?? null] as const)]));
}

/** Points the average moved between two periods; null when either period has no scores. */
export function change(avg: number | null, prev: number | null): number | null {
  return avg === null || prev === null ? null : avg - prev;
}

export function changeText(d: number | null): string {
  if (d === null) return "—";
  const r = Math.round(d * 1000) / 1000;
  return `${r > 0 ? "+" : ""}${r.toFixed(3)}`;
}

export const avgText = (v: number | null): string => (v === null ? "—" : v.toFixed(3));

/** Distinct keys in the order of first appearance in `rows`, most scored first, at most `max` (the chart stays readable). */
export function topKeys(rows: { key: string; n: number }[], max = 6): string[] {
  const total = new Map<string, number>();
  for (const r of rows) total.set(r.key, (total.get(r.key) ?? 0) + r.n);
  return [...total.entries()].sort((a, b) => b[1] - a[1]).slice(0, max).map(([k]) => k);
}

// ---------------------------------------------------------------- the monitor form

export type MonitorInput = {
  name: string; enabled: boolean; ratePct: string; model: string; agent: string; tag: string;
  rubricKind: string; rubricText: string; judgeModel: string; dailyBudgetUsd: string;
};

export const emptyMonitor = (): MonitorInput => ({ name: "", enabled: true, ratePct: "1", model: "", agent: "", tag: "", rubricKind: "correctness", rubricText: "", judgeModel: "gpt-5-mini", dailyBudgetUsd: "1" });

export type MonitorRow = {
  name: string; enabled: boolean; sample_rate: number; model: string | null; agent: string | null; tag: string | null;
  rubric_kind: string; rubric_text: string; judge_model: string; daily_budget_usd: number;
};

/** Checks the form and turns it into the database columns (sample rate as a 0..1 share). */
export function validateMonitor(i: MonitorInput): { ok: true; row: MonitorRow } | { ok: false; error: string } {
  const name = i.name.trim();
  if (name.length < 1 || name.length > 80) return { ok: false, error: "Give the monitor a name (1 to 80 characters)." };
  const pct = Number(i.ratePct);
  if (i.ratePct.trim() === "" || !Number.isFinite(pct) || pct < 0.01 || pct > 100) return { ok: false, error: "Share of requests to check: between 0.01% and 100%." };
  const budget = Number(i.dailyBudgetUsd);
  if (i.dailyBudgetUsd.trim() === "" || !Number.isFinite(budget) || budget < 0.0001 || budget > 100000) return { ok: false, error: "Daily budget: between $0.0001 and $100,000." };
  const model = i.model.trim(), agent = i.agent.trim().toLowerCase(), tag = i.tag.trim(), judge = i.judgeModel.trim();
  if (model && !/^[a-z0-9@._:/-]{1,200}$/.test(model)) return { ok: false, error: "Only this model: use a model name like gpt-5-mini." };
  if (agent && !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(agent)) return { ok: false, error: "Only this agent: lowercase letters, numbers, - and _." };
  if (tag && !/^[A-Za-z0-9_.-]{1,40}=[^\s]{1,100}$/.test(tag)) return { ok: false, error: "Only this tag: use key=value, for example team=support." };
  if (!/^[a-z0-9@._:/-]{1,200}$/.test(judge)) return { ok: false, error: "Choose the judge model." };
  const rubric = resolveRubric(i.rubricKind, i.rubricText);
  if (!rubric.ok) return rubric;
  return { ok: true, row: { name, enabled: i.enabled, sample_rate: Math.round(pct * 10_000) / 1_000_000, model: model || null, agent: agent || null, tag: tag || null, rubric_kind: rubric.kind, rubric_text: rubric.text, judge_model: judge, daily_budget_usd: budget } };
}

/** The status the worker wrote, in plain words, plus a tone for the badge. */
export function statusInfo(status: string, enabled: boolean): { label: string; tone: "good" | "warn" | "bad" | "neutral" } {
  if (!enabled) return { label: "Paused by you", tone: "neutral" };
  if (status === "ok") return { label: "Running", tone: "good" };
  if (status === "paused_budget") return { label: "Daily budget used up", tone: "warn" };
  if (status === "no_bodies") return { label: "Needs stored prompts", tone: "warn" };
  return { label: "Problem", tone: "bad" };
}
