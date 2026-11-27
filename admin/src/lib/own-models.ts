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
    train_price_usd: number | string | null; input_price_per_1m: number | string | null; output_price_per_1m: number | string | null; quote_note: string | null; note: string | null; base_model_repo: string; dataset_id: string | null;
  };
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
