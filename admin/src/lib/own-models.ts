// Own-model requests in the operator app (Phase 5, F10a): status words, the queue filters and the JSONL of a training export.
// Pure logic (no server-only import), shared by the pages, the download route and the tests. The database owns the rules (platform_* functions).

export type RequestStatus = "requested" | "quoted" | "accepted" | "training" | "delivered" | "live" | "retired" | "rejected" | "failed" | "cancelled";
export const STATUSES: readonly RequestStatus[] = ["requested", "quoted", "accepted", "training", "delivered", "live", "retired", "rejected", "failed", "cancelled"];
/** What the operator has to do next, in plain words. */
export const STATUS_WORD: Record<RequestStatus, string> = {
  requested: "Needs a price", quoted: "Waiting for the customer", accepted: "Ready to train", training: "Training", delivered: "Delivered", live: "Live",
  retired: "Retired", rejected: "Declined", failed: "Failed", cancelled: "Cancelled",
};
/** The statuses where the operator has something to do. */
export const ACTION_STATUSES: readonly RequestStatus[] = ["requested", "accepted", "training"];
/** The training data may only be downloaded in these statuses (the database enforces the same). */
export const canExport = (s: RequestStatus) => s === "quoted" || s === "accepted" || s === "training";

export const isStatus = (v: string | undefined): v is RequestStatus => !!v && (STATUSES as readonly string[]).includes(v);

export type QueueRow = {
  id: string; name: string; version: number; status: RequestStatus; org_id: string; org_name: string; project_name: string; customer_email: string | null; base_model_label: string; source_model: string;
  goal: "cheaper" | "faster" | "better"; dataset_name: string; dataset_version: number; train_examples: number; held_out_examples: number; train_price_usd: number | string | null;
  created_at: string; updated_at: string;
};
export type Queue = { counts: Partial<Record<RequestStatus, number>>; requests: QueueRow[] };

export type ExportExample = { messages: unknown; answer: string };
export type ExportRow = { id: number; at: string; actor_email: string | null; part: "train" | "held_out"; row_count: number };
export type EventRow = { id: number; from_status: RequestStatus | null; to_status: RequestStatus; actor_kind: "customer" | "operator" | "system"; note: string | null; created_at: string };
export type Detail = {
  request: Omit<QueueRow, "train_price_usd"> & {
    model_id: string | null; adapter_name: string | null; eval_run_id: string | null; judge_model: string | null; gate_tolerance: number | string;
    train_price_usd: number | string | null; input_price_per_1m: number | string | null; output_price_per_1m: number | string | null; quote_note: string | null; note: string | null; base_model_repo: string; dataset_id: string | null;
    charged_micro: number | string | null; refunded_micro: number | string | null;
  };
  selfhost_providers: { id: string; display_name: string; enabled: boolean }[]; judge_models: string[]; gate: Gate; shadow: Shadow;
  suggested: { train_price_usd_per_1k: number | string; input_price_per_1m: number | string; output_price_per_1m: number | string } | null;
  events: EventRow[]; dataset_available: boolean; report: Record<string, unknown> | null; preview: { train: ExportExample[]; held_out: ExportExample[] }; can_export: boolean; exports: ExportRow[];
};

/** One training line in the OpenAI chat fine-tuning format; null when the example cannot be used (the last message must be the user's question). */
export function toJsonlLine(ex: ExportExample): string | null {
  if (!Array.isArray(ex.messages) || ex.messages.length === 0 || typeof ex.answer !== "string" || !ex.answer.trim()) return null;
  const clean: { role: string; content: string }[] = [];
  for (const m of ex.messages) {
    const r = (m as { role?: unknown }).role, c = (m as { content?: unknown }).content;
    if ((r !== "system" && r !== "user" && r !== "assistant") || typeof c !== "string") return null;
    clean.push({ role: r, content: c });
  }
  if (clean[clean.length - 1].role !== "user") return null;
  return JSON.stringify({ messages: [...clean, { role: "assistant", content: ex.answer }] });
}

