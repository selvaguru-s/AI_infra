// Own-model requests in the dashboard (Phase 5, F8): the recommendation rules, status words, the timeline and the form checks.
// Pure logic (no server-only import), shared by the wizard, the request page, the server actions and the tests. The database enforces the
// same rules again (public.request_own_model) and owns the status machine.

export type BaseModelOption = {
  id: string; display_name: string; hf_repo: string; family: string | null; params_b: number | string | null; context_length: number | null; good_for: string[];
  min_examples: number; max_examples: number; license: string | null; license_url: string | null;
  train_price_usd_per_1k: number | string; input_price_per_1m: number | string; output_price_per_1m: number | string;
};

export type DatasetStats = { trainExamples: number; heldOut: number; tokensP95: number | null; useCases: string[] };
export type Goal = "cheaper" | "faster" | "better";
export const GOALS: readonly (readonly [Goal, string, string])[] = [
  ["cheaper", "Cheaper", "Pay less per request than the model you use now."],
  ["faster", "Faster", "Get answers sooner, with a smaller model."],
  ["better", "Better", "Aim for higher quality on your kind of requests, with a bigger model."],
];

export type ModelFit = { model: BaseModelOption; fits: boolean; problems: string[]; reasons: string[]; score: number; recommended: boolean };

const num = (v: number | string | null | undefined) => (v === null || v === undefined || v === "" ? null : Number(v));
const fmt = (n: number) => n.toLocaleString("en-US");

/** Does a base model fit this dataset, and how well does it suit the goal? Higher score = better suited. */
export function evaluateModel(m: BaseModelOption, stats: DatasetStats, goal: Goal): Omit<ModelFit, "recommended"> {
  const problems: string[] = [];
  const reasons: string[] = [];
  if (stats.trainExamples < m.min_examples) problems.push(`needs at least ${fmt(m.min_examples)} training examples, your dataset has ${fmt(stats.trainExamples)}`);
  if (stats.trainExamples > m.max_examples) problems.push(`takes at most ${fmt(m.max_examples)} training examples, your dataset has ${fmt(stats.trainExamples)}`);
  if (m.context_length && stats.tokensP95) {
    const need = Math.ceil(stats.tokensP95 * 1.25); // room for the answer and the system text
    if (m.context_length < need) problems.push(`its context (${fmt(m.context_length)} tokens) is shorter than your longer examples (about ${fmt(need)} tokens)`);
  }
  const fits = problems.length === 0;
  let score = 0;
  const size = Math.min(num(m.params_b) ?? 7, 30);
  if (goal === "better") { score += size / 10; if (size >= 6) reasons.push("a larger model, aimed at quality"); } else { score += 3 - size / 10; if (size <= 4) reasons.push("a small model: cheaper and faster to run"); }
  const overlap = m.good_for.filter((g) => stats.useCases.includes(g));
  if (overlap.length > 0) { score += Math.min(overlap.length, 2); reasons.push(`made for ${overlap.join(", ")}`); }
  if (fits && stats.trainExamples >= 2 * m.min_examples) { score += 0.5; reasons.push("plenty of examples for it"); }
  return { model: m, fits, problems, reasons, score };
}

/** All models, best first (fitting ones before the others); the first fitting one is marked Recommended. */
export function rankModels(models: BaseModelOption[], stats: DatasetStats, goal: Goal): ModelFit[] {
  const ev = models.map((m) => evaluateModel(m, stats, goal));
  ev.sort((a, b) => Number(b.fits) - Number(a.fits) || b.score - a.score || (num(a.model.params_b) ?? 0) - (num(b.model.params_b) ?? 0) || a.model.display_name.localeCompare(b.model.display_name));
  let marked = false;
  return ev.map((e) => { const rec = e.fits && !marked; if (rec) marked = true; return { ...e, recommended: rec }; });
}

/** A rough training price for the dataset from the suggested price (the real price is the quote). */
export function trainingEstimate(m: BaseModelOption, trainExamples: number): number {
  return Math.round((Number(m.train_price_usd_per_1k) * trainExamples / 1000) * 100) / 100;
}

// ---------------------------------------------------------------- the form

export type OwnModelForm = { datasetId: string; baseId: string; sourceModel: string; goal: Goal; name: string; note: string };
const NAME = /^[a-z0-9][a-z0-9._-]{0,59}$/;

