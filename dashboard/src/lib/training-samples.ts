// Training-data samples (Phase 5, F4): pure logic shared by the page, the export route and the tests (no server-only import).
// Samples are written by the gateway's collector (F3) as ALREADY MASKED text; this file only filters, formats and exports them.
import type { Params } from "@/lib/clickhouse";

export type SampleMessage = { role: "system" | "user" | "assistant"; content: string };

export type SampleRow = {
  request_id: string;
  created_at: string;
  api: string;
  stream: boolean;
  model: string;
  use_case: string;
  prompt_tokens: number;
  completion_tokens: number;
  messages: string; // JSON array of SampleMessage
  answer: string;
  score: number | null; // average judge score (0-1) from quality monitors, when there is one
  rating?: "up" | "down" | null; // the user's thumb (from Postgres), added by the page
};

export type SampleFilters = {
  range: "24h" | "7d" | "30d" | "custom";
  from?: string; // yyyy-mm-dd (custom)
  to?: string;
  model?: string;
  useCase?: string;
  api?: "" | "chat" | "messages" | "responses";
  minScore?: number; // 0..1
  thumbs?: "" | "up" | "down";
};

export const PAGE_SIZE = 50;
/** One download holds at most this many samples; bigger sets are for the dataset builder. */
export const EXPORT_LIMIT = 10_000;
/** The thumbs filter passes the matching request ids to ClickHouse; this is how many it takes. */
export const THUMBS_ID_LIMIT = 5_000;

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN = /^[A-Za-z0-9_.\-:/ ]{1,100}$/;
export const REQUEST_ID = /^req_[0-9a-f]{24}$/;

/** Turns the URL query string into a validated filter object (anything odd is dropped, never passed on). */
export function parseSampleFilters(sp: Record<string, string | string[] | undefined>): SampleFilters {
  const range = (["24h", "7d", "30d", "custom"] as const).find((r) => r === one(sp.range)) ?? "30d";
  const f: SampleFilters = { range };
  if (range === "custom") {
    if (DATE.test(one(sp.from))) f.from = one(sp.from);
    if (DATE.test(one(sp.to))) f.to = one(sp.to);
  }
  if (TOKEN.test(one(sp.model))) f.model = one(sp.model);
  if (TOKEN.test(one(sp.useCase))) f.useCase = one(sp.useCase);
  f.api = (["chat", "messages", "responses"] as const).find((a) => a === one(sp.api)) ?? "";
  const min = Number(one(sp.minScore));
  if (one(sp.minScore) !== "" && Number.isFinite(min) && min >= 0 && min <= 1) f.minScore = min;
  f.thumbs = (["up", "down"] as const).find((t) => t === one(sp.thumbs)) ?? "";
  return f;
}

/**
 * WHERE clause + typed parameters over gateway.training_samples (alias `s`). The org AND project conditions are ALWAYS first and cannot be
 * omitted: ClickHouse has no row-level security, so this is the tenant wall. `thumbIds` are request ids already checked by the caller.
 */
export function buildSampleWhere(orgId: string, projectId: string, f: SampleFilters, now: Date = new Date(), thumbIds: string[] | null = null): { where: string; params: Params } {
  const params: Params = { org: orgId, project: projectId };
  const w: string[] = ["s.org_id = {org:UUID}", "s.project_id = {project:UUID}"];
  const day = 86_400_000;
  let from: Date;
  let to: Date | null = null;
  if (f.range === "custom") {
    from = f.from ? new Date(`${f.from}T00:00:00Z`) : new Date(now.getTime() - 30 * day);
    to = f.to ? new Date(new Date(`${f.to}T00:00:00Z`).getTime() + day) : null;
  } else {
    from = new Date(now.getTime() - ({ "24h": 1, "7d": 7, "30d": 30 }[f.range]) * day);
  }
  w.push("s.created_at >= parseDateTime64BestEffort({from:String}, 3, 'UTC')");
  params.from = from.toISOString();
  if (to) {
    w.push("s.created_at < parseDateTime64BestEffort({to:String}, 3, 'UTC')");
    params.to = to.toISOString();
  }
  if (f.model) { w.push("s.model = {model:String}"); params.model = f.model; }
  if (f.useCase) { w.push("s.use_case = {usecase:String}"); params.usecase = f.useCase; }
  if (f.api) { w.push("s.api = {api:String}"); params.api = f.api; }
  if (f.minScore !== undefined) { w.push("q.score >= {minscore:Float64}"); params.minscore = f.minScore; }
  if (thumbIds) {
    const ids = thumbIds.filter((id) => REQUEST_ID.test(id)).slice(0, THUMBS_ID_LIMIT);
    w.push(ids.length ? "s.request_id IN {thumbids:Array(String)}" : "0");
    if (ids.length) params.thumbids = `[${ids.map((id) => `'${id}'`).join(",")}]`;
  }
  return { where: w.join(" AND "), params };
}

/** One masked sample as an OpenAI chat fine-tuning line: {"messages":[...,{"role":"assistant","content":answer}]}. Null if it is unusable. */
export function toJsonlLine(row: Pick<SampleRow, "messages" | "answer">): string | null {
  let msgs: unknown;
  try { msgs = JSON.parse(row.messages); } catch { return null; }
  if (!Array.isArray(msgs) || msgs.length === 0 || !row.answer.trim()) return null;
  const clean: SampleMessage[] = [];
  for (const m of msgs) {
    const r = (m as { role?: unknown }).role;
    const c = (m as { content?: unknown }).content;
    if ((r !== "system" && r !== "user" && r !== "assistant") || typeof c !== "string") return null;
    clean.push({ role: r, content: c });
  }
  if (clean[clean.length - 1].role !== "user") return null; // a training example ends with the question the assistant answers
  return JSON.stringify({ messages: [...clean, { role: "assistant", content: row.answer }] });
}

/** The JSONL file for a set of rows; unusable rows are skipped and counted. */
export function toJsonl(rows: Pick<SampleRow, "messages" | "answer">[]): { text: string; lines: number; skipped: number } {
  const out: string[] = [];
  let skipped = 0;
  for (const r of rows) {
    const l = toJsonlLine(r);
    if (l) out.push(l); else skipped++;
  }
  return { text: out.length ? out.join("\n") + "\n" : "", lines: out.length, skipped };
}

/** The last user message and the answer, shortened, for the list. */
export function previewOf(row: Pick<SampleRow, "messages" | "answer">, max = 160): { prompt: string; answer: string } {
  let prompt = "";
  try {
    const msgs = JSON.parse(row.messages) as SampleMessage[];
    for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === "user") { prompt = msgs[i].content; break; }
  } catch { /* an unreadable sample shows an empty prompt */ }
  const cut = (s: string) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > max ? t.slice(0, max - 1).trimEnd() + "…" : t; };
  return { prompt: cut(prompt), answer: cut(row.answer) };
}

const MASK_LABEL: Record<string, string> = { email: "emails", phone: "phone numbers", card: "card numbers", iban: "IBANs", ip: "IP addresses", secret: "secrets and keys" };

/** "12 emails, 3 secrets and keys" from the summed mask counts; "" when nothing was masked. */
export function maskCountsText(counts: Record<string, number>): string {
  const parts = Object.entries(counts).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n.toLocaleString("en-US")} ${MASK_LABEL[k] ?? k}`);
  return parts.join(", ");
}

/** Which of the filters narrow the list (for the "clear filters" link and the empty-state wording). */
export function hasSampleFilters(f: SampleFilters): boolean {
  return !!(f.model || f.useCase || f.api || f.minScore !== undefined || f.thumbs || f.range !== "30d");
}