export function toJsonl(rows: ExportExample[]): { text: string; lines: number; skipped: number } {
  const out: string[] = [];
  let skipped = 0;
  for (const r of rows) { const l = toJsonlLine(r); if (l) out.push(l); else skipped++; }
  return { text: out.length ? out.join("\n") + "\n" : "", lines: out.length, skipped };
}

/** "support-bot-train.jsonl": a safe file name for a download. */
export function exportFileName(name: string, part: "train" | "held_out"): string {
  return `${name.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60) || "dataset"}-${part === "train" ? "train" : "held-out"}.jsonl`;
}

// ---------------------------------------------------------------- quote form and operator moves (F10b)

export type QuoteForm = { train: string; input: string; output: string; note: string };

const money = (v: string) => (v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);

/** The form prefilled from the base model's suggested prices: training price per 1,000 examples times the examples to train on. */
export function suggestedQuote(s: { train_price_usd_per_1k: number | string; input_price_per_1m: number | string; output_price_per_1m: number | string } | null, trainExamples: number): QuoteForm {
  if (!s) return { train: "", input: "", output: "", note: "" };
  return { train: (Math.round(Number(s.train_price_usd_per_1k) * trainExamples / 1000 * 100) / 100).toFixed(2), input: String(Number(s.input_price_per_1m)), output: String(Number(s.output_price_per_1m)), note: "" };
}
/** The form turned into what the database function takes, or the problem in plain words. */
export function quoteProblem(f: QuoteForm): { ok: true; train: number; input: number; output: number; note: string | null } | { ok: false; error: string } {
  const train = money(f.train), input = money(f.input), output = money(f.output);
  if (train === null || input === null || output === null) return { ok: false, error: "Fill in the training price and both token prices with numbers." };
  if (train < 0 || input < 0 || output < 0) return { ok: false, error: "Prices cannot be negative." };
  if (train > 1_000_000 || input > 100_000 || output > 100_000) return { ok: false, error: "That price looks too high. Check the numbers." };
  if (f.note.length > 1000) return { ok: false, error: "The note can be up to 1,000 characters." };
  return { ok: true, train, input, output, note: f.note.trim() || null };
}

export type MoveTo = "rejected" | "training" | "failed" | "live" | "retired";
/** The moves the operator can make on this page, by status (the database allows only legal moves; this only decides which buttons to show). */
export const MOVES: Record<RequestStatus, readonly { to: MoveTo; label: string; refunds: boolean; needsNote: boolean }[]> = {
  requested: [{ to: "rejected", label: "Decline", refunds: false, needsNote: true }],
  quoted: [{ to: "rejected", label: "Decline", refunds: false, needsNote: true }],
  accepted: [{ to: "training", label: "Start training", refunds: false, needsNote: false }, { to: "rejected", label: "Decline", refunds: true, needsNote: true }],
  training: [{ to: "failed", label: "Mark as failed", refunds: true, needsNote: true }],
  delivered: [{ to: "live", label: "Go live", refunds: false, needsNote: false }, { to: "failed", label: "Mark as failed", refunds: true, needsNote: true }],
  live: [{ to: "retired", label: "Retire", refunds: false, needsNote: true }],
  retired: [], rejected: [], failed: [], cancelled: [],
};
/** Delivering (making the model and its route) is its own dialog: only a request in training can be delivered. */
export const canDeliver = (s: RequestStatus) => s === "training";
export type DeliverForm = { provider: string; adapter: string; note: string; judge: string };
export const ADAPTER_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
/** The name vLLM serves the model under (the --lora-modules name): by default the model's own name, so a response names the model the customer called. */
export const deliverDefaults = (name: string, servers: { id: string; enabled: boolean }[], version = 1): DeliverForm => ({ provider: servers.find((p) => p.enabled)?.id ?? "", adapter: `${name}-v${version}`, note: "", judge: "" });
export function deliverProblem(f: DeliverForm, servers: { id: string; enabled: boolean }[]): string | null {
  if (!servers.some((p) => p.id === f.provider && p.enabled)) return "Choose a self-hosted server that is switched on. Add one on the Catalog page if there is none.";
  if (!ADAPTER_NAME.test(f.adapter.trim())) return "Enter the name your server uses for this model (letters, digits and . _ : / @ + -, no spaces).";
  if (f.note.length > 1000) return "The note can be up to 1,000 characters.";
  return null;
}

