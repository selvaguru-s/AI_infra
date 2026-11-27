// Rewriting weak answers with a stronger "teacher" model while building a training dataset (Phase 5, F6): the estimate, the budget cap and the words.
// Pure logic (no server-only import), shared by the dialog, the server actions and the tests. The builder worker enforces the cap while it runs and the
// database refuses a rewrite build without a teacher the platform allowed, a cap and the estimate the customer confirmed.

/** The longest answer the teacher writes (the worker uses the same number). */
export const RELABEL_MAX_TOKENS = 1024;
export const MAX_RELABEL_CAP_USD = 1000;

/** What the weak answers add up to: how many, the tokens the teacher reads, and the tokens it would write (each answer capped at RELABEL_MAX_TOKENS). */
export type WeakStats = { weak: number; promptTokens: number; answerTokens: number };
/** A teacher model this organization may pick, with the price it pays per million tokens (markup included). */
export type Teacher = { id: string; inputPer1m: number; outputPer1m: number };
export type Prices = { inputPer1m: number; outputPer1m: number }; // what the organization pays, markup included

/** tokens x price, rounded UP to a hundredth of a cent so the estimate is never below what a call set would cost at these numbers. */
export function estimateUsd(s: WeakStats, p: Prices): number {
  const usd = (s.promptTokens * p.inputPer1m + s.answerTokens * p.outputPer1m) / 1e6;
  return Math.max(0, Math.ceil(usd * 10_000 - 1e-9)) / 10_000 + 0; // + 0 turns -0 into 0
}

/** A budget cap to suggest next to an estimate: half as much again (answers differ in length), at least 50 cents, whole cents. */
export function suggestedCap(estimate: number): number {
  return Math.max(0.5, Math.ceil(estimate * 1.5 * 100 - 1e-9) / 100);
}

export const usd = (v: number): string => `$${v < 1 ? v.toFixed(v < 0.1 ? 3 : 2) : v.toFixed(2)}`;

/** What was estimated, and for which settings: it only counts while the settings are unchanged. */
export type RelabelEstimate = { key: string; teacher: string; weak: number; promptTokens: number; answerTokens: number; usd: number; capped: boolean };

/** Everything that changes the estimate; if any of it changes the person must estimate again. */
export function estimateKey(parts: { teacher: string; minScore: string; dropThumbsDown: boolean; maxItems: string; filters: string }): string {
  return JSON.stringify([parts.teacher, parts.minScore.trim(), parts.dropThumbsDown, parts.maxItems.trim(), parts.filters]);
}

/** The answers that count as weak are the ones the builder would otherwise drop: a thumbs-down or a score below the minimum. */
export function hasWeakCriteria(f: { dropThumbsDown: boolean; minScore: string }, pageMinScore?: number): boolean {
  return f.dropThumbsDown || f.minScore.trim() !== "" || pageMinScore !== undefined;
}

/** What is wrong with the rewrite settings, in plain words; null when they can be sent. */
export function relabelProblem(f: { relabelOn: boolean; relabelTeacher: string; relabelCap: string; dropThumbsDown: boolean; minScore: string }, est: RelabelEstimate | null, currentKey: string, pageMinScore?: number): string | null {
  if (!f.relabelOn) return null;
  if (!hasWeakCriteria(f, pageMinScore)) return "To rewrite weak answers, say which answers are weak: leave out thumbs-down answers, or set a minimum quality score.";
  if (!f.relabelTeacher) return "Choose the teacher model that rewrites the weak answers.";
  const cap = Number(f.relabelCap);
  if (f.relabelCap.trim() === "" || !Number.isFinite(cap) || cap <= 0 || cap > MAX_RELABEL_CAP_USD) return `The most you will spend must be more than $0 and at most $${MAX_RELABEL_CAP_USD.toLocaleString("en-US")}.`;
  if (!est || est.key !== currentKey) return "Estimate the cost first (press Estimate cost), and again after you change a setting.";
  if (est.weak === 0) return "No answer in these samples is weak, so there is nothing to rewrite. Switch rewriting off, or widen the filters.";
  return null;
}

/** The estimate in one or two sentences. */
export function estimateSentence(e: RelabelEstimate, capUsd: number | null): string {
  if (e.weak === 0) return "No answer in these samples is weak, so nothing would be rewritten and nothing would be charged.";
  const base = `Up to ${e.weak.toLocaleString("en-US")} weak ${e.weak === 1 ? "answer" : "answers"} would be rewritten with ${e.teacher}, for about ${usd(e.usd)} (at most; duplicates are removed first).`;
  const cap = capUsd !== null && Number.isFinite(capUsd) && capUsd > 0
    ? capUsd < e.usd ? ` Your cap of ${usd(capUsd)} is below that: it stops when it is reached and the answers not rewritten are left out of the dataset.` : ` The job stops by itself at your cap of ${usd(capUsd)}.`
    : "";
  return base + cap + (e.capped ? " Only the newest examples that fit under your example limit are counted." : "");
}

/** Whether a fresh estimate is far enough above what was confirmed that the person should look again (20% and 5 cents of room for new traffic). */
export function estimateMovedTooFar(confirmed: number, now: number): boolean {
  return now > confirmed * 1.2 + 0.05;
}
