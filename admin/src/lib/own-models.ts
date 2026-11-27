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
  id: string; name: string; status: RequestStatus; org_id: string; org_name: string; project_name: string; customer_email: string | null; base_model_label: string; source_model: string;
  goal: "cheaper" | "faster" | "better"; dataset_name: string; dataset_version: number; train_examples: number; held_out_examples: number; train_price_usd: number | string | null;
  created_at: string; updated_at: string;
};
export type Queue = { counts: Partial<Record<RequestStatus, number>>; requests: QueueRow[] };

export type ExportExample = { messages: unknown; answer: string };
export type ExportRow = { id: number; at: string; actor_email: string | null; part: "train" | "held_out"; row_count: number };
export type EventRow = { id: number; from_status: RequestStatus | null; to_status: RequestStatus; actor_kind: "customer" | "operator" | "system"; note: string | null; created_at: string };
export type Detail = {
  request: Omit<QueueRow, "train_price_usd"> & {
    model_id: string | null; adapter_name: string | null;
    train_price_usd: number | string | null; input_price_per_1m: number | string | null; output_price_per_1m: number | string | null; quote_note: string | null; note: string | null; base_model_repo: string; dataset_id: string | null;
    charged_micro: number | string | null; refunded_micro: number | string | null;
  };
  selfhost_providers: { id: string; display_name: string; enabled: boolean }[];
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
export type DeliverForm = { provider: string; adapter: string; note: string };
export const ADAPTER_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
/** The name vLLM serves the model under (the --lora-modules name): by default the model's own name, so a response names the model the customer called. */
export const deliverDefaults = (name: string, servers: { id: string; enabled: boolean }[]): DeliverForm => ({ provider: servers.find((p) => p.enabled)?.id ?? "", adapter: `${name}-v1`, note: "" });
export function deliverProblem(f: DeliverForm, servers: { id: string; enabled: boolean }[]): string | null {
  if (!servers.some((p) => p.id === f.provider && p.enabled)) return "Choose a self-hosted server that is switched on. Add one on the Catalog page if there is none.";
  if (!ADAPTER_NAME.test(f.adapter.trim())) return "Enter the name your server uses for this model (letters, digits and . _ : / @ + -, no spaces).";
  if (f.note.length > 1000) return "The note can be up to 1,000 characters.";
  return null;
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
