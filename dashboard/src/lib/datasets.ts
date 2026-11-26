// Datasets (module 3.8b): client-safe helpers for the upload parser and the item views.
import type { ItemMessage } from "@/lib/dataset-filter";

export const MAX_UPLOAD_LINES = 5000;
export const MAX_UPLOAD_BYTES = 5_000_000;
const MAX_ITEM_JSON = 100_000;
const MAX_ANSWER = 100_000;
const MAX_ERRORS = 50;
const ROLES = new Set(["system", "developer", "user", "assistant", "tool"]);

export type UploadItem = { input_messages: ItemMessage[]; original_answer: string | null; expected_answer: string | null; label: string | null };
export type LineError = { line: number; message: string };

/**
 * Reads a JSONL file: one test case per line.
 *   {"messages": [{"role": "user", "content": "..."}], "expected_answer": "...", "label": "refund"}
 *   {"input": "plain question", "system": "optional instructions", "expected_answer": "..."}
 * Blank lines are skipped. Every problem is reported with its line number (up to 50); nothing is cut or guessed.
 */
export function parseJsonl(text: string): { items: UploadItem[]; errors: LineError[]; lines: number } {
  const items: UploadItem[] = [];
  const errors: LineError[] = [];
  if (text.length > MAX_UPLOAD_BYTES) return { items, errors: [{ line: 0, message: `The file is larger than ${MAX_UPLOAD_BYTES / 1_000_000} MB.` }], lines: 0 };
  const rows = text.replace(/^﻿/, "").split(/\r?\n/);
  let lines = 0;
  const bad = (line: number, message: string) => { if (errors.length < MAX_ERRORS) errors.push({ line, message }); };
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i].trim();
    if (raw === "") continue;
    lines++;
    if (lines > MAX_UPLOAD_LINES) { errors.push({ line: i + 1, message: `Too many lines: at most ${MAX_UPLOAD_LINES} test cases per file.` }); break; }
    let o: unknown;
    try { o = JSON.parse(raw); } catch { bad(i + 1, "Not valid JSON."); continue; }
    if (!o || typeof o !== "object" || Array.isArray(o)) { bad(i + 1, "Each line must be a JSON object."); continue; }
    const r = o as Record<string, unknown>;
    let messages: ItemMessage[];
    if (r.messages !== undefined) {
      if (!Array.isArray(r.messages) || r.messages.length < 1 || r.messages.length > 200) { bad(i + 1, "'messages' must be a list of 1 to 200 messages."); continue; }
      const m = r.messages as ItemMessage[];
      const problem = m.findIndex((x) => !x || typeof x !== "object" || !ROLES.has(x.role) || !(typeof x.content === "string" ? x.content.trim() !== "" : Array.isArray(x.content) && x.content.length > 0));
      if (problem >= 0) { bad(i + 1, `Message ${problem + 1} needs a role (system, developer, user, assistant or tool) and some content.`); continue; }
      messages = m;
    } else if (typeof r.input === "string" && r.input.trim() !== "") {
      messages = [...(typeof r.system === "string" && r.system.trim() ? [{ role: "system", content: r.system }] : []), { role: "user", content: r.input }];
    } else { bad(i + 1, "Needs a 'messages' list or an 'input' text."); continue; }
    if (JSON.stringify(messages).length > MAX_ITEM_JSON) { bad(i + 1, "This test case is longer than 100 KB."); continue; }
    const text_ = (k: string, max: number): string | null | undefined => {
      const v = r[k];
      if (v === undefined || v === null) return null;
      if (typeof v !== "string") return undefined;
      return v.length > max ? undefined : v;
    };
    const expected = text_("expected_answer", MAX_ANSWER) ?? text_("expected", MAX_ANSWER);
    const original = text_("original_answer", MAX_ANSWER);
    const label = text_("label", 100);
    if (expected === undefined || original === undefined || label === undefined) { bad(i + 1, "'expected_answer', 'original_answer' and 'label' must be text (label up to 100 characters)."); continue; }
    items.push({ input_messages: messages, original_answer: original, expected_answer: expected, label });
  }
  return { items, errors, lines };
}

/** The text of a message for a table cell: plain text, or a note for non-text parts. */
export function messageText(m: ItemMessage | undefined): string {
  if (!m) return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) return m.content.map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "[non-text]")).join(" ");
  return "";
}

/** What the model was asked: the last user message (falls back to the last message). */
export function questionOf(messages: ItemMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") return messageText(messages[i]);
  return messageText(messages[messages.length - 1]);
}

export function clip(s: string | null | undefined, n = 120): string {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/** One-line description of how a dataset was built, for lists and headers. */
export function describeSource(source: Record<string, unknown> | null | undefined): string {
  const s = source ?? {};
  if (s.kind === "upload") return "Uploaded file";
  if (s.kind === "training_samples") return "Built from collected training samples";
  if (s.kind !== "logs") return "Created by hand";
  const parts = [`${s.size ?? "?"} sampled from logs`];
  if (s.model) parts.push(`model ${s.model}`);
  if (s.tag) parts.push(`tag ${s.tag}`);
  if (s.from || s.to) parts.push(`${s.from ?? "…"} to ${s.to ?? "now"}`);
  if (s.status && s.status !== "ok") parts.push(`status ${s.status}`);
  if (s.feedback && s.feedback !== "any") parts.push(`thumbs ${s.feedback}`);
  return parts.join(", ");
}
