// Evaluation report helpers (module 3.9d): client-safe. The aggregates themselves are computed in the database (eval_report and
// eval_worst_items, migration 29); this file only shapes, formats and exports them.

export type RunStatus = "queued" | "running" | "done" | "cancelled" | "failed";
export const FINAL: RunStatus[] = ["done", "cancelled", "failed"];
export const isFinal = (s: string): boolean => (FINAL as string[]).includes(s);

export const STATUS_LABEL: Record<RunStatus, string> = { queued: "Waiting to start", running: "Running", done: "Done", cancelled: "Cancelled", failed: "Stopped" };

/** One row of public.eval_report (numbers arrive as JSON numbers or strings). */
export type ReportRaw = {
  model: string; results: number | string; answered: number | string; errors: number | string; scored: number | string; judge_errors: number | string;
  avg_score: number | string | null; wins: number | string; ties: number | string; losses: number | string; cost_usd: number | string; judge_cost_usd: number | string;
  prompt_tokens: number | string; completion_tokens: number | string; latency_p50: number | string | null; latency_p95: number | string | null;
};
export type ReportRow = {
  model: string; results: number; answered: number; errors: number; scored: number; judgeErrors: number; avgScore: number | null;
  wins: number; ties: number; losses: number; costUsd: number; judgeCostUsd: number; costPerRequest: number | null;
  promptTokens: number; completionTokens: number; p50: number | null; p95: number | null;
};

const n = (v: number | string | null | undefined): number => (v === null || v === undefined ? 0 : Number(v));
const nn = (v: number | string | null | undefined): number | null => (v === null || v === undefined ? null : Number(v));

/** Report rows in the order the candidates were chosen (models with no result yet show as zeros). */
export function shapeReport(raw: ReportRaw[], candidates: string[]): ReportRow[] {
  const by = new Map(raw.map((r) => [r.model, r]));
  return candidates.map((model) => {
    const r = by.get(model);
    const results = n(r?.results), costUsd = n(r?.cost_usd);
    return {
      model, results, answered: n(r?.answered), errors: n(r?.errors), scored: n(r?.scored), judgeErrors: n(r?.judge_errors), avgScore: nn(r?.avg_score),
      wins: n(r?.wins), ties: n(r?.ties), losses: n(r?.losses), costUsd, judgeCostUsd: n(r?.judge_cost_usd), costPerRequest: results > 0 ? costUsd / results : null,
      promptTokens: n(r?.prompt_tokens), completionTokens: n(r?.completion_tokens), p50: nn(r?.latency_p50), p95: nn(r?.latency_p95),
    };
  });
}

/** The candidate with the best average score; a tie goes to the cheaper one per request. null when fewer than two were scored. */
export function bestCandidate(rows: ReportRow[]): string | null {
  const scored = rows.filter((r) => r.avgScore !== null);
  if (scored.length < 2) return null; // a "best" needs something to be better than
  scored.sort((a, b) => (b.avgScore as number) - (a.avgScore as number) || (a.costPerRequest ?? Infinity) - (b.costPerRequest ?? Infinity));
  return scored[0].model;
}

export const scoreText = (v: number | null): string => (v === null ? "—" : v.toFixed(3));
export const msText = (v: number | null): string => (v === null ? "—" : `${v.toLocaleString("en-US")} ms`);
export function usdText(v: number | null): string {
  if (v === null) return "—";
  if (v === 0) return "$0";
  return v < 0.01 ? `$${v.toFixed(6)}` : `$${v.toFixed(4)}`;
}

export const progressPct = (done: number, total: number): number => (total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0);

/** Verdict shares among the answers that were compared with the logged answer. */
export function verdictShares(r: Pick<ReportRow, "wins" | "ties" | "losses">): { total: number; win: number; tie: number; loss: number } {
  const total = r.wins + r.ties + r.losses;
  return { total, win: total ? r.wins / total : 0, tie: total ? r.ties / total : 0, loss: total ? r.losses / total : 0 };
}

// ---------------------------------------------------------------- CSV

/** Spreadsheet formula injection: a cell starting with = + - @ is read as a formula by Excel, so it is prefixed with '. */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const CSV_COLUMNS = ["item_id", "question", "model", "score", "verdict", "reason", "answer", "original_answer", "expected_answer", "error", "judge_error", "cost_usd", "judge_cost_usd", "latency_ms", "prompt_tokens", "completion_tokens", "request_id"] as const;
export type CsvRow = Record<(typeof CSV_COLUMNS)[number], unknown>;

export const csvHeader = (): string => CSV_COLUMNS.join(",");
export const csvLine = (r: CsvRow): string => CSV_COLUMNS.map((c) => csvCell(r[c])).join(",");