// ---------------------------------------------------------------- the quality gate (F13)
export type GateStatus = "none" | "pending" | "error" | "failed" | "passed" | "overridden";
export type Gate = {
  status: GateStatus; reason: string; own_name: string; source_name: string; own_avg: number | string | null; source_avg: number | string | null; diff: number | string | null; tolerance: number | string;
  own_rows: number; own_scored: number; source_rows: number; source_scored: number; run_id: string | null; run_status: string | null; run_total: number | null; run_done: number | null;
  judge_model: string | null; overridden_at?: string | null; override_reason?: string | null; overridden_by_email?: string | null;
};
export const GATE_WORD: Record<GateStatus, string> = { none: "No check", pending: "Checking", error: "Check could not finish", failed: "Did not pass", passed: "Passed", overridden: "Released by hand" };
/** The model may go live only when the check passed or was released by hand. */
export const gateOpen = (g: Gate | null | undefined) => !!g && (g.status === "passed" || g.status === "overridden");
/** A check can be run again unless it is running; an overridden or passed one rarely needs it but may. */
export const canRerun = (g: Gate | null | undefined, status: RequestStatus) => status === "delivered" && !!g && g.run_id !== null && g.status !== "pending";
const sc = (v: number | string | null) => (v === null || v === undefined ? "—" : Number(v).toFixed(2));
export const scoreLine = (g: Gate) => `${g.own_name} ${sc(g.own_avg)} · ${g.source_name} ${sc(g.source_avg)} · difference ${g.diff === null ? "—" : (Number(g.diff) > 0 ? "+" : "") + Number(g.diff).toFixed(2)} (allowed ${Number(g.tolerance).toFixed(2)})`;
export function overrideProblem(reason: string): string | null {
  const r = reason.trim();
  if (r.length < 10) return "Write the reason in at least 10 characters. It is kept in the audit log.";
  if (r.length > 1000) return "The reason can be up to 1,000 characters.";
  return null;
}
/** The allowed difference is typed as a positive number ("0.05 lets the model score 0.05 below"); the database keeps it negative. */
export function toleranceProblem(v: string): { ok: true; value: number } | { ok: false; error: string } {
  const n = Number(v);
  if (v.trim() === "" || !Number.isFinite(n) || n < 0 || n > 1) return { ok: false, error: "Enter a number from 0 to 1, for example 0.05." };
  return { ok: true, value: -Math.round(n * 1000) / 1000 };
}
export const canQuote = (s: RequestStatus) => s === "requested" || s === "quoted";

/** What the customer paid and got back, for the operator. */
export function paidLine(r: { charged_micro: number | string | null; refunded_micro: number | string | null }): string {
  const usd = (m: number) => `$${(m / 1e6).toFixed(2)}`;
  if (r.charged_micro === null) return "Not charged (the customer has not accepted a price).";
  const c = Number(r.charged_micro), f = r.refunded_micro === null ? 0 : Number(r.refunded_micro);
  if (c === 0) return "Accepted as a free quote: nothing charged.";
  return f > 0 ? `Charged ${usd(c)}, refunded ${usd(f)}.` : `Charged ${usd(c)} (held until the model is live).`;
}