/**
 * The dataset the wizard selects first: the one with the most training examples, the newest on a tie. A dataset with no training examples is never
 * the default (it cannot train anything); when every dataset is empty the first one is returned so the page can say why it does not fit.
 */
export function bestDataset<T extends { created_at: string; stats: { trainExamples: number } }>(datasets: T[]): T | undefined {
  const usable = datasets.filter((d) => d.stats.trainExamples > 0);
  const pool = usable.length > 0 ? usable : datasets;
  return [...pool].sort((a, b) => b.stats.trainExamples - a.stats.trainExamples || b.created_at.localeCompare(a.created_at))[0];
}

/** A dataset name as a model name: "Support Bot v2" -> "support-bot-v2". */
export function suggestName(datasetName: string): string {
  const s = datasetName.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+|-+$/g, "").slice(0, 60);
  return NAME.test(s) ? s : "my-model";
}

export function ownModelFormProblem(f: OwnModelForm): string | null {
  if (!f.datasetId) return "Choose a training dataset.";
  if (!f.baseId) return "Choose a base model.";
  if (!f.sourceModel) return "Choose the model it will replace.";
  if (!NAME.test(f.name.trim())) return "The name can use lowercase letters, digits, . _ and - (up to 60 characters) and must start with a letter or digit.";
  if (f.note.length > 1000) return "The note can be up to 1,000 characters.";
  return null;
}

// ---------------------------------------------------------------- status words

export type RequestStatus = "requested" | "quoted" | "accepted" | "training" | "delivered" | "live" | "retired" | "rejected" | "failed" | "cancelled";
export const STATUS_WORD: Record<RequestStatus, string> = {
  requested: "Waiting for a price", quoted: "Price ready", accepted: "Accepted", training: "Training", delivered: "Ready to check", live: "Live",
  retired: "Retired", rejected: "Declined", failed: "Failed", cancelled: "Cancelled",
};
/** What the status means and what happens next, for the customer. */
export const STATUS_NOTE: Record<RequestStatus, string> = {
  requested: "We are looking at your dataset and will send you a price.",
  quoted: "Our price is below. Nothing starts until you accept it.",
  accepted: "You accepted the price. Training starts soon.",
  training: "Your model is being trained.",
  delivered: "Your model is trained. It is being checked on the examples we held back before it goes live.",
  live: "Your model is live. Use it by name like any other model.",
  retired: "This model was retired and is no longer served.",
  rejected: "We could not take this request. The reason is in the history below.",
  failed: "Training did not work out. The reason is in the history below.",
  cancelled: "This request was cancelled.",
};
export const TIMELINE: readonly RequestStatus[] = ["requested", "quoted", "accepted", "training", "delivered", "live"];
export type StepState = "done" | "current" | "todo";

/** The steps of the happy path with where the request is; a request that ended another way marks the steps it reached. */
export function timelineSteps(status: RequestStatus, reached: RequestStatus[]): { step: RequestStatus; state: StepState }[] {
  const ended = status === "rejected" || status === "failed" || status === "cancelled" || status === "retired";
  const at = status === "retired" ? TIMELINE.length : TIMELINE.indexOf(status);
  return TIMELINE.map((step, i) => {
    if (ended) return { step, state: reached.includes(step) ? "done" : "todo" };
    return { step, state: i < at ? "done" : i === at ? "current" : "todo" };
  });
}

export const isFinal = (s: RequestStatus) => s === "rejected" || s === "failed" || s === "cancelled" || s === "retired";
/** The customer can cancel until training starts. */
export const canCancel = (s: RequestStatus) => s === "requested" || s === "quoted" || s === "accepted";
export const canAccept = (s: RequestStatus) => s === "quoted";

export type Quote = { train_price_usd: number | string | null; input_price_per_1m: number | string | null; output_price_per_1m: number | string | null };
export function hasQuote(q: Quote): boolean { return q.train_price_usd !== null && q.input_price_per_1m !== null && q.output_price_per_1m !== null; }
/** "Training $100.00 once, then $0.40 per 1M input tokens and $1.20 per 1M output tokens." */
export function quoteSentence(q: Quote): string {
  if (!hasQuote(q)) return "";
  const usd = (v: number | string | null, d: number) => `$${Number(v).toFixed(d)}`;
  return `Training ${usd(q.train_price_usd, 2)} once, then ${usd(q.input_price_per_1m, 2)} per 1M input tokens and ${usd(q.output_price_per_1m, 2)} per 1M output tokens.`;
}

