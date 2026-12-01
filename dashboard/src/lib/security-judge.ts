// Phase 4 G18: the settings of the grey-zone second opinion, as the Security page shows and edits them. The database checks every value again.
export type JudgeSettings = { enabled: boolean; budgetUsd: number; model: string };
export const DEFAULT_JUDGE: JudgeSettings = { enabled: false, budgetUsd: 1, model: "" };
export const MIN_BUDGET = 0.01;
export const MAX_BUDGET = 1000;

export function parseJudge(row: { enabled?: unknown; daily_budget_usd?: unknown; model?: unknown } | null | undefined): JudgeSettings {
  if (!row) return DEFAULT_JUDGE;
  const b = Number(row.daily_budget_usd);
  return { enabled: row.enabled === true, budgetUsd: Number.isFinite(b) && b >= MIN_BUDGET && b <= MAX_BUDGET ? b : DEFAULT_JUDGE.budgetUsd, model: typeof row.model === "string" ? row.model : "" };
}

/** A sentence for the first problem with the values as typed, or null. */
export function judgeProblem(budget: string, model: string): string | null {
  const b = Number(budget);
  if (budget.trim() === "" || !Number.isFinite(b) || b < MIN_BUDGET || b > MAX_BUDGET) return `The daily budget must be a number of dollars between ${MIN_BUDGET} and ${MAX_BUDGET.toLocaleString("en-US")}.`;
  const m = model.trim();
  if (m && !/^[a-z0-9][a-z0-9@._:/-]{0,199}$/.test(m)) return "The model must be a model id such as gpt-5-mini (lower case, no spaces), or empty for the default.";
  return null;
}

export const sameJudge = (a: JudgeSettings, b: JudgeSettings) => a.enabled === b.enabled && a.budgetUsd === b.budgetUsd && a.model.trim() === b.model.trim();