// ---------------------------------------------------------------- the shadow test (F14)
export type Shadow = {
  judged: number; wins: number; ties: number; losses: number; errors: number; today: number; cost_usd: number | string; since: string | null; avg_score: number | string | null;
  enabled: boolean; rate: number | string; daily_cap: number; active: boolean; judge_model: string | null; source_model: string;
};
export const SHADOW_ENOUGH = 20;
export const asGoodPercent = (s: Pick<Shadow, "judged" | "wins" | "ties">): number | null => (s.judged > 0 ? Math.round(((s.wins + s.ties) / s.judged) * 100) : null);
/** The shadow settings as typed: the share in percent ("2" = 2%), the daily cap as a whole number. */
export function shadowProblem(ratePct: string, cap: string): { ok: true; rate: number; cap: number } | { ok: false; error: string } {
  const r = Number(ratePct), c = Number(cap);
  if (ratePct.trim() === "" || !Number.isFinite(r) || r <= 0 || r > 100) return { ok: false, error: "The share of requests to replay is a percent above 0 and at most 100, for example 2." };
  if (cap.trim() === "" || !Number.isInteger(c) || c < 1 || c > 5000) return { ok: false, error: "The daily cap is a whole number from 1 to 5000." };
  return { ok: true, rate: Math.round(r * 100) / 10_000, cap: c };
}
export const shadowLine = (s: Shadow): string => {
  if (!s.enabled) return "Switched off.";
  if (s.judged === 0) return `Nothing replayed yet (${(Number(s.rate) * 100).toFixed(2).replace(/\.?0+$/, "")}% of ${s.source_model} requests, up to ${s.daily_cap} a day).`;
  return `${s.judged} judged: ${s.wins} better, ${s.ties} about the same, ${s.losses} worse (${asGoodPercent(s)}% as good or better)${s.judged < SHADOW_ENOUGH ? `; fewer than ${SHADOW_ENOUGH}, so not much to go on` : ""}.`;
};

// ---- Rollout of a live own model (F15), as the operator sees it. The customer starts and moves it; the operator can only stop it (an incident).
export type Rollout = { state: "none" | "running" | "full" | "paused" | "rules"; pct: number; since?: string; model: string | null; requested: string; rules?: number };
export function rolloutLine(r: Rollout): string {
  const m = r.model ?? "the model";
  const since = r.since ? ` since ${new Date(r.since).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}` : "";
  switch (r.state) {
    case "running": return `${r.pct}% of the requests for ${r.requested} go to ${m}${since}.`;
    case "full": return `Every request for ${r.requested} goes to ${m}${since}.`;
    case "paused": return `The customer's rollout rule is switched off: no requests go to ${m}.`;
    case "rules": return `${r.rules ?? 1} rule${(r.rules ?? 1) === 1 ? "" : "s"} the customer made by hand send requests to ${m}.`;
    default: return `No requests for ${r.requested} are sent to ${m} by rule. The customer starts a rollout from their request page.`;
  }
}
export const canStopRollout = (r: Rollout | null) => r !== null && r.state !== "none";

// ---- Versions of an own model (F16)
export const modelNameOf = (r: { name: string; version: number }) => `${r.name}-v${r.version}`;
export const titleOf = (r: { name: string; version: number }) => (r.version > 1 ? `${r.name} (version ${r.version})` : r.name);
export type VersionRow = {
  id: string; version: number; status: RequestStatus; parent_id: string | null; model: string | null; parent_model: string | null; dataset_name: string; dataset_version: number; train_examples: number;
  created_at: string; live_since: string | null; gate_status: GateStatus | null; own_avg: number | string | null; source_avg: number | string | null; source_model: string;
  parent_avg: number | string | null; parent_scored: number; shadow_judged: number; shadow_wins: number; shadow_ties: number; rollout_state: Rollout["state"] | null; rollout_pct: number;
};
const two = (v: number | string | null) => (v === null || v === undefined ? "no score" : Number(v).toFixed(2));
/** One line per version for the operator's table. */
export function versionLine(v: VersionRow): string {
  const check = v.own_avg === null ? "no check" : `check ${two(v.own_avg)} vs ${v.source_model} ${two(v.source_avg)}${v.parent_scored > 0 && v.parent_model ? `, ${v.parent_model} ${two(v.parent_avg)}` : ""}`;
  const shadow = v.shadow_judged > 0 ? `shadow ${Math.round(((v.shadow_wins + v.shadow_ties) / v.shadow_judged) * 100)}% as good or better (${v.shadow_judged})` : "shadow: none yet";
  const serving = v.rollout_state === "running" ? `${v.rollout_pct}% of requests` : v.rollout_state === "full" ? "all requests" : v.rollout_state === "rules" ? "by the customer's rule" : v.rollout_state === "paused" ? "rule switched off" : "no rule";
  return `${check} · ${shadow} · serving: ${serving}`;
}