// ---------------------------------------------------------------- paying for the quote (F10b)
// Accepting a quote charges the training price from the org's credit at once; a request that ends before the model is live is refunded in full.
// The database does both inside the status change (and refuses an accept the balance cannot cover); these helpers only say it in plain words.

export type Paid = { charged_micro: number | string | null; refunded_micro: number | string | null };
const usd2 = (micro: number) => `$${(micro / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const priceMicro = (usd: number | string | null): number => (usd === null || usd === "" ? 0 : Math.round(Number(usd) * 1e6));

/** Can the org pay this price? `enough` is null when the person may not see the balance (only owners, admins and billing can). */
export function affordability(priceUsd: number | string | null, balanceMicro: number | null): { enough: boolean | null; price: string; balance: string | null } {
  const p = priceMicro(priceUsd);
  return { enough: balanceMicro === null ? null : balanceMicro >= p, price: usd2(p), balance: balanceMicro === null ? null : usd2(balanceMicro) };
}

/** "Charged $100.00 when you accepted. Refunded $100.00." or "" while nothing was charged. */
export function paidSentence(p: Paid): string {
  const c = p.charged_micro === null ? null : Number(p.charged_micro);
  if (c === null) return "";
  if (c === 0) return "This price was free: nothing was charged.";
  const r = p.refunded_micro === null ? 0 : Number(p.refunded_micro);
  return r > 0 ? `Charged ${usd2(c)} when you accepted. Refunded ${usd2(r)} in full.` : `Charged ${usd2(c)} when you accepted.`;
}
/** True while the customer has paid and not been refunded. */
export const isPaid = (p: Paid) => Number(p.charged_micro ?? 0) > 0 && Number(p.refunded_micro ?? 0) === 0;

// ---------------------------------------------------------------- the quality check (F13)
// After training, the new model and the model it replaces answer the examples that were held back from training, and a judge scores both. The model goes live
// only when it passed (or our team released it after a review). The check is charged to the customer's credit like any evaluation (capped at $2).

export type GateStatus = "none" | "pending" | "error" | "failed" | "passed" | "overridden";
export type Gate = {
  status: GateStatus; reason: string; own_name: string; source_name: string; own_avg: number | string | null; source_avg: number | string | null; diff: number | string | null; tolerance: number | string;
  own_rows: number; own_scored: number; source_rows: number; source_scored: number; run_id: string | null; run_status: string | null; run_total: number | null; run_done: number | null;
  judge_model: string | null;
};
export const GATE_TITLE: Record<GateStatus, string> = { none: "No check", pending: "Checking", error: "Check could not finish", failed: "Did not pass", passed: "Passed", overridden: "Released after a review" };
const score = (v: number | string | null) => (v === null || v === undefined ? "—" : Number(v).toFixed(2));
/** The check in plain words for the request page. */
export function gateSentence(g: Gate): string {
  const scores = `${g.own_name} scored ${score(g.own_avg)} and ${g.source_name} scored ${score(g.source_avg)}`;
  switch (g.status) {
    case "pending": return `We are checking your model on the examples we held back from training${g.run_total ? ` (${g.run_done ?? 0} of ${g.run_total} answers so far)` : ""}. It goes live when it does about as well as ${g.source_name}.`;
    case "passed": return `Your model passed: ${scores} on ${g.own_scored} held-back examples, within the difference we allow (${Math.abs(Number(g.tolerance)).toFixed(2)}).`;
    case "failed": return `Your model did not pass yet: ${g.reason}. Our team will look at it with you.`;
    case "error": return `The check could not finish: ${g.reason}. Our team will run it again.`;
    case "overridden": return `Our team released your model after a review.${g.own_scored > 0 ? ` On the held-back examples ${scores}.` : ""}`;
    default: return "There were no held-back examples, so our team checked your model by hand before releasing it.";
  }
}

// ---------------------------------------------------------------- the shadow test (F14)
// A background worker replays a small share of your collected requests against your own model after the fact, and a judge compares its answer with the one the model it
// replaces gave. It never touches live traffic. The calls are charged to your credit, up to a daily cap.

export type Shadow = {
  judged: number; wins: number; ties: number; losses: number; errors: number; today: number; cost_usd: number | string; since: string | null; avg_score: number | string | null;
  enabled: boolean; rate: number | string; daily_cap: number; active: boolean; judge_model: string | null; source_model: string;
};
export type ShadowExample = { id: number; question: string | null; original_answer: string | null; own_answer: string | null; verdict: "win" | "tie" | "loss" | null; error: string | null; judge_error: string | null; created_at: string };
export const SHADOW_ENOUGH = 20; // results from which a rate means something
export const VERDICT_WORD = { win: "Better", tie: "About the same", loss: "Worse" } as const;

/** The share of judged replays where the own model was as good as or better than the original answer, as a whole percent; null with nothing judged. */
export function asGoodPercent(s: Pick<Shadow, "judged" | "wins" | "ties">): number | null {
  return s.judged > 0 ? Math.round(((s.wins + s.ties) / s.judged) * 100) : null;
}
const usd = (v: number | string) => `$${Number(v) < 0.1 ? Number(v).toFixed(4) : Number(v).toFixed(2)}`;
const pct = (v: number | string) => `${Number((Number(v) * 100).toFixed(2))}%`;

/** The state of the shadow test in plain words. */
export function shadowSentence(s: Shadow): string {
  if (!s.enabled) return "The shadow test is switched off for this model.";
  if (s.judged === 0) {
    return `No requests have been replayed yet. Once your model is delivered, about ${pct(s.rate)} of your collected ${s.source_model} requests are replayed against it, up to ${s.daily_cap.toLocaleString("en-US")} a day.${s.errors > 0 ? ` ${s.errors} could not be answered or judged.` : ""}`;
  }
  const good = asGoodPercent(s);
  const few = s.judged < SHADOW_ENOUGH ? ` That is too few to say much: ${SHADOW_ENOUGH} or more is better.` : "";
  const errs = s.errors > 0 ? ` ${s.errors} replays could not be answered or judged and are not counted.` : "";
  return `Out of ${s.judged.toLocaleString("en-US")} replayed requests your model was better in ${s.wins}, about the same in ${s.ties} and worse in ${s.losses}: ${good}% as good or better.${few}${errs}`;
}
/** Today's use against the cap, and what it cost. */
export function shadowUsage(s: Shadow): string {
  return `Today ${s.today.toLocaleString("en-US")} of ${s.daily_cap.toLocaleString("en-US")} replays. All replays so far cost ${usd(s.cost_usd)}, charged to your credit.`;
}

// ---- Rollout of a live own model (F15). The numbers come from the database (own_model_rollout); these are only the words and the rules for the buttons.

export const ROLLOUT_STEPS = [5, 25, 100];
export type RolloutState = "none" | "running" | "full" | "paused" | "rules";
export type Rollout = { state: RolloutState; pct: number; since?: string; trial_id?: string; rule_id?: string; model: string | null; requested: string; rules?: number };

const sinceWord = (iso: string | undefined) => (iso ? ` since ${new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}` : "");

/** Where the rollout stands, in plain words. */
export function rolloutSentence(r: Rollout, older?: string | null): string {
  const m = r.model ?? "your model";
  const rest = older ?? r.requested;   // where the requests that are not sent to this model go: an older version that serves them, else the replaced model
  switch (r.state) {
    case "running": return `${r.pct}% of the requests for ${r.requested} go to ${m}${sinceWord(r.since)}. The other ${100 - r.pct}% still go to ${rest}.`;
    case "full": return `Every request for ${r.requested} goes to ${m}${sinceWord(r.since)}.`;
    case "paused": return `A rollout rule exists but it is switched off on the Model rules page, so no requests go to ${m}.`;
    case "rules": return `A rule you made on the Model rules page sends requests for ${r.requested} to ${m}. Change or remove it there, or roll it back here.`;
    default: return `Every request for ${r.requested} still goes to ${rest}. Start with a small share and watch how ${m} does.`;
  }
}

/** Which buttons make sense now: the first step is a share (5% or 25%), 100% only once a share is running, and rolling back whenever something sends requests to the model. */
export function rolloutButtons(r: Rollout): { pct: number; enabled: boolean }[] {
  const small = r.state === "none" || r.state === "running" || r.state === "paused";
  return ROLLOUT_STEPS.map((pct) => ({ pct, enabled: pct === 100 ? r.state === "running" : small && !(r.state === "running" && r.pct === pct) }));
}
export const canRollBack = (r: Rollout) => r.state !== "none";

export function rolloutDoneMessage(pct: number, requested: string, model: string, olderVersion?: string): string {
  if (pct === 100) return `Every request for ${requested} now goes to ${model}. You can roll back at any time${olderVersion ? ` and ${olderVersion} serves them again` : ""}.`;
  return olderVersion
    ? `${pct}% of the requests for ${requested} now go to ${model}; the rest still go to ${olderVersion}. If ${model} cannot answer, ${requested} answers instead.`
    : `${pct}% of the requests for ${requested} now go to ${model}. If ${model} cannot answer, ${requested} answers instead.`;
}

/** What the two trial monitors have judged so far (the numbers come from the analytics store; empty while nothing is judged). */
export function rolloutScoreLine(model: string, source: string, canary: { n: number; avg: number | null }, baseline: { n: number; avg: number | null }): string {
  const one = (name: string, s: { n: number; avg: number | null }) => `${name} ${s.avg !== null ? s.avg.toFixed(2) : "no score yet"} (${s.n} judged)`;
  return `Judged so far: ${one(model, canary)} · ${one(source, baseline)}`;
}

// ---- Versions of an own model (F16). A version is a new request with the same name; the model is called <name>-v<version>.

export const modelNameOf = (r: { name: string; version: number }) => `${r.name}-v${r.version}`;
/** What the list and the page title show: the name, with the version only from version 2 on (a first model keeps its plain name). */
export const titleOf = (r: { name: string; version: number }) => (r.version > 1 ? `${r.name} (version ${r.version})` : r.name);
/** Rules for a model's rollout: a newer version goes AHEAD of the older one's rule (lower number = first), so its share is taken first and the rest falls through to the older version. */
export const rolloutPriority = (version: number) => Math.max(10, 110 - 10 * version);
/** The older versions' models of the same name: a rule that sends requests to one of them is not a clash for this version. */
export const isSiblingModel = (target: string, name: string, own: string) => target !== own && new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-v\\d+$`).test(target);

