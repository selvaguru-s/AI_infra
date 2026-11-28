// Own-model training upload (F22): a file of chat examples becomes a TRAINING dataset. Client-safe pure logic.
// The rules are the training kit's (training/kit/data.py check_messages), so a file that passes here also passes the kit.
import type { ItemMessage } from "@/lib/dataset-filter";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_LINES, type LineError } from "@/lib/datasets";

const MAX_ERRORS = 50;
const MAX_ITEM_JSON = 100_000;
const ROLES = new Set(["system", "user", "assistant"]);

export type TrainingItem = { input_messages: ItemMessage[]; expected_answer: string; label: string | null };

/** The problem with one chat (the "messages" list of a line) in plain words, or null when it can train a model. */
export function chatProblem(msgs: unknown): string | null {
  if (!Array.isArray(msgs) || msgs.length < 2) return '"messages" must be a list with at least a question and an answer.';
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i] as { role?: unknown; content?: unknown } | null;
    if (!m || typeof m !== "object" || typeof m.role !== "string" || !ROLES.has(m.role)) return `Message ${i + 1} needs a role of system, user or assistant.`;
    if (typeof m.content !== "string" || m.content.trim() === "") return `Message ${i + 1} (${m.role}) has no text.`;
  }
  const list = msgs as { role: string; content: string }[];
  const body = list[0].role === "system" ? list.slice(1) : list;
  if (body.some((m) => m.role === "system")) return "A system message can only come first.";
  if (body.length < 2) return "There is no question and answer after the system message.";
  for (let i = 0; i < body.length; i++) {
    const want = i % 2 === 0 ? "user" : "assistant";
    if (body[i].role !== want) return `After the system message the roles must alternate user, assistant (found ${body[i].role} where ${want} belongs).`;
  }
  if (body[body.length - 1].role !== "assistant") return "The last message must be the assistant's answer.";
  return null;
}

/**
 * Reads a JSONL file of chats, one per line: {"messages":[{"role":"user","content":"..."},{"role":"assistant","content":"..."}], "label":"optional"}.
 * The last assistant message is the answer to learn; everything before it is the input. All or nothing: every problem is listed (up to 50).
 */
export function parseTrainingJsonl(text: string): { items: TrainingItem[]; errors: LineError[]; lines: number } {
  const items: TrainingItem[] = [];
  const errors: LineError[] = [];
  if (text.length > MAX_UPLOAD_BYTES) return { items, errors: [{ line: 0, message: `The file is larger than ${MAX_UPLOAD_BYTES / 1_000_000} MB.` }], lines: 0 };
  const rows = text.replace(/^﻿/, "").split(/\r?\n/);
  let lines = 0;
  const bad = (line: number, message: string) => { if (errors.length < MAX_ERRORS) errors.push({ line, message }); };
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i].trim();
    if (raw === "") continue;
    lines++;
    if (lines > MAX_UPLOAD_LINES) { errors.push({ line: i + 1, message: `Too many lines: at most ${MAX_UPLOAD_LINES} examples per file.` }); break; }
    let o: unknown;
    try { o = JSON.parse(raw); } catch { bad(i + 1, "Not valid JSON."); continue; }
    if (!o || typeof o !== "object" || Array.isArray(o) || !("messages" in o)) { bad(i + 1, 'Each line must be a JSON object with a "messages" list.'); continue; }
    const r = o as { messages: unknown; label?: unknown };
    const problem = chatProblem(r.messages);
    if (problem) { bad(i + 1, problem); continue; }
    if (JSON.stringify(r.messages).length > MAX_ITEM_JSON) { bad(i + 1, "This example is longer than 100 KB."); continue; }
    if (r.label !== undefined && r.label !== null && (typeof r.label !== "string" || r.label.length > 100)) { bad(i + 1, "'label' must be text of up to 100 characters."); continue; }
    const msgs = r.messages as ItemMessage[];
    items.push({ input_messages: msgs.slice(0, -1), expected_answer: msgs[msgs.length - 1].content as string, label: typeof r.label === "string" && r.label.trim() ? r.label : null });
  }
  if (lines === 0 && errors.length === 0) errors.push({ line: 0, message: "The file has no examples." });
  return { items, errors, lines };
}
