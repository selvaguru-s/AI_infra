// Prompt management (module 3.7c): client-safe helpers shared by the editor, the history diff and the tests.

export const ROLES = ["system", "developer", "user", "assistant"] as const;
export type PromptRole = (typeof ROLES)[number];
export type PromptMessage = { role: PromptRole; content: string };

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}/g;

/** The {{variables}} a template uses, once each, in order of first use. */
export function variablesOf(messages: PromptMessage[]): string[] {
  const seen: string[] = [];
  for (const m of messages) for (const x of m.content.matchAll(PLACEHOLDER)) if (!seen.includes(x[1])) seen.push(x[1]);
  return seen;
}

export function messagesText(messages: PromptMessage[]): string {
  return messages.map((m) => `[${m.role}]\n${m.content}`).join("\n\n");
}

/** null when the messages can be saved, else a plain-words reason (the database enforces the same limits). */
export function validateMessages(messages: PromptMessage[]): string | null {
  if (messages.length < 1 || messages.length > 50) return "A prompt needs 1 to 50 messages.";
  for (const m of messages) {
    if (!ROLES.includes(m.role)) return "Every message needs a role.";
    if (m.content.trim() === "") return "Every message needs some text.";
    if (m.content.length > 50_000) return "A message can be up to 50,000 characters.";
  }
  return null;
}

export type DiffLine = { kind: "same" | "add" | "del"; text: string };

/** Line diff (longest common subsequence). Inputs are small (a prompt), so the O(n*m) table is fine. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  const t: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) t[i][j] = a[i] === b[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ kind: "same", text: a[i] }); i++; j++; }
    else if (t[i + 1][j] >= t[i][j + 1]) out.push({ kind: "del", text: a[i++] });
    else out.push({ kind: "add", text: b[j++] });
  }
  while (i < a.length) out.push({ kind: "del", text: a[i++] });
  while (j < b.length) out.push({ kind: "add", text: b[j++] });
  return out;
}

export const hasChanges = (d: DiffLine[]) => d.some((l) => l.kind !== "same");

/** Which version a label points at, by label name. */
export function labelMap(labels: { label: string; version_id: string }[], versions: { id: string; version: number }[]): Record<string, number> {
  const byId = new Map(versions.map((v) => [v.id, v.version]));
  const out: Record<string, number> = {};
  for (const l of labels) { const n = byId.get(l.version_id); if (n !== undefined) out[l.label] = n; }
  return out;
}

/** Button wording for putting `version` on production: a lower number than the current one is a rollback. */
export function promoteWording(version: number, current: number | undefined): string {
  if (current === version) return `v${version} is in production`;
  return current !== undefined && version < current ? `Roll back to v${version}` : `Promote v${version} to production`;
}
