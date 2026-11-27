// The training-dataset builder in the dashboard (Phase 5, F5): the build form, the settings sent to the builder, and the plain-words
// health report. Pure logic (no server-only import), shared by the dialog, the server action, the dataset page and the tests.
import type { SampleFilters } from "@/lib/training-samples";

export const MAX_BUILD_ITEMS = 20_000;

export type BuildForm = {
  name: string;
  maxItems: string; // text from the input
  minScore: string; // "" = no minimum
  dropThumbsDown: boolean;
  dedupe: boolean; // exact duplicates
  nearDedupe: boolean;
  balance: boolean;
  heldOut: boolean;
  relabelOn: boolean; // rewrite weak answers with a stronger model (F6)
  relabelTeacher: string;
  relabelCap: string; // the most to spend, in dollars (text from the input)
};

export const DEFAULT_BUILD_FORM: BuildForm = { name: "training-data", maxItems: "5000", minScore: "", dropThumbsDown: true, dedupe: true, nearDedupe: true, balance: true, heldOut: true, relabelOn: false, relabelTeacher: "", relabelCap: "" };

/** What is wrong with the form, in plain words; null when it can be sent. */
export function buildFormProblem(f: BuildForm): string | null {
  const name = f.name.trim();
  if (name.length < 1 || name.length > 100) return "Give the dataset a name (1 to 100 characters).";
  const n = Number(f.maxItems);
  if (!Number.isInteger(n) || n < 1 || n > MAX_BUILD_ITEMS) return `The number of examples must be a whole number from 1 to ${MAX_BUILD_ITEMS.toLocaleString("en-US")}.`;
  if (f.minScore.trim() !== "") {
    const s = Number(f.minScore);
    if (!Number.isFinite(s) || s < 0 || s > 1) return "The minimum score must be a number from 0 to 1, or empty for no minimum.";
  }
  return null;
}

/** The dataset_builds.params object for the form and the filters the Training data page is showing. */
export function buildParams(f: BuildForm, filters: SampleFilters, relabelEstimateUsd?: number): Record<string, unknown> {
  const p: Record<string, unknown> = {
    range: filters.range === "24h" || filters.range === "7d" || filters.range === "30d" || filters.range === "custom" ? filters.range : "30d",
    drop_thumbs_down: f.dropThumbsDown, dedupe: f.dedupe, near_dedupe: f.nearDedupe, balance: f.balance, held_out: f.heldOut, max_items: Number(f.maxItems),
  };
  if (filters.range === "custom") { if (filters.from) p.from = filters.from; if (filters.to) p.to = filters.to; }
  if (filters.model) p.model = filters.model;
  if (filters.useCase) p.use_case = filters.useCase;
  if (filters.api) p.api = filters.api;
  // a minimum score from the dialog wins; otherwise the page's "quality score at least" filter carries over
  const min = f.minScore.trim() !== "" ? Number(f.minScore) : filters.minScore;
  if (min !== undefined) p.min_score = min;
  if (filters.thumbs === "up") { p.only_thumbs_up = true; p.drop_thumbs_down = false; }
  // rewriting weak answers: the teacher, the most to spend and the estimate the person confirmed (the database refuses a build without all three)
  if (f.relabelOn && relabelEstimateUsd !== undefined) p.relabel = { model: f.relabelTeacher, max_cost_usd: Number(f.relabelCap), estimate_usd: relabelEstimateUsd };
  return p;
}

/** One line saying which filters of the page the build will use. */
export function filtersSentence(filters: SampleFilters): string {
  const range = { "24h": "the last 24 hours", "7d": "the last 7 days", "30d": "the last 30 days", custom: `${filters.from ?? "the start"} to ${filters.to ?? "now"}` }[filters.range];
  const parts = [range];
  if (filters.model) parts.push(`model ${filters.model}`);
  if (filters.useCase) parts.push(`use case ${filters.useCase}`);
  if (filters.api) parts.push(`${filters.api} format`);
  if (filters.minScore !== undefined) parts.push(`score at least ${filters.minScore}`);
  if (filters.thumbs === "up") parts.push("thumbs-up only");
  return parts.join(", ");
}

export type BuildReport = {
  read: number; kept: number; train: number; held_out: number; removed: Record<string, number>; masked?: Record<string, number>;
  tokens: { p50: number; p95: number; total: number }; use_cases: Record<string, number>; models: Record<string, number>;
  avg_score: number | null; scored: number; from?: string; to?: string; warnings: string[];
  relabel?: { model: string; cap_usd: number; estimate_usd: number; cost_usd: number; weak: number; rewritten: number; failed: number; skipped_budget: number; stopped_because?: "budget" | "credit" | "key" };
};

const REMOVED_WORDS: Record<string, (n: number) => string> = {
  thumbs_down: (n) => `${n.toLocaleString("en-US")} had a thumbs-down`,
  not_thumbs_up: (n) => `${n.toLocaleString("en-US")} had no thumbs-up`,
  low_score: (n) => `${n.toLocaleString("en-US")} scored below the minimum`,
  no_score: (n) => `${n.toLocaleString("en-US")} were never scored`,
  duplicate: (n) => `${n.toLocaleString("en-US")} were exact duplicates`,
  near_duplicate: (n) => `${n.toLocaleString("en-US")} were near-duplicates`,
  over_limit: (n) => `${n.toLocaleString("en-US")} did not fit under the limit`,
  relabel_failed: (n) => `${n.toLocaleString("en-US")} weak answers could not be rewritten`,
  relabel_budget: (n) => `${n.toLocaleString("en-US")} weak answers were not rewritten because the budget ran out`,
};

/** The removed counts as plain sentences, biggest first. */
export function removedLines(removed: Record<string, number>): string[] {
  return Object.entries(removed).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])
    .map(([k, n]) => (REMOVED_WORDS[k] ?? ((x: number) => `${x.toLocaleString("en-US")} removed (${k})`))(n));
}

/** Does the report add up (read = kept + removed)? A check the page can show if it ever does not. */
export function reportAddsUp(r: Pick<BuildReport, "read" | "kept" | "removed">): boolean {
  return r.kept + Object.values(r.removed).reduce((a, b) => a + b, 0) === r.read;
}

export type BuildStatus = "queued" | "running" | "done" | "failed";
export const STATUS_WORD: Record<BuildStatus, string> = { queued: "Waiting", running: "Building", done: "Done", failed: "Failed" };
/** Active builds make the page refresh itself. */
export const isActive = (s: string) => s === "queued" || s === "running";
