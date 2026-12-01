// Phase 4 G13a: the owner's topic and keyword rules as the Security page shows and edits them. The database (migration 20261201000001) is the
// referee: it checks every rule again and answers a plain sentence when one is not allowed. This file words the rules for people and
// catches the usual mistakes before a round trip. Pure functions: no server or browser APIs.

export type RuleStage = "in" | "out" | "both";
export type RuleAction = "flag" | "block" | "replace";
export type RuleRow = { id: string; project_id: string | null; name: string; enabled: boolean; config: unknown; kind?: string };
export type RuleInput = { name: string; words: string; stage: RuleStage; action: RuleAction; reply: string; enabled: boolean };
export type Rule = { id: string; projectId: string | null; name: string; enabled: boolean; words: string[]; stage: RuleStage; action: RuleAction; reply: string };

export const RULE_STAGE_LABEL: Record<RuleStage, string> = { in: "What people ask", out: "What comes back (answers)", both: "Both" };
export const RULE_ACTION_LABEL: Record<RuleAction, string> = { flag: "Watch only", block: "Refuse", replace: "Replace the answer" };
export const RULE_ACTION_HINT: Record<RuleAction, string> = {
  flag: "Recorded in the background. Nothing changes for the person.",
  block: "A question that matches is refused before it reaches the model; an answer that matches is withheld.",
  replace: "An answer that matches is replaced with the sentence you write. Only for answers.",
};

export const MAX_WORDS = 50;
const isStage = (v: unknown): v is RuleStage => v === "in" || v === "out" || v === "both";
const isAction = (v: unknown): v is RuleAction => v === "flag" || v === "block" || v === "replace";

/** Words and phrases typed one per line or separated by commas; blanks and repeats (ignoring capitals) are dropped. */
export function parseWords(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[\n,]/)) {
    const w = raw.trim().replace(/\s+/g, " ");
    if (!w || seen.has(w.toLowerCase())) continue;
    seen.add(w.toLowerCase());
    out.push(w);
  }
  return out;
}

/** A sentence for the first problem with a rule as typed, or null. The same limits as the database. */
export function ruleProblem(i: RuleInput): string | null {
  const name = i.name.trim();
  if (name.length < 1 || name.length > 60) return "Give the rule a name (up to 60 characters).";
  const words = parseWords(i.words);
  if (words.length < 1) return "Write at least one word or phrase to look for.";
  if (words.length > MAX_WORDS) return `A rule can have up to ${MAX_WORDS} words or phrases.`;
  if (words.some((w) => w.length < 2 || w.length > 60)) return "Each word or phrase must be 2 to 60 characters.";
  if (i.action === "replace") {
    if (i.stage !== "out") return "Replacing the answer only works for answers. Choose “What comes back”.";
    const r = i.reply.trim();
    if (r.length < 1 || r.length > 500) return "Write the sentence to answer with (up to 500 characters).";
  }
  return null;
}

/** The JSON the database function takes. */
export function buildConfig(i: RuleInput): Record<string, unknown> {
  const c: Record<string, unknown> = { words: parseWords(i.words), stage: i.stage, action: i.action };
  if (i.action === "replace") c.reply = i.reply.trim();
  return c;
}

/** Read a stored row; null when it cannot be understood (it is then not shown rather than crashing the page). */
export function parseRule(r: RuleRow): Rule | null {
  const c = r.config as { words?: unknown; stage?: unknown; action?: unknown; reply?: unknown } | null;
  if (!c || typeof c !== "object" || !Array.isArray(c.words) || !c.words.every((w) => typeof w === "string") || !isStage(c.stage) || !isAction(c.action)) return null;
  return { id: r.id, projectId: r.project_id, name: r.name, enabled: r.enabled, words: c.words as string[], stage: c.stage, action: c.action, reply: typeof c.reply === "string" ? c.reply : "" };
}

export const toInput = (r: Rule): RuleInput => ({ name: r.name, words: r.words.join("\n"), stage: r.stage, action: r.action, reply: r.reply, enabled: r.enabled });
export const EMPTY_RULE: RuleInput = { name: "", words: "", stage: "both", action: "flag", reply: "", enabled: true };

/** "bitcoin, crypto and 3 more" for a table cell. */
export function wordsPreview(words: string[], max = 3): string {
  if (words.length <= max) return words.join(", ");
  return `${words.slice(0, max).join(", ")} and ${words.length - max} more`;
}

// ---- G13b: the project's output JSON schema

export type SchemaState = { id: string; enabled: boolean; text: string } | null;
export const SCHEMA_EXAMPLE = `{
  "type": "object",
  "properties": {
    "answer": { "type": "string" },
    "confidence": { "type": "number", "minimum": 0, "maximum": 1 }
  },
  "required": ["answer"],
  "additionalProperties": false
}`;

/** The schema row of a project as the card shows it (pretty-printed), or null when there is none. */
export function parseSchemaRow(r: RuleRow | undefined): SchemaState {
  const c = r?.config as { schema?: unknown } | null | undefined;
  if (!r || !c || typeof c !== "object" || !c.schema || typeof c.schema !== "object") return null;
  return { id: r.id, enabled: r.enabled, text: JSON.stringify(c.schema, null, 2) };
}

/** A sentence for the first problem with the schema as typed, or null; the database checks the keywords again. */
export function schemaProblem(text: string): string | null {
  let v: unknown;
  try { v = JSON.parse(text); } catch { return "That is not valid JSON. Check the commas and quotes."; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return "The schema must be a JSON object, for example {\"type\": \"object\", ...}.";
  if (!("type" in (v as object))) return "The schema needs a \"type\" at the top, for example \"type\": \"object\".";
  if (text.length > 6000) return "The schema is too long (about 6,000 characters at most).";
  return null;
}