export type VersionRow = {
  id: string; version: number; status: RequestStatus; parent_id: string | null; model: string | null; parent_model: string | null; dataset_name: string; dataset_version: number; train_examples: number;
  created_at: string; live_since: string | null; gate_status: GateStatus | null; own_avg: number | string | null; source_avg: number | string | null; source_model: string;
  parent_avg: number | string | null; parent_scored: number; shadow_judged: number; shadow_wins: number; shadow_ties: number; rollout_state: RolloutState | null; rollout_pct: number;
};
const two = (v: number | string | null) => (v === null || v === undefined ? "no score" : Number(v).toFixed(2));

/** One line per version for the side-by-side table. */
export function versionFacts(v: VersionRow): { name: string; status: string; dataset: string; check: string; shadow: string; rollout: string } {
  const good = v.shadow_judged > 0 ? `${Math.round(((v.shadow_wins + v.shadow_ties) / v.shadow_judged) * 100)}% as good or better (${v.shadow_judged} replays)` : "not tested yet";
  const check = v.own_avg === null ? "no check" : `${two(v.own_avg)} against ${v.source_model} ${two(v.source_avg)}${v.parent_scored > 0 && v.parent_model ? `, ${v.parent_model} ${two(v.parent_avg)}` : ""}`;
  const rollout = v.rollout_state === "running" ? `${v.rollout_pct}% of requests` : v.rollout_state === "full" ? "all requests" : v.rollout_state === "rules" ? "by a rule you made" : v.rollout_state === "paused" ? "rule switched off" : v.status === "live" ? "none" : "-";
  return { name: v.model ?? `version ${v.version}`, status: STATUS_WORD[v.status], dataset: `${v.dataset_name} v${v.dataset_version}, ${v.train_examples.toLocaleString("en-US")} examples`, check, shadow: good, rollout };
}

/** Does the newest version beat the one before it? Only an opinion for the page: nothing depends on it. */
export function versionVerdict(v: VersionRow): string | null {
  if (!v.parent_model || v.own_avg === null || v.parent_scored === 0 || v.parent_avg === null) return null;
  const d = Number(v.own_avg) - Number(v.parent_avg);
  if (Math.abs(d) < 0.005) return `${v.model} scored the same as ${v.parent_model} on the held-back examples (${two(v.own_avg)}).`;
  return `${v.model} scored ${two(v.own_avg)} and ${v.parent_model} scored ${two(v.parent_avg)} on the same held-back examples: ${d > 0 ? "better" : "worse"} by ${Math.abs(d).toFixed(2)}.`;
}
